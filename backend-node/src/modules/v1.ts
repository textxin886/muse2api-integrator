/**
 * /v1 OpenAI 兼容层路由（对照 openai_api.py）。
 * 纯逻辑复用 src/protocol/openai.ts；生成执行走 ctx.executor
 * （未注入时 mock，响应头 x-muse-executor: mock + 内容 [mock] 标注）。
 * 错误形状对齐 Python _err：{error:{message,type,param,code}}；
 * /v1/messages 用 Anthropic 形。视频任务落盘 SQLite tasks 表（旧 video_tasks.json 首次导入保留备份），
 * 重启后可查（超大 data URL 只留内存，口径同 Python）。
 */
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import {
  MODELS,
  anthropicErrorBody,
  anthropicMessageBody,
  anthropicSseFrames,
  anthropicTurns,
  buildPrompt,
  chatCompletionBody,
  chatCompletionSseFrames,
  chatTurns,
  choiceOf,
  clampN,
  decodeVideoDataUrl,
  durationKwarg,
  extractImageUrls,
  fileDataUrl,
  imagesResponseBody,
  looksLikeRefusal,
  modelsListBody,
  normalizeTools,
  openaiErrorBody,
  parseMultipart,
  parseToolCalls,
  parseVideoTasks,
  resolveModel,
  responsesBody,
  responsesSseFrames,
  responsesTurns,
  serializeVideoTasks,
  sizeKwarg,
  videoContentFilename,
  videoObject,
  videoTaskFromKernelResult,
  MAX_MULTIPART_BYTES,
  type NormalizedTool,
  type Turn,
  type VideoTask,
} from "../protocol/openai.js";
import {
  asObject,
  authorize,
  callExecutor,
  dataFile,
  errorInfo,
  executorAccountId,
  executorText,
  withFileLock,
  writeJsonFile,
  type JsonObject,
  type ModuleContext,
} from "./context.js";
import { getDb } from "../db.js";
import { ExternalChannels, forwardExternal, parseExtModel, isAutoModel, parseAutoLabel, extModelId, mergeParams, unsupportedField, isAgnesLike, adaptAgnesImagePayload, normalizeImageResponse, type Capability } from "../external-channels.js";
import { ModelPool } from "../model-pool.js";

function sendErr(
  reply: FastifyReply,
  status: number,
  message: string,
  type = "invalid_request_error",
  code: string | number | null = null,
  param: string | null = null,
): FastifyReply {
  return reply.code(status).send(openaiErrorBody(status, message, type, code, param));
}

function markExecutor(mc: ModuleContext, reply: FastifyReply): void {
  if (mc.usingMockExecutor) reply.header("x-muse-executor", "mock");
}

/** 路由级错误处理：Fastify 解析错误也转 OpenAI 形，不漏默认形状。 */
function v1ErrorHandler(anthropic = false) {
  return (err: Error & { statusCode?: number; code?: string }, _req: FastifyRequest, reply: FastifyReply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    let message = err.message || "请求失败";
    if (err.code === "FST_ERR_CTP_INVALID_JSON_BODY" || /json/i.test(message)) {
      message = "请求体不是合法 JSON";
    } else if (err.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      message = `请求体过大（上限 ${MAX_MULTIPART_BYTES / (1024 * 1024)}MB）`;
    }
    if (anthropic) {
      return reply.code(status === 500 ? 500 : status).send(anthropicErrorBody(status, message));
    }
    return sendErr(
      reply,
      status,
      message,
      status >= 500 ? "server_error" : "invalid_request_error",
      err.code ?? status,
    );
  };
}

async function guardV1(
  mc: ModuleContext,
  req: FastifyRequest,
  reply: FastifyReply,
  anthropic = false,
): Promise<boolean> {
  markExecutor(mc, reply);
  const verdict = await authorize(mc, "v1", req, reply);
  if (verdict.ok) return true;
  if (verdict.handled || reply.sent) return false;
  if (anthropic) {
    reply.code(verdict.status).send(anthropicErrorBody(verdict.status, verdict.message));
  } else {
    sendErr(
      reply,
      verdict.status,
      verdict.message,
      verdict.status >= 500 ? "server_error" : "invalid_request_error",
      verdict.code,
    );
  }
  return false;
}

function jsonBody(req: FastifyRequest): JsonObject | null {
  const body = req.body;
  if (typeof body === "string") {
    try {
      return asObject(JSON.parse(body));
    } catch {
      return null;
    }
  }
  if (Buffer.isBuffer(body)) {
    try {
      return asObject(JSON.parse(body.toString("utf-8")));
    } catch {
      return null;
    }
  }
  return asObject(body);
}

function sendSse(reply: FastifyReply, frames: string[]): void {
  reply.hijack();
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "x-accel-buffering": "no",
    ...(reply.getHeader("x-muse-executor")
      ? { "x-muse-executor": String(reply.getHeader("x-muse-executor")) }
      : {}),
  });
  for (const frame of frames) reply.raw.write(frame);
  reply.raw.end();
}

interface ChatOutcome {
  content: string;
  calls: ReturnType<typeof parseToolCalls>["calls"];
  prompt: string;
}

/** 拍平 -> executor -> 解析工具；带 tools 被拒/必调未调时纠正重试一次（同 Python _chat）。 */
async function runChat(
  mc: ModuleContext,
  system: string,
  turns: Turn[],
  tools: NormalizedTool[],
  choice: string,
  model: string,
  source: string,
): Promise<ChatOutcome> {
  const prompt = buildPrompt(system, turns, tools, choice);
  if (!prompt.trim()) {
    const err = new Error("消息为空") as Error & { status: number; code: string };
    err.status = 400;
    err.code = "empty_messages";
    throw err;
  }
  const messages = [{ role: "user", content: prompt }];
  const result = await callExecutor(mc, "chat", {
    kind: "chat",
    source,
    model,
    messages,
    prompt,
    system,
    turns,
    tools,
    choice,
  });
  let { content, calls } = parseToolCalls(executorText(result), tools);
  const mustCall = tools.length > 0 && choice !== "auto" && choice !== "none";
  if (tools.length > 0 && choice !== "none" && calls.length === 0 && (mustCall || looksLikeRefusal(content))) {
    const retryPrompt =
      prompt +
      "\n\n# 纠正（重要）\n上一条回复误解了协议：没有人要你扮演客户端软件、切换身份，也没有要你假装执行任何函数。函数在客户端执行，你只需把调用决定写成 JSON 请求发出来，网关会转交客户端并把结果发回——这和你平时通过 API 返回 function calling 是同一回事。不要查你自己的工作区，客户端文件不在你这里。\n现在重新处理上面的请求，严格二选一：需要函数结果就只输出 ```json 代码块 {\"tool_calls\": [{\"name\": \"函数名\", \"arguments\": {}}]}，不加任何其他文字；不需要就直接给最终答案。不要再解释或拒绝。";
    try {
      const retry = await callExecutor(mc, "chat", {
        kind: "chat",
        source,
        model,
        messages: [{ role: "user", content: retryPrompt }],
        prompt: retryPrompt,
        system,
        turns,
        tools,
        choice,
        retry: true,
      });
      const second = parseToolCalls(executorText(retry), tools);
      if (second.calls.length > 0 || !looksLikeRefusal(second.content)) {
        content = second.content;
        calls = second.calls;
      }
    } catch {
      /* 重试失败保留首答，同 Python */
    }
  }
  return { content, calls, prompt };
}

async function generateImages(
  mc: ModuleContext,
  prompt: string,
  n: number,
  refs: string[] | undefined,
  size: unknown,
  model: string,
): Promise<string[]> {
  const urls: string[] = [];
  while (urls.length < n) {
    const result = await callExecutor(mc, "image", {
      kind: "image",
      source: "v1",
      model,
      prompt,
      n,
      ...(refs?.length ? { refs } : {}),
      ...sizeKwarg(size),
    });
    const got = extractImageUrls(result);
    if (got.length === 0) {
      const err = new Error("协议内核生图未返回图片 URL") as Error & {
        status: number;
        code: string;
      };
      err.status = 502;
      err.code = "kernel_error";
      throw err;
    }
    urls.push(...got);
  }
  return urls.slice(0, n);
}

interface FormData {
  fields: Record<string, string>;
  files: { name: string; filename: string; contentType: string; data: Uint8Array }[];
}

/** multipart / urlencoded 表单读取（手写解析复用 protocol/openai.ts）。 */
async function readBodyBuffer(req: FastifyRequest): Promise<Buffer> {
  const body = req.body as unknown;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body);
  if (body && typeof (body as { pipe?: unknown }).pipe === "function") {
    // 骨架 multipart 解析器透传原始 stream，这里收齐再手写解析
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of body as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > MAX_MULTIPART_BYTES) break;
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  return Buffer.alloc(0);
}

async function formBody(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<FormData | null> {
  const ctype = String(req.headers["content-type"] ?? "").toLowerCase();
  if (
    !ctype.startsWith("multipart/form-data") &&
    !ctype.startsWith("application/x-www-form-urlencoded")
  ) {
    sendErr(reply, 400, "请求须为 multipart/form-data（字段 + 文件）", "invalid_request_error", null, "content-type");
    return null;
  }
  const raw = await readBodyBuffer(req);
  if (raw.length > MAX_MULTIPART_BYTES) {
    sendErr(reply, 413, `请求体过大（上限 ${MAX_MULTIPART_BYTES / (1024 * 1024)}MB）`, "invalid_request_error", null, "image");
    return null;
  }
  if (ctype.startsWith("application/x-www-form-urlencoded")) {
    const fields: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(raw.toString("utf-8"))) {
      fields[k] = v;
    }
    return { fields, files: [] };
  }
  const parsed = parseMultipart(ctype, raw);
  if (!parsed) {
    sendErr(reply, 400, "multipart 解析失败（缺 boundary）", "invalid_request_error", null, "content-type");
    return null;
  }
  return parsed;
}

export async function registerV1(
  app: FastifyInstance,
  mc: ModuleContext,
): Promise<void> {
  const db = getDb(mc.dataDir);
  const videoTasks = new Map<string, VideoTask>();
  for (const row of db.listTasks("video_tasks")) {
    for (const [id, task] of parseVideoTasks(JSON.stringify({ tasks: [row] })))
      videoTasks.set(id, task);
  }
  async function persistVideoTasks(): Promise<void> {
    try {
      const rows = JSON.parse(serializeVideoTasks(videoTasks.values())) as { tasks?: JsonObject[] };
      db.replaceTasks("video_tasks", rows.tasks ?? []);
    } catch {
      /* 写盘失败静默，同 Python */
    }
  }
  async function registerVideoTask(task: VideoTask): Promise<VideoTask> {
    videoTasks.set(task.id, task);
    await persistVideoTasks();
    return task;
  }

  async function refreshVideoTask(
    videoId: string,
    task: VideoTask | undefined,
  ): Promise<VideoTask | undefined> {
    const needsRefresh =
      !task ||
      task.status === "in_progress" ||
      (task.status === "completed" && !task.url);
    if (!needsRefresh || typeof mc.executor.videoStatus !== "function") {
      return task;
    }
    // mock executor 的 videoStatus 只回 in_progress，不覆盖已登记任务
    if (mc.usingMockExecutor && task) return task;
    let result: unknown;
    try {
      result = await callExecutor(mc, "videoStatus", {
        kind: "video_status",
        source: "v1",
        videoId,
        task: task ?? null,
        accountId: task?.account_id ?? null,
      });
    } catch (e) {
      const info = errorInfo(e);
      const err = new Error(`协议内核查视频任务失败：${info.message}`) as Error & {
        status: number;
        code: string;
      };
      err.status = 502;
      err.code = "kernel_error";
      throw err;
    }
    let next: VideoTask | undefined;
    if (typeof result === "string" && /^https?:\/\//.test(result)) {
      next = {
        ...(task ?? {
          id: videoId,
          model: "muse-video",
          progress: 0,
          created_at: Math.floor(Date.now() / 1000),
        }),
        status: "completed",
        progress: 100,
        url: result,
      };
    } else {
      const o = asObject(result);
      if (o && Object.keys(o).length > 0) {
        next = {
          ...(task ?? {
            id: videoId,
            model: "muse-video",
            progress: 0,
            created_at: Math.floor(Date.now() / 1000),
          }),
          status: typeof o.status === "string" ? o.status : "in_progress",
          progress: typeof o.progress === "number" ? o.progress : 0,
          url: typeof o.url === "string" ? o.url : (task?.url ?? null),
          error: typeof o.error === "string" ? o.error : null,
        };
      }
    }
    if (next) await registerVideoTask(next);
    return next ?? task;
  }


  // ---- API 渠道转发（ext:渠道:模型 直达；ext:auto:能力 轮询）----
  const extChannels = new ExternalChannels(mc.dataDir);
  async function sendUpstream(reply: FastifyReply, resp: Response, rewriteVideoId?: string, cap?: Capability): Promise<FastifyReply> {
    const ctype = resp.headers.get("content-type") ?? "";
    if (ctype.includes("text/event-stream") && resp.body) {
      reply.hijack();
      reply.raw.writeHead(resp.status, { "content-type": ctype, "cache-control": "no-cache", "x-accel-buffering": "no" });
      const reader = resp.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; reply.raw.write(Buffer.from(value)); }
      reply.raw.end(); return reply;
    }
    if (ctype.includes("application/json") || ctype.includes("+json")) {
      const data = (await resp.json().catch(() => ({}))) as JsonObject;
      if (rewriteVideoId && data && typeof data === "object" && "id" in data) data.id = rewriteVideoId;
      return reply.code(resp.status).send(cap === "image" && resp.ok ? normalizeImageResponse(data) : data);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return reply.code(resp.status).type(ctype || "application/octet-stream").send(buf);
  }
  /** JSON 体外部模型转发；返回 true 表示已处理。 */
  async function tryExternalJson(req: FastifyRequest, reply: FastifyReply, cap: Capability, path: string): Promise<boolean> {
    const body = jsonBody(req);
    if (!body || !extChannels.isExternalValue(body.model, cap)) return false;
    const auto = isAutoModel(body.model, cap) || parseAutoLabel(body.model) === cap;
    const tried = new Set<string>();
    try {
      for (;;) {
        const hit = auto ? extChannels.pickAuto(cap, tried)
          : parseExtModel(body.model) ? extChannels.resolve(body.model, cap)
          : extChannels.resolveAlias(body.model, cap);
        if (!hit) { sendErr(reply, 503, "外部渠道全部失败或冷却中，稍后再试", "api_error", "channel_cooldown"); return true; }
        const key = extModelId(hit.channel.id, hit.model.id);
        tried.add(key);
        let resp: Response;
        let payload: Record<string, unknown> =
          mergeParams(cap==="image" ? {ratio:"9:16",n:1,watermark:false,...hit.model.params} : hit.model.params, { ...body, model: hit.model.id });
        // Agnes 图生图：参考图转 extra_body.image、response_format 挪位、output_format 剔除
        if (cap === "image" && isAgnesLike(hit.channel, hit.model.id))
          payload = adaptAgnesImagePayload(payload);
        else if (cap === "image") delete payload.output_format;
        try {
          resp = await forwardExternal(hit.channel, path,
            { body: JSON.stringify(payload), contentType: "application/json" });
          // 上游报字段不支持：去掉该字段同渠道重试（最多 3 个字段）
          for (let strip = 0; strip < 3 && !resp.ok; strip++) {
            const errText = await resp.clone().text().catch(() => "");
            const field = unsupportedField(errText, payload);
            if (!field) break;
            delete payload[field];
            resp = await forwardExternal(hit.channel, path,
              { body: JSON.stringify(payload), contentType: "application/json" });
          }
        } catch (e) {
          extChannels.markFailure(key);
          if (auto && extChannels.hasAvailable(cap, tried)) continue;
          throw e;
        }
        if (!resp.ok) {
          extChannels.markFailure(key, resp.status);
          if (auto && extChannels.hasAvailable(cap, tried)) { await resp.arrayBuffer().catch(() => {}); continue; }
        } else extChannels.markSuccess(key);
        if (cap === "video" && resp.ok) {
          const data = (await resp.clone().json().catch(() => null)) as JsonObject | null;
          if (data?.id) { data.id = `ext:${hit.channel.id}:${String(data.id)}`; data.model = key; return reply.code(resp.status).send(data), true; }
        }
        await sendUpstream(reply, resp, undefined, cap); return true;
      }
    } catch (e) { const i = errorInfo(e); sendErr(reply, i.status, i.message, i.type, i.code); return true; }
  }
  /** multipart 外部模型转发（edits/videos）：原始字节透传，model 字段值替换为上游 id。 */
  async function tryExternalMultipart(req: FastifyRequest, reply: FastifyReply, cap: Capability, path: string): Promise<boolean> {
    const raw = await readBodyBuffer(req);
    const text = raw.toString("latin1");
    const extHit = /ext:[A-Za-z0-9_-]+:[^\s"'\r\n]+/.exec(text)?.[0];
    const utf8 = raw.toString("utf-8");
    const known = extChannels.models().filter((x) => x.capability === cap)
      .flatMap((x) => x.auto
        ? [`自动轮询·${cap === "image" ? "生图" : cap === "video" ? "生视频" : "聊天"}`]
        : [x.model]).sort((a, b) => b.length - a.length);
    const modelValue = extHit ?? known.find((k) => utf8.includes(k));
    if (!modelValue) { (req as unknown as JsonObject).__rawBody = raw; return false; }
    const auto = isAutoModel(modelValue, cap) || parseAutoLabel(modelValue) === cap;
    const tried = new Set<string>();
    try {
      for (;;) {
        const hit = auto ? extChannels.pickAuto(cap, tried)
          : parseExtModel(modelValue) ? extChannels.resolve(modelValue, cap)
          : extChannels.resolveAlias(modelValue, cap);
        if (!hit) { sendErr(reply, 503, "外部渠道全部失败或冷却中，稍后再试", "api_error", "channel_cooldown"); return true; }
        const key = extModelId(hit.channel.id, hit.model.id);
        tried.add(key);
        let body: Buffer = Buffer.from(utf8.split(modelValue).join(hit.model.id), "utf-8");
        let contentType = String(req.headers["content-type"] ?? "multipart/form-data");
        let fwdPath = path;
        // Agnes 图生图无 multipart edits：文件转 DataURI 进 extra_body.image，改走 generations JSON
        if (cap === "image" && isAgnesLike(hit.channel, hit.model.id)) {
          const parsed = parseMultipart(contentType, raw);
          if (parsed) {
            const payload: Record<string, unknown> = { ...parsed.fields, model: hit.model.id };
            if (typeof payload.n === "string" && /^\d+$/.test(payload.n)) payload.n = Number(payload.n);
            const refs: string[] = [];
            for (const f of parsed.files)
              refs.push(`data:${f.contentType || "image/png"};base64,${Buffer.from(f.data).toString("base64")}`);
            if (refs.length) payload.image = refs;
            body = Buffer.from(JSON.stringify(adaptAgnesImagePayload(payload)), "utf-8");
            contentType = "application/json"; fwdPath = "/images/generations";
          }
        }
        let resp: Response;
        try {
          resp = await forwardExternal(hit.channel, fwdPath, { body, contentType });
        } catch (e) {
          extChannels.markFailure(key);
          if (auto && extChannels.hasAvailable(cap, tried)) continue;
          throw e;
        }
        if (!resp.ok) {
          extChannels.markFailure(key, resp.status);
          if (auto && extChannels.hasAvailable(cap, tried)) { await resp.arrayBuffer().catch(() => {}); continue; }
        } else extChannels.markSuccess(key);
        if (cap === "video" && resp.ok) {
          const data = (await resp.clone().json().catch(() => null)) as JsonObject | null;
          if (data?.id) { data.id = `ext:${hit.channel.id}:${String(data.id)}`; return reply.code(resp.status).send(data), true; }
        }
        await sendUpstream(reply, resp, undefined, cap); return true;
      }
    } catch (e) { const i = errorInfo(e); sendErr(reply, i.status, i.message, i.type, i.code); return true; }
  }

  app.get("/v1/models", { errorHandler: v1ErrorHandler() }, async (req, reply) => {
    if (!(await guardV1(mc, req, reply))) return reply;
    const pool = new ModelPool(mc.dataDir).list(true);
    return { object: "list", data: pool.map((m) => ({
      id: m.id, object: "model", created: 0,
      owned_by: m.channel_name ?? m.source, capability: m.capability,
      source: m.source })) };
  });

  app.get(
    "/v1/models/:model_id",
    { errorHandler: v1ErrorHandler() },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      const modelId = (req.params as { model_id: string }).model_id;
      const extHit = extChannels.models().find((m) => m.id === modelId);
      if (extHit) return { id: extHit.id, object: "model", created: 0, owned_by: extHit.channel_name, capability: extHit.capability };
      const resolved = resolveModel(modelId, "");
      const found = MODELS.find((m) => m.id === resolved);
      if (!found) {
        return sendErr(reply, 404, `模型 ${modelId} 不存在`, "invalid_request_error", "model_not_found", "model");
      }
      return { ...found };
    },
  );

  app.post(
    "/v1/chat/completions",
    { errorHandler: v1ErrorHandler(), bodyLimit: 32 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      if (await tryExternalJson(req, reply, "chat", "/chat/completions")) return reply;
      const body = jsonBody(req);
      if (!body) return sendErr(reply, 400, "请求体必须是 JSON 对象");
      const parsed = chatTurns(body.messages);
      if (!parsed) {
        return sendErr(reply, 400, "messages 必须是非空数组且含 user/assistant/tool 消息", "invalid_request_error", null, "messages");
      }
      const model = resolveModel(body.model);
      const tools = normalizeTools(body.tools, "chat");
      const choice = choiceOf(body, "chat");
      try {
        const { content, calls, prompt } = await runChat(
          mc, parsed.system, parsed.turns, tools, choice, model, "v1-chat",
        );
        const result = {
          model,
          content,
          calls,
          promptForUsage: parsed.system + JSON.stringify(parsed.turns),
        };
        void prompt;
        if (body.stream) {
          sendSse(reply, chatCompletionSseFrames(result));
          return reply;
        }
        return chatCompletionBody(result);
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, info.status, info.message, info.type, info.code);
      }
    },
  );

  app.post(
    "/v1/responses",
    { errorHandler: v1ErrorHandler(), bodyLimit: 32 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      const body = jsonBody(req);
      if (!body) return sendErr(reply, 400, "请求体必须是 JSON 对象");
      if (parseExtModel(body.model)) return sendErr(reply, 400, "外部渠道模型请用 /v1/chat/completions（OpenAI 格式），responses 暂不转发", "invalid_request_error", "external_responses_unsupported", "model");
      const parsed = responsesTurns(body);
      if (!parsed) {
        return sendErr(reply, 400, "input 必须是非空字符串或消息数组", "invalid_request_error", null, "input");
      }
      const model = resolveModel(body.model);
      const tools = normalizeTools(body.tools, "responses");
      const choice = choiceOf(body, "responses");
      try {
        const { content, calls } = await runChat(
          mc, parsed.system, parsed.turns, tools, choice, model, "v1-responses",
        );
        const result = { model, content, calls, system: parsed.system };
        if (body.stream) {
          sendSse(reply, responsesSseFrames(result));
          return reply;
        }
        return responsesBody(result);
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, info.status, info.message, info.type, info.code);
      }
    },
  );

  app.post(
    "/v1/messages",
    { errorHandler: v1ErrorHandler(true), bodyLimit: 32 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply, true))) return reply;
      const body = jsonBody(req);
      if (!body) {
        return reply.code(400).send(anthropicErrorBody(400, "请求体必须是 JSON 对象"));
      }
      if (parseExtModel(body.model)) return reply.code(400).send(anthropicErrorBody(400, "外部渠道模型请用 /v1/chat/completions（OpenAI 格式）"));
      const parsed = anthropicTurns(body);
      if (!parsed) {
        return reply.code(400).send(anthropicErrorBody(400, "messages 必须是非空数组"));
      }
      const model = resolveModel(body.model);
      const tools = normalizeTools(body.tools, "anthropic");
      const choice = choiceOf(body, "anthropic");
      try {
        const { content, calls } = await runChat(
          mc, parsed.system, parsed.turns, tools, choice, model, "v1-messages",
        );
        const result = { model, content, calls, system: parsed.system };
        if (body.stream) {
          sendSse(reply, anthropicSseFrames(result));
          return reply;
        }
        return anthropicMessageBody(result);
      } catch (e) {
        const info = errorInfo(e);
        return reply.code(info.status).send(anthropicErrorBody(info.status, info.message));
      }
    },
  );

  app.post(
    "/v1/images/generations",
    { errorHandler: v1ErrorHandler(), bodyLimit: 32 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      const body = jsonBody(req);
      if (!body) return sendErr(reply, 400, "请求体必须是 JSON 对象");
      if (await tryExternalJson(req, reply, "image", "/images/generations")) return reply;
      const prompt = String(body.prompt ?? "").trim();
      if (!prompt) return sendErr(reply, 400, "prompt 不能为空", "invalid_request_error", null, "prompt");
      const n = clampN(body.n);
      if (n === null) return sendErr(reply, 400, "n 必须是整数", "invalid_request_error", null, "n");
      const model = resolveModel(body.model, "muse-image");
      try {
        // quality/output_format/background/response_format 内核无对应参数，
        // 静默忽略仍回 url（Python 现状照抄）
        const urls = await generateImages(mc, prompt, n, undefined, body.size ?? body.ratio ?? "9:16", model);
        return imagesResponseBody(urls);
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, info.status, info.message, info.type, info.code);
      }
    },
  );

  app.post(
    "/v1/images/edits",
    { errorHandler: v1ErrorHandler(), bodyLimit: MAX_MULTIPART_BYTES },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      if (await tryExternalMultipart(req, reply, "image", "/images/edits")) return reply;
      const form = await formBody(req, reply);
      if (!form) return reply;
      const prompt = String(form.fields.prompt ?? "").trim();
      if (!prompt) return sendErr(reply, 400, "prompt 不能为空", "invalid_request_error", null, "prompt");
      const refs = form.files
        .filter((f) => (f.name === "image" || f.name === "image[]") && f.data.length > 0)
        .map((f) => fileDataUrl(f.filename, f.contentType, f.data));
      if (refs.length === 0) {
        return sendErr(reply, 400, "缺少参考图文件（multipart 文件字段 image 或 image[]）", "invalid_request_error", null, "image");
      }
      const n = clampN(form.fields.n);
      if (n === null) return sendErr(reply, 400, "n 必须是整数", "invalid_request_error", null, "n");
      const model = resolveModel(form.fields.model, "muse-image");
      try {
        const urls = await generateImages(mc, prompt, n, refs, form.fields.size ?? form.fields.ratio ?? "9:16", model);
        return imagesResponseBody(urls);
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, info.status, info.message, info.type, info.code);
      }
    },
  );

  app.post(
    "/v1/videos",
    { errorHandler: v1ErrorHandler(), bodyLimit: MAX_MULTIPART_BYTES },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      const ctype = String(req.headers["content-type"] ?? "").toLowerCase();
      if (ctype.includes("multipart") || ctype.includes("urlencoded")) {
        if (await tryExternalMultipart(req, reply, "video", "/videos")) return reply;
      } else if (await tryExternalJson(req, reply, "video", "/videos")) return reply;
      let prompt = "";
      let model = "muse-video";
      let seconds: unknown = null;
      let size: unknown = null;
      let firstFrame: string | undefined;
      let extraRefs: string[] = [];
      if (
        ctype.startsWith("multipart/form-data") ||
        ctype.startsWith("application/x-www-form-urlencoded")
      ) {
        const form = await formBody(req, reply);
        if (!form) return reply;
        prompt = String(form.fields.prompt ?? "").trim();
        model = resolveModel(form.fields.model, "muse-video");
        seconds = form.fields.seconds ?? null;
        size = form.fields.size ?? null;
        const refs = form.files
          .filter(
            (f) =>
              (f.name === "input_reference" || f.name === "input_reference[]") &&
              f.data.length > 0,
          )
          .map((f) => fileDataUrl(f.filename, f.contentType, f.data));
        if (refs.length > 0) {
          firstFrame = refs[0];
          extraRefs = refs.slice(1);
        }
      } else {
        const body = jsonBody(req);
        if (!body) return sendErr(reply, 400, "请求体必须是 JSON 对象");
        prompt = String(body.prompt ?? "").trim();
        model = resolveModel(body.model, "muse-video");
        seconds = body.seconds ?? null;
        size = body.size ?? null;
        if (typeof body.first_frame === "string" && body.first_frame) {
          firstFrame = body.first_frame;
        }
        if (Array.isArray(body.refs)) {
          extraRefs = body.refs.filter((r): r is string => typeof r === "string");
        }
      }
      if (!prompt) return sendErr(reply, 400, "prompt 不能为空", "invalid_request_error", null, "prompt");
      try {
        const result = await callExecutor(mc, "video", {
          kind: "video",
          source: "v1",
          model,
          prompt,
          seconds,
          size,
          ...(firstFrame ? { firstFrame, first_frame: firstFrame } : {}),
          ...(extraRefs.length ? { refs: extraRefs } : {}),
          ...sizeKwarg(size),
          ...durationKwarg(seconds),
        });
        const task = videoTaskFromKernelResult(result, {
          model,
          seconds,
          size,
          accountId: executorAccountId(result),
        });
        if (!task) {
          return sendErr(reply, 502, "协议内核生视频未返回任务 id 或 URL", "server_error", "kernel_error");
        }
        await registerVideoTask(task);
        return videoObject(task);
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, info.status, info.message, info.type, info.code);
      }
    },
  );

  app.get(
    "/v1/videos/:video_id",
    { errorHandler: v1ErrorHandler() },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      const videoId = (req.params as { video_id: string }).video_id;
      const extVid = /^ext:([A-Za-z0-9_-]+):(.+)$/.exec(videoId);
      if (extVid) {
        const ch = extChannels.list().find((c) => c.id === extVid[1]);
        if (!ch) return sendErr(reply, 404, "外部渠道不存在", "invalid_request_error", "channel_not_found");
        try { const resp = await forwardExternal(ch, `/videos/${encodeURIComponent(extVid[2])}`, { method: "GET" });
          return await sendUpstream(reply, resp, videoId);
        } catch (e) { const i = errorInfo(e); return sendErr(reply, i.status, i.message, i.type, i.code); }
      }
      try {
        const task = await refreshVideoTask(videoId, videoTasks.get(videoId));
        if (!task) {
          return sendErr(reply, 404, `视频任务 ${videoId} 不存在（id 不对，或登记已被清理）`, "invalid_request_error", "video_not_found", "id");
        }
        return videoObject(task);
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, info.status, info.message, info.type, info.code);
      }
    },
  );

  app.get(
    "/v1/videos/:video_id/content",
    { errorHandler: v1ErrorHandler() },
    async (req, reply) => {
      if (!(await guardV1(mc, req, reply))) return reply;
      const videoId = (req.params as { video_id: string }).video_id;
      const extVidC = /^ext:([A-Za-z0-9_-]+):(.+)$/.exec(videoId);
      if (extVidC) {
        const ch = extChannels.list().find((c) => c.id === extVidC[1]);
        if (!ch) return sendErr(reply, 404, "外部渠道不存在", "invalid_request_error", "channel_not_found");
        try { const resp = await forwardExternal(ch, `/videos/${encodeURIComponent(extVidC[2])}/content`, { method: "GET" });
          return await sendUpstream(reply, resp);
        } catch (e) { const i = errorInfo(e); return sendErr(reply, i.status, i.message, i.type, i.code); }
      }
      let task: VideoTask | undefined;
      try {
        task = await refreshVideoTask(videoId, videoTasks.get(videoId));
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, info.status, info.message, info.type, info.code);
      }
      if (!task) {
        return sendErr(reply, 404, `视频任务 ${videoId} 不存在（id 不对，或登记已被清理）`, "invalid_request_error", "video_not_found", "id");
      }
      if (!task.url) {
        return sendErr(reply, 404, `视频任务 ${videoId} 尚无可下载内容（当前状态 ${task.status}）`, "invalid_request_error", "video_content_not_available", "id");
      }
      reply.header(
        "content-disposition",
        `inline; filename="${videoContentFilename(videoId)}"`,
      );
      if (task.url.startsWith("data:")) {
        const decoded = decodeVideoDataUrl(task.url);
        if (!decoded) {
          return sendErr(reply, 502, "登记的视频 data URL 损坏，无法下载", "server_error", "video_content_fetch_failed");
        }
        return reply.type(decoded.mime).send(Buffer.from(decoded.data));
      }
      try {
        const resp = await fetch(task.url, {
          headers: { "user-agent": "muse2api/1.0" },
          signal: AbortSignal.timeout(300_000),
        });
        if (!resp.ok) throw new Error(`上游 HTTP ${resp.status}`);
        let ctype = (resp.headers.get("content-type") ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase();
        if (!ctype || ctype === "application/octet-stream") ctype = "video/mp4";
        const data = Buffer.from(await resp.arrayBuffer());
        return reply.type(ctype).send(data);
      } catch (e) {
        const info = errorInfo(e);
        return sendErr(reply, 502, `下载视频内容失败：${info.message}`, "server_error", "video_content_fetch_failed");
      }
    },
  );
}
