/**
 * MCP JSON-RPC 2.0 单端点 POST /mcp（对照 mcp_bridge.py）。
 * 主人定版：旧画布删除——只保留账号/生成类 6 工具；原 12 个
 * canvas_* 工具操作旧画布 data/canvas.json，全部不移植（见
 * REMOVED_OLD_CANVAS_TOOLS）。无限画布自身 MCP 走画布上游
 * （18611 备用通道），不在本端点重复实现，不混。
 * 执行走 ctx.executor（chat/image/video/accountsList/quotaOverview/
 * protocolSessions/callTool）；未注入时 mock 标注，账号类优先读
 * data/accounts.json 脱敏真数据。鉴权：管理密钥仅 Bearer（同 Python）。
 */
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import {
  asObject,
  authorize,
  callExecutor,
  dataFile,
  errorInfo,
  executorText,
  loadAccountsSanitized,
  readJsonFile,
  type JsonObject,
  type ModuleContext,
} from "./context.js";

function tool(
  name: string,
  description: string,
  props: JsonObject = {},
  required: string[] = [],
): JsonObject {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: props, required },
  };
}

export const MCP_TOOLS: JsonObject[] = [
  tool("accounts_list", "列出账号池（脱敏：标签/可用/额度/代理出口）"),
  tool("quota_overview", "额度总览：可用账号数与各账号额度"),
  tool(
    "chat",
    "用指定或轮转账号协议直连对话",
    { message: { type: "string" }, account_id: { type: "string" } },
    ["message"],
  ),
  tool(
    "protocol_sessions",
    "指定账号的旁聊会话列表",
    { account_id: { type: "string" } },
    ["account_id"],
  ),
  tool(
    "image_generate",
    "协议生图，返回 data URL",
    {
      prompt: { type: "string" },
      refs: { type: "array" },
      account_id: { type: "string" },
    },
    ["prompt"],
  ),
  tool(
    "video_generate",
    "生视频：默认协议账号池；model=agnes-video-2.5-flash 走 Agnes 通道（720P/4-12秒/参考图最多5张）",
    {
      prompt: { type: "string" },
      first_frame: { type: "string" },
      refs: { type: "array" },
      account_id: { type: "string" },
      model: { type: "string" },
      ratio: { type: "string" },
      dur: { type: "number" },
    },
    ["prompt"],
  ),
];

/** 已删除的旧画布 MCP 工具 12 个（操作 data/canvas.json，随旧画布下线）。 */
export const REMOVED_OLD_CANVAS_TOOLS = [
  "canvas_get",
  "canvas_workflow_get",
  "canvas_node_create",
  "canvas_node_update",
  "canvas_node_delete",
  "canvas_connect",
  "canvas_disconnect",
  "canvas_config_batch",
  "canvas_arrange",
  "canvas_generate",
  "canvas_result_get",
  "canvas_workflow_put",
] as const;
// 注：Python TOOLS 实数 18 个 = 保留 6 + 上列旧画布 12（迁移文档
// §1.4 写的 19 与代码差 1，以代码为准）。

const TOOL_NAMES = new Set(MCP_TOOLS.map((t) => String(t.name)));

async function callTool(
  mc: ModuleContext,
  name: string,
  args: JsonObject,
): Promise<unknown> {
  if (REMOVED_OLD_CANVAS_TOOLS.includes(name as never)) {
    throw new Error(
      `工具 ${name} 已随旧画布删除（无限画布请用画布上游 MCP 通道）`,
    );
  }
  if (!TOOL_NAMES.has(name)) {
    throw new Error(`未知工具 ${name}`);
  }
  // executor 通用 callTool 兜底优先（骨架可整包接管工具执行）
  if (
    typeof mc.executor.callTool === "function" &&
    !mc.usingMockExecutor
  ) {
    return await mc.executor.callTool(name, args);
  }

  switch (name) {
    case "accounts_list": {
      if (typeof mc.executor.accountsList === "function" && !mc.usingMockExecutor) {
        return await callExecutor(mc, "accountsList", {
          kind: "accounts_list",
          source: "mcp",
        });
      }
      const accounts = await loadAccountsSanitized(mc);
      if (accounts.length > 0) return { accounts };
      return await callExecutor(mc, "accountsList", {
        kind: "accounts_list",
        source: "mcp",
      });
    }
    case "quota_overview": {
      if (typeof mc.executor.quotaOverview === "function" && !mc.usingMockExecutor) {
        return await callExecutor(mc, "quotaOverview", {
          kind: "quota_overview",
          source: "mcp",
        });
      }
      const accounts = await loadAccountsSanitized(mc);
      if (accounts.length > 0) {
        const now = Math.floor(Date.now() / 1000);
        return {
          total: accounts.length,
          usable: accounts.filter(
            (a) => a.enabled !== false && a.ok !== false,
          ).length,
          cooling: accounts
            .filter(
              (a) =>
                typeof a.video_cooldown_until === "number" &&
                (a.video_cooldown_until as number) > now,
            )
            .map((a) => a.id),
          accounts: accounts.map((a) => ({
            id: a.id,
            label: a.label,
            quota: a.quota ?? null,
            video_cooldown_until: a.video_cooldown_until ?? null,
            video_cooldown_reason: a.video_cooldown_reason ?? null,
            ok: a.ok ?? null,
          })),
        };
      }
      return await callExecutor(mc, "quotaOverview", {
        kind: "quota_overview",
        source: "mcp",
      });
    }
    case "chat": {
      const message = String(args.message ?? "");
      if (!message.trim()) throw new Error("message 不能为空");
      const result = await callExecutor(mc, "chat", {
        kind: "chat",
        source: "mcp",
        accountId: typeof args.account_id === "string" ? args.account_id : null,
        message,
        messages: [{ role: "user", content: message }],
        prompt: message,
        scope: "mcp",
      });
      const o = asObject(result);
      return {
        account_id:
          (typeof o?.account_id === "string" && o.account_id) ||
          (typeof args.account_id === "string" ? args.account_id : null),
        reply: executorText(result),
        ...(mc.usingMockExecutor ? { mock: true } : {}),
      };
    }
    case "protocol_sessions": {
      const accountId = String(args.account_id ?? "");
      if (!accountId) throw new Error("account_id 不能为空");
      if (
        typeof mc.executor.protocolSessions === "function" &&
        !mc.usingMockExecutor
      ) {
        return await callExecutor(mc, "protocolSessions", {
          kind: "protocol_sessions",
          source: "mcp",
          accountId,
        });
      }
      // 兜底读 sessions.json 落盘映射（格式 "<aid>:<scope>": sid）
      const sessions = await readJsonFile<Record<string, unknown>>(
        dataFile(mc, "sessions.json"),
        {},
      );
      const prefix = `${accountId}:`;
      const list = Object.entries(sessions ?? {})
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({
          scope: k.slice(prefix.length),
          session_id: v,
        }));
      if (list.length > 0) return { account_id: accountId, sessions: list };
      return await callExecutor(mc, "protocolSessions", {
        kind: "protocol_sessions",
        source: "mcp",
        accountId,
      });
    }
    case "image_generate": {
      const prompt = String(args.prompt ?? "");
      if (!prompt.trim()) throw new Error("prompt 不能为空");
      return await callExecutor(mc, "image", {
        kind: "image",
        source: "mcp",
        prompt,
        refs: Array.isArray(args.refs) ? args.refs : undefined,
        accountId: typeof args.account_id === "string" ? args.account_id : null,
      });
    }
    case "video_generate": {
      const prompt = String(args.prompt ?? "");
      if (!prompt.trim()) throw new Error("prompt 不能为空");
      return await callExecutor(mc, "video", {
        kind: "video",
        source: "mcp",
        prompt,
        firstFrame:
          typeof args.first_frame === "string" ? args.first_frame : undefined,
        first_frame:
          typeof args.first_frame === "string" ? args.first_frame : undefined,
        refs: Array.isArray(args.refs) ? args.refs : undefined,
        accountId: typeof args.account_id === "string" ? args.account_id : null,
        model: typeof args.model === "string" ? args.model : undefined,
        ratio: typeof args.ratio === "string" ? args.ratio : undefined,
        dur: typeof args.dur === "number" ? args.dur : undefined,
        duration: typeof args.dur === "number" ? args.dur : undefined,
      });
    }
    default:
      throw new Error(`未知工具 ${name}`);
  }
}

export async function registerMcp(
  app: FastifyInstance,
  mc: ModuleContext,
): Promise<void> {
  app.post(
    "/mcp",
    {
      bodyLimit: 32 * 1024 * 1024,
      errorHandler: (
        err: Error & { statusCode?: number },
        _req: FastifyRequest,
        reply: FastifyReply,
      ) => {
        const status =
          err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
        return reply.code(status).send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err.message || "parse error" },
        });
      },
    },
    async (req, reply) => {
      if (mc.usingMockExecutor) reply.header("x-muse-executor", "mock");
      const verdict = await authorize(mc, "mcp", req, reply);
      if (!verdict.ok) {
        if (verdict.handled || reply.sent) return reply;
        return reply.code(401).send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "unauthorized" },
        });
      }
      const body = asObject(req.body) ?? {};
      const rid = body.id ?? null;
      const method = String(body.method ?? "");
      const params = asObject(body.params) ?? {};
      try {
        let result: unknown;
        if (method === "initialize") {
          result = {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "muse2api-mcp", version: "1.0" },
          };
        } else if (method === "tools/list") {
          result = { tools: MCP_TOOLS };
        } else if (method === "tools/call") {
          const out = await callTool(
            mc,
            String(params.name ?? ""),
            asObject(params.arguments) ?? {},
          );
          result = {
            content: [
              { type: "text", text: JSON.stringify(out) },
            ],
          };
        } else if (method === "ping") {
          result = {};
        } else if (method.startsWith("notifications/")) {
          return reply.code(202).send();
        } else {
          return reply.send({
            jsonrpc: "2.0",
            id: rid,
            error: {
              code: -32601,
              message: `method not found: ${method}`,
            },
          });
        }
        return { jsonrpc: "2.0", id: rid, result };
      } catch (e) {
        const info = errorInfo(e);
        return {
          jsonrpc: "2.0",
          id: rid,
          result: {
            content: [{ type: "text", text: info.message.slice(0, 500) }],
            isError: true,
          },
        };
      }
    },
  );
}
