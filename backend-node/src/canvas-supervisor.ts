/**
 * 无限画布子进程守护兜底：launcher 已拉起画布时本模块只探活不重复拉
 * （launcher 给后端注入 MUSE_CANVAS_MANAGED=1，避免双守护抢
 * .canvas.lock 互相把对方顶成 WORKSPACE_LOCKED 退出、日志刷屏）；
 * 面板直跑后端（无 launcher）时探活持续失败才自己 spawn vendor 本体。
 * vendor 完整性预检：入口 index.js 与 dist/ui/index.html 都须存在且
 * 非空——只查入口会漏掉 ui 缺失/为空时本体启动即 ENOENT 崩溃循环、
 * /create 代理到空内容的问题。子进程 stdout/stderr 落 logs/canvas.log，
 * 连续快速崩溃后自动加 --skip-plugins 兜底（第三方插件拖崩本体时
 * 画布仍能打开，数据与启用选择保留）。
 * 只绑回环端口，数据 data/canvas-pro。
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./config.js";

export interface CanvasVendorState {
  entry: string;
  uiIndex: string;
  ok: boolean;
  reason: string;
}

export function canvasVendorState(rootDir: string): CanvasVendorState {
  const dist = join(
    rootDir, "vendor", "infinite-canvas", "node_modules",
    "@basketikun", "infinite-canvas", "dist",
  );
  const entry = join(dist, "index.js");
  const uiIndex = join(dist, "ui", "index.html");
  const nonEmpty = (p: string): boolean => {
    try {
      return existsSync(p) && statSync(p).size > 0;
    } catch {
      return false;
    }
  };
  if (!nonEmpty(entry)) {
    return { entry, uiIndex, ok: false, reason: `vendor 本体入口缺失或为空: ${entry}` };
  }
  if (!nonEmpty(uiIndex)) {
    return { entry, uiIndex, ok: false, reason: `vendor 画布界面缺失或为空: ${uiIndex}（需重装 vendor）` };
  }
  return { entry, uiIndex, ok: true, reason: "" };
}

export function superviseCanvas(
  config: AppConfig,
  log: (msg: string) => void,
): () => void {
  if (!config.canvasEnabled) return () => {};
  if (process.env.MUSE_CANVAS_MANAGED === "1") {
    log("[canvas-supervisor] launcher 守护画布中，后端只探活不重复拉起");
    return () => {};
  }
  const upstream = new URL(config.canvasUpstream);
  const port = Number(upstream.port) || 17372;
  let child: ChildProcess | null = null;
  let stopped = false;
  let delay = 2000;
  let quickCrashes = 0;
  let timer: NodeJS.Timeout | null = null;

  const healthy = async (): Promise<boolean> => {
    try {
      const r = await fetch(`${config.canvasUpstream}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      await r.arrayBuffer().catch(() => undefined);
      return r.status === 200;
    } catch {
      return false;
    }
  };

  const launch = (): void => {
    if (stopped || child) return;
    const vendor = canvasVendorState(config.rootDir);
    if (!vendor.ok) {
      log(`[canvas-supervisor] ${vendor.reason}，等现装后重试`);
      timer = setTimeout(() => void tick(), 30000);
      return;
    }
    const dataDir = join(config.dataDir, "canvas-pro");
    mkdirSync(dataDir, { recursive: true });
    const env = { ...process.env };
    delete env.PORT; // 宝塔注入的 PORT 会污染画布配置口径
    const args = [
      vendor.entry, "serve", "--data-dir", dataDir, "--port", String(port),
    ];
    if (quickCrashes >= 3) args.push("--skip-plugins");
    const startedAt = Date.now();
    let logFd: number | null = null;
    try {
      const logsDir = join(config.rootDir, "logs");
      mkdirSync(logsDir, { recursive: true });
      logFd = openSync(join(logsDir, "canvas.log"), "a");
      writeSync(
        logFd,
        `\n[canvas-supervisor] ${new Date().toISOString()} 拉起画布 127.0.0.1:${port}` +
          `${quickCrashes >= 3 ? "（--skip-plugins 兜底）" : ""}\n`,
      );
    } catch {
      logFd = null;
    }
    child = spawn(process.execPath, args, {
      cwd: join(config.rootDir, "vendor", "infinite-canvas"),
      env,
      stdio: logFd !== null ? ["ignore", logFd, logFd] : "inherit",
    });
    log(`[canvas-supervisor] 已拉起无限画布 127.0.0.1:${port}`);
    child.once("error", (e) => {
      log(`[canvas-supervisor] 画布子进程 spawn 失败: ${e.message}`);
    });
    child.once("exit", (code) => {
      child = null;
      if (logFd !== null) { try { closeSync(logFd); } catch { /* 已关 */ } }
      if (stopped) return;
      if (Date.now() - startedAt > 60000) {
        delay = 2000;
        quickCrashes = 0;
      } else {
        quickCrashes += 1;
      }
      log(
        `[canvas-supervisor] 画布子进程退出 code=${code}（连续快速崩溃 ${quickCrashes} 次，` +
          `日志 logs/canvas.log），${delay / 1000}s 后复探/重启`,
      );
      timer = setTimeout(() => void tick(), delay);
      delay = Math.min(delay * 2, 30000);
    });
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (await healthy()) {
      delay = 2000;
      quickCrashes = 0;
      timer = setTimeout(() => void tick(), 15000);
      return;
    }
    launch();
  };

  // 给 launcher 先拉起的机会，5s 后仍不健康才兜底
  timer = setTimeout(() => void tick(), 5000);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (child && child.exitCode === null) child.kill("SIGTERM");
  };
}
