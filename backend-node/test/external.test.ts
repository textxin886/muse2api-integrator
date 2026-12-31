/** 自定义 OpenAI 兼容渠道：mock 上游真测转发（聊天/流式/生图/edits/视频轮询）。 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";

let app: FastifyInstance; let upstream: http.Server; let tmp: string;
let cookie = ""; let channelId = ""; const seen: string[] = [];
const KEY = "test-admin-key";

before(async () => {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      seen.push(`${req.method} ${req.url} auth=${req.headers.authorization} body=${body.slice(0, 200)}`);
      assert.equal(req.headers.authorization, "Bearer sk-mock-123");
      const json = (o: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.url === "/v1/models") {
        json({ data: [{ id: "qwen-plus" }, { id: "qwen-image" }, { id: "wan-t2v" }] });
      } else if (req.url === "/v1/chat/completions") {
        const b = JSON.parse(body);
        if (b.model === "bad-chat") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "上游故障" } })); return;
        }
        assert.equal(b.model, "qwen-plus");
        if (b.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n');
        } else json({ choices: [{ message: { role: "assistant", content: "外部回复" } }] });
      } else if (req.url === "/v1/images/generations") {
        const ib = JSON.parse(body);
        if (ib.model === "agnes-image-2.5-flash") {
          // Agnes 形态：参考图/response_format 只认 extra_body，顶层字段拒
          assert.equal("output_format" in ib, false);
          assert.equal("response_format" in ib, false);
          assert.equal("image" in ib, false);
          assert.ok(Array.isArray(ib.extra_body?.image) && ib.extra_body.image.length >= 1, body);
          assert.equal(ib.extra_body.response_format, "url");
          json({ data: [{ url: "https://img.example/agnes-edit.png" }] }); return;
        }
        assert.equal(ib.model, "qwen-image");
        for (const f of ["output_format", "quality"]) {
          if (f in ib) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: `${f} 不是文生图队列支持的字段` } })); return;
          }
        }
        json({ data: [{ url: "https://img.example/x.png" }] });
      } else if (req.url === "/v1/images/edits") {
        assert.match(body, /qwen-image/); assert.doesNotMatch(body, /ext:/);
        json({ data: [{ url: "https://img.example/edit.png" }] });
      } else if (req.url === "/v1/videos" && req.method === "POST") {
        json({ id: "vid_1", status: "in_progress", model: "wan-t2v" });
      } else if (req.url === "/v1/videos/vid_1") {
        json({ id: "vid_1", status: "completed", url: "https://vid.example/x.mp4" });
      } else if (req.url === "/v1/videos/vid_1/content") {
        res.writeHead(200, { "content-type": "video/mp4" }); res.end(Buffer.from("MP4DATA"));
      } else { res.writeHead(404); res.end("{}"); }
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const port = (upstream.address() as { port: number }).port;
  tmp = mkdtempSync(join(tmpdir(), "muse2api-ext-"));
  app = await buildApp({ dataDir: join(tmp, "data"), adminKey: KEY,
    canvasUpstream: "http://127.0.0.1:1", envFile: join(tmp, ".env") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/auth/setup",
    payload: { password: "pw123456", remember: true } });
  cookie = String(setup.headers["set-cookie"]).split(";")[0];
  const created = await app.inject({ method: "POST", url: "/api/external-channels",
    headers: { cookie }, payload: { name: "渠道一", baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-mock-123", models: [
        { id: "qwen-plus", capability: "chat" },
        { id: "qwen-image", capability: "image" },
        { id: "wan-t2v", capability: "video" }] } });
  assert.equal(created.statusCode, 200, created.body);
  channelId = created.json().channel.id;
  assert.equal(created.json().channel.has_key, true);
  assert.doesNotMatch(created.body, /sk-mock-123/);
});
after(async () => { await app.close(); upstream.close(); rmSync(tmp, { recursive: true, force: true }); });

const ext = (m: string) => `ext:${channelId}:${m}`;
const v1 = (url: string, payload: unknown) => app.inject({ method: "POST", url,
  headers: { authorization: `Bearer ${KEY}` }, payload: payload as never });

test("外部模型出现在 /v1/models 与工作台模型表", async () => {
  const r = await app.inject({ url: "/v1/models", headers: { authorization: `Bearer ${KEY}` } });
  assert.ok(r.json().data.some((m: { id: string }) => m.id === ext("qwen-plus")));
  const w = await app.inject({ url: "/api/external-models", headers: { cookie } });
  assert.equal(w.json().models.length, 6); // 3 具体 + 3 自动轮询
  assert.ok(w.json().models.some((m: { id: string }) => m.id === "ext:auto:chat"));
});

test("聊天转发 + 流式透传 + 工作台 generate", async () => {
  const r = await v1("/v1/chat/completions", { model: ext("qwen-plus"), messages: [{ role: "user", content: "hi" }] });
  assert.equal(r.json().choices[0].message.content, "外部回复");
  const s = await v1("/v1/chat/completions", { model: ext("qwen-plus"), stream: true, messages: [{ role: "user", content: "hi" }] });
  assert.match(s.body, /你好/); assert.match(s.body, /\[DONE\]/);
  const g = await app.inject({ method: "POST", url: "/api/external/generate", headers: { cookie },
    payload: { kind: "chat", model: ext("qwen-plus"), prompt: "hi" } });
  assert.equal(g.json().text, "外部回复");
});

test("生图转发 + edits multipart 模型替换", async () => {
  const r = await v1("/v1/images/generations",
    { model: "qwen-image", prompt: "猫", output_format: "png", quality: "high" });
  assert.equal(r.json().data?.[0]?.url, "https://img.example/x.png", r.body);
  const boundary = "----testboundary";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${ext("qwen-image")}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n改图\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n--${boundary}--\r\n`;
  const e = await app.inject({ method: "POST", url: "/v1/images/edits",
    headers: { authorization: `Bearer ${KEY}`, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: body });
  assert.equal(e.json().data[0].url, "https://img.example/edit.png");
});

test("Agnes 图生图：参考图转 extra_body.image（JSON + multipart）", async () => {
  const port = (upstream.address() as { port: number }).port;
  const created = await app.inject({ method: "POST", url: "/api/external-channels",
    headers: { cookie }, payload: { name: "Agnes", baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-mock-123", models: [{ id: "agnes-image-2.5-flash", capability: "image" }] } });
  assert.equal(created.statusCode, 200, created.body);
  const agnesId = created.json().channel.id;
  const r = await v1("/v1/images/generations", { model: `ext:${agnesId}:agnes-image-2.5-flash`,
    prompt: "改成夜景", size: "1K", input_reference: "https://img.example/ref.png",
    output_format: "png", response_format: "url" });
  assert.equal(r.json().data?.[0]?.url, "https://img.example/agnes-edit.png", r.body);
  const boundary = "----agnesboundary";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\next:${agnesId}:agnes-image-2.5-flash\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n改图\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="size"\r\n\r\n1K\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\nurl\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n--${boundary}--\r\n`;
  const e = await app.inject({ method: "POST", url: "/v1/images/edits",
    headers: { authorization: `Bearer ${KEY}`, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: body });
  assert.equal(e.json().data?.[0]?.url, "https://img.example/agnes-edit.png", e.body);
  await app.inject({ method: "DELETE", url: `/api/external-channels/${agnesId}`, headers: { cookie } });
});

test("视频创建包 id + 轮询 + content 透传", async () => {
  const r = await v1("/v1/videos", { model: ext("wan-t2v"), prompt: "海" });
  assert.equal(r.json().id, `ext:${channelId}:vid_1`);
  const q = await app.inject({ url: `/v1/videos/${encodeURIComponent(r.json().id)}`,
    headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(q.json().status, "completed");
  assert.equal(q.json().id, `ext:${channelId}:vid_1`);
  const c = await app.inject({ url: `/v1/videos/${encodeURIComponent(r.json().id)}/content`,
    headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(c.body, "MP4DATA");
});


test("获取上游模型列表供下拉选择 + 失败如实返回", async () => {
  const port = (upstream.address() as { port: number }).port;
  const r = await app.inject({ method: "POST", url: "/api/external-channels/models",
    headers: { cookie }, payload: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-mock-123" } });
  assert.equal(r.json().ok, true, r.body);
  assert.deepEqual(r.json().models, ["qwen-plus", "qwen-image", "wan-t2v"]);
  const saved = await app.inject({ method: "POST", url: "/api/external-channels/models",
    headers: { cookie }, payload: { id: channelId } });
  assert.equal(saved.json().ok, true, saved.body);
  assert.equal(saved.json().models.length, 3);
  const bad = await app.inject({ method: "POST", url: "/api/external-channels/models",
    headers: { cookie }, payload: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "sk-mock-123" } });
  assert.equal(bad.json().ok, false);
  assert.deepEqual(bad.json().models, []);
  assert.ok(bad.json().message);
});

test("测试连接 + 多渠道自动轮询失败换下一个 + 冷却恢复", async () => {
  const t = await app.inject({ method: "POST", url: "/api/external-channels/test",
    headers: { cookie }, payload: { id: channelId } });
  assert.equal(t.json().ok, true, t.body);
  assert.equal(t.json().models, 3);
  const port = (upstream.address() as { port: number }).port;
  const c2 = await app.inject({ method: "POST", url: "/api/external-channels",
    headers: { cookie }, payload: { name: "渠道二",
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-mock-123",
      models: [{ id: "bad-chat", capability: "chat" }] } });
  assert.equal(c2.statusCode, 200, c2.body);
  const ch2 = c2.json().channel.id;
  const badCount = () => seen.filter((x) => x.includes("bad-chat")).length;
  process.env.EXT_CHANNEL_COOLDOWN_MS = "80";
  try {
    // 轮询多轮：坏模型被试到后自动换下一个，全部成功
    for (let i = 0; i < 4; i++) {
      const g = await app.inject({ method: "POST", url: "/api/external/generate",
        headers: { cookie },
        payload: { kind: "chat", model: "ext:auto:chat", prompt: "hi" } });
      assert.equal(g.statusCode, 200, g.body);
      assert.equal(g.json().text, "外部回复");
      assert.match(g.json().model, /^ext:ch_/);
    }
    assert.ok(badCount() >= 1, "坏模型应被轮询试到并故障转移");
    // /v1 自动轮询同样通
    const v = await v1("/v1/chat/completions",
      { model: "ext:auto:chat", messages: [{ role: "user", content: "hi" }] });
    assert.equal(v.json().choices[0].message.content, "外部回复");
    // 冷却恢复：等冷却过期后坏模型会再次被轮询到
    const beforeCount = badCount();
    await new Promise((r) => setTimeout(r, 150));
    for (let i = 0; i < 4 && badCount() === beforeCount; i++) {
      await app.inject({ method: "POST", url: "/api/external/generate",
        headers: { cookie },
        payload: { kind: "chat", model: "ext:auto:chat", prompt: "hi" } });
    }
    assert.ok(badCount() > beforeCount, "冷却后应恢复轮询");
  } finally { delete process.env.EXT_CHANNEL_COOLDOWN_MS; }
  // 停用渠道二后其模型不再出现
  const off = await app.inject({ method: "PUT", url: `/api/external-channels/${ch2}`,
    headers: { cookie }, payload: { enabled: false } });
  assert.equal(off.json().channel.enabled, false);
  const w = await app.inject({ url: "/api/external-models", headers: { cookie } });
  assert.ok(!w.json().models.some((m: { model: string }) => m.model === "bad-chat"));
  const del2 = await app.inject({ method: "DELETE",
    url: `/api/external-channels/${ch2}`, headers: { cookie } });
  assert.equal(del2.statusCode, 200);
});

test("统一模型池：Muse+外部同表，扩展参数合并、启停与顺序", async () => {
  const pool = await app.inject({ url: "/api/model-pool", headers: { cookie } });
  const models = pool.json().models;
  assert.ok(models.some((m: { id: string; source: string }) =>
    m.id === "muse-spark" && m.source === "muse"));
  assert.ok(models.some((m: { id: string; source: string }) =>
    m.id === ext("qwen-plus") && m.source === "external"));
  // 扩展参数 + 顺序
  const up = await app.inject({ method: "POST", url: "/api/model-pool/update",
    headers: { cookie }, payload: { id: ext("qwen-plus"), order: 5,
      params: { temperature: 0.7, seed: 42 } } });
  assert.equal(up.statusCode, 200, up.body);
  assert.equal(up.json().model.order, 5);
  // generate 合并 params，请求显式参数优先
  seen.length = 0;
  const g = await app.inject({ method: "POST", url: "/api/external/generate",
    headers: { cookie }, payload: { kind: "chat", model: ext("qwen-plus"),
      prompt: "hi", params: { temperature: 0.1 } } });
  assert.equal(g.statusCode, 200, g.body);
  const sent = seen.find((x) => x.includes("/v1/chat/completions")) ?? "";
  assert.match(sent, /"temperature":0\.1/);
  assert.match(sent, /"seed":42/);
  // /v1 合并 params
  seen.length = 0;
  await v1("/v1/chat/completions", { model: ext("qwen-plus"),
    messages: [{ role: "user", content: "hi" }] });
  assert.match(seen.join("\n"), /"temperature":0\.7/);
  // Muse 模型也可配扩展参数并停用
  await app.inject({ method: "POST", url: "/api/model-pool/update",
    headers: { cookie }, payload: { id: "muse-image", enabled: false,
      params: { size: "1024x1024" } } });
  const enabled = await app.inject({ url: "/api/model-pool?enabled=1",
    headers: { cookie } });
  assert.ok(!enabled.json().models.some((m: { id: string }) => m.id === "muse-image"));
  const all = await app.inject({ url: "/api/model-pool", headers: { cookie } });
  const img = all.json().models.find((m: { id: string }) => m.id === "muse-image");
  assert.equal(img.enabled, false);
  assert.equal(img.params.size, "1024x1024");
  // 恢复，避免影响后续
  await app.inject({ method: "POST", url: "/api/model-pool/update",
    headers: { cookie }, payload: { id: "muse-image", enabled: true } });
});

test("能力不匹配与删渠道", async () => {
  const bad = await v1("/v1/chat/completions", { model: ext("qwen-image"), messages: [{ role: "user", content: "hi" }] });
  assert.equal(bad.statusCode, 400);
  const del = await app.inject({ method: "DELETE", url: `/api/external-channels/${channelId}`, headers: { cookie } });
  assert.equal(del.statusCode, 200);
  const list = await app.inject({ url: "/api/external-channels", headers: { cookie } });
  assert.equal(list.json().channels.length, 0);
});

test("key pool: rotation, qpm cap, legacy migration", async () => {
  const { pickChannelKey, releaseChannelKey, channelKeys } =
    await import("../src/external-channels.js");
  const ch: any = { id: "ch_pool", name: "池", baseUrl: "https://x/v1", apiKey: "",
    enabled: true, models: [],
    keys: [
      { id: "k1", name: "一", apiKey: "a", enabled: true, sort: 0, qpm: 1, concurrency: 0 },
      { id: "k2", name: "二", apiKey: "b", enabled: true, sort: 1, qpm: 0, concurrency: 0 },
      { id: "k3", name: "停", apiKey: "c", enabled: false, sort: 2, qpm: 0, concurrency: 0 },
    ] };
  const first = pickChannelKey(ch)!; releaseChannelKey(ch, first, 200);
  const second = pickChannelKey(ch)!; releaseChannelKey(ch, second, 200);
  assert.notEqual(first.id, second.id);
  const third = pickChannelKey(ch)!; // k1 QPM 已满，应继续 k2
  assert.equal(third.id, "k2");
  releaseChannelKey(ch, third, 429);
  assert.equal(channelKeys({ ...ch, keys: undefined, apiKey: "old" })[0].apiKey, "old");
});

test("normalizeImageResponse: Agnes 空 url + b64 剔空字段", async () => {
  const { normalizeImageResponse } = await import("../src/external-channels.js");
  const out = normalizeImageResponse({ data: [{ url: "", b64_json: "QUJD", revised_prompt: "" }], created: 1 }) as any;
  assert.equal(out.data[0].url, undefined);
  assert.equal(out.data[0].b64_json, "QUJD");
  assert.equal(out.data[0].revised_prompt, undefined);
  const keep = normalizeImageResponse({ data: [{ url: "https://x/a.png" }] }) as any;
  assert.equal(keep.data[0].url, "https://x/a.png");
});
