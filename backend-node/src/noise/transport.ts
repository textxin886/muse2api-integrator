/**
 * WS / SOCKS5 接入骨架（不接真实账号；真实联调见 README 未验项）。
 *
 * 对照 Python 版：
 *   - protocol_kernel._connect：websockets.connect(url, proxy=per-account 代理,
 *     max_size=2**24, ping_interval=20, ping_timeout=60, close_timeout=10)，
 *     随后 Noise 三段握手各占一个 WS 二进制帧；重试时改走默认网关
 *     （URL 构造/重试策略在调用方，见 protocol/transport.ts GatewayCreds）。
 *   - protocol_kernel._Conn.send_req / reader：service_req 按
 *     MAX_NOISE_CHUNK 切 chunk 明文帧，逐帧 encrypt 后各发一个 WS 二进制
 *     消息；收帧逐帧 decrypt 后喂 ChunkAssembler，文本帧忽略。
 *   - protocol_kernel._SocksOpener / proxy_test._socks5：SOCKS5 greeting
 *     （无认证 0x00 / 用户名密码 0x02），CONNECT 用域名 ATYP=0x03
 *     （等价 socks5h，DNS 在代理端解析），默认端口 1080。
 *   - 代理来源：账号 proxy 字段 -> protocol/transport.ts proxyUrl() /
 *     proxyKind()；HTTP(S) 代理给 fetch 用 ProxyAgentFactory（该文件已定
 *     接口），本文件补 WS 侧的 WsDialer 接口，两者共用同一 proxyUrl 字符串。
 */
import { connect as netConnect, type Socket } from "node:net";

import { proxyKind } from "../protocol/transport.js";
import { ChunkAssembler, chunkServiceRequest } from "../protocol/wire.js";
import { NoiseTransport } from "./noise.js";

export class NoiseTransportNotImplementedError extends Error {}

/** 一条有序二进制消息通道（WS 二进制帧的最小抽象）。 */
export interface BinarySocket {
  send(data: Uint8Array): Promise<void>;
  /** 取下一条二进制消息；连接关闭/出错时 reject。文本消息不进此队列。 */
  recv(): Promise<Buffer>;
  close(): void;
}

export interface WsDialOptions {
  /** 账号代理 URL（protocol/transport.ts proxyUrl 产物）；空/缺省直连。 */
  proxyUrl?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** 对照 Python max_size=2**24；实现方应拒绝超限帧。 */
  maxMessageBytes?: number;
  /** 对照 Python ping_interval=20s / ping_timeout=60s（保活防代理空闲断连）。 */
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
}

export interface WsDialer {
  dial(url: string, opts?: WsDialOptions): Promise<BinarySocket>;
}

/**
 * Noise 会话通道：握手 + chunk 帧加解密 + 分片重组。
 * 上层（stream 多路复用、session、重连）对照 protocol_kernel._Conn，
 * 由统筹路在 modules 层实现，本类只管帧级收发。
 */
export class NoiseChannel {
  private readonly assembler = new ChunkAssembler();

  private constructor(
    private readonly socket: BinarySocket,
    private readonly noise: NoiseTransport,
  ) {}

  /** 在已连通的 WS 上跑 initiator 三段握手（msg1 -> msg2 -> msg3）。 */
  static async connect(
    socket: BinarySocket,
    opts: { staticPrivateKey?: Uint8Array } = {},
  ): Promise<NoiseChannel> {
    const noise = new NoiseTransport(opts.staticPrivateKey);
    await socket.send(noise.handshakeMsg1());
    const msg2 = await socket.recv();
    await socket.send(noise.handshakeFinish(msg2)); // confidential 在此抛 ProtocolFallback
    return new NoiseChannel(socket, noise);
  }

  /** 发一个明文 chunk 帧（加密后一个 WS 二进制消息）。 */
  async sendPlainFrame(plain: Uint8Array): Promise<void> {
    await this.socket.send(this.noise.encrypt(plain));
  }

  /** 收一个明文 chunk 帧。 */
  async recvPlainFrame(): Promise<Buffer> {
    return this.noise.decrypt(await this.socket.recv());
  }

  /** 对照 _Conn.send_req：service_req 切片后逐帧加密发送。 */
  async sendServiceRequest(serviceReq: Uint8Array): Promise<void> {
    for (const chunk of chunkServiceRequest(serviceReq)) {
      await this.sendPlainFrame(chunk);
    }
  }

  /** 对照 _Conn.reader 的重组部分：收齐一个完整 service 响应明文。 */
  async recvServiceResponse(): Promise<Buffer> {
    for (;;) {
      const whole = this.assembler.feedPlainFrame(await this.recvPlainFrame());
      if (whole) return Buffer.from(whole);
    }
  }

  get remoteStaticPublicKey(): Buffer | null {
    return this.noise.remoteStaticPublicKey;
  }

  close(): void {
    this.socket.close();
  }
}

// ---------- 直连 WS：Node 全局 WebSocket（无代理路径，真实可用） ----------

interface MinimalWebSocket {
  binaryType: string;
  send(data: Uint8Array): void;
  close(): void;
  addEventListener(type: string, listener: (ev: never) => void): void;
}

/**
 * 基于 Node >=22 全局 WebSocket 的直连 dialer。
 * 限制（骨架期接受，统筹路选型时注意）：
 *   - 不支持代理、不支持自定义 headers、不支持 ping 保活
 *     （浏览器式 API 无 ping）；per-account SOCKS5 必须走下面的代理 dialer。
 *   - maxMessageBytes 只做收帧后检查，无法在分配前拦截。
 */
export class GlobalWebSocketDialer implements WsDialer {
  async dial(url: string, opts: WsDialOptions = {}): Promise<BinarySocket> {
    if (opts.proxyUrl) {
      throw new NoiseTransportNotImplementedError(
        "全局 WebSocket 不支持代理；SOCKS5/HTTP 代理 WS 需代理 dialer（见 README 依赖建议）",
      );
    }
    const WS = (globalThis as { WebSocket?: new (url: string) => MinimalWebSocket })
      .WebSocket;
    if (!WS) throw new NoiseTransportNotImplementedError("当前 Node 无全局 WebSocket");
    const ws = new WS(url);
    ws.binaryType = "arraybuffer";
    const queue: Buffer[] = [];
    const waiters: { resolve: (b: Buffer) => void; reject: (e: Error) => void }[] = [];
    let failure: Error | null = null;
    const fail = (e: Error) => {
      failure ??= e;
      for (const w of waiters.splice(0)) w.reject(failure);
    };
    ws.addEventListener("message", (ev: { data: unknown }) => {
      if (typeof ev.data === "string") return; // 对照 Python reader 忽略文本帧
      const buf = Buffer.from(ev.data as ArrayBuffer);
      if (opts.maxMessageBytes && buf.length > opts.maxMessageBytes) {
        fail(new Error(`noise ws: 帧超限 ${buf.length}B`));
        ws.close();
        return;
      }
      const w = waiters.shift();
      if (w) w.resolve(buf);
      else queue.push(buf);
    });
    ws.addEventListener("error", () => fail(new Error("noise ws: 连接错误")));
    ws.addEventListener("close", () => fail(new Error("noise ws: 连接已关闭")));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("noise ws: 连接超时")),
        opts.timeoutMs ?? 20_000,
      );
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("noise ws: 连接失败"));
      });
    });
    return {
      send: async (data) => ws.send(data),
      recv: () =>
        queue.length
          ? Promise.resolve(queue.shift()!)
          : failure
            ? Promise.reject(failure)
            : new Promise<Buffer>((resolve, reject) =>
                waiters.push({ resolve, reject }),
              ),
      close: () => ws.close(),
    };
  }
}

// ---------- SOCKS5：编解码（纯函数）+ 真实 dial（node:net） ----------

export interface Socks5Proxy {
  host: string;
  port: number;
  username: string;
  password: string;
}

export function parseSocks5ProxyUrl(proxyUrl: string): Socks5Proxy {
  const u = new URL(proxyUrl);
  if (u.protocol !== "socks5:" && u.protocol !== "socks5h:") {
    throw new Error(`noise socks5: 不支持的代理 scheme ${u.protocol}`);
  }
  if (!u.hostname) throw new Error("noise socks5: 代理地址缺主机");
  return {
    host: u.hostname,
    port: u.port ? Number(u.port) : 1080,
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

export function socks5Greeting(username: string): Buffer {
  // 有账密时同时报 0x00 与 0x02（对照 _SocksOpener），无账密只报 0x00。
  return username ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
}

export function socks5UserPassAuth(username: string, password: string): Buffer {
  const u = Buffer.from(username);
  const p = Buffer.from(password);
  if (u.length > 255 || p.length > 255) {
    throw new Error("noise socks5: 用户名/密码超 255B");
  }
  return Buffer.concat([
    Buffer.from([0x01, u.length]),
    u,
    Buffer.from([p.length]),
    p,
  ]);
}

/** CONNECT 请求，ATYP=0x03 域名（代理端解析 DNS，等价 socks5h）。 */
export function socks5ConnectRequest(host: string, port: number): Buffer {
  const h = Buffer.from(host);
  if (h.length === 0 || h.length > 255) throw new Error("noise socks5: 目标主机名异常");
  const tail = Buffer.alloc(2);
  tail.writeUInt16BE(port);
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, tail]);
}

/** CONNECT 应答中 BND.ADDR+BND.PORT 的字节数（不含前 4B 头）。 */
export function socks5ReplyTailLength(headAndMaybeMore: Uint8Array): number {
  if (headAndMaybeMore.length < 4) throw new Error("noise socks5: 应答截断");
  const atyp = headAndMaybeMore[3];
  if (atyp === 0x01) return 4 + 2;
  if (atyp === 0x04) return 16 + 2;
  if (atyp === 0x03) {
    if (headAndMaybeMore.length < 5) throw new Error("noise socks5: 应答截断");
    return 1 + headAndMaybeMore[4] + 2;
  }
  throw new Error(`noise socks5: 未知 ATYP ${atyp}`);
}

export interface Socks5Connection {
  socket: Socket;
  /** 握手期间多读到的字节（应交给后续 TLS/WS 层，不得丢弃）。 */
  buffered: Buffer;
}

/**
 * 经 SOCKS5 代理连到 host:port，返回裸 TCP socket。
 * 后续 TLS（wss）与 WS upgrade 由代理 dialer 实现方接力；
 * 本函数只做 SOCKS5 握手，不含 TLS、不接真实账号。
 */
export async function socks5Dial(
  proxyUrl: string,
  host: string,
  port: number,
  timeoutMs = 15_000,
): Promise<Socks5Connection> {
  const proxy = parseSocks5ProxyUrl(proxyUrl);
  const socket = netConnect({ host: proxy.host, port: proxy.port });
  socket.setTimeout(timeoutMs);
  let buffered = Buffer.alloc(0);
  const readExact = (n: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const tryTake = () => {
        if (buffered.length >= n) {
          const out = Buffer.from(buffered.subarray(0, n));
          buffered = Buffer.from(buffered.subarray(n));
          cleanup();
          resolve(out);
          return true;
        }
        return false;
      };
      const onData = (d: Buffer) => {
        buffered = Buffer.concat([buffered, d]);
        tryTake();
      };
      const onError = (e: Error) => {
        cleanup();
        reject(e);
      };
      const onClose = () => onError(new Error("noise socks5: 代理连接关闭"));
      const onTimeout = () => onError(new Error("noise socks5: 代理握手超时"));
      const cleanup = () => {
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
        socket.off("timeout", onTimeout);
      };
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      socket.on("timeout", onTimeout);
      tryTake();
    });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
      socket.once("timeout", () => reject(new Error("noise socks5: 连代理超时")));
    });
    socket.write(socks5Greeting(proxy.username));
    const greetingReply = await readExact(2);
    if (greetingReply[0] !== 0x05 || greetingReply[1] === 0xff) {
      throw new Error("noise socks5: 代理拒绝认证方式");
    }
    if (greetingReply[1] === 0x02) {
      socket.write(socks5UserPassAuth(proxy.username, proxy.password));
      const authReply = await readExact(2);
      if (authReply[1] !== 0x00) throw new Error("noise socks5: 代理认证失败");
    } else if (greetingReply[1] !== 0x00) {
      throw new Error(`noise socks5: 代理选了未知认证方式 ${greetingReply[1]}`);
    }
    socket.write(socks5ConnectRequest(host, port));
    const head = await readExact(4);
    if (head[0] !== 0x05) throw new Error("noise socks5: 应答版本异常");
    // 先读完 BND 再判 REP，避免把残帧留给上层误读。
    const firstTailByte = head[3] === 0x03 ? await readExact(1) : Buffer.alloc(0);
    const tailLen = socks5ReplyTailLength(Buffer.concat([head, firstTailByte]));
    await readExact(tailLen - firstTailByte.length);
    if (head[1] !== 0x00) throw new Error(`noise socks5: CONNECT 失败 REP=${head[1]}`);
    socket.setTimeout(0);
    return { socket, buffered };
  } catch (e) {
    socket.destroy();
    throw e;
  }
}

// ---------- 代理 WS dialer 骨架 ----------

/**
 * per-account 代理 WS 的接入点（骨架，未实现 upgrade）。
 * 两条落地路线（统筹路二选一，依赖见 README）：
 *   A. 引入 ws + socks-proxy-agent：new WebSocket(url, { agent })，
 *      ping 保活/maxPayload 均有现成支持，与 Python websockets 参数一一对应。
 *   B. 自研：socks5Dial -> tls.connect({ socket, servername }) ->
 *      手写 HTTP Upgrade + WS 帧编解码（客户端掩码/分片/ping-pong/close）。
 * 在选定前 dial 明确抛错，不静默直连（直连会绕过账号代理、串 IP）。
 */
export class ProxiedWsDialerSkeleton implements WsDialer {
  async dial(_url: string, opts: WsDialOptions = {}): Promise<BinarySocket> {
    const kind = proxyKind(opts.proxyUrl ?? "");
    throw new NoiseTransportNotImplementedError(
      `noise ws: ${kind} 代理 WS dialer 未实现（骨架）；禁止回退直连，选型见 src/noise/README.md`,
    );
  }
}

/** 按账号代理选 dialer：无代理直连，有代理走骨架（明确抛错待选型）。 */
export function createNoiseWsDialer(proxyUrl = ""): WsDialer {
  return proxyKind(proxyUrl) === "none"
    ? new GlobalWebSocketDialer()
    : new ProxiedWsDialerSkeleton();
}
