/**
 * C 路业务模块汇总注册。骨架路动态 import 本文件并调用：
 *   export async function registerModules(app, ctx)
 * ctx 形状见 context.ts（config/store/auth/executor 全部防御性读取）。
 *
 * 注册面：
 * - v1.ts     /v1/models[/:id]、/v1/chat/completions(SSE)、/v1/responses、
 *             /v1/messages、/v1/images/generations、/v1/images/edits、
 *             /v1/videos[/:id[/content]]
 * - chat.ts   /api/chat[/single]、/api/gen/task/:id（骨架已注册则跳过）、
 *             /api/console/chat[/:aid/clear]、/api/console/groups CRUD、
 *             /api/console/groups/:gid/{clear,task}、/api/console/tasks[/:tid]
 * - canvas.ts 无限画布同源代理（/create /canvas /assets /api/storage
 *             /api/channels /events WS 等）+ 渠道预置函数
 * - mcp.ts    POST /mcp（保留账号/生成 6 工具）
 * 旧画布已删除：不注册 /api/canvas/*、/canvas.html，MCP 不含 canvas_*。
 * 全部路由带鉴权（ctx.auth 若提供以它为准，见 context.authorize）。
 */
import type { FastifyInstance } from "fastify";
import { registerCanvas } from "./canvas.js";
import { registerChat } from "./chat.js";
import { resolveContext, type ModuleContext } from "./context.js";
import { registerMcp } from "./mcp.js";
import { registerV1 } from "./v1.js";

export {
  createMockExecutor,
  resolveContext,
  type Executor,
  type ExecutorInput,
  type ModuleContext,
} from "./context.js";
export {
  CANVAS_CHANNEL_MODELS,
  CANVAS_WS_PATHS,
  canvasChannelBaseUrl,
  ensureCanvasChannel,
  canvasProxyRoutes,
  installCanvasChannelPresetHook,
  startCanvasChannelPreset,
  injectCanvasTheme,
  mergeCanvasChannels,
  presetCanvasChannels,
} from "./canvas.js";
export { MCP_TOOLS, REMOVED_OLD_CANVAS_TOOLS } from "./mcp.js";
export { parseMediaCommand } from "./chat.js";

export interface RegisterModulesResult {
  dataDir: string;
  canvasUpstream: string;
  usingMockExecutor: boolean;
  context: ModuleContext;
}

/**
 * 注册原始 body 解析器：multipart/urlencoded/未知类型按 Buffer 交给
 * 模块手写解析（同 Python 手写 multipart 口径，零新依赖）。
 * 骨架已注册同类解析器时跳过，不撞车；application/json 不动，
 * 骨架与本模块 JSON 路由共用默认解析。
 */
function addRawBodyParsers(app: FastifyInstance): void {
  const parsers: { type: string; limit: number }[] = [
    { type: "multipart/form-data", limit: 64 * 1024 * 1024 },
    { type: "application/x-www-form-urlencoded", limit: 64 * 1024 * 1024 },
    // 画布代理转发未知 content-type（如 octet-stream 上传）不 415
    { type: "*", limit: 256 * 1024 * 1024 },
  ];
  for (const { type, limit } of parsers) {
    if (app.hasContentTypeParser(type)) continue;
    try {
      app.addContentTypeParser(
        type,
        { parseAs: "buffer", bodyLimit: limit },
        (_req, body, done) => done(null, body),
      );
    } catch (e) {
      app.log.warn(
        { err: e, contentType: type },
        "modules: content-type 解析器已存在，跳过",
      );
    }
  }
}

export async function registerModules(
  app: FastifyInstance,
  ctx: unknown = {},
): Promise<RegisterModulesResult> {
  const mc = resolveContext(ctx);
  if (mc.usingMockExecutor) {
    app.log.warn(
      "modules: 未注入 ctx.executor，生成/聊天走 mock executor（响应标注 [mock]）",
    );
  }
  addRawBodyParsers(app);
  await registerV1(app, mc);
  await registerChat(app, mc);
  await registerCanvas(app, mc);
  await registerMcp(app, mc);
  return {
    dataDir: mc.dataDir,
    canvasUpstream: mc.canvasUpstream,
    usingMockExecutor: mc.usingMockExecutor,
    context: mc,
  };
}

export default registerModules;
