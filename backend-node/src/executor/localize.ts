/**
 * 媒体 localize（第三阶段 A 路）：生成媒体转存 data/media。
 *
 * 口径对齐 Python mcp_bridge.localize_media / main._localize_result：
 * - data: URL 与第一方 https（.metaaivm.com/.meta.ai/.muse.ai）直链
 *   转存本地，返回 /media/<sha256 前 24 位><ext>；同内容同名去重。
 * - 已是 /media/、非第一方 http(s)、空串、下载失败、超 300MB：
 *   原样返回（失败不拖垮当次生成）。
 * 与 Python 的差异（有意）：下载走账号代理 transport（Python
 * localize_media 直连 httpx，media_grant 直链自带授权；账号代理
 * 出口更一致），且支持注入 downloader 便于测试；ext 推断补
 * webp/gif/mov/wav/mp3（Python 只认 png/jpg/mp4/webm，其余 .bin，
 * 前端按扩展名播视频时 .bin 会黑屏）。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { detectMimeFromMagic, parseDataUrl } from "../protocol/media.js";
import { isFirstParty } from "../protocol/transport.js";

const MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
};

export const LOCALIZE_MAX_BYTES = 300 * 1024 * 1024;

export interface LocalizeOptions {
  mediaDir: string;
  /** 返回 URL 前缀，默认 "/media/"（main.py /media/{name} 路由）。 */
  urlPrefix?: string;
  maxBytes?: number;
  /** https 第一方直链下载器（账号代理）；缺省不下载 http，只转 data:。 */
  download?: (url: string) => Promise<{ data: Uint8Array; contentType: string }>;
}

function extFor(mime: string, url: string, data: Uint8Array): string {
  const byMime = MIME_EXT[mime.split(";", 1)[0]?.trim().toLowerCase() ?? ""];
  if (byMime) return byMime;
  const magic = detectMimeFromMagic(data);
  if (magic && MIME_EXT[magic]) return MIME_EXT[magic] as string;
  const lower = url.toLowerCase();
  for (const ext of [".mp4", ".webm", ".mov", ".png", ".jpg", ".jpeg", ".webp", ".gif"]) {
    if (lower.includes(ext)) return ext === ".jpeg" ? ".jpg" : ext;
  }
  return ".bin";
}

/** 字节直接落盘（daemon 拉到的媒体不必先拼 data URL 再解）。 */
export async function localizeBytes(
  data: Uint8Array,
  mime: string,
  opts: LocalizeOptions,
): Promise<string | null> {
  const max = opts.maxBytes ?? LOCALIZE_MAX_BYTES;
  if (!data.length || data.length > max) return null;
  const name =
    createHash("sha256").update(data).digest("hex").slice(0, 24) +
    extFor(mime, "", data);
  const file = join(opts.mediaDir, name);
  await mkdir(opts.mediaDir, { recursive: true });
  if (!existsSync(file)) {
    const tmp = `${file}.tmp-${process.pid}-${createHash("sha256")
      .update(data)
      .digest("hex")
      .slice(24, 32)}`;
    await writeFile(tmp, data);
    await rename(tmp, file);
  }
  return `${opts.urlPrefix ?? "/media/"}${name}`;
}

/** URL/data 转存；失败或不适用原样返回（Python localize_media 语义）。 */
export async function localizeMedia(
  url: string,
  opts: LocalizeOptions,
): Promise<string> {
  const prefix = opts.urlPrefix ?? "/media/";
  if (!url || url.startsWith(prefix) || url.startsWith("/media/")) return url;
  try {
    if (url.startsWith("data:")) {
      const parsed = parseDataUrl(url);
      if (!parsed) return url;
      return (await localizeBytes(parsed.data, parsed.mime, opts)) ?? url;
    }
    if (url.startsWith("https://") && isFirstParty(url) && opts.download) {
      const { data, contentType } = await opts.download(url);
      const max = opts.maxBytes ?? LOCALIZE_MAX_BYTES;
      if (!data.length || data.length > max) return url;
      const name =
        createHash("sha256").update(data).digest("hex").slice(0, 24) +
        extFor(contentType, url, data);
      const file = join(opts.mediaDir, name);
      await mkdir(opts.mediaDir, { recursive: true });
      if (!existsSync(file)) {
        const tmp = `${file}.tmp-${process.pid}`;
        await writeFile(tmp, data);
        await rename(tmp, file);
      }
      return `${prefix}${name}`;
    }
    return url;
  } catch {
    return url;
  }
}
