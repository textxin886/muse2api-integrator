/**
 * Noise XX 对拍测试：固定密钥向量由 Python noiseprotocol 0.3.1 生成
 * （生成脚本见 src/noise/README.md），Node 侧同输入须同输出；
 * 向量密文同时证明 Node 解 Python 密文、Python 密文与 Node 密文字节相等。
 * 不联网、不接真实账号；SOCKS5 用本地假代理。
 * 运行：npx tsx --test test/noise.test.ts
 */
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { describe, test } from "node:test";

import { ProtocolFallback } from "../src/protocol/errors.js";
import { MAX_NOISE_CHUNK } from "../src/protocol/transport.js";
import { buildServiceRequest } from "../src/protocol/wire.js";
import {
  CipherState,
  NoiseChannel,
  NoiseDecryptError,
  NoiseHandshake,
  NoiseStateError,
  NoiseTransport,
  ProxiedWsDialerSkeleton,
  createNoiseWsDialer,
  socks5ConnectRequest,
  socks5Dial,
  socks5Greeting,
  socks5ReplyTailLength,
  socks5UserPassAuth,
  type BinarySocket,
} from "../src/noise/index.js";

const hex = (s: string) => Buffer.from(s, "hex");

// ---- Python noiseprotocol 0.3.1 向量（Noise_XX_25519_AESGCM_SHA256） ----
// 静态/临时私钥为固定字节序列；msg1/msg3 payload 空，msg2 payload
// "hello-responder"；传输依次 i->r "ping-1"、i->r bytes(0..255)、
// r->i "pong-1"、i->r ""（nonce 顺序 0,1 / 0 / 2）。
const V = {
  initiatorStaticPriv: hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"),
  initiatorEphemeralPriv: hex("202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f"),
  responderStaticPriv: hex("404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f"),
  responderEphemeralPriv: hex("606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f"),
  msg1: hex("358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd166254"),
  msg2: hex(
    "675dd574ed7789310b3d2e7681f3790b466c773b1521fecf36577958371ea52f" +
      "612b92700b6794bc8668390588f9b69aaa554b7ccdbe3ec346313aca7e5165aab" +
      "747c43b79c94f9d9d499cb14ad85a4638617d3592e7a20c0557c0834b0934ab96" +
      "5252e6a79ebcb6e816c9f26c3142",
  ),
  msg3: hex(
    "c84510cdb41da99f2d84ead62432d2e3c5d5999ac4f4831b8ed64a162324fa72" +
      "7b8b0b2eab715a44571e3258e0962334a8bb29fefc7d695f5e49846f225c10bd",
  ),
  handshakeHash: hex("96574ce2fc9ca9fc4d2b72ce36e0848e400af9287d5d0fbe7da29e675584eb54"),
  transportI2R1: hex("1b249c34e9c91d6097120926419df4866a1414a798c0"),
  transportI2R2: hex(
    "2ff9224413ed594a8ddcf73b28c3e1cd60040d7b97d74af54bcaa0da5b22d5e8" +
      "e75a62dcf7be1329d45acd9e580f6b172aedbd269dc3b350c09723f456afa341b" +
      "bc87f3c7b150f26eb1ea5aace0428b432512595a9900d70c54711efb4a5abc44c" +
      "8aefbacb4f488a86983948438bf245701869722a7040ead7d1519fe660ababd7f" +
      "01c3f9f4548fe77e9b799cba3ebfc2c6c9f4a46c00fc8209b192ed48f81e4e7ab" +
      "71ffc279a89afb9f754003eeb44a0169259481912722605e9a5c46794353d9d00" +
      "8fac1c7068ee6bd8d7c16ef9d4f19ee921878930a29db8432c2ed2647fcb80c6b" +
      "359f0a77c630bcb59bdfefd59c0ac4236db28ba0a96e49872ee3b00105134f5b7a" +
      "beb22136f5c16fbac031dd5b",
  ),
  transportR2I1: hex("1dfb49e6655539f3788627432903af99988e7b342343"),
  transportI2R3Empty: hex("432ad4a9f284e071f33710916b968256"),
};

function vectorInitiator(): NoiseHandshake {
  return new NoiseHandshake({
    role: "initiator",
    staticPrivateKey: V.initiatorStaticPriv,
    ephemeralPrivateKey: V.initiatorEphemeralPriv,
  });
}
function vectorResponder(): NoiseHandshake {
  return new NoiseHandshake({
    role: "responder",
    staticPrivateKey: V.responderStaticPriv,
    ephemeralPrivateKey: V.responderEphemeralPriv,
  });
}

describe("Noise XX 与 Python noiseprotocol 对拍", () => {
  test("initiator：msg1/msg3 与传输密文字节级一致，解 Python msg2/r->i 密文", () => {
    const i = vectorInitiator();
    assert.deepEqual(i.writeMessage(), V.msg1);
    assert.equal(i.readMessage(V.msg2).toString(), "hello-responder");
    assert.deepEqual(i.writeMessage(), V.msg3);
    assert.deepEqual(i.handshakeHash, V.handshakeHash);
    const s = i.split();
    assert.deepEqual(s.encrypt(Buffer.from("ping-1")), V.transportI2R1);
    assert.deepEqual(
      s.encrypt(Buffer.from(Array.from({ length: 256 }, (_, n) => n))),
      V.transportI2R2,
    );
    // Node 解 Python responder 密文
    assert.equal(s.decrypt(V.transportR2I1).toString(), "pong-1");
    assert.deepEqual(s.encrypt(Buffer.alloc(0)), V.transportI2R3Empty);
    assert.equal(s.sendNonce, 3n);
    assert.equal(s.recvNonce, 1n);
  });

  test("responder：msg2 与传输密文字节级一致，解 Python msg1/msg3/i->r 密文", () => {
    const r = vectorResponder();
    assert.deepEqual(r.readMessage(V.msg1), Buffer.alloc(0));
    assert.deepEqual(r.writeMessage(Buffer.from("hello-responder")), V.msg2);
    assert.deepEqual(r.readMessage(V.msg3), Buffer.alloc(0));
    assert.deepEqual(r.handshakeHash, V.handshakeHash);
    const s = r.split();
    // Node 解 Python initiator 密文（含 256B 二进制与空明文）
    assert.equal(s.decrypt(V.transportI2R1).toString(), "ping-1");
    assert.deepEqual(
      s.decrypt(V.transportI2R2),
      Buffer.from(Array.from({ length: 256 }, (_, n) => n)),
    );
    assert.deepEqual(s.encrypt(Buffer.from("pong-1")), V.transportR2I1);
    assert.deepEqual(s.decrypt(V.transportI2R3Empty), Buffer.alloc(0));
  });

  test("帧长形态：msg1=32B 临时公钥，msg2=32+48+payload+16，msg3=48+16", () => {
    assert.equal(V.msg1.length, 32);
    assert.equal(V.msg2.length, 32 + 48 + "hello-responder".length + 16);
    assert.equal(V.msg3.length, 48 + 16);
  });
});

describe("Noise XX 自握手（随机密钥）", () => {
  test("双向传输、nonce 递增、静态公钥互见", () => {
    const i = new NoiseHandshake({ role: "initiator" });
    const r = new NoiseHandshake({ role: "responder" });
    assert.deepEqual(r.readMessage(i.writeMessage()), Buffer.alloc(0));
    assert.equal(
      i.readMessage(r.writeMessage(Buffer.from("srv"))).toString(),
      "srv",
    );
    r.readMessage(i.writeMessage());
    assert.deepEqual(i.remoteStaticPublicKey, r.localStaticPublicKey);
    assert.deepEqual(r.remoteStaticPublicKey, i.localStaticPublicKey);
    const si = i.split();
    const sr = r.split();
    for (let n = 0; n < 5; n++) {
      assert.equal(sr.decrypt(si.encrypt(Buffer.from(`m${n}`))).toString(), `m${n}`);
      assert.equal(si.decrypt(sr.encrypt(Buffer.from(`r${n}`))).toString(), `r${n}`);
    }
    assert.equal(si.sendNonce, 5n);
    assert.equal(si.recvNonce, 5n);
  });

  test("篡改密文解密抛错且不消费 nonce；顺序错误抛状态错", () => {
    const i = new NoiseHandshake({ role: "initiator" });
    const r = new NoiseHandshake({ role: "responder" });
    assert.throws(() => i.readMessage(Buffer.alloc(32)), NoiseStateError);
    assert.throws(() => r.writeMessage(), NoiseStateError);
    assert.throws(() => i.split(), NoiseStateError);
    r.readMessage(i.writeMessage());
    i.readMessage(r.writeMessage());
    r.readMessage(i.writeMessage());
    assert.throws(() => i.writeMessage(), NoiseStateError);
    const si = i.split();
    const sr = r.split();
    const ct = si.encrypt(Buffer.from("secret"));
    const bad = Buffer.from(ct);
    bad[0] ^= 1;
    assert.throws(() => sr.decrypt(bad), NoiseDecryptError);
    assert.equal(sr.recvNonce, 0n);
    assert.equal(sr.decrypt(ct).toString(), "secret");
    assert.throws(() => sr.decrypt(Buffer.alloc(8)), NoiseDecryptError);
  });

  test("截断握手消息抛错；小阶临时公钥被拒", () => {
    const r = new NoiseHandshake({ role: "responder" });
    assert.throws(() => r.readMessage(Buffer.alloc(10)), NoiseDecryptError);
    const i = new NoiseHandshake({ role: "initiator" });
    const msg1 = i.writeMessage();
    const r2 = new NoiseHandshake({ role: "responder" });
    r2.readMessage(msg1);
    const msg2 = Buffer.from(r2.writeMessage());
    msg2.fill(0, 0, 32); // responder 临时公钥换成全零小阶点
    assert.throws(() => i.readMessage(msg2), NoiseDecryptError);
  });

  test("CipherState 无 key 直通、rekey 后可互通", () => {
    const c = new CipherState();
    assert.deepEqual(c.encryptWithAd(Buffer.alloc(0), Buffer.from("x")), Buffer.from("x"));
    const a = new CipherState(Buffer.alloc(32, 7));
    const b = new CipherState(Buffer.alloc(32, 7));
    a.rekey();
    b.rekey();
    assert.equal(
      b.decryptWithAd(Buffer.alloc(0), a.encryptWithAd(Buffer.alloc(0), Buffer.from("y"))).toString(),
      "y",
    );
  });
});

describe("NoiseTransport（Python 同形封装）", () => {
  test("msg2 payload 含 confidential 抛 ProtocolFallback", () => {
    const t = new NoiseTransport();
    const r = new NoiseHandshake({ role: "responder" });
    r.readMessage(t.handshakeMsg1());
    const msg2 = r.writeMessage(Buffer.from('{"mode":"confidential"}'));
    assert.throws(() => t.handshakeFinish(msg2), ProtocolFallback);
  });

  test("握手前 encrypt/decrypt 抛状态错；正常三段后互通", () => {
    const t = new NoiseTransport();
    assert.throws(() => t.encrypt(Buffer.from("x")), NoiseStateError);
    const r = new NoiseHandshake({ role: "responder" });
    r.readMessage(t.handshakeMsg1());
    r.readMessage(t.handshakeFinish(r.writeMessage()));
    const sr = r.split();
    assert.equal(sr.decrypt(t.encrypt(Buffer.from("hi"))).toString(), "hi");
    assert.equal(t.decrypt(sr.encrypt(Buffer.from("yo"))).toString(), "yo");
    assert.deepEqual(t.remoteStaticPublicKey, r.localStaticPublicKey);
  });
});

// 内存双工 socket 对（模拟 WS 二进制帧有序通道）
function socketPair(): [BinarySocket, BinarySocket] {
  const make = () => {
    const queue: Buffer[] = [];
    const waiters: ((b: Buffer) => void)[] = [];
    return {
      queue,
      waiters,
      push(b: Buffer) {
        const w = waiters.shift();
        if (w) w(b);
        else queue.push(b);
      },
      recv: () =>
        queue.length
          ? Promise.resolve(queue.shift()!)
          : new Promise<Buffer>((res) => waiters.push(res)),
    };
  };
  const a = make();
  const b = make();
  return [
    { send: async (d) => b.push(Buffer.from(d)), recv: a.recv, close: () => {} },
    { send: async (d) => a.push(Buffer.from(d)), recv: b.recv, close: () => {} },
  ];
}

describe("NoiseChannel 帧级通道", () => {
  test("握手 + 超 MAX_NOISE_CHUNK 的 service_req 分片重组双向", async () => {
    const [clientSock, serverSock] = socketPair();
    const server = (async () => {
      const r = new NoiseHandshake({ role: "responder" });
      r.readMessage(await serverSock.recv());
      await serverSock.send(r.writeMessage());
      r.readMessage(await serverSock.recv());
      return r.split();
    })();
    const channel = await NoiseChannel.connect(clientSock);
    const session = await server;

    const bigBody = Buffer.alloc(MAX_NOISE_CHUNK * 2 + 123, 0x61);
    const req = buildServiceRequest(2, 0, "POST", "/chat/stream", bigBody);
    const sent = channel.sendServiceRequest(req);
    // 服务端逐帧解密重组（与 _Conn.reader 同路）
    const { ChunkAssembler } = await import("../src/protocol/wire.js");
    const asm = new ChunkAssembler();
    let whole: Uint8Array | null = null;
    while (!whole) {
      whole = asm.feedPlainFrame(session.decrypt(await serverSock.recv()));
    }
    await sent;
    assert.deepEqual(Buffer.from(whole), Buffer.from(req));

    // 服务端回一个多 chunk 响应明文，channel 重组
    const { chunkServiceRequest } = await import("../src/protocol/wire.js");
    const resp = Buffer.alloc(MAX_NOISE_CHUNK + 10, 0x62);
    for (const chunk of chunkServiceRequest(resp)) {
      await serverSock.send(session.encrypt(chunk));
    }
    assert.deepEqual(await channel.recvServiceResponse(), resp);
  });
});

describe("SOCKS5 编解码与 dial", () => {
  test("greeting/auth/connect 字节形态对齐 Python _SocksOpener", () => {
    assert.deepEqual(socks5Greeting(""), Buffer.from([5, 1, 0]));
    assert.deepEqual(socks5Greeting("u"), Buffer.from([5, 2, 0, 2]));
    assert.deepEqual(
      socks5UserPassAuth("u", "p"),
      Buffer.from([1, 1, 0x75, 1, 0x70]),
    );
    assert.deepEqual(
      socks5ConnectRequest("hatch.metaaivm.com", 443),
      Buffer.concat([
        Buffer.from([5, 1, 0, 3, 18]),
        Buffer.from("hatch.metaaivm.com"),
        Buffer.from([0x01, 0xbb]),
      ]),
    );
    assert.equal(socks5ReplyTailLength(Buffer.from([5, 0, 0, 1])), 6);
    assert.equal(socks5ReplyTailLength(Buffer.from([5, 0, 0, 3, 4])), 7);
    assert.equal(socks5ReplyTailLength(Buffer.from([5, 0, 0, 4])), 18);
  });

  test("socks5Dial 经本地假代理（账密认证）连通并保留多余字节", async () => {
    const seen: Buffer[] = [];
    const server = createServer((sock: Socket) => {
      let stage = 0;
      let buf = Buffer.alloc(0);
      sock.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 0 && buf.length >= 4) {
          seen.push(Buffer.from(buf.subarray(0, 4)));
          buf = buf.subarray(4);
          stage = 1;
          sock.write(Buffer.from([5, 2]));
        }
        if (stage === 1 && buf.length >= 2) {
          const authLen = 2 + buf[1] + 1 + buf[2 + buf[1]];
          if (buf.length < authLen) return;
          seen.push(Buffer.from(buf.subarray(0, authLen)));
          buf = buf.subarray(authLen);
          stage = 2;
          sock.write(Buffer.from([1, 0]));
        }
        if (stage === 2 && buf.length >= 5) {
          const hostLen = buf[4];
          if (buf.length >= 5 + hostLen + 2) {
            seen.push(Buffer.from(buf.subarray(0, 5 + hostLen + 2)));
            stage = 3;
            // 应答 + 紧跟的 "多余字节"，验证 buffered 不丢
            sock.write(
              Buffer.concat([
                Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]),
                Buffer.from("EXTRA"),
              ]),
            );
          }
        }
      });
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    try {
      const port = (server.address() as { port: number }).port;
      const { socket, buffered } = await socks5Dial(
        `socks5h://user1:pw@127.0.0.1:${port}`,
        "hatch.metaaivm.com",
        443,
        5_000,
      );
      assert.deepEqual(seen[0], Buffer.from([5, 2, 0, 2]));
      assert.deepEqual(seen[1], socks5UserPassAuth("user1", "pw"));
      assert.deepEqual(seen[2], socks5ConnectRequest("hatch.metaaivm.com", 443));
      assert.equal(buffered.toString(), "EXTRA");
      socket.destroy();
    } finally {
      server.close();
    }
  });

  test("代理 dialer 骨架明确抛错不直连；无代理选直连 dialer", async () => {
    await assert.rejects(
      () =>
        new ProxiedWsDialerSkeleton().dial("wss://hatch.metaaivm.com/v1/noise", {
          proxyUrl: "socks5h://u:p@127.0.0.1:1080",
        }),
      /未实现/,
    );
    assert.equal(createNoiseWsDialer("").constructor.name, "GlobalWebSocketDialer");
    assert.equal(
      createNoiseWsDialer("socks5://127.0.0.1:1080").constructor.name,
      "ProxiedWsDialerSkeleton",
    );
    await assert.rejects(
      () =>
        createNoiseWsDialer("").dial("wss://127.0.0.1:1/", {
          proxyUrl: "socks5://127.0.0.1:1080",
        }),
      /不支持代理/,
    );
  });
});
