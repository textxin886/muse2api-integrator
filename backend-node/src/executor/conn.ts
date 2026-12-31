/**
 * 真实 executor 的协议长连接编排（第三阶段 A 路）。
 *
 * 对照 Python protocol_kernel._Conn / _connect / _get_conn / _reconnect：
 * - 每账号+scope 一条 WS 长连接复用，Noise XX 握手后 chunk 帧加解密，
 *   stream_id 多路复用：stream 1 = subscribe 事件流，其余 unary 应答。
 * - 网关凭据经 protocol/wire.fetchGatewayCreds（wake+lease+token+
 *   notary，transport 注入）+ GatewayCredsCache TTL 240s；WS 连接
 *   重试 3 次，第二次起改走默认网关（协议约定）。
 * - session 落盘恢复（sessions.json "<aid>:<scope>"），恢复时重新
 *   订阅同一旁聊；新建 session 后 rename + subscribe + settle 排水。
 * - 断线 reader 唤醒等待方（不静默挂到超时）；media 长等待断线由
 *   media.ts 调 reconnect() 保 session 重订阅、history 捞成品。
 * - 同连接串行锁：媒体生成期间同账号对话排队（Python conn.lock）。
 *
 * 时序参数全部可注入（ExecutorTiming），默认与 Python 一致；
 * 测试注入小值真跑 mock 网关，不改生产口径。
 */
import { NoiseChannel, type WsDialer } from "../noise/transport.js";
import { collectMediaCandidates } from "../protocol/media.js";
import { LineBuffer, parseEventLine } from "../protocol/sse.js";
import {
  DEFAULT_NOISE_WS,
  type BytesTransport,
  type JsonTransport,
} from "../protocol/transport.js";
import type {
  AccountRecord,
  ChatEvent,
  MediaCandidate,
  StreamEvent,
} from "../protocol/types.js";
import {
  GatewayCredsCache,
  chatStreamBody,
  extractSessionId,
  parseServiceResponse,
  serviceForPath,
  subscribeBody,
} from "../protocol/wire.js";

/**
 * service_req 帧构造（与 protocol/wire.buildServiceRequest 字节等价）。
 * 不直接复用它：PbWriter.bytes 用 spread 拼字节数组，body 超 ~100KB
 * （/fs/write 256KB 分片、内联参考图 chat/stream）会栈溢出；
 * 这里用 Buffer.concat 编码，帧结构/字段/header 与 wire 版逐项一致。
 * chunk 切分仍走 NoiseChannel -> chunkServiceRequest（60KB/片安全）。
 */
function pbVarint(v: number | bigint): Buffer {
  let x = BigInt(v);
  const out: number[] = [];
  while (x > 0x7fn) {
    out.push(Number(x & 0x7fn) | 0x80);
    x >>= 7n;
  }
  out.push(Number(x));
  return Buffer.from(out);
}
function pbUint(field: number, v: number | bigint): Buffer {
  return Buffer.concat([pbVarint(BigInt(field << 3)), pbVarint(v)]);
}
function pbBytes(field: number, v: Uint8Array): Buffer {
  return Buffer.concat([
    pbVarint(BigInt((field << 3) | 2)),
    pbVarint(BigInt(v.length)),
    Buffer.from(v),
  ]);
}
function pbString(field: number, v: string): Buffer {
  return pbBytes(field, Buffer.from(v, "utf-8"));
}
export function buildServiceRequestLarge(
  streamId: number,
  service: number,
  verb: string,
  path: string,
  body: Uint8Array = new Uint8Array(0),
): Buffer {
  const header = (k: string, v: string): Buffer =>
    Buffer.concat([pbString(1, k), pbString(2, v)]);
  const appParts = [
    pbString(1, verb),
    pbString(2, path),
    pbBytes(3, header("Accept-Encoding", "identity")),
  ];
  if (verb !== "GET" || body.length > 0) {
    appParts.push(pbBytes(3, header("content-type", "application/json")));
  }
  if (body.length > 0) appParts.push(pbBytes(4, body));
  appParts.push(pbUint(5, 1));
  const frame = Buffer.concat([
    pbUint(1, streamId),
    pbBytes(2, Buffer.concat(appParts)),
  ]);
  const parts: Buffer[] = [];
  if (service !== 0) parts.push(pbUint(1, service));
  parts.push(pbBytes(2, frame));
  return Buffer.concat(parts);
}
import { accountCookieHeader, type SessionStore } from "./accounts.js";
import type { HttpTransportFactory } from "./transport.js";

export interface ExecutorClock {
  /** epoch 毫秒 */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: ExecutorClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** 与 Python protocol_kernel 时序一一对应的可注入参数（毫秒）。 */
export interface ExecutorTiming {
  subscribeSettleMs: number;
  settleMs: number;
  reconnectSettleMs: number;
  connectRetryMs: number;
  unaryPollMs: number;
  chatEventWaitMs: number;
  mediaPollMs: number;
  historyPollIntervalMs: number;
  quietMediaMs: number;
  approvalGraceMs: number;
  quotaQuietMs: number;
  imageGraceMs: number;
  videoGraceMs: number;
  imagePendingGraceMs: number;
  videoPendingGraceMs: number;
  pendingQuietMs: number;
  historyQuietMs: number;
  historyMinAgeMs: number;
}

export const DEFAULT_TIMING: ExecutorTiming = {
  subscribeSettleMs: 1200,
  settleMs: 1500,
  reconnectSettleMs: 800,
  connectRetryMs: 1000,
  unaryPollMs: 100,
  chatEventWaitMs: 15_000,
  mediaPollMs: 2500,
  historyPollIntervalMs: 20_000,
  quietMediaMs: 10_000,
  approvalGraceMs: 30_000,
  quotaQuietMs: 10_000,
  imageGraceMs: 120_000,
  videoGraceMs: 300_000,
  imagePendingGraceMs: 180_000,
  videoPendingGraceMs: 360_000,
  pendingQuietMs: 60_000,
  historyQuietMs: 45_000,
  historyMinAgeMs: 30_000,
};

export interface ExecutorTimeouts {
  connectMs: number;
  handshakeMs: number;
  unaryMs: number;
  chatMs: number;
  imageMs: number;
  videoMs: number;
  credsRounds: number;
}

export const DEFAULT_TIMEOUTS: ExecutorTimeouts = {
  connectMs: 20_000,
  handshakeMs: 30_000,
  unaryMs: 20_000,
  chatMs: 300_000,
  imageMs: 240_000,
  videoMs: 600_000,
  credsRounds: 14,
};

export const SESSION_TITLE = "整合包控制台旁聊";

export class ExecutorTimeoutError extends Error {
  override name = "TimeoutError";
}

export class ExecutorConnectionError extends Error {
  override name = "ConnectionError";
}

/** subscribe 事件队列：null 为断线哨兵，next 超时返回 undefined。 */
export class EventQueue {
  private items: (StreamEvent | null)[] = [];
  private waiters: ((v: StreamEvent | null | undefined) => void)[] = [];

  push(v: StreamEvent | null): void {
    const w = this.waiters.shift();
    if (w) w(v);
    else this.items.push(v);
  }

  drain(): (StreamEvent | null)[] {
    return this.items.splice(0);
  }

  get size(): number {
    return this.items.length;
  }

  next(timeoutMs: number): Promise<StreamEvent | null | undefined> {
    if (this.items.length) {
      return Promise.resolve(this.items.shift() as StreamEvent | null);
    }
    return new Promise((resolve) => {
      const waiter = (v: StreamEvent | null | undefined): void => {
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(undefined);
      }, Math.max(0, timeoutMs));
      this.waiters.push(waiter);
    });
  }
}

/** 串行锁（Python asyncio.Lock）：同连接请求排队，失败不堵队列。 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

export interface ConnDeps {
  dialer: WsDialer;
  httpTransportFactory: HttpTransportFactory;
  credsCache: GatewayCredsCache;
  sessions: SessionStore;
  clock: ExecutorClock;
  timing: ExecutorTiming;
  timeouts: ExecutorTimeouts;
}

export interface AskResult {
  text: string;
  candidates: MediaCandidate[];
  sessionId: string;
  nodeId: string;
}

export class ProtocolConn {
  readonly accountId: string;
  readonly scope: string;
  readonly cookieHeader: string;
  readonly proxyUrl: string;
  readonly transport: JsonTransport & BytesTransport;
  readonly lock = new Mutex();
  events = new EventQueue();
  sessionId: string | null = null;
  subscribed = false;
  sessionRestored = false;
  dead = false;
  deadReason = "";

  private channel: NoiseChannel | null = null;
  private responses = new Map<number, StreamEvent[]>();
  private nextStream = 2;
  private generation = 0;

  constructor(
    readonly account: AccountRecord,
    scope: string,
    proxyUrl: string,
    private readonly deps: ConnDeps,
  ) {
    this.accountId = account.id;
    this.scope = scope;
    this.cookieHeader = accountCookieHeader(account);
    this.proxyUrl = proxyUrl;
    this.transport = deps.httpTransportFactory(proxyUrl);
  }

  get isOpen(): boolean {
    return !!this.channel && !this.dead;
  }

  private get clock(): ExecutorClock {
    return this.deps.clock;
  }

  private get timing(): ExecutorTiming {
    return this.deps.timing;
  }

  /** 建连：取网关凭据 -> WS（重试改默认网关）-> Noise 三段握手 -> reader。 */
  async connect(): Promise<void> {
    if (this.isOpen) return;
    const creds = await this.deps.credsCache.get(
      this.cookieHeader,
      this.transport,
      {
        proxyUrl: this.proxyUrl,
        rounds: this.deps.timeouts.credsRounds,
        sleep: (seconds) => this.clock.sleep(seconds * 1000),
        nowSeconds: this.clock.now() / 1000,
      },
    );
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let url = creds.wsUrl();
      if (attempt > 0) {
        // 按协议约定：重试走默认网关，保留 query（vm_id/token 等）
        const q = new URL(url).search;
        url = DEFAULT_NOISE_WS + q;
      }
      try {
        const socket = await this.deps.dialer.dial(url, {
          proxyUrl: this.proxyUrl,
          timeoutMs: this.deps.timeouts.connectMs,
          maxMessageBytes: 2 ** 24,
          pingIntervalMs: 20_000,
          pingTimeoutMs: 60_000,
        });
        try {
          let timer: NodeJS.Timeout | undefined;
          try {
            this.channel = await Promise.race([
              NoiseChannel.connect(socket),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(new ExecutorTimeoutError("Noise 握手超时")),
                  this.deps.timeouts.handshakeMs,
                );
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        } catch (e) {
          socket.close();
          throw e;
        }
        this.dead = false;
        this.deadReason = "";
        this.startReader();
        return;
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await this.clock.sleep(this.timing.connectRetryMs);
      }
    }
    throw new ExecutorConnectionError(
      `协议 WS 连接失败: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  private startReader(): void {
    const gen = ++this.generation;
    const channel = this.channel as NoiseChannel;
    void (async () => {
      try {
        for (;;) {
          const whole = await channel.recvServiceResponse();
          if (gen !== this.generation) return;
          const ev = parseServiceResponse(whole);
          if (!ev) continue;
          if (ev.streamId === 1) {
            this.events.push(ev);
          } else {
            const list = this.responses.get(ev.streamId) ?? [];
            list.push(ev);
            this.responses.set(ev.streamId, list);
          }
        }
      } catch (e) {
        if (gen !== this.generation) return;
        this.deadReason =
          e instanceof Error ? e.message : String(e || "closed");
        this.dead = true;
        this.events.push(null); // 唤醒等待方，别静默挂到超时
      }
    })();
  }

  close(): void {
    this.generation++;
    this.dead = true;
    this.subscribed = false;
    try {
      this.channel?.close();
    } catch {
      /* 已断 */
    }
    this.channel = null;
    this.events.push(null);
  }

  /** 断线重连：换新 WS/Noise，保留 session 重新订阅（生成在服务端继续）。 */
  async reconnect(): Promise<void> {
    this.generation++;
    try {
      this.channel?.close();
    } catch {
      /* 已断 */
    }
    this.channel = null;
    this.events = new EventQueue();
    this.responses = new Map();
    this.dead = false;
    this.deadReason = "";
    this.subscribed = false;
    await this.connect();
    if (this.sessionId) {
      await this.sendReq(1, "POST", "/chat/subscribe", subscribeBody(this.sessionId));
      this.subscribed = true;
      await this.clock.sleep(this.timing.reconnectSettleMs);
    }
  }

  async sendReq(
    streamId: number,
    verb: string,
    path: string,
    body: Uint8Array = new Uint8Array(0),
  ): Promise<void> {
    if (!this.channel || this.dead) {
      throw new ExecutorConnectionError(
        `协议连接已断开: ${this.deadReason || "closed"}`,
      );
    }
    const req = buildServiceRequestLarge(streamId, serviceForPath(path), verb, path, body);
    await this.channel.sendServiceRequest(req);
  }

  allocStream(): number {
    return this.nextStream++;
  }

  async unary(
    verb: string,
    path: string,
    body: Uint8Array = new Uint8Array(0),
    timeoutMs: number = this.deps.timeouts.unaryMs,
  ): Promise<{ status: number; body: Buffer }> {
    const sid = this.allocStream();
    await this.sendReq(sid, verb, path, body);
    const deadline = this.clock.now() + timeoutMs;
    const chunks: Uint8Array[] = [];
    while (this.clock.now() < deadline) {
      const evs = this.responses.get(sid) ?? [];
      this.responses.delete(sid);
      for (const ev of evs) {
        if (ev.kind === "reset") {
          throw new Error(`reset ${ev.code} ${ev.reason.slice(0, 120)}`);
        }
        chunks.push(ev.body);
        if (ev.endBody) {
          return { status: ev.status, body: Buffer.concat(chunks) };
        }
      }
      if (this.dead) {
        throw new ExecutorConnectionError(
          `协议连接已断开: ${this.deadReason || "closed"}`,
        );
      }
      await this.clock.sleep(this.timing.unaryPollMs);
    }
    throw new ExecutorTimeoutError(`unary ${path} timeout`);
  }

  private drainEvents(): void {
    this.events.drain();
  }

  async ensureSession(): Promise<string> {
    if (this.sessionId && this.subscribed) return this.sessionId;
    if (this.sessionId) {
      // 落盘恢复的 session：重新订阅同一旁聊
      await this.sendReq(1, "POST", "/chat/subscribe", subscribeBody(this.sessionId));
      await this.clock.sleep(this.timing.subscribeSettleMs);
      this.drainEvents();
      this.subscribed = true;
      return this.sessionId;
    }
    const body = Buffer.from(
      JSON.stringify({
        method: "/api/session/start",
        params: { origin: "fresh", lifecycle: "persistent" },
      }),
    );
    const { body: raw } = await this.unary("POST", "/session/start", body);
    let val: unknown = null;
    try {
      val = JSON.parse(raw.toString("utf-8"));
    } catch {
      val = null;
    }
    const sid = extractSessionId(val);
    if (!sid) throw new Error("session/start 未返回 session_id");
    this.sessionId = sid;
    this.sessionRestored = false;
    this.deps.sessions.set(`${this.accountId}:${this.scope}`, sid);
    try {
      await this.unary(
        "POST",
        "/session/rename",
        Buffer.from(JSON.stringify({ session_id: sid, title: SESSION_TITLE })),
        8_000,
      );
    } catch {
      /* rename 失败不阻断 */
    }
    await this.sendReq(1, "POST", "/chat/subscribe", subscribeBody(sid));
    this.subscribed = true;
    await this.clock.sleep(this.timing.subscribeSettleMs);
    this.drainEvents();
    return sid;
  }

  resetSession(): void {
    this.deps.sessions.set(`${this.accountId}:${this.scope}`, null);
    this.sessionId = null;
    this.subscribed = false;
    this.sessionRestored = false;
  }

  /**
   * 对话发送（Python _Conn.ask）：subscribe 事件流逐行 JSON 解析，
   * delta.text_append 累积，done 后 settle 排水防串话。
   * onDelta/onEvent 为流式回调（上层 SSE 集成用，可选）。
   */
  async ask(
    prompt: string,
    opts: {
      timeoutMs?: number;
      items?: NonNullable<Parameters<typeof chatStreamBody>[1]>["items"];
      onDelta?: (text: string) => void;
      onEvent?: (ev: ChatEvent) => void;
    } = {},
  ): Promise<AskResult> {
    const sid = await this.ensureSession();
    const stream = this.allocStream();
    const { body, nodeId } = chatStreamBody(prompt, {
      sessionId: sid,
      items: opts.items ?? [],
    });
    await this.sendReq(stream, "POST", "/chat/stream", body);
    const timeoutMs = opts.timeoutMs ?? this.deps.timeouts.chatMs;
    const deadline = this.clock.now() + timeoutMs;
    let textParts: string[] = [];
    const candidates: MediaCandidate[] = [];
    const lb = new LineBuffer();
    while (this.clock.now() < deadline) {
      const waitMs = Math.min(
        this.timing.chatEventWaitMs,
        Math.max(0, deadline - this.clock.now()),
      );
      const ev = await this.events.next(waitMs);
      if (ev === undefined) {
        if (this.dead) {
          throw new ExecutorConnectionError(
            `协议连接已断开: ${this.deadReason || "closed"}`,
          );
        }
        continue;
      }
      if (ev === null) {
        throw new ExecutorConnectionError(
          `协议连接已断开: ${this.deadReason || "closed"}`,
        );
      }
      if (ev.kind === "reset") continue;
      for (const line of lb.feed(ev.body, ev.endBody)) {
        const ce = parseEventLine(line);
        if (!ce) continue;
        opts.onEvent?.(ce);
        if (!ce.name.startsWith("message.user")) {
          candidates.push(...collectMediaCandidates(ce.raw));
        }
        if (ce.name === "delta.text_append") {
          textParts.push(ce.textDelta);
          if (ce.textDelta) opts.onDelta?.(ce.textDelta);
        } else if (ce.done && ce.textDelta) {
          textParts = [ce.textDelta];
        }
        if (ce.done) {
          await this.clock.sleep(this.timing.settleMs);
          this.drainEvents();
          return {
            text: textParts.join("").trim(),
            candidates,
            sessionId: sid,
            nodeId,
          };
        }
      }
    }
    throw new ExecutorTimeoutError("协议对话超时");
  }
}
