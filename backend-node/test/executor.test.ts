/**
 * 真实 executor 全链路测试（第三阶段 A 路）。
 *
 * 本地 mock 网关：ws 服务端 + NoiseHandshake responder（现有 noise
 * 实现的 responder 能力），跑 握手 -> 加密帧 -> session/subscribe ->
 * chat/stream 事件流 -> 媒体候选 -> /fs/raw 拉字节 -> localize 落盘；
 * 另覆盖额度失败换号重试+cooldown 落盘、SOCKS5/HTTP CONNECT 假代理、
 * history 兜底、断线重连捞成品、大参考图分片上传、脱敏账号视图。
 * 凭据 HTTP（wake/lease/token）与媒体下载走注入 transport mock，
 * 不连真实账号/外网。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, connect as netConnect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import WebSocket, { WebSocketServer } from "ws";

import { NoiseHandshake, type NoiseSession } from "../src/noise/noise.js";
import type { WsDialer } from "../src/noise/transport.js";
import {
  ChunkAssembler,
  PbWriter,
  buildServiceRequest,
  chunkServiceRequest,
  pbDecode,
  pbGet,
} from "../src/protocol/wire.js";
import {
  AgentHttpTransport,
  WsProxyDialer,
  buildServiceRequestLarge,
  createRealExecutor,
  localizeMedia,
  type RealExecutor,
} from "../src/executor/index.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from("ftypisom"),
  Buffer.alloc(64, 7),
]);

const TIMING = {
  subscribeSettleMs: 5,
  settleMs: 5,
  reconnectSettleMs: 5,
  connectRetryMs: 5,
  unaryPollMs: 2,
  chatEventWaitMs: 500,
  mediaPollMs: 20,
  historyPollIntervalMs: 30,
  quietMediaMs: 30,
  approvalGraceMs: 50,
  quotaQuietMs: 30,
  imageGraceMs: 90,
  videoGraceMs: 90,
  imagePendingGraceMs: 140,
  videoPendingGraceMs: 140,
  pendingQuietMs: 50,
  historyQuietMs: 40,
  historyMinAgeMs: 40,
};

interface ChatBehavior {
  append?: string[];
  doneText: string;
}

interface Behavior {
  chat?: (prompt: string, items: unknown[]) => ChatBehavior;
  dropFirstChat?: boolean;
  historyText?: string;
}

interface RecordedRequest {
  vmId: string;
  verb: string;
  path: string;
  body: Buffer;
}

function serviceResponse(
  streamId: number,
  status: number,
  body: Uint8Array,
): Uint8Array {
  const resp = new PbWriter().uint(1, status).bytes(3, body).bool(4, true).finish();
  const frame = new PbWriter().uint(1, streamId).bytes(3, resp).finish();
  return new PbWriter().bytes(1, frame).finish();
}

function eventFrame(line: string): Uint8Array {
  const chunk = new PbWriter()
    .bytes(1, Buffer.from(`${line}\n`))
    .bool(2, false)
    .finish();
  const frame = new PbWriter().uint(1, 1).bytes(4, chunk).finish();
  return new PbWriter().bytes(1, frame).finish();
}

class MockGateway {
  port = 0;
  connections = 0;
  requests: RecordedRequest[] = [];
  chatPrompts: { vmId: string; prompt: string; items: unknown[] }[] = [];
  fsWrites: { path: string; bytes: number; append: boolean }[] = [];
  behaviors = new Map<string, Behavior>();
  fsFiles = new Map<string, Buffer>();
  lastNodeId = "";
  private dropped = new Set<string>();
  private wss: WebSocketServer | null = null;
  private sessionSeq = 0;

  async start(): Promise<void> {
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) =>
      this.wss?.once("listening", () => resolve()),
    );
    const addr = this.wss.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    this.wss.on("connection", (ws, req) => {
      this.connections++;
      const vmId = new URL(req.url ?? "/", "http://x").searchParams.get("vm_id") ?? "";
      void this.handle(ws, vmId);
    });
  }

  async close(): Promise<void> {
    for (const client of this.wss?.clients ?? []) client.terminate();
    await new Promise<void>((resolve) => this.wss?.close(() => resolve()));
  }

  private async handle(ws: WebSocket, vmId: string): Promise<void> {
    const handshake = new NoiseHandshake({ role: "responder" });
    let session: NoiseSession | null = null;
    let stage = 0;
    const assembler = new ChunkAssembler();
    let chain: Promise<void> = Promise.resolve();
    const sendWhole = (whole: Uint8Array): void => {
      if (!session || ws.readyState !== WebSocket.OPEN) return;
      for (const chunk of chunkServiceRequest(whole)) {
        ws.send(session.encrypt(chunk));
      }
    };
    ws.on("message", (data: WebSocket.RawData) => {
      chain = chain.then(async () => {
        const msg = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (stage === 0) {
          handshake.readMessage(msg);
          ws.send(handshake.writeMessage(Buffer.from("ok")));
          stage = 1;
          return;
        }
        if (stage === 1) {
          handshake.readMessage(msg);
          session = handshake.split();
          stage = 2;
          return;
        }
        if (!session) return;
        const whole = assembler.feedPlainFrame(session.decrypt(msg));
        if (!whole) return;
        const req = this.parseRequest(whole);
        this.requests.push({ vmId, ...req });
        this.route(ws, vmId, req, sendWhole);
      }).catch(() => ws.terminate());
    });
  }

  private parseRequest(whole: Uint8Array): {
    streamId: number;
    verb: string;
    path: string;
    body: Buffer;
  } {
    const outer = pbDecode(whole);
    const frame = pbDecode(pbGet(outer, 2)?.bytesValue ?? new Uint8Array(0));
    const streamId = Number(pbGet(frame, 1)?.intValue ?? 0n);
    const app = pbDecode(pbGet(frame, 2)?.bytesValue ?? new Uint8Array(0));
    const text = (n: number): string =>
      Buffer.from(pbGet(app, n)?.bytesValue ?? new Uint8Array(0)).toString("utf-8");
    return {
      streamId,
      verb: text(1),
      path: text(2),
      body: Buffer.from(pbGet(app, 4)?.bytesValue ?? new Uint8Array(0)),
    };
  }

  private route(
    ws: WebSocket,
    vmId: string,
    req: { streamId: number; verb: string; path: string; body: Buffer },
    sendWhole: (whole: Uint8Array) => void,
  ): void {
    const behavior = this.behaviors.get(vmId) ?? {};
    const json = (status: number, obj: unknown): void =>
      sendWhole(serviceResponse(req.streamId, status, Buffer.from(JSON.stringify(obj))));
    const path = req.path.split("?")[0] as string;
    if (path === "/session/start") {
      json(200, { session_id: `sess-${vmId}-${++this.sessionSeq}` });
    } else if (path === "/session/rename") {
      json(200, {});
    } else if (path === "/chat/subscribe") {
      // subscribe 无 unary 应答，事件走 stream 1
    } else if (path === "/api/session/list") {
      json(200, { sessions: [{ session_id: "s1", title: "旁聊" }] });
    } else if (path === "/fs/write") {
      const body = JSON.parse(req.body.toString("utf-8")) as Record<string, unknown>;
      this.fsWrites.push({
        path: String(body.path ?? ""),
        bytes: Buffer.from(String(body.data_base64 ?? ""), "base64").length,
        append: body.append === true,
      });
      json(200, {});
    } else if (path.startsWith("/fs/raw/")) {
      const rel = decodeURIComponent(path.slice("/fs/raw/".length));
      const data = this.fsFiles.get(rel) ?? this.fsFiles.get(`workspace/${rel}`);
      if (data) sendWhole(serviceResponse(req.streamId, 200, data));
      else json(404, { error: "not found" });
    } else if (path === "/fs/read") {
      const body = JSON.parse(req.body.toString("utf-8")) as { path?: string };
      const rel = String(body.path ?? "").replace(/^\//, "");
      const data = this.fsFiles.get(rel);
      if (data) sendWhole(serviceResponse(req.streamId, 200, data));
      else json(404, { error: "not found" });
    } else if (path === "/chat/history") {
      json(200, {
        messages: behavior.historyText
          ? [
              { role: "user", node_id: this.lastNodeId, content: "prompt" },
              { role: "assistant", content: behavior.historyText },
            ]
          : [],
      });
    } else if (path === "/chat/stream") {
      const body = JSON.parse(req.body.toString("utf-8")) as {
        items?: { type: string; text?: string }[];
        node_id?: string;
      };
      const items = body.items ?? [];
      const prompt =
        [...items].reverse().find((i) => i.type === "text")?.text ?? "";
      this.lastNodeId = body.node_id ?? "";
      this.chatPrompts.push({ vmId, prompt, items });
      if (behavior.dropFirstChat && !this.dropped.has(vmId)) {
        this.dropped.add(vmId);
        ws.terminate();
        return;
      }
      const reply = behavior.chat
        ? behavior.chat(prompt, items)
        : { append: ["你好"], doneText: "你好，这是回复" };
      for (const part of reply.append ?? []) {
        sendWhole(
          eventFrame(
            JSON.stringify({
              event: "delta.text_append",
              payload: { text: part },
            }),
          ),
        );
      }
      sendWhole(
        eventFrame(
          JSON.stringify({
            event: "delta.message_done",
            payload: { display_text: reply.doneText },
          }),
        ),
      );
    } else {
      json(404, { error: `unknown ${path}` });
    }
  }
}

interface Harness {
  dataDir: string;
  gateway: MockGateway;
  executor: RealExecutor;
  downloads: { url: string; headers: Record<string, string> }[];
  credsProxyUrls: string[];
  dialProxyUrls: (string | undefined)[];
}

const openHarnesses: Harness[] = [];
const extraServers: Server[] = [];

afterEach(async () => {
  while (openHarnesses.length) {
    const h = openHarnesses.pop() as Harness;
    await h.executor.close();
    await h.gateway.close();
  }
  while (extraServers.length) {
    const s = extraServers.pop() as Server;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

function account(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    label: `账号${id}`,
    enabled: true,
    ok: true,
    cookies: { hatch_sess: `sess-${id}` },
    quota: { weekly_used_pct: 10 },
    ...extra,
  };
}

async function makeHarness(
  accounts: Record<string, unknown>[],
  opts: { proxyJson?: unknown } = {},
): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), "executor-test-"));
  await writeFile(
    join(dataDir, "accounts.json"),
    JSON.stringify({ accounts, keep_me: 1 }),
  );
  if (opts.proxyJson !== undefined) {
    await writeFile(join(dataDir, "proxy.json"), JSON.stringify(opts.proxyJson));
  }
  const gateway = new MockGateway();
  await gateway.start();
  const downloads: Harness["downloads"] = [];
  const credsProxyUrls: string[] = [];
  const dialProxyUrls: (string | undefined)[] = [];
  const realDialer = new WsProxyDialer();
  // 网关凭据的 gatewayUrl 是官方域（resolveNoiseWsUrl 校验），
  // 测试 dialer 把 host 改写到本地 mock 网关，保留 query 与代理参数。
  const wsDialer: WsDialer = {
    dial: (url, dialOpts) => {
      dialProxyUrls.push(dialOpts?.proxyUrl);
      return realDialer.dial(
        `ws://127.0.0.1:${gateway.port}${new URL(url).search}`,
        dialOpts,
      );
    },
  };
  const executor = createRealExecutor({
    dataDir,
    wsDialer,
    timing: TIMING,
    timeouts: { unaryMs: 3000, chatMs: 5000, imageMs: 5000, videoMs: 5000 },
    httpTransportFactory: (proxyUrl) => {
      credsProxyUrls.push(proxyUrl);
      return {
        async postJson(url, headers) {
          const cookie = headers.Cookie ?? "";
          const id = /sess-([A-Za-z0-9_-]+)/.exec(cookie)?.[1] ?? "unknown";
          if (url.includes("/lease-vm")) {
            return {
              status: 200,
              body: {
                status: "assigned",
                gatewayUrl: "https://hatch.metaaivm.com",
                vmId: id,
                vmName: id,
              },
            };
          }
          if (url.includes("/hatch/token")) {
            return { status: 200, body: { token: `tok-${id}` } };
          }
          return { status: 200, body: {} };
        },
        async getBytes(url, headers) {
          downloads.push({ url, headers });
          if (url.includes("cdn.metaaivm.com")) {
            return { status: 200, data: new Uint8Array(PNG), contentType: "image/png" };
          }
          return { status: 404, data: new Uint8Array(0), contentType: "" };
        },
      };
    },
  });
  const harness = { dataDir, gateway, executor, downloads, credsProxyUrls, dialProxyUrls };
  openHarnesses.push(harness);
  return harness;
}

test("大帧构造与 protocol/wire.buildServiceRequest 字节等价", () => {
  for (const [sid, service, verb, path, body] of [
    [2, 0, "POST", "/chat/stream", Buffer.from('{"a":1}')],
    [3, 1, "GET", "/approvals", Buffer.alloc(0)],
    [4, 0, "GET", "/chat/history?limit=60", Buffer.alloc(0)],
  ] as const) {
    assert.deepEqual(
      buildServiceRequestLarge(sid, service, verb, path, body),
      Buffer.from(buildServiceRequest(sid, service, verb, path, body)),
    );
  }
  // 大 body 不栈溢出（PbWriter spread 的已知限制）
  const big = buildServiceRequestLarge(5, 0, "POST", "/fs/write", Buffer.alloc(400_000, 1));
  assert.ok(big.length > 400_000);
});

test("chat 全链路：握手->session->流式回复->长连接复用->session 落盘", async () => {
  const h = await makeHarness([account("a")]);
  const deltas: string[] = [];
  const r1 = await h.executor.chat({
    kind: "chat",
    source: "test",
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "你好" },
    ],
    onDelta: (t: string) => deltas.push(t),
  });
  assert.equal(r1.reply, "你好，这是回复");
  assert.equal(r1.account_id, "a");
  assert.deepEqual(deltas, ["你好"]);
  assert.match(String(h.gateway.chatPrompts[0]?.prompt), /你是助手/);
  const sessions = JSON.parse(
    await readFile(join(h.dataDir, "sessions.json"), "utf-8"),
  ) as Record<string, string>;
  assert.ok(sessions["a:private"]?.startsWith("sess-a-"));

  const r2 = await h.executor.chat({
    kind: "chat",
    source: "test",
    accountId: "a",
    messages: [{ role: "user", content: "第二句" }],
  });
  assert.equal(r2.reply, "你好，这是回复");
  assert.equal(h.gateway.connections, 1, "长连接应复用");
  assert.equal(h.gateway.chatPrompts[1]?.prompt, "第二句");
});

test("image 文生图：daemon 候选 -> /fs/raw 拉字节 -> localize 落盘 /media", async () => {
  const h = await makeHarness([account("a")]);
  h.gateway.fsFiles.set("workspace/gen/out.png", PNG);
  h.gateway.behaviors.set("a", {
    chat: () => ({
      doneText: "已生成 ![图](workspace/gen/out.png)",
    }),
  });
  const r = await h.executor.image({
    kind: "image",
    source: "canvas",
    prompt: "一只猫",
  });
  const expectedName =
    createHash("sha256").update(PNG).digest("hex").slice(0, 24) + ".png";
  assert.equal(r.url, `/media/${expectedName}`);
  assert.equal(r.local_url, `/media/${expectedName}`);
  assert.equal(r.path, "workspace/gen/out.png");
  const onDisk = await readFile(join(h.dataDir, "media", expectedName));
  assert.deepEqual(onDisk, PNG);
  assert.match(String(h.gateway.chatPrompts[0]?.prompt), /全新文生图/);
});

test("image 图生图 refs 内联 + http 第一方直链下载 localize；v1 表面保留 data URL", async () => {
  const h = await makeHarness([account("a")]);
  h.gateway.behaviors.set("a", {
    chat: () => ({
      doneText:
        "完成 ![图](https://cdn.metaaivm.com/x.png?media_grant=abc)",
    }),
  });
  const ref = `data:image/png;base64,${PNG.toString("base64")}`;
  const r = await h.executor.image({
    kind: "image",
    source: "v1",
    prompt: "改成夜晚",
    refs: [ref],
  });
  const items = h.gateway.chatPrompts[0]?.items as { type: string }[];
  assert.ok(items.some((i) => i.type === "image"), "小参考图应内联 image item");
  assert.match(String(r.url), /^data:image\/png;base64,/);
  assert.match(String(r.local_url), /^\/media\/[0-9a-f]{24}\.png$/);
  assert.equal(h.downloads.length, 1);
  assert.equal(
    h.downloads[0]?.headers.Cookie,
    undefined,
    "media_grant 直链不带 cookie",
  );
});

test("video first_frame+refs：data 候选 localize mp4 + videoStatus 登记", async () => {
  const h = await makeHarness([account("a")]);
  h.gateway.behaviors.set("a", {
    chat: () => ({
      doneText: `完成 [video: video/mp4 workspace/gen/v.mp4]`,
    }),
  });
  h.gateway.fsFiles.set("workspace/gen/v.mp4", MP4);
  const ref = `data:image/png;base64,${PNG.toString("base64")}`;
  const r = await h.executor.video({
    kind: "video",
    source: "canvas",
    prompt: "镜头推进",
    firstFrame: ref,
    refs: [ref],
    duration: 5,
    ratio: "16:9",
  });
  assert.match(String(r.url), /^\/media\/[0-9a-f]{24}\.mp4$/);
  assert.equal(r.status, "completed");
  const prompt = String(h.gateway.chatPrompts[0]?.prompt);
  assert.match(prompt, /起始帧/);
  assert.match(prompt, /时长严格为 5 秒/);
  const status = await h.executor.videoStatus({
    kind: "video_status",
    source: "v1",
    videoId: r.id,
  });
  assert.equal(status.status, "completed");
  assert.equal(status.url, r.url);
  const unknown = await h.executor.videoStatus({
    kind: "video_status",
    source: "v1",
    videoId: "video_nope",
  });
  assert.deepEqual(unknown, {}, "未知任务返回空对象供 v1 层 404");
});

test("额度失败：classify -> cooldown 落盘 -> 换号重试成功", async () => {
  const h = await makeHarness([
    account("a", { quota: { weekly_used_pct: 0 } }),
    account("b", { quota: { weekly_used_pct: 60 } }),
  ]);
  h.gateway.fsFiles.set("workspace/gen/out.png", PNG);
  h.gateway.behaviors.set("a", {
    chat: () => ({ doneText: "生图额度已达上限，请稍后再试" }),
  });
  h.gateway.behaviors.set("b", {
    chat: () => ({ doneText: "好 ![图](workspace/gen/out.png)" }),
  });
  const r = await h.executor.image({
    kind: "image",
    source: "canvas",
    prompt: "一只猫",
  });
  assert.equal(r.account_id, "b");
  assert.deepEqual(r.tried_accounts, ["账号a"]);
  const doc = JSON.parse(
    await readFile(join(h.dataDir, "accounts.json"), "utf-8"),
  ) as { keep_me: number; accounts: Record<string, unknown>[] };
  assert.equal(doc.keep_me, 1, "包装其它键保留");
  const a = doc.accounts.find((x) => x.id === "a") as Record<string, unknown>;
  assert.ok(
    Number(a.image_cooldown_until) > Date.now() / 1000,
    "额度失败应落盘 image 冷却",
  );
  assert.equal(a.gen_fail, 1);
  const b = doc.accounts.find((x) => x.id === "b") as Record<string, unknown>;
  assert.equal(b.gen_ok, 1);
});

test("全部额度失败抛 429 QuotaExhausted 结构化 detail", async () => {
  const h = await makeHarness([account("a")]);
  h.gateway.behaviors.set("a", {
    chat: () => ({ doneText: "生图额度已达上限" }),
  });
  await assert.rejects(
    h.executor.image({ kind: "image", source: "canvas", prompt: "猫" }),
    (e: unknown) => {
      const err = e as { status: number; code: string; detail: { code: string } };
      assert.equal(err.status, 429);
      assert.equal(err.detail.code, "quota_exhausted");
      return true;
    },
  );
});

test("history 兜底：事件无媒体时从 /chat/history 本轮捞成品", async () => {
  const h = await makeHarness([account("a")]);
  h.gateway.fsFiles.set("workspace/gen/h.png", PNG);
  h.gateway.behaviors.set("a", {
    chat: () => ({ doneText: "已生成，见附件" }),
    historyText: "成品 ![图](workspace/gen/h.png)",
  });
  const r = await h.executor.image({
    kind: "image",
    source: "canvas",
    prompt: "猫",
  });
  assert.match(String(r.url), /^\/media\//);
  assert.ok(
    h.gateway.requests.some((x) => x.path.startsWith("/chat/history")),
    "应轮询 history",
  );
});

test("长等待断线：重连重订阅同 session + history 捞成品", async () => {
  const h = await makeHarness([account("a")]);
  h.gateway.fsFiles.set("workspace/gen/v.mp4", MP4);
  h.gateway.behaviors.set("a", {
    dropFirstChat: true,
    historyText: "成品 [video: video/mp4 workspace/gen/v.mp4]",
    chat: () => ({ doneText: "不应走到" }),
  });
  const r = await h.executor.video({
    kind: "video",
    source: "canvas",
    prompt: "海浪",
  });
  assert.match(String(r.url), /^\/media\/[0-9a-f]{24}\.mp4$/);
  assert.equal(h.gateway.connections, 2, "断线后应重连一条新 WS");
});

test("大参考图分片上传 /fs/write + file_ref + manifest", async () => {
  const h = await makeHarness([account("a")]);
  h.gateway.fsFiles.set("workspace/gen/out.png", PNG);
  h.gateway.behaviors.set("a", {
    chat: () => ({ doneText: "好 ![图](workspace/gen/out.png)" }),
  });
  const big = Buffer.concat([PNG, Buffer.alloc(2_200_000, 3)]);
  const ref = `data:image/png;base64,${big.toString("base64")}`;
  const r = await h.executor.image({
    kind: "image",
    source: "canvas",
    prompt: "参考这张",
    refs: [ref],
  });
  assert.match(String(r.url), /^\/media\//);
  assert.ok(h.gateway.fsWrites.length >= 8, "2.2MB 应分片上传");
  assert.equal(
    h.gateway.fsWrites.reduce((s, w) => s + w.bytes, 0),
    big.length,
  );
  const items = h.gateway.chatPrompts[0]?.items as { type: string }[];
  assert.ok(items.some((i) => i.type === "file_ref"));
  assert.match(String(h.gateway.chatPrompts[0]?.prompt), /已上传至工作区的参考附件/);
});

test("accountsList/quotaOverview 脱敏 + protocolSessions", async () => {
  const h = await makeHarness([
    account("a", {
      proxy: { server: "socks5://127.0.0.1:1080", username: "u", password: "secret-pw" },
    }),
    account("b"),
  ]);
  const list = await h.executor.accountsList({ kind: "accounts_list", source: "mcp" });
  const text = JSON.stringify(list);
  assert.ok(!text.includes("sess-a"), "cookie 不得外泄");
  assert.ok(!text.includes("secret-pw"), "代理密码不得外泄");
  const accounts = list.accounts as Record<string, unknown>[];
  assert.equal(accounts[0]?.proxy_source, "individual");
  const quota = await h.executor.quotaOverview({ kind: "quota_overview", source: "mcp" });
  assert.equal(quota.total, 2);
  assert.equal(quota.usable, 2);
  const sessions = await h.executor.protocolSessions({
    kind: "protocol_sessions",
    source: "mcp",
    accountId: "b",
  });
  assert.equal(sessions.status, 200);
  assert.deepEqual(
    (sessions.data as { sessions: unknown[] }).sessions,
    [{ session_id: "s1", title: "旁聊" }],
  );
});

test("全局代理回退：proxy.json global 供无单独代理账号（dial/creds 同代理）", async () => {
  const globalProxy = "socks5://127.0.0.1:19090";
  const h = await makeHarness([account("a")], {
    proxyJson: { global: globalProxy, overrides: [] },
  });
  // dialer 改写 host 后仍带 proxyUrl；假代理不存在会连失败，
  // 这里只验 executor 把全局代理传给 dial 与 creds transport。
  await assert.rejects(
    h.executor.chat({
      kind: "chat",
      source: "test",
      accountId: "a",
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  assert.ok(h.dialProxyUrls.includes(globalProxy));
  assert.ok(h.credsProxyUrls.includes(globalProxy));
});

test("localizeMedia：data 转存去重、非第一方/已本地原样返回", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "localize-test-"));
  const mediaDir = join(dataDir, "media");
  const dataUrl = `data:image/png;base64,${PNG.toString("base64")}`;
  const first = await localizeMedia(dataUrl, { mediaDir });
  const second = await localizeMedia(dataUrl, { mediaDir });
  assert.equal(first, second);
  assert.match(first, /^\/media\/[0-9a-f]{24}\.png$/);
  assert.equal(
    await localizeMedia("https://example.com/x.png", { mediaDir }),
    "https://example.com/x.png",
  );
  assert.equal(await localizeMedia(first, { mediaDir }), first);
  assert.equal(await localizeMedia("", { mediaDir }), "");
});

/** 最小 SOCKS5 假代理：账密认证 + CONNECT 域名/IP，记录目标后转发。 */
async function startFakeSocks(): Promise<{
  port: number;
  connects: { host: string; port: number; user: string }[];
}> {
  const connects: { host: string; port: number; user: string }[] = [];
  const server = createServer((client: Socket) => {
    let buf = Buffer.alloc(0);
    let stage = 0;
    let user = "";
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const nMethods = buf[1] as number;
        if (buf.length < 2 + nMethods) return;
        const methods = [...buf.subarray(2, 2 + nMethods)];
        buf = buf.subarray(2 + nMethods);
        if (methods.includes(0x02)) {
          client.write(Buffer.from([0x05, 0x02]));
          stage = 1;
        } else {
          client.write(Buffer.from([0x05, 0x00]));
          stage = 2;
        }
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        const ulen = buf[1] as number;
        if (buf.length < 2 + ulen + 1) return;
        user = buf.subarray(2, 2 + ulen).toString();
        const plen = buf[2 + ulen] as number;
        if (buf.length < 2 + ulen + 1 + plen) return;
        buf = buf.subarray(2 + ulen + 1 + plen);
        client.write(Buffer.from([0x01, 0x00]));
        stage = 2;
      }
      if (stage === 2) {
        if (buf.length < 4) return;
        const atyp = buf[3] as number;
        let host = "";
        let offset = 4;
        if (atyp === 0x03) {
          const len = buf[4] as number;
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString();
          offset = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = [...buf.subarray(4, 8)].join(".");
          offset = 8;
        } else {
          client.destroy();
          return;
        }
        const port = buf.readUInt16BE(offset);
        const rest = buf.subarray(offset + 2);
        connects.push({ host, port, user });
        const upstream = netConnect(port, host === "localhost" ? "127.0.0.1" : host, () => {
          client.write(
            Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
          );
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.off("data", onData);
      }
    };
    client.on("data", onData);
    client.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  extraServers.push(server);
  const addr = server.address();
  return { port: typeof addr === "object" && addr ? addr.port : 0, connects };
}

test("SOCKS5 假代理：per-account 代理 WS 全链路 + HTTP transport 经代理", async () => {
  const socks = await startFakeSocks();
  const proxy = `socks5://proxyuser:proxypass@127.0.0.1:${socks.port}`;
  const h = await makeHarness([account("a", { proxy })]);
  const r = await h.executor.chat({
    kind: "chat",
    source: "test",
    accountId: "a",
    messages: [{ role: "user", content: "经代理你好" }],
  });
  assert.equal(r.reply, "你好，这是回复");
  assert.equal(socks.connects.length, 1);
  assert.equal(socks.connects[0]?.host, "127.0.0.1");
  assert.equal(socks.connects[0]?.port, h.gateway.port);
  assert.equal(socks.connects[0]?.user, "proxyuser");

  // HTTP transport 同代理：本地 HTTP 服务经 SOCKS5 拉取
  const { createServer: createHttpServer } = await import("node:http");
  const httpServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("via-socks");
  });
  await new Promise<void>((resolve) =>
    httpServer.listen(0, "127.0.0.1", resolve),
  );
  extraServers.push(httpServer as unknown as Server);
  const httpAddr = httpServer.address();
  const httpPort = typeof httpAddr === "object" && httpAddr ? httpAddr.port : 0;
  const transport = new AgentHttpTransport(proxy);
  const got = await transport.getBytes(
    `http://127.0.0.1:${httpPort}/echo`,
    {},
    5000,
  );
  assert.equal(got.status, 200);
  assert.equal(Buffer.from(got.data).toString(), "via-socks");
  assert.equal(socks.connects.length, 2);
});

test("HTTP CONNECT 假代理：https-proxy-agent WS 全链路", async () => {
  const connects: string[] = [];
  const proxyServer = createServer((client: Socket) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const headEnd = buf.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const head = buf.subarray(0, headEnd).toString();
      const m = /^CONNECT ([^ ]+) HTTP/.exec(head);
      if (!m) {
        client.destroy();
        return;
      }
      const [host, portText] = (m[1] as string).split(":");
      connects.push(m[1] as string);
      const upstream = netConnect(Number(portText), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = buf.subarray(headEnd + 4);
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.off("data", onData);
    };
    client.on("data", onData);
    client.on("error", () => undefined);
  });
  await new Promise<void>((resolve) =>
    proxyServer.listen(0, "127.0.0.1", resolve),
  );
  extraServers.push(proxyServer);
  const addr = proxyServer.address();
  const proxyPort = typeof addr === "object" && addr ? addr.port : 0;
  const h = await makeHarness([
    account("a", { proxy: `http://127.0.0.1:${proxyPort}` }),
  ]);
  const r = await h.executor.chat({
    kind: "chat",
    source: "test",
    accountId: "a",
    messages: [{ role: "user", content: "经 HTTP 代理" }],
  });
  assert.equal(r.reply, "你好，这是回复");
  assert.deepEqual(connects, [`127.0.0.1:${h.gateway.port}`]);
});
