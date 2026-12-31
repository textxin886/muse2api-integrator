#!/usr/bin/env node
/**
 * 组装绿色包：dist/muse2api-green-<platform>/ + 压缩包。
 * （原 build_green.py 的 Node 等价实现，Python 已删除：包内只有
 * runtime/node 一份运行时，后端 Fastify + 画布共用。）
 *
 * 仓库不带 data/.env/密钥/代理：组装时复制 shell/web、backend-node
 * （dist + 生产依赖）、launcher、kernels 清单、skills、文档。
 *
 * 用法：
 *   node packaging/build-green.mjs --platform linux|windows [--skip-canvas] [--out <目录>]
 *   --skip-canvas  跳过专业画布（vendor + 内嵌 Node）；正式出包禁止跳过
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { install as installCanvas } from "./install-canvas.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: IS_WIN && cmd.endsWith(".cmd"), ...opts });
  if (r.status !== 0) throw new Error(`命令失败 (${r.status}): ${cmd} ${args.join(" ")}`);
  return r;
}
function which(cmd) {
  const r = spawnSync(IS_WIN ? "where" : "which", [cmd], { encoding: "utf-8" });
  const first = (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return r.status === 0 && first ? first : null;
}
const IGNORE = new Set([
  "__pycache__", ".git", "data", "downloads", "build", "node_modules",
  "app.res", "webview2_loader_bytes.h", "config.json",
]);
function copyTree(src, dst) {
  cpSync(src, dst, {
    recursive: true,
    filter: (p) => {
      const name = p.split(/[\\/]/).pop();
      return !IGNORE.has(name) && !/\.(pyc|zip|exe|apk|keystore|py)$/.test(name);
    },
  });
}
function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function assemble(out) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  copyTree(join(ROOT, "shell", "web"), join(out, "shell", "web"));
  if (existsSync(join(ROOT, "shell", "docs"))) {
    copyTree(join(ROOT, "shell", "docs"), join(out, "shell", "docs"));
  }
  copyTree(join(ROOT, "kernels"), join(out, "kernels"));
  copyTree(join(ROOT, "skills"), join(out, "skills"));
  mkdirSync(join(out, "launcher"), { recursive: true });
  for (const f of ["launcher.mjs", "reset-password.mjs", "run.sh", "start.sh", "stop.sh"]) {
    const src = join(ROOT, "launcher", f);
    if (existsSync(src)) copyFileSync(src, join(out, "launcher", f));
  }
  copyTree(join(ROOT, "launcher", "account-login"), join(out, "launcher", "account-login"));
  copyTree(join(ROOT, "launcher", "workbench-desktop"), join(out, "launcher", "workbench-desktop"));
  copyTree(join(ROOT, "launcher", "workbench-android"), join(out, "launcher", "workbench-android"));
  copyTree(join(ROOT, "docs"), join(out, "docs"));
  for (const f of ["README.md", "开发说明.md", "扩展说明.md", "VERSION", ".env.example", "package.json"]) {
    if (existsSync(join(ROOT, f))) copyFileSync(join(ROOT, f), join(out, f));
  }
  for (const d of ["data", "logs", "tmp", "runtime"]) mkdirSync(join(out, d), { recursive: true });
  writeFileSync(join(out, "data", ".gitkeep"), "");
  mkdirSync(join(out, "data", "canvas-pro"), { recursive: true });
  mkdirSync(join(out, "packaging"), { recursive: true });
  for (const f of ["install-canvas.mjs", "canvas-check.mjs", "build-green.mjs", "deploy-node.sh", "ecosystem.config.cjs", "CANVAS-PACKAGING.md"]) {
    const src = join(ROOT, "packaging", f);
    if (existsSync(src)) copyFileSync(src, join(out, "packaging", f));
  }
  // 安全检查：绝不带密钥/代理/画布私有数据（渠道密钥在 private/），且无 .py
  for (const bad of [".env", "upstream", "data/account-proxy.txt", "data/accounts.json",
                     "data/canvas-pro/private", "data/canvas-pro/projects"]) {
    if (existsSync(join(out, bad))) throw new Error(`绿色包不应包含 ${bad}`);
  }
  const pyFiles = walk(out).filter((p) => p.endsWith(".py"));
  if (pyFiles.length) throw new Error(`绿色包不应包含 Python 文件: ${pyFiles.join(", ")}`);
}

function buildBackend(out) {
  const backendDir = join(ROOT, "backend-node");
  const npm = IS_WIN ? "npm.cmd" : "npm";
  if (!existsSync(join(backendDir, "node_modules", "typescript"))) {
    run(npm, ["ci"], { cwd: backendDir });
  }
  run(npm, ["run", "build"], { cwd: backendDir });
  const dst = join(out, "backend-node");
  mkdirSync(dst, { recursive: true });
  copyTree(join(backendDir, "dist"), join(dst, "dist"));
  for (const f of ["package.json", "package-lock.json"]) {
    copyFileSync(join(backendDir, f), join(dst, f));
  }
  // 生产依赖现装进包（与构建机同平台；CI 双平台各建各的）
  run(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dst });
}

function buildNative(out, platform) {
  const src = join(ROOT, "launcher", "native", "main.cpp");
  if (platform === "windows") {
    const dst = join(out, "Muse2API.exe");
    const zig = which("zig");
    if (zig) {
      run(zig, ["c++", "-target", "x86_64-windows-gnu", "-O2", "-std=c++17", "-o", dst, src, "-static"]);
    } else if (which("cl")) {
      run("cl", ["/O2", "/EHsc", src, `/Fe:${dst}`]);
    } else {
      console.log("[build] 无 zig/cl，跳过 exe（CI 上构建）");
    }
  } else {
    const dst = join(out, "Muse2API");
    const cxx = which("g++") || which("c++");
    if (cxx) run(cxx, ["-O2", "-std=c++17", "-o", dst, src]);
    else console.log("[build] 无 g++，跳过原生启动器");
  }
}

function buildAccountLogin(out, platform) {
  if (platform !== "windows") return;
  const here = join(ROOT, "launcher", "account-login");
  const dst = join(out, "Muse账号登录器.exe");
  const zig = which("zig");
  if (zig) {
    run(zig, ["rc", "/c", "65001", "/I", ".", "app.rc", "app.res"], { cwd: here });
    run(zig, ["c++", "-target", "x86_64-windows-gnu", "-O2", "-std=c++17",
              "-o", dst, join(here, "main.cpp"), join(here, "app.res"),
              "-lws2_32", "-lwinhttp", "-lshell32", "-lgdi32", "-luser32",
              "-lkernel32", "-lole32", "-lcomdlg32",
              "-Wl,--subsystem,windows", "-static"]);
  } else {
    console.log("[build] 无 zig，跳过上号器 exe（CI 上构建）");
  }
  const ex = join(here, "config.example.json");
  if (existsSync(ex)) copyFileSync(ex, join(out, "config.example.json"));
}

function buildWorkbenchDesktop(out, platform) {
  if (platform !== "windows") return;
  if (!which("zig") && !which("cl")) {
    console.log("[build] 无 zig/cl，跳过工作台桌面版 exe（CI 上构建）");
    return;
  }
  run(process.execPath, [
    join(ROOT, "launcher", "workbench-desktop", "build-exe.mjs"),
    "--out", join(out, "Muse2API工作台.exe"),
  ]);
}

async function main(argv) {
  const args = { platform: IS_WIN ? "windows" : "linux", skipCanvas: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--platform") args.platform = argv[++i];
    else if (a === "--skip-canvas") args.skipCanvas = true;
    else if (a === "--out") args.out = argv[++i];
    else throw new Error(`未知参数: ${a}`);
  }
  if (!["windows", "linux"].includes(args.platform)) {
    throw new Error(`--platform 只能 windows|linux: ${args.platform}`);
  }
  const out = args.out ? resolve(args.out) : join(ROOT, "dist", `muse2api-green-${args.platform}`);
  assemble(out);
  buildBackend(out);
  if (args.skipCanvas) {
    console.log("[build] 已跳过专业画布（--skip-canvas），此包无画布 vendor");
  } else {
    await installCanvas(out, { platform: args.platform });
  }
  buildNative(out, args.platform);
  buildAccountLogin(out, args.platform);
  buildWorkbenchDesktop(out, args.platform);
  rmSync(join(out, "tmp"), { recursive: true, force: true });
  mkdirSync(join(out, "tmp"), { recursive: true });
  // 压缩：windows zip（bsdtar -a 按扩展名选格式）/ linux tar.gz
  const arc = args.platform === "windows" ? `${out}.zip` : `${out}.tar.gz`;
  rmSync(arc, { force: true });
  if (args.platform === "windows") {
    run("tar", ["-a", "-cf", arc, "-C", dirname(out), out.split(/[\\/]/).pop()]);
  } else {
    run("tar", ["-czf", arc, "-C", dirname(out), out.split(/[\\/]/).pop()]);
  }
  console.log(`[build] 完成：${out}\n[build] 压缩包：${arc}`);
}

main(process.argv.slice(2)).catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
