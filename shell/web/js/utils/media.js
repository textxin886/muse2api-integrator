// 气泡媒体与图片附件的共用处理（私聊 / 群聊一致）。

// 归一化媒体列表：兼容 {kind,url,name} 对象与裸 URL 字符串（旧记录），
// kind 缺失/写成 img 时按扩展名判视频；没有 url 的条目直接丢掉，不渲染破图。
export function normMedia(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list) {
    const url = typeof m === "string" ? m : m?.url;
    if (!url || typeof url !== "string") continue;
    let kind = typeof m === "object" ? m.kind : "";
    if (kind !== "video" && kind !== "image")
      kind = /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(url) ? "video" : "image";
    out.push({ kind, url, name: (typeof m === "object" && m.name) || "" });
  }
  return out;
}

// 生图/生视频指令（与后端识别口径一致）：只写指令没写提示词时后端不会
// 当媒体指令，会被当普通聊天发出去，发送前要拦下。
const MEDIA_CMD = /^\s*(?:\/(?:生图|图片|image|生视频|视频|video)|生成图片|生图|画一张|画个|生成视频|生视频)\s*[:：]?\s*(.*)$/i;
export function mediaCmdPrompt(text) {
  const m = String(text || "").match(MEDIA_CMD);
  return m ? m[1].trim() : null; // null=不是媒体指令，""=指令没带提示词
}

// 读图片附件：最多 4 张、只收图片、单张约 2.2MB 上限
// （后端只收 dataURL 长度 ≤3MB 的附件，超了会静默丢弃，必须在前端先拦）。
// 返回 { urls, errors }，errors 由调用方逐条提示，不静默吞。
export async function readImageAttachments(files, existing = 0) {
  const urls = [], errors = [];
  const list = [...(files || [])];
  const room = Math.max(0, 4 - existing);
  if (list.length > room)
    errors.push(`图片附件最多 4 张，多出的 ${list.length - room} 张已忽略`);
  for (const f of list.slice(0, room)) {
    if (!f.type?.startsWith("image/")) {
      errors.push(`「${f.name}」不是图片，已跳过`);
      continue;
    }
    if (f.size > 2_200_000) {
      errors.push(`「${f.name}」超过 2.2MB，发送会被丢弃，已跳过`);
      continue;
    }
    try {
      urls.push(await new Promise((resolve, reject) => {
        const rd = new FileReader();
        rd.onload = () => resolve(rd.result);
        rd.onerror = () => reject(rd.error);
        rd.readAsDataURL(f);
      }));
    } catch { errors.push(`「${f.name}」读取失败，已跳过`); }
  }
  return { urls, errors };
}
