/**
 * Noise_XX_25519_AESGCM_SHA256 状态机（Node 内置 crypto，零运行时依赖）。
 *
 * 对照 Python 版：integrator/shell/api/muse_protocol.py 的 NOISE_PATTERN 与
 * NoiseTransport（noiseprotocol 库），protocol_kernel._connect 的三段握手用法。
 * 模式参数（逐项核对 Python 实现）：
 *   - pattern XX：-> e / <- e, ee, s, es / -> s, se（无 pre-message、无 PSK）
 *   - DH 25519（X25519）；cipher AESGCM（AES-256-GCM，tag 16B 尾随密文）；
 *     hash SHA256（HASHLEN=32）
 *   - prologue：Python 版未调用 set_prologue，即空字节串
 *   - 静态密钥：每条连接新生成随机 32B（NoiseTransport() 无参时
 *     secrets.token_bytes(32)），不落盘、不复用；临时密钥由库随机生成
 *   - 握手 payload：msg1/msg3 为空；msg2 payload 若含 b"confidential"
 *     判定机密 VM（CVM），抛 ProtocolFallback 回退网页端
 *   - 传输：split 后 initiator 发送=c1、接收=c2（responder 相反），
 *     两方向 nonce 各从 0 顺序递增，AD 为空；前提 WS 有序不丢帧，
 *     与 Python 版注释的 stateless+显式 nonce 等价性一致
 *
 * 实现依据 Noise Protocol Framework 规范（rev 34）第 5/7/12 节：
 * SymmetricState / CipherState / HKDF / AESGCM nonce 格式
 * （32 bit 零 + 64 bit 大端计数器）。与 Python noiseprotocol 0.3.1
 * 固定密钥对拍向量见 test/noise.test.ts 与本目录 README。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

import { ProtocolFallback } from "../protocol/errors.js";
import { NOISE_PATTERN } from "../protocol/transport.js";

export const NOISE_PROTOCOL_NAME = "Noise_XX_25519_AESGCM_SHA256";
if (NOISE_PATTERN !== NOISE_PROTOCOL_NAME) {
  // protocol/transport.ts 改了模式名而本文件未跟进时，宁可启动即报错，
  // 也不要用 XX 状态机去跑别的模式。
  throw new Error(
    `noise: protocol NOISE_PATTERN=${NOISE_PATTERN} 与本实现 ${NOISE_PROTOCOL_NAME} 不一致`,
  );
}

const HASHLEN = 32;
const DHLEN = 32;
const TAGLEN = 16;
const MAX_NONCE = (1n << 64n) - 1n; // 保留给 rekey，普通加解密禁用

export class NoiseStateError extends Error {}
export class NoiseDecryptError extends Error {}

// ---------- X25519 原始密钥编解码（DER 前缀法，无第三方依赖） ----------

// PKCS#8: SEQUENCE{ INTEGER 0, SEQUENCE{OID 1.3.101.110}, OCTET STRING{OCTET STRING priv} }
const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
// SPKI: SEQUENCE{ SEQUENCE{OID 1.3.101.110}, BIT STRING pub }
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export interface X25519KeyPair {
  privateKey: KeyObject;
  /** 32B 原始公钥（握手线上格式）。 */
  publicKeyBytes: Buffer;
}

export function generateX25519KeyPair(): X25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return { privateKey, publicKeyBytes: exportPublicKeyBytes(publicKey) };
}

/** 从 32B 原始私钥构造密钥对（对照 noiseprotocol set_keypair_from_private_bytes）。 */
export function x25519KeyPairFromPrivateBytes(priv: Uint8Array): X25519KeyPair {
  if (priv.length !== DHLEN) {
    throw new NoiseStateError(`noise: X25519 私钥须 ${DHLEN}B，实际 ${priv.length}B`);
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, Buffer.from(priv)]),
    format: "der",
    type: "pkcs8",
  });
  return { privateKey, publicKeyBytes: exportPublicKeyBytes(createPublicKey(privateKey)) };
}

function exportPublicKeyBytes(publicKey: KeyObject): Buffer {
  const der = publicKey.export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - DHLEN));
}

function importPublicKeyBytes(pub: Uint8Array): KeyObject {
  if (pub.length !== DHLEN) {
    throw new NoiseStateError(`noise: X25519 公钥须 ${DHLEN}B，实际 ${pub.length}B`);
  }
  return createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, Buffer.from(pub)]),
    format: "der",
    type: "spki",
  });
}

function dh(privateKey: KeyObject, remotePublicBytes: Uint8Array): Buffer {
  let secret: Buffer;
  try {
    secret = diffieHellman({
      privateKey,
      publicKey: importPublicKeyBytes(remotePublicBytes),
    });
  } catch (e) {
    // 小阶公钥（如全零）OpenSSL 直接抛错；统一成 Noise 错误。
    throw new NoiseDecryptError(
      `noise: X25519 DH 失败（对方公钥可能为小阶点）: ${(e as Error).message}`,
    );
  }
  if (secret.every((b) => b === 0)) {
    throw new NoiseDecryptError("noise: X25519 DH 输出全零（小阶公钥）");
  }
  return secret;
}

// ---------- CipherState（AES-256-GCM） ----------

function aesGcmNonce(n: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(n, 4); // 前 32 bit 为零，计数器大端（AESGCM 规定）
  return nonce;
}

export class CipherState {
  private key: Buffer | null = null;
  private n = 0n;

  constructor(key?: Uint8Array) {
    if (key !== undefined) this.initializeKey(key);
  }

  initializeKey(key: Uint8Array): void {
    if (key.length !== 32) {
      throw new NoiseStateError(`noise: CipherState key 须 32B，实际 ${key.length}B`);
    }
    this.key = Buffer.from(key);
    this.n = 0n;
  }

  get hasKey(): boolean {
    return this.key !== null;
  }

  /** 当前 nonce 计数（下一条消息将用的值）；仅供测试/诊断。 */
  get nonce(): bigint {
    return this.n;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Buffer {
    if (!this.key) return Buffer.from(plaintext); // 规范：无 key 时直通
    if (this.n >= MAX_NONCE) throw new NoiseStateError("noise: nonce 耗尽，需 rekey/重连");
    const cipher = createCipheriv("aes-256-gcm", this.key, aesGcmNonce(this.n), {
      authTagLength: TAGLEN,
    });
    cipher.setAAD(Buffer.from(ad));
    const body = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
    this.n += 1n;
    return Buffer.concat([body, cipher.getAuthTag()]);
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Buffer {
    if (!this.key) return Buffer.from(ciphertext);
    if (this.n >= MAX_NONCE) throw new NoiseStateError("noise: nonce 耗尽，需 rekey/重连");
    if (ciphertext.length < TAGLEN) {
      throw new NoiseDecryptError(`noise: 密文短于 GCM tag（${ciphertext.length}B）`);
    }
    const body = ciphertext.subarray(0, ciphertext.length - TAGLEN);
    const tag = ciphertext.subarray(ciphertext.length - TAGLEN);
    const decipher = createDecipheriv("aes-256-gcm", this.key, aesGcmNonce(this.n), {
      authTagLength: TAGLEN,
    });
    decipher.setAAD(Buffer.from(ad));
    decipher.setAuthTag(Buffer.from(tag));
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(Buffer.from(body)), decipher.final()]);
    } catch {
      // nonce 不递增：失败帧不消费计数（与 noiseprotocol 一致，
      // 但 WS 有序前提下出现此错即应断连重握手，见 README）。
      throw new NoiseDecryptError("noise: AES-GCM 解密/验签失败");
    }
    this.n += 1n;
    return plain;
  }

  /** 规范 rekey：k = ENCRYPT(k, 2^64-1, "", 32 个零字节) 前 32B。Python 版未用。 */
  rekey(): void {
    if (!this.key) throw new NoiseStateError("noise: 无 key 不能 rekey");
    const cipher = createCipheriv("aes-256-gcm", this.key, aesGcmNonce(MAX_NONCE), {
      authTagLength: TAGLEN,
    });
    const out = Buffer.concat([cipher.update(Buffer.alloc(32)), cipher.final()]);
    this.key = Buffer.from(out.subarray(0, 32));
  }
}

// ---------- SymmetricState ----------

function sha256(data: Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", Buffer.from(key)).update(data).digest();
}

/** Noise HKDF（规范 4.3）：salt=ck，输出 2 或 3 段 32B。 */
function noiseHkdf(
  chainingKey: Uint8Array,
  ikm: Uint8Array,
  outputs: 2 | 3,
): Buffer[] {
  const tempKey = hmacSha256(chainingKey, ikm);
  const out1 = hmacSha256(tempKey, Buffer.from([0x01]));
  const out2 = hmacSha256(tempKey, Buffer.concat([out1, Buffer.from([0x02])]));
  if (outputs === 2) return [out1, out2];
  const out3 = hmacSha256(tempKey, Buffer.concat([out2, Buffer.from([0x03])]));
  return [out1, out2, out3];
}

class SymmetricState {
  readonly cipher = new CipherState();
  private ck: Buffer;
  private h: Buffer;

  constructor(protocolName: string, prologue: Uint8Array) {
    const name = Buffer.from(protocolName, "ascii");
    // InitializeSymmetric：名字 <= HASHLEN 时零填充到 HASHLEN，否则取哈希。
    this.h =
      name.length <= HASHLEN
        ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)])
        : sha256(name);
    this.ck = Buffer.from(this.h);
    this.mixHash(prologue);
  }

  get handshakeHash(): Buffer {
    return Buffer.from(this.h);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(Buffer.concat([this.h, Buffer.from(data)]));
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, tempK] = noiseHkdf(this.ck, ikm, 2);
    this.ck = ck;
    this.cipher.initializeKey(tempK); // HASHLEN=32，无需截断
  }

  encryptAndHash(plaintext: Uint8Array): Buffer {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Buffer {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = noiseHkdf(this.ck, Buffer.alloc(0), 2);
    return [new CipherState(k1), new CipherState(k2)];
  }
}

// ---------- 握手状态机（XX） ----------

export type NoiseRole = "initiator" | "responder";

// XX 三条消息的 token 序列（-> e / <- e,ee,s,es / -> s,se）。
const XX_MESSAGES: readonly (readonly string[])[] = [
  ["e"],
  ["e", "ee", "s", "es"],
  ["s", "se"],
];

export interface NoiseHandshakeOptions {
  role: NoiseRole;
  /** 静态私钥原始 32B；缺省随机生成（与 Python 版每连接随机一致）。 */
  staticPrivateKey?: Uint8Array;
  /**
   * 固定临时私钥（仅对拍测试用；生产严禁传入——临时密钥复用会
   * 破坏前向保密，noiseprotocol 对此同样只警告不拦截）。
   */
  ephemeralPrivateKey?: Uint8Array;
  /** 缺省空（Python 版未设 prologue）。 */
  prologue?: Uint8Array;
}

/** split 后的双向传输 cipher（AD 恒为空，nonce 各自从 0 递增）。 */
export class NoiseSession {
  constructor(
    private readonly sendCipher: CipherState,
    private readonly recvCipher: CipherState,
    readonly handshakeHash: Buffer,
    readonly remoteStaticPublicKey: Buffer | null,
  ) {}

  encrypt(plain: Uint8Array): Buffer {
    return this.sendCipher.encryptWithAd(Buffer.alloc(0), plain);
  }

  decrypt(cipher: Uint8Array): Buffer {
    return this.recvCipher.decryptWithAd(Buffer.alloc(0), cipher);
  }

  get sendNonce(): bigint {
    return this.sendCipher.nonce;
  }

  get recvNonce(): bigint {
    return this.recvCipher.nonce;
  }
}

export class NoiseHandshake {
  readonly role: NoiseRole;
  private readonly symmetric: SymmetricState;
  private readonly staticKeyPair: X25519KeyPair;
  private readonly fixedEphemeral?: X25519KeyPair;
  private ephemeralKeyPair: X25519KeyPair | null = null;
  private remoteEphemeral: Buffer | null = null;
  private remoteStatic: Buffer | null = null;
  private messageIndex = 0;
  private session: NoiseSession | null = null;

  constructor(opts: NoiseHandshakeOptions) {
    this.role = opts.role;
    this.staticKeyPair = opts.staticPrivateKey
      ? x25519KeyPairFromPrivateBytes(opts.staticPrivateKey)
      : x25519KeyPairFromPrivateBytes(randomBytes(32));
    this.fixedEphemeral = opts.ephemeralPrivateKey
      ? x25519KeyPairFromPrivateBytes(opts.ephemeralPrivateKey)
      : undefined;
    this.symmetric = new SymmetricState(
      NOISE_PROTOCOL_NAME,
      opts.prologue ?? Buffer.alloc(0),
    );
  }

  get isComplete(): boolean {
    return this.messageIndex >= XX_MESSAGES.length;
  }

  get handshakeHash(): Buffer {
    return this.symmetric.handshakeHash;
  }

  get remoteStaticPublicKey(): Buffer | null {
    return this.remoteStatic ? Buffer.from(this.remoteStatic) : null;
  }

  get localStaticPublicKey(): Buffer {
    return Buffer.from(this.staticKeyPair.publicKeyBytes);
  }

  private expectTurn(writing: boolean): readonly string[] {
    if (this.isComplete) {
      throw new NoiseStateError("noise: 握手已完成，不能再读写握手消息");
    }
    // msg1/msg3 由 initiator 写，msg2 由 responder 写。
    const writerIsInitiator = this.messageIndex !== 1;
    const myTurn = writerIsInitiator === (this.role === "initiator");
    if (writing !== myTurn) {
      throw new NoiseStateError(
        `noise: 握手顺序错误（${this.role} 在 msg${this.messageIndex + 1} 应${myTurn ? "写" : "读"}）`,
      );
    }
    return XX_MESSAGES[this.messageIndex];
  }

  writeMessage(payload: Uint8Array = Buffer.alloc(0)): Buffer {
    const tokens = this.expectTurn(true);
    const parts: Buffer[] = [];
    for (const token of tokens) {
      if (token === "e") {
        this.ephemeralKeyPair = this.fixedEphemeral ?? generateX25519KeyPair();
        parts.push(this.ephemeralKeyPair.publicKeyBytes);
        this.symmetric.mixHash(this.ephemeralKeyPair.publicKeyBytes);
      } else if (token === "s") {
        parts.push(this.symmetric.encryptAndHash(this.staticKeyPair.publicKeyBytes));
      } else {
        this.symmetric.mixKey(this.dhForToken(token));
      }
    }
    parts.push(this.symmetric.encryptAndHash(payload));
    this.messageIndex += 1;
    return Buffer.concat(parts);
  }

  readMessage(message: Uint8Array): Buffer {
    const tokens = this.expectTurn(false);
    let offset = 0;
    const take = (n: number, what: string): Buffer => {
      if (offset + n > message.length) {
        throw new NoiseDecryptError(
          `noise: 握手 msg${this.messageIndex + 1} 截断（${what} 需 ${n}B）`,
        );
      }
      const out = Buffer.from(message.subarray(offset, offset + n));
      offset += n;
      return out;
    };
    for (const token of tokens) {
      if (token === "e") {
        this.remoteEphemeral = take(DHLEN, "remote ephemeral");
        this.symmetric.mixHash(this.remoteEphemeral);
      } else if (token === "s") {
        // 有 key 时静态公钥为加密形态（32B + 16B tag），XX 中恒有 key。
        const n = this.symmetric.cipher.hasKey ? DHLEN + TAGLEN : DHLEN;
        this.remoteStatic = this.symmetric.decryptAndHash(take(n, "remote static"));
        if (this.remoteStatic.length !== DHLEN) {
          throw new NoiseDecryptError("noise: 对方静态公钥长度异常");
        }
      } else {
        this.symmetric.mixKey(this.dhForToken(token));
      }
    }
    const payload = this.symmetric.decryptAndHash(message.subarray(offset));
    this.messageIndex += 1;
    return payload;
  }

  private dhForToken(token: string): Buffer {
    const e = this.ephemeralKeyPair;
    const re = this.remoteEphemeral;
    const s = this.staticKeyPair;
    const rs = this.remoteStatic;
    // token 两字母依次是 initiator / responder 的密钥类型（e=临时，s=静态）。
    switch (token) {
      case "ee":
        if (!e || !re) break;
        return dh(e.privateKey, re);
      case "es": // DH(initiator e, responder s)
        if (this.role === "initiator" && e && rs) return dh(e.privateKey, rs);
        if (this.role === "responder" && re) return dh(s.privateKey, re);
        break;
      case "se": // DH(initiator s, responder e)
        if (this.role === "initiator" && re) return dh(s.privateKey, re);
        if (this.role === "responder" && e && rs) return dh(e.privateKey, rs);
        break;
      case "ss":
        if (rs) return dh(s.privateKey, rs);
        break;
    }
    throw new NoiseStateError(`noise: token ${token} 所需密钥未就绪`);
  }

  /** 握手完成后 split；initiator 发送=c1/接收=c2，responder 相反。 */
  split(): NoiseSession {
    if (!this.isComplete) {
      throw new NoiseStateError("noise: 握手未完成不能 split");
    }
    if (!this.session) {
      const [c1, c2] = this.symmetric.split();
      this.session =
        this.role === "initiator"
          ? new NoiseSession(c1, c2, this.handshakeHash, this.remoteStatic)
          : new NoiseSession(c2, c1, this.handshakeHash, this.remoteStatic);
    }
    return this.session;
  }
}

// ---------- 与 Python NoiseTransport 同形的 initiator 封装 ----------

/**
 * 对照 muse_protocol.NoiseTransport：initiator 三段握手 + 传输加解密。
 * protocol_kernel._connect 的用法：
 *   ws.send(noise.handshakeMsg1()); msg2 = await ws.recv();
 *   ws.send(noise.handshakeFinish(msg2)); 之后 encrypt/decrypt 走 WS 二进制帧。
 */
export class NoiseTransport {
  private readonly handshake: NoiseHandshake;
  private session: NoiseSession | null = null;

  constructor(privateKey?: Uint8Array) {
    this.handshake = new NoiseHandshake({
      role: "initiator",
      staticPrivateKey: privateKey,
    });
  }

  handshakeMsg1(): Buffer {
    return this.handshake.writeMessage();
  }

  handshakeFinish(msg2: Uint8Array): Buffer {
    const payload2 = this.handshake.readMessage(msg2);
    if (payload2.includes(Buffer.from("confidential"))) {
      throw new ProtocolFallback("Muse CVM 机密实例需走网页端");
    }
    const msg3 = this.handshake.writeMessage();
    this.session = this.handshake.split();
    return msg3;
  }

  encrypt(plain: Uint8Array): Buffer {
    if (!this.session) throw new NoiseStateError("noise: 握手未完成不能 encrypt");
    return this.session.encrypt(plain);
  }

  decrypt(cipher: Uint8Array): Buffer {
    if (!this.session) throw new NoiseStateError("noise: 握手未完成不能 decrypt");
    return this.session.decrypt(cipher);
  }

  get remoteStaticPublicKey(): Buffer | null {
    return this.handshake.remoteStaticPublicKey;
  }

  get handshakeHash(): Buffer {
    return this.handshake.handshakeHash;
  }
}
