/**
 * 协议内核共享类型（任务 C 首批移植）。
 * 对照 Python：shell/api/muse_protocol.py、protocol_kernel.py、
 * scheduler.py、openai_api.py。最终目标为全量替代 Python 后端，
 * 不设计长期双后端共存；本目录只放可独立测试的纯逻辑与可注入
 * transport，真实网络（Noise/WS/SOCKS5）见 README 未移植清单。
 */

export type JsonObject = Record<string, unknown>;

export type MediaKind = "image" | "video" | "audio" | "file";
export type MediaSourceType = "daemon" | "http" | "data";

/** 对照 muse_protocol.MediaCandidate。 */
export interface MediaCandidate {
  kind: MediaKind;
  sourceType: MediaSourceType;
  /** daemon 相对路径 / http URL / data URL。 */
  value: string;
  mimeType?: string | null;
  name?: string | null;
  /** variants.original 等 http 备选（media_grant 直链）。 */
  fallbackUrl?: string | null;
}

export function mediaCandidateDedupKey(c: MediaCandidate): string {
  if (c.sourceType === "data") {
    return `data:${c.value.length}:${c.value.slice(0, 64)}`;
  }
  return `${c.sourceType}:${c.value}`;
}

/** 对照 muse_protocol.StreamEvent。 */
export interface StreamEvent {
  kind: "response" | "body_chunk" | "reset";
  streamId: number;
  status: number;
  body: Uint8Array;
  endBody: boolean;
  code: number;
  reason: string;
}

/** 对照 muse_protocol.ChatEvent（subscribe 流事件）。 */
export interface ChatEvent {
  name: string;
  payload: JsonObject;
  textDelta: string;
  activityCode: string;
  tool: JsonObject | null;
  done: boolean;
  raw: JsonObject;
}

/** 对照 muse_protocol.ApprovalItem（sentinel /approvals）。 */
export interface ApprovalItem {
  approvalId: string;
  title: string;
  detail: string;
  sessionId: string;
  options: string[];
  expectedMessageRevision: number | null;
  raw: JsonObject;
}

/** 对照 scheduler.classify_quota 的结构化结果。 */
export type QuotaKind =
  | "region"
  | "video_weekly"
  | "video_daily"
  | "video_limit"
  | "image_limit"
  | "weekly"
  | "limit";
export type QuotaScope = "video" | "image" | "all";
export interface QuotaClass {
  kind: QuotaKind;
  scope: QuotaScope;
  label: string;
}

/** 对照 muse_protocol.classify_protocol_error。 */
export type ProtocolErrorClass =
  | "auth"
  | "session_not_found"
  | "startup_not_ready"
  | "http_rejected"
  | "transport"
  | "unknown";

/** 账号记录的最小形态（accounts.json 条目，字段与 Python 版一致）。 */
export interface AccountRecord {
  id: string;
  label?: string;
  enabled?: boolean;
  ok?: boolean;
  cookies?: Record<string, string>;
  proxy?:
    | string
    | { server?: string; username?: string; password?: string }
    | null;
  quota?: {
    weekly_used_pct?: number;
    extra_balance?: number;
    weekly_reset_at?: number;
    [key: string]: unknown;
  };
  gen_ok?: number;
  gen_fail?: number;
  last_used?: number;
  video_cooldown_until?: number;
  video_cooldown_reason?: string;
  video_cooldown_kind?: string;
  image_cooldown_until?: number;
  image_cooldown_reason?: string;
  quota_cooldown_until?: number;
  quota_cooldown_reason?: string;
  video_quota_streak?: number;
  quota_streak?: number;
  [key: string]: unknown;
}

/** 账号池写口（对照 scheduler.mark_* 的 pool.update_account）。 */
export interface AccountPool {
  listAccounts(): AccountRecord[];
  updateAccount(id: string, patch: Partial<AccountRecord>): void;
}

/** 对照 protocol_kernel.protocol_media 的返回 dict。 */
export interface MediaResultItem {
  kind: string;
  url: string;
  mime_type: string | null;
  name: string | null;
  path: string | null;
  remote_url: string | null;
  size_bytes: number | null;
  error?: string;
}
export interface MediaResult {
  kind: "image" | "video";
  url: string;
  mime_type: string | null;
  name: string | null;
  path: string | null;
  remote_url: string | null;
  size_bytes: number | null;
  media: MediaResultItem[];
  text: string;
  session_id: string;
  node_id: string;
  channel: "protocol";
}

/** chat 附件 item（对照 inline_image_item / file_ref_item / text）。 */
export type ChatItem =
  | { type: "text"; text: string }
  | {
      type: "image";
      mime_type: string;
      data_base64: string;
      filename: string;
    }
  | {
      type: "file_ref";
      mime_type: string;
      path: string;
      filename: string;
    };
