/**
 * 媒体（生图/生视频）纯逻辑。
 * 对照 muse_protocol.py 媒体段：协议事实是 Muse 没有专用生图/生视频
 * 端点，生成走普通 /chat/stream，成品以结构化媒体块、markdown、
 * 方括号标签、裸 daemon 路径、/chat/history 本轮条目等形态回流。
 * 本文件只做候选提取/归一/prompt 构造/附件 item 构造；
 * 真实拉字节（/fs/raw、/fs/read、http 下载）走 transport 注入，
 * 编排在 protocol_kernel 对应层（未移植，见 README）。
 */
import { randomUUID } from "node:crypto";
import type { ChatItem, JsonObject, MediaCandidate, MediaKind } from "./types.js";
import { mediaCandidateDedupKey } from "./types.js";

export const INLINE_IMAGE_SINGLE_MAX = 2 * 1024 * 1024;
export const INLINE_IMAGE_TOTAL_MAX = 3 * 1024 * 1024;
export const FS_WRITE_CHUNK = 262_144;
export const FS_SINGLE_WRITE_MAX = 8 * 1024 * 1024;
export const UPLOAD_DIR = "workspace/user/files";
export const MEDIA_DEFAULT_TIMEOUT_SECONDS = { image: 240, video: 600 } as const;
export const MEDIA_DEFAULT_MAX_BYTES = {
  image: 15 * 1024 * 1024,
  video: 100 * 1024 * 1024,
} as const;
export const REF_DOWNLOAD_MAX = 32 * 1024 * 1024;

const EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  pdf: "application/pdf",
};
const MEDIA_EXTS = new Set(
  Object.entries(EXT_MIME)
    .filter(([, m]) => ["image", "video", "audio"].includes(m.split("/")[0] as string))
    .map(([e]) => e),
);

export function inferMimeFromExt(nameOrPath: string): string | null {
  const clean = (nameOrPath ?? "").split(/[?#]/, 1)[0] as string;
  const last = clean.split("/").pop() ?? "";
  if (!last.includes(".")) return null;
  return EXT_MIME[(clean.split(".").pop() ?? "").toLowerCase()] ?? null;
}

const startsWithBytes = (data: Uint8Array, sig: number[]): boolean =>
  sig.every((b, i) => data[i] === b);
const asciiAt = (data: Uint8Array, off: number, s: string): boolean =>
  [...s].every((ch, i) => data[off + i] === ch.charCodeAt(0));

export function detectMimeFromMagic(data: Uint8Array): string | null {
  if (startsWithBytes(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWithBytes(data, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (data.length >= 12 && asciiAt(data, 0, "RIFF") && asciiAt(data, 8, "WEBP")) {
    return "image/webp";
  }
  if (asciiAt(data, 0, "GIF87a") || asciiAt(data, 0, "GIF89a")) return "image/gif";
  if (data.length >= 12 && asciiAt(data, 4, "ftyp")) return "video/mp4";
  if (startsWithBytes(data, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (asciiAt(data, 0, "ID3")) return "audio/mpeg";
  if (data.length >= 12 && asciiAt(data, 0, "RIFF") && asciiAt(data, 8, "WAVE")) {
    return "audio/wav";
  }
  if (asciiAt(data, 0, "%PDF-")) return "application/pdf";
  return null;
}

/** image/video/audio/file；mime 优先，其次扩展名。 */
export function classifyMediaKind(
  value = "",
  mime?: string | null,
  name?: string | null,
): MediaKind {
  let m = (mime ?? "").trim().toLowerCase();
  if (m.startsWith("data:")) m = (m.slice(5).split(";", 1)[0] as string) ?? "";
  for (const kind of ["image", "video", "audio"] as const) {
    if (m.startsWith(`${kind}/`)) return kind;
  }
  for (const cand of [value, name ?? ""]) {
    const mm = inferMimeFromExt(cand ?? "");
    if (mm) {
      const k = mm.split("/")[0] as string;
      return k === "image" || k === "video" || k === "audio" ? k : "file";
    }
  }
  return "file";
}

/** 任意 daemon 引用归一为工作区相对路径；非法/越界返回 null。 */
export function normalizeDaemonRelPath(raw: string): string | null {
  let s = (raw ?? "").trim();
  if (!s || s.length > 4096 || s.includes("\\") || s.includes("\x00")) return null;
  if (s.startsWith("https://") || s.startsWith("http://")) {
    try {
      s = decodeURIComponent(new URL(s).pathname);
    } catch {
      return null;
    }
  } else if (s.startsWith("sandbox://")) {
    s = (s.slice("sandbox://".length).split(/[?#]/, 1)[0] as string) ?? "";
  } else {
    s = (s.split(/[?#]/, 1)[0] as string) ?? "";
  }
  for (const marker of ["/fs/raw/", "fs/raw/", "/media/raw/", "media/raw/"]) {
    const at = s.indexOf(marker);
    if (at >= 0) {
      s = s.slice(at + marker.length);
      break;
    }
  }
  if (s.startsWith("/home/hatch/workspace/")) {
    s = `workspace/${s.slice("/home/hatch/workspace/".length)}`;
  } else if (s.startsWith("/home/hatch/")) {
    s = `workspace/${s.slice("/home/hatch/".length).replace(/^\/+/, "")}`;
  }
  const rel = s.replace(/^\/+/, "");
  if (!rel || rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return rel;
}

export function isDaemonRef(s: string): boolean {
  return (
    s.startsWith("sandbox://") ||
    s.includes("/fs/raw/") ||
    s.includes("/media/raw/") ||
    s.startsWith("/home/hatch/") ||
    s.startsWith("workspace/") ||
    (s.startsWith("/") && !s.startsWith("//"))
  );
}

export function isUploadedPath(path: string): boolean {
  const rel = normalizeDaemonRelPath(path) ?? path.trim().replace(/^\/+/, "");
  return rel.toLowerCase().startsWith(`${UPLOAD_DIR}/`);
}

/** 剔除用户自己上传的参考图回显，避免把参考图当生成结果。 */
export function filterUploaded(
  cands: MediaCandidate[],
  uploadedPaths: Iterable<string> = [],
): MediaCandidate[] {
  const ups = new Set(
    [...uploadedPaths].map((p) => p.trim().replace(/^\/+/, "").toLowerCase()),
  );
  return cands.filter(
    (c) =>
      !(
        c.sourceType === "daemon" &&
        (isUploadedPath(c.value) || ups.has(c.value.toLowerCase()))
      ),
  );
}

const sVal = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;

/** 候选收集器：按 dedup_key 去重，后到者补 fallback/mime/name/kind。 */
export class CandBag {
  items: MediaCandidate[] = [];
  private idx = new Map<string, number>();

  add(cand: MediaCandidate): void {
    const key = mediaCandidateDedupKey(cand);
    const i = this.idx.get(key);
    if (i === undefined) {
      this.idx.set(key, this.items.length);
      this.items.push(cand);
      return;
    }
    const old = this.items[i] as MediaCandidate;
    old.fallbackUrl = old.fallbackUrl ?? cand.fallbackUrl;
    old.mimeType = old.mimeType ?? cand.mimeType;
    old.name = old.name ?? cand.name;
    if (old.kind === "file" && cand.kind !== "file") old.kind = cand.kind;
  }

  addDaemon(
    rawPath: string,
    hintKind?: string | null,
    mime?: string | null,
    name?: string | null,
    fallbackUrl?: string | null,
  ): void {
    const rel = normalizeDaemonRelPath(rawPath);
    if (!rel) return;
    const effMime = mime ?? inferMimeFromExt(rel);
    let kind = classifyMediaKind(rel, effMime, name);
    if (kind === "file" && hintKind) {
      const h = hintKind.toLowerCase();
      kind =
        ({ image: "image", media: "image", video: "video", audio: "audio" } as Record<
          string,
          MediaKind
        >)[h] ?? kind;
    }
    this.add({
      kind,
      sourceType: "daemon",
      value: rel,
      mimeType: effMime,
      name: name ?? rel.split("/").pop() ?? null,
      fallbackUrl: fallbackUrl ?? null,
    });
  }
}

// ----- 文本形态：markdown / 方括号标签 / 裸路径 -----

const MD_LINK = /(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const BRACKET = /\[([^\[\]\n]{4,})\](?!\()/g;
const PLAIN_TOKEN = /[^\s`"()<>[\],;']+/g;
const HEX16 =
  /^[0-9a-fA-F]{16,}\.(png|jpe?g|gif|webp|heic|heif|avif|svg|mp4|mov|webm|m4v)$/;

function collectBracket(inner: string, bag: CandBag): void {
  const low = inner.toLowerCase();
  const prefixes: [string, MediaKind | null][] = [
    ["image:", "image"],
    ["video:", "video"],
    ["audio:", "audio"],
    ["file:", null],
  ];
  for (const [prefix, kind] of prefixes) {
    if (low.startsWith(prefix)) {
      const parts = inner.slice(prefix.length).trim().split(/\s+/);
      if (parts.length < 2) return;
      const [mime, path] = parts as [string, string];
      if (kind && !mime.toLowerCase().startsWith(`${kind}/`)) return;
      const k = kind ?? classifyMediaKind(path, mime);
      if (path.startsWith("https://") || path.startsWith("http://")) {
        bag.add({
          kind: k,
          sourceType: "http",
          value: path,
          mimeType: mime,
          name: path.split("/").pop() || null,
        });
      } else {
        bag.addDaemon(path, k, mime);
      }
      return;
    }
  }
  const base = inner.split("/").pop() ?? "";
  if (HEX16.test(base)) {
    bag.addDaemon(inner, null, inferMimeFromExt(inner) ?? "image/png");
  }
}

export function collectFromText(text: string, bag: CandBag): void {
  if (!text) return;
  for (const m of text.matchAll(MD_LINK)) {
    const isImg = m[1] === "!";
    const label = m[2] ?? "";
    const target = (m[3] ?? "").trim();
    if (isDaemonRef(target)) {
      const kind = classifyMediaKind(target, null, label || null);
      if (
        isImg ||
        target.includes("/fs/raw/") ||
        target.includes("/media/raw/") ||
        target.startsWith("sandbox://") ||
        kind !== "file"
      ) {
        bag.addDaemon(
          target,
          isImg && kind === "file" ? "image" : null,
          null,
          label || null,
          target.startsWith("https://") || target.startsWith("http://")
            ? target
            : null,
        );
      }
    } else if (target.startsWith("https://") || target.startsWith("http://")) {
      const kind = classifyMediaKind(target);
      if (isImg || kind !== "file" || target.includes("media_grant=")) {
        bag.add({
          kind: kind === "file" ? "image" : kind,
          sourceType: "http",
          value: target,
          mimeType: inferMimeFromExt(target),
          name: label || null,
        });
      }
    }
  }
  for (const m of text.matchAll(BRACKET)) {
    collectBracket((m[1] ?? "").trim(), bag);
  }
  for (const m of text.matchAll(PLAIN_TOKEN)) {
    const tok = m[0];
    if (
      !["workspace/", "/workspace/", "/home/hatch/", "sandbox://", "/fs/raw/", "/media/raw/"].some(
        (p) => tok.startsWith(p),
      )
    ) {
      continue;
    }
    const ext = ((tok.split(/[?#]/, 1)[0] as string).split(".").pop() ?? "").toLowerCase();
    if (!MEDIA_EXTS.has(ext) || isUploadedPath(tok)) continue;
    bag.addDaemon(tok);
  }
}

export function collectMediaFromText(text: string): MediaCandidate[] {
  const bag = new CandBag();
  collectFromText(text ?? "", bag);
  return bag.items;
}

/** 去掉回复文本里的媒体占位（markdown daemon 图 / 方括号标签）。 */
export function stripMediaPlaceholders(text: string): string {
  let out = (text ?? "").replace(
    /(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g,
    (whole, bang: string, _label: string, target: string) =>
      bang &&
      ["sandbox://", "/fs/raw/", "/media/raw/", "workspace/"].some((p) =>
        target.startsWith(p),
      )
        ? ""
        : whole,
  );
  out = out.replace(/\[([^\[\]\n]{4,})\](?!\()/g, (whole, innerRaw: string) => {
    const inner = innerRaw.trim();
    const low = inner.toLowerCase();
    if (
      ["image:", "video:", "audio:", "file:"].some((p) => low.startsWith(p)) ||
      HEX16.test(inner.split("/").pop() ?? "")
    ) {
      return "";
    }
    return whole;
  });
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

// ----- 结构化形态：事件/history JSON 递归 -----

const RECURSE_KEYS = [
  "payload", "content", "messages", "chat_events", "events", "resources",
  "attachments", "files", "media", "variants", "widgets", "placeholders",
  "transcript", "items", "images", "videos", "video", "audios", "audio",
  "artifacts", "tool_result", "tool_call", "tool_calls", "result",
  "output", "part", "parts", "block", "blocks", "elements", "entries",
  "attachment", "file", "image", "data", "message", "delta", "metadata",
] as const;
const MEDIA_TYPES = new Set([
  "image", "image_url", "video", "audio", "file", "file_ref",
  "attachment", "artifact", "media",
]);

function maybeJson(v: unknown): unknown {
  if (typeof v === "string") {
    const t = v.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        return JSON.parse(t) as unknown;
      } catch {
        return v;
      }
    }
  }
  return v;
}

const asObject = (v: unknown): JsonObject | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : null;

function variants(
  node: JsonObject,
): { url: string | null; mime: string | null; path: string | null } {
  const varObj = asObject(node.variants);
  if (varObj) {
    const u = sVal(varObj.original) ?? sVal(varObj.thumbnail);
    if (u && (u.startsWith("https://") || u.startsWith("http://"))) {
      return { url: u, mime: null, path: null };
    }
  }
  for (const key of ["media", "metadata"]) {
    const child = asObject(maybeJson(node[key]));
    if (child) {
      const inner = variants(child);
      const mime =
        inner.mime ??
        sVal(child.mime_type) ??
        sVal(child.media_type) ??
        sVal(child.content_type) ??
        sVal(child.mimeType);
      const path = inner.path ?? sVal(child.path);
      if (inner.url) return { url: inner.url, mime, path };
    }
  }
  return { url: null, mime: null, path: null };
}

function metadataMediaPaths(val: unknown, bag: CandBag, depth = 0): void {
  if (depth > 3) return;
  const obj = asObject(maybeJson(val));
  if (!obj) return;
  const mtype = sVal(obj.media_type) ?? "image";
  if (Array.isArray(obj.media_paths)) {
    for (const p of obj.media_paths) {
      const sp = sVal(p);
      if (sp) bag.addDaemon(sp, mtype);
    }
  }
  for (const key of ["output", "stdout"]) {
    if (key in obj) metadataMediaPaths(obj[key], bag, depth + 1);
  }
}

function collectRecursive(nodeIn: unknown, bag: CandBag, depth = 0): void {
  if (depth > 16 || bag.items.length >= 32) return;
  const node = maybeJson(nodeIn);
  if (Array.isArray(node)) {
    for (const item of node) collectRecursive(item, bag, depth + 1);
    return;
  }
  const obj = asObject(node);
  if (!obj) return;
  const role = (sVal(obj.role) ?? sVal(obj.sender) ?? "").toLowerCase();
  if (role === "user") return; // 用户消息里的参考图不是生成结果
  const ptype = (sVal(obj.type) ?? sVal(obj.kind) ?? "").toLowerCase();
  const varr = variants(obj);
  const mime =
    sVal(obj.mime_type) ??
    sVal(obj.media_type) ??
    sVal(obj.content_type) ??
    sVal(obj.mimeType) ??
    varr.mime;
  const name =
    sVal(obj.filename) ??
    sVal(obj.file_name) ??
    sVal(obj.name) ??
    sVal(obj.title) ??
    sVal(obj.alt) ??
    sVal(obj.label);

  if (ptype === "tool_call") {
    const result = asObject(obj.result);
    const meta = result ? asObject(maybeJson(result.metadata)) : null;
    if (meta) {
      const ftype = sVal(meta.file_type);
      if (Array.isArray(meta.file_paths)) {
        for (const p of meta.file_paths) {
          const sp = sVal(p);
          if (sp) bag.addDaemon(sp, ftype);
        }
      }
      if ("output" in meta) metadataMediaPaths(meta.output, bag);
    }
  }
  if (ptype === "text" && typeof obj.text === "string") {
    collectFromText(obj.text, bag);
  }

  let b64 = sVal(obj.data_base64) ?? sVal(obj.b64_json) ?? sVal(obj.base64);
  if (
    !b64 &&
    (["image", "base64", "video", "audio"].includes(ptype) ||
      ["image", "video", "audio"].includes((mime ?? "").split("/")[0] as string))
  ) {
    b64 = sVal(obj.data);
  }
  const src = asObject(obj.source) ?? {};
  if (!b64 && (sVal(src.type) ?? "").toLowerCase() === "base64") {
    b64 = sVal(src.data);
  }
  const effMime = mime ?? sVal(src.media_type) ?? sVal(src.mime_type);

  let handled = false;
  if (b64) {
    const dataUrl = b64.startsWith("data:")
      ? b64
      : `data:${effMime ?? inferMimeFromExt(name ?? "") ?? "image/png"};base64,${b64}`;
    bag.add({
      kind: classifyMediaKind(dataUrl, effMime, name),
      sourceType: "data",
      value: dataUrl,
      mimeType: effMime,
      name,
      fallbackUrl: varr.url,
    });
    handled = true;
  }

  if (!handled) {
    const iu = obj.image_url;
    const url =
      sVal(obj.url) ??
      (typeof iu === "string" ? sVal(iu) : sVal(asObject(iu)?.url)) ??
      sVal(obj.data_url) ??
      sVal(obj.href) ??
      sVal(obj.src) ??
      sVal(obj.uri) ??
      sVal(obj.file_url) ??
      sVal(obj.download_url) ??
      sVal(obj.media_url) ??
      sVal(obj.video_url);
    if (url) {
      if (url.startsWith("data:")) {
        bag.add({
          kind: classifyMediaKind(url, effMime, name),
          sourceType: "data",
          value: url,
          mimeType: effMime,
          name,
          fallbackUrl: varr.url,
        });
        handled = true;
      } else if (isDaemonRef(url)) {
        bag.addDaemon(
          url,
          ptype,
          effMime,
          name,
          varr.url ??
            (url.startsWith("https://") || url.startsWith("http://") ? url : null),
        );
        handled = true;
      } else if (url.startsWith("https://") || url.startsWith("http://")) {
        let kind = classifyMediaKind(url, effMime, name);
        const looksDl =
          url.toLowerCase().includes("/download") ||
          url.toLowerCase().includes("download=1") ||
          url.includes("media_grant=");
        if (MEDIA_TYPES.has(ptype) || iu !== undefined || kind !== "file" || looksDl) {
          if (kind === "file") {
            kind = ptype === "video" ? "video" : ptype === "audio" ? "audio" : "image";
          }
          bag.add({
            kind,
            sourceType: "http",
            value: url,
            mimeType: effMime,
            name,
            fallbackUrl: varr.url,
          });
          handled = true;
        }
      }
    }
  }

  if (!handled) {
    const path =
      sVal(obj.path) ??
      sVal(obj.file_path) ??
      sVal(obj.fs_path) ??
      sVal(obj.local_path) ??
      sVal(obj.relative_path) ??
      sVal(obj.image_path) ??
      sVal(obj.media_path) ??
      sVal(obj.video_path) ??
      sVal(obj.output_path) ??
      varr.path;
    if (path) {
      const kind = classifyMediaKind(path, effMime, name);
      if (
        MEDIA_TYPES.has(ptype) ||
        kind !== "file" ||
        varr.url ||
        ["image_path", "media_path", "video_path"].some((k) => k in obj)
      ) {
        bag.addDaemon(path, ptype, effMime, name, varr.url);
        handled = true;
      }
    }
  }

  if (!handled && varr.url) {
    let kind = classifyMediaKind(varr.url, effMime, name);
    if (kind === "file") {
      kind = ptype === "video" ? "video" : ptype === "audio" ? "audio" : "image";
    }
    bag.add({
      kind,
      sourceType: "http",
      value: varr.url,
      mimeType: effMime,
      name,
    });
  }

  for (const key of RECURSE_KEYS) {
    if (key in obj) collectRecursive(obj[key], bag, depth + 1);
  }
}

/** 从任意事件/history JSON 递归提取媒体候选（已去重、剔除 user 回显）。 */
export function collectMediaCandidates(root: unknown): MediaCandidate[] {
  const bag = new CandBag();
  collectRecursive(root, bag);
  const rootObj = asObject(root);
  if (rootObj) {
    const payload = asObject(rootObj.payload) ?? {};
    for (const cont of [rootObj, payload]) {
      for (const key of ["display_text", "content"]) {
        if (typeof cont[key] === "string") {
          collectFromText(cont[key] as string, bag);
        }
      }
    }
  }
  return bag.items;
}

// ----- /chat/history 本轮窗口 -----

function entryField(entry: unknown, key: string): string | null {
  const obj = asObject(entry);
  if (!obj) return null;
  const payload = asObject(obj.payload) ?? {};
  return sVal(obj[key]) ?? sVal(payload[key]);
}

export function historyEntries(hist: unknown): unknown[] {
  const rootObj = asObject(hist);
  if (!rootObj) return [];
  const root = asObject(rootObj.data) ?? asObject(rootObj.result) ?? rootObj;
  const arr =
    (Array.isArray(root.chat_events) && root.chat_events) ||
    (Array.isArray(root.messages) && root.messages) ||
    (Array.isArray(root.items) && root.items) ||
    null;
  if (!arr) return [];
  const entries = [...arr];
  const seqs = entries
    .map((e) => asObject(e)?.seq)
    .filter((v): v is number => typeof v === "number");
  if (seqs.length >= 2 && (seqs[0] as number) > (seqs[seqs.length - 1] as number)) {
    entries.sort((a, b) => {
      const sa = asObject(a)?.seq;
      const sb = asObject(b)?.seq;
      return (typeof sa === "number" ? sa : Infinity) - (typeof sb === "number" ? sb : Infinity);
    });
  }
  return entries;
}

function entryRole(entry: unknown): string {
  const event = (entryField(entry, "event") ?? entryField(entry, "event_name") ?? "").toLowerCase();
  const role = (entryField(entry, "role") ?? event ?? entryField(entry, "type") ?? "").toLowerCase();
  const effRole = entryField(entry, "role") ? role : event || role;
  if (event === "message.user" || effRole.endsWith(".user")) return "user";
  if (effRole.endsWith(".assistant")) return "assistant";
  return effRole;
}

/**
 * 本轮条目：匹配 node_id 的 user 条目之后、下一条 user 之前。
 * 匹配不到且 fallbackLatest 时取最后一轮。
 */
export function historyTurn(
  hist: unknown,
  nodeId = "",
  fallbackLatest = false,
): unknown[] {
  const entries = historyEntries(hist);
  if (entries.length === 0) return [];
  const node = (nodeId ?? "").trim();
  let idx: number | null = null;
  if (node) {
    entries.forEach((e, i) => {
      if (entryRole(e) !== "user" || !asObject(e)) return;
      const obj = asObject(e) as JsonObject;
      const payload = asObject(obj.payload) ?? {};
      const meta = asObject(payload.metadata) ?? {};
      const meta2 = asObject(obj.metadata) ?? {};
      const ids: (string | null)[] = [
        "node_id", "client_node_id", "request_id", "message_id", "id",
      ].map((k) => entryField(e, k));
      ids.push(sVal(meta.node_id), sVal(meta.client_node_id));
      ids.push(sVal(meta2.node_id), sVal(meta2.client_node_id));
      if (ids.includes(node)) idx = i;
    });
  }
  if (idx === null) {
    if (!fallbackLatest) return [];
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entryRole(entries[i]) === "user") {
        idx = i;
        break;
      }
    }
    if (idx === null) return [];
  }
  const turn: unknown[] = [];
  for (const e of entries.slice(idx + 1)) {
    if (entryRole(e) === "user") break;
    turn.push(e);
  }
  return turn;
}

export function extractMediaFromHistory(
  hist: unknown,
  nodeId = "",
  fallbackLatest = false,
): MediaCandidate[] {
  const bag = new CandBag();
  for (const entry of historyTurn(hist, nodeId, fallbackLatest)) {
    for (const cand of collectMediaCandidates(entry)) bag.add(cand);
  }
  return filterUploaded(bag.items);
}

export function historyLatestSeq(hist: unknown): number {
  let best = -1;
  for (const e of historyEntries(hist)) {
    const obj = asObject(e);
    if (!obj) continue;
    for (const k of ["seq", "sequence", "index"]) {
      const v = obj[k];
      if (typeof v === "number" && v > best) best = Math.trunc(v);
    }
  }
  return best;
}

export function historyEntriesAfterSeq(hist: unknown, minSeq: number): unknown[] {
  const out: unknown[] = [];
  for (const e of historyEntries(hist)) {
    const obj = asObject(e);
    if (!obj) continue;
    const v = obj.seq ?? obj.sequence ?? obj.index;
    if (typeof v === "number" && v > minSeq) out.push(e);
  }
  return out;
}

// ----- 请求构造：prompt / 附件 -----

/** 生图/生视频 prompt 包装：直出、不反问、不用历史素材。 */
export function buildMediaPrompt(
  kind: "image" | "video",
  prompt: string,
  opts: {
    hasRefs?: boolean;
    aspectRatio?: string | null;
    size?: string | null;
    duration?: number | null;
    extra?: string | null;
  } = {},
): string {
  const p = (prompt ?? "").trim();
  const parts: string[] = [];
  if (kind === "video") {
    if (opts.hasRefs) {
      parts.push(
        `基于我本次上传附带的参考图片生成视频（以第一张作为起始帧/主要参考，其余作主体与风格参考；严禁使用历史图片或其他图像）：${p}`,
      );
    } else {
      parts.push(
        `全新文生视频创作（纯文本生成，严禁参考任何历史图片或上下文）：生成一个视频：${p}`,
      );
    }
    if (opts.duration) parts.push(`时长严格为 ${formatG(opts.duration)} 秒`);
    parts.push(
      "通道要求：请直接使用 Muse 内置通道立即生成并交付成品视频文件，无需向我确认通道或连接，不要只记待生成清单；严禁在生成前停下来核对细节、反问定版或只输出选项等我确认，必须直接生成并交付完整成品视频",
    );
  } else {
    if (opts.hasRefs) {
      parts.push(`基于我本次上传附带的参考图片进行生图/编辑，输出一张图片：${p}`);
    } else {
      parts.push(
        `全新文生图创作（未提供参考图，请勿查找历史相册或向用户索要原图，直接根据文字描述从零生成一张全新图片）：${p}`,
      );
    }
    parts.push(
      "直出要求：请直接按上述要求一次生成并交付成品图片，严禁在生图前停下来核对细节冲突、反问定版或只输出版式选项等我确认",
    );
  }
  const ar = (opts.aspectRatio ?? "").trim();
  const sz = (opts.size ?? "").trim();
  if (ar) parts.push(`画面比例严格为 ${ar}`);
  else if (sz) parts.push(`尺寸/比例：${sz}`);
  if (opts.extra) parts.push(opts.extra.trim());
  return parts.filter(Boolean).join("，");
}

/** Python f"{x:g}" 近似（时长等短数字）。 */
function formatG(x: number): string {
  return String(Number(x.toPrecision(6)));
}

export function uploadRelPath(filename: string, idx: number): string {
  const raw = (filename || "file").trim();
  const dot = raw.lastIndexOf(".");
  let stem = dot > 0 ? raw.slice(0, dot) : raw;
  let ext = dot > 0 ? raw.slice(dot + 1) : "";
  if (!stem) {
    stem = raw;
    ext = "";
  }
  const safeStem = stem.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48) || "file";
  const safeExt = (ext ? `.${ext}` : "").replace(/[^A-Za-z0-9.]/g, "").slice(0, 16);
  const tag = randomUUID().replace(/-/g, "").slice(0, 6);
  return `${UPLOAD_DIR}/${safeStem}_${idx}_${tag}${safeExt}`;
}

export function fsWriteBody(
  path: string,
  data: Uint8Array,
  overwrite: boolean,
  append: boolean,
  createParent: boolean,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      path,
      data_base64: Buffer.from(data).toString("base64"),
      overwrite,
      append,
      create_parent: createParent,
    }),
  );
}

export function inlineImageItem(
  mime: string,
  data: Uint8Array,
  filename: string,
): ChatItem {
  return {
    type: "image",
    mime_type: mime,
    data_base64: Buffer.from(data).toString("base64"),
    filename,
  };
}

export function fileRefItem(mime: string, relPath: string, filename: string): ChatItem {
  return { type: "file_ref", mime_type: mime, path: relPath, filename };
}

/** file_ref 附件在 prompt 尾部附清单（agent 按路径取参考素材）。 */
export function appendUploadedManifest(prompt: string, items: ChatItem[]): string {
  const lines: string[] = [];
  for (const item of items) {
    if (item.type !== "file_ref") continue;
    const rel = item.path.trim().replace(/^\/+/, "");
    if (!rel || prompt.includes(rel)) continue;
    lines.push(
      `- ${item.filename || rel} (${item.mime_type || "application/octet-stream"})：/${rel}（工作区相对路径：${rel}）`,
    );
  }
  if (lines.length === 0) return prompt;
  const block = `[已上传至工作区的参考附件]\n${lines.join("\n")}`;
  return prompt.trim() ? `${prompt.trimEnd()}\n\n${block}` : block;
}

/** data:<mime>;base64,<...> → {mime, data}；非 data URL 返回 null。 */
export function parseDataUrl(
  ref: string,
): { mime: string; data: Uint8Array } | null {
  const s = (ref ?? "").trim();
  if (!s.startsWith("data:") || !s.includes(",")) return null;
  const comma = s.indexOf(",");
  const meta = s.slice(5, comma);
  const payload = s.slice(comma + 1);
  const mime = (meta.split(";", 1)[0] as string).trim() || "application/octet-stream";
  try {
    const data = meta.includes(";base64")
      ? new Uint8Array(Buffer.from(payload, "base64"))
      : new Uint8Array(Buffer.from(decodeURIComponent(payload), "utf-8"));
    return { mime, data };
  } catch {
    return null;
  }
}

/**
 * daemon 文件响应 → {data, mime}：裸字节或 JSON 包裹的 base64/content。
 * 超过 maxBytes 返回 null。
 */
export function extractDaemonPayloadBytes(
  raw: Uint8Array,
  maxBytes: number,
): { data: Uint8Array; mime: string | null } | null {
  if (raw.length === 0) return null;
  if (raw[0] === 0x7b) {
    // '{'
    let val: JsonObject | null = null;
    try {
      val = asObject(JSON.parse(new TextDecoder().decode(raw)) as unknown);
    } catch {
      val = null;
    }
    if (val) {
      const inner = asObject(val.result) ?? val;
      const mime =
        sVal(inner.mime_type) ??
        sVal(inner.content_type) ??
        sVal(val.mime_type) ??
        sVal(val.content_type);
      const encoding = (sVal(inner.encoding) ?? sVal(val.encoding) ?? "").toLowerCase();
      const b64 =
        sVal(inner.data_base64) ??
        sVal(inner.content_base64) ??
        sVal(val.data_base64) ??
        sVal(val.content_base64);
      if (b64) {
        const pure =
          b64.startsWith("data:") && b64.includes(",")
            ? b64.slice(b64.indexOf(",") + 1)
            : b64;
        const data = new Uint8Array(Buffer.from(pure, "base64"));
        if (data.length > 0 && data.length <= maxBytes) {
          return { data, mime: detectMimeFromMagic(data) ?? mime };
        }
        return null;
      }
      const text =
        (typeof inner.content === "string" && inner.content) ||
        (typeof inner.data === "string" && inner.data) ||
        (typeof val.content === "string" && val.content) ||
        (typeof val.data === "string" && val.data) ||
        null;
      if (text) {
        const looksText = ["<", "\n", "\r", "{", " "].some((c) => text.includes(c));
        if (["utf8", "utf-8", "text"].includes(encoding) || (encoding !== "base64" && looksText)) {
          const data = new TextEncoder().encode(text);
          return data.length <= maxBytes ? { data, mime } : null;
        }
        const pure =
          text.startsWith("data:") && text.includes(",")
            ? text.slice(text.indexOf(",") + 1)
            : text.trim();
        const data = new Uint8Array(Buffer.from(pure, "base64"));
        if (data.length > 0 && data.length <= maxBytes) {
          return { data, mime: detectMimeFromMagic(data) ?? mime };
        }
        if (encoding !== "base64" && new TextEncoder().encode(text).length <= maxBytes) {
          return { data: new TextEncoder().encode(text), mime };
        }
        return null;
      }
    }
  }
  if (raw.length <= maxBytes) return { data: raw, mime: detectMimeFromMagic(raw) };
  return null;
}

/**
 * 参考图附件分流决策（对照 _build_attachment_items 的纯逻辑部分）：
 * 小图内联 image，大文件/非图 file_ref。上传本身走 transport 注入层。
 */
export function planAttachmentItems(
  refs: { mime: string; data: Uint8Array; filename: string }[],
): { item: ChatItem; needsUpload: boolean; relPath?: string }[] {
  const out: { item: ChatItem; needsUpload: boolean; relPath?: string }[] = [];
  let inlineTotal = 0;
  refs.forEach((ref, idx) => {
    if (
      ref.mime.startsWith("image/") &&
      ref.data.length > 0 &&
      ref.data.length <= INLINE_IMAGE_SINGLE_MAX &&
      inlineTotal + ref.data.length <= INLINE_IMAGE_TOTAL_MAX
    ) {
      inlineTotal += ref.data.length;
      out.push({ item: inlineImageItem(ref.mime, ref.data, ref.filename), needsUpload: false });
      return;
    }
    const rel = uploadRelPath(ref.filename, idx);
    out.push({
      item: fileRefItem(ref.mime, rel, ref.filename),
      needsUpload: true,
      relPath: rel,
    });
  });
  return out;
}
