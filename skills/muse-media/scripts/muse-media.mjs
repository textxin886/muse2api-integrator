#!/usr/bin/env node
/**
 * muse2api 媒体技能 CLI：查额度 / 对话 / 生图 / 生视频。纯 Node 标准库。
 * （原 muse_media.py 的 Node 等价实现，Python 已删除。）
 *
 * 配置（环境变量）：
 *   MUSE2API_BASE  服务地址，默认 http://127.0.0.1:18610
 *   MUSE2API_KEY   管理/API 密钥，必填（勿写入代码或外传）
 */
import { writeFileSync } from "node:fs";

const BASE = (process.env.MUSE2API_BASE || "http://127.0.0.1:18610").replace(/\/+$/, "");
const KEY = process.env.MUSE2API_KEY || "";

function die(msg) {
  console.error(msg);
  process.exit(1);
}

async function req(method, path, body, timeoutS = 120) {
  if (!KEY) die("错误：未设置环境变量 MUSE2API_KEY");
  let resp;
  try {
    resp = await fetch(BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutS * 1000),
    });
  } catch (e) {
    die(`连接失败 ${BASE}${path}: ${e.cause?.message || e.message}`);
  }
  const text = await resp.text();
  if (!resp.ok) die(`HTTP ${resp.status} ${path}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

async function download(url, out) {
  const full = url.startsWith("http") ? url : BASE + url;
  const resp = await fetch(full, {
    headers: { Authorization: `Bearer ${KEY}` },
    signal: AbortSignal.timeout(300_000),
  });
  if (!resp.ok) die(`下载失败 HTTP ${resp.status}: ${full}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  writeFileSync(out, buf);
  return buf.length;
}

async function cmdQuota() {
  const data = await req("GET", "/admin/accounts");
  const accounts = Array.isArray(data) ? data : data.accounts || [];
  let usable = 0;
  const rows = accounts.map((a) => {
    const q = a.quota || {};
    const ok = Boolean(a.enabled) && a.ok !== false;
    if (ok) usable += 1;
    return {
      label: a.label ?? null,
      enabled: a.enabled ?? null,
      ok: a.ok ?? null,
      plan: q.plan ?? null,
      weekly_used_pct: q.weekly_used_pct ?? null,
      weekly_reset: q.weekly_reset ?? null,
      extra_left: q.extra_left ?? null,
      extra_used_pct: q.extra_used_pct ?? null,
      extra_expires: q.extra_expires ?? null,
      video_24h_count: a.video_24h_count ?? null,
      video_cooldown_until: a.video_cooldown_until ?? null,
    };
  });
  console.log(JSON.stringify(
    { accounts_total: accounts.length, accounts_usable: usable, accounts: rows },
    null, 2,
  ));
}

async function cmdChat(prompt) {
  const data = await req("POST", "/v1/chat/completions", {
    model: "muse-spark",
    messages: [{ role: "user", content: prompt }],
    stream: false,
  }, 600);
  console.log(data.choices[0].message.content);
}

async function cmdImage(prompt, opts) {
  const body = { model: "muse-image", prompt, response_format: "url" };
  if (opts.size) body.size = opts.size;
  const data = await req("POST", "/v1/images/generations", body, 900);
  const url = data.data[0].url;
  if (opts.out) {
    const size = await download(url, opts.out);
    console.log(JSON.stringify({ url, saved: opts.out, bytes: size }));
  } else {
    console.log(url);
  }
}

async function cmdVideo(prompt, opts) {
  const task = await req("POST", "/v1/videos", {
    model: "muse-video-2.0",
    prompt,
    duration: opts.duration,
    aspect_ratio: opts.ratio,
  }, 300);
  const tid = task.id;
  console.error(`任务 ${tid} 已创建，轮询中…`);
  const deadline = Date.now() + opts.timeout * 1000;
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 10_000));
    const st = await req("GET", `/v1/videos/${tid}`, undefined, 60);
    console.error(`  ${st.status} ${st.progress ?? ""}%`);
    if (st.status === "succeeded") {
      const url = st.result?.url || `${BASE}/v1/videos/${tid}/content`;
      if (opts.out) {
        const size = await download(url, opts.out);
        console.log(JSON.stringify({ url, saved: opts.out, bytes: size }));
      } else {
        console.log(url);
      }
      return;
    }
    if (["failed", "error", "cancelled"].includes(st.status)) {
      die(`视频生成失败: ${JSON.stringify(st).slice(0, 500)}`);
    }
  }
  die(`轮询超时（${opts.timeout}s），任务 ${tid} 可稍后用 GET /v1/videos/${tid} 查询`);
}

function parseOpts(args, defaults) {
  const opts = { ...defaults };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = args[++i];
      opts[key] = key in defaults && typeof defaults[key] === "number"
        ? Number.parseInt(val, 10)
        : val;
    } else {
      positional.push(a);
    }
  }
  return { opts, positional };
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "quota") {
  await cmdQuota();
} else if (cmd === "chat" && rest[0]) {
  await cmdChat(rest[0]);
} else if (cmd === "image") {
  const { opts, positional } = parseOpts(rest, {});
  if (!positional[0]) die('用法: muse-media.mjs image "<提示词>" [--size 16:9] [--out 文件]');
  await cmdImage(positional[0], opts);
} else if (cmd === "video") {
  const { opts, positional } = parseOpts(rest, { duration: 10, ratio: "16:9", timeout: 1200 });
  if (!positional[0]) die('用法: muse-media.mjs video "<提示词>" [--duration 10] [--ratio 16:9] [--out 文件]');
  await cmdVideo(positional[0], opts);
} else {
  die("用法: muse-media.mjs quota|chat|image|video ...（见 SKILL.md）");
}
