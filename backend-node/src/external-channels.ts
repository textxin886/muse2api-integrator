/**
 * API 渠道（OpenAI 格式）：用户自加多个渠道，每渠道多个聊天/生图/生视频模型。
 * 配置存 data/external-channels.json（600，API Key 只写不回显）；
 * 模型对外 id = ext:<渠道id>:<上游模型id>，经后端带钥转发。
 * 自动轮询 id = ext:auto:<chat|image|video>：同能力跨渠道轮换选用，
 * 失败自动换下一个重试，失败模型冷却后恢复（同 Muse 账号池调度）；
 * 指定具体模型直达，不轮换。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export type Capability = "chat" | "image" | "video";
export interface ExternalModel {
  id: string; capability: Capability;
  enabled?: boolean; order?: number;
  /** 扩展参数（JSON 对象）：请求时合并透传，请求指定参数优先。 */
  params?: Record<string, unknown>;
}
/** 扩展参数合并：模型默认 params 打底，请求显式参数覆盖；model 字段不可被覆盖。 */
export function mergeParams(
  params: Record<string, unknown> | undefined,
  explicit: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(params ?? {}), ...explicit };
  if ("model" in explicit) out.model = explicit.model;
  return out;
}
/** 是否 Agnes 形态上游（图生图走 extra_body.image/response_format）。 */
export function isAgnesLike(channel: { name?: string; baseUrl?: string }, modelId: string): boolean {
  return /agnes/i.test(`${channel.name ?? ""} ${channel.baseUrl ?? ""} ${modelId}`);
}
function refStrings(v: unknown, out: string[]): void {
  if (typeof v === "string" && v.trim()) out.push(v.trim());
  else if (Array.isArray(v)) for (const x of v) refStrings(x, out);
  else if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["url", "image_url", "data", "b64_json"]) if (typeof o[k] === "string") { out.push(String(o[k])); break; }
  }
}
/**
 * Agnes 图生图适配：参考图（image/images/input_reference/reference_image(s)）
 * 统一转 extra_body.image 数组；response_format 挪进 extra_body；
 * output_format 剔除（Agnes 无此字段）。
 */
export function adaptAgnesImagePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out = { ...payload };
  delete out.output_format;
  const extra: Record<string, unknown> =
    out.extra_body && typeof out.extra_body === "object" && !Array.isArray(out.extra_body)
      ? { ...(out.extra_body as Record<string, unknown>) } : {};
  const refs: string[] = [];
  refStrings(extra.image, refs);
  for (const k of ["image", "images", "input_reference", "reference_image", "reference_images"]) {
    refStrings(out[k], refs); delete out[k];
  }
  if (refs.length) extra.image = [...new Set(refs)];
  if (out.response_format !== undefined) {
    if (extra.response_format === undefined) extra.response_format = out.response_format;
    delete out.response_format;
  }
  if (Object.keys(extra).length) out.extra_body = extra; else delete out.extra_body;
  return out;
}
/**
 * 生图响应归一化：Agnes 返回 data[].url="" + b64_json，画布优先读 url
 * 读到空串判 MODEL_RESULT_MISSING。剔除空 url/revised_prompt，只留有效字段。
 */
export function normalizeImageResponse(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const out = { ...(data as Record<string, unknown>) };
  if (Array.isArray(out.data)) {
    out.data = out.data.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const o = { ...(item as Record<string, unknown>) };
      for (const k of ["url", "b64_json", "revised_prompt"])
        if (typeof o[k] === "string" && !(o[k] as string).trim()) delete o[k];
      return o;
    });
  }
  return out;
}
export function cleanParams(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>))
    if (k && k !== "model") out[k] = val;
  return out;
}
/** Key 池一行（搬晚星 llm-config 逻辑）：多 key 轮询、启停、排序、QPM、并发。 */
export interface ChannelKey {
  id: string; name: string; apiKey: string;
  enabled: boolean; sort: number; qpm: number; concurrency: number;
}
export interface ExternalChannel {
  id: string; name: string; baseUrl: string; apiKey: string;
  keys?: ChannelKey[];
  models: ExternalModel[]; enabled: boolean;
}
/** 旧单 key 数据迁移为 key 池首行，兼容现有 external-channels.json。 */
export function channelKeys(c: ExternalChannel): ChannelKey[] {
  if (c.keys?.length) return [...c.keys].sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
  return c.apiKey ? [{ id: "k_legacy", name: "默认", apiKey: c.apiKey,
    enabled: true, sort: 0, qpm: 0, concurrency: 0 }] : [];
}
const KEY_RR = new Map<string, number>();
const KEY_COOL = new Map<string, number>();
const KEY_QPM = new Map<string, number[]>();
const KEY_INFLIGHT = new Map<string, number>();
/** Key 池轮询取钥：轮换、跳过停用/冷却/QPM 满/并发满。 */
export function pickChannelKey(c: ExternalChannel, exclude = new Set<string>()): ChannelKey | null {
  const all = channelKeys(c).filter((k) => k.enabled !== false && k.apiKey && !exclude.has(k.id));
  if (!all.length) return null;
  const now = Date.now();
  const start = (KEY_RR.get(c.id) ?? 0) % all.length;
  for (let i = 0; i < all.length; i++) {
    const k = all[(start + i) % all.length];
    const id = `${c.id}:${k.id}`;
    if ((KEY_COOL.get(id) ?? 0) > now) continue;
    if (k.qpm > 0) {
      const hits = (KEY_QPM.get(id) ?? []).filter((t) => now - t < 60000);
      KEY_QPM.set(id, hits);
      if (hits.length >= k.qpm) continue;
    }
    if (k.concurrency > 0 && (KEY_INFLIGHT.get(id) ?? 0) >= k.concurrency) continue;
    KEY_RR.set(c.id, start + i + 1);
    KEY_QPM.set(id, [...(KEY_QPM.get(id) ?? []), now]);
    KEY_INFLIGHT.set(id, (KEY_INFLIGHT.get(id) ?? 0) + 1);
    return k;
  }
  return null;
}
export function releaseChannelKey(c: ExternalChannel, k: ChannelKey, status?: number): void {
  const id = `${c.id}:${k.id}`;
  KEY_INFLIGHT.set(id, Math.max(0, (KEY_INFLIGHT.get(id) ?? 1) - 1));
  if (status === 429 || (status !== undefined && status >= 500))
    KEY_COOL.set(id, Date.now() + cooldownMs(status));
  else if (status !== undefined && status < 400) KEY_COOL.delete(id);
}

export const extModelId = (ch: string, model: string) => `ext:${ch}:${model}`;
export function parseExtModel(v: unknown): { channelId: string; modelId: string } | null {
  const s = String(v ?? "");
  if (!s.startsWith("ext:")) return null;
  const rest = s.slice(4); const i = rest.indexOf(":");
  if (i <= 0 || i === rest.length - 1) return null;
  return { channelId: rest.slice(0, i), modelId: rest.slice(i + 1) };
}

export const isAutoModel = (v: unknown, cap?: Capability): boolean => {
  const s = String(v ?? "");
  return s === "auto" || (cap ? s === `ext:auto:${cap}` : /^ext:auto:(chat|image|video)$/.test(s));
};
export const autoModelId = (cap: Capability) => `ext:auto:${cap}`;
const CAP_LABEL: Record<Capability, string> = { chat: "聊天", image: "生图", video: "生视频" };
/** 画布友好显示名（画布模型 name 即发送 id，后端按别名解析回内部 id）。 */
export const autoLabel = (cap: Capability) => `自动轮询·${CAP_LABEL[cap]}`;
export function parseAutoLabel(v: unknown): Capability | null {
  const s = String(v ?? "").trim();
  for (const cap of ["chat", "image", "video"] as Capability[])
    if (s === autoLabel(cap) || s === `自动轮询 · ${CAP_LABEL[cap]}`) return cap;
  return null;
}

interface SchedState { rr: Record<string, number>; cooldown: Map<string, number> }
const SCHED = new Map<string, SchedState>();
const cooldownMs = (status?: number) =>
  Number(process.env.EXT_CHANNEL_COOLDOWN_MS) ||
  (status === 429 ? 300_000 : 60_000);

export class ExternalChannels {
  private file: string;
  private sched: SchedState;
  constructor(dataDir: string) {
    this.file = join(dataDir, "external-channels.json");
    let st = SCHED.get(this.file);
    if (!st) { st = { rr: {}, cooldown: new Map() }; SCHED.set(this.file, st); }
    this.sched = st;
  }
  list(): ExternalChannel[] {
    try {
      const v = JSON.parse(readFileSync(this.file, "utf-8"));
      return Array.isArray(v?.channels) ? v.channels : [];
    } catch { return []; }
  }
  private save(channels: ExternalChannel[]): void {
    mkdirSync(join(this.file, ".."), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ channels }, null, 2), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* 忽略 */ }
    renameSync(tmp, this.file);
  }
  publicList() {
    return this.list().map((c) => ({
      id: c.id, name: c.name, baseUrl: c.baseUrl, enabled: c.enabled !== false,
      has_key: channelKeys(c).some((k) => k.apiKey), models: c.models,
      keys: channelKeys(c).map((k) => ({ id: k.id, name: k.name, has_key: Boolean(k.apiKey),
        enabled: k.enabled !== false, sort: k.sort ?? 0, qpm: k.qpm ?? 0,
        concurrency: k.concurrency ?? 0,
        cooldown_s: Math.max(0, Math.ceil(((KEY_COOL.get(`${c.id}:${k.id}`) ?? 0) - Date.now()) / 1000)) })),
    }));
  }
  /** 同能力全部可用候选（启用渠道），顺序即配置顺序。 */
  candidates(cap: Capability) {
    return this.list().filter((c) => c.enabled !== false).flatMap((c) =>
      c.models.filter((m) => m.capability === cap && m.enabled !== false)
        .map((m) => ({ channel: c, model: m, key: extModelId(c.id, m.id) })))
      .sort((a, b) => (a.model.order ?? 0) - (b.model.order ?? 0));
  }
  models() {
    const real = this.list().filter((c) => c.enabled !== false).flatMap((c) =>
      c.models.filter((m) => m.enabled !== false).map((m) => ({
        id: extModelId(c.id, m.id), channel_id: c.id, channel_name: c.name,
        model: m.id, capability: m.capability, auto: false, source: "external",
        enabled: true, order: m.order ?? 0, params: m.params ?? {},
        label: `${c.name} · ${m.id}`,
      })));
    const autos = (["chat", "image", "video"] as Capability[])
      .filter((cap) => this.candidates(cap).length)
      .map((cap) => ({
        id: autoModelId(cap), channel_id: "auto", channel_name: "自动轮询",
        model: "auto", capability: cap, auto: true, source: "auto",
        enabled: true, order: -1, params: {},
        label: `自动轮询 · ${CAP_LABEL[cap]}`,
      }));
    return [...autos, ...real];
  }
  /** 轮询取下一个候选：轮换顺序、跳过冷却与已试；全冷却返回 null。 */
  pickAuto(cap: Capability, exclude: Set<string> = new Set()) {
    const all = this.candidates(cap).filter((x) => !exclude.has(x.key));
    if (!all.length) return null;
    const now = Date.now();
    const start = (this.sched.rr[cap] ?? 0) % all.length;
    for (let i = 0; i < all.length; i++) {
      const cand = all[(start + i) % all.length];
      if ((this.sched.cooldown.get(cand.key) ?? 0) <= now) {
        this.sched.rr[cap] = start + i + 1;
        return cand;
      }
    }
    return null;
  }
  /** 是否还有未冷却、未试过的候选（不推进轮换指针）。 */
  hasAvailable(cap: Capability, exclude: Set<string> = new Set()): boolean {
    const now = Date.now();
    return this.candidates(cap).some((x) =>
      !exclude.has(x.key) && (this.sched.cooldown.get(x.key) ?? 0) <= now);
  }
  markFailure(key: string, status?: number): void {
    this.sched.cooldown.set(key, Date.now() + cooldownMs(status));
  }
  markSuccess(key: string): void { this.sched.cooldown.delete(key); }
  /** 冷却剩余毫秒（0=可用），供状态展示/测试。 */
  cooldownLeft(key: string): number {
    return Math.max(0, (this.sched.cooldown.get(key) ?? 0) - Date.now());
  }
  resolve(modelValue: unknown, capability?: Capability) {
    const p = parseExtModel(modelValue);
    if (!p) return null;
    const channel = this.list().find((c) => c.id === p.channelId && c.enabled !== false);
    if (!channel) throw Object.assign(new Error("外部渠道不存在或已停用"), { status: 404, code: "channel_not_found" });
    const model = channel.models.find((m) => m.id === p.modelId && m.enabled !== false);
    if (!model) throw Object.assign(new Error(`外部模型 ${p.modelId} 未在渠道中配置`), { status: 404, code: "model_not_found" });
    if (capability && model.capability !== capability)
      throw Object.assign(new Error(`模型 ${p.modelId} 能力为 ${model.capability}，不能用于 ${capability}`), { status: 400, code: "capability_mismatch" });
    return { channel, model };
  }
  /** 友好名解析：上游原名（如 agnes-3.0-flash）直达对应渠道模型。 */
  resolveAlias(modelValue: unknown, capability?: Capability) {
    const s = String(modelValue ?? "").trim();
    if (!s || parseExtModel(s) || parseAutoLabel(s)) return null;
    for (const channel of this.list().filter((c) => c.enabled !== false)) {
      const model = channel.models.find((m) =>
        m.id === s && m.enabled !== false &&
        (!capability || m.capability === capability));
      if (model) return { channel, model };
    }
    return null;
  }
  /** 是否外部模型值：内部 ext id / 自动轮询友好名 / 上游原名。 */
  isExternalValue(modelValue: unknown, capability?: Capability): boolean {
    return Boolean(parseExtModel(modelValue) ||
      (capability ? parseAutoLabel(modelValue) === capability : parseAutoLabel(modelValue)) ||
      this.resolveAlias(modelValue, capability));
  }
  upsert(input: Record<string, unknown>, existingId?: string) {
    const channels = this.list();
    const prev = existingId ? channels.find((c) => c.id === existingId) : undefined;
    if (existingId && !prev) throw Object.assign(new Error("渠道不存在"), { status: 404 });
    const name = String(input.name ?? prev?.name ?? "").trim();
    const baseUrl = String(input.baseUrl ?? input.base_url ?? prev?.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (!name) throw Object.assign(new Error("渠道名称不能为空"), { status: 400 });
    let u: URL;
    try { u = new URL(baseUrl); } catch { throw Object.assign(new Error("Base URL 不合法，如 https://dashscope.aliyuncs.com/compatible-mode/v1"), { status: 400 }); }
    if (!/^https?:$/.test(u.protocol)) throw Object.assign(new Error("Base URL 只支持 http/https"), { status: 400 });
    const rawModels = Array.isArray(input.models) ? input.models : prev?.models ?? [];
    const models: ExternalModel[] = [];
    for (const m of rawModels as Record<string, unknown>[]) {
      const id = String(m?.id ?? m?.name ?? "").trim();
      const cap = String(m?.capability ?? "chat");
      if (!id) continue;
      if (!["chat", "image", "video"].includes(cap))
        throw Object.assign(new Error(`模型 ${id} 能力须为 chat/image/video`), { status: 400 });
      if (!models.some((x) => x.id === id && x.capability === cap))
        models.push({ id, capability: cap as Capability,
          enabled: m.enabled === undefined ? true : Boolean(m.enabled),
          order: Number.isFinite(Number(m.order)) ? Number(m.order) : 0,
          params: cleanParams(m.params) });
    }
    if (!models.length) throw Object.assign(new Error("至少配置一个模型（id + 能力 chat/image/video）"), { status: 400 });
    const keyIn = String(input.apiKey ?? input.api_key ?? "").trim();
    const prevKeys = prev ? channelKeys(prev) : [];
    let keys: ChannelKey[] | undefined;
    if (Array.isArray(input.keys)) {
      keys = [];
      for (const [i, raw] of (input.keys as Record<string, unknown>[]).entries()) {
        const old = prevKeys.find((k) => k.id === String(raw?.id ?? ""));
        const kv = String(raw?.apiKey ?? raw?.api_key ?? "").trim() || old?.apiKey || "";
        if (!kv && !old) continue;
        keys.push({ id: old?.id ?? ("k_" + randomBytes(5).toString("hex")),
          name: String(raw?.name ?? old?.name ?? `Key ${i + 1}`).trim() || `Key ${i + 1}`,
          apiKey: kv, enabled: raw?.enabled === undefined ? true : Boolean(raw.enabled),
          sort: Number.isFinite(Number(raw?.sort)) ? Number(raw.sort) : i,
          qpm: Math.max(0, Number(raw?.qpm) || 0),
          concurrency: Math.max(0, Number(raw?.concurrency) || 0) });
      }
    }
    const channel: ExternalChannel = {
      id: prev?.id ?? ("ch_" + randomBytes(6).toString("hex")),
      name, baseUrl, models, keys,
      apiKey: keyIn || prev?.apiKey || "",
      enabled: input.enabled === undefined ? prev?.enabled !== false : Boolean(input.enabled),
    };
    const next = prev ? channels.map((c) => (c.id === prev.id ? channel : c)) : [...channels, channel];
    this.save(next);
    return this.publicList().find((c) => c.id === channel.id)!;
  }
  /** 模型池统一更新入口：外部模型启停/轮询顺序/扩展参数。 */
  updateModel(channelId: string, modelId: string, patch: Record<string, unknown>) {
    const channels = this.list();
    const ch = channels.find((c) => c.id === channelId);
    const model = ch?.models.find((m) => m.id === modelId);
    if (!ch || !model) throw Object.assign(new Error("模型不存在"), { status: 404 });
    if (patch.enabled !== undefined) model.enabled = Boolean(patch.enabled);
    if (patch.order !== undefined) model.order = Number(patch.order) || 0;
    if (patch.params !== undefined) model.params = cleanParams(patch.params);
    this.save(channels);
    return model;
  }
  remove(id: string): boolean {
    const channels = this.list();
    const next = channels.filter((c) => c.id !== id);
    if (next.length === channels.length) return false;
    this.save(next); return true;
  }
}

/** 上游报字段不支持时，从错误文案提取字段名（须在请求体中存在）。 */
export function unsupportedField(errorText: string, payload: Record<string, unknown>): string | null {
  const keys = Object.keys(payload).filter((k) => k !== "model" && k !== "prompt");
  for (const k of keys) {
    if (errorText.includes(k) &&
      /不支持|不是[^，。]*支持|not support|unsupported|unknown|unrecognized|invalid|unexpected|extra/i.test(errorText))
      return k;
  }
  return null;
}

/** 转发到上游 OpenAI 格式接口；Key 池轮询，429/5xx/连接失败自动换钥重试。 */
export async function forwardExternal(
  channel: ExternalChannel, path: string,
  init: { method?: string; body?: string | Buffer; contentType?: string; timeoutMs?: number; apiKey?: string } = {},
): Promise<Response> {
  const url = channel.baseUrl.replace(/\/+$/, "") + path;
  const tried = new Set<string>();
  let lastResp: Response | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const key = init.apiKey !== undefined
      ? { id: "k_explicit", name: "指定", apiKey: init.apiKey, enabled: true, sort: 0, qpm: 0, concurrency: 0 }
      : pickChannelKey(channel, tried);
    if (!key && attempt > 0) break;
    if (key) tried.add(key.id);
    const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
    if (key?.apiKey) headers.authorization = `Bearer ${key.apiKey}`;
    if (init.contentType) headers["content-type"] = init.contentType;
    try {
      const resp = await fetch(url, {
        method: init.method ?? "POST", headers, body: init.body,
        signal: AbortSignal.timeout(init.timeoutMs ?? 600_000),
      });
      if (key) releaseChannelKey(channel, key, resp.status);
      lastResp = resp;
      if ((resp.status === 429 || resp.status >= 500) && init.apiKey === undefined
          && channelKeys(channel).some((k) => k.enabled !== false && !tried.has(k.id))) {
        await resp.text().catch(() => "");
        continue;
      }
      return resp;
    } catch (e) {
      if (key) releaseChannelKey(channel, key, 502);
      if (init.apiKey !== undefined || !channelKeys(channel).some((k) => k.enabled !== false && !tried.has(k.id)))
        throw Object.assign(
          new Error(`外部渠道「${channel.name}」连接失败：${e instanceof Error ? e.message : String(e)}`),
          { status: 502, code: "external_channel_error" });
    }
  }
  if (lastResp) return lastResp;
  throw Object.assign(new Error(`外部渠道「${channel.name}」Key 池全部冷却或限流`),
    { status: 503, code: "key_pool_exhausted" });
}
export const externalFileExists = (dataDir: string) => existsSync(join(dataDir, "external-channels.json"));
