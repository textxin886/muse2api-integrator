/**
 * 配置解析（A 路骨架）。
 *
 * 口径对齐 Python 版（docs/FASTIFY-MIGRATION.md §7）：
 * - 管理密钥：进程环境 MUSE2API_KEY / UPSTREAM_API_KEY 优先，
 *   其次工程根 .env 的 MUSE2API_KEY（auth.py `_api_key_ok` 同源）。
 * - 端口：MUSE2API_PORT / SHELL_PORT，默认 18610；绑定 MUSE2API_HOST /
 *   SHELL_HOST / HOST，默认 127.0.0.1（宝塔反代口径，18610 不直接对外）。
 * - 数据目录默认 <root>/data，MUSE2API_HOME 可外置；前端默认 <root>/shell/web。
 * - 无限画布本体只绑回环，默认 http://127.0.0.1:17372
 *   （CANVAS_PRO_INTERNAL_PORT 可改端口，canvasUpstream 可整体注入）。
 * buildApp(opts) 注入优先于环境变量，便于测试隔离。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface AppOptions {
  /** 工程根（data/、shell/web、.env 的基准）；默认按本文件位置推导 */
  rootDir?: string;
  /** 数据目录（auth.json / accounts.json 等）；默认 <root>/data 或 MUSE2API_HOME */
  dataDir?: string;
  /** 前端静态目录；默认 <root>/shell/web */
  webDir?: string;
  /** 管理密钥；显式传 "" 表示未配置（不回落环境变量） */
  adminKey?: string;
  /** 无限画布上游基址，如 http://127.0.0.1:17372 */
  canvasUpstream?: string;
  host?: string;
  port?: number;
  /** .env 路径；默认 <root>/.env */
  envFile?: string;
  /** accounts.json 路径覆盖（等价 MUSE_ACCOUNTS_FILE） */
  accountsFile?: string;
  logger?: boolean;
  /** executor 注入覆盖（测试）；"mock" 强制 mock，未传默认真实 */
  executor?: unknown;
}

export interface AppConfig {
  rootDir: string;
  dataDir: string;
  webDir: string;
  envFile: string;
  accountsFile: string | null;
  adminKey: string;
  canvasUpstream: string;
  canvasProxyPort: number;
  canvasEnabled: boolean;
  host: string;
  port: number;
  logger: boolean;
}

/** backend-node/src/config.ts -> 上三级为工程根（dist/src 同理） */
function defaultRootDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // tsx 直跑：here=backend-node/src；构建后：here=backend-node/dist/src
  const backendNode = here.endsWith(join("dist", "src"))
    ? resolve(here, "..", "..")
    : resolve(here, "..");
  return dirname(backendNode);
}

function envInt(name: string, fallback: number): number {
  const v = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** 读 .env（剥引号、忽略注释行），口径同 main.py `_read_env`。 */
export function readEnvFile(envFile: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(envFile)) return out;
  let text = "";
  try {
    text = readFileSync(envFile, "utf-8");
  } catch {
    return out;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function resolveConfig(opts: AppOptions = {}): AppConfig {
  const rootDir = resolve(opts.rootDir ?? defaultRootDir());
  const envFile = resolve(opts.envFile ?? join(rootDir, ".env"));
  const fileEnv = readEnvFile(envFile);

  const dataDir = resolve(
    opts.dataDir ?? process.env.MUSE2API_HOME ?? join(rootDir, "data"),
  );
  const webDir = resolve(opts.webDir ?? join(rootDir, "shell", "web"));

  const adminKey =
    opts.adminKey !== undefined
      ? opts.adminKey
      : process.env.MUSE2API_KEY ||
        process.env.UPSTREAM_API_KEY ||
        fileEnv.MUSE2API_KEY ||
        "";

  const canvasInternalPort = envInt("CANVAS_PRO_INTERNAL_PORT", 17372);
  const canvasUpstream = (
    opts.canvasUpstream ?? `http://127.0.0.1:${canvasInternalPort}`
  ).replace(/\/+$/, "");

  const port =
    opts.port ??
    (envInt("MUSE2API_PORT", 0) ||
      envInt("SHELL_PORT", 0) ||
      envInt("PORT", 0) ||
      18610);
  const host =
    opts.host ??
    process.env.MUSE2API_HOST ??
    process.env.SHELL_HOST ??
    process.env.HOST ??
    "127.0.0.1";

  return {
    rootDir,
    dataDir,
    webDir,
    envFile,
    accountsFile: opts.accountsFile
      ? resolve(opts.accountsFile)
      : process.env.MUSE_ACCOUNTS_FILE
        ? resolve(process.env.MUSE_ACCOUNTS_FILE)
        : null,
    adminKey,
    canvasUpstream,
    canvasProxyPort: envInt("CANVAS_PRO_PROXY_PORT", 18611),
    canvasEnabled: (process.env.CANVAS_PRO_ENABLED ?? "1") !== "0",
    host,
    port,
    logger: opts.logger ?? false,
  };
}
