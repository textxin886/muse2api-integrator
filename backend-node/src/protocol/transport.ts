/**
 * 请求构造与可注入 transport 抽象。
 * 对照：muse_protocol.muse_headers / _post_json / resolve_noise_ws_url /
 * GatewayCreds，protocol_kernel._cookie_header / _proxy_url /
 * _download_bytes 的 SSRF 与 cookie 策略。
 *
 * 网络调用全部走注入的 JsonTransport / BytesTransport，单测用 mock，
 * 不真连 muse.ai。代理：Node 内置 fetch(undici) 的 dispatcher 只认
 * http(s) ProxyAgent；SOCKS5 per-account 需自研 agent（Python 版
 * _SocksOpener + websockets proxy=），本批只定接口 ProxyAgentFactory，
 * 实现难度见 README 未移植清单。禁止在此打印/落盘 cookie。
 */
import { randomUUID } from "node:crypto";
import type { AccountRecord } from "./types.js";

export const MUSE_ORIGIN = "https://muse.ai";
export const DEFAULT_NOISE_WS = "wss://hatch.metaaivm.com/v1/noise";
export const NOISE_PATTERN = "Noise_XX_25519_AESGCM_SHA256";
export const MAX_NOISE_CHUNK = 60_000;
export const SERVICE_DAEMON = 0;
export const SERVICE_SENTINEL = 1;

export function cookieHeader(raw: Pick<AccountRecord, "cookies">): string {
  const cookies = raw.cookies ?? {};
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/** 账号 proxy 字段 → 代理 URL（字符串原样；对象拼 server+账密）。 */
export function proxyUrl(raw: Pick<AccountRecord, "proxy">): string {
  const p = raw.proxy;
  if (!p) return "";
  if (typeof p === "string") return p;
  const server = p.server ?? "";
  if (!server) return "";
  const idx = server.indexOf("://");
  const scheme = idx >= 0 ? server.slice(0, idx) : "";
  const host = idx >= 0 ? server.slice(idx + 3) : server;
  const user = p.username ?? "";
  const pw = p.password ?? "";
  if (user) {
    return `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(pw)}@${host}`;
  }
  return server;
}

export type ProxyKind = "none" | "socks5" | "http";
export function proxyKind(url: string): ProxyKind {
  if (!url) return "none";
  if (url.startsWith("socks5://") || url.startsWith("socks5h://")) return "socks5";
  return "http";
}

/**
 * 代理 agent 工厂（未移植实现）：返回可传给 fetch 的 dispatcher
 * （undici Agent 形态，类型上故意用 unknown 避免新增依赖）。
 * http 代理可用 undici ProxyAgent；socks5 需自研 CONNECT/SOCKS5
 * 握手 agent，并同时供 WS 连接复用（Python 版两处各一份实现）。
 */
export interface ProxyAgentFactory {
  createDispatcher(proxyUrl: string): unknown;
}

export function museHeaders(cookie: string): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: MUSE_ORIGIN,
    Referer: `${MUSE_ORIGIN}/`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "sec-ch-ua": '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
  };
}

/** gatewayUrl 归一为 wss://<host>/v1/noise；非官方域回退默认网关。 */
export function resolveNoiseWsUrl(gatewayUrl: string): string {
  const t = (gatewayUrl ?? "").trim();
  let normalized: string;
  if (t.startsWith("wss://") || t.startsWith("ws://")) normalized = t;
  else if (t.startsWith("https://")) normalized = `wss://${t.slice("https://".length)}`;
  else if (t.startsWith("http://")) normalized = `ws://${t.slice("http://".length)}`;
  else if (t.includes(".")) normalized = `wss://${t}`;
  else return DEFAULT_NOISE_WS;
  let p: URL;
  try {
    p = new URL(normalized);
  } catch {
    return DEFAULT_NOISE_WS;
  }
  const host = p.hostname.toLowerCase();
  if (
    host === "hatch.metaaivm.com" ||
    host.endsWith(".metaaivm.com") ||
    host.endsWith(".muse.ai") ||
    host.endsWith(".meta.ai")
  ) {
    return `${p.protocol}//${p.host}/v1/noise`;
  }
  return DEFAULT_NOISE_WS;
}

/** 对照 muse_protocol.GatewayCreds（token 不落盘、不打印）。 */
export class GatewayCreds {
  constructor(
    readonly vmId: string,
    readonly gatewayUrl: string,
    readonly authToken: string,
    readonly notaryToken: string | null = null,
  ) {}

  wsUrl(requestId?: string): string {
    const base = resolveNoiseWsUrl(this.gatewayUrl);
    const q = new URLSearchParams({
      vm_id: this.vmId,
      auth_token: this.authToken,
      app_id: "hatch-web",
      request_id: requestId ?? randomUUID(),
    });
    if (this.notaryToken) q.set("notary_token", this.notaryToken);
    return `${base}?${q.toString()}`;
  }
}

/** 可注入 JSON transport：对照 _post_json（HTTP 错误不抛，回 status）。 */
export interface JsonTransport {
  postJson(
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ status: number; body: unknown }>;
}

/** 可注入字节 transport：媒体/参考图下载（对照 _download_bytes）。 */
export interface BytesTransport {
  getBytes(
    url: string,
    headers: Record<string, string>,
    timeoutMs?: number,
  ): Promise<{ status: number; data: Uint8Array; contentType: string }>;
}

/**
 * 基于 Node 内置 fetch 的默认 transport。dispatcher 由调用方按账号
 * 代理注入（ProxyAgentFactory 产物）；无代理时直连。
 * 注意：fetch 对 4xx/5xx 不抛，与 Python _post_json 语义一致。
 */
export class FetchTransport implements JsonTransport, BytesTransport {
  constructor(
    private readonly dispatcher?: unknown,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private init(extra: Record<string, unknown>): Record<string, unknown> {
    return this.dispatcher === undefined
      ? extra
      : { ...extra, dispatcher: this.dispatcher };
  }

  async postJson(
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<{ status: number; body: unknown }> {
    const resp = await this.fetchFn(
      url,
      this.init({
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      }) as RequestInit,
    );
    const raw = await resp.text();
    if (!raw.trim()) return { status: resp.status, body: {} };
    try {
      return { status: resp.status, body: JSON.parse(raw) as unknown };
    } catch {
      return { status: resp.status, body: raw };
    }
  }

  async getBytes(
    url: string,
    headers: Record<string, string>,
    timeoutMs = 60_000,
  ): Promise<{ status: number; data: Uint8Array; contentType: string }> {
    const resp = await this.fetchFn(
      url,
      this.init({
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      }) as RequestInit,
    );
    const data = new Uint8Array(await resp.arrayBuffer());
    return {
      status: resp.status,
      data,
      contentType: resp.headers.get("content-type") ?? "",
    };
  }
}

const FIRST_PARTY_SUFFIXES = [".muse.ai", ".meta.ai", ".metaaivm.com"];

export function isFirstParty(url: string): boolean {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    host === "muse.ai" ||
    host === "meta.ai" ||
    host === "metaaivm.com" ||
    FIRST_PARTY_SUFFIXES.some((s) => host.endsWith(s))
  );
}

/**
 * 参考图/媒体下载的 SSRF 守卫（对照 _download_bytes）：
 * 只许 http(s)，拒绝 localhost/.local 与私网/回环/链路本地字面 IP。
 * 注意与 Python 版同限：只查字面 IP，不做 DNS 解析防 rebinding。
 */
export function assertPublicHttpUrl(url: string): URL {
  let p: URL;
  try {
    p = new URL(url);
  } catch {
    throw new Error(`不支持的参考图地址: ${url.slice(0, 80)}`);
  }
  if ((p.protocol !== "http:" && p.protocol !== "https:") || !p.hostname) {
    throw new Error(`不支持的参考图地址: ${url.slice(0, 80)}`);
  }
  const host = p.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local")) {
    throw new Error("参考图地址指向内网，已拒绝");
  }
  if (isPrivateLiteralIp(host)) {
    throw new Error("参考图地址指向内网，已拒绝");
  }
  return p;
}

function isPrivateLiteralIp(host: string): boolean {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    return false;
  }
  if (host.includes(":")) {
    const h = host.toLowerCase();
    return (
      h === "::1" ||
      h === "::" ||
      h.startsWith("fe80:") ||
      h.startsWith("fc") ||
      h.startsWith("fd")
    );
  }
  return false;
}

/**
 * 下载请求头策略：media_grant 直链自带授权不带 cookie；
 * 仅第一方域带 cookie + Origin/Referer。
 */
export function downloadHeaders(url: string, cookie: string): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "Mozilla/5.0",
    Accept: "*/*",
  };
  if (cookie && !url.includes("media_grant=") && isFirstParty(url)) {
    headers.Cookie = cookie;
    headers.Origin = MUSE_ORIGIN;
    headers.Referer = `${MUSE_ORIGIN}/`;
  }
  return headers;
}
