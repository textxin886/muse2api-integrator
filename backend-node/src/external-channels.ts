/**
 * 自定义 OpenAI 兼容渠道（千问/DeepSeek/硅基流动等 OpenAI 格式 API）。
 * 配置存 data/external-channels.json（600，API Key 只写不回显）；
 * 外部模型对外 id = ext:<渠道id>:<上游模型id>，聊天/生图/生视频
 * 经后端代理转发到渠道 Base URL 的 OpenAI 格式接口。
 * 视频各家差异大：按 OpenAI /videos 透传+轮询，任务 id 包一层渠道前缀。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export type Capability = "chat" | "image" | "video";
export interface ExternalModel { id: string; capability: Capability }
export interface ExternalChannel {
  id: string; name: string; baseUrl: string; apiKey: string;
  models: ExternalModel[]; enabled: boolean;
}

export const extModelId = (ch: string, model: string) => `ext:${ch}:${model}`;
export function parseExtModel(v: unknown): { channelId: string; modelId: string } | null {
  const s = String(v ?? "");
  if (!s.startsWith("ext:")) return null;
  const rest = s.slice(4); const i = rest.indexOf(":");
  if (i <= 0 || i === rest.length - 1) return null;
  return { channelId: rest.slice(0, i), modelId: rest.slice(i + 1) };
}

export class ExternalChannels {
  private file: string;
  constructor(dataDir: string) { this.file = join(dataDir, "external-channels.json"); }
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
      has_key: Boolean(c.apiKey), models: c.models,
    }));
  }
  models() {
    return this.list().filter((c) => c.enabled !== false).flatMap((c) =>
      c.models.map((m) => ({
        id: extModelId(c.id, m.id), channel_id: c.id, channel_name: c.name,
        model: m.id, capability: m.capability,
        label: `${c.name} · ${m.id}`,
      })));
  }
  resolve(modelValue: unknown, capability?: Capability) {
    const p = parseExtModel(modelValue);
    if (!p) return null;
    const channel = this.list().find((c) => c.id === p.channelId && c.enabled !== false);
    if (!channel) throw Object.assign(new Error("外部渠道不存在或已停用"), { status: 404, code: "channel_not_found" });
    const model = channel.models.find((m) => m.id === p.modelId);
    if (!model) throw Object.assign(new Error(`外部模型 ${p.modelId} 未在渠道中配置`), { status: 404, code: "model_not_found" });
    if (capability && model.capability !== capability)
      throw Object.assign(new Error(`模型 ${p.modelId} 能力为 ${model.capability}，不能用于 ${capability}`), { status: 400, code: "capability_mismatch" });
    return { channel, model };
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
        models.push({ id, capability: cap as Capability });
    }
    if (!models.length) throw Object.assign(new Error("至少配置一个模型（id + 能力 chat/image/video）"), { status: 400 });
    const keyIn = String(input.apiKey ?? input.api_key ?? "").trim();
    const channel: ExternalChannel = {
      id: prev?.id ?? ("ch_" + randomBytes(6).toString("hex")),
      name, baseUrl, models,
      apiKey: keyIn || prev?.apiKey || "",
      enabled: input.enabled === undefined ? prev?.enabled !== false : Boolean(input.enabled),
    };
    const next = prev ? channels.map((c) => (c.id === prev.id ? channel : c)) : [...channels, channel];
    this.save(next);
    return this.publicList().find((c) => c.id === channel.id)!;
  }
  remove(id: string): boolean {
    const channels = this.list();
    const next = channels.filter((c) => c.id !== id);
    if (next.length === channels.length) return false;
    this.save(next); return true;
  }
}

/** 转发到上游 OpenAI 格式接口；返回原始 Response，调用方透传/归一。 */
export async function forwardExternal(
  channel: ExternalChannel, path: string,
  init: { method?: string; body?: string | Buffer; contentType?: string; timeoutMs?: number } = {},
): Promise<Response> {
  const url = channel.baseUrl.replace(/\/+$/, "") + path;
  const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
  if (channel.apiKey) headers.authorization = `Bearer ${channel.apiKey}`;
  if (init.contentType) headers["content-type"] = init.contentType;
  try {
    return await fetch(url, {
      method: init.method ?? "POST", headers, body: init.body,
      signal: AbortSignal.timeout(init.timeoutMs ?? 600_000),
    });
  } catch (e) {
    throw Object.assign(
      new Error(`外部渠道「${channel.name}」连接失败：${e instanceof Error ? e.message : String(e)}`),
      { status: 502, code: "external_channel_error" });
  }
}
export const externalFileExists = (dataDir: string) => existsSync(join(dataDir, "external-channels.json"));
