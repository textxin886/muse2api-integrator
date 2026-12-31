#!/usr/bin/env node
/**
 * 绿色包/源码启动器（Win/Linux 同一份逻辑，Node 版；原 launcher.py 已删）。
 *
 * 定版要求：所有环境依赖都在项目目录内，不占 C 盘/其他盘，不写系统环境变量。
 * - HOME / XDG_* / TEMP 全部指向包内 data/home、tmp/
 * - Node 用包内 runtime/node（原生 exe 拉起本脚本时即 process.execPath），
 *   后端 Fastify（backend-node/dist），协议直连内核随包自研，不开无头浏览器
 * - 无限画布 vendor 存在时一并拉起（只绑 127.0.0.1:17372，同源代理对外）
 * - 数据 data/、配置 .env 在包内，删文件夹即卸载干净
 * 用法：node launcher/launcher.mjs [--no-browser] [--port 18610]
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";

function applyPendingExe() {
  // 一键更新留下的 <名字>.exe.new 在启动时换上（运行中 exe 可改名）。
  for (const name of readdirSync(ROOT)) {
    if (name.endsWith(".exe.old")) {
      try { rmSync(join(ROOT, name)); } catch { /* 还在运行，下次再清 */ }
    }
  }
  for (const name of readdirSync(ROOT)) {
    if (!name.endsWith(".exe.new")) continue;
    const dst = join(ROOT, name.slice(0, -4));
    const bak = join(ROOT, name.slice(0, -4) + ".old");
    try {
      if (existsSync(dst)) renameSync(dst, bak);
      renameSync(join(ROOT, name), dst);
      console.log(`[launcher] 已换新版 ${name.slice(0, -4)}（一键更新）`);
    } catch (e) {
      console.log(`[launcher] ${name.slice(0, -4)} 换新版失败（${e.message}），下次启动再试`);
      if (!existsSync(dst) && existsSync(bak)) {
        try { renameSync(bak, dst); } catch { /* 忽略 */ }
      }
    }
  }
}

function portableEnv() {
  const home = join(ROOT, "data", "home");
  const tmp = join(ROOT, "tmp");
  for (const d of [home, tmp, join(ROOT, "logs"), join(ROOT, "data")]) {
    mkdirSync(d, { recursive: true });
  }
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
  };
}

function ensureEnvFile() {
  const p = join(ROOT, ".env");
  const vals = {};
  if (existsSync(p)) {
    for (const line of readFileSync(p, "utf-8").split(/\r?\n/)) {
      const i = line.indexOf("=");
      if (i > 0 && !line.trim().startsWith("#")) {
        vals[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
    }
  }
  if (!vals.MUSE2API_KEY) {
    vals.MUSE2API_KEY = "m2a_" + randomBytes(24).toString("base64url");
    vals.MUSE2API_HOST ??= "127.0.0.1";
    vals.MUSE2API_PORT ??= "18610";
    vals.MUSE2API_CONCURRENCY ??= "1";
    writeFileSync(p, Object.entries(vals).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
    console.log("=".repeat(60));
    console.log("[launcher] 首次运行：已生成管理密钥并写入 .env");
    console.log(`[launcher] 管理密钥（登录器 API Key / 客户端密钥都填它）: ${vals.MUSE2API_KEY}`);
    console.log("[launcher] 工作台地址: http://127.0.0.1:18610");
    console.log("[launcher] 密钥也可在 .env 的 MUSE2API_KEY 查看，请妥善保管");
    console.log("=".repeat(60));
  }
  return vals;
}

/** 内核/技能清单就绪状态（只剩本地项；pip 内核已随 Python 删除）。 */
function ensureKernelsReady() {
  const results = {};
  const kernelsDir = join(ROOT, "kernels");
  if (existsSync(kernelsDir)) {
    for (const name of readdirSync(kernelsDir)) {
      const mf = join(kernelsDir, name, "kernel.json");
      if (!existsSync(mf)) continue;
      try {
        const m = JSON.parse(readFileSync(mf, "utf-8"));
        const r = m.path ? existsSync(join(ROOT, m.path)) : true;
        results[m.id] = r;
        console.log(`[launcher] 内核 ${m.name || m.id}: ${r ? "就绪" : "未就绪"}`);
      } catch { /* 清单损坏不阻断启动 */ }
    }
  }
  const skillsDir = join(ROOT, "skills");
  if (existsSync(skillsDir)) {
    for (const name of readdirSync(skillsDir)) {
      if (name.startsWith("_")) continue;
      const sf = join(skillsDir, name, "skill.json");
      if (!existsSync(sf)) continue;
      try {
        const m = JSON.parse(readFileSync(sf, "utf-8"));
        results["skill:" + (m.name || name)] = true;
        console.log(`[launcher] 技能 ${m.name || name}: 就绪`);
      } catch { /* 同上 */ }
    }
  }
  try {
    writeFileSync(
      join(ROOT, "data", ".kernels-ready.json"),
      JSON.stringify(results),
    );
  } catch { /* 忽略 */ }
}

async function waitHealth(url, timeoutS = 60) {
  const end = Date.now() + timeoutS * 1000;
  while (Date.now() < end) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch { /* 继续等 */ }
    await new Promise((res) => setTimeout(res, 1000));
  }
  return false;
}

function checkUpdateAsync() {
  (async () => {
    try {
      const cur = readFileSync(join(ROOT, "VERSION"), "utf-8").trim();
      const r = await fetch(
        "https://api.github.com/repos/textxin886/muse2api-integrator/releases/latest",
        {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "muse2api-integrator",
          },
          signal: AbortSignal.timeout(8000),
        },
      );
      const j = await r.json();
      const latest = String(j.tag_name || "").replace(/^v/, "");
      const vt = (v) => v.split(".").slice(0, 3).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
      const [a, b] = [vt(latest), vt(cur)];
      const newer = a.some((x, i) => x > b[i] && a.slice(0, i).every((y, k) => y === b[k]));
      if (latest && newer) {
        console.log(`\n[launcher] ★ 本体有新版本 v${latest}（当前 v${cur}）`);
        console.log("[launcher] 打开工作台点「有新版」即可一键更新，不用去 GitHub 手动下载覆盖");
      } else {
        console.log(`[launcher] 本体 v${cur} 已是最新`);
      }
    } catch { /* 无网/无 Release 静默 */ }
  })();
}

function openBrowser(url) {
  const cmd = IS_WIN ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = IS_WIN ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
}

function runSync(cmd, args, cwd, env) {
  return new Promise((res) => {
    const p = spawn(cmd, args, { cwd, env, stdio: "inherit", shell: IS_WIN });
    p.once("error", () => res(1));
    p.once("exit", (c) => res(c ?? 1));
  });
}

/** 宝塔面板单项目形态：根目录 npm run start 即可。缺构建产物时首跑自动
 * npm ci + build（绿色包/Docker 已带 dist，不触发）。 */
async function ensureBackendBuilt(env) {
  const serverEntry = join(ROOT, "backend-node", "dist", "src", "server.js");
  if (existsSync(serverEntry)) return serverEntry;
  const backendDir = join(ROOT, "backend-node");
  console.log("[launcher] 缺 backend-node/dist，首跑自动构建（npm ci + build）…");
  const npm = IS_WIN ? "npm.cmd" : "npm";
  if (!existsSync(join(backendDir, "node_modules", "typescript"))) {
    if ((await runSync(npm, ["ci"], backendDir, env)) !== 0) return null;
  }
  if ((await runSync(npm, ["run", "build"], backendDir, env)) !== 0) return null;
  return existsSync(serverEntry) ? serverEntry : null;
}

const CANVAS_DIST = join(
  ROOT, "vendor", "infinite-canvas", "node_modules",
  "@basketikun", "infinite-canvas", "dist",
);
const CANVAS_ENTRY = join(CANVAS_DIST, "index.js");
const CANVAS_UI_INDEX = join(CANVAS_DIST, "ui", "index.html");

/** vendor 完整性：入口与界面 index.html 都须存在且非空。
 * 只查入口会漏掉 ui 缺失/为空（同步恢复不完整）时本体启动即
 * ENOENT 崩溃循环、/create 内容为空的问题；不完整就重装 vendor。 */
function canvasVendorOk() {
  const nonEmpty = (f) => {
    try { return existsSync(f) && statSync(f).size > 0; } catch { return false; }
  };
  return nonEmpty(CANVAS_ENTRY) && nonEmpty(CANVAS_UI_INDEX);
}

/** 无限画布子进程守护：缺 vendor 时后台现装（系统 Node），崩溃退让重启。
 * 只绑 127.0.0.1:CANVAS_PRO_INTERNAL_PORT(17372)，工作台同源代理对外；
 * CANVAS_PRO_ENABLED=0 时不拉起。stop() 后不再重启。 */
function superviseCanvas(env, state) {
  if ((env.CANVAS_PRO_ENABLED ?? "1") === "0") {
    console.log("[launcher] CANVAS_PRO_ENABLED=0，不拉起无限画布");
    return;
  }
  const dataDir = env.MUSE2API_HOME || join(ROOT, "data");
  let delay = 2000;
  let quickCrashes = 0;
  const launch = async () => {
    if (state.stopping) return;
    if (!canvasVendorOk()) {
      console.log("[launcher] 专业画布 vendor 缺失或不完整（入口/ui），后台现装（install-canvas --system-node）…");
      const code = await runSync(
        process.execPath,
        [join(ROOT, "packaging", "install-canvas.mjs"), "--root", ROOT, "--system-node"],
        ROOT,
        env,
      );
      if (code !== 0 || !canvasVendorOk()) {
        console.log("[launcher] 画布 vendor 现装失败，工作台其余功能不受影响；60 秒后重试");
        state.timer = setTimeout(launch, 60000);
        return;
      }
    }
    if (state.stopping) return;
    mkdirSync(join(dataDir, "canvas-pro"), { recursive: true });
    const startedAt = Date.now();
    const canvasEnv = { ...env };
    delete canvasEnv.PORT; // 宝塔注入的 PORT 会污染画布配置口径
    const args = [CANVAS_ENTRY, "serve", "--data-dir", join(dataDir, "canvas-pro"),
      "--port", String(env.CANVAS_PRO_INTERNAL_PORT || 17372)];
    // 第三方插件拖崩本体时兜底跳过插件，画布仍能打开（数据保留）
    if (quickCrashes >= 3) args.push("--skip-plugins");
    let logFd = null;
    try {
      mkdirSync(join(ROOT, "logs"), { recursive: true });
      logFd = openSync(join(ROOT, "logs", "canvas.log"), "a");
      writeSync(logFd, `\n[launcher] ${new Date().toISOString()} 拉起画布${quickCrashes >= 3 ? "（--skip-plugins 兜底）" : ""}\n`);
    } catch { logFd = null; }
    const canvas = spawn(process.execPath, args, {
      cwd: join(ROOT, "vendor", "infinite-canvas"), env: canvasEnv,
      stdio: logFd !== null ? ["ignore", logFd, logFd] : "inherit",
    });
    state.canvas = canvas;
    canvas.once("error", (e) => console.log(`[launcher] 画布子进程 spawn 失败：${e.message}`));
    canvas.once("exit", (code) => {
      state.canvas = null;
      if (logFd !== null) { try { closeSync(logFd); } catch { /* 已关 */ } }
      if (state.stopping) return;
      if (Date.now() - startedAt > 60000) { delay = 2000; quickCrashes = 0; }
      else quickCrashes += 1;
      console.log(`[launcher] 无限画布子进程退出（code=${code}，连续快速崩溃 ${quickCrashes} 次，日志 logs/canvas.log），${delay / 1000} 秒后重启`);
      state.timer = setTimeout(launch, delay);
      delay = Math.min(delay * 2, 30000);
    });
  };
  void launch();
}

async function main() {
  const argv = process.argv.slice(2);
  const noBrowser = argv.includes("--no-browser");
  const portIdx = argv.indexOf("--port");

  applyPendingExe();
  const env = portableEnv();
  checkUpdateAsync();
  const vals = ensureEnvFile();
  ensureKernelsReady();
  // 环境变量口径：进程环境 > .env > 默认（宝塔面板/PM2 注入优先）。
  // 管理密钥由部署侧生成写入服务器 .env（不进 git）；本地首跑自动生成。
  const port =
    (portIdx >= 0 && Number.parseInt(argv[portIdx + 1], 10)) ||
    Number.parseInt(process.env.MUSE2API_PORT || "", 10) ||
    Number.parseInt(process.env.PORT || "", 10) ||
    Number.parseInt(vals.MUSE2API_PORT || "", 10) ||
    18610;
  Object.assign(env, {
    MUSE2API_HOST: process.env.MUSE2API_HOST || vals.MUSE2API_HOST || "127.0.0.1",
    MUSE2API_PORT: String(port),
    MUSE2API_KEY: process.env.MUSE2API_KEY || vals.MUSE2API_KEY,
    MUSE2API_HOME: process.env.MUSE2API_HOME || join(ROOT, "data"),
    // launcher 守护画布，后端 supervisor 只探活不双拉（防抢 .canvas.lock）
    MUSE_CANVAS_MANAGED: "1",
  });

  const serverEntry = await ensureBackendBuilt(env);
  if (!serverEntry) {
    console.error(
      "[launcher] 后端构建失败：手动跑 npm --prefix backend-node ci && npm --prefix backend-node run build 后重试",
    );
    process.exit(1);
  }
  const backend = spawn(process.execPath, [serverEntry], {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  const state = { stopping: false, canvas: null, timer: null };
  superviseCanvas(env, state);

  const url = `http://127.0.0.1:${port}/`;
  if (await waitHealth(url + "api/health", 60)) {
    console.log(`[launcher] 工作台已就绪：${url}（Ctrl+C 退出）`);
    console.log("[launcher] 管理密钥在 .env 的 MUSE2API_KEY（登录器/客户端填它）");
    if (!noBrowser) openBrowser(url);
  } else {
    console.log("[launcher] 后端未在 60 秒内就绪，请看上方日志");
  }

  const stop = () => {
    if (state.stopping) return;
    state.stopping = true;
    if (state.timer) clearTimeout(state.timer);
    if (state.canvas && state.canvas.exitCode === null) state.canvas.kill("SIGTERM");
    if (backend.exitCode === null) backend.kill("SIGTERM");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let code = await new Promise((res) => backend.once("exit", (c) => res(c ?? 0)));
  while (code === 75 && !state.stopping) {
    // 热更新重启：换上 .exe.new 后拉起新版后端
    applyPendingExe();
    console.log("[launcher] 热更新重启后端…");
    const again = spawn(process.execPath, [serverEntry], { cwd: ROOT, env, stdio: "inherit" });
    state.backend = again;
    code = await new Promise((res) => again.once("exit", (c) => res(c ?? 0)));
  }
  stop();
  process.exit(code);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
