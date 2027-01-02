/**
 * 统一模型池（同晚星一套模型池）：Muse 内置模型与外部 API 模型同一列表管理，
 * 含来源、能力、启停、轮询顺序、扩展参数。Muse 模型覆盖配置存
 * data/model-pool.json；外部模型配置随渠道存 external-channels.json。
 * 创作台 / 小助理 / 画布 / 对外 /v1 都从这里取模型。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ExternalChannels, cleanParams, parseExtModel, type Capability,
} from "./external-channels.js";

export interface PoolModel {
  id: string; label: string; source: "muse" | "external" | "auto";
  capability: Capability; enabled: boolean; order: number;
  params: Record<string, unknown>;
  channel_id?: string; channel_name?: string; model?: string; auto?: boolean;
}

export const IMAGE_DEFAULT_PARAMS = { ratio: "9:16", n: 1, watermark: false };
export const MUSE_MODELS: { id: string; capability: Capability; label: string }[] = [
  { id: "muse-spark", capability: "chat", label: "muse-spark · 对话" },
  { id: "muse-image", capability: "image", label: "muse-image · 生图" },
  { id: "muse-video", capability: "video", label: "muse-video · 生视频" },
];

interface Override { enabled?: boolean; order?: number; params?: Record<string, unknown> }

export class ModelPool {
  private file: string;
  readonly external: ExternalChannels;
  constructor(private dataDir: string) {
    this.file = join(dataDir, "model-pool.json");
    this.external = new ExternalChannels(dataDir);
  }
  private overrides(): Record<string, Override> {
    try {
      const v = JSON.parse(readFileSync(this.file, "utf-8"));
      return v && typeof v === "object" ? v : {};
    } catch { return {}; }
  }
  private saveOverrides(o: Record<string, Override>): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(o, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  /** 全池列表（含停用，供设置页管理）；enabledOnly 供创作台/小助理/画布取用。 */
  list(enabledOnly = false): PoolModel[] {
    const ov = this.overrides();
    const muse: PoolModel[] = MUSE_MODELS.map((m, i) => ({
      id: m.id, label: m.label, source: "muse" as const, capability: m.capability,
      enabled: ov[m.id]?.enabled !== false,
      order: ov[m.id]?.order ?? i,
      params: m.capability==="image" ? {...IMAGE_DEFAULT_PARAMS, ...cleanParams(ov[m.id]?.params)} : cleanParams(ov[m.id]?.params),
      channel_name: "Muse 账号池", model: m.id,
    }));
    const ext: PoolModel[] = this.external.list().flatMap((c) =>
      c.models.map((m) => ({
        id: `ext:${c.id}:${m.id}`, label: `${c.name} · ${m.id}`,
        source: "external" as const, capability: m.capability,
        enabled: c.enabled !== false && m.enabled !== false,
        order: m.order ?? 0, params: m.capability==="image" ? {...IMAGE_DEFAULT_PARAMS, ...cleanParams(m.params)} : cleanParams(m.params),
        channel_id: c.id, channel_name: c.name, model: m.id,
      })));
    const autos: PoolModel[] = this.external.models()
      .filter((m) => m.auto)
      .map((m) => ({
        id: m.id, label: m.label, source: "auto" as const,
        capability: m.capability as Capability, enabled: true,
        order: -1, params: {}, channel_id: "auto",
        channel_name: "自动轮询", model: "auto", auto: true,
      }));
    const all = [...autos, ...muse, ...ext]
      .sort((a, b) => a.order - b.order);
    return enabledOnly ? all.filter((m) => m.enabled) : all;
  }
  /** 统一更新：启停 / 轮询顺序 / 扩展参数（JSON）。 */
  update(id: string, patch: Record<string, unknown>): PoolModel {
    const ext = parseExtModel(id);
    if (ext && ext.channelId !== "auto") {
      this.external.updateModel(ext.channelId, ext.modelId, patch);
    } else if (MUSE_MODELS.some((m) => m.id === id)) {
      const ov = this.overrides();
      const cur = ov[id] ?? {};
      if (patch.enabled !== undefined) cur.enabled = Boolean(patch.enabled);
      if (patch.order !== undefined) cur.order = Number(patch.order) || 0;
      if (patch.params !== undefined) cur.params = cleanParams(patch.params);
      ov[id] = cur;
      this.saveOverrides(ov);
    } else {
      throw Object.assign(new Error("模型不存在"), { status: 404 });
    }
    return this.list().find((m) => m.id === id)!;
  }
  /** 某模型扩展参数（请求合并用）；不存在回 {}。 */
  paramsOf(id: unknown): Record<string, unknown> {
    const hit = this.list().find((m) => m.id === String(id ?? ""));
    return hit ? { ...hit.params } : {};
  }
}
export const modelPoolFileExists = (dataDir: string) =>
  existsSync(join(dataDir, "model-pool.json"));
