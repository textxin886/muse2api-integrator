/**
 * 真实 executor 的媒体生成编排（第三阶段 A 路）。
 *
 * 对照 Python protocol_kernel 媒体段（_resolve_ref / _upload_bytes /
 * _build_attachment_items / _fetch_daemon_bytes / _resolve_candidate /
 * _poll_history_media / _run_media / protocol_media）：
 * 无专用生图/生视频端点，/chat/stream 发包装 prompt（+参考图附件），
 * 成品经 subscribe 事件 / /chat/history 回流，daemon 路径经
 * /fs/raw -> /fs/read -> /fs/thumbnail 拉字节，http 直链下载转存。
 * 纯逻辑件（候选提取、prompt、附件分流、载荷解码）复用 protocol/media。
 *
 * localize：成品字节转存 data/media 返回 /media/...（mcp_bridge
 * localize_media 口径）。preferLocal=false 时（/v1 表面，Python
 * openai_api 不 localize、回 data/http URL）url 保持原形态，
 * 本地路径放 local_url，两种形态都给上层。
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  detectMediaQuotaExhausted,
  messageDoneHasPendingWork,
  textPromisesAsyncMedia,
} from "../protocol/errors.js";
import {
  CandBag,
  FS_SINGLE_WRITE_MAX,
  FS_WRITE_CHUNK,
  INLINE_IMAGE_SINGLE_MAX,
  INLINE_IMAGE_TOTAL_MAX,
  MEDIA_DEFAULT_MAX_BYTES,
  MEDIA_DEFAULT_TIMEOUT_SECONDS,
  REF_DOWNLOAD_MAX,
  appendUploadedManifest,
  classifyMediaKind,
  collectMediaCandidates,
  detectMimeFromMagic,
  extractDaemonPayloadBytes,
  extractMediaFromHistory,
  fileRefItem,
  filterUploaded,
  fsWriteBody,
  inferMimeFromExt,
  inlineImageItem,
  parseDataUrl,
  stripMediaPlaceholders,
  uploadRelPath,
} from "../protocol/media.js";
import { LineBuffer, parseEventLine } from "../protocol/sse.js";
import {
  assertPublicHttpUrl,
  downloadHeaders,
} from "../protocol/transport.js";
import type {
  ChatItem,
  MediaCandidate,
  MediaResult,
  MediaResultItem,
} from "../protocol/types.js";
import { chatStreamBody, historyPath } from "../protocol/wire.js";
import {
  ExecutorConnectionError,
  ExecutorTimeoutError,
  type ExecutorClock,
  type ExecutorTiming,
  type ProtocolConn,
} from "./conn.js";
import { localizeBytes, localizeMedia } from "./localize.js";

export interface ExecutorMediaItem extends MediaResultItem {
  /** localize 后的本地路径（/media/...），未转存为 null。 */
  local_url: string | null;
}

export interface ExecutorMediaResult extends Omit<MediaResult, "media"> {
  media: ExecutorMediaItem[];
  local_url: string | null;
}

export interface MediaContext {
  mediaDir: string;
  mediaUrlPrefix: string;
  localize: boolean;
  clock: ExecutorClock;
  timing: ExecutorTiming;
}

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
};

/** http(s) 媒体/参考图下载（账号代理 + SSRF 守卫 + cookie 策略）。 */
export async function downloadBytes(
  conn: ProtocolConn,
  url: string,
  maxBytes: number,
): Promise<{ data: Buffer; mime: string; filename: string }> {
  const p = assertPublicHttpUrl(url);
  const { status, data, contentType } = await conn.transport.getBytes(
    url,
    downloadHeaders(url, conn.cookieHeader),
    60_000,
  );
  if (status < 200 || status >= 300) {
    throw new Error(`参考图下载失败 HTTP ${status}`);
  }
  if (data.length > maxBytes) {
    throw new Error(
      `参考图超过 ${Math.floor(maxBytes / 1024 / 1024)}MB 上限`,
    );
  }
  if (!data.length) throw new Error("参考图下载为空");
  const buf = Buffer.from(data);
  const mime =
    contentType.split(";", 1)[0]?.trim().toLowerCase() ||
    detectMimeFromMagic(buf) ||
    inferMimeFromExt(p.pathname) ||
    "application/octet-stream";
  const filename =
    decodeURIComponent(p.pathname.split("/").pop() ?? "") || "ref";
  return { data: buf, mime, filename };
}

/** 参考图引用 -> (mime, bytes, filename)。形态对齐 _resolve_ref。 */
export async function resolveRef(
  conn: ProtocolConn,
  ref: unknown,
  ctx: MediaContext,
): Promise<{ mime: string; data: Buffer; filename: string }> {
  if (ref && typeof ref === "object" && !Array.isArray(ref)) {
    const o = ref as Record<string, unknown>;
    if (o.url) return resolveRef(conn, String(o.url), ctx);
    const b64 = String(o.data_base64 ?? o.b64_json ?? "");
    if (b64) {
      const data = Buffer.from(b64, "base64");
      const mime =
        (typeof o.mime_type === "string" && o.mime_type) ||
        detectMimeFromMagic(data) ||
        "image/png";
      return {
        mime,
        data,
        filename: String(o.filename ?? o.name ?? "ref.png"),
      };
    }
    throw new Error("参考图 dict 缺少 url/data_base64");
  }
  const s = String(ref ?? "").trim();
  if (!s) throw new Error("参考图为空");
  const parsed = parseDataUrl(s);
  if (parsed) {
    const ext = EXT_BY_MIME[parsed.mime] ?? "bin";
    return {
      mime: parsed.mime,
      data: Buffer.from(parsed.data),
      filename: `ref.${ext}`,
    };
  }
  // 本地转存媒体 /media/xxx：直接读 data/media，不走网络，防目录穿越。
  let mediaName = "";
  if (s.startsWith("/media/")) mediaName = s.slice("/media/".length);
  else if (s.startsWith("media/")) mediaName = s.slice("media/".length);
  else if (/^https?:\/\//.test(s)) {
    try {
      const path = new URL(s).pathname;
      if (path.includes("/media/")) {
        mediaName = path.split("/media/", 1)[1] ?? "";
      }
    } catch {
      /* 落到 http 下载守卫报错 */
    }
  }
  if (mediaName) {
    const name = basename(decodeURIComponent(mediaName));
    try {
      const data = await readFile(join(ctx.mediaDir, name));
      if (data.length > REF_DOWNLOAD_MAX) {
        throw new Error(
          `参考图超过 ${Math.floor(REF_DOWNLOAD_MAX / 1024 / 1024)}MB 上限`,
        );
      }
      if (!data.length) throw new Error("参考图文件为空");
      const mime =
        detectMimeFromMagic(data) ||
        inferMimeFromExt(name) ||
        "application/octet-stream";
      return { mime, data, filename: name };
    } catch (e) {
      if (!/^https?:\/\//.test(s)) {
        if (e instanceof Error && e.message.includes("上限")) throw e;
        throw new Error("参考图本地文件不存在（可能已被清理），请重新生成上游图片");
      }
      // http 形态本地没有则继续走网络下载
    }
  }
  if (/^https?:\/\//.test(s)) {
    return downloadBytes(conn, s, REF_DOWNLOAD_MAX);
  }
  // 裸 base64
  if (/^[A-Za-z0-9+/=]+$/.test(s) && s.length % 4 === 0) {
    const data = Buffer.from(s, "base64");
    const mime = detectMimeFromMagic(data);
    if (mime) {
      return {
        mime,
        data,
        filename: `ref.${mime.split("/")[1]?.replace("jpeg", "jpg") ?? "bin"}`,
      };
    }
  }
  throw new Error("参考图格式不支持（需 data URL、http(s) 地址或本地 /media/ 路径）");
}

async function fsWrite(
  conn: ProtocolConn,
  path: string,
  data: Uint8Array,
  overwrite: boolean,
  append: boolean,
  createParent: boolean,
): Promise<number> {
  const { status } = await conn.unary(
    "POST",
    "/fs/write",
    fsWriteBody(path, data, overwrite, append, createParent),
    45_000,
  );
  return status;
}

/** 分片 POST /fs/write 上传（256KB/片；400 兜底同 Python _upload_bytes）。 */
export async function uploadBytes(
  conn: ProtocolConn,
  relPath: string,
  filename: string,
  data: Buffer,
): Promise<void> {
  let writePath = `/${relPath}`;
  const chunks: Buffer[] = [];
  for (let i = 0; i < data.length; i += FS_WRITE_CHUNK) {
    chunks.push(data.subarray(i, i + FS_WRITE_CHUNK));
  }
  if (!chunks.length) chunks.push(Buffer.alloc(0));
  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx] as Buffer;
    let status = await fsWrite(conn, writePath, chunk, idx === 0, idx > 0, idx === 0);
    if (status === 400 && idx === 0 && writePath !== relPath) {
      status = await fsWrite(conn, relPath, chunk, true, false, true);
      if (status >= 200 && status < 300) writePath = relPath;
    }
    if (status === 400 && idx > 0) {
      if (data.length > FS_SINGLE_WRITE_MAX) {
        throw new Error(`参考图「${filename}」分片上传失败 HTTP 400`);
      }
      status = await fsWrite(conn, writePath, data, true, false, true);
      if (status === 400 && writePath !== relPath) {
        status = await fsWrite(conn, relPath, data, true, false, true);
      }
      if (status < 200 || status >= 300) {
        throw new Error(`参考图「${filename}」上传失败 HTTP ${status}`);
      }
      return;
    }
    if (status < 200 || status >= 300) {
      throw new Error(`参考图「${filename}」上传失败 HTTP ${status}`);
    }
  }
}

/** 参考图 -> chat items：小图内联 image，大文件/非图 file_ref。 */
export async function buildAttachmentItems(
  conn: ProtocolConn,
  refs: unknown[],
  ctx: MediaContext,
): Promise<{ items: ChatItem[]; uploaded: string[] }> {
  const items: ChatItem[] = [];
  const uploaded: string[] = [];
  let inlineTotal = 0;
  for (let idx = 0; idx < refs.length; idx++) {
    const { mime, data, filename } = await resolveRef(conn, refs[idx], ctx);
    if (
      mime.startsWith("image/") &&
      data.length > 0 &&
      data.length <= INLINE_IMAGE_SINGLE_MAX &&
      inlineTotal + data.length <= INLINE_IMAGE_TOTAL_MAX
    ) {
      inlineTotal += data.length;
      items.push(inlineImageItem(mime, data, filename));
      continue;
    }
    const rel = uploadRelPath(filename, idx);
    await uploadBytes(conn, rel, filename, data);
    uploaded.push(rel);
    items.push(fileRefItem(mime, rel, filename));
  }
  return { items, uploaded };
}

/** daemon 路径拉字节：/fs/raw -> /fs/read（两种 path）-> /fs/thumbnail。 */
export async function fetchDaemonBytes(
  conn: ProtocolConn,
  rel: string,
  maxBytes: number,
  allowThumbnail: boolean,
  timeoutMs: number,
): Promise<{ data: Buffer; mime: string } | null> {
  const cands = [rel];
  if (rel.startsWith("workspace/")) cands.push(rel.slice("workspace/".length));
  else if (rel) cands.push(`workspace/${rel}`);
  for (const cand of [...new Set(cands.filter(Boolean))]) {
    const encoded = cand
      .split("/")
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const attempts: [string, string, Uint8Array][] = [
      ["GET", `/fs/raw/${encoded}`, new Uint8Array(0)],
      ["POST", "/fs/read", Buffer.from(JSON.stringify({ path: `/${cand}` }))],
      ["POST", "/fs/read", Buffer.from(JSON.stringify({ path: cand }))],
    ];
    if (allowThumbnail) {
      attempts.push(["GET", `/fs/thumbnail/${encoded}`, new Uint8Array(0)]);
    }
    for (const [verb, path, body] of attempts) {
      try {
        const { status, body: raw } = await conn.unary(verb, path, body, timeoutMs);
        if (status >= 200 && status < 300) {
          const got = extractDaemonPayloadBytes(raw, maxBytes);
          if (got) {
            return {
              data: Buffer.from(got.data),
              mime:
                got.mime ||
                inferMimeFromExt(cand) ||
                "application/octet-stream",
            };
          }
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

export interface ResolveCandidateOptions {
  maxBytes: number;
  inline: boolean;
  allowThumbnail: boolean;
  preferLocal: boolean;
}

/** 候选 -> 可交付条目（daemon 拉字节 / http 下载 / data 直用 + localize）。 */
export async function resolveCandidate(
  conn: ProtocolConn,
  cand: MediaCandidate,
  opts: ResolveCandidateOptions,
  ctx: MediaContext,
): Promise<ExecutorMediaItem> {
  const item: ExecutorMediaItem = {
    kind: cand.kind,
    url: "",
    mime_type: cand.mimeType ?? null,
    name: cand.name ?? null,
    path: null,
    remote_url: cand.fallbackUrl ?? null,
    size_bytes: null,
    local_url: null,
  };
  const localizeOpts = {
    mediaDir: ctx.mediaDir,
    urlPrefix: ctx.mediaUrlPrefix,
    download: async (url: string) => {
      const got = await downloadBytes(conn, url, opts.maxBytes);
      return { data: got.data, contentType: got.mime };
    },
  };
  const finishWithBytes = async (
    data: Buffer,
    mime: string,
    fallbackUrl: string,
  ): Promise<ExecutorMediaItem> => {
    item.mime_type = cand.mimeType || mime;
    item.size_bytes = data.length;
    const dataUrl = `data:${item.mime_type};base64,${data.toString("base64")}`;
    if (ctx.localize) {
      item.local_url = await localizeBytes(data, item.mime_type, localizeOpts);
    }
    item.url =
      opts.preferLocal && item.local_url
        ? item.local_url
        : opts.inline
          ? dataUrl
          : fallbackUrl || item.local_url || dataUrl;
    return item;
  };

  if (cand.sourceType === "data") {
    const parsed = parseDataUrl(cand.value);
    item.size_bytes = Math.max(0, Math.floor((cand.value.length * 3) / 4));
    if (parsed && ctx.localize) {
      item.local_url = await localizeBytes(
        Buffer.from(parsed.data),
        parsed.mime,
        localizeOpts,
      );
      item.size_bytes = parsed.data.length;
    }
    item.url =
      opts.preferLocal && item.local_url ? item.local_url : cand.value;
    return item;
  }
  if (cand.sourceType === "http") {
    item.remote_url = cand.value;
    if (opts.inline && cand.kind === "image") {
      try {
        const { data, mime } = await downloadBytes(conn, cand.value, opts.maxBytes);
        return finishWithBytes(data, mime, cand.value);
      } catch {
        /* 下载失败保留直链（Python 同口径） */
      }
    }
    if (ctx.localize) {
      const local = await localizeMedia(cand.value, localizeOpts);
      if (local !== cand.value) item.local_url = local;
    }
    item.url =
      opts.preferLocal && item.local_url ? item.local_url : cand.value;
    return item;
  }
  // daemon
  item.path = cand.value;
  if (opts.inline) {
    const timeoutMs = cand.kind === "video" ? 180_000 : 60_000;
    const got = await fetchDaemonBytes(
      conn,
      cand.value,
      opts.maxBytes,
      opts.allowThumbnail && cand.kind === "image",
      timeoutMs,
    );
    if (got) {
      if (item.kind === "file") {
        item.kind = classifyMediaKind(cand.value, cand.mimeType || got.mime, cand.name);
      }
      return finishWithBytes(got.data, got.mime, cand.fallbackUrl ?? "");
    }
    if (cand.fallbackUrl) {
      const resolved = await resolveCandidate(
        conn,
        {
          kind: cand.kind,
          sourceType: "http",
          value: cand.fallbackUrl,
          mimeType: cand.mimeType,
          name: cand.name,
        },
        opts,
        ctx,
      );
      item.url = resolved.url;
      item.local_url = resolved.local_url;
      item.size_bytes = resolved.size_bytes;
      item.remote_url = cand.fallbackUrl;
      return item;
    }
    item.error = `读取 daemon 媒体失败: ${cand.value}`;
  } else if (cand.fallbackUrl) {
    item.url = cand.fallbackUrl;
  }
  return item;
}

async function pollHistoryMedia(
  conn: ProtocolConn,
  nodeId: string,
  bag: CandBag,
): Promise<void> {
  try {
    const { status, body } = await conn.unary(
      "GET",
      historyPath(conn.sessionId, 60),
      new Uint8Array(0),
      10_000,
    );
    if (status < 200 || status >= 300) return;
    const hist = JSON.parse(body.toString("utf-8")) as unknown;
    for (const cand of extractMediaFromHistory(hist, nodeId)) bag.add(cand);
  } catch {
    /* history 兜底失败不阻断事件流判定 */
  }
}

export interface RunMediaOptions {
  timeoutMs?: number;
  inline?: boolean;
  maxBytes?: number;
  allowThumbnail?: boolean;
  preferLocal?: boolean;
}

/**
 * 媒体生成事件等待状态机（Python _run_media 全量移植）：
 * done/pending/approval/quota 静默期判定、history 兜底轮询、
 * 长等待断线重连后捞成品、settle 收尾。
 */
export async function runMedia(
  conn: ProtocolConn,
  kind: "image" | "video",
  prompt: string,
  refs: unknown[],
  opts: RunMediaOptions,
  ctx: MediaContext,
): Promise<ExecutorMediaResult> {
  const { clock, timing } = ctx;
  const timeoutMs =
    opts.timeoutMs ?? MEDIA_DEFAULT_TIMEOUT_SECONDS[kind] * 1000;
  const inline = opts.inline ?? true;
  const maxBytes = opts.maxBytes ?? MEDIA_DEFAULT_MAX_BYTES[kind];
  const allowThumbnail = opts.allowThumbnail ?? false;
  const preferLocal = opts.preferLocal ?? true;

  const sid = await conn.ensureSession();
  conn.events.drain(); // 清上一轮残留事件，防串话
  const { items, uploaded } = await buildAttachmentItems(conn, refs, ctx);
  const refDataKeys = new Set<string>();
  for (const it of items) {
    if (it.type === "image") refDataKeys.add(it.data_base64.slice(0, 64));
  }
  const fullPrompt = appendUploadedManifest(prompt, items);
  const nodeId = randomUUID();
  const stream = conn.allocStream();
  const { body } = chatStreamBody(fullPrompt, {
    sessionId: sid,
    nodeId,
    items,
  });
  await conn.sendReq(stream, "POST", "/chat/stream", body);

  const bag = new CandBag();
  const lb = new LineBuffer();
  let textParts: string[] = [];
  const t0 = clock.now();
  let lastEvent = t0;
  const deadline = t0 + timeoutMs;
  let doneAt: number | null = null;
  let pendingAt: number | null = null;
  let approvalAt: number | null = null;
  let lastHistPoll = 0;
  let reconnects = 0;
  const grace = kind === "image" ? timing.imageGraceMs : timing.videoGraceMs;
  const pendingGrace =
    kind === "image" ? timing.imagePendingGraceMs : timing.videoPendingGraceMs;

  const expected = (): [MediaCandidate[], MediaCandidate[]] => {
    const cands = filterUploaded(bag.items, uploaded).filter(
      (c) =>
        !(
          c.sourceType === "data" &&
          refDataKeys.has(c.value.split(",", 2)[1]?.slice(0, 64) ?? "")
        ),
    );
    return [cands.filter((c) => c.kind === kind), cands];
  };
  const collect = (raw: unknown, name: string): void => {
    if (name.startsWith("message.user")) return;
    for (const cand of collectMediaCandidates(raw)) bag.add(cand);
  };

  while (clock.now() < deadline) {
    // 长等待断线（视频常见）：重连重订阅同 session，服务端生成不中断，
    // 再靠 history 兜底捞成品，而不是把断线抛给用户。
    if (conn.dead) {
      if (reconnects < 3) {
        reconnects++;
        try {
          await conn.reconnect();
          lastEvent = clock.now();
          await pollHistoryMedia(conn, nodeId, bag);
          const [exp] = expected();
          if (exp.length) break;
          continue;
        } catch {
          if (reconnects >= 3) {
            throw new ExecutorConnectionError(
              `协议连接多次断开重连失败: ${conn.deadReason || "closed"}`,
            );
          }
          await clock.sleep(2000);
          continue;
        }
      }
      throw new ExecutorConnectionError(
        `协议连接已断开: ${conn.deadReason || "closed"}`,
      );
    }
    const ev = await conn.events.next(timing.mediaPollMs);
    if (ev === null && conn.dead) continue; // 回到循环头走重连
    const now = clock.now();
    if (ev && ev.kind !== "reset") {
      for (const line of lb.feed(ev.body, ev.endBody)) {
        const ce = parseEventLine(line);
        if (!ce) continue;
        lastEvent = now;
        collect(ce.raw, ce.name);
        if (ce.name === "delta.text_append") textParts.push(ce.textDelta);
        else if (ce.done && ce.textDelta) textParts = [ce.textDelta];
        if (ce.name.startsWith("approval.") || ce.name.startsWith("permission.")) {
          approvalAt ??= now;
        }
        if (ce.done) {
          if (messageDoneHasPendingWork(ce.payload)) pendingAt ??= now;
          else doneAt ??= now;
        }
      }
      const [exp] = expected();
      if (exp.length && doneAt) break;
      continue;
    }
    // 静默期判定
    const [exp] = expected();
    const quiet = now - lastEvent;
    if (exp.length && (doneAt || quiet > timing.quietMediaMs)) break;
    if (
      approvalAt &&
      !exp.length &&
      now - approvalAt > timing.approvalGraceMs &&
      quiet > timing.approvalGraceMs
    ) {
      throw new Error(
        "媒体生成触发审批请求，协议通道暂未接审批，请在 Muse 里处理后重试",
      );
    }
    const textNow = textParts.join("");
    const quota = detectMediaQuotaExhausted(textNow);
    if (quota && doneAt && quiet > timing.quotaQuietMs && !exp.length) {
      throw new Error(quota);
    }
    if (
      doneAt &&
      !exp.length &&
      now - doneAt > grace &&
      !textPromisesAsyncMedia(textNow)
    ) {
      break;
    }
    if (doneAt && !exp.length && now - doneAt > pendingGrace) break;
    if (
      pendingAt &&
      !doneAt &&
      !exp.length &&
      now - pendingAt > pendingGrace &&
      quiet > timing.pendingQuietMs
    ) {
      break;
    }
    if (
      !exp.length &&
      (doneAt || pendingAt || quiet > timing.historyQuietMs || now - t0 > timing.historyMinAgeMs) &&
      now - lastHistPoll > timing.historyPollIntervalMs
    ) {
      lastHistPoll = now;
      await pollHistoryMedia(conn, nodeId, bag);
      const [exp2] = expected();
      if (exp2.length && doneAt) break;
    }
  }

  // settle：收尾事件 + history 兜底（媒体常只出现在 history 本轮条目）
  await clock.sleep(timing.settleMs);
  for (const ev of conn.events.drain()) {
    if (!ev || ev.kind === "reset") continue;
    for (const line of lb.feed(ev.body, ev.endBody)) {
      const ce = parseEventLine(line);
      if (!ce) continue;
      collect(ce.raw, ce.name);
      if (ce.done && ce.textDelta) textParts = [ce.textDelta];
    }
  }
  let [exp, allCands] = expected();
  if (!exp.length) {
    await pollHistoryMedia(conn, nodeId, bag);
    [exp, allCands] = expected();
  }
  const chosen = exp.length ? exp : allCands;
  const text = stripMediaPlaceholders(textParts.join("").trim());
  if (!chosen.length) {
    const quota = detectMediaQuotaExhausted(text);
    if (quota) throw new Error(quota);
    if (clock.now() >= deadline) {
      throw new ExecutorTimeoutError(
        `协议${kind === "image" ? "生图" : "生视频"}超时（${timeoutMs / 1000}s），回复: ${text.slice(0, 200)}`,
      );
    }
    throw new Error(
      `未收到${kind === "image" ? "图片" : "视频"}结果，回复: ${text.slice(0, 200)}`,
    );
  }
  const media: ExecutorMediaItem[] = [];
  for (const cand of chosen.slice(0, 12)) {
    media.push(
      await resolveCandidate(
        conn,
        cand,
        { maxBytes, inline, allowThumbnail, preferLocal },
        ctx,
      ),
    );
  }
  const first = media.find((m) => m.url) ?? (media[0] as ExecutorMediaItem);
  if (!first.url && inline) {
    throw new Error(first.error || "媒体拉取失败");
  }
  return {
    kind,
    url: first.url,
    mime_type: first.mime_type,
    name: first.name,
    path: first.path,
    remote_url: first.remote_url,
    size_bytes: first.size_bytes,
    local_url: first.local_url,
    media,
    text,
    session_id: sid,
    node_id: nodeId,
    channel: "protocol",
  };
}
