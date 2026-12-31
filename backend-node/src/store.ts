/**
 * 数据层（A 路骨架）：data/*.json 原子读写 + 账号池只读视图 + 额度聚合。
 *
 * 兼容口径对齐 Python（docs/FASTIFY-MIGRATION.md §6）：
 * - JSON UTF-8、中文不转义；写盘同目录临时文件 + rename 原子替换，0600。
 * - accounts.json 顶层 list 或 {"accounts":[...]} 包装都认，兼容
 *   data/data/accounts.json 嵌套布局；文件损坏抛错且绝不覆盖原文件。
 * - public 视图脱敏同 accounts.py：无 cookies、代理只给
 *   has_password/masked、递归剔 token/secret 类键、未知字段保留。
 * - 额度分/看板聚合照抄 console.py quota_score / quota_overview。
 * 账号增删改、验活、刷额度等写路径不在骨架内（模块路接管）。
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig } from "./config.js";

export type JsonObject = Record<string, unknown>;

/** 带 HTTP 状态的业务错误，app.ts 统一转 {"detail": ...}。 */
export class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export class Store {
  readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  path(name: string): string {
    return join(this.config.dataDir, name);
  }

  /** 读 JSON，缺失/损坏回 fallback（auth/console/ledger 等口径）。 */
  readJson<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(file, "utf-8")) as T;
    } catch {
      return fallback;
    }
  }

  /** 原子写 JSON：同目录临时文件 + fsync + rename，0600。 */
  writeJson(file: string, data: unknown, indent?: number): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = join(
      dirname(file),
      `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
    );
    const text =
      indent === undefined
        ? JSON.stringify(data)
        : JSON.stringify(data, null, indent) + "\n";
    try {
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeFileSync(fd, text, "utf-8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } finally {
      if (existsSync(tmp)) {
        try {
          unlinkSync(tmp);
        } catch {
          /* 尽力清理 */
        }
      }
    }
  }

  // ---- 账号池只读 ----

  accountsFile(): string {
    if (this.config.accountsFile) return this.config.accountsFile;
    const main = this.path("accounts.json");
    const nested = join(this.config.dataDir, "data", "accounts.json");
    if (!existsSync(main) && existsSync(nested)) return nested;
    return main;
  }

  /**
   * 读原始账号列表。损坏抛 HttpError(400) 且不覆盖原文件，
   * 对齐 accounts.py AccountStoreError（main.py 异常处理器转 400 detail）。
   */
  readRawAccounts(): JsonObject[] {
    const file = this.accountsFile();
    if (!existsSync(file)) return [];
    let raw: string;
    try {
      raw = readFileSync(file, "utf-8");
    } catch (e) {
      throw new HttpError(400, `读 accounts.json 失败：${(e as Error).message}`);
    }
    if (!raw.trim()) return [];
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new HttpError(400, "accounts.json 不是合法 JSON，未覆盖原文件");
    }
    let accounts: unknown;
    if (Array.isArray(data)) {
      accounts = data;
    } else if (data && typeof data === "object") {
      accounts = (data as JsonObject).accounts;
      if (!Array.isArray(accounts)) {
        throw new HttpError(
          400,
          "accounts.json 顶层 dict 缺 accounts 列表，未覆盖",
        );
      }
    } else {
      throw new HttpError(400, "accounts.json 顶层应为列表，未覆盖");
    }
    if (!(accounts as unknown[]).every((a) => a && typeof a === "object")) {
      throw new HttpError(400, "accounts.json 含非对象账号条目，未覆盖");
    }
    return accounts as JsonObject[];
  }

  /** 脱敏 public 列表 + proxy_source 三态推导（main.py /api/accounts）。 */
  listPublicAccounts(): JsonObject[] {
    const now = Math.floor(Date.now() / 1000);
    const st = this.proxyState();
    const overrides = new Set(st.overrides);
    return this.readRawAccounts().map((raw) => {
      const a = publicAccount(raw, now);
      const server = proxyServerOf(a);
      a.proxy_masked = server ? maskProxy(server) : "";
      if (typeof a.id === "string" && overrides.has(a.id) && server) {
        a.proxy_source = "individual";
      } else if (st.global && (!server || server === st.global)) {
        a.proxy_source = "global";
      } else if (server) {
        a.proxy_source = "individual";
      } else {
        a.proxy_source = "none";
      }
      return a;
    });
  }

  proxyState(): { global: string; overrides: string[] } {
    const d = this.readJson<JsonObject>(this.path("proxy.json"), {});
    return {
      global: typeof d.global === "string" ? d.global : "",
      overrides: Array.isArray(d.overrides)
        ? d.overrides.map((x) => String(x))
        : [],
    };
  }

  consoleState(): JsonObject {
    return this.readJson<JsonObject>(this.path("console.json"), {
      active_account_id: null,
    });
  }
}

// ---- 脱敏（accounts.py public_account 等价物） ----

const SECRET_KEYS = new Set([
  "cookies",
  "cookie_header",
  "cookie",
  "password",
  "passwd",
  "auth_token",
  "notary_token",
  "token",
  "access_token",
  "refresh_token",
  "secret",
  "api_key",
  "authorization",
]);

const ESSENTIAL_COOKIES = ["hatch_sess"];
const ONE_TAP_COOKIE = "__Host-hatch_one_tap";
const DEVICE_COOKIE = "hatch_native_auth_device";
const VML_TTL = 2 * 86400;

function isPos(v: unknown): boolean {
  const n = Number(v);
  return Number.isFinite(n) && Math.trunc(n) > 0;
}

function scrub(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(scrub);
  if (obj && typeof obj === "object") {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(obj as JsonObject)) {
      if (!SECRET_KEYS.has(k.toLowerCase())) out[k] = scrub(v);
    }
    return out;
  }
  return obj;
}

interface NormalizedProxy {
  server: string;
  username: string;
  password: string;
}

const PROXY_SCHEMES = new Set(["http", "https", "socks5", "socks5h"]);

/** 归一代理为 {server, username, password}；格式不对抛错（同 normalize_proxy）。 */
export function normalizeProxy(value: unknown): NormalizedProxy | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "object" && Object.keys(value as object).length === 0)
    return null;
  const obj: JsonObject =
    typeof value === "string" ? { server: value } : (value as JsonObject);
  if (!obj || typeof obj !== "object") {
    throw new Error("代理格式不对，应为 socks5h://用户:密码@主机:端口");
  }
  const server = String(obj.server ?? "").trim();
  if (!server) return null;
  let username = String(obj.username ?? "");
  let password = String(obj.password ?? "");
  let url: URL;
  try {
    url = new URL(server);
    const scheme = url.protocol.replace(/:$/, "").toLowerCase();
    if (
      !PROXY_SCHEMES.has(scheme) ||
      !url.hostname ||
      (url.pathname !== "" && url.pathname !== "/") ||
      url.search ||
      url.hash ||
      /\s/.test(server)
    ) {
      throw new Error("bad proxy");
    }
    const port =
      Number(url.port) ||
      (scheme.startsWith("socks") ? 1080 : scheme === "https" ? 443 : 80);
    if (!(port >= 1 && port <= 65535)) throw new Error("bad proxy");
    if (url.username) {
      username = decodeURIComponent(url.username);
      password = decodeURIComponent(url.password);
    }
    const host =
      url.hostname.includes(":") && !url.hostname.startsWith("[")
        ? `[${url.hostname}]`
        : url.hostname;
    return { server: `${scheme}://${host}:${port}`, username, password };
  } catch {
    throw new Error("代理地址格式不对，应为 socks5h://用户:密码@主机:端口");
  }
}

/** 含凭据完整代理 URL（仅服务端内部/脱敏推导用，勿直接返回前端）。 */
export function proxyUrlOf(accountOrProxy: unknown): string {
  let pr: unknown = accountOrProxy;
  if (
    pr &&
    typeof pr === "object" &&
    "proxy" in (pr as JsonObject)
  ) {
    pr = (pr as JsonObject).proxy;
  }
  if (!pr) return "";
  if (typeof pr === "string") return pr.trim();
  if (typeof pr !== "object") return "";
  const obj = pr as JsonObject;
  const server = String(obj.server ?? "").trim();
  if (!server) return "";
  const user = String(obj.username ?? "");
  const pw = String(obj.password ?? "");
  if (user && !server.includes("@")) {
    try {
      const x = new URL(server.includes("://") ? server : `socks5h://${server}`);
      const netloc =
        `${encodeURIComponent(user)}:${encodeURIComponent(pw)}@` +
        x.hostname +
        (x.port ? `:${x.port}` : "");
      return `${x.protocol}//${netloc}`;
    } catch {
      return server;
    }
  }
  return server;
}

/** 脱敏代理：scheme://用户:***@主机:端口。 */
export function maskProxy(value: unknown): string {
  const url = typeof value === "string" ? value : proxyUrlOf(value);
  if (!url) return "";
  try {
    const x = new URL(url);
    if (!x.hostname) return "***";
    const cred = x.username ? `${decodeURIComponent(x.username)}:***@` : "";
    return `${x.protocol}//${cred}${x.hostname}${x.port ? `:${x.port}` : ""}`;
  } catch {
    return "***";
  }
}

export function publicProxy(
  proxy: unknown,
): { server: string; username: string; has_password: boolean } | null {
  let pr: NormalizedProxy | null;
  try {
    pr = normalizeProxy(proxy);
  } catch {
    return { server: "***", username: "", has_password: false };
  }
  if (!pr) return null;
  return {
    server: pr.server,
    username: pr.username,
    has_password: Boolean(pr.password),
  };
}

/** 账号实际代理地址（含凭据串，仅供 proxy_source 推导/脱敏）。 */
export function proxyServerOf(a: JsonObject): string {
  const pr = a.proxy;
  if (pr && typeof pr === "object") {
    const obj = pr as JsonObject;
    const server = String(obj.server ?? "").trim();
    if (server && obj.username && !server.includes("@")) {
      // public 视图已无密码，这里拼出的串只用于与全局比对和 mask
      return proxyUrlOf({ proxy: obj });
    }
    return server;
  }
  return String(pr ?? "").trim();
}

function accountExpiry(
  cookiesExp: JsonObject,
  baseTs: unknown,
): number | null {
  let exp: number | null = null;
  if (isPos(cookiesExp.hatch_vml)) {
    exp = Math.trunc(Number(cookiesExp.hatch_vml));
  } else if (baseTs) {
    exp = Math.trunc(Number(baseTs)) + VML_TTL;
  } else {
    const vals = Object.values(cookiesExp)
      .filter(isPos)
      .map((v) => Math.trunc(Number(v)));
    exp = vals.length ? Math.min(...vals) : null;
  }
  if (isPos(cookiesExp.hatch_sess)) {
    const sess = Math.trunc(Number(cookiesExp.hatch_sess));
    exp = exp === null ? sess : Math.min(exp, sess);
  }
  return exp;
}

function oneTapDue(
  cookies: JsonObject,
  cookiesExp: JsonObject,
  now: number,
): boolean {
  if (!cookies[ONE_TAP_COOKIE]) return false;
  const ot = cookiesExp[ONE_TAP_COOKIE];
  if (isPos(ot) && Number(ot) <= now) return false;
  if (!cookies.hatch_sess) return true;
  const checks: Array<[string, number]> = [
    ["hatch_sess", 15 * 86400],
    [DEVICE_COOKIE, 15 * 86400],
    [ONE_TAP_COOKIE, 30 * 86400],
  ];
  return checks.some(([name, threshold]) => {
    const v = cookiesExp[name];
    return isPos(v) && Number(v) - now < threshold;
  });
}

export function publicAccount(
  account: JsonObject,
  now: number = Math.floor(Date.now() / 1000),
): JsonObject {
  const rest: JsonObject = {};
  for (const [k, v] of Object.entries(account)) {
    if (k !== "proxy") rest[k] = v;
  }
  const item = scrub(structuredClone(rest)) as JsonObject;
  const cookies = (account.cookies ?? {}) as JsonObject;
  const ce = (account.cookies_exp ?? {}) as JsonObject;
  item.proxy = publicProxy(account.proxy);
  item.proxy_masked = maskProxy(account);
  item.cookie_count = Object.keys(cookies).length;
  item.essential_ok = ESSENTIAL_COOKIES.every((n) => Boolean(cookies[n]));
  if (isPos(ce.hatch_vml) || isPos(ce.hatch_sess)) {
    item.expires_at = accountExpiry(
      ce,
      account.expiry_anchor ?? account.created_at,
    );
  }
  const expiryFields: Array<[string, string]> = [
    ["vml_expires_at", "hatch_vml"],
    ["sess_expires_at", "hatch_sess"],
    ["onetap_expires_at", ONE_TAP_COOKIE],
    ["device_expires_at", DEVICE_COOKIE],
  ];
  for (const [field, cookie] of expiryFields) {
    item[field] = isPos(ce[cookie]) ? Math.trunc(Number(ce[cookie])) : null;
  }
  item.expires_estimated = !isPos(ce.hatch_vml);
  item.one_tap_ready =
    Boolean(cookies[ONE_TAP_COOKIE]) &&
    (!isPos(ce[ONE_TAP_COOKIE]) || Number(ce[ONE_TAP_COOKIE]) > now);
  item.one_tap_due = oneTapDue(cookies, ce, now);
  const until = Math.trunc(Number(account.video_cooldown_until ?? 0)) || 0;
  item.video_cooldown_until = until > now ? until : null;
  item.video_cooldown_left = Math.max(0, until - now);
  if (until <= now) {
    item.video_cooldown_reason = "";
    item.video_cooldown_kind = "";
  }
  for (const f of ["image_cooldown_until", "quota_cooldown_until"]) {
    const u = Math.trunc(Number(account[f] ?? 0)) || 0;
    item[f] = u > now ? u : null;
  }
  return item;
}

// ---- 额度（console.py quota_score / quota_overview 等价物） ----

const EXTRA_MULT: Record<string, number> = {
  K: 1e3,
  M: 1e6,
  B: 1e9,
  T: 1e12,
};

export function parseExtra(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  const m = /([\d.]+)\s*([KMBT])?/i.exec(String(v).replace(/,/g, ""));
  if (!m) return null;
  return Number.parseFloat(m[1]) * (EXTRA_MULT[(m[2] ?? "").toUpperCase()] ?? 1);
}

export function quotaScore(a: JsonObject): number {
  const q = (a.quota ?? {}) as JsonObject;
  let score = 0;
  const pct = q.weekly_used_pct;
  if (typeof pct === "number") score += Math.max(0, 100 - pct);
  const extra = parseExtra(q.extra_left);
  if (extra) score += Math.log10(extra + 1) * 20;
  if (a.ok === false || a.enabled === false) score -= 10000;
  return Math.round(score * 100) / 100;
}

function expiryAlerts(a: JsonObject, now: number): JsonObject[] {
  const alerts: JsonObject[] = [];
  const q = (a.quota ?? {}) as JsonObject;
  const label = a.label ?? a.id;
  const pct = q.weekly_used_pct;
  if (typeof pct === "number" && pct >= 85) {
    alerts.push({
      account_id: a.id,
      label,
      kind: "weekly_low",
      text: `周额度已用 ${pct}%，${q.weekly_reset ?? ""} 重置`,
    });
  }
  const exp = q.extra_expires;
  if (exp && exp !== "never") {
    alerts.push({
      account_id: a.id,
      label,
      kind: "extra_expiring",
      text: `额外额度 ${q.extra_left ?? ""} ${exp} 到期`,
    });
  }
  for (const [field, name] of [
    ["vml_expires_at", "会话租约"],
    ["expires_at", "会话租约"],
    ["onetap_expires_at", "免密令牌"],
  ] as Array<[string, string]>) {
    const ts = a[field];
    if (typeof ts === "number" && ts - now > 0 && ts - now < 86400) {
      alerts.push({
        account_id: a.id,
        label,
        kind: "session_expiring",
        text: `${name}剩 ${Math.floor((ts - now) / 3600)} 小时`,
      });
      break;
    }
  }
  if (a.ok === false) {
    alerts.push({
      account_id: a.id,
      label,
      kind: "account_bad",
      text: `账号异常：${a.note ?? "验活未通过"}`,
    });
  }
  return alerts;
}

export function quotaOverview(accounts: JsonObject[]): JsonObject {
  const now = Math.floor(Date.now() / 1000);
  let totalExtra = 0;
  let hasExtra = false;
  const weeklyLeft: number[] = [];
  const rows = accounts.map((a) => {
    const q = (a.quota ?? {}) as JsonObject;
    const extra = parseExtra(q.extra_left);
    if (extra !== null) {
      totalExtra += extra;
      hasExtra = true;
    }
    const pct = q.weekly_used_pct;
    const left =
      typeof pct === "number" ? Math.max(0, 100 - pct) : null;
    if (left !== null) weeklyLeft.push(left);
    return {
      id: a.id,
      label: a.label ?? a.id,
      ok: a.ok,
      enabled: a.enabled ?? true,
      plan: q.plan ?? "",
      weekly_used_pct: pct ?? null,
      weekly_left_pct: left,
      weekly_reset: q.weekly_reset ?? "",
      extra_left: q.extra_left ?? "",
      extra_tokens: extra,
      extra_expires: q.extra_expires ?? "",
      quota_checked_at: q.checked_at ?? null,
      score: quotaScore(a),
      proxy_source: a.proxy_source ?? "none",
      proxy_masked: a.proxy_masked ?? "",
    } as JsonObject;
  });
  rows.sort((x, y) => Number(y.score) - Number(x.score));
  return {
    accounts: rows,
    total_accounts: accounts.length,
    usable_accounts: accounts.filter(
      (a) => a.ok && (a.enabled ?? true),
    ).length,
    total_extra_tokens: hasExtra ? totalExtra : null,
    avg_weekly_left_pct: weeklyLeft.length
      ? Math.round(
          (weeklyLeft.reduce((s, v) => s + v, 0) / weeklyLeft.length) * 10,
        ) / 10
      : null,
    best_account_id:
      rows.length && Number(rows[0].score) > -10000 ? rows[0].id : null,
    alerts: accounts.flatMap((a) => expiryAlerts(a, now)),
    generated_at: now,
  };
}
