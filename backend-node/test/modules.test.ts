/**
 * C 路业务模块测试：fastify inject + mock executor。
 * 覆盖 v1 三模型链路、edits multipart、videos 落盘恢复、chat CRUD、
 * canvas 无上游 502 / 有上游代理改写、mcp 工具列表、旧画布已删除。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import {
  MCP_TOOLS,
  REMOVED_OLD_CANVAS_TOOLS,
  ensureCanvasChannel,
  mergeCanvasChannels,
  registerModules,
  resolveContext,
} from "../src/modules/index.js";

const ADMIN_KEY = "test-admin-key";
const AUTH = { authorization: `Bearer ${ADMIN_KEY}` };

interface Harness {
  app: FastifyInstance;
  dataDir: string;
  calls: { kind: string; input: Record<string, unknown> }[];
  cleanup: () => Promise<void>;
}

async function buildHarness(
  ctxOverrides: Record<string, unknown> = {},
  executorOverrides: Record<string, unknown> = {},
): Promise<Harness> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "muse-modules-"));
  const calls: Harness["calls"] = [];
  const executor = {
    async chat(input: Record<string, unknown>) {
      calls.push({ kind: "chat", input });
      return { reply: `executor 回复：${String(input.prompt ?? "").slice(-40)}`, account_id: "acct-1" };
    },
    async image(input: Record<string, unknown>) {
      calls.push({ kind: "image", input });
      return { url: "https://example.invalid/gen.png", account_id: "acct-1" };
    },
    async video(input: Record<string, unknown>) {
      calls.push({ kind: "video", input });
      return {
        url: `data:video/mp4;base64,${Buffer.from("FAKE-MP4-BYTES").toString("base64")}`,
        account_id: "acct-1",
      };
    },
    ...executorOverrides,
  };
  const app = Fastify({ logger: false });
  const { config: configOverrides, ...restOverrides } = ctxOverrides as {
    config?: Record<string, unknown>;
  } & Record<string, unknown>;
  await registerModules(app, {
    config: {
      dataDir,
      adminKey: ADMIN_KEY,
      canvasUpstream: "http://127.0.0.1:1",
      port: 18610,
      ...configOverrides,
    },
    executor,
    ...restOverrides,
  });
  await app.ready();
  return {
    app,
    dataDir,
    calls,
    cleanup: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function multipart(
  fields: Record<string, string>,
  files: { name: string; filename: string; contentType: string; data: Buffer }[],
): { payload: Buffer; contentType: string } {
  const boundary = "----muse-test-boundary-42";
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
      ),
      f.data,
      Buffer.from("\r\n"),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);

async function pollUntil<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() - start > timeoutMs) throw new Error("poll 超时");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("v1 models + 鉴权 + 别名/404 形状", async () => {
  const h = await buildHarness();
  try {
    const noAuth = await h.app.inject({ method: "GET", url: "/v1/models" });
    assert.equal(noAuth.statusCode, 401);
    assert.equal(noAuth.json().error.code, "invalid_api_key");

    const list = await h.app.inject({
      method: "GET",
      url: "/v1/models",
      headers: AUTH,
    });
    assert.equal(list.statusCode, 200);
    const ids = list.json().data.map((m: { id: string }) => m.id);
    assert.deepEqual(ids.slice(0, 3), ["muse-spark", "muse-image", "muse-video"]);

    const alias = await h.app.inject({
      method: "GET",
      url: "/v1/models/gpt-4o",
      headers: { "x-api-key": ADMIN_KEY },
    });
    assert.equal(alias.statusCode, 200);
    assert.equal(alias.json().id, "muse-spark");

    const missing = await h.app.inject({
      method: "GET",
      url: "/v1/models/nope",
      headers: AUTH,
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, "model_not_found");
    assert.equal(missing.json().error.param, "model");
  } finally {
    await h.cleanup();
  }
});

test("v1 chat/completions 非流式 + SSE 流式", async () => {
  const h = await buildHarness();
  try {
    const res = await h.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: AUTH,
      payload: {
        model: "muse-spark",
        messages: [
          { role: "system", content: "你是助手" },
          { role: "user", content: "你好" },
        ],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.object, "chat.completion");
    assert.match(body.choices[0].message.content, /executor 回复/);
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.ok(body.usage.total_tokens > 0);

    const bad = await h.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: AUTH,
      payload: { model: "muse-spark", messages: [] },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.param, "messages");

    const sse = await h.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: AUTH,
      payload: {
        model: "muse-spark",
        stream: true,
        messages: [{ role: "user", content: "流式你好" }],
      },
    });
    assert.equal(sse.statusCode, 200);
    assert.match(String(sse.headers["content-type"]), /text\/event-stream/);
    assert.match(sse.body, /chat\.completion\.chunk/);
    assert.match(sse.body, /data: \[DONE\]/);
  } finally {
    await h.cleanup();
  }
});

test("v1 images generations + edits multipart", async () => {
  const h = await buildHarness();
  try {
    const gen = await h.app.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: AUTH,
      payload: { model: "muse-image", prompt: "一只猫", n: 2, size: "1024x1024" },
    });
    assert.equal(gen.statusCode, 200);
    assert.equal(gen.json().data.length, 2);
    assert.equal(h.calls.filter((c) => c.kind === "image").length, 2);
    assert.equal(h.calls[0]?.input.size, "1024x1024");

    const empty = await h.app.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: AUTH,
      payload: { prompt: "  " },
    });
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error.param, "prompt");

    const form = multipart(
      { model: "muse-image", prompt: "把猫变蓝", n: "1" },
      [
        { name: "image", filename: "cat.png", contentType: "image/png", data: PNG_BYTES },
        { name: "image[]", filename: "dog.png", contentType: "image/png", data: PNG_BYTES },
      ],
    );
    const edit = await h.app.inject({
      method: "POST",
      url: "/v1/images/edits",
      headers: { ...AUTH, "content-type": form.contentType },
      payload: form.payload,
    });
    assert.equal(edit.statusCode, 200);
    assert.equal(edit.json().data.length, 1);
    const editCall = h.calls.at(-1);
    assert.equal(editCall?.kind, "image");
    const refs = editCall?.input.refs as string[];
    assert.equal(refs.length, 2);
    assert.match(refs[0] as string, /^data:image\/png;base64,/);

    const noFile = multipart({ prompt: "无图" }, []);
    const missing = await h.app.inject({
      method: "POST",
      url: "/v1/images/edits",
      headers: { ...AUTH, "content-type": noFile.contentType },
      payload: noFile.payload,
    });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error.param, "image");
  } finally {
    await h.cleanup();
  }
});

test("v1 videos JSON+multipart、content、落盘恢复", async () => {
  const h = await buildHarness();
  let videoId = "";
  try {
    const created = await h.app.inject({
      method: "POST",
      url: "/v1/videos",
      headers: AUTH,
      payload: { model: "muse-video", prompt: "海浪", seconds: 5, size: "1280x720" },
    });
    assert.equal(created.statusCode, 200);
    const task = created.json();
    assert.equal(task.object, "video");
    assert.equal(task.status, "completed");
    assert.equal(task.progress, 100);
    assert.equal(task.seconds, 5);
    videoId = task.id;
    assert.equal(h.calls.at(-1)?.input.duration, 5);

    const got = await h.app.inject({
      method: "GET",
      url: `/v1/videos/${videoId}`,
      headers: AUTH,
    });
    assert.equal(got.statusCode, 200);
    assert.equal(got.json().id, videoId);

    const content = await h.app.inject({
      method: "GET",
      url: `/v1/videos/${videoId}/content`,
      headers: AUTH,
    });
    assert.equal(content.statusCode, 200);
    assert.equal(content.body, "FAKE-MP4-BYTES");
    assert.match(
      String(content.headers["content-disposition"]),
      /inline; filename=/,
    );

    const form = multipart(
      { model: "muse-video", prompt: "图生视频", seconds: "4" },
      [
        {
          name: "input_reference",
          filename: "first.png",
          contentType: "image/png",
          data: PNG_BYTES,
        },
      ],
    );
    const mp = await h.app.inject({
      method: "POST",
      url: "/v1/videos",
      headers: { ...AUTH, "content-type": form.contentType },
      payload: form.payload,
    });
    assert.equal(mp.statusCode, 200);
    assert.match(
      String(h.calls.at(-1)?.input.firstFrame),
      /^data:image\/png;base64,/,
    );

    const missing = await h.app.inject({
      method: "GET",
      url: "/v1/videos/video_nope",
      headers: AUTH,
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, "video_not_found");

    // 落盘形状：SQLite tasks 表（video_tasks 类）
    const { getDb } = await import("../src/db.js");
    assert.ok(getDb(h.dataDir).listTasks("video_tasks").some((t) => t.id === videoId));
  } finally {
    await h.app.close();
  }

  // 重启恢复：新 app 同 dataDir 仍可查
  const app2 = Fastify({ logger: false });
  await registerModules(app2, {
    config: { dataDir: h.dataDir, adminKey: ADMIN_KEY },
    executor: {
      async video() {
        return { url: "data:video/mp4;base64,AAAA" };
      },
    },
  });
  await app2.ready();
  try {
    const recovered = await app2.inject({
      method: "GET",
      url: `/v1/videos/${videoId}`,
      headers: AUTH,
    });
    assert.equal(recovered.statusCode, 200);
    assert.equal(recovered.json().status, "completed");
  } finally {
    await app2.close();
    await rm(h.dataDir, { recursive: true, force: true });
  }
});

test("chat 群 CRUD + 私聊发送落盘 + 群任务 + 单聊 job", async () => {
  const h = await buildHarness();
  try {
    // 群 CRUD
    const created = await h.app.inject({
      method: "POST",
      url: "/api/console/groups",
      headers: AUTH,
      payload: {
        name: "测试群",
        members: [
          { account_id: "a1", label: "甲", role: "策划" },
          { account_id: "a2", label: "乙", role: "执行" },
        ],
      },
    });
    assert.equal(created.statusCode, 200);
    const gid = created.json().id as string;
    assert.ok(gid);

    const emptyMembers = await h.app.inject({
      method: "POST",
      url: "/api/console/groups",
      headers: AUTH,
      payload: { name: "空群", members: [] },
    });
    assert.equal(emptyMembers.statusCode, 400);
    assert.match(emptyMembers.json().detail, /至少选一个成员/);

    const list = await h.app.inject({
      method: "GET",
      url: "/api/console/groups",
      headers: AUTH,
    });
    assert.equal(list.json().groups.length, 1);

    const renamed = await h.app.inject({
      method: "PUT",
      url: `/api/console/groups/${gid}`,
      headers: AUTH,
      payload: { name: "改名群" },
    });
    assert.equal(renamed.json().name, "改名群");

    // 群任务 parallel
    const taskRes = await h.app.inject({
      method: "POST",
      url: `/api/console/groups/${gid}/task`,
      headers: AUTH,
      payload: { message: "讨论方案", mode: "parallel" },
    });
    assert.equal(taskRes.statusCode, 200);
    const tid = taskRes.json().id as string;
    const doneTask = await pollUntil(
      async () =>
        (
          await h.app.inject({
            method: "GET",
            url: `/api/console/tasks/${tid}`,
            headers: AUTH,
          })
        ).json(),
      (t) => t.status === "done",
    );
    assert.equal(doneTask.replies.length, 2);
    assert.match(doneTask.summary, /并行 2\/2/);

    const groupsAfter = await h.app.inject({
      method: "GET",
      url: "/api/console/groups",
      headers: AUTH,
    });
    assert.equal(groupsAfter.json().groups[0].history.length, 1);

    // 私聊发送（预置 sessions 映射验证 clear 只删 private 键）
    await writeFile(
      path.join(h.dataDir, "sessions.json"),
      JSON.stringify({ "a1:private": "sid-1", "a1:group:g1": "sid-2" }),
    );
    const sent = await h.app.inject({
      method: "POST",
      url: "/api/console/chat",
      headers: AUTH,
      payload: { account_id: "a1", message: "私聊你好" },
    });
    assert.equal(sent.statusCode, 200);
    assert.equal(sent.json().async, true);
    const jobId = sent.json().task_id as string;
    const job = await pollUntil(
      async () =>
        (
          await h.app.inject({
            method: "GET",
            url: `/api/gen/task/${jobId}`,
            headers: AUTH,
          })
        ).json(),
      (j) => j.status === "done",
    );
    assert.match(job.result.reply, /executor 回复/);

    const history = await h.app.inject({
      method: "GET",
      url: "/api/console/chat/a1",
      headers: AUTH,
    });
    assert.equal(history.json().account_id, "a1");
    assert.equal(history.json().messages.length, 2);
    assert.equal(history.json().messages[0].role, "user");
    assert.equal(typeof history.json().messages[0].at, "number");

    const chatsFile = JSON.parse(
      await readFile(path.join(h.dataDir, "chats.json"), "utf-8"),
    ) as { accounts: Record<string, { messages: unknown[] }> };
    assert.equal(chatsFile.accounts.a1?.messages.length, 2);

    const cleared = await h.app.inject({
      method: "POST",
      url: "/api/console/chat/a1/clear",
      headers: AUTH,
      payload: {},
    });
    assert.equal(cleared.json().ok, true);
    const sessions = JSON.parse(
      await readFile(path.join(h.dataDir, "sessions.json"), "utf-8"),
    ) as Record<string, string>;
    assert.equal(sessions["a1:private"], undefined);
    assert.equal(sessions["a1:group:g1"], "sid-2");

    // /api/chat/single job
    const single = await h.app.inject({
      method: "POST",
      url: "/api/chat/single",
      headers: AUTH,
      payload: {
        member: { name: "小星", role: "陪伴" },
        message: "单聊测试",
        history: [],
      },
    });
    assert.equal(single.statusCode, 200);
    const singleJob = await pollUntil(
      async () =>
        (
          await h.app.inject({
            method: "GET",
            url: `/api/gen/task/${single.json().task_id}`,
            headers: AUTH,
          })
        ).json(),
      (j) => j.status === "done",
    );
    assert.equal(singleJob.result.name, "小星");

    // 删群
    const deleted = await h.app.inject({
      method: "DELETE",
      url: `/api/console/groups/${gid}`,
      headers: AUTH,
    });
    assert.equal(deleted.json().ok, true);
    const deleteAgain = await h.app.inject({
      method: "DELETE",
      url: `/api/console/groups/${gid}`,
      headers: AUTH,
    });
    assert.equal(deleteAgain.statusCode, 404);
  } finally {
    await h.cleanup();
  }
});

test("canvas 无上游 502 + 未授权 401 + 旧画布路由不存在", async () => {
  const h = await buildHarness();
  try {
    const unauth = await h.app.inject({ method: "GET", url: "/create" });
    assert.equal(unauth.statusCode, 401);
    assert.match(unauth.json().detail, /管理/);

    const noUpstream = await h.app.inject({
      method: "GET",
      url: "/create",
      headers: AUTH,
    });
    assert.equal(noUpstream.statusCode, 502);
    assert.match(noUpstream.json().detail, /北晨创作服务未就绪/);

    const apiNoUpstream = await h.app.inject({
      method: "GET",
      url: "/api/channels",
      headers: AUTH,
    });
    assert.equal(apiNoUpstream.statusCode, 502);

    // 旧画布后端已删除
    for (const [method, url] of [
      ["GET", "/api/canvas/workflow"],
      ["PUT", "/api/canvas/workflow"],
      ["POST", "/api/canvas/image"],
      ["POST", "/api/canvas/video"],
      ["GET", "/canvas.html"],
    ] as const) {
      const res = await h.app.inject({ method, url, headers: AUTH, payload: {} });
      assert.equal(res.statusCode, 404, `${method} ${url} 应 404`);
    }
  } finally {
    await h.cleanup();
  }
});

test("canvas 有上游：代理改写 Host/Origin、剥凭据、HTML 注入主题", async () => {
  const seen: { headers: http.IncomingHttpHeaders; url?: string }[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ headers: req.headers, url: req.url });
    if (req.url === "/create") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>canvas</title></head><body>hi</body></html>");
    } else if (req.url === "/api/channels" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ channels: [] }));
    } else if (req.url === "/api/channels" && req.method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, received: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const port = (upstream.address() as { port: number }).port;
  const h = await buildHarness({
    config: {
      adminKey: ADMIN_KEY,
      canvasUpstream: `http://127.0.0.1:${port}`,
      port: 18610,
    },
  });
  try {
    const page = await h.app.inject({
      method: "GET",
      url: "/create",
      headers: {
        ...AUTH,
        cookie: "wb_session=secret-session",
        origin: "https://muse-api.example.invalid",
        referer: "https://muse-api.example.invalid/canvas-pro",
      },
    });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /muse2api-canvas-theme/);
    assert.match(page.body, /北晨创作/);
    assert.match(page.body, /github\.com\/textxin886\/muse2api-integrator/);
    const upstreamReq = seen.at(-1);
    assert.equal(upstreamReq?.headers.cookie, undefined);
    assert.equal(upstreamReq?.headers.authorization, undefined);
    assert.equal(upstreamReq?.headers.host, `127.0.0.1:${port}`);
    assert.equal(upstreamReq?.headers.origin, `http://127.0.0.1:${port}`);
    assert.equal(
      upstreamReq?.headers.referer,
      `http://127.0.0.1:${port}/canvas-pro`,
    );

    // 渠道预置：补缺写入三模型指自家 /v1
    const mc = resolveContext({
      config: {
        dataDir: h.dataDir,
        adminKey: ADMIN_KEY,
        canvasUpstream: `http://127.0.0.1:${port}`,
        port: 18610,
      },
    });
    const status = await ensureCanvasChannel(mc);
    assert.equal(status, "ok");
  } finally {
    await h.cleanup();
    upstream.close();
  }
});

test("渠道预置 merge：外部模型友好名按渠道分组，旧 ext 模型迁移清理", () => {
  const existing = [{
    id: "muse2api", name: "Muse 账号池", baseUrl: "http://127.0.0.1:18610/v1",
    groups: [{ id: "muse2api-default", name: "默认组", apiKey: "", models: [
      { name: "muse-spark", capability: "text", scriptId: "openai-chat-text" },
      { name: "ext:auto:chat", capability: "text", scriptId: "openai-chat-text" },
      { name: "ext:ch_1:agnes-3.0-flash", capability: "text", scriptId: "openai-chat-text" },
    ] }],
  }];
  const { channels } = mergeCanvasChannels(existing, "http://127.0.0.1:18610/v1", "k", true, [
    { id: "ext:auto:chat", capability: "chat", channel_id: "auto", channel_name: "自动轮询", model: "auto", source: "auto" },
    { id: "ext:ch_1:agnes-3.0-flash", capability: "chat", channel_id: "ch_1", channel_name: "Agnes", model: "agnes-3.0-flash", source: "external" },
  ]);
  const byId = new Map((channels as { id: string; name: string; groups: { name: string; models: { name: string }[] }[] }[])
    .map((c) => [c.id, c]));
  assert.deepEqual(byId.get("muse2api")?.groups[0]?.models.map((m) => m.name),
    ["muse-spark", "muse-image", "muse-video"]);
  assert.equal(byId.get("beichen-auto")?.name, "自动轮询");
  assert.deepEqual(byId.get("beichen-auto")?.groups[0]?.models.map((m) => m.name),
    ["自动轮询·聊天"]);
  assert.equal(byId.get("beichen-ext-ch_1")?.name, "Agnes");
  assert.deepEqual(byId.get("beichen-ext-ch_1")?.groups[0]?.models.map((m) => m.name),
    ["agnes-3.0-flash"]);
  assert.ok(!JSON.stringify(channels).includes("ext:"));
});

test("渠道预置 merge：补缺不覆盖用户改动", () => {
  const existing = [
    {
      id: "muse2api",
      name: "我的渠道名",
      baseUrl: "https://user.example.invalid/v1",
      groups: [
        {
          id: "muse2api-default",
          name: "我的组",
          apiKey: "old",
          models: [{ name: "muse-spark", capability: "text", scriptId: "custom" }],
        },
      ],
    },
    { id: "user-own", name: "自建", baseUrl: "https://x.invalid", groups: [] },
  ];
  const { channels, changed } = mergeCanvasChannels(
    existing,
    "http://127.0.0.1:18610/v1",
    "new-key",
  );
  assert.equal(changed, true);
  const ch = channels.find((c) => c.id === "muse2api") as {
    name: string;
    baseUrl: string;
    groups: { name: string; apiKey: string; models: { name: string; scriptId: string }[] }[];
  };
  assert.equal(ch.name, "我的渠道名");
  assert.equal(ch.baseUrl, "https://user.example.invalid/v1");
  assert.equal(ch.groups[0]?.name, "我的组");
  assert.equal(ch.groups[0]?.apiKey, "new-key");
  assert.deepEqual(
    ch.groups[0]?.models.map((m) => m.name),
    ["muse-spark", "muse-image", "muse-video"],
  );
  assert.equal(ch.groups[0]?.models[0]?.scriptId, "custom");
  assert.ok(channels.some((c) => c.id === "user-own"));

  // 回环 baseUrl 对齐自家 /v1
  const loopback = mergeCanvasChannels(
    [{ id: "muse2api", baseUrl: "http://127.0.0.1:9999/v1", groups: [] }],
    "http://127.0.0.1:18610/v1",
    "",
  );
  assert.equal(
    (loopback.channels[0] as { baseUrl: string }).baseUrl,
    "http://127.0.0.1:18610/v1",
  );
});

test("mcp 工具列表只剩 6 个 + 调用 + 旧画布工具已删除", async () => {
  const h = await buildHarness();
  try {
    const unauth = await h.app.inject({
      method: "POST",
      url: "/mcp",
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.json().error.code, -32001);

    // x-api-key 不算（仅 Bearer）
    const xKey = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: { "x-api-key": ADMIN_KEY },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    assert.equal(xKey.statusCode, 401);

    const init = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: AUTH,
      payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    });
    assert.equal(init.json().result.protocolVersion, "2024-11-05");
    assert.equal(init.json().result.serverInfo.name, "muse2api-mcp");

    const list = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: AUTH,
      payload: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    const names = list
      .json()
      .result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(names, [
      "accounts_list",
      "quota_overview",
      "chat",
      "protocol_sessions",
      "image_generate",
      "video_generate",
    ]);
    assert.equal(MCP_TOOLS.length, 6);
    for (const removed of REMOVED_OLD_CANVAS_TOOLS) {
      assert.ok(!names.includes(removed), `${removed} 不应存在`);
    }
    assert.equal(REMOVED_OLD_CANVAS_TOOLS.length, 12);

    const call = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: AUTH,
      payload: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "chat", arguments: { message: "mcp 你好" } },
      },
    });
    const out = JSON.parse(call.json().result.content[0].text) as {
      reply: string;
    };
    assert.match(out.reply, /executor 回复/);

    const removedCall = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: AUTH,
      payload: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "canvas_get", arguments: {} },
      },
    });
    assert.equal(removedCall.json().result.isError, true);
    assert.match(
      removedCall.json().result.content[0].text,
      /旧画布删除/,
    );

    const unknown = await h.app.inject({
      method: "POST",
      url: "/mcp",
      headers: AUTH,
      payload: { jsonrpc: "2.0", id: 5, method: "no/such" },
    });
    assert.equal(unknown.json().error.code, -32601);
  } finally {
    await h.cleanup();
  }
});

test("未注入 executor 时 mock 明确标注", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "muse-modules-mock-"));
  const app = Fastify({ logger: false });
  const result = await registerModules(app, {
    config: { dataDir, adminKey: ADMIN_KEY },
  });
  await app.ready();
  try {
    assert.equal(result.usingMockExecutor, true);
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: AUTH,
      payload: {
        model: "muse-spark",
        messages: [{ role: "user", content: "hi" }],
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-muse-executor"], "mock");
    assert.match(res.json().choices[0].message.content, /\[mock\]/);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("ctx.auth 对象（骨架 AuthService 形态：方法吃 headers）", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "muse-modules-auth-"));
  const app = Fastify({ logger: false });
  await registerModules(app, {
    config: { dataDir, adminKey: ADMIN_KEY, canvasUpstream: "http://127.0.0.1:1" },
    auth: {
      isAuthed: (headers: Record<string, string>) =>
        String(headers.cookie ?? "").includes("wb_session=ok"),
      apiKeyOk: (headers: Record<string, string>) =>
        headers.authorization === `Bearer ${ADMIN_KEY}`,
      authedOrKey: (headers: Record<string, string>) =>
        String(headers.cookie ?? "").includes("wb_session=ok") ||
        headers.authorization === `Bearer ${ADMIN_KEY}`,
    },
    executor: {
      async chat() {
        return { reply: "ok" };
      },
    },
  });
  await app.ready();
  try {
    const chatNoSession = await app.inject({
      method: "GET",
      url: "/api/console/groups",
      headers: AUTH,
    });
    assert.equal(chatNoSession.statusCode, 401);

    const chatSession = await app.inject({
      method: "GET",
      url: "/api/console/groups",
      headers: { cookie: "wb_session=ok" },
    });
    assert.equal(chatSession.statusCode, 200);

    const v1 = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: AUTH,
    });
    assert.equal(v1.statusCode, 200);

    const canvasSession = await app.inject({
      method: "GET",
      url: "/create",
      headers: { cookie: "wb_session=ok" },
    });
    assert.equal(canvasSession.statusCode, 502);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
