/**
 * 流式解析与 SSE 格式化。
 * 对照 muse_protocol.parse_event_line / LineBuffer，
 * openai_api._sse。内核 subscribe 流是逐行 JSON（可带 data: 前缀）；
 * /v1 对外是标准 SSE。两者都在这里，勿混。
 */
import type { ChatEvent, JsonObject } from "./types.js";

/**
 * 解析 subscribe 流的一行 JSON（可带 data: 前缀）。
 * 已知事件：delta.message_start / delta.text_append /
 * delta.presentation / delta.message_done / message.assistant /
 * agent.status，及 approval.* / permission.* 审批事件。
 */
export function parseEventLine(line: string): ChatEvent | null {
  let s = (line ?? "").trim();
  if (s.startsWith("data:")) s = s.slice(5).trim();
  if (!s) return null;
  let ev: unknown;
  try {
    ev = JSON.parse(s);
  } catch {
    return null;
  }
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return null;
  const raw = ev as JsonObject;
  const payload =
    raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
      ? (raw.payload as JsonObject)
      : raw;
  const name = String(raw.event ?? raw.event_name ?? "");
  let text = "";
  if (name === "delta.text_append") {
    text = String(payload.text ?? payload.delta ?? raw.text ?? "");
  } else if (
    name === "delta.message_done" ||
    name === "message.assistant" ||
    name === "delta.presentation"
  ) {
    text = String(payload.display_text ?? payload.content ?? raw.display_text ?? "");
  }
  const activity = String(
    payload.activity_code ?? payload.status ?? payload.activity ?? "",
  ).toLowerCase();
  let tool: JsonObject | null = null;
  for (const key of ["tool_use", "tool_call", "tool"]) {
    const v = payload[key];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      tool = v as JsonObject;
      break;
    }
  }
  if (!tool && ["tool_use", "tool_call", "running_tool"].includes(activity)) {
    tool = {
      name: payload.tool_name ?? payload.name ?? "",
      activity_code: activity,
    };
  }
  return {
    name,
    payload,
    textDelta: text,
    activityCode: activity,
    tool,
    done: name === "delta.message_done" || name === "message.assistant",
    raw,
  };
}

/** stream body 字节 → JSON 行（处理粘包/半包与 data: 前缀）。 */
export class LineBuffer {
  private buf = new Uint8Array(0);
  private decoder = new TextDecoder();

  feed(data: Uint8Array, endBody = false): string[] {
    const merged = new Uint8Array(this.buf.length + data.length);
    merged.set(this.buf);
    merged.set(data, this.buf.length);
    this.buf = merged;
    const lines: string[] = [];
    for (;;) {
      const i = this.buf.indexOf(0x0a);
      if (i < 0) break;
      const raw = this.buf.slice(0, i + 1);
      this.buf = this.buf.slice(i + 1);
      const s = this.decoder.decode(raw).trim();
      if (s) lines.push(s);
    }
    if (endBody && this.buf.length > 0) {
      const s = this.decoder.decode(this.buf).trim();
      this.buf = new Uint8Array(0);
      if (s) lines.push(s);
    } else if (this.buf.length > 0) {
      const s = this.decoder.decode(this.buf).trim();
      if (s.endsWith("}")) {
        try {
          JSON.parse(s.startsWith("data:") ? s.slice(5).trim() : s);
          lines.push(s);
          this.buf = new Uint8Array(0);
        } catch {
          /* 半包，继续等 */
        }
      }
    }
    return lines;
  }
}

/** 对照 openai_api._sse：payload 为 "[DONE]" 时输出终止帧。 */
export function formatSse(payload: unknown): string {
  if (payload === "[DONE]") return "data: [DONE]\n\n";
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** 带 event: 行的 SSE（Responses / Anthropic 流式形态）。 */
export function formatSseEvent(type: string, payload: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * 解析对外 SSE 文本（客户端/测试侧）：按空行切帧，提取 event/data。
 * data 为 [DONE] 时 data 保留字符串 "[DONE]"，否则尝试 JSON 解析，
 * 解析失败保留原文。
 */
export interface SseFrame {
  event: string | null;
  data: unknown;
}
export function parseSse(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of (text ?? "").split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0 && event === null) continue;
    const raw = dataLines.join("\n");
    let data: unknown = raw;
    if (raw && raw !== "[DONE]") {
      try {
        data = JSON.parse(raw) as unknown;
      } catch {
        data = raw;
      }
    }
    frames.push({ event, data });
  }
  return frames;
}
