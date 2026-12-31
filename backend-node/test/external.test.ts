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
      if (req.url === "/v1/chat/completions") {
        const b = JSON.parse(body);
        assert.equal(b.model, "qwen-plus");
        if (b.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n');
        } else json({ choices: [{ message: { role: "assistant", content: "外部回复" } }] });
      } else if (req.url === "/v1/images/generations") {
        assert.equal(JSON.parse(body).model, "qwen-image");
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
    headers: { cookie }, payload: { name: "千问", baseUrl: `http://127.0.0.1:${port}/v1`,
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
  assert.equal(w.json().models.length, 3);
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
  const r = await v1("/v1/images/generations", { model: ext("qwen-image"), prompt: "猫" });
  assert.equal(r.json().data[0].url, "https://img.example/x.png");
  const boundary = "----testboundary";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${ext("qwen-image")}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n改图\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n--${boundary}--\r\n`;
  const e = await app.inject({ method: "POST", url: "/v1/images/edits",
    headers: { authorization: `Bearer ${KEY}`, "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: body });
  assert.equal(e.json().data[0].url, "https://img.example/edit.png");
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

test("能力不匹配与删渠道", async () => {
  const bad = await v1("/v1/chat/completions", { model: ext("qwen-image"), messages: [{ role: "user", content: "hi" }] });
  assert.equal(bad.statusCode, 400);
  const del = await app.inject({ method: "DELETE", url: `/api/external-channels/${channelId}`, headers: { cookie } });
  assert.equal(del.statusCode, 200);
  const list = await app.inject({ url: "/api/external-channels", headers: { cookie } });
  assert.equal(list.json().channels.length, 0);
});
