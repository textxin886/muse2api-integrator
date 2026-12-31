/**
 * Muse 原生协议 wire 层纯逻辑。
 * 对照 muse_protocol.py：protobuf 手写编解码、app/service 帧构造、
 * chunk 切分/重组、service 响应解析、网关凭据获取（transport 注入）、
 * 凭据缓存、chat 请求构造、sentinel 审批、session 辅助、文本去重。
 *
 * 未移植：Noise XX 握手与加解密（Python 版依赖 noiseprotocol；
 * Node 侧需 X25519 + AES-256-GCM + SHA256 的 Noise 状态机，
 * 标准库有 crypto 原语但无现成 Noise 实现，见 README）。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NeedsAuth, ProtocolFallback } from "./errors.js";
import {
  GatewayCreds,
  MAX_NOISE_CHUNK,
  MUSE_ORIGIN,
  SERVICE_DAEMON,
  SERVICE_SENTINEL,
  museHeaders,
  type JsonTransport,
} from "./transport.js";
import type { ApprovalItem, ChatItem, JsonObject, StreamEvent } from "./types.js";

// ---------- protobuf 手写编解码（varint / length-delimited / 32/64 位跳过） ----------

function varintBytes(v: bigint): number[] {
  if (v < 0n) throw new Error("varint 不能为负");
  const out: number[] = [];
  let x = v;
  while (x > 0x7fn) {
    out.push(Number(x & 0x7fn) | 0x80);
    x >>= 7n;
  }
  out.push(Number(x));
  return out;
}

export class PbWriter {
  private buf: number[] = [];

  uint(fieldNo: number, v: number | bigint): this {
    this.buf.push(...varintBytes(BigInt(fieldNo << 3)), ...varintBytes(BigInt(v)));
    return this;
  }

  bool(fieldNo: number, v: boolean): this {
    return this.uint(fieldNo, v ? 1 : 0);
  }

  bytes(fieldNo: number, v: Uint8Array): this {
    this.buf.push(
      ...varintBytes(BigInt((fieldNo << 3) | 2)),
      ...varintBytes(BigInt(v.length)),
    );
    // 分片拼入，避免大帧 spread 栈溢出（fs/write、内联参考图 >100KB）
    for (let i = 0; i < v.length; i += 8192) {
      this.buf.push(...v.subarray(i, i + 8192));
    }
    return this;
  }

  string(fieldNo: number, v: string): this {
    return this.bytes(fieldNo, new TextEncoder().encode(v));
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.buf);
  }
}

export interface PbField {
  field: number;
  intValue?: bigint;
  bytesValue?: Uint8Array;
}

export function pbDecode(buf: Uint8Array): PbField[] {
  const out: PbField[] = [];
  let pos = 0;
  const readVarint = (): bigint => {
    let res = 0n;
    let shift = 0n;
    for (;;) {
      if (pos >= buf.length) throw new Error("pb: truncated varint");
      const b = buf[pos++] as number;
      res |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return res;
      shift += 7n;
      if (shift > 63n) throw new Error("pb: varint overflow");
    }
  };
  while (pos < buf.length) {
    const key = readVarint();
    const fieldNo = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (fieldNo === 0) throw new Error("pb: field 0");
    if (wire === 0) {
      out.push({ field: fieldNo, intValue: readVarint() });
    } else if (wire === 2) {
      const n = Number(readVarint());
      if (pos + n > buf.length) throw new Error("pb: truncated bytes");
      out.push({ field: fieldNo, bytesValue: buf.slice(pos, pos + n) });
      pos += n;
    } else if (wire === 1) {
      pos = Math.min(pos + 8, buf.length);
    } else if (wire === 5) {
      pos = Math.min(pos + 4, buf.length);
    } else {
      throw new Error(`pb: unsupported wire ${wire}`);
    }
  }
  return out;
}

export function pbGet(fields: PbField[], n: number): PbField | undefined {
  return fields.find((f) => f.field === n);
}

const pbInt = (fields: PbField[], n: number, dflt = 0): number => {
  const f = pbGet(fields, n);
  return f?.intValue !== undefined ? Number(f.intValue) : dflt;
};
const pbBytes = (fields: PbField[], n: number): Uint8Array =>
  pbGet(fields, n)?.bytesValue ?? new Uint8Array(0);

// ---------- Noise 帧：chunk -> service_req -> service_frame -> app ----------

export function buildAppRequest(
  verb: string,
  path: string,
  body: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const app = new PbWriter().string(1, verb).string(2, path);
  app.bytes(
    3,
    new PbWriter().string(1, "Accept-Encoding").string(2, "identity").finish(),
  );
  if (verb !== "GET" || body.length > 0) {
    app.bytes(
      3,
      new PbWriter().string(1, "content-type").string(2, "application/json").finish(),
    );
  }
  if (body.length > 0) app.bytes(4, body);
  return app.bool(5, true).finish();
}

export function buildServiceRequest(
  streamId: number,
  service: number,
  verb: string,
  path: string,
  body: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const frame = new PbWriter()
    .uint(1, streamId)
    .bytes(2, buildAppRequest(verb, path, body))
    .finish();
  const w = new PbWriter();
  if (service !== 0) w.uint(1, service); // daemon=0 时省略 field 1
  return w.bytes(2, frame).finish();
}

/** 切成明文 chunk 帧（加密前）。chunkId 为随机 u64。 */
export function chunkServiceRequest(
  serviceReq: Uint8Array,
  chunkId?: bigint,
  maxChunk: number = MAX_NOISE_CHUNK,
): Uint8Array[] {
  const id =
    chunkId ?? BigInt(`0x${randomBytes(8).toString("hex")}`);
  const total = Math.max(1, Math.ceil(serviceReq.length / maxChunk));
  const out: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    out.push(
      new PbWriter()
        .uint(1, id)
        .uint(2, i)
        .uint(3, total)
        .bytes(4, serviceReq.slice(i * maxChunk, (i + 1) * maxChunk))
        .finish(),
    );
  }
  return out;
}

/** 按 chunk_id 重组分片；完整后返回 service 响应明文。 */
export class ChunkAssembler {
  private parts = new Map<string, Map<number, Uint8Array>>();

  feedPlainFrame(plain: Uint8Array): Uint8Array | null {
    const nf = pbDecode(plain);
    const chunkId = (pbGet(nf, 1)?.intValue ?? 0n).toString();
    const idx = pbInt(nf, 2, 0);
    const total = pbInt(nf, 3, 1) || 1;
    const part = pbBytes(nf, 4);
    if (total <= 1) return part;
    let entry = this.parts.get(chunkId);
    if (!entry) {
      entry = new Map();
      this.parts.set(chunkId, entry);
    }
    entry.set(idx, part);
    if (entry.size < total) return null;
    this.parts.delete(chunkId);
    const chunks: Uint8Array[] = [];
    let len = 0;
    for (let i = 0; i < total; i++) {
      const c = entry.get(i) ?? new Uint8Array(0);
      chunks.push(c);
      len += c.length;
    }
    const whole = new Uint8Array(len);
    let off = 0;
    for (const c of chunks) {
      whole.set(c, off);
      off += c.length;
    }
    return whole;
  }
}

export function parseServiceResponse(whole: Uint8Array): StreamEvent | null {
  const sr = pbDecode(whole);
  const sfField = pbGet(sr, 1);
  if (!sfField?.bytesValue) return null;
  const sf = pbDecode(sfField.bytesValue);
  const streamId = pbInt(sf, 1, 0);
  const r = pbGet(sf, 3);
  if (r?.bytesValue) {
    const rf = pbDecode(r.bytesValue);
    return {
      kind: "response",
      streamId,
      status: pbInt(rf, 1, 200) || 200,
      body: pbBytes(rf, 3),
      endBody: pbInt(rf, 4, 0) !== 0,
      code: 0,
      reason: "",
    };
  }
  const bc = pbGet(sf, 4);
  if (bc?.bytesValue) {
    const bf = pbDecode(bc.bytesValue);
    return {
      kind: "body_chunk",
      streamId,
      status: 200,
      body: pbBytes(bf, 1),
      endBody: pbInt(bf, 2, 0) !== 0,
      code: 0,
      reason: "",
    };
  }
  const rst = pbGet(sf, 5);
  if (rst?.bytesValue) {
    const rf = pbDecode(rst.bytesValue);
    return {
      kind: "reset",
      streamId,
      status: 200,
      body: new Uint8Array(0),
      endBody: false,
      code: pbInt(rf, 1, 0),
      reason: new TextDecoder().decode(pbBytes(rf, 2)),
    };
  }
  return null;
}

/**
 * 协议事实：审批端点在 sentinel 服务（service=1），其余
 * chat/fs/session/spaces/history 在 daemon 服务（service=0）。
 */
export function serviceForPath(path: string): number {
  const p = (path ?? "").split("?", 1)[0] as string;
  return p === "/approvals" || p.startsWith("/approvals/")
    ? SERVICE_SENTINEL
    : SERVICE_DAEMON;
}

// ---------- 网关凭据（HTTP，cookie 鉴权；transport 注入） ----------

export async function authCheck(
  cookie: string,
  transport: JsonTransport,
): Promise<boolean> {
  if (!cookie.trim()) throw new NeedsAuth("缺少 Muse 登录 Cookie");
  const { status, body } = await transport.postJson(
    `${MUSE_ORIGIN}/api/auth/check`,
    museHeaders(cookie),
    {},
  );
  if (status === 401 || status === 403) {
    throw new NeedsAuth("Muse 登录已过期或被风控拦截");
  }
  return (
    body !== null &&
    typeof body === "object" &&
    (body as JsonObject).ok === true
  );
}

export interface FetchCredsOptions {
  rounds?: number;
  sleep?: (seconds: number) => Promise<void> | void;
}

/**
 * wake + lease-vm 轮询 → hatch/token → noise-notary-token（可缺省）。
 * 50 秒预算内每 3 轮 wake 一次，vmType 依次试 standard / hatch_vm，
 * status=assigned 且 gatewayUrl/vmId 非空才算租到；
 * notary 以 delegation. 开头表示机密 VM，需回退网页端。
 */
export async function fetchGatewayCreds(
  cookie: string,
  transport: JsonTransport,
  opts: FetchCredsOptions = {},
): Promise<GatewayCreds> {
  const rounds = opts.rounds ?? 14;
  const sleep = opts.sleep ?? ((): void => undefined);
  const headers = museHeaders(cookie);
  let leased: [string, string, string] | null = null;
  for (let rnd = 0; rnd < rounds; rnd++) {
    if (rnd % 3 === 0) {
      try {
        await transport.postJson(
          `${MUSE_ORIGIN}/api/hatch/vm/wake`,
          headers,
          { retry_count: rnd },
          4_000,
        );
      } catch {
        /* wake 失败不阻断 lease */
      }
    }
    for (const vmType of ["standard", "hatch_vm"]) {
      const { status, body } = await transport.postJson(
        `${MUSE_ORIGIN}/api/hatch/lease-vm`,
        headers,
        { vmType },
      );
      if (status === 401 || status === 403) throw new NeedsAuth("Muse 登录已过期");
      if (status < 200 || status >= 300 || !body || typeof body !== "object") continue;
      const v = body as JsonObject;
      const gw = typeof v.gatewayUrl === "string" ? v.gatewayUrl : "";
      const vmName = typeof v.vmName === "string" ? v.vmName : "";
      const vmId = (typeof v.vmId === "string" && v.vmId) || vmName;
      if (v.status === "assigned" && gw && vmId) {
        leased = [vmId, vmName || vmId, gw];
        break;
      }
      if (
        ["error", "failed", "disconnected", "suspended", "banned", "denied", "disabled"].includes(
          String(v.status ?? "").toLowerCase(),
        )
      ) {
        throw new ProtocolFallback(`Muse VM 状态异常 (${String(v.status)})`);
      }
    }
    if (leased) break;
    await sleep(1.8);
  }
  if (!leased) throw new ProtocolFallback("Muse VM 暂未分配");
  const [vmId, vmName, gatewayUrl] = leased;

  const { status, body: tok } = await transport.postJson(
    `${MUSE_ORIGIN}/api/hatch/token`,
    headers,
    { vmAddress: gatewayUrl, vmName },
    30_000,
  );
  if (status === 401 || status === 403) {
    throw new NeedsAuth("Muse 登录已过期或触发风控");
  }
  if (
    status < 200 ||
    status >= 300 ||
    !tok ||
    typeof tok !== "object" ||
    !(tok as JsonObject).token
  ) {
    throw new ProtocolFallback(`Muse 获取 token 失败: HTTP ${status}`);
  }
  let notary =
    typeof (tok as JsonObject).notary_token === "string"
      ? ((tok as JsonObject).notary_token as string)
      : null;
  if (!notary) {
    try {
      const { body: nv } = await transport.postJson(
        `${MUSE_ORIGIN}/api/hatch/noise-notary-token`,
        headers,
        { vmName },
      );
      if (nv && typeof nv === "object") {
        const n = nv as JsonObject;
        notary =
          (typeof n.notaryToken === "string" && n.notaryToken) ||
          (typeof n.notary_token === "string" && n.notary_token) ||
          null;
      }
    } catch {
      notary = null;
    }
  }
  if (typeof notary === "string" && notary.startsWith("delegation.")) {
    throw new ProtocolFallback("机密 VM (CVM) 需网页端证明");
  }
  return new GatewayCreds(vmId, gatewayUrl, String((tok as JsonObject).token), notary);
}

// ---------- 网关凭据缓存（TTL 240s，key 不落明文 cookie） ----------

export const CREDS_CACHE_TTL_SECONDS = 240;

export function credsCacheKey(cookie: string, proxy = ""): string {
  return createHash("sha256").update(`${cookie}\x00${proxy}`).digest("hex");
}

export class GatewayCredsCache {
  private cache = new Map<string, { creds: GatewayCreds; expiresAt: number }>();

  async get(
    cookie: string,
    transport: JsonTransport,
    opts: FetchCredsOptions & {
      proxyUrl?: string;
      forceRefresh?: boolean;
      nowSeconds?: number;
    } = {},
  ): Promise<GatewayCreds> {
    const key = credsCacheKey(cookie, opts.proxyUrl ?? "");
    const t = opts.nowSeconds ?? Date.now() / 1000;
    if (opts.forceRefresh) {
      this.cache.delete(key);
    } else {
      const hit = this.cache.get(key);
      if (hit && t < hit.expiresAt) return hit.creds;
      this.cache.delete(key);
    }
    const creds = await fetchGatewayCreds(cookie, transport, opts);
    if (this.cache.size > 64) this.cache.clear();
    this.cache.set(key, { creds, expiresAt: t + CREDS_CACHE_TTL_SECONDS });
    return creds;
  }

  invalidate(cookie?: string | null, proxy = ""): void {
    if (cookie === undefined || cookie === null) this.cache.clear();
    else this.cache.delete(credsCacheKey(cookie, proxy));
  }
}

// ---------- chat 请求构造 ----------

const enc = new TextEncoder();

export function subscribeBody(sessionId?: string | null): Uint8Array {
  const body: JsonObject = { delta_stream: true };
  if (sessionId) body.session_id = sessionId;
  return enc.encode(JSON.stringify(body));
}

export function chatStreamBody(
  prompt: string,
  opts: { sessionId?: string | null; nodeId?: string; items?: ChatItem[] } = {},
): { body: Uint8Array; nodeId: string } {
  const nodeId = opts.nodeId ?? randomUUID();
  const items: unknown[] = [...(opts.items ?? [])];
  if (prompt.trim() || items.length === 0) {
    items.push({ type: "text", text: prompt });
  }
  const body: JsonObject = {
    items,
    node_id: nodeId,
    capabilities: ["delta_stream"],
  };
  if (opts.sessionId) body.session_id = opts.sessionId;
  return { body: enc.encode(JSON.stringify(body)), nodeId };
}

export function historyPath(sessionId?: string | null, limit = 50): string {
  if (sessionId) {
    const q = new URLSearchParams({ limit: String(limit), session_id: sessionId });
    return `/chat/history?${q.toString()}`;
  }
  return `/chat/history?limit=${limit}`;
}

export function isolatedSessionStartBody(): Uint8Array {
  return enc.encode(
    JSON.stringify({
      method: "/api/session/start",
      params: { origin: "fresh", lifecycle: "persistent" },
    }),
  );
}

// ---------- session 辅助 ----------

export function extractSessionId(val: unknown, depth = 0): string | null {
  if (depth > 5) return null;
  if (Array.isArray(val)) {
    for (const v of val) {
      const r = extractSessionId(v, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (val && typeof val === "object") {
    const o = val as JsonObject;
    const sid = o.session_id ?? o.sessionId;
    if (typeof sid === "string" && sid.trim()) return sid.trim();
    for (const v of Object.values(o)) {
      const r = extractSessionId(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

export function sessionThreadUrl(sessionId: string): string {
  return `${MUSE_ORIGIN}/chat/${encodeURIComponent(sessionId)}`;
}

export function parseSessionThreadUrl(url: string): string | null {
  const m = (url ?? "").match(/\/chat\/([A-Za-z0-9_-]{8,})/);
  return m ? (m[1] as string) : null;
}

/** delta 重放去重：整段已在尾部则不重复拼，半重叠只拼新尾巴。 */
export function mergeDeltaText(current: string, delta: string): string {
  if (!delta) return current;
  if (!current) return delta;
  if (current.endsWith(delta)) return current;
  for (let overlap = Math.min(current.length, delta.length); overlap > 0; overlap--) {
    if (current.endsWith(delta.slice(0, overlap))) {
      return current + delta.slice(overlap);
    }
  }
  return current + delta;
}

export function stripWidgetPlaceholders(text: string): string {
  return (text ?? "").replace(/\[\[hatch_widget:[^\]]+\]\]/g, "").trim();
}

// ---------- 审批（sentinel /approvals） ----------

const sField = (o: JsonObject, k: string): string | null =>
  typeof o[k] === "string" && (o[k] as string).trim() ? (o[k] as string).trim() : null;

function approvalItems(container: unknown, depth = 0): JsonObject[] {
  if (depth > 4) return [];
  if (Array.isArray(container)) {
    return container.flatMap((it) => approvalItems(it, depth + 1));
  }
  if (!container || typeof container !== "object") return [];
  const o = container as JsonObject;
  const aid = sField(o, "approval_id") ?? sField(o, "id");
  if (
    aid &&
    ["decision", "options", "title", "summary", "command", "destination", "tool_name", "kind", "status"].some(
      (k) => k in o,
    )
  ) {
    return [o];
  }
  const out: JsonObject[] = [];
  for (const key of ["approvals", "pending", "items", "data", "result"]) {
    if (key in o) out.push(...approvalItems(o[key], depth + 1));
  }
  return out;
}

/** GET /approvals 响应 → ApprovalItem 列表（容忍多层包裹）。 */
export function parsePendingApprovals(val: unknown): ApprovalItem[] {
  const items: ApprovalItem[] = [];
  const seen = new Set<string>();
  for (const raw of approvalItems(val)) {
    const aid = (sField(raw, "approval_id") ?? sField(raw, "id") ?? "").trim();
    if (!aid || seen.has(aid)) continue;
    const status = String(raw.status ?? "").toLowerCase();
    if (["approved", "denied", "resolved", "expired", "cancelled", "canceled"].includes(status)) {
      continue;
    }
    seen.add(aid);
    const rev = raw.expected_message_revision ?? raw.message_revision;
    const opts = Array.isArray(raw.options) ? raw.options : [];
    items.push({
      approvalId: aid,
      title: sField(raw, "title") ?? sField(raw, "summary") ?? "",
      detail:
        sField(raw, "command") ??
        sField(raw, "destination") ??
        sField(raw, "detail") ??
        sField(raw, "explanation") ??
        "",
      sessionId: sField(raw, "session_id") ?? "",
      options: opts.map((o) =>
        o && typeof o === "object"
          ? String(
              (o as JsonObject).id ?? (o as JsonObject).value ?? o,
            )
          : String(o),
      ),
      expectedMessageRevision: typeof rev === "number" ? Math.trunc(rev) : null,
      raw,
    });
  }
  return items;
}

const DECISION_MAP: Record<string, string> = {
  allow: "allow_once",
  approve: "allow_once",
  approve_once: "allow_once",
  allow_this_time: "allow_once",
  allow_always_scoped: "allow_always",
  deny: "deny_once",
  reject: "deny_once",
  decline: "deny_once",
  cancel: "deny_once",
};

/** → {path, body}。ID 含路径注入字符直接拒绝。 */
export function approvalDecideRequest(
  approvalId: string,
  decision: string,
  opts: { expectedMessageRevision?: number | null; alwaysScope?: string | null } = {},
): { path: string; body: JsonObject } {
  const aid = (approvalId ?? "").trim();
  if (!aid || /[/?#\\]/.test(aid) || aid.includes("..")) {
    throw new Error("审批 ID 格式无效");
  }
  const wire =
    DECISION_MAP[(decision ?? "").trim().toLowerCase()] ??
    (decision ?? "").trim().toLowerCase();
  if (!["allow_once", "allow_always", "deny_once", "deny_always"].includes(wire)) {
    throw new Error(`未知审批决定: ${decision}`);
  }
  const body: JsonObject = {
    approval_id: aid,
    decision: wire,
    notification_channel: "ui",
  };
  if (wire === "allow_always" || wire === "deny_always") {
    const scope = (opts.alwaysScope ?? "").trim() || "destination_domain";
    body.always_scope = scope;
    if (wire === "allow_always") body.allow_always_scope = scope;
  }
  if (opts.expectedMessageRevision !== undefined && opts.expectedMessageRevision !== null) {
    body.expected_message_revision = opts.expectedMessageRevision;
  }
  return { path: `/approvals/${aid}/decide`, body };
}

export function isNegativeDecision(decision: string): boolean {
  const low = (decision ?? "").toLowerCase();
  return ["deny", "reject", "cancel", "decline"].some((k) => low.includes(k));
}
