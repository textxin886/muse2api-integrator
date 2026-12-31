/**
 * 真实 executor 的网络 transport（第三阶段 A 路）：WS 长连接 + HTTP。
 *
 * 选型（noise/README 建议 A，落地结论）：
 * - `ws`：Node 无带代理/headers/ping 的内置 WS 客户端；ws 支持
 *   agent 注入、maxPayload、ping/pong，与 Python websockets 参数
 *   （max_size=2^24、ping_interval=20、ping_timeout=60、
 *   close_timeout=10）一一对应。
 * - `socks-proxy-agent`：per-account SOCKS5/SOCKS5H（域名在代理端
 *   解析，等价 Python websockets proxy= 与 _SocksOpener 的 ATYP=0x03）。
 * - `https-proxy-agent`：per-account HTTP(S) 代理（Python ProxyHandler）。
 * 三者同为 http.Agent 形态，WS 与 HTTP 共用同一 per-account 代理，
 * 禁止有代理时静默直连（会绕过账号代理、串 IP）。
 *
 * HTTP 不用全局 fetch：undici dispatcher 只认 undici Agent，无法直接
 * 吃 socks/https-proxy-agent；改用 node:http(s).request + agent，
 * 与 Python urllib opener 语义一致（4xx/5xx 回 status 不抛，
 * 仅网络错误抛）。重定向跟随至多 5 跳（下载 media_grant 直链需要；
 * Python _download_bytes 的 urllib 默认跟随）。
 */
import { request as httpRequest, type Agent, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import WebSocket from "ws";

import type { BinarySocket, WsDialOptions, WsDialer } from "../noise/transport.js";
import {
  proxyKind,
  type BytesTransport,
  type JsonTransport,
} from "../protocol/transport.js";

/** 按账号代理 URL 造 agent；无代理返回 undefined（直连）。 */
export function createProxyAgent(proxyUrl: string): Agent | undefined {
  const kind = proxyKind(proxyUrl);
  if (kind === "none") return undefined;
  if (kind === "socks5") return new SocksProxyAgent(proxyUrl);
  return new HttpsProxyAgent(proxyUrl);
}

/**
 * ws + 代理 agent 的真实 dialer，实现 noise/transport.ts 的 WsDialer。
 * 二进制帧进队列，文本帧忽略（Python _Conn.reader 同口径）；
 * ping 保活：每 pingIntervalMs 发 ping，pingTimeoutMs 内无 pong
 * （且无任何帧）则断开，唤醒等待方走重连。
 */
export class WsProxyDialer implements WsDialer {
  async dial(url: string, opts: WsDialOptions = {}): Promise<BinarySocket> {
    const proxyUrl = opts.proxyUrl ?? "";
    const agent = createProxyAgent(proxyUrl);
    const ws = new WebSocket(url, {
      agent,
      headers: opts.headers,
      maxPayload: opts.maxMessageBytes ?? 2 ** 24,
      handshakeTimeout: opts.timeoutMs ?? 20_000,
    });
    const queue: Buffer[] = [];
    const waiters: {
      resolve: (b: Buffer) => void;
      reject: (e: Error) => void;
    }[] = [];
    let failure: Error | null = null;
    let pingTimer: NodeJS.Timeout | null = null;
    let pongTimer: NodeJS.Timeout | null = null;
    const clearTimers = (): void => {
      if (pingTimer) clearInterval(pingTimer);
      if (pongTimer) clearTimeout(pongTimer);
      pingTimer = pongTimer = null;
    };
    const fail = (e: Error): void => {
      if (!failure) failure = e;
      clearTimers();
      for (const w of waiters.splice(0)) w.reject(failure);
    };
    const armPongDeadline = (): void => {
      const timeoutMs = opts.pingTimeoutMs ?? 60_000;
      if (pongTimer) clearTimeout(pongTimer);
      pongTimer = setTimeout(() => {
        fail(new Error("noise ws: ping 超时，连接已断开"));
        ws.terminate();
      }, timeoutMs);
      pongTimer.unref?.();
    };
    ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return; // 文本帧忽略
      armPongDeadline();
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const w = waiters.shift();
      if (w) w.resolve(buf);
      else queue.push(buf);
    });
    ws.on("pong", armPongDeadline);
    ws.on("error", (e: Error) => fail(new Error(`noise ws: ${e.message}`)));
    ws.on("close", () => fail(new Error("noise ws: 连接已关闭")));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("noise ws: 连接超时"));
      }, opts.timeoutMs ?? 20_000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (e: Error) => {
        clearTimeout(timer);
        reject(new Error(`noise ws: 连接失败 ${e.message}`));
      });
    });
    const pingIntervalMs = opts.pingIntervalMs ?? 20_000;
    if (pingIntervalMs > 0) {
      armPongDeadline();
      pingTimer = setInterval(() => {
        try {
          ws.ping();
        } catch {
          fail(new Error("noise ws: ping 失败，连接已断开"));
          ws.terminate();
        }
      }, pingIntervalMs);
      pingTimer.unref?.();
    }
    return {
      send: (data: Uint8Array) =>
        new Promise<void>((resolve, reject) => {
          if (failure) return reject(failure);
          ws.send(data, { binary: true }, (e) =>
            e ? reject(new Error(`noise ws: 发送失败 ${e.message}`)) : resolve(),
          );
        }),
      recv: () =>
        queue.length
          ? Promise.resolve(queue.shift() as Buffer)
          : failure
            ? Promise.reject(failure)
            : new Promise<Buffer>((resolve, reject) =>
                waiters.push({ resolve, reject }),
              ),
      close: () => {
        clearTimers();
        try {
          ws.close();
        } catch {
          ws.terminate();
        }
      },
    };
  }
}

export interface HttpTransportOptions {
  /** 响应体上限（字节），超限抛错；默认 128MB（视频下载口径）。 */
  maxResponseBytes?: number;
  maxRedirects?: number;
}

/**
 * per-account HTTP transport：JSON（网关凭据）+ 字节（媒体/参考图下载）。
 * 每次请求按代理新建 agent（连接不跨账号复用，防串代理）。
 */
export class AgentHttpTransport implements JsonTransport, BytesTransport {
  constructor(
    private readonly proxyUrl = "",
    private readonly opts: HttpTransportOptions = {},
  ) {}

  private rawRequest(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: Uint8Array | null,
    timeoutMs: number,
    redirectsLeft: number,
  ): Promise<{ status: number; data: Buffer; contentType: string }> {
    return new Promise((resolve, reject) => {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        reject(new Error(`不支持的请求地址: ${url.slice(0, 80)}`));
        return;
      }
      const isHttps = target.protocol === "https:";
      if (!isHttps && target.protocol !== "http:") {
        reject(new Error(`不支持的请求地址: ${url.slice(0, 80)}`));
        return;
      }
      const req = (isHttps ? httpsRequest : httpRequest)(
        target,
        {
          method,
          headers: {
            ...headers,
            ...(body ? { "Content-Length": String(body.length) } : {}),
          },
          agent: createProxyAgent(this.proxyUrl),
          timeout: timeoutMs,
        },
        (res: IncomingMessage) => {
          const status = res.statusCode ?? 0;
          const location = res.headers.location;
          if (
            redirectsLeft > 0 &&
            location &&
            [301, 302, 303, 307, 308].includes(status)
          ) {
            res.resume();
            const nextMethod =
              status === 303 || ((status === 301 || status === 302) && method === "POST")
                ? "GET"
                : method;
            resolve(
              this.rawRequest(
                nextMethod,
                new URL(location, target).toString(),
                headers,
                nextMethod === "GET" ? null : body,
                timeoutMs,
                redirectsLeft - 1,
              ),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const max = this.opts.maxResponseBytes ?? 128 * 1024 * 1024;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > max) {
              req.destroy(new Error(`响应超过 ${Math.floor(max / 1024 / 1024)}MB 上限`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () =>
            resolve({
              status,
              data: Buffer.concat(chunks),
              contentType: String(res.headers["content-type"] ?? ""),
            }),
          );
          res.on("error", reject);
        },
      );
      req.on("timeout", () =>
        req.destroy(new Error(`HTTP 请求超时（${timeoutMs}ms）`)),
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  async postJson(
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<{ status: number; body: unknown }> {
    const { status, data } = await this.rawRequest(
      "POST",
      url,
      headers,
      Buffer.from(JSON.stringify(body)),
      timeoutMs,
      this.opts.maxRedirects ?? 5,
    );
    const raw = data.toString("utf-8");
    if (!raw.trim()) return { status, body: {} };
    try {
      return { status, body: JSON.parse(raw) as unknown };
    } catch {
      return { status, body: raw };
    }
  }

  async getBytes(
    url: string,
    headers: Record<string, string>,
    timeoutMs = 60_000,
  ): Promise<{ status: number; data: Uint8Array; contentType: string }> {
    const { status, data, contentType } = await this.rawRequest(
      "GET",
      url,
      headers,
      null,
      timeoutMs,
      this.opts.maxRedirects ?? 5,
    );
    return { status, data: new Uint8Array(data), contentType };
  }
}

export type HttpTransportFactory = (
  proxyUrl: string,
) => JsonTransport & BytesTransport;

export const defaultHttpTransportFactory: HttpTransportFactory = (proxyUrl) =>
  new AgentHttpTransport(proxyUrl);
