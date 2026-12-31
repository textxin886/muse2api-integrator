/**
 * C 路业务模块共享上下文（内部文件，非路由）。
 *
 * 骨架路通过 registerModules(app, ctx) 注入 ctx，具体形状以骨架为准，
 * 这里全部防御性读取，认以下任一形态：
 *   ctx = {
 *     config?: { dataDir?, adminKey?/apiKey?, canvasUpstream?, shellPort?,
 *                disableAuth? },
 *     dataDir?, adminKey?, canvasUpstream?,          // 顶层直挂也认
 *     store?: { dataDir?, ... },                     // 只取 dataDir，其余不用
 *     auth?: Function | { requireApiKey?/checkApiKey?/apiKeyOk?/
 *                         requireSession?/sessionOrApiKey?/isAuthed?/
 *                         guard?/requireAuth?/check?/verify? },
 *     executor?: Executor | ((kind, input) => Promise<any>),
 *     kernel?/protocol?: 同 executor 别名,
 *   }
 *
 * Executor 约定（真实协议内核由骨架/协议路注入；未注入时用明确标注的
 * mock executor，返回可识别的 [mock] 结果，绝不冒充真实生成）：
 *   chat(input)   -> string | { reply|content|text, account_id? }
 *   image(input)  -> string | { url, media:[{url}] } | Array<...>
 *   video(input)  -> string(url 或任务 id) | { url|remote_url, account_id? }
 *   videoStatus(input) -> string(url) | { status, progress, url, error }
 *   accountsList() / quotaOverview() / protocolSessions(input)
 *   callTool(name, args)   // MCP 兜底
 * input 恒含 kind 与 source，其余字段见各模块调用处。
 * 抛错可带 status/statusCode、code、type，v1 层按 Python _err 形状映射。
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyReply, FastifyRequest } from "fastify";

export type JsonObject = Record<string, unknown>;
export type AuthCategory = "v1" | "mcp" | "canvas" | "chat";

export interface ExecutorInput {
  kind: string;
  source: string;
  [key: string]: unknown;
}

export interface Executor {
  mock?: boolean;
  chat?: (input: ExecutorInput) => Promise<unknown> | unknown;
  image?: (input: ExecutorInput) => Promise<unknown> | unknown;
  video?: (input: ExecutorInput) => Promise<unknown> | unknown;
  videoStatus?: (input: ExecutorInput) => Promise<unknown> | unknown;
  accountsList?: (input: ExecutorInput) => Promise<unknown> | unknown;
  quotaOverview?: (input: ExecutorInput) => Promise<unknown> | unknown;
  protocolSessions?: (input: ExecutorInput) => Promise<unknown> | unknown;
  callTool?: (name: string, args: JsonObject) => Promise<unknown> | unknown;
  [key: string]: unknown;
}

export interface ModuleContext {
  raw: JsonObject;
  config: JsonObject;
  dataDir: string;
  adminKey: string;
  canvasUpstream: string;
  shellPort: number;
  webDir: string;
  accountsFile: string;
  executor: Executor;
  /** true = 未注入真实 executor，正在用 mock（响应头 x-muse-executor: mock） */
  usingMockExecutor: boolean;
  auth: unknown;
  disableAuth: boolean;
}

const asObject = (v: unknown): JsonObject | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : null;

const firstString = (...vals: unknown[]): string => {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
};

function defaultDataDir(): string {
  // src/modules/context.ts -> backend-node 上一级的 data/（工程根 data）
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..", "data");
}

function normalizeUpstream(v: unknown): string {
  const o = asObject(v);
  if (o) {
    const url = firstString(o.url, o.origin, o.baseUrl, o.base_url);
    if (url) return normalizeUpstream(url);
    const host = firstString(o.host, o.hostname) || "127.0.0.1";
    const port = firstString(o.port) || "17372";
    return `http://${host}:${port}`;
  }
  const s = firstString(v);
  if (!s) return "http://127.0.0.1:17372";
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, "");
  return `http://${s.replace(/\/+$/, "")}`;
}

/** 明确标注的 mock executor：文本带 [mock]，媒体为可识别的 mock 数据。 */
export function createMockExecutor(): Executor {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">` +
    `<rect width="100%" height="100%" fill="#23242a"/>` +
    `<text x="50%" y="50%" fill="#f5a623" font-size="42" ` +
    `text-anchor="middle">MOCK IMAGE</text></svg>`;
  return {
    mock: true,
    async chat(input) {
      const msgs = Array.isArray(input.messages) ? input.messages : [];
      const last = [...msgs]
        .reverse()
        .map((m) => asObject(m))
        .find((m) => m?.role === "user");
      const text = firstString(
        last?.content,
        input.message,
        input.prompt,
      ).slice(0, 200);
      return {
        reply: `[mock] 未注入真实 executor，这是 mock 回复。收到：${text}`,
        content: `[mock] 未注入真实 executor，这是 mock 回复。收到：${text}`,
        account_id: (input.accountId as string) || "mock-account",
        mock: true,
      };
    },
    async image(input) {
      return {
        url: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
        media: [
          {
            kind: "image",
            url: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
          },
        ],
        account_id: (input.accountId as string) || "mock-account",
        mock: true,
        prompt: input.prompt,
      };
    },
    async video(input) {
      const payload = Buffer.from(
        `MOCK-VIDEO 未注入真实 executor prompt=${String(input.prompt ?? "")}`,
      ).toString("base64");
      return {
        url: `data:video/mp4;base64,${payload}`,
        account_id: (input.accountId as string) || "mock-account",
        mock: true,
      };
    },
    async videoStatus() {
      return { status: "in_progress", progress: 0, mock: true };
    },
    async accountsList() {
      return {
        accounts: [
          {
            id: "mock-account",
            label: "[mock] 未注入真实 executor",
            enabled: true,
            ok: true,
            mock: true,
          },
        ],
        mock: true,
      };
    },
    async quotaOverview() {
      return { total: 1, usable: 1, cooling: [], accounts: [], mock: true };
    },
    async protocolSessions(input) {
      return {
        account_id: input.accountId ?? null,
        sessions: [],
        mock: true,
        note: "[mock] 未注入真实 executor",
      };
    },
  };
}

const EXECUTOR_ALIASES: Record<string, string[]> = {
  chat: ["chat", "protocolChat", "complete", "chatCompletion"],
  image: ["image", "protocolImage", "generateImage", "imageGenerate"],
  video: ["video", "protocolVideo", "generateVideo", "videoGenerate"],
  videoStatus: ["videoStatus", "protocolVideoStatus", "video_status"],
  accountsList: ["accountsList", "listAccounts", "accounts"],
  quotaOverview: ["quotaOverview", "quota"],
  protocolSessions: ["protocolSessions", "sessions"],
  callTool: ["callTool", "mcpCall", "tool"],
};

export function resolveContext(ctx: unknown): ModuleContext {
  const raw = asObject(ctx) ?? {};
  const config = { ...(asObject(raw.config) ?? {}) };
  const store = asObject(raw.store) ?? {};
  const dataDir =
    firstString(
      config.dataDir,
      config.data_dir,
      config.dataPath,
      raw.dataDir,
      raw.data_dir,
      store.dataDir,
      store.data_dir,
      process.env.MUSE2API_DATA_DIR,
      process.env.MUSE2API_HOME,
    ) || defaultDataDir();
  // config.adminKey 若已由骨架解析（哪怕为空串=未配置）以它为准，
  // 不再回落环境变量，避免骨架显式清空的密钥被复活
  const adminKey =
    typeof config.adminKey === "string"
      ? config.adminKey.trim()
      : firstString(
          config.apiKey,
          config.managementKey,
          config.muse2apiKey,
          raw.adminKey,
          raw.apiKey,
          process.env.MUSE2API_KEY,
          process.env.UPSTREAM_API_KEY,
        );
  const canvasUpstream = normalizeUpstream(
    config.canvasUpstream ??
      config.canvas_upstream ??
      config.canvasProUpstream ??
      raw.canvasUpstream ??
      (process.env.CANVAS_PRO_INTERNAL_PORT
        ? `127.0.0.1:${process.env.CANVAS_PRO_INTERNAL_PORT}`
        : undefined),
  );
  const shellPort =
    Number(
      firstString(
        config.shellPort,
        config.port,
        raw.shellPort,
        process.env.MUSE2API_PORT,
        process.env.SHELL_PORT,
      ),
    ) || 18610;

  const injected =
    raw.executor ?? raw.kernel ?? raw.protocol ?? config.executor ?? null;
  let executor: Executor;
  let usingMockExecutor = false;
  if (typeof injected === "function") {
    const fn = injected as (
      kindOrInput: unknown,
      maybeInput?: unknown,
    ) => Promise<unknown> | unknown;
    executor = {
      chat: (input) => (fn.length >= 2 ? fn("chat", input) : fn(input)),
      image: (input) => (fn.length >= 2 ? fn("image", input) : fn(input)),
      video: (input) => (fn.length >= 2 ? fn("video", input) : fn(input)),
      videoStatus: (input) =>
        fn.length >= 2 ? fn("video_status", input) : fn(input),
      accountsList: (input) =>
        fn.length >= 2 ? fn("accounts_list", input) : fn(input),
      quotaOverview: (input) =>
        fn.length >= 2 ? fn("quota_overview", input) : fn(input),
      protocolSessions: (input) =>
        fn.length >= 2 ? fn("protocol_sessions", input) : fn(input),
      callTool: (name, args) =>
        fn.length >= 2
          ? fn("mcp_tool", { kind: "mcp_tool", source: "mcp", name, args })
          : fn({ kind: "mcp_tool", source: "mcp", name, args }),
    };
  } else if (asObject(injected)) {
    const src = injected as JsonObject;
    executor = { mock: src.mock === true };
    for (const [canonical, aliases] of Object.entries(EXECUTOR_ALIASES)) {
      for (const alias of aliases) {
        if (typeof src[alias] === "function") {
          (executor as JsonObject)[canonical] = (
            src[alias] as (...a: unknown[]) => unknown
          ).bind(src);
          break;
        }
      }
    }
    usingMockExecutor = executor.mock === true;
  } else {
    executor = createMockExecutor();
    usingMockExecutor = true;
  }

  return {
    raw,
    config,
    dataDir: path.resolve(dataDir),
    adminKey,
    canvasUpstream,
    shellPort,
    webDir: firstString(config.webDir, raw.webDir),
    accountsFile: firstString(config.accountsFile, raw.accountsFile),
    executor,
    usingMockExecutor,
    auth: raw.auth ?? config.auth ?? null,
    disableAuth:
      config.disableAuth === true ||
      config.authDisabled === true ||
      raw.disableAuth === true,
  };
}

/** 调 executor 某能力；未实现时抛带 code 的明确错误，不静默假装成功。 */
export async function callExecutor(
  mc: ModuleContext,
  capability: keyof typeof EXECUTOR_ALIASES,
  input: ExecutorInput,
): Promise<unknown> {
  const fn = (mc.executor as JsonObject)[capability];
  if (typeof fn !== "function") {
    const err = new Error(
      `executor 未实现 ${capability}（骨架/协议路需注入 ctx.executor.${capability}）`,
    ) as Error & { status: number; code: string };
    err.status = 503;
    err.code = "executor_not_implemented";
    throw err;
  }
  return await (fn as (i: ExecutorInput) => Promise<unknown>)(input);
}

export function executorText(result: unknown): string {
  if (typeof result === "string") return result;
  const o = asObject(result);
  if (!o) return result == null ? "" : String(result);
  for (const k of ["reply", "content", "text", "output_text", "message"]) {
    if (typeof o[k] === "string") return o[k] as string;
  }
  const choices = o.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const msg = asObject(asObject(choices[0])?.message);
    if (typeof msg?.content === "string") return msg.content;
  }
  return "";
}

export function executorAccountId(result: unknown): string | null {
  const o = asObject(result);
  const v = o?.account_id ?? o?.accountId;
  return typeof v === "string" && v ? v : null;
}

export function errorInfo(e: unknown): {
  status: number;
  message: string;
  code: string;
  type: string;
} {
  const o = asObject(e);
  const rawStatus = Number(o?.status ?? o?.statusCode ?? 0);
  const status =
    rawStatus >= 400 && rawStatus < 600 ? rawStatus : 502;
  const message = (
    e instanceof Error ? e.message : firstString(o?.message, String(e ?? ""))
  ).slice(0, 500);
  const code = firstString(o?.code) || "kernel_error";
  const type =
    firstString(o?.type) ||
    (status === 429
      ? "rate_limit_error"
      : status >= 500
        ? "server_error"
        : "invalid_request_error");
  return { status, message: message || "执行失败", code, type };
}

// ------------------------------------------------------------------ 鉴权

export interface AuthVerdict {
  ok: boolean;
  status: number;
  message: string;
  code: string;
  /** ctx.auth 已自行写响应（reply.sent），调用方不要再写 */
  handled?: boolean;
}

const AUTH_METHODS: Record<AuthCategory, string[]> = {
  v1: [
    "requireApiKey",
    "checkApiKey",
    "apiKeyOk",
    "verifyApiKey",
    "requireAuth",
    "guard",
    "check",
    "verify",
    "isAuthed",
  ],
  mcp: [
    "requireApiKey",
    "checkApiKey",
    "apiKeyOk",
    "verifyApiKey",
    "requireAuth",
    "guard",
    "check",
    "verify",
    "isAuthed",
  ],
  canvas: [
    "authedOrKey",
    "sessionOrApiKey",
    "requireSessionOrApiKey",
    "isAuthed",
    "requireSession",
    "requireAuth",
    "guard",
    "check",
    "verify",
  ],
  chat: [
    "isAuthed",
    "authedOrKey",
    "sessionOrApiKey",
    "requireSessionOrApiKey",
    "isAuthed",
    "requireSession",
    "requireAuth",
    "guard",
    "check",
    "verify",
  ],
};

function headerValue(req: FastifyRequest, name: string): string {
  const v = req.headers[name];
  return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
}

export function presentedKey(req: FastifyRequest, bearerOnly = false): string {
  const auth = headerValue(req, "authorization").trim();
  const bearer = auth.toLowerCase().startsWith("bearer ")
    ? auth.slice(7).trim()
    : "";
  if (bearerOnly) return bearer;
  return bearer || headerValue(req, "x-api-key").trim();
}

function keyMatches(given: string, want: string): boolean {
  if (!given || !want) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

function interpretAuthResult(result: unknown, reply: FastifyReply): AuthVerdict {
  if (reply.sent) {
    return { ok: false, status: reply.statusCode, message: "", code: "", handled: true };
  }
  if (result === false) {
    return { ok: false, status: 401, message: "未授权", code: "unauthorized" };
  }
  if (typeof result === "number" && result >= 400) {
    return { ok: false, status: result, message: "未授权", code: "unauthorized" };
  }
  if (typeof result === "string" && result) {
    return { ok: false, status: 401, message: result, code: "unauthorized" };
  }
  const o = asObject(result);
  if (o && (o.ok === false || o.authed === false || o.authorized === false)) {
    return {
      ok: false,
      status: Number(o.status ?? o.statusCode ?? 401) || 401,
      message: firstString(o.message, o.detail) || "未授权",
      code: firstString(o.code) || "unauthorized",
    };
  }
  return { ok: true, status: 200, message: "", code: "" };
}

/**
 * 鉴权裁决：
 * - ctx.auth 提供时以它为准（函数直接调；对象按类别挑方法），
 *   它可自行写响应（reply.sent）或返回 false/{ok:false} 表示拒绝。
 * - 未提供时：v1/mcp/canvas 用 config.adminKey 兜底（对齐 Python：
 *   v1 未配密钥 503 不裸奔、密钥错 401；mcp 仅 Bearer、错 401；
 *   canvas 会话或管理密钥、无机制 401）。
 * - chat 未提供 ctx.auth 时放行，依赖骨架全局 guard（工作台会话
 *   cookie 的校验口径在骨架 auth 里，本模块不重复实现）；骨架须
 *   二选一提供 ctx.auth 或全局 guard，见回报未对齐清单。
 */
export async function authorize(
  mc: ModuleContext,
  category: AuthCategory,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<AuthVerdict> {
  if (mc.disableAuth) return { ok: true, status: 200, message: "", code: "" };
  // MCP 对齐 Python：仅 Bearer 管理密钥，x-api-key 不算
  if (category === "mcp" && !presentedKey(req, true)) {
    return { ok: false, status: 401, message: "unauthorized", code: "unauthorized" };
  }

  const auth = mc.auth;
  if (typeof auth === "function") {
    try {
      const result = await (
        auth as (r: FastifyRequest, rp: FastifyReply) => Promise<unknown>
      )(req, reply);
      return interpretAuthResult(result, reply);
    } catch (e) {
      const info = errorInfo(e);
      return {
        ok: false,
        status: info.status === 502 ? 401 : info.status,
        message: info.message,
        code: info.code,
        handled: reply.sent,
      };
    }
  }
  const authObj = asObject(auth);
  if (authObj) {
    for (const name of AUTH_METHODS[category]) {
      if (typeof authObj[name] === "function") {
        try {
          // 骨架 AuthService 方法吃 headers 对象，通用 auth 可能吃 req：
          // 传混合对象（顶层即 headers，又带 .headers/.raw/.url/.method）
          const hybrid = {
            ...req.headers,
            headers: req.headers,
            raw: req.raw,
            url: req.url,
            method: req.method,
          };
          const result = await (
            authObj[name] as (
              r: unknown,
              rp: FastifyReply,
            ) => Promise<unknown>
          ).call(authObj, hybrid, reply);
          return interpretAuthResult(result, reply);
        } catch (e) {
          const info = errorInfo(e);
          return {
            ok: false,
            status: info.status === 502 ? 401 : info.status,
            message: info.message,
            code: info.code,
            handled: reply.sent,
          };
        }
      }
    }
    // auth 对象没有可用方法：落到 adminKey 兜底，不假装已鉴权
  }

  if (category === "chat") {
    return { ok: true, status: 200, message: "", code: "" };
  }
  if (category === "v1") {
    if (!mc.adminKey) {
      return {
        ok: false,
        status: 503,
        message: "服务端未配置管理密钥（.env 的 MUSE2API_KEY），/v1 接口未启用",
        code: "server_not_configured",
      };
    }
    if (!keyMatches(presentedKey(req), mc.adminKey)) {
      return {
        ok: false,
        status: 401,
        message:
          "API key 无效或缺失（需 Authorization: Bearer <管理密钥> 或 x-api-key）",
        code: "invalid_api_key",
      };
    }
    return { ok: true, status: 200, message: "", code: "" };
  }
  if (category === "mcp") {
    if (!keyMatches(presentedKey(req, true), mc.adminKey)) {
      return {
        ok: false,
        status: 401,
        message: "unauthorized",
        code: "unauthorized",
      };
    }
    return { ok: true, status: 200, message: "", code: "" };
  }
  // canvas
  if (mc.adminKey && keyMatches(presentedKey(req), mc.adminKey)) {
    return { ok: true, status: 200, message: "", code: "" };
  }
  return {
    ok: false,
    status: 401,
    message: "请先用管理密码登录工作台，或携带管理密钥",
    code: "unauthorized",
  };
}

// ------------------------------------------------------------------ 落盘

const fileLocks = new Map<string, Promise<unknown>>();

/** 同文件串行化读-改-写，避免并发交错（进程内）。 */
export function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(file) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  fileLocks.set(
    file,
    run.catch(() => undefined),
  );
  return run;
}

export async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try {
    const text = await readFile(file, "utf-8");
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** 原子写 JSON：同目录 tmp + rename，0600（对齐 Python _save 口径）。 */
export async function writeJsonFile(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  await writeFile(tmp, JSON.stringify(data, null, 2), {
    encoding: "utf-8",
    mode: 0o600,
  });
  try {
    await chmod(tmp, 0o600);
  } catch {
    /* Windows 等平台尽力而为 */
  }
  await rename(tmp, file);
}

export function dataFile(mc: ModuleContext, name: string): string {
  return path.join(mc.dataDir, name);
}

/** 账号池只读（脱敏）：递归剔 cookie/token/secret/password 类键。 */
export async function loadAccountsSanitized(
  mc: ModuleContext,
): Promise<JsonObject[]> {
  const candidates = [
    ...(mc.accountsFile ? [mc.accountsFile] : []),
    dataFile(mc, "accounts.json"),
    path.join(mc.dataDir, "data", "accounts.json"),
  ];
  for (const file of candidates) {
    const d = await readJsonFile<unknown>(file, null);
    const list = Array.isArray(d)
      ? d
      : Array.isArray(asObject(d)?.accounts)
        ? (asObject(d)?.accounts as unknown[])
        : null;
    if (!list) continue;
    return list
      .map((a) => asObject(a))
      .filter((a): a is JsonObject => !!a && !!a.id)
      .map((a) => sanitize(a) as JsonObject);
  }
  return [];
}

const SENSITIVE_KEY =
  /cookie|token|secret|password|passwd|credential|authorization/i;

export function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize);
  const o = asObject(value);
  if (!o) return value;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(o)) {
    if (SENSITIVE_KEY.test(k)) continue;
    out[k] = sanitize(v);
  }
  return out;
}

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);
export const newId = (prefix = "", len = 12): string =>
  prefix + randomUUID().replace(/-/g, "").slice(0, len);
export { asObject, firstString };
