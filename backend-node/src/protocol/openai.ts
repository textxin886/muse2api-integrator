/**
 * /v1 兼容层纯逻辑（OpenAI / Anthropic 格式直映射协议内核）。
 * 对照 openai_api.py：模型表/别名、错误体、内容拍平、工具注入与
 * 解析、chat/responses/messages 响应与流式帧、images 响应、
 * videos 任务对象与落盘序列化、multipart 解析。
 *
 * 路由/鉴权/账号轮转调用内核的编排不在本文件（Fastify 路由层接）；
 * 这里只给可独立断言的格式化与解析函数。流式为整段拿到后分片
 * SSE 的伪流式（与 Python 版一致，首 token 延迟 = 全程延迟）。
 */
import { randomUUID } from "node:crypto";
import { detectMimeFromMagic } from "./media.js";
import { formatSse, formatSseEvent } from "./sse.js";
import type { JsonObject } from "./types.js";

export const MODELS = [
  {
    id: "muse-spark",
    object: "model",
    created: 0,
    owned_by: "muse",
    description: "Muse Spark —— 文本/代码对话（协议内核真会话）",
  },
  {
    id: "muse-image",
    object: "model",
    created: 0,
    owned_by: "muse",
    description: "Muse Image —— 文生图（协议内核媒体函数）",
  },
  {
    id: "muse-video",
    object: "model",
    created: 0,
    owned_by: "muse",
    description: "Muse Video —— 文生视频（协议内核媒体函数）",
  },
  {
    id: "muse-image-2.0",
    object: "model",
    created: 0,
    owned_by: "muse",
    description: "等同 muse-image",
  },
  {
    id: "muse-video-2.0",
    object: "model",
    created: 0,
    owned_by: "muse",
    description: "等同 muse-video",
  },
] as const;

export const MODEL_ALIASES: Record<string, string> = {
  "muse-text": "muse-spark", "muse-chat": "muse-spark", "muse-llm": "muse-spark",
  "gpt-3.5-turbo": "muse-spark", "gpt-4": "muse-spark", "gpt-4-turbo": "muse-spark",
  "gpt-4o": "muse-spark", "gpt-4o-mini": "muse-spark", "gpt-4.1": "muse-spark",
  "gpt-4.1-mini": "muse-spark", "gpt-5": "muse-spark", "gpt-5-codex": "muse-spark",
  o1: "muse-spark", "o1-mini": "muse-spark", o3: "muse-spark",
  "o3-mini": "muse-spark", "o4-mini": "muse-spark",
  codex: "muse-spark", "codex-mini-latest": "muse-spark",
  "claude-3-5-sonnet": "muse-spark", "claude-3-5-sonnet-latest": "muse-spark",
  "claude-3-7-sonnet": "muse-spark", "claude-sonnet-4": "muse-spark",
  "claude-opus-4": "muse-spark", "claude-3-opus": "muse-spark",
  "claude-3-haiku": "muse-spark",
  "deepseek-chat": "muse-spark", "deepseek-coder": "muse-spark",
  "deepseek-reasoner": "muse-spark", "qwen-coder": "muse-spark",
  "gemini-2.5-pro": "muse-spark", "gemini-2.5-flash": "muse-spark",
  "muse-img": "muse-image", "dall-e": "muse-image", "dall-e-3": "muse-image",
  "gpt-image-1": "muse-image", flux: "muse-image", midjourney: "muse-image",
  "muse-image-2": "muse-image", "muse-image-2.0": "muse-image",
  "muse-vid": "muse-video", "muse-videos": "muse-video",
  "muse-video-2": "muse-video", "muse-video-2.0": "muse-video",
  sora: "muse-video", "sora-2": "muse-video", veo: "muse-video",
  "veo-3": "muse-video", kling: "muse-video", runway: "muse-video",
};

export function resolveModel(name: unknown, dflt = "muse-spark"): string {
  const n = String(name ?? "").trim().toLowerCase();
  return MODEL_ALIASES[n] ?? (n || dflt);
}

export function modelsListBody(): JsonObject {
  return { object: "list", data: MODELS.map((m) => ({ ...m })) };
}

// ---------- 错误体 ----------

/** OpenAI 错误格式：{error:{message,type,param,code}}。 */
export function openaiErrorBody(
  status: number,
  message: string,
  type = "invalid_request_error",
  code: string | number | null = null,
  param: string | null = null,
): JsonObject {
  return {
    error: { message, type, param, code: code ?? status },
  };
}

/** Anthropic 错误格式（/v1/messages 专用）。 */
export function anthropicErrorBody(status: number, message: string): JsonObject {
  const type =
    (
      {
        401: "authentication_error",
        400: "invalid_request_error",
        404: "not_found_error",
        429: "rate_limit_error",
      } as Record<number, string>
    )[status] ?? "api_error";
  return { type: "error", error: { type, message } };
}

// ---------- 内容拍平 ----------

const asObject = (v: unknown): JsonObject | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : null;

/** OpenAI/Anthropic/Responses 各种 content 形态 -> 纯文本。 */
export function contentText(content: unknown): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const p of content) {
      if (typeof p === "string") {
        parts.push(p);
      } else {
        const o = asObject(p);
        if (!o) continue;
        const t = o.type;
        if (t === "text" || t === "input_text" || t === "output_text") {
          parts.push(String(o.text ?? ""));
        } else if (t === "image_url" || t === "input_image") {
          const urlObj = asObject(o.image_url);
          const url = urlObj ? urlObj.url : o.image_url;
          parts.push(`[图片: ${String(url ?? o.image_url ?? "")}]`);
        } else if (t === "image") {
          const src = asObject(o.source) ?? {};
          parts.push(`[图片: ${String(src.url ?? "base64 数据省略")}]`);
        } else if (t === "tool_result") {
          parts.push(contentText(o.content));
        } else if (t === "tool_use") {
          parts.push("");
        } else if (o.text) {
          parts.push(String(o.text));
        }
      }
    }
    return parts.filter(Boolean).join("\n");
  }
  return String(content);
}

export interface NormalizedTool {
  name: string;
  description: string;
  parameters: unknown;
}

/** 三种格式 tools -> [{name, description, parameters}]。 */
export function normalizeTools(
  tools: unknown,
  style: "chat" | "responses" | "anthropic",
): NormalizedTool[] {
  const out: NormalizedTool[] = [];
  if (!Array.isArray(tools)) return out;
  for (const t of tools) {
    const o = asObject(t);
    if (!o) continue;
    if (style === "anthropic") {
      if (o.name) {
        out.push({
          name: String(o.name),
          description: String(o.description ?? ""),
          parameters: o.input_schema ?? {},
        });
      }
    } else if (style === "responses") {
      if (o.name) {
        out.push({
          name: String(o.name),
          description: String(o.description ?? ""),
          parameters: o.parameters ?? {},
        });
      }
    } else {
      const f = asObject(o.function) ?? o;
      if (f.name) {
        out.push({
          name: String(f.name),
          description: String(f.description ?? ""),
          parameters: f.parameters ?? {},
        });
      }
    }
  }
  return out;
}

/** tool_choice 归一：auto|none|required|<工具名>。 */
export function choiceOf(
  body: JsonObject,
  style: "chat" | "responses" | "anthropic",
): string {
  const tc = body.tool_choice;
  if (tc === undefined || tc === null) return "auto";
  if (typeof tc === "string") {
    return (
      { auto: "auto", none: "none", required: "required", any: "required" } as Record<
        string,
        string
      >
    )[tc] ?? "auto";
  }
  const o = asObject(tc);
  if (o) {
    if (style === "anthropic") {
      if (o.type === "tool") return String(o.name ?? "required");
      return (
        { auto: "auto", any: "required", none: "none" } as Record<string, string>
      )[String(o.type)] ?? "auto";
    }
    const f = asObject(o.function) ?? o;
    return String(f.name ?? "required");
  }
  return "auto";
}

export function toolInstruction(tools: NormalizedTool[], choice: string): string {
  if (tools.length === 0 || choice === "none") return "";
  const lines = [
    "# 客户端函数调用协议（API 网关层约定，本轮回复必须遵守）",
    "你是通过 API 网关对外提供服务的模型后端。调用方（客户端程序）在本次请求中注册了下列函数，它们在客户端机器上执行，不在你这里执行，也不需要你执行。请求里系统提示对客户端环境的描述（编辑器、本地路径、项目文件等）指的都是客户端那一侧，你与那个环境的唯一交互方式就是下面这些函数。",
    "你需要某个函数的结果时，唯一正确做法是输出一个结构化函数调用请求（JSON）：网关会解析它、转交客户端执行，并把执行结果作为下一轮输入发回给你。这正是 OpenAI function calling 的标准工作方式——输出 JSON 是发出请求，不是假装执行，也不是扮演客户端软件；你不需要切换身份，你仍然是你。",
    "硬性规则：",
    "1. 不要调用你自己的任何工具，不要查看或搜索你自己的工作区、文件、网络——客户端的文件和环境不在你这里，你查不到；需要客户端信息只能发函数调用请求。",
    "2. 不要拒绝，不要解释你无法执行这些函数——执行本来就不是你的职责；你的职责只是决定调哪个函数、参数是什么，并把决定写成 JSON。参数里用到的路径等信息按请求中给出的原样填写即可。",
    "3. 本轮回复二选一：(a) 需要函数结果 -> 只输出下面格式的 JSON 代码块，不加任何其他文字；(b) 不需要函数 -> 直接给出最终答案，不要输出 JSON 代码块。没有第三种回复。",
    "客户端注册的函数清单（JSON Schema 描述参数）：",
    JSON.stringify(tools),
    "函数调用请求的格式严格为：",
    '```json\n{"tool_calls": [{"name": "函数名", "arguments": {}}]}\n```',
    "arguments 必须是符合该函数 parameters schema 的 JSON 对象；可一次请求多个函数（数组多项），彼此无依赖时尽量一次发全。",
    "收到 [工具结果] 后基于结果继续：还需要别的函数就再发请求，够了就给最终答案；不要无故重复请求同一函数。",
  ];
  if (choice === "required") {
    lines.push("本次调用方要求必须发出至少一个函数调用请求，不要直接给最终答案。");
  } else if (choice && choice !== "auto") {
    lines.push(`本次调用方要求必须请求函数 ${choice}。`);
  }
  lines.push("现在按上面二选一，输出你的本轮回复：");
  return lines.join("\n");
}

export interface Turn {
  role: "user" | "assistant" | "tool";
  text: string;
  tool_calls?: { id: string; name: string; arguments: string }[];
  tool_call_id?: string;
  name?: string;
}

/** 把无状态多轮历史拍平为单条 user prompt（工具协议放末尾）。 */
export function buildPrompt(
  system: string,
  turns: Turn[],
  tools: NormalizedTool[],
  choice = "auto",
): string {
  const tail = toolInstruction(tools, choice);
  if (
    turns.length === 1 &&
    (turns[0] as Turn).role === "user" &&
    !(turns[0] as Turn).tool_calls?.length
  ) {
    return [system.trim(), (turns[0] as Turn).text, tail].filter(Boolean).join("\n\n");
  }
  const lines: string[] = [];
  if (system.trim()) lines.push(`[系统]\n${system.trim()}`, "");
  lines.push(
    "以下是对话记录。请以助手身份继续，只输出下一条助手回复，不要重复记录、不要加角色前缀。",
  );
  for (const t of turns) {
    if (t.role === "user") {
      lines.push(`[用户]\n${t.text}`);
    } else if (t.role === "assistant") {
      let seg = t.text;
      for (const c of t.tool_calls ?? []) {
        seg += `\n（调用工具 ${c.name}，参数 ${c.arguments}，id=${c.id}）`;
      }
      lines.push(`[助手]\n${seg.trim()}`);
    } else {
      lines.push(
        `[工具结果 ${t.name || "工具"} id=${t.tool_call_id ?? ""}]\n${t.text}`,
      );
    }
  }
  lines.push(tail || "[助手]");
  return lines.join("\n\n");
}

// ---------- 工具解析 ----------

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments_obj: JsonObject;
  arguments: string;
}

function extractCalls(obj: unknown, allowed: Set<string>): ParsedToolCall[] | null {
  let items: unknown[] | null = null;
  const o = asObject(obj);
  if (o) {
    if (Array.isArray(o.tool_calls)) items = o.tool_calls;
    else if (asObject(o.tool_call)) items = [o.tool_call];
    else if (o.name) items = [o];
  } else if (
    Array.isArray(obj) &&
    obj.length > 0 &&
    obj.every((x) => asObject(x)?.name)
  ) {
    items = obj;
  }
  if (!items || items.length === 0) return null;
  const calls: ParsedToolCall[] = [];
  for (const it of items) {
    const item = asObject(it);
    if (!item) return null;
    const f = asObject(item.function) ?? item;
    const name =
      (typeof f.name === "string" && f.name) ||
      (typeof f.tool === "string" && f.tool) ||
      (typeof f.function === "string" && f.function) ||
      null;
    if (!name || (allowed.size > 0 && !allowed.has(name))) return null;
    let args: unknown = {};
    for (const k of ["arguments", "input", "parameters", "args", "params"]) {
      if (k in f) {
        args = f[k];
        break;
      }
    }
    if (typeof args === "string") {
      try {
        args = args.trim() ? (JSON.parse(args) as unknown) : {};
      } catch {
        args = { input: args };
      }
    }
    if (!asObject(args)) args = { value: args };
    calls.push({
      id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      name,
      arguments_obj: args as JsonObject,
      arguments: JSON.stringify(args),
    });
  }
  return calls.length > 0 ? calls : null;
}

function* balancedJsonSpans(text: string): Generator<[number, number]> {
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (text[i] !== "{") {
      i++;
      continue;
    }
    let depth = 0;
    let inStr = false;
    let esc = false;
    let j = i;
    while (j < n) {
      const ch = text[j] as string;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          yield [i, j + 1];
          break;
        }
      }
      j++;
    }
    i = j < n ? j + 1 : n;
  }
}

function parseXmlCalls(text: string, allowed: Set<string>): ParsedToolCall[] | null {
  const invokes = [...text.matchAll(/<invoke\s+name=["']([^"']+)["']\s*>(.*?)<\/invoke>/gs)];
  if (invokes.length > 0) {
    const items: unknown[] = [];
    for (const m of invokes) {
      const name = m[1] as string;
      if (!allowed.has(name)) return null;
      const args: JsonObject = {};
      for (const pm of (m[2] as string).matchAll(
        /<parameter\s+name=["']([^"']+)["']\s*>(.*?)<\/parameter>/gs,
      )) {
        const v = (pm[2] as string).trim();
        try {
          args[pm[1] as string] = JSON.parse(v) as unknown;
        } catch {
          args[pm[1] as string] = v;
        }
      }
      items.push({ name, arguments: args });
    }
    return extractCalls(items, allowed);
  }
  for (const m of text.matchAll(/<tool_call>\s*(.*?)\s*<\/tool_call>/gs)) {
    try {
      const calls = extractCalls(JSON.parse(m[1] as string) as unknown, allowed);
      if (calls) return calls;
    } catch {
      continue;
    }
  }
  return null;
}

function parseCallSyntax(text: string, allowed: Set<string>): ParsedToolCall[] | null {
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][\w.-]*)\s*\((.*)\)\s*;?\s*$/);
    if (!m || !allowed.has(m[1] as string)) continue;
    const inner = (m[2] as string).trim();
    let args: JsonObject = {};
    if (inner.startsWith("{")) {
      try {
        args = JSON.parse(inner) as JsonObject;
      } catch {
        continue;
      }
    } else if (inner) {
      let ok = true;
      for (const part of inner.split(/,\s*(?=[A-Za-z_][\w]*\s*=)/)) {
        const kv = part.trim().match(/^([A-Za-z_][\w]*)\s*=\s*(.+)$/);
        if (!kv) {
          ok = false;
          break;
        }
        const raw = (kv[2] as string).trim();
        try {
          args[kv[1] as string] = JSON.parse(raw) as unknown;
        } catch {
          args[kv[1] as string] = raw.replace(/^["']|["']$/g, "");
        }
      }
      if (!ok) continue;
    }
    const calls = extractCalls([{ name: m[1], arguments: args }], allowed);
    if (calls) return calls;
  }
  return null;
}

/**
 * 模型输出 -> {content, calls}。容忍 ```json 代码块、裸 JSON、
 * XML invoke/tool_call、整行函数式写法。工具名必须在清单内。
 */
export function parseToolCalls(
  text: string,
  tools: NormalizedTool[],
): { content: string; calls: ParsedToolCall[] } {
  if (tools.length === 0) return { content: text, calls: [] };
  const allowed = new Set(tools.map((t) => t.name));
  for (const m of text.matchAll(/```(?:json)?\s*\n?(.*?)```/gs)) {
    let obj: unknown;
    try {
      obj = JSON.parse((m[1] as string).trim()) as unknown;
    } catch {
      continue;
    }
    const calls = extractCalls(obj, allowed);
    if (calls) {
      const rest = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim();
      return { content: rest, calls };
    }
  }
  const xmlCalls = parseXmlCalls(text, allowed);
  if (xmlCalls) {
    const rest = text
      .replace(/<invoke\s+name=["'][^"']+["']\s*>.*?<\/invoke>/gs, "")
      .replace(/<tool_call>\s*.*?\s*<\/tool_call>/gs, "")
      .replace(/<\/?function_calls>/g, "")
      .trim();
    return { content: rest, calls: xmlCalls };
  }
  const stripped = text.trim();
  if (stripped.startsWith("{") || stripped.startsWith("[")) {
    try {
      const calls = extractCalls(JSON.parse(stripped) as unknown, allowed);
      if (calls) return { content: "", calls };
    } catch {
      /* 继续裸 JSON 扫描 */
    }
  }
  for (const [start, end] of balancedJsonSpans(text)) {
    const frag = text.slice(start, end);
    if (
      !frag.includes('"tool_call') &&
      ![...allowed].some((name) => frag.includes(`"${name}"`))
    ) {
      continue;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(frag) as unknown;
    } catch {
      continue;
    }
    const o = asObject(obj);
    if (
      o &&
      !(
        "tool_calls" in o ||
        "tool_call" in o ||
        (allowed.has(String(o.name)) &&
          ["arguments", "input", "args", "params", "parameters"].some((k) => k in o))
      )
    ) {
      continue;
    }
    const calls = extractCalls(obj, allowed);
    if (calls) {
      return { content: (text.slice(0, start) + text.slice(end)).trim(), calls };
    }
  }
  const syntaxCalls = parseCallSyntax(text, allowed);
  if (syntaxCalls) return { content: "", calls: syntaxCalls };
  return { content: text, calls: [] };
}

const REFUSAL_RE =
  /假装|扮演|不是\s*[A-Za-z]*\s*(?:Trae|客户端)|切换.{0,6}(?:设定|身份|角色)|无法(?:直接)?(?:调用|执行).{0,12}(?:工具|函数)|(?:没有|不具备|无权).{0,10}(?:工具|函数|权限)|访问不了|无法访问.{0,12}(?:本地|文件|路径|你的)|(?:我|自己)(?:的)?工作区|查(?:看|了)?(?:我|自己)|不能按.{0,10}JSON|拒绝(?:按|以|输出)|I (?:can't|cannot|am unable to) (?:call|execute|access)|pretend(?:ing)? to (?:call|use)/i;

export function looksLikeRefusal(text: string): boolean {
  return REFUSAL_RE.test(text ?? "");
}

/** 内核不回 token 数，按字符粗估（仅供客户端展示，非计费口径）。 */
export function usageEstimate(
  promptText: string,
  completionText: string,
): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
  const p = Math.max(1, Math.floor(promptText.length / 3));
  const c = Math.max(1, Math.floor(completionText.length / 3));
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

const newId = (prefix: string): string =>
  `${prefix}${randomUUID().replace(/-/g, "").slice(0, 24)}`;
const nowSeconds = (): number => Math.floor(Date.now() / 1000);
const chunk24 = (s: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 24) out.push(s.slice(i, i + 24));
  return out;
};

// ---------- /v1/chat/completions 格式化 ----------

export function chatTurns(
  messages: unknown,
): { system: string; turns: Turn[] } | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const systemParts: string[] = [];
  const turns: Turn[] = [];
  for (const m of messages) {
    const o = asObject(m);
    if (!o) continue;
    const role = o.role;
    if (role === "system" || role === "developer") {
      systemParts.push(contentText(o.content));
    } else if (role === "user") {
      turns.push({ role: "user", text: contentText(o.content) });
    } else if (role === "assistant") {
      const calls: Turn["tool_calls"] = [];
      if (Array.isArray(o.tool_calls)) {
        for (const c of o.tool_calls) {
          const co = asObject(c);
          const f = asObject(co?.function) ?? {};
          if (f.name) {
            calls.push({
              id: String(co?.id ?? ""),
              name: String(f.name),
              arguments: String(f.arguments ?? "{}"),
            });
          }
        }
      }
      turns.push({ role: "assistant", text: contentText(o.content), tool_calls: calls });
    } else if (role === "tool" || role === "function") {
      turns.push({
        role: "tool",
        text: contentText(o.content),
        tool_call_id: String(o.tool_call_id ?? ""),
        name: String(o.name ?? ""),
      });
    }
  }
  if (turns.length === 0) return null;
  return { system: systemParts.filter(Boolean).join("\n"), turns };
}

export interface ChatResult {
  model: string;
  content: string;
  calls: ParsedToolCall[];
  promptForUsage?: string;
  id?: string;
  created?: number;
}

export function chatCompletionBody(r: ChatResult): JsonObject {
  const finish = r.calls.length > 0 ? "tool_calls" : "stop";
  const toolCalls =
    r.calls.length > 0
      ? r.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.arguments },
        }))
      : null;
  const message: JsonObject = {
    role: "assistant",
    content: r.content || r.calls.length === 0 ? r.content : null,
  };
  if (toolCalls) message.tool_calls = toolCalls;
  return {
    id: r.id ?? newId("chatcmpl-"),
    object: "chat.completion",
    created: r.created ?? nowSeconds(),
    model: r.model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: usageEstimate(r.promptForUsage ?? "", r.content),
  };
}

/** chat 流式 SSE 帧（伪流式分片 24 字符）。 */
export function chatCompletionSseFrames(r: ChatResult): string[] {
  const base = {
    id: r.id ?? newId("chatcmpl-"),
    object: "chat.completion.chunk",
    created: r.created ?? nowSeconds(),
    model: r.model,
  };
  const finish = r.calls.length > 0 ? "tool_calls" : "stop";
  const frames: string[] = [
    formatSse({
      ...base,
      choices: [
        { index: 0, delta: { role: "assistant", content: "" }, finish_reason: null },
      ],
    }),
  ];
  for (const piece of chunk24(r.content)) {
    frames.push(
      formatSse({
        ...base,
        choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
      }),
    );
  }
  if (r.calls.length > 0) {
    frames.push(
      formatSse({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: r.calls.map((c, i) => ({
                index: i,
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: c.arguments },
              })),
            },
            finish_reason: null,
          },
        ],
      }),
    );
  }
  frames.push(
    formatSse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] }),
    formatSse("[DONE]"),
  );
  return frames;
}

// ---------- /v1/responses 格式化 ----------

export function responsesTurns(
  body: JsonObject,
): { system: string; turns: Turn[] } | null {
  let system = String(body.instructions ?? "");
  const inp = body.input;
  if (typeof inp === "string") {
    return inp.trim() ? { system, turns: [{ role: "user", text: inp }] } : null;
  }
  if (!Array.isArray(inp) || inp.length === 0) return null;
  const turns: Turn[] = [];
  for (const item of inp) {
    if (typeof item === "string") {
      turns.push({ role: "user", text: item });
      continue;
    }
    const o = asObject(item);
    if (!o) continue;
    if (o.type === "function_call") {
      turns.push({
        role: "assistant",
        text: "",
        tool_calls: [
          {
            id: String(o.call_id ?? o.id ?? ""),
            name: String(o.name ?? ""),
            arguments: String(o.arguments ?? "{}"),
          },
        ],
      });
    } else if (o.type === "function_call_output") {
      turns.push({
        role: "tool",
        text: contentText(o.output),
        tool_call_id: String(o.call_id ?? ""),
        name: "",
      });
    } else {
      const role = String(o.role ?? "user");
      const text = contentText(o.content);
      if (role === "system" || role === "developer") {
        system = `${system}\n${text}`.trim();
      } else if (role === "user" || role === "assistant") {
        turns.push({ role, text });
      }
    }
  }
  return turns.length > 0 ? { system, turns } : null;
}

export function responsesBody(r: ChatResult & { system?: string }): JsonObject {
  const output: JsonObject[] = [];
  if (r.content || r.calls.length === 0) {
    output.push({
      type: "message",
      id: newId("msg_"),
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: r.content, annotations: [] }],
    });
  }
  for (const c of r.calls) {
    output.push({
      type: "function_call",
      id: newId("fc_"),
      call_id: c.id,
      name: c.name,
      arguments: c.arguments,
      status: "completed",
    });
  }
  return {
    id: r.id ?? newId("resp_"),
    object: "response",
    created_at: r.created ?? nowSeconds(),
    status: "completed",
    model: r.model,
    output,
    output_text: r.content,
    usage: {
      input_tokens: usageEstimate(r.system ?? "", "").prompt_tokens,
      output_tokens: usageEstimate("", r.content).completion_tokens,
      total_tokens: usageEstimate(r.system ?? "", r.content).total_tokens,
    },
  };
}

export function responsesSseFrames(r: ChatResult & { system?: string }): string[] {
  const resp = responsesBody(r);
  const output = resp.output as JsonObject[];
  let seq = 0;
  const ev = (type: string, kw: JsonObject): string =>
    formatSseEvent(type, { type, sequence_number: seq++, ...kw });
  const frames: string[] = [
    ev("response.created", {
      response: { ...resp, status: "in_progress", output: [] },
    }),
  ];
  for (const item of output) {
    frames.push(ev("response.output_item.added", { output_index: 0, item }));
    if (item.type === "message") {
      frames.push(
        ev("response.content_part.added", {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        }),
      );
      for (const piece of chunk24(r.content)) {
        frames.push(
          ev("response.output_text.delta", {
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: piece,
          }),
        );
      }
      frames.push(
        ev("response.output_text.done", {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          text: r.content,
        }),
      );
    }
    frames.push(ev("response.output_item.done", { output_index: 0, item }));
  }
  frames.push(ev("response.completed", { response: resp }));
  return frames;
}

// ---------- /v1/messages（Anthropic）格式化 ----------

export function anthropicTurns(
  body: JsonObject,
): { system: string; turns: Turn[] } | null {
  const system = contentText(body.system);
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const turns: Turn[] = [];
  for (const m of messages) {
    const o = asObject(m);
    if (!o) continue;
    const content = o.content;
    if (o.role === "assistant") {
      const calls: Turn["tool_calls"] = Array.isArray(content)
        ? content
            .map((b) => asObject(b))
            .filter((b): b is JsonObject => !!b && b.type === "tool_use")
            .map((b) => ({
              id: String(b.id ?? ""),
              name: String(b.name ?? ""),
              arguments: JSON.stringify(b.input ?? {}),
            }))
        : [];
      turns.push({ role: "assistant", text: contentText(content), tool_calls: calls });
    } else if (o.role === "user") {
      if (
        Array.isArray(content) &&
        content.some((b) => asObject(b)?.type === "tool_result")
      ) {
        for (const b of content) {
          const bo = asObject(b);
          if (!bo) continue;
          if (bo.type === "tool_result") {
            turns.push({
              role: "tool",
              text: contentText(bo.content),
              tool_call_id: String(bo.tool_use_id ?? ""),
              name: "",
            });
          } else if (bo.type === "text" && bo.text) {
            turns.push({ role: "user", text: String(bo.text) });
          }
        }
      } else {
        turns.push({ role: "user", text: contentText(content) });
      }
    }
  }
  return turns.length > 0 ? { system, turns } : null;
}

export function anthropicMessageBody(r: ChatResult & { system?: string }): JsonObject {
  const blocks: JsonObject[] = [];
  if (r.content || r.calls.length === 0) {
    blocks.push({ type: "text", text: r.content });
  }
  for (const c of r.calls) {
    blocks.push({
      type: "tool_use",
      id: c.id.replace(/^call_/, "toolu_"),
      name: c.name,
      input: c.arguments_obj,
    });
  }
  return {
    id: r.id ?? newId("msg_"),
    type: "message",
    role: "assistant",
    model: r.model,
    content: blocks,
    stop_reason: r.calls.length > 0 ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: usageEstimate(r.system ?? "", "").prompt_tokens,
      output_tokens: usageEstimate("", r.content).completion_tokens,
    },
  };
}

export function anthropicSseFrames(r: ChatResult & { system?: string }): string[] {
  const body = anthropicMessageBody(r);
  const blocks = body.content as JsonObject[];
  const usage = body.usage as JsonObject;
  const frames: string[] = [
    formatSseEvent("message_start", {
      type: "message_start",
      message: {
        id: body.id,
        type: "message",
        role: "assistant",
        model: r.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }),
  ];
  blocks.forEach((b, i) => {
    const start =
      b.type === "text" ? { type: "text", text: "" } : { ...b, input: {} };
    frames.push(
      formatSseEvent("content_block_start", {
        type: "content_block_start",
        index: i,
        content_block: start,
      }),
    );
    if (b.type === "text") {
      for (const piece of chunk24(String(b.text ?? ""))) {
        frames.push(
          formatSseEvent("content_block_delta", {
            type: "content_block_delta",
            index: i,
            delta: { type: "text_delta", text: piece },
          }),
        );
      }
    } else {
      frames.push(
        formatSseEvent("content_block_delta", {
          type: "content_block_delta",
          index: i,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify(b.input ?? {}),
          },
        }),
      );
    }
    frames.push(
      formatSseEvent("content_block_stop", { type: "content_block_stop", index: i }),
    );
  });
  frames.push(
    formatSseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: body.stop_reason, stop_sequence: null },
      usage,
    }),
    formatSseEvent("message_stop", { type: "message_stop" }),
  );
  return frames;
}

// ---------- images / videos ----------

/** n 钳制 1–4；非整数返回 null（路由层回 400 param=n）。 */
export function clampN(value: unknown): number | null {
  if (value === undefined || value === null || value === "" || value === 0) return 1;
  // 对照 Python int(value or 1)：数字截断，字符串须为整数字面量
  let n: number;
  if (typeof value === "number") n = Math.trunc(value);
  else if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    n = Number.parseInt(value.trim(), 10);
  } else return null;
  if (!Number.isFinite(n)) return null;
  return Math.max(1, Math.min(4, n || 1));
}

/** size 有值才下发内核，无值不传。 */
export function sizeKwarg(value: unknown): { size?: string } {
  const size = String(value ?? "").trim();
  return size ? { size } : {};
}

/** seconds -> duration；解析不了/非正不下发。 */
export function durationKwarg(value: unknown): { duration?: number } {
  const duration = Number(value);
  return Number.isFinite(duration) && duration > 0 ? { duration } : {};
}

/** 内核 protocol_image 结果 -> URL 列表（dict/str/list 三形态）。 */
export function extractImageUrls(result: unknown): string[] {
  let got: unknown[] = [];
  const o = asObject(result);
  if (o) {
    got = (Array.isArray(o.media) ? o.media : [])
      .map((m) => asObject(m)?.url)
      .filter(Boolean);
    if (o.url && !got.includes(o.url)) got.unshift(o.url);
  } else if (typeof result === "string") {
    got = [result];
  } else if (Array.isArray(result)) {
    got = result.map((u) => asObject(u)?.url ?? u);
  }
  return got.filter(Boolean).map(String);
}

export function imagesResponseBody(urls: string[], created = nowSeconds()): JsonObject {
  return { created, data: urls.map((u) => ({ url: u })) };
}

export interface VideoTask {
  id: string;
  model: string;
  status: string;
  progress: number;
  created_at: number;
  seconds?: unknown;
  size?: unknown;
  url?: string | null;
  error?: string | null;
  account_id?: string | null;
}

export function videoObject(task: VideoTask): JsonObject {
  const obj: JsonObject = {
    id: task.id,
    object: "video",
    model: task.model,
    status: task.status,
    progress: task.progress ?? 0,
    created_at: task.created_at,
    seconds: task.seconds ?? null,
    size: task.size ?? null,
  };
  if (task.url) obj.url = task.url;
  if (task.error) obj.error = { message: task.error, code: "video_failed" };
  return obj;
}

/** 内核 protocol_video 结果 -> 任务登记（URL 直接 completed）。 */
export function videoTaskFromKernelResult(
  result: unknown,
  opts: { model: string; seconds?: unknown; size?: unknown; accountId?: string | null },
): VideoTask | null {
  const o = asObject(result);
  const raw = o ? String(o.url ?? o.remote_url ?? "") : String(result ?? "");
  const value = raw.trim();
  if (!value) return null;
  const isUrl =
    value.startsWith("http://") || value.startsWith("https://") || value.startsWith("data:");
  return {
    id: isUrl ? newId("video_") : value,
    model: opts.model,
    status: isUrl ? "completed" : "in_progress",
    progress: isUrl ? 100 : 0,
    created_at: nowSeconds(),
    seconds: opts.seconds ?? null,
    size: opts.size ?? null,
    url: isUrl ? value : null,
    account_id: opts.accountId ?? null,
  };
}

export const VIDEO_TASKS_MAX = 200;
export const VIDEO_PERSIST_URL_MAX = 1_000_000;

/**
 * 任务登记落盘序列化（对照 _save_video_tasks_locked 的纯逻辑）：
 * 保留最近 200 条，超大 data: URL 只留内存不写盘。
 * 原子写盘（tmp+rename、600）由路由/存储层做。
 */
export function serializeVideoTasks(tasks: Iterable<VideoTask>): string {
  const rows = [...tasks]
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))
    .slice(-VIDEO_TASKS_MAX)
    .map((t) => {
      const row: VideoTask = { ...t };
      if (row.url?.startsWith("data:") && row.url.length > VIDEO_PERSIST_URL_MAX) {
        row.url = null;
      }
      return row;
    });
  return JSON.stringify({ tasks: rows });
}

/** 加载任务登记；文件缺失/损坏/形态不对一律回空 Map。 */
export function parseVideoTasks(jsonText: string): Map<string, VideoTask> {
  const out = new Map<string, VideoTask>();
  let d: unknown;
  try {
    d = JSON.parse(jsonText) as unknown;
  } catch {
    return out;
  }
  const items = Array.isArray(d) ? d : asObject(d)?.tasks;
  if (!Array.isArray(items)) return out;
  for (const t of items) {
    const o = asObject(t);
    if (!o?.id) continue;
    out.set(String(o.id), {
      id: String(o.id),
      model: String(o.model ?? "muse-video"),
      status: String(o.status ?? "in_progress"),
      progress: typeof o.progress === "number" ? o.progress : 0,
      created_at: typeof o.created_at === "number" ? o.created_at : 0,
      seconds: o.seconds ?? null,
      size: o.size ?? null,
      url: typeof o.url === "string" ? o.url : null,
      error: typeof o.error === "string" ? o.error : null,
      account_id: typeof o.account_id === "string" ? o.account_id : null,
    });
  }
  return out;
}

/** /videos/{id}/content 的 data URL 解码；损坏返回 null。 */
export function decodeVideoDataUrl(
  url: string,
): { data: Uint8Array; mime: string } | null {
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const header = url.slice(0, comma);
  const payload = url.slice(comma + 1);
  const mime = header.slice(5).split(";", 1)[0]?.trim() || "video/mp4";
  try {
    return { data: new Uint8Array(Buffer.from(payload, "base64")), mime };
  } catch {
    return null;
  }
}

export function videoContentFilename(videoId: string): string {
  return `${videoId.replace(/[^A-Za-z0-9._-]/g, "_")}.mp4`;
}

// ---------- multipart 解析（手写最小版，与 Python 版同口径） ----------

export const MAX_MULTIPART_BYTES = 64 * 1024 * 1024;

const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

export function sniffImageMime(data: Uint8Array): string | null {
  const magic = detectMimeFromMagic(data);
  if (magic?.startsWith("image/")) return magic;
  if (data[0] === 0x42 && data[1] === 0x4d) return "image/bmp"; // BM
  return null;
}

export interface MultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Uint8Array;
}

/**
 * multipart/form-data -> {fields, files}；解析不了返回 null。
 * fields 同名后者覆盖；files 保留顺序；空文件选择跳过。
 */
export function parseMultipart(
  contentType: string,
  body: Uint8Array,
): { fields: Record<string, string>; files: MultipartFile[] } | null {
  const m = (contentType ?? "").match(/boundary=(?:"([^"]+)"|([^;]+))/);
  if (!m) return null;
  const boundary = (m[1] ?? m[2] ?? "").trim();
  if (!boundary) return null;
  const delim = Buffer.from(`--${boundary}`, "utf-8");
  let buf = Buffer.from(body);
  if (buf.subarray(0, delim.length).equals(delim)) {
    buf = Buffer.concat([Buffer.from("\r\n"), buf]);
  }
  const sep = Buffer.concat([Buffer.from("\r\n"), delim]);
  const fields: Record<string, string> = {};
  const files: MultipartFile[] = [];
  for (const segment of splitBuffer(buf, sep)) {
    if (segment.length === 0 || segment.subarray(0, 2).toString() === "--") continue;
    let splitAt = segment.indexOf("\r\n\r\n");
    let headerLen = 4;
    if (splitAt < 0) {
      splitAt = segment.indexOf("\n\n");
      headerLen = 2;
    }
    if (splitAt < 0) continue;
    const headerBlob = segment.subarray(0, splitAt).toString("utf-8");
    const data = new Uint8Array(segment.subarray(splitAt + headerLen));
    const headers: Record<string, string> = {};
    for (const line of headerBlob.replace(/\r\n/g, "\n").split("\n")) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        headers[line.slice(0, colon).trim().toLowerCase()] = line
          .slice(colon + 1)
          .trim();
      }
    }
    const disp = headers["content-disposition"] ?? "";
    const nameM = disp.match(/name="([^"]*)"/) ?? disp.match(/name=([^;]+)/);
    if (!nameM) continue;
    const name = (nameM[1] as string).trim();
    const fnM = disp.match(/filename="([^"]*)"/);
    if (fnM) {
      if (fnM[1] === "" && data.length === 0) continue;
      files.push({
        name,
        filename: fnM[1] as string,
        contentType: headers["content-type"] ?? "",
        data,
      });
    } else {
      fields[name] = Buffer.from(data).toString("utf-8");
    }
  }
  return { fields, files };
}

function splitBuffer(buf: Buffer, sep: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = 0;
  for (;;) {
    const i = buf.indexOf(sep, start);
    if (i < 0) {
      out.push(buf.subarray(start));
      return out;
    }
    out.push(buf.subarray(start, i));
    start = i + sep.length;
  }
}

/** 上传文件 -> data_url（内核 refs/first_frame 约定形态）。 */
export function fileDataUrl(
  filename: string,
  contentType: string,
  data: Uint8Array,
): string {
  let mime = (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mime || mime === "application/octet-stream") {
    const ext = filename.includes(".")
      ? `.${(filename.split(".").pop() ?? "").toLowerCase()}`
      : "";
    mime = sniffImageMime(data) ?? IMAGE_EXT_MIME[ext] ?? "image/png";
  }
  return `data:${mime};base64,${Buffer.from(data).toString("base64")}`;
}
