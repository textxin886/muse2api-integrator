/**
 * 无限画布子进程守护兜底：launcher 已拉起画布时本模块只探活不重复拉；
 * 探活持续失败（launcher 守护失效/面板直跑后端）才自己 spawn vendor 本体，
 * 崩溃退让重启。只绑回环端口，数据 data/canvas-pro。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./config.js";

export function superviseCanvas(
  config: AppConfig,
  log: (msg: string) => void,
): () => void {
  if (!config.canvasEnabled) return () => {};
  const upstream = new URL(config.canvasUpstream);
  const port = Number(upstream.port) || 17372;
  const entry = join(
    config.rootDir, "vendor", "infinite-canvas", "node_modules",
    "@basketikun", "infinite-canvas", "dist", "index.js",
  );
  let child: ChildProcess | null = null;
  let stopped = false;
  let delay = 2000;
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
    if (!existsSync(entry)) {
      log(`[canvas-supervisor] vendor 本体缺失 ${entry}，等 launcher 现装后重试`);
      timer = setTimeout(() => void tick(), 30000);
      return;
    }
    const dataDir = join(config.dataDir, "canvas-pro");
    mkdirSync(dataDir, { recursive: true });
    const env = { ...process.env };
    delete env.PORT; // 宝塔注入的 PORT 会污染画布配置口径
    const startedAt = Date.now();
    child = spawn(
      process.execPath,
      [entry, "serve", "--data-dir", dataDir, "--port", String(port)],
      { cwd: join(config.rootDir, "vendor", "infinite-canvas"), env, stdio: "inherit" },
    );
    log(`[canvas-supervisor] 已拉起无限画布 127.0.0.1:${port}`);
    child.once("exit", (code) => {
      child = null;
      if (stopped) return;
      if (Date.now() - startedAt > 60000) delay = 2000;
      log(`[canvas-supervisor] 画布子进程退出 code=${code}，${delay / 1000}s 后复探/重启`);
      timer = setTimeout(() => void tick(), delay);
      delay = Math.min(delay * 2, 30000);
    });
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (await healthy()) {
      delay = 2000;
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
