/**
 * Fastify 组装（A 路骨架）：buildApp(opts) 可测注入。
 *
 * - opts: dataDir / webDir / adminKey / canvasUpstream 等（见 config.ts）。
 * - guard 等价 auth.py：/api/* 除公开集外要会话（画布 API 前缀可管理
 *   密钥；无管理密码先回「请先设置管理密码」），/admin/* 会话或管理
 *   密钥（浏览器 HTML 未登录 302 回 /），/v1、/mcp、/media/*、页面与
 *   静态不被 guard 拦（各自鉴权）。
 * - 错误形状：工作台 {"detail": ...}；/v1 OpenAI 形（core 兜底处理）。
 * - 模块钩子：动态 import src/modules/index.ts 的 registerModules(app, ctx)，
 *   ctx 含 config/store/auth；模块不存在不报错，存在但加载失败则抛出
 *   （不静默吞掉真错误）。模块注册的具体路由优先于 core 通配兜底。
 * - 无限画布 WS 同源代理：/events、/api/storage/events Upgrade 透传
 *   到 canvasUpstream（先验会话或管理密钥，剥 Cookie/管理密钥）。
 */
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import Fastify, { type FastifyInstance } from "fastify";
import {
  resolveConfig,
  type AppConfig,
  type AppOptions,
} from "./config.js";
import {
  AuthService,
  CANVAS_API_PREFIXES,
  PUBLIC_API_PATHS,
  headerValue,
} from "./auth.js";
import { HttpError, Store } from "./store.js";
import { registerCoreRoutes, type CoreContext } from "./routes/core.js";
import { createRealExecutor } from "./executor/index.js";
import { createMockExecutor } from "./modules/context.js";

export type { AppOptions, AppConfig };
export interface ModuleContext extends CoreContext {
  executor: unknown;
}

export async function buildApp(
  opts: AppOptions = {},
): Promise<FastifyInstance> {
  const config = resolveConfig(opts);
  const store = new Store(config);
  const auth = new AuthService(config, store);
  // 默认真实 executor；mock 仅显式开关 MUSE_EXECUTOR=mock 或 opts 注入
  const executor =
    opts.executor ??
    (process.env.MUSE_EXECUTOR === "mock"
      ? createMockExecutor()
      : createRealExecutor({
          dataDir: config.dataDir,
          accountsFile: config.accountsFile ?? undefined,
        }));
  const ctx: ModuleContext = { config, store, auth, executor };

  const app = Fastify({
    logger: config.logger,
    // 画布 workflow 大 JSON / 聊天附件（单条 3M 字符×4）需大 body 上限
    bodyLimit: 64 * 1024 * 1024,
  });

  // 空 JSON 体按 {} 处理（前端 post 恒带 {}，curl/脚本可能不带体）
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, payload, done) => {
      const text = String(payload ?? "").trim();
      if (!text) return done(null, {});
      try {
        done(null, JSON.parse(text));
      } catch (e) {
        const err = e as Error & { statusCode?: number };
        err.statusCode = 400;
        done(err, undefined);
      }
    },
  );
  // multipart / 二进制按 Buffer 交给处理方手写解析/转发（同 Python
  // 手写 multipart 口径；模块路同名解析器会因已存在而跳过，语义一致）
  for (const type of ["multipart/form-data", "application/octet-stream"]) {
    app.addContentTypeParser(
      type,
      { parseAs: "buffer", bodyLimit: 256 * 1024 * 1024 },
      (_req, payload, done) => done(null, payload),
    );
  }

  app.setErrorHandler((err, req, reply) => {
    const path = req.url.split("?")[0];
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send({ detail: err.message });
    }
    const status =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? ((err as { statusCode: number }).statusCode as number)
        : 500;
    const message =
      status >= 500
        ? "服务内部错误"
        : (err as Error).message || "请求失败";
    if (status >= 500) req.log.error(err);
    if (path.startsWith("/v1/")) {
      return reply.code(status).send({
        error: {
          message,
          type: status >= 500 ? "server_error" : "invalid_request_error",
          code: status >= 500 ? "internal_error" : "bad_request",
          param: null,
        },
      });
    }
    return reply.code(status).send({ detail: message });
  });

  // guard（auth.py 等价物）
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0];
    if (path.startsWith("/api/") && !PUBLIC_API_PATHS.has(path)) {
      if (!auth.hasPassword()) {
        return reply.code(401).send({ detail: "请先设置管理密码" });
      }
      const canvasApi = CANVAS_API_PREFIXES.some(
        (p) => path === p.replace(/\/$/, "") || path.startsWith(p),
      );
      if (!auth.isAuthed(req.headers) && !(canvasApi && auth.apiKeyOk(req.headers))) {
        return reply.code(401).send({ detail: "请先登录工作台" });
      }
    }
    if (path === "/admin" || path.startsWith("/admin/")) {
      if (!auth.authedOrKey(req.headers)) {
        if (
          req.method === "GET" &&
          headerValue(req.headers, "accept").includes("text/html")
        ) {
          return reply.redirect("/", 302);
        }
        return reply
          .code(401)
          .send({ detail: "请先用管理密码登录工作台" });
      }
    }
  });

  registerCoreRoutes(app, ctx);

  // 模块钩子：不存在不报错（骨架阶段），加载/注册真错误不吞。
  // 画布 WS 代理只在模块缺席时由骨架兜底注册，避免与模块双注册
  // upgrade 处理器把同一连接代理两次。
  let modulesLoaded = false;
  try {
    // 变量 specifier：modules 不存在时 tsc 不报缺模块，运行时走 catch 放行
    const specifier = "./modules/index.js";
    const mod = (await import(specifier)) as {
      registerModules?: (
        app: FastifyInstance,
        ctx: ModuleContext,
      ) => Promise<void> | void;
    };
    if (typeof mod.registerModules === "function") {
      await mod.registerModules(app, ctx);
      modulesLoaded = true;
    }
  } catch (e) {
    const code = (e as { code?: string }).code;
    const message = (e as Error).message ?? "";
    const missing =
      (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
      message.includes("modules/index");
    if (!missing) throw e;
  }
  if (!modulesLoaded) registerCanvasWsProxy(app, ctx);

  return app;
}

/** 无限画布 WS 同源代理（/events、/api/storage/events）。 */
function registerCanvasWsProxy(
  app: FastifyInstance,
  ctx: ModuleContext,
): void {
  app.server.on("upgrade", (req, socket, head) => {
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/events" && path !== "/api/storage/events") {
      socket.destroy();
      return;
    }
    if (!ctx.auth.authedOrKey(req.headers)) {
      socket.write(
        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n" +
          JSON.stringify({ detail: "请先用管理密码登录工作台，或携带管理密钥" }),
      );
      socket.destroy();
      return;
    }
    const upstream = new URL(ctx.config.canvasUpstream);
    const isHttps = upstream.protocol === "https:";
    const port = Number(upstream.port) || (isHttps ? 443 : 80);
    const onConnect = (): void => {
      const drop = new Set([
        "host",
        "origin",
        "cookie",
        "authorization",
        "x-api-key",
      ]);
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (const [k, v] of Object.entries(req.headers)) {
        if (drop.has(k.toLowerCase()) || v === undefined) continue;
        lines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
      }
      lines.push(`host: ${upstream.host}`);
      if (req.headers.origin) lines.push(`origin: ${upstream.origin}`);
      upSocket.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) upSocket.write(head);
      socket.pipe(upSocket);
      upSocket.pipe(socket);
    };
    const upSocket = isHttps
      ? tlsConnect({ host: upstream.hostname, port, servername: upstream.hostname }, onConnect)
      : netConnect({ host: upstream.hostname, port }, onConnect);
    upSocket.on("error", () => socket.destroy());
    socket.on("error", () => upSocket.destroy());
  });
}
