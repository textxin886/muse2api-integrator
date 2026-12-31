/**
 * 鉴权（A 路骨架）：管理密码 + 会话 Cookie + 管理密钥，口径对齐 auth.py。
 *
 * - 密码存 data/auth.json {salt, hash, created_at}，PBKDF2-HMAC-SHA256
 *   200,000 轮、salt 16 字节 hex —— 旧密码可直接验，不要求重设。
 * - 会话存 SQLite auth_sessions 表（只存令牌 SHA256，旧 auth-sessions.json 首次导入保留备份），
 *   只存哈希；Cookie 名 wb_session，HttpOnly、SameSite=Lax、https 时
 *   Secure（看 x-forwarded-proto）；记住 30 天，不记住服务端 12 小时
 *   且 Cookie 不带 Max-Age。
 * - 管理密钥：Authorization: Bearer 或 x-api-key 对 config.adminKey
 *   （MUSE2API_KEY / UPSTREAM_API_KEY / .env 兜底，见 config.ts）。
 * - guard 口径见 app.ts：/api/* 除公开集外要会话（画布 API 前缀可
 *   管理密钥），/admin/* 会话或管理密钥，浏览器 HTML 未登录 302 回 /。
 */
import {
  createHash,
  pbkdf2Sync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { AppConfig } from "./config.js";
import { HttpError, Store, type JsonObject } from "./store.js";
import { getDb } from "./db.js";

export const SESSION_COOKIE = "wb_session";
export const REMEMBER_TTL = 30 * 86400;
export const SESSION_TTL = 12 * 3600;

/** guard 放行的 /api 公开路径（auth.py PUBLIC）。 */
export const PUBLIC_API_PATHS = new Set([
  "/api/auth/status",
  "/api/auth/setup",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/reset-password",
  "/api/health",
]);

/**
 * 无限画布同源代理 API 前缀（auth.py CANVAS_API_PREFIXES）：
 * 登录会话或管理密钥任一可进。
 */
export const CANVAS_API_PREFIXES = [
  "/api/storage",
  "/api/storage-inspection",
  "/api/channels",
  "/api/models",
  "/api/plugins",
  "/api/assets",
  "/api/workspace-config",
  "/api/network",
  "/api/archive",
  "/api/tools",
  "/api/canvas-pro/",
];

export type Headers = Record<string, string | string[] | undefined>;

/** 接受 headers 本身或带 .headers 的请求对象（模块路 authorize 传 req）。 */
export type HeadersLike = Headers | { headers: Headers };

export function normalizeHeaders(input: HeadersLike): Headers {
  const maybe = input as { headers?: unknown };
  if (maybe && typeof maybe.headers === "object" && maybe.headers !== null) {
    return maybe.headers as Headers;
  }
  return input as Headers;
}

export function headerValue(headers: Headers, name: string): string {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
}

export function parseCookies(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of headerValue(headers, "cookie").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      if (k) out[k] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function hashPassword(pw: string, saltHex: string): string {
  return pbkdf2Sync(pw, Buffer.from(saltHex, "hex"), 200_000, 32, "sha256").toString(
    "hex",
  );
}

function tokenHash(tok: string): string {
  return createHash("sha256").update(tok).digest("hex");
}

interface SessionRecord {
  exp: number;
  remember: boolean;
}

export class AuthService {
  readonly config: AppConfig;
  readonly store: Store;

  constructor(config: AppConfig, store: Store) {
    this.config = config;
    this.store = store;
  }

  private authFile(): string {
    return this.store.path("auth.json");
  }

  private db() {
    return getDb(this.config.dataDir);
  }

  hasPassword(): boolean {
    const d = this.store.readJson<JsonObject>(this.authFile(), {});
    return Boolean(d.hash);
  }

  verify(pw: string): boolean {
    const d = this.store.readJson<JsonObject>(this.authFile(), {});
    if (!d.hash || !d.salt || !pw) return false;
    try {
      return safeEqual(hashPassword(pw, String(d.salt)), String(d.hash));
    } catch {
      return false;
    }
  }

  setPassword(pw: string): void {
    const salt = randomBytes(16).toString("hex");
    this.store.writeJson(this.authFile(), {
      salt,
      hash: hashPassword(pw, salt),
      created_at: Math.floor(Date.now() / 1000),
    });
  }


  createSession(remember: boolean): { token: string; ttl: number } {
    const token = randomBytes(32).toString("base64url");
    const ttl = remember ? REMEMBER_TTL : SESSION_TTL;
    const now = Math.floor(Date.now() / 1000);
    this.db().pruneSessions(now);
    this.db().putSession(tokenHash(token), now + ttl, Boolean(remember));
    return { token, ttl };
  }

  clearAllSessions(): void {
    this.db().clearSessions();
  }

  destroySession(input: HeadersLike): void {
    const tok = parseCookies(normalizeHeaders(input))[SESSION_COOKIE] ?? "";
    if (!tok) return;
    this.db().deleteSession(tokenHash(tok));
  }

  isAuthed(input: HeadersLike): boolean {
    const tok = parseCookies(normalizeHeaders(input))[SESSION_COOKIE] ?? "";
    if (!tok) return false;
    const s = this.db().getSession(tokenHash(tok));
    return Boolean(s && Number(s.exp) > Date.now() / 1000);
  }

  /** 管理密钥校验：Bearer 或 x-api-key，未配置密钥一律不通过。 */
  apiKeyOk(input: HeadersLike): boolean {
    const key = this.config.adminKey;
    if (!key) return false;
    const headers = normalizeHeaders(input);
    const auth = headerValue(headers, "authorization");
    const given =
      (auth.startsWith("Bearer ") ? auth.slice(7).trim() : "") ||
      headerValue(headers, "x-api-key");
    return Boolean(given) && safeEqual(given, key);
  }

  /** 会话或管理密钥（画布同源代理 / canvas-pro 入口口径）。 */
  authedOrKey(input: HeadersLike): boolean {
    return this.isAuthed(input) || this.apiKeyOk(input);
  }

  /**
   * 模块路 authorize 的 v1/mcp 类别优先挑此名：通过回 true，
   * 不通过抛带 code 的 401，保住 OpenAI 错误形 invalid_api_key。
   */
  requireApiKey(input: HeadersLike): boolean {
    if (this.apiKeyOk(input)) return true;
    throw Object.assign(new HttpError(401, "管理密钥不正确"), {
      code: "invalid_api_key",
    });
  }

  /**
   * 模块路 authorize 的 canvas/chat 类别优先挑此名：通过回 true，
   * 不通过抛 401（文案同画布同源代理口径）。
   */
  sessionOrApiKey(input: HeadersLike): boolean {
    if (this.authedOrKey(input)) return true;
    throw Object.assign(
      new HttpError(401, "请先用管理密码登录工作台，或携带管理密钥"),
      { code: "unauthorized" },
    );
  }

  /** https 判定：宝塔 nginx 只给 X-Scheme、不给 X-Forwarded-Proto，两者都认。 */
  private isHttps(headers: Headers): boolean {
    return (
      headerValue(headers, "x-forwarded-proto").split(",")[0].trim() === "https" ||
      headerValue(headers, "x-scheme") === "https" ||
      headerValue(headers, "origin").startsWith("https://") ||
      headerValue(headers, "referer").startsWith("https://")
    );
  }

  sessionCookieHeader(
    headers: Headers,
    token: string,
    ttl: number,
    remember: boolean,
  ): string {
    const secure = this.isHttps(headers);
    // https 下 SameSite=None;Secure：画布在 iframe 内 fetch 同源 API，
    // Lax 在跨站嵌入/浏览器跟踪防护下会被拦，None 才保证 iframe 带 cookie。
    // http 本地开发无 Secure 可用，保持 Lax。
    const parts = [
      `${SESSION_COOKIE}=${token}`,
      "Path=/",
      "HttpOnly",
      secure ? "SameSite=None" : "SameSite=Lax",
    ];
    if (remember) {
      parts.push(`Max-Age=${ttl}`);
      parts.push(`Expires=${new Date(Date.now() + ttl * 1000).toUTCString()}`);
    }
    if (secure) parts.push("Secure");
    return parts.join("; ");
  }

  /**
   * 已登录会话的 cookie 刷新头（旧 Lax cookie 升级为 None;Secure，
   * 免用户重新登录）；无有效会话回 null。ttl 按会话剩余时长。
   */
  refreshCookieHeader(input: HeadersLike): string | null {
    const headers = normalizeHeaders(input);
    const tok = parseCookies(headers)[SESSION_COOKIE] ?? "";
    if (!tok) return null;
    const s = this.db().getSession(tokenHash(tok));
    if (!s || Number(s.exp) <= Date.now() / 1000) return null;
    const ttl = Math.max(60, Number(s.exp) - Math.floor(Date.now() / 1000));
    return this.sessionCookieHeader(headers, tok, ttl, Boolean(s.remember));
  }

  clearCookieHeader(): string {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
  }

  // ---- 路由层动作（文案/状态码照抄 auth.py） ----

  private checkPwLen(pw: string): void {
    if (!pw) throw new HttpError(400, "管理密码不能为空");
  }

  setup(body: JsonObject, headers: Headers): { cookie: string } {
    if (this.hasPassword()) {
      throw new HttpError(409, "管理密码已设置，请直接登录");
    }
    const pw = String(body.password ?? "");
    this.checkPwLen(pw);
    this.setPassword(pw);
    const remember = body.remember === undefined ? true : Boolean(body.remember);
    const { token, ttl } = this.createSession(remember);
    return { cookie: this.sessionCookieHeader(headers, token, ttl, remember) };
  }

  login(body: JsonObject, headers: Headers): { cookie: string } {
    if (!this.hasPassword()) {
      throw new HttpError(409, "尚未设置管理密码，请先设置");
    }
    if (!this.verify(String(body.password ?? ""))) {
      throw new HttpError(401, "管理密码不正确");
    }
    // 默认记住 30 天（主人要求登录一次长期免输）；前端显式取消才不记住
    const remember = body.remember === undefined ? true : Boolean(body.remember);
    const { token, ttl } = this.createSession(remember);
    return { cookie: this.sessionCookieHeader(headers, token, ttl, remember) };
  }

  change(body: JsonObject, headers: Headers): { cookie: string } {
    if (!this.isAuthed(headers)) throw new HttpError(401, "请先登录");
    if (!this.verify(String(body.old ?? ""))) {
      throw new HttpError(401, "原管理密码不正确");
    }
    const next = String(body.new ?? "");
    this.checkPwLen(next);
    this.setPassword(next);
    this.clearAllSessions();
    const { token, ttl } = this.createSession(true);
    return { cookie: this.sessionCookieHeader(headers, token, ttl, true) };
  }

  resetPasswordLocal(
    body: JsonObject,
    headers: Headers,
    clientIp: string,
  ): JsonObject {
    const fwd = headerValue(headers, "x-forwarded-for").split(",")[0].trim();
    const ip = fwd || clientIp;
    if (ip !== "127.0.0.1" && ip !== "::1" && ip !== "::ffff:127.0.0.1") {
      throw new HttpError(
        403,
        "忘记管理密码只能在本机重置：服务器上运行 " +
          "node launcher/reset-password.mjs，或删 data/auth.json 后重启重新设置",
      );
    }
    const next = String(body.new ?? "");
    this.checkPwLen(next);
    this.setPassword(next);
    this.clearAllSessions();
    return { ok: true, note: "管理密码已重置，请用新密码登录" };
  }
}
