/**
 * 错误分类与额度文案解析。
 * 对照：scheduler.classify_quota / cooldown_seconds / fmt_left /
 * fmt_until，muse_protocol.classify_protocol_error /
 * detect_media_quota_exhausted / text_promises_async_media /
 * message_done_has_pending_work / classify_activity /
 * is_approval_activity / is_subagent_event / is_terminal_tool_event。
 */
import type { ProtocolErrorClass, QuotaClass, QuotaKind } from "./types.js";

const QUOTA_LABEL: Record<QuotaKind, string> = {
  video_weekly: "视频周额度已用完",
  video_daily: "视频日额度已用完",
  video_limit: "视频生成额度已达上限",
  image_limit: "图片生成额度已达上限",
  weekly: "周额度已用完",
  region: "当前地区不支持该媒体生成",
  limit: "额度已达上限",
};

const hasAny = (s: string, keys: readonly string[]): boolean =>
  keys.some((k) => s.includes(k));

/** 额度文案（中英文）→ 结构化分类；不是额度问题返回 null。 */
export function classifyQuota(text: string): QuotaClass | null {
  const t = text ?? "";
  const low = t.toLowerCase();
  let kind: QuotaKind;
  if (
    hasAny(low, ["not available in your region", "not available in your country"]) ||
    hasAny(t, ["该地区暂不支持", "所在地区不支持", "地区不支持"])
  ) {
    kind = "region";
  } else if (
    hasAny(low, [
      "video_weekly_budget_exhausted",
      "media_weekly_budget_exhausted",
      "weekly video generation limit",
      "reached your weekly video",
    ]) ||
    (t.includes("视频") &&
      hasAny(t, ["近 7 天", "近7天", "周额度", "本周", "7 天的额度", "7天的额度"]))
  ) {
    kind = "video_weekly";
  } else if (
    hasAny(low, [
      "video_daily_budget_exhausted",
      "media_daily_budget_exhausted",
      "daily video generation limit",
      "reached your daily video",
    ]) ||
    (t.includes("视频") && hasAny(t, ["今日额度", "日额度", "今天的额度"]))
  ) {
    kind = "video_daily";
  } else if (
    (low.includes("video") &&
      low.includes("limit") &&
      hasAny(low, ["reached", "exhaust", "exceed", "used up"])) ||
    (t.includes("视频") &&
      t.includes("额度") &&
      hasAny(t, ["上限", "用完", "耗尽", "限制", "不足"]))
  ) {
    kind = "video_limit";
  } else if (
    (t.includes("图片") || t.includes("生图")) &&
    t.includes("额度") &&
    hasAny(t, ["上限", "用完", "耗尽", "限制", "不足"])
  ) {
    kind = "image_limit";
  } else if (t.includes("周额度") && hasAny(t, ["用完", "耗尽", "上限"])) {
    kind = "weekly";
  } else if (
    t.includes("额度") &&
    hasAny(t, ["上限", "用完", "耗尽"]) &&
    hasAny(t, ["生成", "限制"])
  ) {
    kind = "limit";
  } else {
    return null;
  }
  const scope = kind.startsWith("video")
    ? "video"
    : kind === "image_limit"
      ? "image"
      : "all";
  return { kind, scope, label: QUOTA_LABEL[kind] };
}

const COOLDOWN_BASE: Record<string, number> = {
  video_weekly: 24 * 3600,
  region: 24 * 3600,
  video_daily: 6 * 3600,
  video_limit: 3600,
  image_limit: 3600,
  weekly: 24 * 3600,
  limit: 1800,
};
const COOLDOWN_CAP: Record<string, number> = {
  video_weekly: 7 * 86400,
  weekly: 7 * 86400,
};

/** 指数退让：第 streak 次（从 1 起）= 基数 * 2^(streak-1)，封顶。 */
export function cooldownSeconds(kind: string, streak: number): number {
  const base = COOLDOWN_BASE[kind] ?? 1800;
  const cap = COOLDOWN_CAP[kind] ?? 24 * 3600;
  return Math.trunc(Math.min(cap, base * 2 ** Math.max(0, streak - 1)));
}

export function fmtLeft(secs: number): string {
  const s = Math.max(0, Math.trunc(secs));
  if (s >= 86400) return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`;
  if (s >= 3600) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
  if (s >= 60) return `${Math.floor(s / 60)} 分钟`;
  return `${s} 秒`;
}

/** 对照 scheduler.fmt_until：本地时间 MM-DD HH:MM（入参为秒级 epoch）。 */
export function fmtUntil(tsSeconds: number): string {
  const d = new Date(tsSeconds * 1000);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * → auth / session_not_found / startup_not_ready / http_rejected /
 * transport / unknown。session 失效换新旁聊重试，启动未就绪退避重试，
 * HTTP 明确拒绝不重试，传输断线重连重订阅。
 */
export function classifyProtocolError(msg: string): ProtocolErrorClass {
  const low = (msg ?? "").toLowerCase();
  if (
    hasAny(low, ["401", "403", "needsauth", "登录已过期", "unauthorized", "forbidden"])
  ) {
    return "auth";
  }
  if (
    hasAny(low, [
      "session_not_found",
      "session not found",
      "unknown session",
      "no such session",
    ])
  ) {
    return "session_not_found";
  }
  if (
    hasAny(low, ["not ready", "starting", "warming", "vm 暂未分配", "lease", "unavailable"])
  ) {
    return "startup_not_ready";
  }
  if (hasAny(low, ["http 4", "bad request", "invalid"])) return "http_rejected";
  if (
    hasAny(low, ["closed", "disconnect", "reset", "timeout", "connection", "eof", "broken pipe"])
  ) {
    return "transport";
  }
  return "unknown";
}

/** 额度/地区限制文案识别，命中返回可读原因。 */
export function detectMediaQuotaExhausted(text: string): string | null {
  const cls = classifyQuota(text ?? "");
  if (cls) return cls.label;
  const low = (text ?? "").toLowerCase();
  if (
    hasAny(low, [
      "video_weekly_budget_exhausted",
      "media_weekly_budget_exhausted",
      "weekly video generation limit",
      "reached your weekly video",
    ])
  ) {
    return "视频周额度已用完";
  }
  if (
    hasAny(low, [
      "video_daily_budget_exhausted",
      "media_daily_budget_exhausted",
      "daily video generation limit",
      "reached your daily video",
    ])
  ) {
    return "视频日额度已用完";
  }
  if (
    low.includes("video") &&
    low.includes("limit") &&
    hasAny(low, ["reached", "exhaust", "exceed", "used up"])
  ) {
    return "视频生成额度已达上限";
  }
  if (
    hasAny(low, [
      "not available in your region",
      "not available in your country",
      "该地区暂不支持",
      "所在地区不支持",
    ])
  ) {
    return "当前地区不支持该媒体生成";
  }
  return null;
}

/** 回复只承诺稍后交付（后台生成中），需继续等而非当完成。 */
export function textPromisesAsyncMedia(text: string): boolean {
  const t = text ?? "";
  return hasAny(t, [
    "正在生成",
    "生成中",
    "稍后",
    "马上就好",
    "请稍等",
    "完成后",
    "generating",
    "in progress",
    "will be ready",
  ]);
}

const PENDING_STOP = new Set([
  "tool_use",
  "tool_calls",
  "requires_action",
  "approval",
  "needs_review",
  "waiting_review",
  "pending_review",
  "review_required",
]);
const PENDING_STATUS = new Set([
  "waiting_approval",
  "pending_approval",
  "needs_review",
  "waiting_review",
  "pending_review",
  "review_required",
  "in_progress",
  "running",
  "pending",
  "generating",
]);

const strField = (o: Record<string, unknown>, k: string): string =>
  typeof o[k] === "string" && (o[k] as string).trim() ? (o[k] as string).trim() : "";

/** message_done 后是否还有工具/审批/后台任务在跑（媒体可能还没到）。 */
export function messageDoneHasPendingWork(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  const stop = (strField(p, "stop_reason") || strField(p, "finish_reason")).toLowerCase();
  if (PENDING_STOP.has(stop)) return true;
  if (PENDING_STATUS.has(strField(p, "status").toLowerCase())) return true;
  if (Array.isArray(p.actions) && p.actions.length > 0) return true;
  if (strField(p, "background_job_id") || p.is_background) return true;
  const ph = p.placeholders;
  if (
    Array.isArray(ph) &&
    ph.some(
      (x) =>
        x !== null &&
        typeof x === "object" &&
        ((x as Record<string, unknown>).resolved === false ||
          PENDING_STATUS.has(
            strField(x as Record<string, unknown>, "status").toLowerCase(),
          )),
    )
  ) {
    return true;
  }
  return false;
}

const IDLE_ACTIVITIES = new Set([
  "",
  "idle",
  "ready",
  "done",
  "completed",
  "finished",
  "stopped",
  "error",
  "failed",
  "available",
  "standby",
  "online",
  "sleeping",
  "waiting_for_user",
  "waiting_input",
]);
const WAITING_ACTIVITIES = new Set([
  "waiting_for_subagents",
  "waiting_subagent",
  "running_tool",
  "executing",
  "tool_use",
  "tool_call",
  "subagent_running",
  "thinking",
  "working",
  "processing",
  "planning",
  "rendering",
  "generating",
  "queued",
  "busy",
  "searching",
  "reading",
  "writing",
  "browsing",
  "running",
]);

/** activity_code → idle / waiting / active。waiting 表示回合还没完。 */
export function classifyActivity(code: string): "idle" | "waiting" | "active" {
  const c = (code ?? "").trim().toLowerCase();
  if (IDLE_ACTIVITIES.has(c)) return "idle";
  if (WAITING_ACTIVITIES.has(c)) return "waiting";
  return "active";
}

export function isApprovalActivity(code: string): boolean {
  const c = (code ?? "").trim().toLowerCase();
  return hasAny(c, [
    "approv",
    "permission",
    "consent",
    "confirm",
    "egress",
    "requires_action",
    "action_required",
    "review",
  ]);
}

export function isSubagentEvent(
  ev: Record<string, unknown>,
  payload?: Record<string, unknown> | null,
): boolean {
  for (const box of [ev, payload ?? {}]) {
    if (box && typeof box === "object") {
      for (const key of ["stream_lane", "transcript_surface"]) {
        if (String(box[key] ?? "").trim().toLowerCase() === "subagent") return true;
      }
    }
  }
  return false;
}

export function isTerminalToolEvent(name: string): boolean {
  const low = (name ?? "").toLowerCase();
  return hasAny(low, ["result", "done", "complete", "finish", "end", "error", "fail", "cancel"]);
}

/** 对照 muse_protocol.NeedsAuth / ProtocolFallback。 */
export class NeedsAuth extends Error {
  override name = "NeedsAuth";
}
export class ProtocolFallback extends Error {
  override name = "ProtocolFallback";
}
