/**
 * 真实 executor 的账号池文件存储（第三阶段 A 路）。
 *
 * 口径对齐 Python：
 * - accounts.py：data/accounts.json 顶层 list 或 {"accounts":[...]}
 *   包装都认，读到哪种写回哪种、包装其它键与账号未知字段原样保留；
 *   原子写（同目录 tmp + fsync + rename）、0600；文件损坏抛错且
 *   绝不覆盖原文件。每次操作重新读盘，避免内存旧快照冲掉外部写入。
 * - protocol_kernel._load_raw_account：data/accounts.json 缺失时
 *   回退 data/data/accounts.json 嵌套布局。
 * - main.py proxy.json：{"global": 代理URL, "overrides": [账号id]}；
 *   全局代理平时由 main 同步进跟随账号的 proxy 字段，executor 读
 *   账号 proxy 为主，账号无代理且不在 overrides 时回退 global，
 *   与 _accounts_enriched 的 proxy_source 推导一致。
 * - sessions.json（protocol_kernel._save_session）：{"<aid>:<scope>":
 *   session_id}，0600 原子写。
 *
 * 本文件只在服务端内部持有 cookie/代理明文，绝不打印、不进日志。
 * 对外脱敏视图复用 store.ts 的 publicAccount / quotaOverview。
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cookieHeader, proxyUrl } from "../protocol/transport.js";
import type { AccountPool, AccountRecord } from "../protocol/types.js";

export type JsonObject = Record<string, unknown>;

/** 可注入账号存储的最小形状（scheduler AccountPool 同形，raw 含登录态）。 */
export interface ExecutorAccountsStore extends AccountPool {
  /** 可选别名：与 listAccounts 二选一，返回原始账号（含 cookies/proxy）。 */
  listRawAccounts?: () => AccountRecord[];
  /** 账号有效代理（含全局回退）；缺省时 executor 用 proxyUrl(account)。 */
  effectiveProxyUrl?: (account: AccountRecord) => string;
}

export interface ExecutorPaths {
  dataDir: string;
  accountsFile: string;
  mediaDir: string;
  sessionsFile: string;
  proxyFile: string;
}

export interface ExecutorPathOptions {
  dataDir?: string;
  accountsFile?: string;
  mediaDir?: string;
  sessionsFile?: string;
  proxyFile?: string;
}

/** src/executor/accounts.ts -> backend-node 上一级为工程根（dist/src 同理）。 */
function defaultRootDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const backendNode = here.endsWith(join("dist", "src", "executor"))
    ? resolve(here, "..", "..", "..")
    : resolve(here, "..", "..");
  return dirname(backendNode);
}

export function resolveExecutorPaths(
  opts: ExecutorPathOptions = {},
): ExecutorPaths {
  const dataDir = resolve(
    opts.dataDir ?? process.env.MUSE2API_HOME ?? join(defaultRootDir(), "data"),
  );
  let accountsFile = opts.accountsFile
    ? resolve(opts.accountsFile)
    : process.env.MUSE_ACCOUNTS_FILE
      ? resolve(process.env.MUSE_ACCOUNTS_FILE)
      : join(dataDir, "accounts.json");
  if (!opts.accountsFile && !process.env.MUSE_ACCOUNTS_FILE) {
    const nested = join(dataDir, "data", "accounts.json");
    if (!existsSync(accountsFile) && existsSync(nested)) {
      accountsFile = nested;
    }
  }
  return {
    dataDir,
    accountsFile,
    mediaDir: resolve(opts.mediaDir ?? join(dataDir, "media")),
    sessionsFile: resolve(opts.sessionsFile ?? join(dataDir, "sessions.json")),
    proxyFile: resolve(opts.proxyFile ?? join(dataDir, "proxy.json")),
  };
}

export class ExecutorStoreError extends Error {
  status = 400;
  code = "accounts_store_error";
}

/** 原子写 JSON：tmp + fsync + rename，0600（accounts.py / context.ts 同口径）。 */
export function writeJsonAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(
    dirname(file),
    `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf-8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* Windows 等平台尽力而为 */
    }
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        /* 尽力清理 */
      }
    }
  }
}

interface AccountsDoc {
  accounts: AccountRecord[];
  wrapper: JsonObject | null;
}

export class FileAccountsStore implements ExecutorAccountsStore {
  constructor(readonly paths: ExecutorPaths) {}

  private readDoc(): AccountsDoc {
    const file = this.paths.accountsFile;
    if (!existsSync(file)) return { accounts: [], wrapper: null };
    let raw: string;
    try {
      raw = readFileSync(file, "utf-8");
    } catch (e) {
      throw new ExecutorStoreError(
        `读 accounts.json 失败：${(e as Error).message}`,
      );
    }
    if (!raw.trim()) return { accounts: [], wrapper: null };
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new ExecutorStoreError(
        "accounts.json 不是合法 JSON，未覆盖原文件",
      );
    }
    if (Array.isArray(data)) {
      return { accounts: data as AccountRecord[], wrapper: null };
    }
    if (data && typeof data === "object") {
      const wrapper = data as JsonObject;
      if (!Array.isArray(wrapper.accounts)) {
        throw new ExecutorStoreError(
          "accounts.json 顶层 dict 缺 accounts 列表，未覆盖",
        );
      }
      return { accounts: wrapper.accounts as AccountRecord[], wrapper };
    }
    throw new ExecutorStoreError("accounts.json 顶层应为列表，未覆盖");
  }

  /** 原始账号（内部用，含 cookies/proxy 明文，不得外泄）。 */
  listAccounts(): AccountRecord[] {
    return this.readDoc().accounts.filter(
      (a) => a && typeof a === "object" && typeof a.id === "string" && a.id,
    );
  }

  listRawAccounts(): AccountRecord[] {
    return this.listAccounts();
  }

  updateAccount(id: string, patch: Partial<AccountRecord>): void {
    const doc = this.readDoc();
    const target = doc.accounts.find((a) => a && a.id === id);
    if (!target) return;
    Object.assign(target, patch);
    writeJsonAtomic(
      this.paths.accountsFile,
      doc.wrapper ? { ...doc.wrapper, accounts: doc.accounts } : doc.accounts,
    );
  }

  /** data/proxy.json 全局代理状态（main.py _proxy_state）。 */
  proxyState(): { global: string; overrides: string[] } {
    try {
      const d = JSON.parse(
        readFileSync(this.paths.proxyFile, "utf-8"),
      ) as JsonObject;
      return {
        global: typeof d.global === "string" ? d.global : "",
        overrides: Array.isArray(d.overrides)
          ? d.overrides.map((x) => String(x))
          : [],
      };
    } catch {
      return { global: "", overrides: [] };
    }
  }

  /** 账号有效代理：账号 proxy 优先，无代理且非单独覆盖时跟随全局。 */
  effectiveProxyUrl(account: AccountRecord): string {
    const own = proxyUrl(account);
    if (own) return own;
    const st = this.proxyState();
    if (st.global && !st.overrides.includes(account.id)) return st.global;
    return "";
  }
}

/** 账号 cookie 头：cookies dict 优先，回退 cookie_header 字段（accounts.py）。 */
export function accountCookieHeader(account: AccountRecord): string {
  const fromDict = cookieHeader(account);
  if (fromDict) return fromDict;
  const raw = (account as JsonObject).cookie_header;
  return typeof raw === "string" ? raw : "";
}

export function accountHasLogin(account: AccountRecord): boolean {
  return accountCookieHeader(account).trim().length > 0;
}

/** session 映射落盘（protocol_kernel._load_sessions/_save_session）。 */
export class FileSessionStore {
  constructor(private readonly file: string) {}

  private load(): Record<string, string> {
    try {
      const d = JSON.parse(readFileSync(this.file, "utf-8")) as unknown;
      if (!d || typeof d !== "object" || Array.isArray(d)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(d as JsonObject)) {
        if (typeof v === "string" && v) out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  get(key: string): string | null {
    return this.load()[key] ?? null;
  }

  set(key: string, sessionId: string | null): void {
    const d = this.load();
    if (sessionId) d[key] = sessionId;
    else delete d[key];
    try {
      writeJsonAtomic(this.file, d);
    } catch {
      /* 落盘失败不拖垮当次请求（Python 版同口径） */
    }
  }
}

export interface SessionStore {
  get(key: string): string | null;
  set(key: string, sessionId: string | null): void;
}
