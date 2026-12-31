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
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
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

/** 从微软官方 NuGet 取 x64 WebView2Loader.dll 生成嵌入头文件。
 * 用 Node fetch + 内置 zip 解析，不依赖 PowerShell（CI 上 PS 取包失败过）。 */
async function fetchWebView2LoaderHdr(here) {
  const version = "1.0.2903.40";
  const url = `https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${version}`;
  console.log(`[build] 取 WebView2Loader ${version}（NuGet）…`);
  const r = await fetch(url, { redirect: "follow" });
  if (!r.ok) throw new Error(`NuGet 取 WebView2 包失败 HTTP ${r.status}`);
  const zip = Buffer.from(await r.arrayBuffer());
  const entry = "build/native/x64/WebView2Loader.dll";
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65536); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("NuGet 包不是有效 zip");
  const count = zip.readUInt16LE(eocd + 10);
  let off = zip.readUInt32LE(eocd + 16);
  let dll = null;
  for (let n = 0; n < count && off + 46 <= zip.length; n++) {
    if (zip.readUInt32LE(off) !== 0x02014b50) break;
    const method = zip.readUInt16LE(off + 10);
    const compSize = zip.readUInt32LE(off + 20);
    const nameLen = zip.readUInt16LE(off + 28);
    const extraLen = zip.readUInt16LE(off + 30);
    const commentLen = zip.readUInt16LE(off + 32);
    const localOff = zip.readUInt32LE(off + 42);
    const name = zip.subarray(off + 46, off + 46 + nameLen).toString("utf-8");
    if (name === entry) {
      const lNameLen = zip.readUInt16LE(localOff + 26);
      const lExtraLen = zip.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const comp = zip.subarray(start, start + compSize);
      dll = method === 0 ? Buffer.from(comp)
          : method === 8 ? inflateRawSync(comp) : null;
      break;
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  if (!dll || dll.length < 50000 || dll[0] !== 0x4d || dll[1] !== 0x5a)
    throw new Error("NuGet 包里没抽到有效的 x64 WebView2Loader.dll");
  const lines = ["// 由 packaging/build-green.mjs 生成，勿手改、勿进 git。",
                 "static const unsigned char kWebView2LoaderDll[] = {"];
  for (let i = 0; i < dll.length; i += 16) {
    lines.push("  " + [...dll.subarray(i, i + 16)]
      .map((b) => "0x" + b.toString(16).toUpperCase().padStart(2, "0")).join(",") + ",");
  }
  lines.push("};");
  writeFileSync(join(here, "webview2_loader_bytes.h"), lines.join("\n") + "\n");
  console.log(`[build] WebView2Loader 已嵌入头文件（${dll.length} 字节）`);
}

async function buildAccountLogin(out, platform) {
  if (platform !== "windows") return;
  const here = join(ROOT, "launcher", "account-login");
  const dst = join(out, "Muse账号登录器.exe");
  const zig = which("zig");
  if (zig) {
    // WebView2Loader 必须嵌入 exe：头文件不在 git 里，构建时现取。
    // 以前漏了这步，CI 出的登录器没带 loader，用户电脑有 Edge 也
    // 永远误报「没有内置浏览器」回退外部窗口。取不到就让构建失败，
    // 绝不静默出一个缺组件的 exe。
    const loaderHdr = join(here, "webview2_loader_bytes.h");
    if (!existsSync(loaderHdr)) await fetchWebView2LoaderHdr(here);
    if (!existsSync(loaderHdr) || statSync(loaderHdr).size < 10000)
      throw new Error("webview2_loader_bytes.h 缺失/过小，登录器会缺 WebView2Loader 组件，停止构建");
    run(zig, ["rc", "/c", "65001", "/I", ".", "app.rc", "app.res"], { cwd: here });
    run(zig, ["c++", "-target", "x86_64-windows-gnu", "-O2", "-std=c++17",
              "-o", dst, join(here, "main.cpp"), join(here, "app.res"),
              "-lws2_32", "-lwinhttp", "-lshell32", "-lgdi32", "-luser32",
              "-lkernel32", "-lole32", "-lcomdlg32", "-ladvapi32",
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
    "--out", join(out, "北晨工作台.exe"),
  ]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 内置 zip 写入（deflate）：顶层目录名保留，空目录也入包。 */
function writeZip(outDir, arc) {
  const top = basename(outDir);
  const entries = [];
  (function collect(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const rel = `${top}/${relative(outDir, p).split(sep).join("/")}`;
      if (e.isDirectory()) {
        entries.push({ name: `${rel}/`, data: null });
        collect(p);
      } else if (e.isFile()) {
        entries.push({ name: rel, data: readFileSync(p) });
      }
    }
  })(outDir);
  writeFileSync(arc, Buffer.alloc(0));
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf-8");
    const raw = data ?? Buffer.alloc(0);
    const comp = data && raw.length ? deflateRawSync(raw, { level: 6 }) : Buffer.alloc(0);
    const method = data && raw.length ? 8 : 0;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    appendFileSync(arc, Buffer.concat([local, nameBuf, comp]));
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cen, nameBuf]));
    offset += 30 + nameBuf.length + comp.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  appendFileSync(arc, Buffer.concat([cenBuf, end]));
  console.log(`[build] zip 完成：${entries.length} 条目，${Math.floor(statSync(arc).size / 1048576)}MB`);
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
  console.log("[build] 组装目录…");
  assemble(out);
  console.log("[build] 构建后端 + 生产依赖…");
  buildBackend(out);
  if (args.skipCanvas) {
    console.log("[build] 已跳过专业画布（--skip-canvas），此包无画布 vendor");
  } else {
    console.log("[build] 现装画布 vendor + 内嵌 Node…");
    await installCanvas(out, { platform: args.platform });
  }
  console.log("[build] 编译原生启动器…");
  buildNative(out, args.platform);
  console.log("[build] 编译上号器 exe（windows）…");
  await buildAccountLogin(out, args.platform);
  console.log("[build] 编译工作台桌面版 exe（windows）…");
  buildWorkbenchDesktop(out, args.platform);
  rmSync(join(out, "tmp"), { recursive: true, force: true });
  mkdirSync(join(out, "tmp"), { recursive: true });
  // 压缩：windows zip（内置写入器，不依赖系统 tar 口味）/ linux tar.gz
  const arc = args.platform === "windows" ? `${out}.zip` : `${out}.tar.gz`;
  rmSync(arc, { force: true });
  console.log(`[build] 压缩 ${arc}…`);
  if (args.platform === "windows") {
    writeZip(out, arc);
  } else {
    run("tar", ["-czf", arc, "-C", dirname(out), out.split(/[\\/]/).pop()]);
  }
  console.log(`[build] 完成：${out}\n[build] 压缩包：${arc}`);
}

main(process.argv.slice(2)).catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
