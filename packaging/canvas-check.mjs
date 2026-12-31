#!/usr/bin/env node
/**
 * 专业画布可用性检测（运维/CI 用）。
 * （原 packaging/canvas_check.py 的 Node 等价实现，Python 已删除；
 * 旧画布已下线，无降级画布，available=false 即画布不可用。）
 *
 * 判定：Node>=22 可用（顺序 CANVAS_PRO_NODE > runtime/node > PATH）
 * 且 vendor 入口存在 => available=true。
 * 用法：node packaging/canvas-check.mjs [--root <包根目录>] [--smoke] [--port 17399]
 * 输出 JSON，available=false 时退出码 1（--smoke 失败退出码 2）。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ENTRY_REL, findNode, hostPlatform } from "./install-canvas.mjs";

export function check(root, platform) {
  platform = platform || hostPlatform();
  const entry = join(root, ENTRY_REL);
  const { node, detail } = findNode(root, platform);
  const reasons = [];
  if (!node) {
    reasons.push(`${detail}；装 Node>=22 或跑 packaging/install-canvas.mjs 内嵌运行时`);
  }
  if (!existsSync(entry)) {
    reasons.push(`vendor 缺失: ${entry}；跑 packaging/install-canvas.mjs 安装`);
  }
  return {
    available: Boolean(node) && existsSync(entry),
    platform,
    node: node ? String(node) : null,
    node_detail: detail,
    entry,
    data_dir: join(root, "data", "canvas-pro"),
    fallback: "none",
    reason: reasons.length ? reasons.join("；") : "ok",
  };
}

async function smoke(info, port) {
  const td = mkdtempSync(join(tmpdir(), "canvas-smoke-"));
  const proc = spawn(
    info.node,
    [info.entry, "serve", "--data-dir", td, "--port", String(port)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  proc.stdout.on("data", (d) => { out += d; });
  proc.stderr.on("data", (d) => { out += d; });
  try {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        return { smoke: false, error: `画布进程提前退出: ${out.slice(-500)}` };
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        if (r.ok) return { smoke: true, health: await r.json() };
      } catch { /* 继续等 */ }
      await new Promise((res) => setTimeout(res, 500));
    }
    return { smoke: false, error: "20 秒内 /health 无响应" };
  } finally {
    proc.kill("SIGTERM");
    await Promise.race([
      new Promise((res) => proc.once("exit", res)),
      new Promise((res) => setTimeout(res, 5000)).then(() => proc.kill("SIGKILL")),
    ]);
    rmSync(td, { recursive: true, force: true });
  }
}

async function main(argv) {
  const args = {
    root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    port: 17399,
    smoke: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") args.root = argv[++i];
    else if (a === "--platform") args.platform = argv[++i];
    else if (a === "--smoke") args.smoke = true;
    else if (a === "--port") args.port = Number.parseInt(argv[++i], 10);
    else throw new Error(`未知参数: ${a}`);
  }
  const info = check(resolve(args.root), args.platform);
  if (args.smoke && info.available) Object.assign(info, await smoke(info, args.port));
  console.log(JSON.stringify(info, null, 2));
  if (!info.available) process.exit(1);
  if (args.smoke && !info.smoke) process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
