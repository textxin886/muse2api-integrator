/**
 * 真实 executor 核心（第三阶段 A 路）：createRealExecutor(deps?)。
 *
 * 符合 modules/context.ts 的 Executor 接口（chat/image/video/
 * videoStatus/accountsList/quotaOverview/protocolSessions），
 * 主代理集成方式：
 *   import { createRealExecutor } from "./executor/index.js";
 *   const executor = createRealExecutor({ dataDir: config.dataDir,
 *     accountsFile: config.accountsFile ?? undefined });
 *   // ctx = { config, store, auth, executor }
 * 未传 deps 时默认从工程根 data/ 读 accounts.json / proxy.json /
 * sessions.json，媒体转存 data/media 返回 /media/...。
 *
 * 编排口径对齐 Python：
 * - 选号：scheduler candidates（额度分+轮转）+ 额度失败 classifyQuota
 *   -> markCooldown（指数退让/周额度到重置）-> 换号重试（最多 5 号）；
 *   指定 accountId 时 pinned 不换号（额度失败仍标记冷却）。
 *   chat scope=all、image/video 各自 scope（视频冷却只挡视频）。
 * - 每账号+scope 长连接复用（conn.ts），同连接串行锁；chat 失败
 *   丢连接（protocol_chat 同口径），media 断线重连保 session。
 * - chat：末条 user 发送，session 新建时回放历史+system 兜底上下文
 *   （protocol_chat）；attachments 附件随发；回复媒体候选 localize。
 * - image/video：buildMediaPrompt 包装，refs/first_frame 附件，
 *   成品 localize；source="v1" 时 url 保持 data/http（openai_api
 *   不 localize 的口径，/media 相对路径外部客户端无法解析），
 *   本地路径同时放 local_url；其余来源 url=/media/...。
 * - video 同步等成品（protocol_video 无异步任务端点），videoStatus
 *   查本进程登记；未知 id 返回 {}（v1 层据此 404，不假装进行中）。
 * - 不实现 callTool：modules/mcp.ts 优先 executor.callTool 会绕过
 *   画布工具，本 executor 只提供账号/生成能力，MCP 分发留模块层。
 *
 * 敏感值（cookie/代理凭据/token）不进日志/错误消息/返回值：
 * accountsList/quotaOverview 走 store.ts 脱敏 public 视图。
 */
import { classifyQuota, NeedsAuth, ProtocolFallback } from "../protocol/errors.js";
import { buildMediaPrompt } from "../protocol/media.js";
import {
  QuotaExhausted,
  Semaphore,
  candidates,
  coolingAccounts,
  coolingUntil,
  markCooldown,
  markFailure,
  markSuccess,
  schedulerSemaphore,
  type CooldownMark,
} from "../protocol/scheduler.js";
import { proxyUrl } from "../protocol/transport.js";
import type { AccountPool, AccountRecord } from "../protocol/types.js";
import { GatewayCredsCache } from "../protocol/wire.js";
import type { WsDialer } from "../noise/transport.js";
import { maskProxy, publicAccount, quotaOverview as consoleQuotaOverview } from "../store.js";
import type { Executor, ExecutorInput, JsonObject } from "../modules/context.js";
import {
  FileAccountsStore,
  FileSessionStore,
  accountHasLogin,
  resolveExecutorPaths,
  type ExecutorAccountsStore,
  type ExecutorPaths,
  type SessionStore,
} from "./accounts.js";
import {
  DEFAULT_TIMING,
  DEFAULT_TIMEOUTS,
  ExecutorTimeoutError,
  ProtocolConn,
  realClock,
  type ExecutorClock,
  type ExecutorTiming,
  type ExecutorTimeouts,
} from "./conn.js";
import { localizeMedia } from "./localize.js";
import {
  buildAttachmentItems,
  downloadBytes,
  resolveCandidate,
  runMedia,
  type ExecutorMediaItem,
  type MediaContext,
} from "./media.js";
import { appendUploadedManifest } from "../protocol/media.js";
import {
  WsProxyDialer,
  defaultHttpTransportFactory,
  type HttpTransportFactory,
} from "./transport.js";

export * from "./accounts.js";
export * from "./conn.js";
export * from "./localize.js";
export * from "./media.js";
export * from "./transport.js";

export class ExecutorError extends Error {
  status: number;
  code: string;
  type: string;
  detail?: unknown;
  constructor(
    message: string,
    opts: { status?: number; code?: string; type?: string; detail?: unknown } = {},
  ) {
    super(message);
    this.status = opts.status ?? 502;
    this.code = opts.code ?? "kernel_error";
    this.type =
      opts.type ??
      (this.status === 429
        ? "rate_limit_error"
        : this.status >= 500
          ? "server_error"
          : "invalid_request_error");
    this.detail = opts.detail;
  }
}

export interface RealExecutorDeps {
  /** 数据目录（accounts.json/proxy.json/sessions.json/media 基准）。 */
  dataDir?: string;
  accountsFile?: string;
  mediaDir?: string;
  sessionsFile?: string;
  proxyFile?: string;
  /** 账号存储注入（raw 含登录态）；缺省 FileAccountsStore。 */
  accountsStore?: ExecutorAccountsStore;
  sessionStore?: SessionStore;
  /** WS dialer 注入（mock 网关测试）；缺省 WsProxyDialer（ws+代理）。 */
  wsDialer?: WsDialer;
  /** per-account HTTP transport 工厂（网关凭据+下载）；缺省带代理 agent。 */
  httpTransportFactory?: HttpTransportFactory;
  credsCache?: GatewayCredsCache;
  clock?: ExecutorClock;
  timing?: Partial<ExecutorTiming>;
  timeouts?: Partial<ExecutorTimeouts>;
  /** 媒体转存 data/media（默认 true）。 */
  localize?: boolean;
  mediaUrlPrefix?: string;
  /** 换号重试最多试几个号（默认 5，scheduler 同口径）。 */
  maxTries?: number;
  semaphore?: Semaphore;
}

export interface RealExecutor extends Executor {
  mock: false;
  chat(input: ExecutorInput): Promise<JsonObject>;
  image(input: ExecutorInput): Promise<JsonObject>;
  video(input: ExecutorInput): Promise<JsonObject>;
  videoStatus(input: ExecutorInput): Promise<JsonObject>;
  accountsList(input: ExecutorInput): Promise<JsonObject>;
  quotaOverview(input: ExecutorInput): Promise<JsonObject>;
  protocolSessions(input: ExecutorInput): Promise<JsonObject>;
  /** 关闭全部长连接（服务停机/测试清理）。 */
  close(): Promise<void>;
  /** 开新对话：清落盘 session + 内存连接 session（reset_session）。 */
  resetSession(accountId: string, scope?: string): void;
  /** 媒体 URL/data 转存本地（localize_media），失败原样返回。 */
  localizeMedia(url: string): Promise<string>;
  readonly paths: ExecutorPaths;
}

const asObject = (v: unknown): JsonObject | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : null;

const str = (...vals: unknown[]): string => {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
};

const num = (...vals: unknown[]): number | undefined => {
  for (const v of vals) {
    const n = typeof v === "string" ? Number(v) : (v as number);
    if (typeof n === "number" && Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
};

function inputAccountId(input: ExecutorInput): string | null {
  const id = str(input.accountId, input.account_id);
  return id || null;
}

function inputRefs(input: ExecutorInput): unknown[] {
  const refs = Array.isArray(input.refs) ? input.refs : [];
  return refs.filter((r) => r !== null && r !== undefined && r !== "");
}

function inputTimeoutMs(input: ExecutorInput): number | undefined {
  const ms = num(input.timeoutMs, input.timeout_ms);
  if (ms) return ms;
  const sec = num(input.timeoutSeconds, input.timeout_seconds);
  return sec ? sec * 1000 : undefined;
}

interface VideoRegistryEntry {
  status: string;
  progress: number;
  url: string | null;
  local_url: string | null;
  error: string | null;
  account_id: string;
  created_at: number;
  node_id: string;
  session_id: string;
}

export function createRealExecutor(deps: RealExecutorDeps = {}): RealExecutor {
  const paths = resolveExecutorPaths(deps);
  const store: ExecutorAccountsStore =
    deps.accountsStore ?? new FileAccountsStore(paths);
  const sessions: SessionStore =
    deps.sessionStore ?? new FileSessionStore(paths.sessionsFile);
  const clock = deps.clock ?? realClock;
  const timing: ExecutorTiming = { ...DEFAULT_TIMING, ...deps.timing };
  const timeouts: ExecutorTimeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts };
  const dialer = deps.wsDialer ?? new WsProxyDialer();
  const httpTransportFactory =
    deps.httpTransportFactory ?? defaultHttpTransportFactory;
  const credsCache = deps.credsCache ?? new GatewayCredsCache();
  const mediaCtx: MediaContext = {
    mediaDir: paths.mediaDir,
    mediaUrlPrefix: deps.mediaUrlPrefix ?? "/media/",
    localize: deps.localize ?? true,
    clock,
    timing,
  };
  const maxTries = deps.maxTries ?? 5;
  const semaphore = deps.semaphore ?? schedulerSemaphore();
  const conns = new Map<string, ProtocolConn>();
  const videoRegistry = new Map<string, VideoRegistryEntry>();

  const pool: AccountPool = {
    listAccounts: () =>
      (store.listRawAccounts ? store.listRawAccounts() : store.listAccounts()).filter(
        (a) => a && typeof a.id === "string" && a.id,
      ),
    updateAccount: (id, patch) => {
      try {
        store.updateAccount(id, patch);
      } catch {
        /* 落盘失败不拖垮当次请求（scheduler mark_* 同口径） */
      }
    },
  };

  const effectiveProxy = (account: AccountRecord): string =>
    store.effectiveProxyUrl
      ? store.effectiveProxyUrl(account)
      : proxyUrl(account);

  async function getConn(
    account: AccountRecord,
    scope: string,
  ): Promise<ProtocolConn> {
    const key = `${account.id}:${scope}`;
    const proxy = effectiveProxy(account);
    const existing = conns.get(key);
    if (existing && existing.isOpen && existing.proxyUrl === proxy) {
      return existing;
    }
    if (existing) {
      existing.close();
      conns.delete(key);
    }
    const conn = new ProtocolConn(account, scope, proxy, {
      dialer,
      httpTransportFactory,
      credsCache,
      sessions,
      clock,
      timing,
      timeouts,
    });
    const saved = sessions.get(key);
    if (saved) {
      conn.sessionId = saved;
      conn.sessionRestored = true;
    }
    conns.set(key, conn);
    try {
      await conn.connect();
    } catch (e) {
      conns.delete(key);
      conn.close();
      throw e;
    }
    return conn;
  }

  function dropConn(conn: ProtocolConn): void {
    const key = `${conn.accountId}:${conn.scope}`;
    if (conns.get(key) === conn) conns.delete(key);
    conn.close();
  }

  function wrapError(e: unknown): ExecutorError {
    if (e instanceof ExecutorError) return e;
    if (e instanceof QuotaExhausted) {
      return new ExecutorError(e.message, {
        status: 429,
        code: e.detail.code,
        detail: e.detail,
      });
    }
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof NeedsAuth) {
      return new ExecutorError(message, {
        status: 502,
        code: "account_auth_expired",
      });
    }
    if (e instanceof ProtocolFallback) {
      return new ExecutorError(message, {
        status: 502,
        code: "protocol_fallback",
      });
    }
    if (e instanceof ExecutorTimeoutError || /超时|timeout/i.test(message)) {
      return new ExecutorError(message, {
        status: 504,
        code: "kernel_timeout",
      });
    }
    const status = Number(asObject(e)?.status ?? asObject(e)?.statusCode ?? 0);
    return new ExecutorError(message, {
      status: status >= 400 && status < 600 ? status : 502,
      code: str(asObject(e)?.code) || "kernel_error",
    });
  }

  /**
   * 选号+换号重试（scheduler.run_with_fallback 语义 + 注入 clock）：
   * 额度失败标记冷却换号，其他失败记失败率换号，pinned 不换号。
   */
  async function runWithFallback<T extends JsonObject>(
    scopeKind: "all" | "image" | "video",
    pinnedId: string | null,
    fn: (account: AccountRecord) => Promise<T>,
  ): Promise<T> {
    const accounts = pool.listAccounts();
    let cands: AccountRecord[];
    if (pinnedId) {
      cands = accounts.filter((a) => a.id === pinnedId);
      if (!cands.length) {
        throw new ExecutorError("指定账号不存在", {
          status: 404,
          code: "account_not_found",
        });
      }
    } else {
      const nowSec = clock.now() / 1000;
      cands = candidates(
        accounts.filter(accountHasLogin),
        scopeKind,
        nowSec,
      );
      if (!cands.length) {
        const cooling = coolingAccounts(accounts, scopeKind, nowSec);
        if (cooling.length) {
          throw wrapError(
            new QuotaExhausted({
              code: "all_cooling",
              scope: scopeKind,
              message: `全部 ${cooling.length} 个账号都在冷却中`,
              cooling,
              tried: [],
            }),
          );
        }
        throw new ExecutorError(
          "没有可用账号（data/accounts.json 无 enabled 且有登录态的号）",
          { status: 503, code: "no_available_account" },
        );
      }
    }
    return semaphore.run(async () => {
      const tried: (CooldownMark | { id: string; label: string; error: string })[] =
        [];
      let lastErr: unknown = null;
      for (const account of cands.slice(0, maxTries)) {
        const nowSec = clock.now() / 1000;
        try {
          const result = await fn(account);
          markSuccess(pool, account, nowSec);
          return {
            ...result,
            account_id: account.id,
            account_label: account.label ?? account.id,
            tried_accounts: tried.map((t) => t.label),
          };
        } catch (e) {
          lastErr = e;
          const cls = classifyQuota(
            e instanceof Error ? e.message : String(e),
          );
          if (cls) {
            tried.push(markCooldown(pool, account, cls, nowSec));
            continue;
          }
          markFailure(pool, account, nowSec);
          tried.push({
            id: account.id,
            label: account.label ?? account.id,
            error: (e instanceof Error ? e.message : String(e)).slice(0, 200),
          });
          if (pinnedId) throw wrapError(e);
        }
      }
      const quotaTried = tried.filter(
        (t): t is CooldownMark => "quota_kind" in t,
      );
      if (quotaTried.length && quotaTried.length === tried.length) {
        const soon = quotaTried.reduce((a, b) =>
          a.cooldown_until <= b.cooldown_until ? a : b,
        );
        throw wrapError(
          new QuotaExhausted({
            code: "quota_exhausted",
            scope: scopeKind,
            message:
              `${soon.quota_label}：已自动切换 ${quotaTried.length} 个账号` +
              `（${quotaTried.map((t) => t.label).join("、")}）均额度不足，已标记冷却`,
            tried,
            soonest: soon,
          }),
        );
      }
      throw wrapError(lastErr ?? new Error("生成失败"));
    });
  }

  async function chat(input: ExecutorInput): Promise<JsonObject> {
    const messages = (Array.isArray(input.messages) ? input.messages : [])
      .map((m) => asObject(m))
      .filter((m): m is JsonObject => !!m)
      .map((m) => ({
        role: str(m.role) || "user",
        content: typeof m.content === "string" ? m.content : "",
      }));
    const userTexts = messages.filter((m) => m.role === "user" && m.content.trim());
    const prompt0 = userTexts.length
      ? (userTexts[userTexts.length - 1] as { content: string }).content
      : str(input.prompt, input.message);
    if (!prompt0.trim()) {
      throw new ExecutorError("消息为空", { status: 400, code: "empty_messages" });
    }
    const system = messages
      .filter((m) => m.role === "system" && m.content.trim())
      .map((m) => m.content)
      .join("\n")
      .trim();
    const attachments = (
      Array.isArray(input.attachments) ? input.attachments : inputRefs(input)
    ).slice(0, 8);
    const scope = str(input.scope) || (input.source === "v1" ? "v1" : "private");
    const onDelta =
      typeof input.onDelta === "function"
        ? (input.onDelta as (t: string) => void)
        : undefined;
    const onEvent =
      typeof input.onEvent === "function"
        ? (input.onEvent as (ev: never) => void)
        : undefined;

    return runWithFallback("all", inputAccountId(input), async (account) => {
      const conn = await getConn(account, scope);
      // session 将新建时回放历史+system 兜底上下文（protocol_chat）
      let prompt = prompt0;
      if (!conn.sessionId) {
        const prior = messages
          .slice(0, -1)
          .filter(
            (m) =>
              (m.role === "user" || m.role === "assistant") && m.content.trim(),
          )
          .slice(-20);
        if (prior.length && userTexts.length) {
          const lines = ["[此前对话记录，请延续上下文]"];
          for (const m of prior) {
            lines.push(`${m.role === "user" ? "我" : "你"}：${m.content.slice(0, 1500)}`);
          }
          lines.push("[记录结束，以下是新消息]");
          prompt = `${lines.join("\n")}\n\n${prompt}`;
        }
        if (system) prompt = `${system}\n\n${prompt}`;
      }
      try {
        return await conn.lock.run(async () => {
          let items: Awaited<ReturnType<typeof buildAttachmentItems>>["items"] = [];
          if (attachments.length) {
            await conn.ensureSession();
            const built = await buildAttachmentItems(conn, attachments, mediaCtx);
            items = built.items;
            prompt = appendUploadedManifest(prompt, items);
          }
          const result = await conn.ask(prompt, {
            timeoutMs: inputTimeoutMs(input) ?? timeouts.chatMs,
            items,
            onDelta,
            onEvent: onEvent as never,
          });
          // 回复里带媒体时解析+localize（console chat 媒体转存口径）
          const media: ExecutorMediaItem[] = [];
          const seen = new Set<string>();
          for (const cand of result.candidates) {
            const key = `${cand.sourceType}:${cand.value.slice(0, 128)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            try {
              const item = await resolveCandidate(
                conn,
                cand,
                {
                  maxBytes:
                    cand.kind === "video"
                      ? 100 * 1024 * 1024
                      : 15 * 1024 * 1024,
                  inline: true,
                  allowThumbnail: false,
                  preferLocal: input.source !== "v1",
                },
                mediaCtx,
              );
              if (item.url) media.push(item);
            } catch {
              /* 媒体解析失败不拖垮文本回复 */
            }
            if (media.length >= 12) break;
          }
          return {
            reply: result.text,
            content: result.text,
            text: result.text,
            media,
            session_id: result.sessionId,
            node_id: result.nodeId,
            channel: "protocol",
          } as JsonObject;
        });
      } catch (e) {
        dropConn(conn); // protocol_chat：失败丢连接，下次重建
        throw e;
      }
    });
  }

  async function media(
    kind: "image" | "video",
    input: ExecutorInput,
  ): Promise<JsonObject> {
    const prompt = str(input.prompt, input.message);
    if (!prompt) {
      throw new ExecutorError("提示词为空", { status: 400, code: "empty_prompt" });
    }
    const firstFrame =
      kind === "video" ? str(input.firstFrame, input.first_frame) : "";
    const refs = [
      ...(firstFrame ? [firstFrame] : []),
      ...inputRefs(input),
    ].filter((r, i, arr) => arr.indexOf(r) === i);
    const fullPrompt = buildMediaPrompt(kind, prompt, {
      hasRefs: refs.length > 0,
      aspectRatio: str(input.aspectRatio, input.aspect_ratio, input.ratio) || null,
      size: str(input.size) || null,
      duration: num(input.duration, input.dur, input.seconds) ?? null,
      extra: str(input.extra) || null,
    });
    const scope = str(input.scope) || "default";
    const preferLocal = input.source !== "v1";
    const result = await runWithFallback(kind, inputAccountId(input), async (account) => {
      const conn = await getConn(account, scope);
      try {
        const r = await conn.lock.run(() =>
          runMedia(
            conn,
            kind,
            fullPrompt,
            refs,
            {
              timeoutMs:
                inputTimeoutMs(input) ??
                (kind === "image" ? timeouts.imageMs : timeouts.videoMs),
              inline: input.inline !== false,
              maxBytes: num(input.maxBytes, input.max_bytes),
              allowThumbnail: input.allowThumbnail === true,
              preferLocal,
            },
            mediaCtx,
          ),
        );
        return { ...r } as unknown as JsonObject;
      } catch (e) {
        if (conn.dead) dropConn(conn);
        throw e;
      }
    });
    if (kind === "video") {
      const id = `video_${String(result.node_id ?? "").replace(/-/g, "").slice(0, 24)}`;
      videoRegistry.set(id, {
        status: "completed",
        progress: 100,
        url: typeof result.url === "string" ? result.url : null,
        local_url:
          typeof result.local_url === "string" ? result.local_url : null,
        error: null,
        account_id: String(result.account_id ?? ""),
        created_at: Math.floor(clock.now() / 1000),
        node_id: String(result.node_id ?? ""),
        session_id: String(result.session_id ?? ""),
      });
      result.id = id;
      result.status = "completed";
      result.progress = 100;
    }
    return result;
  }

  async function videoStatus(input: ExecutorInput): Promise<JsonObject> {
    const videoId = str(input.videoId, input.video_id, input.id);
    const entry = videoId ? videoRegistry.get(videoId) : undefined;
    if (entry) {
      return {
        id: videoId,
        status: entry.status,
        progress: entry.progress,
        url: entry.url,
        local_url: entry.local_url,
        error: entry.error,
        account_id: entry.account_id,
      };
    }
    const task = asObject(input.task);
    if (task && typeof task.url === "string" && task.url) {
      return {
        id: videoId,
        status: "completed",
        progress: 100,
        url: task.url,
        error: null,
        account_id: task.account_id ?? inputAccountId(input),
      };
    }
    // 未知任务：返回 {} 表示无信息，v1 层据此保留登记/404，
    // 不假装 in_progress（Python 内核无 protocol_video_status）。
    return {};
  }

  function publicAccounts(): JsonObject[] {
    const nowSec = Math.floor(clock.now() / 1000);
    const fileStore = store instanceof FileAccountsStore ? store : null;
    const st = fileStore?.proxyState() ?? { global: "", overrides: [] };
    return pool.listAccounts().map((raw) => {
      const a = publicAccount(raw as unknown as JsonObject, nowSec);
      const server = effectiveProxy(raw);
      a.proxy_masked = server ? maskProxy(server) : "";
      if (st.overrides.includes(raw.id) && server) {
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

  async function accountsList(): Promise<JsonObject> {
    return { accounts: publicAccounts() };
  }

  async function quotaOverview(): Promise<JsonObject> {
    const accounts = pool.listAccounts();
    const nowSec = clock.now() / 1000;
    return {
      total: accounts.length,
      usable: accounts.filter(
        (a) =>
          a.enabled !== false &&
          a.ok !== false &&
          accountHasLogin(a) &&
          !coolingUntil(a, "all", nowSec),
      ).length,
      cooling: coolingAccounts(accounts, "video", nowSec),
      accounts: accounts.map((a) => ({
        id: a.id,
        label: a.label ?? a.id,
        quota: a.quota ?? null,
        video_cooldown_until: a.video_cooldown_until ?? null,
        video_cooldown_reason: a.video_cooldown_reason ?? null,
        image_cooldown_until: a.image_cooldown_until ?? null,
        quota_cooldown_until: a.quota_cooldown_until ?? null,
        ok: a.ok ?? null,
        enabled: a.enabled ?? true,
      })),
      overview: consoleQuotaOverview(publicAccounts()),
    };
  }

  async function protocolSessions(input: ExecutorInput): Promise<JsonObject> {
    const accountId = inputAccountId(input);
    if (!accountId) {
      throw new ExecutorError("account_id 不能为空", {
        status: 400,
        code: "account_id_required",
      });
    }
    const account = pool.listAccounts().find((a) => a.id === accountId);
    if (!account) {
      throw new ExecutorError("指定账号不存在", {
        status: 404,
        code: "account_not_found",
      });
    }
    const scope = str(input.scope) || "default";
    const conn = await getConn(account, scope);
    try {
      const { status, body } = await conn.lock.run(() =>
        conn.unary(
          "POST",
          "/api/session/list",
          Buffer.from(JSON.stringify({})),
          timeouts.unaryMs,
        ),
      );
      let data: unknown = null;
      try {
        data = body.length ? JSON.parse(body.toString("utf-8")) : null;
      } catch {
        data = body.toString("utf-8").slice(0, 4000);
      }
      return { account_id: accountId, status, data };
    } catch (e) {
      if (conn.dead) dropConn(conn);
      throw wrapError(e);
    }
  }

  return {
    mock: false,
    paths,
    chat,
    image: (input) => media("image", input),
    video: (input) => media("video", input),
    videoStatus,
    accountsList,
    quotaOverview,
    protocolSessions,
    async close() {
      for (const conn of conns.values()) conn.close();
      conns.clear();
    },
    resetSession(accountId, scope = "private") {
      sessions.set(`${accountId}:${scope}`, null);
      const conn = conns.get(`${accountId}:${scope}`);
      if (conn) {
        conn.sessionId = null;
        conn.subscribed = false;
        conn.sessionRestored = false;
      }
    },
    async localizeMedia(url: string) {
      return localizeMedia(url, {
        mediaDir: paths.mediaDir,
        urlPrefix: mediaCtx.mediaUrlPrefix,
        download: async (u) => {
          // 无账号上下文时直连下载第一方直链（media_grant 自带授权）
          const transport = httpTransportFactory("");
          const { status, data, contentType } = await transport.getBytes(
            u,
            { "User-Agent": "Mozilla/5.0", Accept: "*/*" },
            180_000,
          );
          if (status < 200 || status >= 300) {
            throw new Error(`下载失败 HTTP ${status}`);
          }
          return { data, contentType };
        },
      });
    },
  };
}

// 供集成层/测试直接引用下载守卫口径（避免重复实现）
export { downloadBytes as executorDownloadBytes };
