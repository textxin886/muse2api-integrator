/**
 * 核心路由（A 路骨架）：健康、鉴权、账号池读/额度 GET、静态托管、
 * 无限画布入口与同源代理兜底、未实现接口 501 骨架。
 *
 * 主人定版：旧画布不要了——骨架不保留旧画布入口，点开画布即无限画布。
 * 因此 /canvas.html（含 ?embed=1）、/canvas、/#/canvas 的 iframe 请求
 * 一律 302 到 /canvas-pro，再同源进 /create（无限画布本体）；
 * canvas.html 本体永不吐出，静态托管也拦它。
 *
 * 兜底通配路由（/*）承载 501 骨架 / 画布代理 / SPA fallback：
 * 后续模块（src/modules）注册的具体路由优先级高于通配，可直接接管，
 * 不会与骨架重复注册冲突。骨架已实装的具体路由模块不要重复注册。
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { basename, extname, join, resolve, sep } from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";
import { CANVAS_API_PREFIXES, type AuthService } from "../auth.js";
import {
  HttpError,
  maskProxy,
  quotaOverview,
  quotaScore,
  type JsonObject,
  type Store,
} from "../store.js";

export interface CoreContext {
  config: AppConfig;
  store: Store;
  auth: AuthService;
}

function bodyOf(req: FastifyRequest): JsonObject {
  return req.body && typeof req.body === "object"
    ? (req.body as JsonObject)
    : {};
}

export function registerCoreRoutes(
  app: FastifyInstance,
  ctx: CoreContext,
): void {
  const { config, store, auth } = ctx;

  // ---- 健康（公开，宝塔/反代探活认它） ----
  app.get("/api/health", async () => ({
    shell: "ok",
    kernel: "protocol",
    accounts: store.listPublicAccounts().length,
  }));
  app.get("/healthz", async () => ({ status: "ok", kernel: "protocol" }));
  app.get("/readyz", async () => ({ status: "ok", kernel: "protocol" }));

  // ---- 鉴权（文案/状态码照抄 auth.py） ----
  app.get("/api/auth/status", async (req) => ({
    has_password: auth.hasPassword(),
    authed: auth.isAuthed(req.headers),
  }));
  app.post("/api/auth/setup", async (req, reply) => {
    const { cookie } = auth.setup(bodyOf(req), req.headers);
    return reply.header("set-cookie", cookie).send({ ok: true });
  });
  app.post("/api/auth/login", async (req, reply) => {
    const { cookie } = auth.login(bodyOf(req), req.headers);
    return reply.header("set-cookie", cookie).send({ ok: true });
  });
  app.post("/api/auth/logout", async (req, reply) => {
    auth.destroySession(req.headers);
    return reply
      .header("set-cookie", auth.clearCookieHeader())
      .send({ ok: true });
  });
  app.post("/api/auth/reset-password", async (req) =>
    auth.resetPasswordLocal(bodyOf(req), req.headers, req.ip),
  );
  app.post("/api/auth/change", async (req, reply) => {
    const { cookie } = auth.change(bodyOf(req), req.headers);
    return reply.header("set-cookie", cookie).send({ ok: true });
  });

  // ---- 账号池读 / 额度 GET（脱敏 public 视图，额度为落盘快照） ----
  app.get("/api/accounts", async () => ({
    accounts: store.listPublicAccounts(),
  }));
  // 验活/额度/保活 job 表在骨架阶段无生产者，内存表为空是真实状态
  app.get("/api/accounts/jobs", async () => ({ jobs: [] as JsonObject[] }));
  app.get("/api/status", async () => {
    const accts = store.listPublicAccounts();
    return {
      kernel: "protocol",
      accounts: accts.length,
      usable: accts.filter((a) => a.ok && (a.enabled ?? true)).length,
    };
  });
  app.get("/api/proxy", async () => {
    const g = store.proxyState().global;
    return { has_global: Boolean(g), global_masked: maskProxy(g) };
  });
  app.get("/api/console/accounts", async (req) => {
    const sort = String((req.query as JsonObject)?.sort ?? "quota");
    const accts: JsonObject[] = store
      .listPublicAccounts()
      .map((a) => ({ ...a, quota_score: quotaScore(a) }));
    if (sort === "quota") {
      accts.sort((x, y) => Number(y.quota_score) - Number(x.quota_score));
    } else if (sort === "label") {
      accts.sort((x, y) =>
        String(x.label ?? "").localeCompare(String(y.label ?? "")),
      );
    }
    return {
      accounts: accts,
      active_account_id: store.consoleState().active_account_id ?? null,
      channels: channelStatus(),
    };
  });
  app.get("/api/console/quota", async () =>
    quotaOverview(store.listPublicAccounts()),
  );
  app.get("/api/console/channels", async () => channelStatus());
  // 首页聚合（main.py home_summary 等价：本地文件/快照，单项失败不拖垮整页）
  app.get("/api/home-summary", async () => {
    const accts = store.listPublicAccounts();
    const safe = <T,>(fn: () => T, fallback: T): T => {
      try { return fn(); } catch { return fallback; }
    };
    const media = safe(() => {
      const dir = join(config.dataDir, "media");
      if (!existsSync(dir)) return [] as JsonObject[];
      return readdirSync(dir)
        .map((name) => {
          const st = statSync(join(dir, name));
          return st.isFile()
            ? { name, size: st.size, mtime: Math.floor(st.mtimeMs / 1000), url: `/media/${name}` }
            : null;
        })
        .filter((x) => x !== null)
        .sort((a, b) => Number(b.mtime) - Number(a.mtime));
    }, [] as JsonObject[]);
    const g = store.proxyState().global;
    return {
      health: { shell: "ok", kernel: "protocol", accounts: accts.length },
      accounts: accts,
      quota: safe(() => quotaOverview(accts), null),
      groups: safe(() => {
        const f = join(config.dataDir, "groups.json");
        const v = existsSync(f) ? JSON.parse(readFileSync(f, "utf-8")) : [];
        return Array.isArray(v) ? v.length : Object.keys(v ?? {}).length;
      }, 0),
      proxy: { has_global: Boolean(g), global_masked: maskProxy(g) },
      tasks: safe(() => {
        const f = join(config.dataDir, "tasks.json");
        const v = existsSync(f) ? JSON.parse(readFileSync(f, "utf-8")) : [];
        return (Array.isArray(v) ? v : []).slice(0, 100);
      }, [] as unknown[]),
      media,
      cleanup: null,
    };
  });

  // 登录器同步兼容口：只认管理密钥（guard 已放行会话或密钥，这里再验密钥）
  app.get("/admin/accounts", async (req) => {
    if (!auth.apiKeyOk(req.headers)) {
      throw new HttpError(401, "管理密钥不正确");
    }
    return { accounts: store.listPublicAccounts() };
  });

  // ---- 无限画布状态（探活上游 /health，不拉子进程——守护归模块路） ----
  app.get("/api/canvas-pro/status", async (req) => {
    if (!auth.authedOrKey(req.headers)) {
      throw new HttpError(401, "请先登录工作台");
    }
    const healthy = config.canvasEnabled
      ? await probeCanvas(config.canvasUpstream)
      : false;
    const upstream = new URL(config.canvasUpstream);
    return {
      enabled: config.canvasEnabled,
      available: healthy,
      state: !config.canvasEnabled
        ? "disabled"
        : healthy
          ? "running"
          : "unavailable",
      reason: !config.canvasEnabled
        ? "CANVAS_PRO_ENABLED=0 已关闭"
        : healthy
          ? ""
          : "无限画布服务未就绪（骨架阶段不拉子进程，请确认画布本体已在回环端口运行）",
      proxy_port: config.canvasProxyPort,
      internal_port: Number(upstream.port) || 17372,
      node: process.version,
      upstream: "@basketikun/infinite-canvas@1.0.0",
      upstream_vendored: existsSync(
        join(
          config.rootDir,
          "vendor",
          "infinite-canvas",
          "node_modules",
          "@basketikun",
          "infinite-canvas",
          "dist",
          "index.js",
        ),
      ),
      external: healthy,
      restarts: 0,
      channel_preset: "",
      data_dir: join(config.dataDir, "canvas-pro"),
      // 旧画布已下线（主人定版），不再给 legacy 入口
      legacy_canvas: null,
      same_origin_entry: "/create",
      license: "MIT · Copyright (c) 2026 basketikun",
    };
  });

  // ---- 本地媒体直出（公开口径同 Python，Range 拖进度） ----
  app.get("/media/:name", async (req, reply) => {
    const name = basename(String((req.params as JsonObject).name ?? ""));
    const file = join(config.dataDir, "media", name);
    if (!name || !existsSync(file) || !statSync(file).isFile()) {
      throw new HttpError(404, "媒体不存在");
    }
    const size = statSync(file).size;
    const type = MIME[extname(name).toLowerCase()] ?? "application/octet-stream";
    const range = /^bytes=(\d*)-(\d*)$/.exec(
      String(req.headers.range ?? ""),
    );
    reply.header("accept-ranges", "bytes").type(type);
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        return reply
          .code(416)
          .header("content-range", `bytes */${size}`)
          .send({ detail: "Range 不可满足" });
      }
      return reply
        .code(206)
        .header("content-range", `bytes ${start}-${end}/${size}`)
        .header("content-length", String(end - start + 1))
        .send(createReadStream(file, { start, end }));
    }
    return reply
      .header("content-length", String(size))
      .send(createReadStream(file));
  });

  // ---- 首页（注入本地资源指纹 + no-store，同 perf.render_index） ----
  const indexHandler = async (req: FastifyRequest, reply: FastifyReply) =>
    sendIndex(ctx, req, reply);
  app.get("/", indexHandler);
  app.get("/index.html", indexHandler);

  // ---- 兜底：501 骨架 / 画布同源代理 / 静态 / SPA fallback ----
  app.all("/*", async (req, reply) => fallback(ctx, req, reply));
}

function channelStatus(): JsonObject {
  // 协议内核模块未在骨架内接线，如实报未接入，不回退、不假装可用
  return {
    default_channel: "protocol",
    channels: [
      {
        id: "protocol",
        name: "协议直连",
        available: false,
        note: "协议内核尚未在 Fastify 骨架接线",
      },
    ],
    account_pinning: { protocol: "按 account_id 真会话" },
  };
}

async function probeCanvas(upstream: string): Promise<boolean> {
  try {
    const r = await fetch(`${upstream}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    return r.status === 200;
  } catch {
    return false;
  }
}

// ---- 未实现骨架清单（侧边栏入口 + 矩阵其余路由，命中回 501 不假数据） ----

const NOT_IMPLEMENTED: Array<[string, RegExp]> = [
  // 首页 / 创作台 / 聊天
  ["POST", /^\/api\/chat(\/single)?$/],
  ["POST", /^\/api\/canvas\/(image|video)$/],
  ["GET", /^\/api\/canvas\/task\/[^/]+$/],
  ["GET", /^\/api\/canvas\/workflow$/],
  ["PUT", /^\/api\/canvas\/workflow$/],
  ["GET", /^\/api\/gen\/task\/[^/]+$/],
  // 账号池写路径 / 代理写 / 额度刷新
  ["POST", /^\/api\/accounts$/],
  ["POST", /^\/api\/accounts\/(export|import|keepalive)$/],
  ["POST", /^\/api\/accounts\/[^/]+\/(test|quota|clear-cooldown)$/],
  ["PATCH", /^\/api\/accounts\/[^/]+$/],
  ["DELETE", /^\/api\/accounts\/[^/]+$/],
  ["PUT", /^\/api\/proxy$/],
  ["POST", /^\/api\/console\/quota\/refresh$/],
  ["POST", /^\/api\/console\/switch$/],
  // 控制台聊天 / 群聊
  ["GET", /^\/api\/console\/chat\/[^/]+$/],
  ["POST", /^\/api\/console\/chat(\/[^/]+\/clear)?$/],
  ["GET", /^\/api\/console\/groups$/],
  ["POST", /^\/api\/console\/groups$/],
  ["PUT", /^\/api\/console\/groups\/[^/]+$/],
  ["DELETE", /^\/api\/console\/groups\/[^/]+$/],
  ["POST", /^\/api\/console\/groups\/[^/]+\/(clear|task)$/],
  ["GET", /^\/api\/console\/tasks(\/[^/]+)?$/],
  // 任务 / 媒体 / 台账 / 清理 / 设置 / 更新 / 下载 / 协议透传
  ["GET", /^\/api\/tasks$/],
  ["DELETE", /^\/api\/tasks\/[^/]+$/],
  ["POST", /^\/api\/tasks\/clear$/],
  ["GET", /^\/api\/media$/],
  ["POST", /^\/api\/media\/delete$/],
  ["GET", /^\/api\/ledger$/],
  ["PUT", /^\/api\/ledger$/],
  ["GET", /^\/api\/cleanup\/(status|list)$/],
  ["POST", /^\/api\/cleanup\/run$/],
  ["GET", /^\/api\/settings$/],
  ["PUT", /^\/api\/settings$/],
  ["POST", /^\/api\/settings\/(reveal-key|reset-key)$/],
  ["GET", /^\/api\/update\/check$/],
  ["POST", /^\/api\/update\/(apply|restart)$/],
  ["GET", /^\/api\/downloads\/account-login$/],
  ["GET", /^\/api\/protocol\/[^/]+\/(sessions|fs|approvals|spaces)$/],
  ["POST", /^\/api\/canvas-pro\/restart$/],
  // admin 写 / 对外接口
  ["POST", /^\/admin\/accounts$/],
  ["PATCH", /^\/admin\/accounts\/[^/]+$/],
  ["GET", /^\/v1\/models(\/[^/]+)?$/],
  ["POST", /^\/v1\/(chat\/completions|responses|messages|images\/generations|images\/edits|videos)$/],
  ["GET", /^\/v1\/videos\/[^/]+(\/content)?$/],
  ["POST", /^\/mcp$/],
];

function isNotImplemented(method: string, path: string): boolean {
  return NOT_IMPLEMENTED.some(([m, re]) => m === method && re.test(path));
}

// ---- 无限画布同源路径（canvas_pro SAME_ORIGIN_*，/canvas 归无限画布） ----

const CANVAS_PAGES = ["/create", "/canvas", "/assets", "/prompts", "/skills", "/extensions"];
const CANVAS_STATIC = ["/icons/", "/plugins/", "/agents/", "/sponsors/", "/__plugin_modules__/"];
const CANVAS_FILES = new Set(["/logo.svg", "/config.js", "/plugin-files-sw.js"]);

function isCanvasPath(path: string): boolean {
  if (CANVAS_FILES.has(path)) return true;
  if (CANVAS_API_PREFIXES.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p.endsWith("/") ? p : `${p}/`)))
    return true;
  if (CANVAS_STATIC.some((p) => path.startsWith(p))) return true;
  return CANVAS_PAGES.some((p) => path === p || path.startsWith(`${p}/`));
}

async function fallback(
  ctx: CoreContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply> {
  const { config, auth } = ctx;
  const path = req.url.split("?")[0];
  const method = req.method.toUpperCase();

  // 旧画布入口已下线：点开画布即无限画布（含工作台 iframe 的 embed 请求）
  if (path === "/canvas.html" || path === "/canvas-pro.html") {
    return reply.redirect("/canvas-pro", 302);
  }
  if (path === "/canvas-pro" || path === "/canvas-pro/") {
    if (!auth.authedOrKey(req.headers)) return reply.redirect("/", 302);
    return reply.redirect("/create", 302);
  }

  // 无限画布同源代理（工作台自有静态如 /assets/icons/* 本地优先）
  if (isCanvasPath(path)) {
    if ((method === "GET" || method === "HEAD") && serveStaticFile(ctx, req, reply, path)) {
      return reply;
    }
    if (!auth.authedOrKey(req.headers)) {
      return reply
        .code(401)
        .send({ detail: "请先用管理密码登录工作台，或携带管理密钥" });
    }
    return proxyCanvas(ctx, req, reply);
  }

  // 对外接口骨架：先对齐鉴权口径，再明确 501
  if (path.startsWith("/v1/") || path === "/mcp") {
    if (!config.adminKey) {
      return reply.code(503).send(
        path === "/mcp"
          ? { detail: "管理密钥未配置" }
          : openAiError("管理密钥未配置", "server_error", "api_key_not_configured"),
      );
    }
    const keyOk =
      path === "/mcp"
        ? String(req.headers.authorization ?? "").startsWith("Bearer ") &&
          auth.apiKeyOk(req.headers)
        : auth.apiKeyOk(req.headers);
    if (!keyOk) {
      return reply.code(401).send(
        path === "/mcp"
          ? { detail: "管理密钥不正确" }
          : openAiError("管理密钥不正确", "invalid_request_error", "invalid_api_key"),
      );
    }
    if (isNotImplemented(method, path)) return notImplemented(reply, method, path);
    return reply.code(404).send(
      path === "/mcp"
        ? { detail: "Not Found" }
        : openAiError("Not Found", "invalid_request_error", "not_found"),
    );
  }

  if (
    path.startsWith("/api/") ||
    path === "/admin" ||
    path.startsWith("/admin/")
  ) {
    if (isNotImplemented(method, path)) return notImplemented(reply, method, path);
    return reply.code(404).send({ detail: "Not Found" });
  }

  // 静态托管 + SPA fallback（仅 GET/HEAD）
  if (method === "GET" || method === "HEAD") {
    if (serveStaticFile(ctx, req, reply, path)) return reply;
    if (extname(path)) {
      return reply.code(404).send({ detail: "Not Found" });
    }
    return sendIndex(ctx, req, reply);
  }
  return reply.code(404).send({ detail: "Not Found" });
}

function notImplemented(
  reply: FastifyReply,
  method: string,
  path: string,
): FastifyReply {
  if (path.startsWith("/v1/")) {
    return reply
      .code(501)
      .send(
        openAiError(
          `该接口尚未在 Fastify 版实现（骨架阶段）：${method} ${path}`,
          "server_error",
          "not_implemented",
        ),
      );
  }
  return reply.code(501).send({
    detail: `该接口尚未在 Fastify 版实现（骨架阶段）：${method} ${path}`,
  });
}

function openAiError(message: string, type: string, code: string): JsonObject {
  return { error: { message, type, code, param: null } };
}

// ---- 画布同源代理（原始透传：流式不缓冲，剥 Cookie/管理密钥） ----

function proxyCanvas(
  ctx: CoreContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply> {
  const upstream = new URL(ctx.config.canvasUpstream);
  const isHttps = upstream.protocol === "https:";
  const headers: Record<string, string> = {};
  const drop = new Set([
    "host",
    "origin",
    "cookie",
    "authorization",
    "x-api-key",
    "connection",
    "keep-alive",
    "content-length",
    "accept-encoding",
    "if-none-match",
    "if-modified-since",
  ]);
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (drop.has(lk) || v === undefined) continue;
    if (lk === "referer") {
      try {
        const x = new URL(String(v));
        headers[k] = upstream.origin + (x.pathname || "/") + x.search;
      } catch {
        headers[k] = String(v);
      }
      continue;
    }
    headers[k] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  headers.host = upstream.host;
  if (req.headers.origin) headers.origin = upstream.origin;
  headers["accept-encoding"] = "identity";
  // Fastify 已解析的 JSON 体需重新序列化转发；multipart/二进制走原始流
  let body: Buffer | null = null;
  let bodyStream: NodeJS.ReadableStream | null = null;
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length) {
      body = req.body;
      headers["content-length"] = String(body.length);
      if (req.headers["content-type"]) {
        headers["content-type"] = String(req.headers["content-type"]);
      }
    }
  } else if (
    req.body &&
    typeof req.body === "object" &&
    typeof (req.body as { pipe?: unknown }).pipe === "function"
  ) {
    bodyStream = req.body as NodeJS.ReadableStream;
  } else if (typeof req.body === "string" && req.body) {
    body = Buffer.from(req.body);
    headers["content-length"] = String(body.length);
  } else if (
    req.body !== undefined &&
    req.body !== null &&
    typeof req.body === "object"
  ) {
    body = Buffer.from(JSON.stringify(req.body));
    headers["content-type"] = "application/json";
    headers["content-length"] = String(body.length);
  }

  return new Promise((resolvePromise) => {
    const transport = isHttps ? https : http;
    const upReq = transport.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (isHttps ? 443 : 80),
        method: req.method,
        path: req.url,
        headers,
      },
      (upRes) => {
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (
            ["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"].includes(
              k.toLowerCase(),
            ) ||
            v === undefined
          ) {
            continue;
          }
          outHeaders[k] = v;
        }
        reply.code(upRes.statusCode ?? 502).headers(outHeaders);
        // 流式透传不缓冲（SSE/上传下载原样过）
        resolvePromise(reply.send(upRes));
      },
    );
    upReq.on("error", (e) => {
      if (!reply.sent) {
        resolvePromise(
          reply.code(502).send({
            detail: `无限画布服务未就绪：${e.message}`,
          }),
        );
      }
    });
    if (body) {
      upReq.end(body);
    } else if (bodyStream) {
      bodyStream.pipe(upReq);
    } else {
      upReq.end();
    }
  });
}

// ---- 静态托管（shell/web，no-store + ETag + gzip/brotli 同 perf 口径） ----

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

const NO_STORE_EXT = new Set([
  ".js", ".css", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico",
  ".woff", ".woff2", ".html",
]);

function assetVersion(webDir: string): string {
  const h = createHash("sha256");
  const walk = (dir: string): void => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if ([".js", ".css", ".html"].includes(extname(name))) {
        h.update(`${p.slice(webDir.length)}:${st.size}:${Math.floor(st.mtimeMs / 1000)}`);
      }
    }
  };
  walk(webDir);
  return h.digest("hex").slice(0, 12);
}

// 压缩缓存：vendor 大文件同步 brotli 默认最高质量单请求可达十余秒且阻塞
// 事件循环；按 etag+编码缓存结果并降质量，冷加载只压一次。
const compressCache = new Map<string, Buffer>();
function compressCached(etag: string, enc: "br" | "gzip", body: Buffer): Buffer {
  const key = `${etag}:${enc}`;
  let hit = compressCache.get(key);
  if (!hit) {
    hit = enc === "br"
      ? brotliCompressSync(body, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
        })
      : gzipSync(body);
    if (compressCache.size > 128) compressCache.clear();
    compressCache.set(key, hit);
  }
  return hit;
}

function sendBuffer(
  req: FastifyRequest,
  reply: FastifyReply,
  body: Buffer,
  contentType: string,
  cacheControl: string | null,
): FastifyReply {
  const etag = `W/"${createHash("sha256").update(body).digest("hex").slice(0, 24)}"`;
  reply.header("etag", etag).header("vary", "Accept-Encoding");
  if (cacheControl) reply.header("cache-control", cacheControl);
  const inm = String(req.headers["if-none-match"] ?? "");
  if (inm && inm.includes(etag)) {
    return reply.code(304).send();
  }
  let payload = body;
  const accept = String(req.headers["accept-encoding"] ?? "");
  const compressible =
    body.length >= 512 &&
    (contentType.startsWith("text/") ||
      contentType.startsWith("application/javascript") ||
      contentType.startsWith("application/json") ||
      contentType.startsWith("image/svg+xml"));
  if (compressible && accept.includes("br")) {
    payload = compressCached(etag, "br", body);
    reply.header("content-encoding", "br");
  } else if (compressible && accept.includes("gzip")) {
    payload = compressCached(etag, "gzip", body);
    reply.header("content-encoding", "gzip");
  }
  return reply
    .type(contentType)
    .header("content-length", String(payload.length))
    .send(req.method === "HEAD" ? undefined : payload);
}

function sendIndex(
  ctx: CoreContext,
  req: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  const indexFile = join(ctx.config.webDir, "index.html");
  if (!existsSync(indexFile)) {
    return reply.code(500).send({ detail: "工作台入口页缺失" });
  }
  const ver = assetVersion(ctx.config.webDir);
  const html = readFileSync(indexFile, "utf-8").replace(
    /((?:href|src)="(?:css|js)\/[^"?]+\.(?:css|js))"/g,
    `$1?v=${ver}"`,
  );
  return sendBuffer(
    req,
    reply,
    Buffer.from(html),
    "text/html; charset=utf-8",
    "no-store",
  );
}

/** 命中本地静态文件则发送并回 true；旧画布本体永不吐出。 */
function serveStaticFile(
  ctx: CoreContext,
  req: FastifyRequest,
  reply: FastifyReply,
  path: string,
): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  if (decoded === "/canvas.html" || decoded === "/canvas-pro.html") {
    return false;
  }
  const webDir = resolve(ctx.config.webDir);
  const file = resolve(join(webDir, `.${decoded}`));
  if (file !== webDir && !file.startsWith(webDir + sep)) return false;
  if (!existsSync(file) || !statSync(file).isFile()) return false;
  const ext = extname(file).toLowerCase();
  const body = readFileSync(file);
  sendBuffer(
    req,
    reply,
    body,
    MIME[ext] ?? "application/octet-stream",
    decoded.startsWith("/vendor/")
      ? "public, max-age=31536000, immutable"
      : NO_STORE_EXT.has(ext)
        ? "no-store"
        : null,
  );
  return true;
}
