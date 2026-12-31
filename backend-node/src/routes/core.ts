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
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { basename, extname, join, resolve, sep } from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config.js";
import { ExternalChannels, channelKeys, forwardExternal, isAutoModel, extModelId, mergeParams, type Capability } from "../external-channels.js";
import { ModelPool } from "../model-pool.js";
import { getDb } from "../db.js";
import { checkUpdate, applyUpdate, deployStampHead } from "../updater.js";
import { LOGIN_EXE_NAME, loginExeBytes } from "../login-download.js";
import { buildVersion, rewriteModuleImports, stampIndexHtml } from "../asset-version.js";
import { canvasVendorState } from "../canvas-supervisor.js";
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
    const media = safe(() => getDb(config.dataDir).listMedia().map((m) => ({
      name: m.name, size: m.size, mtime: m.mtime, url: `/media/${m.name}`,
    })), [] as JsonObject[]);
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
      tasks: safe(() => getDb(config.dataDir).listTasks("tasks").slice(0, 100), [] as unknown[]),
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
  app.get("/api/canvas-pro/status", async (req, reply) => {
    if (!auth.authedOrKey(req.headers)) {
      throw new HttpError(401, "请先登录工作台");
    }
    // 刷新会话 cookie 属性（Lax→None;Secure），保证随后 iframe 内
    // 画布 fetch 同源 API 带上 cookie，旧登录免重登
    const refreshed = auth.refreshCookieHeader(req.headers);
    if (refreshed) reply.header("set-cookie", refreshed);
    const healthy = config.canvasEnabled
      ? await probeCanvas(config.canvasUpstream)
      : false;
    const vendor = canvasVendorState(config.rootDir);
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
          : !vendor.ok
            ? vendor.reason
            : "北晨创作子进程未就绪（守护重启中，崩溃日志见 logs/canvas.log）",
      proxy_port: config.canvasProxyPort,
      internal_port: Number(upstream.port) || 17372,
      node: process.version,
      upstream_vendored: vendor.ok,
      vendor_reason: vendor.reason,
      external: healthy,
      restarts: 0,
      channel_preset: "",
      data_dir: join(config.dataDir, "canvas-pro"),
      // 旧画布已下线（主人定版），不再给 legacy 入口
      legacy_canvas: null,
      same_origin_entry: "/create",
    };
  });

  // ---- 素材媒体库（列表/删除，口径同旧 main.py /api/media） ----
  app.get("/api/media", async () => ({
    media: getDb(config.dataDir).listMedia().map((m) => ({
      name: m.name, size: m.size, bytes: m.size, mtime: m.mtime,
      url: `/media/${encodeURIComponent(m.name)}`, kind: m.kind,
    })),
  }));
  app.post("/api/media/delete", async (req) => {
    const dir = join(config.dataDir, "media");
    const names = Array.isArray(bodyOf(req).names) ? (bodyOf(req).names as unknown[]) : [];
    let deleted = 0;
    for (const n of names) {
      const file = join(dir, basename(String(n)));
      try {
        if (existsSync(file) && statSync(file).isFile()) { unlinkSync(file); deleted += 1; }
      } catch { /* 单个失败不拖垮批量 */ }
    }
    return { ok: true, deleted };
  });

  // ---- 系统设置（.env 白名单，口径同旧 main.py；密钥不回显） ----
  const SETTING_KEYS: Record<string, string> = {
    MUSE2API_CONCURRENCY: "并发数",
    MUSE2API_CHAT_TIMEOUT: "聊天超时(秒)",
    MUSE2API_IMAGE_TIMEOUT: "生图超时(秒)",
    MUSE2API_VIDEO_TIMEOUT: "生视频超时(秒)",
    MUSE2API_MEDIA_RETENTION_DAYS: "媒体保留天数(0永久)",
    CLEANUP_ENABLED: "旁聊清理开关(1/0)",
    CLEANUP_INTERVAL_HOURS: "清理间隔(小时)",
  };
  const readEnv = (): Record<string, string> => {
    const out: Record<string, string> = {};
    try {
      for (const line of readFileSync(config.envFile, "utf-8").split(/\r?\n/)) {
        const t = line.trim();
        const i = t.indexOf("=");
        if (t && !t.startsWith("#") && i > 0) {
          out[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, "");
        }
      }
    } catch { /* .env 缺失按空 */ }
    return out;
  };
  const writeEnv = (vals: Record<string, string>): void => {
    let lines: string[] = [];
    try { lines = readFileSync(config.envFile, "utf-8").split(/\r?\n/); } catch { /* 新建 */ }
    const seen = new Set<string>();
    lines = lines.map((line) => {
      const k = line.includes("=") ? line.split("=")[0].trim() : "";
      if (k in vals) { seen.add(k); return `${k}=${vals[k]}`; }
      return line;
    }).filter((l, idx, arr) => !(l === "" && idx === arr.length - 1));
    for (const [k, v] of Object.entries(vals)) {
      if (!seen.has(k)) lines.push(`${k}=${v}`);
    }
    mkdirSync(join(config.envFile, ".."), { recursive: true });
    const tmp = `${config.envFile}.tmp-${process.pid}`;
    writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* 忽略 */ }
    renameSync(tmp, config.envFile);
  };
  app.get("/api/settings", async () => {
    const env = readEnv();
    return {
      settings: Object.entries(SETTING_KEYS).map(([key, label]) => ({
        key, label, value: env[key] ?? process.env[key] ?? "",
      })),
      queue: {},
    };
  });
  app.put("/api/settings", async (req) => {
    const raw = (bodyOf(req).settings ?? {}) as JsonObject;
    const vals: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k in SETTING_KEYS) {
        vals[k] = String(v).replace(/[\r\n]/g, "").trim();
      }
    }
    if (Object.keys(vals).length) writeEnv(vals);
    return { ok: true, saved: Object.keys(vals), note: "重启服务后生效" };
  });
  app.post("/api/settings/reveal-key", async (req) => {
    const given = String(bodyOf(req).password ?? bodyOf(req).key ?? "");
    if (!auth.verify(given)) throw new HttpError(401, "管理密码不正确");
    return { ok: true, key: config.adminKey || readEnv().MUSE2API_KEY || "" };
  });
  app.post("/api/settings/reset-key", async (req) => {
    const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    const ip = fwd || req.ip;
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip)) {
      throw new HttpError(403, "重置密钥只能在本机操作；远程部署请改服务器 .env 的 MUSE2API_KEY 后重启");
    }
    if (String(bodyOf(req).confirm ?? "") !== "RESET") {
      throw new HttpError(400, "请输入 RESET 确认重置");
    }
    const key = "m2a_" + randomBytes(32).toString("base64url");
    writeEnv({ MUSE2API_KEY: key });
    return { ok: true, key, note: "新密钥已写入 .env，重启服务后生效，旧密钥随即失效" };
  });
  // Node 版协议直连、无无头浏览器：如实返回形态，前端不再红字
  app.get("/api/settings/browser", async () => {
    const dataDir = join(config.dataDir, "browser");
    return {
      ok: true,
      mode: "protocol",
      enabled: false,
      browser: null,
      data_dir: dataDir,
      exists: existsSync(dataDir),
      note: "Node 版协议直连，不使用无头浏览器，无浏览器数据目录",
    };
  });

  // ---- API 渠道：多渠道 CRUD + 测试连接 + 工作台转发（自动轮询） ----
  const extChannels = new ExternalChannels(config.dataDir);
  app.get("/api/external-channels", async () => ({ channels: extChannels.publicList() }));
  app.post("/api/external-channels", async (req) => ({ ok: true, channel: extChannels.upsert(bodyOf(req)) }));
  app.put("/api/external-channels/:id", async (req) => ({
    ok: true, channel: extChannels.upsert(bodyOf(req), String((req.params as JsonObject).id)),
  }));
  app.delete("/api/external-channels/:id", async (req) => {
    if (!extChannels.remove(String((req.params as JsonObject).id)))
      throw new HttpError(404, "渠道不存在");
    return { ok: true };
  });
  app.post("/api/external-channels/test", async (req) => {
    const b = bodyOf(req);
    const saved = b.id ? extChannels.list().find((c) => c.id === String(b.id)) : undefined;
    const baseUrl = String(b.baseUrl ?? b.base_url ?? saved?.baseUrl ?? "").trim().replace(/\/+$/, "");
    const apiKey = String(b.apiKey ?? b.api_key ?? "").trim() || saved?.apiKey || "";
    if (!baseUrl) throw new HttpError(400, "Base URL 不能为空");
    const t0 = Date.now();
    try {
      const resp = await forwardExternal(
        { id: saved?.id ?? "test", name: String(b.name ?? saved?.name ?? "渠道"),
          baseUrl, apiKey, models: [], enabled: true },
        "/models", { method: "GET", timeoutMs: 15_000 });
      const data = (await resp.json().catch(() => ({}))) as JsonObject;
      const count = Array.isArray(data.data) ? data.data.length : null;
      return { ok: resp.ok, status: resp.status, latency_ms: Date.now() - t0,
        models: count,
        message: resp.ok ? "连接成功" :
          String((data.error as JsonObject)?.message ?? data.message ?? `上游 HTTP ${resp.status}`) };
    } catch (e) {
      return { ok: false, status: 0, latency_ms: Date.now() - t0, models: null,
        message: e instanceof Error ? e.message : String(e) };
    }
  });
  // 获取上游模型列表供渠道表单下拉选择；失败如实返回，不影响手填
  app.post("/api/external-channels/models", async (req) => {
    const b = bodyOf(req);
    const saved = b.id ? extChannels.list().find((c) => c.id === String(b.id)) : undefined;
    const baseUrl = String(b.baseUrl ?? b.base_url ?? saved?.baseUrl ?? "").trim().replace(/\/+$/, "");
    const apiKey = String(b.apiKey ?? b.api_key ?? "").trim()
      || (saved ? channelKeys(saved).find((k) => k.enabled !== false && k.apiKey)?.apiKey : "")
      || saved?.apiKey || "";
    if (!baseUrl) throw new HttpError(400, "Base URL 不能为空");
    try {
      const resp = await forwardExternal(
        { id: saved?.id ?? "fetch-models", name: String(b.name ?? saved?.name ?? "渠道"),
          baseUrl, apiKey, models: [], enabled: true },
        "/models", { method: "GET", timeoutMs: 15_000 });
      const data = (await resp.json().catch(() => ({}))) as JsonObject;
      if (!resp.ok) return { ok: false, status: resp.status, models: [],
        message: String((data.error as JsonObject)?.message ?? data.message ?? `上游 HTTP ${resp.status}`) };
      const raw = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
      const models = [...new Set(raw.map((m) =>
        typeof m === "string" ? m : String((m as JsonObject)?.id ?? (m as JsonObject)?.name ?? ""))
        .map((s) => s.trim()).filter(Boolean))];
      return { ok: true, status: resp.status, models,
        message: models.length ? `获取到 ${models.length} 个模型` : "上游未返回模型，可手填" };
    } catch (e) {
      return { ok: false, status: 0, models: [],
        message: e instanceof Error ? e.message : String(e) };
    }
  });
  app.get("/api/external-models", async () => ({ models: extChannels.models() }));
  // ---- 统一模型池：Muse + 外部 API 同一列表（来源/能力/启停/轮询顺序/扩展参数） ----
  const modelPool = new ModelPool(config.dataDir);
  app.get("/api/model-pool", async (req) => ({
    models: modelPool.list(String((req.query as JsonObject)?.enabled ?? "") === "1"),
  }));
  app.post("/api/model-pool/update", async (req) => {
    const b = bodyOf(req);
    let params: unknown = b.params;
    if (typeof params === "string") {
      try { params = params.trim() ? JSON.parse(params) : {}; }
      catch { throw new HttpError(400, "扩展参数须为 JSON 对象"); }
    }
    return { ok: true, model: modelPool.update(String(b.id ?? ""),
      { enabled: b.enabled, order: b.order, params }) };
  });
  // 工作台聊天/生图/生视频选外部模型时走这里，后端带钥转发并归一结果
  app.post("/api/external/generate", async (req) => {
    const b = bodyOf(req);
    const kind = String(b.kind ?? "chat");
    const cap = kind === "image" ? "image" : kind === "video" ? "video" : "chat";
    const auto = isAutoModel(b.model, cap as Capability) || !b.model;
    const prompt = String(b.prompt ?? b.message ?? "").trim();
    if (!prompt) throw new HttpError(400, "prompt 不能为空");
    const refs = Array.isArray(b.refs) ? (b.refs as string[]).filter(Boolean) : [];
    const payloadOf = (modelId: string, params: Record<string, unknown> = {}): JsonObject => {
      const explicit = (b.params && typeof b.params === "object" && !Array.isArray(b.params))
        ? b.params as JsonObject : {};
      if (cap === "chat") return mergeParams(params, { ...explicit, model: modelId, messages: [
        ...(b.role ? [{ role: "system", content: String(b.role) }] : []),
        { role: "user", content: prompt }], stream: false }) as JsonObject;
      if (cap === "image") {
        return mergeParams(params, { ...explicit, model: modelId, prompt, n: 1,
          ...(b.size ? { size: b.size } : {}),
          ...(refs.length ? { image: refs.length === 1 ? refs[0] : refs } : {}) }) as JsonObject; }
      return mergeParams(params, { ...explicit, model: modelId, prompt,
        ...(b.seconds ? { seconds: b.seconds } : {}),
        ...(refs[0] ? { first_frame: refs[0], input_reference: refs[0] } : {}) }) as JsonObject;
    };
    // 自动：同能力轮询，失败换下一个；指定模型直达
    const tried = new Set<string>();
    let channel!: ReturnType<ExternalChannels["list"]>[number];
    let model!: { id: string; capability: Capability };
    let data: JsonObject = {};
    for (;;) {
      const hit = auto ? extChannels.pickAuto(cap as Capability, tried)
        : extChannels.resolve(b.model, cap as never);
      if (!hit) throw new HttpError(auto ? 503 : 400, auto
        ? (tried.size ? "外部渠道全部失败或冷却中，稍后再试" : "没有可用的外部渠道模型，先在设置添加 API 渠道")
        : "model 须为外部模型 id（ext:渠道:模型）或自动轮询");
      channel = hit.channel; model = hit.model;
      const key = extModelId(channel.id, model.id);
      tried.add(key);
      let resp: Response;
      try {
        resp = await forwardExternal(channel,
          cap === "chat" ? "/chat/completions" : cap === "image" ? "/images/generations" : "/videos",
          { body: JSON.stringify(payloadOf(model.id, (model as { params?: Record<string, unknown> }).params)), contentType: "application/json" });
      } catch (e) {
        extChannels.markFailure(key);
        if (auto && extChannels.hasAvailable(cap as Capability, tried)) continue;
        throw e;
      }
      data = (await resp.json().catch(() => ({}))) as JsonObject;
      if (!resp.ok) {
        extChannels.markFailure(key, resp.status);
        if (auto && extChannels.hasAvailable(cap as Capability, tried)) continue;
        const msg = (data.error as JsonObject)?.message ?? data.message ?? `上游 HTTP ${resp.status}`;
        throw new HttpError(resp.status >= 400 && resp.status < 600 ? resp.status : 502,
          `API 渠道「${channel.name}」：${String(msg)}`);
      }
      extChannels.markSuccess(key);
      break;
    }
    const usedModel = extModelId(channel.id, model.id);
    if (cap === "chat") {
      const text = String(((data.choices as JsonObject[])?.[0]?.message as JsonObject)?.content ?? "");
      return { ok: true, text, reply: text, model: usedModel, channel_name: channel.name, raw: data };
    }
    if (cap === "image") {
      const item = (data.data as JsonObject[])?.[0] ?? {};
      const url = String(item.url || (item.b64_json ? `data:image/png;base64,${item.b64_json}` : ""));
      return { ok: true, url, model: usedModel, channel_name: channel.name, raw: data };
    }
    // 视频：任务型上游轮询到完成（最多约 10 分钟），直出 url 则直接回
    let task = data;
    const tid = String(task.id ?? task.task_id ?? "");
    const directUrl = String(task.url ?? task.video_url ?? "");
    if (tid && !directUrl) {
      for (let i = 0; i < 120; i++) {
        const st = String(task.status ?? "").toLowerCase();
        if (["completed", "succeeded", "success", "done"].includes(st)) break;
        if (["failed", "error", "cancelled"].includes(st))
          throw new HttpError(502, `外部视频任务失败：${String((task.error as JsonObject)?.message ?? task.error ?? st)}`);
        await new Promise((r) => setTimeout(r, 5000));
        const pr = await forwardExternal(channel, `/videos/${encodeURIComponent(tid)}`, { method: "GET" });
        task = (await pr.json().catch(() => ({}))) as JsonObject;
        if (!pr.ok) throw new HttpError(502, `外部视频轮询失败 HTTP ${pr.status}（该家视频接口可能非 OpenAI /videos 格式）`);
      }
    }
    const url = String(task.url ?? task.video_url ?? (task.data as JsonObject)?.url ?? "");
    return { ok: true, url, task_id: tid, status: task.status ?? (url ? "completed" : "in_progress"),
      model: usedModel, channel_name: channel.name, raw: task };
  });

  // ---- 任务 / 台账 / 清理 / 更新（侧边栏入口不再 501） ----
  const db = getDb(config.dataDir);
  app.get("/api/tasks", async (req) => {
    const limit = Math.max(1, Math.min(500, Number((req.query as JsonObject)?.limit) || 50));
    return { tasks: db.listTasks("tasks").slice(0, limit) };
  });
  app.delete("/api/tasks/:id", async (req) => {
    if (!db.deleteTask("tasks", String((req.params as JsonObject).id ?? "")))
      throw new HttpError(404, "任务不存在");
    return { ok: true };
  });
  app.post("/api/tasks/clear", async (req) => {
    const keep = Math.max(0, Number(bodyOf(req).keep) || 0);
    return { ok: true, cleared: db.clearTasks("tasks", keep) };
  });
  app.get("/api/ledger", async () => db.getLedger());
  app.put("/api/ledger", async (req) => {
    const notes = Array.isArray(bodyOf(req).notes) ? bodyOf(req).notes : [];
    db.setLedger({ ...db.getLedger(), notes });
    return { ok: true };
  });
  app.get("/api/cleanup/status", async () => ({
    ok: true, enabled: false, running: false,
    note: "Node 版未启用旁聊自动清理",
  }));
  app.get("/api/cleanup/list", async () => ({ ok: true, items: [], chats: [] }));
  app.post("/api/cleanup/run", async () => ({
    ok: true, cleaned: 0, note: "Node 版未启用旁聊自动清理，未删除任何内容",
  }));
  app.get("/api/downloads/account-login", async (req, reply) => {
    if (!auth.authedOrKey(req.headers))
      throw new HttpError(401, "请先登录工作台再下载登录器");
    const exe = await loginExeBytes(config.rootDir, config.dataDir);
    return reply
      .type("application/octet-stream")
      .header("content-length", String(exe.length))
      .header("content-disposition",
        `attachment; filename="muse-account-login.exe"; filename*=UTF-8''${encodeURIComponent(LOGIN_EXE_NAME)}`)
      .send(exe);
  });
  app.get("/api/update/check", async () => checkUpdate(config.rootDir));
  app.post("/api/update/apply", async () => applyUpdate(config.rootDir));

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
    // 入口页先探状态再同源内嵌 /create：画布未就绪时显示原因并自动
    // 重试，而不是直跳 /create 拿到空内容/502 无从判断
    const entry = join(config.webDir, "canvas-pro.html");
    if (existsSync(entry)) {
      return sendBuffer(
        req, reply, readFileSync(entry),
        "text/html; charset=utf-8", "no-store",
      );
    }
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
            detail: `北晨创作服务未就绪：${e.message}`,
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

// 构建号每次现读部署戳（读小文件便宜）：进程没真重启/戳后写时也不报旧版。
// 无戳走内容哈希较贵，单独缓存。
const buildVerCache = new Map<string, string>();
function assetVersion(ctx: CoreContext): string {
  const stamp = deployStampHead(ctx.config.rootDir);
  if (stamp) return stamp;
  const key = ctx.config.rootDir + "|" + ctx.config.webDir;
  let hit = buildVerCache.get(key);
  if (!hit) {
    hit = buildVersion(ctx.config.rootDir, ctx.config.webDir);
    buildVerCache.set(key, hit);
  }
  return hit;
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
  const ver = assetVersion(ctx);
  reply.header("x-beichen-build", ver);
  const html = stampIndexHtml(readFileSync(indexFile, "utf-8"), ver);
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
  let body = readFileSync(file);
  // 子模块 import 加部署戳 query，浏览器不再缓存旧 ApiDocs.js 等模块
  if (ext === ".js" && !decoded.startsWith("/vendor/")) {
    const ver = assetVersion(ctx);
    reply.header("x-beichen-build", ver);
    body = Buffer.from(rewriteModuleImports(body.toString("utf-8"), ver));
  }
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
