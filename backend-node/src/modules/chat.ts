/**
 * 单聊/群聊会话 CRUD 与发送骨架（对照 console.py + main.py 聊天路由）。
 * 落盘格式兼容：data/chats.json {accounts:{aid:{messages,updated_at}}}、
 * data/groups.json {groups:[...]}、data/group_tasks.json {tasks:[...]}、
 * data/gen_jobs.json {tasks:[...]}、data/sessions.json {"<aid>:<scope>": sid}
 * （清私聊时删 "<aid>:private" 键）。
 * 发送走 ctx.executor（未注入时 mock 标注）；后台 job 形状对齐
 * _start_gen_job / 群任务四模式 parallel/review/relay/commander + conclude。
 * 旧画布接口（/api/canvas/*）按主人定版不移植，本文件不注册。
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
  newId,
  nowSeconds,
  readJsonFile,
  withFileLock,
  writeJsonFile,
  type JsonObject,
  type ModuleContext,
} from "./context.js";

const GROUP_MODES = ["parallel", "review", "relay", "commander"] as const;
type GroupMode = (typeof GROUP_MODES)[number];

function detail(reply: FastifyReply, status: number, message: string): FastifyReply {
  return reply.code(status).send({ detail: message });
}

function chatErrorHandler() {
  return (
    err: Error & { statusCode?: number; code?: string },
    _req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const status =
      err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    let message = err.message || "请求失败";
    if (err.code === "FST_ERR_CTP_INVALID_JSON_BODY") {
      message = "请求体不是合法 JSON";
    }
    return detail(reply, status, message);
  };
}

async function guardChat(
  mc: ModuleContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  if (mc.usingMockExecutor) reply.header("x-muse-executor", "mock");
  const verdict = await authorize(mc, "chat", req, reply);
  if (verdict.ok) return true;
  if (verdict.handled || reply.sent) return false;
  detail(reply, verdict.status, verdict.message || "请先登录工作台");
  return false;
}

function bodyObject(req: FastifyRequest): JsonObject {
  return asObject(req.body) ?? {};
}

function cleanAttachments(body: JsonObject): string[] {
  const raw = Array.isArray(body.attachments) ? body.attachments : [];
  return raw
    .slice(0, 4)
    .filter(
      (u): u is string =>
        typeof u === "string" &&
        u.length <= 3_000_000 &&
        (u.startsWith("data:image/") || u.startsWith("http") || u.startsWith("/media/")),
    );
}

const MEDIA_CMD_RE =
  /^\s*(?:\/(?:生图|图片|image)|(?:生成图片|生图|画一张|画个))\s*[:：]?\s*(.+)$|^\s*(?:\/(?:生视频|视频|video)|(?:生成视频|生视频))\s*[:：]?\s*(.+)$/s;

export function parseMediaCommand(
  text: string,
): { kind: "image" | "video"; prompt: string } | null {
  const stripped = (text ?? "").replace(/^\s*(?:@\S+\s+)+/, "");
  const m = MEDIA_CMD_RE.exec(stripped);
  if (!m) return null;
  if (m[1]) return { kind: "image", prompt: m[1].trim() };
  return { kind: "video", prompt: (m[2] ?? "").trim() };
}

interface GenJob {
  id: string;
  task_id: string;
  kind: string;
  status: string;
  created_at: number;
  finished_at: number | null;
  result: unknown;
  error: string;
  error_detail?: unknown;
  [key: string]: unknown;
}

export async function registerChat(
  app: FastifyInstance,
  mc: ModuleContext,
): Promise<void> {
  const chatsFile = dataFile(mc, "chats.json");
  const groupsFile = dataFile(mc, "groups.json");
  const groupTasksFile = dataFile(mc, "group_tasks.json");
  const genJobsFile = dataFile(mc, "gen_jobs.json");
  const sessionsFile = dataFile(mc, "sessions.json");

  // ---- gen jobs（内存表 + 落盘，重启 running 标记 failed，同 Python）----
  const genJobs = new Map<string, GenJob>();
  {
    const d = await readJsonFile<{ tasks?: GenJob[] }>(genJobsFile, {});
    for (const t of d.tasks ?? []) {
      if (!t?.id) continue;
      if (t.status === "running") {
        t.status = "failed";
        t.error = "服务重启，生成中断，请重试";
        t.finished_at = nowSeconds();
      }
      genJobs.set(t.id, t);
    }
  }
  async function saveGenJobs(): Promise<void> {
    const tasks = [...genJobs.values()]
      .sort((a, b) => a.created_at - b.created_at)
      .slice(-100);
    try {
      await writeJsonFile(genJobsFile, { tasks });
    } catch {
      /* 写盘失败静默，同 Python */
    }
  }
  function startGenJob(
    kind: string,
    run: () => Promise<unknown>,
  ): JsonObject {
    const tid = newId("", 12);
    const job: GenJob = {
      id: tid,
      task_id: tid,
      kind,
      status: "running",
      created_at: nowSeconds(),
      finished_at: null,
      result: null,
      error: "",
    };
    genJobs.set(tid, job);
    void saveGenJobs();
    void (async () => {
      try {
        job.result = await run();
        job.status = "done";
      } catch (e) {
        const info = errorInfo(e);
        job.status = "failed";
        job.error = info.message.slice(0, 300) || "生成失败，请重试";
        const detailObj = asObject(e)?.detail;
        if (detailObj) job.error_detail = detailObj;
      }
      job.finished_at = nowSeconds();
      await saveGenJobs();
    })();
    return {
      ok: true,
      async: true,
      id: tid,
      task_id: tid,
      kind,
      status: "running",
    };
  }

  // ---- 私聊落盘 ----
  async function loadChats(): Promise<Record<string, JsonObject>> {
    const d = await readJsonFile<{ accounts?: Record<string, JsonObject> }>(
      chatsFile,
      { accounts: {} },
    );
    return asObject(d.accounts) ? (d.accounts as Record<string, JsonObject>) : {};
  }
  async function appendPrivate(
    accountId: string,
    msgs: JsonObject[],
  ): Promise<JsonObject> {
    return withFileLock(chatsFile, async () => {
      const chats = await loadChats();
      const cur = chats[accountId] ?? { messages: [] };
      const existing = Array.isArray(cur.messages) ? cur.messages : [];
      cur.messages = [...existing, ...msgs].slice(-200);
      cur.updated_at = nowSeconds();
      chats[accountId] = cur;
      await writeJsonFile(chatsFile, { accounts: chats });
      return cur;
    });
  }
  async function clearPrivate(accountId: string): Promise<void> {
    await withFileLock(chatsFile, async () => {
      const chats = await loadChats();
      delete chats[accountId];
      await writeJsonFile(chatsFile, { accounts: chats });
    });
    // 重置该号协议 session 映射（sessions.json "<aid>:private"）
    await withFileLock(sessionsFile, async () => {
      const sessions = await readJsonFile<Record<string, unknown>>(
        sessionsFile,
        {},
      );
      if (sessions && typeof sessions === "object") {
        delete sessions[`${accountId}:private`];
        try {
          await writeJsonFile(sessionsFile, sessions);
        } catch {
          /* session 文件写失败不拖垮清聊 */
        }
      }
    });
    const reset = (mc.raw.resetSession ?? asObject(mc.raw.executor)?.resetSession) as
      | ((aid: string, scope: string) => unknown)
      | undefined;
    if (typeof reset === "function") {
      try {
        await reset(accountId, "private");
      } catch {
        /* 同 Python：重置失败静默 */
      }
    }
  }

  // ---- 群落盘 ----
  async function loadGroups(): Promise<JsonObject[]> {
    const d = await readJsonFile<{ groups?: JsonObject[] }>(groupsFile, {
      groups: [],
    });
    return Array.isArray(d.groups) ? d.groups : [];
  }
  async function saveGroups(groups: JsonObject[]): Promise<void> {
    await writeJsonFile(groupsFile, { groups });
  }

  // ---- 群任务（内存表 + 落盘，重启 running 标记 failed）----
  const groupTasks = new Map<string, JsonObject>();
  {
    const d = await readJsonFile<{ tasks?: JsonObject[] }>(groupTasksFile, {
      tasks: [],
    });
    for (const t of d.tasks ?? []) {
      if (!t?.id) continue;
      if (t.status === "running") {
        t.status = "failed";
        t.summary = "服务重启，任务中断";
      }
      groupTasks.set(String(t.id), t);
    }
  }
  async function saveGroupTasks(): Promise<void> {
    const tasks = [...groupTasks.values()]
      .sort(
        (a, b) =>
          Number(a.created_at ?? 0) - Number(b.created_at ?? 0),
      )
      .slice(-200);
    try {
      await writeJsonFile(groupTasksFile, { tasks });
    } catch {
      /* 静默 */
    }
  }
  const listGroupTasks = (): JsonObject[] =>
    [...groupTasks.values()].sort(
      (a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0),
    );

  /** 账号存在性：有账号池数据时严格校验；无数据（骨架未接账号池/mock）放行。 */
  async function accountKnown(accountId: string): Promise<boolean> {
    const accounts = await loadAccountsSanitized(mc);
    if (accounts.length === 0) return true;
    return accounts.some((a) => a.id === accountId);
  }

  async function chatViaExecutor(input: {
    accountId?: string | null;
    member?: JsonObject | null;
    messages: { role: string; content: string }[];
    scope: string;
    attachments?: string[];
    source: string;
  }): Promise<{ reply: string; media: JsonObject[]; channel_used: string; fallback: boolean }> {
    const lastUser =
      [...input.messages].reverse().find((m) => m.role === "user")?.content ??
      "";
    const cmd = parseMediaCommand(lastUser);
    if (cmd && input.scope === "private") {
      const result = await callExecutor(mc, cmd.kind, {
        kind: cmd.kind,
        source: input.source,
        prompt: cmd.prompt,
        accountId: input.accountId ?? null,
        scope: input.scope,
        ...(input.attachments?.length ? { refs: input.attachments } : {}),
      });
      const o = asObject(result);
      const media: JsonObject[] = [];
      if (Array.isArray(o?.media)) {
        for (const m of o.media) {
          const mo = asObject(m);
          if (mo?.url) {
            media.push({
              kind: mo.kind ?? cmd.kind,
              url: mo.url,
              mime_type: mo.mime_type ?? "",
              name: mo.name ?? "",
            });
          }
        }
      }
      const url =
        typeof result === "string"
          ? result
          : typeof o?.url === "string"
            ? o.url
            : "";
      if (media.length === 0 && url) {
        media.push({ kind: cmd.kind, url, mime_type: "", name: "" });
      }
      const label = cmd.kind === "image" ? "图片" : "视频";
      return {
        reply: executorText(result) || `已生成${label}`,
        media,
        channel_used: "protocol",
        fallback: false,
      };
    }
    const prompt = input.messages
      .map((m) => m.content)
      .filter(Boolean)
      .join("\n\n");
    const result = await callExecutor(mc, "chat", {
      kind: "chat",
      source: input.source,
      accountId: input.accountId ?? null,
      member: input.member ?? null,
      messages: input.messages,
      prompt,
      scope: input.scope,
      attachments: input.attachments ?? [],
    });
    const o = asObject(result);
    const media = Array.isArray(o?.media)
      ? (o.media as unknown[])
          .map((m) => asObject(m))
          .filter((m): m is JsonObject => !!m && !!m.url)
      : [];
    return {
      reply: executorText(result),
      media,
      channel_used: "protocol",
      fallback: false,
    };
  }

  const memberMessages = (
    name: string,
    role: string,
    history: unknown,
    message: string,
  ): { role: string; content: string }[] => {
    const msgs = [
      { role: "system", content: `你是群成员「${name}」。${role}`.trim() },
    ];
    if (Array.isArray(history)) {
      for (const h of history) {
        const o = asObject(h);
        if (o && typeof o.role === "string") {
          msgs.push({ role: o.role, content: String(o.content ?? "") });
        }
      }
    }
    msgs.push({ role: "user", content: message });
    return msgs;
  };

  // ---------------------------------------------------------- /api/chat*
  app.post(
    "/api/chat",
    { errorHandler: chatErrorHandler(), bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const body = bodyObject(req);
      const members = Array.isArray(body.members) ? body.members : [];
      if (members.length === 0) return detail(reply, 400, "至少选一个成员");
      const message = String(body.message ?? "");
      if (!message.trim()) return detail(reply, 400, "消息为空");
      return startGenJob("chat_group", async () => {
        const replies = await Promise.all(
          members.map(async (m) => {
            const mo = asObject(m) ?? {};
            const name = String(mo.name ?? mo.label ?? "");
            try {
              const r = await chatViaExecutor({
                member: mo,
                messages: memberMessages(
                  name,
                  String(mo.role ?? ""),
                  body.history,
                  message,
                ),
                scope: "group-chat",
                source: "api-chat",
              });
              return { name, reply: r.reply };
            } catch (e) {
              return { name, error: errorInfo(e).message.slice(0, 300) };
            }
          }),
        );
        return { replies };
      });
    },
  );

  app.post(
    "/api/chat/single",
    { errorHandler: chatErrorHandler(), bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const body = bodyObject(req);
      const message = String(body.message ?? "");
      if (!message.trim()) return detail(reply, 400, "消息为空");
      const member = asObject(body.member) ?? {};
      const name = String(member.name ?? member.label ?? "");
      return startGenJob("chat_single", async () => {
        const r = await chatViaExecutor({
          member,
          messages: memberMessages(
            name,
            String(member.role ?? ""),
            body.history,
            message,
          ),
          scope: "single-chat",
          source: "api-chat-single",
        });
        return { name, reply: r.reply };
      });
    },
  );

  // gen job 轮询口（骨架若已注册同路由则跳过，不撞车）
  try {
    app.get(
      "/api/gen/task/:task_id",
      { errorHandler: chatErrorHandler() },
      async (req, reply) => {
        if (!(await guardChat(mc, req, reply))) return reply;
        const tid = (req.params as { task_id: string }).task_id;
        const job = genJobs.get(tid);
        if (!job) return detail(reply, 404, "任务不存在（可能已过期清理）");
        const out: JsonObject = {
          id: tid,
          task_id: tid,
          kind: job.kind,
          status: job.status,
          elapsed_s:
            (job.finished_at ?? nowSeconds()) - job.created_at,
          error: job.error || "",
          error_detail: job.error_detail ?? null,
        };
        if (job.status === "done") out.result = job.result;
        return out;
      },
    );
  } catch (e) {
    app.log.warn({ err: e }, "modules/chat: /api/gen/task 已由骨架注册，跳过");
  }

  // ---------------------------------------------------------- 私聊
  app.get(
    "/api/console/chat/:aid",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const aid = (req.params as { aid: string }).aid;
      const chats = await loadChats();
      return { account_id: aid, ...(chats[aid] ?? { messages: [] }) };
    },
  );

  app.post(
    "/api/console/chat/:aid/clear",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const aid = (req.params as { aid: string }).aid;
      await clearPrivate(aid);
      return { ok: true };
    },
  );

  app.post(
    "/api/console/chat",
    { errorHandler: chatErrorHandler(), bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const body = bodyObject(req);
      const accountId = String(body.account_id ?? "");
      if (!accountId || !(await accountKnown(accountId))) {
        return detail(reply, 404, "账号不存在");
      }
      const message = String(body.message ?? "").trim();
      if (!message) return detail(reply, 400, "消息为空");
      const attachments = cleanAttachments(body);
      const chats = await loadChats();
      const stored = Array.isArray(chats[accountId]?.messages)
        ? (chats[accountId]?.messages as JsonObject[])
        : [];
      const msgs = stored
        .filter(
          (m) =>
            (m.role === "user" || m.role === "assistant") && !m.error,
        )
        .map((m) => ({
          role: String(m.role),
          content: String(m.content ?? ""),
        }));
      msgs.push({ role: "user", content: message });
      // 用户消息先落盘，回复后追加（刷新不丢，同 Python）
      await appendPrivate(accountId, [
        {
          role: "user",
          content: message,
          at: Date.now(),
          media: attachments.map((u) => ({ kind: "image", url: u })),
        },
      ]);
      return startGenJob("console_chat", async () => {
        const r = await chatViaExecutor({
          accountId,
          messages: msgs,
          scope: "private",
          attachments,
          source: "console-chat",
        });
        await appendPrivate(accountId, [
          {
            role: "assistant",
            content: r.reply,
            media: r.media,
            at: Date.now(),
          },
        ]);
        return { account_id: accountId, ...r };
      });
    },
  );

  // ---------------------------------------------------------- 群 CRUD
  app.get(
    "/api/console/groups",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      return { groups: await loadGroups() };
    },
  );

  app.post(
    "/api/console/groups",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const body = bodyObject(req);
      const members = body.members ?? [];
      if (!Array.isArray(members)) return detail(reply, 400, "成员格式不对");
      if (members.length === 0) return detail(reply, 400, "至少选一个成员账号");
      const group: JsonObject = {
        id: newId("", 12),
        name: String(body.name ?? "未命名群").trim() || "未命名群",
        members,
        history: [],
        created_at: nowSeconds(),
      };
      await withFileLock(groupsFile, async () => {
        const groups = await loadGroups();
        groups.push(group);
        await saveGroups(groups);
      });
      return group;
    },
  );

  app.put(
    "/api/console/groups/:gid",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const gid = (req.params as { gid: string }).gid;
      const body = bodyObject(req);
      let updated: JsonObject | null = null;
      let badMembers = false;
      await withFileLock(groupsFile, async () => {
        const groups = await loadGroups();
        for (const g of groups) {
          if (g.id !== gid) continue;
          if (body.name) {
            g.name = String(body.name).trim() || g.name || "未命名群";
          }
          if (body.members !== undefined && body.members !== null) {
            if (!Array.isArray(body.members) || body.members.length === 0) {
              badMembers = true;
              return;
            }
            g.members = body.members;
          }
          if (body.history !== undefined && body.history !== null) {
            g.history = Array.isArray(body.history) ? body.history : [];
          }
          updated = g;
          await saveGroups(groups);
          return;
        }
      });
      if (badMembers) return detail(reply, 400, "至少留一个成员账号");
      if (!updated) return detail(reply, 404, "群不存在");
      return updated;
    },
  );

  app.delete(
    "/api/console/groups/:gid",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const gid = (req.params as { gid: string }).gid;
      let removed = false;
      await withFileLock(groupsFile, async () => {
        const groups = await loadGroups();
        const kept = groups.filter((g) => g.id !== gid);
        removed = kept.length !== groups.length;
        if (removed) await saveGroups(kept);
      });
      if (!removed) return detail(reply, 404, "群不存在");
      return { ok: true };
    },
  );

  app.post(
    "/api/console/groups/:gid/clear",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const gid = (req.params as { gid: string }).gid;
      let found = false;
      await withFileLock(groupsFile, async () => {
        const groups = await loadGroups();
        const group = groups.find((g) => g.id === gid);
        if (!group) return;
        found = true;
        group.history = [];
        await saveGroups(groups);
      });
      if (!found) return detail(reply, 404, "群不存在");
      let cleared = 0;
      for (const [tid, t] of [...groupTasks.entries()]) {
        if (t.group_id === gid) {
          groupTasks.delete(tid);
          cleared++;
        }
      }
      await saveGroupTasks();
      return { ok: true, cleared_tasks: cleared };
    },
  );

  // ---------------------------------------------------------- 群任务
  const mentioned = (message: string, members: JsonObject[]): JsonObject[] => {
    const hit = members.filter(
      (m) =>
        message.includes(`@${String(m.label ?? "")}`) ||
        message.includes(`@${String(m.account_id ?? "")}`),
    );
    return hit.length > 0 ? hit : members;
  };

  async function memberReply(
    member: JsonObject,
    history: { role: string; content: string }[],
    message: string,
    kind: string,
    scope: string,
    attachments: string[],
  ): Promise<JsonObject> {
    const t0 = Date.now();
    const base: JsonObject = {
      account_id: member.account_id ?? null,
      label: member.label ?? null,
      role_label: String(member.role ?? "").trim(),
      kind,
      at: nowSeconds(),
    };
    try {
      const msgs = [
        {
          role: "system",
          content:
            `你是群成员「${String(member.label ?? "")}」。${String(member.role ?? "")}`.trim(),
        },
        ...history,
        { role: "user", content: message },
      ];
      const r = await chatViaExecutor({
        accountId:
          typeof member.account_id === "string" ? member.account_id : null,
        member,
        messages: msgs,
        scope,
        attachments,
        source: "console-group-task",
      });
      return {
        ...base,
        status: "done",
        reply: r.reply,
        media: r.media,
        channel_used: r.channel_used,
        fallback: r.fallback,
        elapsed_s: Math.round((Date.now() - t0) / 100) / 10,
      };
    } catch (e) {
      return {
        ...base,
        status: "failed",
        error: errorInfo(e).message.slice(0, 300),
        elapsed_s: Math.round((Date.now() - t0) / 100) / 10,
      };
    }
  }

  app.post(
    "/api/console/groups/:gid/task",
    { errorHandler: chatErrorHandler(), bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const gid = (req.params as { gid: string }).gid;
      const groups = await loadGroups();
      const group = groups.find((g) => g.id === gid);
      if (!group) return detail(reply, 404, "群不存在");
      const body = bodyObject(req);
      const kind = body.kind === "conclude" ? "conclude" : "";
      let message = String(body.message ?? "").trim();
      if (kind === "conclude" && !message) message = "沉淀本轮结论";
      if (!message) return detail(reply, 400, "任务内容为空");
      const mode: GroupMode = GROUP_MODES.includes(body.mode as GroupMode)
        ? (body.mode as GroupMode)
        : "parallel";
      const relayLimit = Math.max(
        1,
        Math.min(3, Math.trunc(Number(body.relay_limit) || 2)),
      );
      const attachments = cleanAttachments(body);
      const members = (Array.isArray(group.members)
        ? group.members
        : []
      ).map((m) => asObject(m) ?? {});
      const targets = mentioned(message, members);
      const task: JsonObject = {
        id: newId("", 12),
        group_id: group.id,
        group_name: group.name,
        mode,
        kind,
        relay_limit: mode === "relay" ? relayLimit : null,
        channel: "protocol",
        message,
        status: "running",
        created_at: nowSeconds(),
        finished_at: null,
        replies: [],
        summary: "",
        attachments: attachments.map((u) => ({ kind: "image", url: u })),
      };
      groupTasks.set(String(task.id), task);
      await saveGroupTasks();

      const scope = `group:${String(group.id)}`;
      const history: { role: string; content: string }[] = [];
      const groupHistory = Array.isArray(group.history)
        ? group.history.slice(-10)
        : [];
      for (const h of groupHistory) {
        const ho = asObject(h);
        if (!ho) continue;
        history.push({ role: "user", content: String(ho.message ?? "") });
        if (Array.isArray(ho.replies)) {
          for (const r of ho.replies) {
            const ro = asObject(r);
            if (ro?.reply) {
              history.push({
                role: "assistant",
                content: `【${String(ro.label ?? "")}】${String(ro.reply)}`,
              });
            }
          }
        }
      }
      const replies = task.replies as JsonObject[];
      const doneCount = (rs: JsonObject[]): number =>
        rs.filter((r) => r.status === "done").length;

      void (async () => {
        let taskStatus = "failed";
        try {
          if (kind === "conclude") {
            const sourceId = String(body.source_task_id ?? "");
            const src =
              (sourceId ? groupTasks.get(sourceId) : undefined) ??
              listGroupTasks().find(
                (t) =>
                  t.group_id === group.id &&
                  t.id !== task.id &&
                  Array.isArray(t.replies) &&
                  t.replies.length > 0 &&
                  t.kind !== "conclude",
              );
            const commander = targets[0];
            if (!commander) throw new Error("群里没有成员，无法沉淀结论");
            if (!src) throw new Error("还没有可沉淀的本轮回复，先发一轮任务");
            const srcReplies = Array.isArray(src.replies) ? src.replies : [];
            const text = srcReplies
              .map((r) => {
                const ro = asObject(r) ?? {};
                return `【${String(ro.label ?? "")}】${String(ro.reply || `失败：${String(ro.error ?? "")}`).slice(0, 2000)}`;
              })
              .join("\n\n");
            const r = await memberReply(
              commander,
              [],
              `你是本群指挥官，请把下面这一轮讨论沉淀成结论。\n本轮话题：${String(src.message ?? "")}\n\n各成员回复：\n${text}\n\n输出格式：先一行「结论：…」，再列关键依据（注明是谁的观点），最后列分歧与待办。只汇总已有内容，不要引入新观点。`,
              "conclusion",
              scope,
              [],
            );
            task.replies = [r];
            task.summary =
              r.status === "done"
                ? `已沉淀本轮结论（${String(commander.label ?? "")} 汇总）`
                : "沉淀结论失败";
          } else if (mode === "review" && targets.length > 0) {
            const chain: JsonObject[] = [];
            for (let i = 0; i < targets.length; i++) {
              const member = targets[i] as JsonObject;
              const prompt =
                i === 0
                  ? `评审流任务（你是第一棒，先给出你的方案）：${message}`
                  : `评审流任务（你是第 ${i + 1} 棒）：${message}\n\n前面成员的回复：\n${chain
                      .map(
                        (r) =>
                          `【${String(r.label ?? "")}】${String(r.reply || `失败：${String(r.error ?? "")}`)}`,
                      )
                      .join("\n\n")}\n\n请评审上面的方案：指出问题与遗漏，然后给出你改进后的完整版本，不要只重复前文。`;
              const r = await memberReply(
                member, history, prompt, "review", scope, attachments,
              );
              r.hop = i + 1;
              chain.push(r);
              task.replies = [...chain];
              await saveGroupTasks();
            }
            task.summary = `评审流 ${doneCount(chain)}/${chain.length} 完成，最后一棒为改进版`;
          } else if (mode === "relay" && targets.length > 0) {
            let current = [...targets];
            let hops = 0;
            while (current.length > 0 && hops <= relayLimit) {
              const prompt =
                hops === 0
                  ? message
                  : `接力任务（第 ${hops} 跳，上一跳在回复里 @ 了你）：${message}\n\n到目前为止的讨论：\n${replies
                      .map(
                        (r) =>
                          `【${String(r.label ?? "")}】${String(r.reply || `失败：${String(r.error ?? "")}`)}`,
                      )
                      .join("\n\n")}\n\n请接着往下推进；如果需要某位成员继续，在回复里写 @成员名 点名（成员：${members.map((m) => String(m.label ?? "")).join("、")}），不需要就不要 @ 任何人。`;
              const rs = await Promise.all(
                current.map((m) =>
                  memberReply(m, history, prompt, "relay", scope, attachments),
                ),
              );
              for (const r of rs) r.hop = hops;
              replies.push(...rs);
              await saveGroupTasks();
              hops++;
              if (hops > relayLimit) break;
              const just = new Set(rs.map((r) => r.account_id));
              const next: JsonObject[] = [];
              for (const r of rs) {
                if (r.status !== "done") continue;
                for (const m of members) {
                  if (just.has(m.account_id)) continue;
                  const text = String(r.reply ?? "");
                  if (
                    text.includes(`@${String(m.label ?? "")}`) ||
                    text.includes(`@${String(m.account_id ?? "")}`)
                  ) {
                    if (!next.includes(m)) next.push(m);
                  }
                }
              }
              current = next;
            }
            task.summary = `A2A 接力 ${hops - 1} 跳，${doneCount(replies)}/${replies.length} 完成`;
          } else if (mode === "commander" && targets.length > 0) {
            const commander = targets[0] as JsonObject;
            const workers = targets.slice(1);
            if (workers.length === 0) {
              const r = await memberReply(
                commander, history, message, "commander", scope, attachments,
              );
              task.replies = [r];
              task.summary = `指挥官 ${String(commander.label ?? "")} 直接作答`;
            } else {
              const plan = await memberReply(
                commander,
                history,
                `指挥官任务：${message}\n先拆解并给每位成员分工，成员：${JSON.stringify(workers.map((w) => w.label))}`,
                "commander",
                scope,
                attachments,
              );
              replies.push(plan);
              await saveGroupTasks();
              const rs = await Promise.all(
                workers.map((w) =>
                  memberReply(
                    w,
                    history,
                    `总任务：${message}\n指挥官分工：${String(plan.reply || plan.error || "")}\n只完成分给你的部分并汇报结果。`,
                    "commander",
                    scope,
                    attachments,
                  ),
                ),
              );
              replies.push(...rs);
              await saveGroupTasks();
              const done = rs.filter((r) => r.status === "done");
              if (done.length > 0) {
                const report = done
                  .map(
                    (r) =>
                      `【${String(r.label ?? "")}】${String(r.reply ?? "").slice(0, 2000)}`,
                  )
                  .join("\n\n");
                const final = await memberReply(
                  commander,
                  history,
                  `你是指挥官。总任务：${message}\n\n成员汇报：\n${report}\n\n请汇总成最终结论：先给结论，再列关键依据与待办，不要复述分工过程。`,
                  "conclusion",
                  scope,
                  [],
                );
                replies.push(final);
              }
              task.summary = `指挥官 ${String(commander.label ?? "")} 派活，${doneCount(replies)}/${replies.length} 完成`;
            }
          } else {
            const rs = await Promise.all(
              targets.map((m) =>
                memberReply(m, history, message, "", scope, attachments),
              ),
            );
            task.replies = rs;
            task.summary = `并行 ${doneCount(rs)}/${rs.length} 完成`;
          }
          taskStatus = "done";
        } catch (e) {
          taskStatus = "failed";
          task.summary = errorInfo(e).message.slice(0, 300);
        }
        // history 先落盘再标 done，避免前端轮询到 done 时话题还没进上下文
        if (kind !== "conclude") {
          const finalReplies = (
            Array.isArray(task.replies) ? task.replies : []
          ) as JsonObject[];
          await withFileLock(groupsFile, async () => {
            const all = await loadGroups();
            const g = all.find((x) => x.id === group.id);
            if (!g) return;
            const hist = Array.isArray(g.history) ? g.history : [];
            hist.push({
              message,
              mode,
              task_id: task.id,
              at: task.created_at,
              replies: finalReplies
                .filter((r) => r.status === "done")
                .map((r) => ({
                  label: r.label,
                  reply: String(r.reply ?? "").slice(0, 2000),
                })),
            });
            g.history = hist.slice(-50);
            await saveGroups(all);
          });
        }
        task.status = taskStatus;
        task.finished_at = nowSeconds();
        await saveGroupTasks();
      })();

      return task;
    },
  );

  app.get(
    "/api/console/tasks",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      return { tasks: listGroupTasks() };
    },
  );

  app.get(
    "/api/console/tasks/:tid",
    { errorHandler: chatErrorHandler() },
    async (req, reply) => {
      if (!(await guardChat(mc, req, reply))) return reply;
      const tid = (req.params as { tid: string }).tid;
      const task = groupTasks.get(tid);
      if (!task) return detail(reply, 404, "任务不存在");
      return task;
    },
  );
}
