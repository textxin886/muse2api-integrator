#!/usr/bin/env node
/**
 * 构建 Muse2API工作台.exe（Windows 桌面壳，单文件、无黑窗）。
 * （原 build_exe.py 的 Node 等价实现。）
 *
 * 工具链二选一，自动探测：zig（推荐，交叉编译）或 MSVC cl + rc。
 * 版本号取仓库根 VERSION；图标/清单走 app.rc；构建前自动取
 * WebView2Loader 嵌入（fetch-webview2-loader.mjs，--no-loader 跳过）。
 * 用法：node build-exe.mjs [--out <路径>] [--no-loader]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const LIBS = ["ws2_32", "winhttp", "shell32", "gdi32", "user32", "kernel32", "ole32", "comctl32"];
const IS_WIN = process.platform === "win32";

function which(cmd) {
  const r = spawnSync(IS_WIN ? "where" : "which", [cmd], { encoding: "utf-8" });
  const first = (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return r.status === 0 && first ? first : null;
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`命令失败 (${r.status}): ${cmd} ${args.join(" ")}`);
}

function version() {
  const raw = readFileSync(join(ROOT, "VERSION"), "utf-8").trim().replace(/^v/, "");
  const nums = raw.split(".").slice(0, 3).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  while (nums.length < 3) nums.push(0);
  return { raw, nums };
}

const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const out = resolve(outIdx >= 0 ? argv[outIdx + 1] : join(HERE, "Muse2API工作台.exe"));
const noLoader = argv.includes("--no-loader");
mkdirSync(dirname(out), { recursive: true });

const { raw: ver, nums } = version();
writeFileSync(
  join(HERE, "version.inc"),
  "// 由 build-exe.mjs 按仓库根 VERSION 生成，勿手改版本号\n" +
    `#define WB_VER_MAJOR ${nums[0]}\n#define WB_VER_MINOR ${nums[1]}\n` +
    `#define WB_VER_PATCH ${nums[2]}\n#define WB_VER_STR "${ver}"\n`,
);
if (!noLoader) run(process.execPath, [join(HERE, "fetch-webview2-loader.mjs")]);

const zig = which("zig");
if (zig) {
  console.log(`[build] zig 交叉编译工作台桌面版 v${ver} → ${out}`);
  const res = join(HERE, "app.res");
  const r = spawnSync(zig, ["rc", "/c", "65001", "/I", ".", "app.rc", "app.res"], {
    cwd: HERE, encoding: "utf-8",
  });
  if (r.status !== 0 || !existsSync(res)) {
    throw new Error(`资源编译失败（zig rc）：\n${r.stdout}\n${r.stderr}`);
  }
  run(zig, ["c++", "-target", "x86_64-windows-gnu", "-O2", "-std=c++17",
            `-DWORKBENCH_VERSION="${ver}"`, "-o", out,
            join(HERE, "main.cpp"), res,
            ...LIBS.map((l) => `-l${l}`),
            "-Wl,--subsystem,windows", "-static"]);
} else if (which("cl") && which("rc")) {
  console.log(`[build] MSVC 编译工作台桌面版 v${ver} → ${out}`);
  run("rc", ["/nologo", "/c", "65001", "/I.", "/foapp.res", "app.rc"], { cwd: HERE });
  run("cl", ["/nologo", "/O2", "/EHsc", "/std:c++17", "/utf-8",
             `/DWORKBENCH_VERSION="${ver}"`, join(HERE, "main.cpp"),
             join(HERE, "app.res"), ...LIBS.map((l) => `${l}.lib`),
             "/link", "/SUBSYSTEM:WINDOWS", `/OUT:${out}`]);
} else {
  console.error("[build] 没找到 zig 或 MSVC（cl+rc），无法构建 exe。装 zig：https://ziglang.org/download/ 解压后把目录加进 PATH 再跑本脚本。");
  process.exit(1);
}
console.log(`[build] 完成：${out}（${Math.floor(statSync(out).size / 1024)} KB，单文件，放绿色包根目录双击运行）`);
