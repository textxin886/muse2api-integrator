/**
 * SQLite 数据层（主人定版混合方案）：
 * - 入库：任务记录（tasks/gen_jobs/group_tasks/video_tasks 四类）、
 *   媒体索引、台账、登录会话。WAL + 事务写入。
 * - 不入库：.env、外部渠道、账号凭据等配置类继续文件；画布本体
 *   存储不动；媒体文件本体仍在 data/media，库里只存索引。
 * - 引擎：Node 内置 node:sqlite（Node >=22.5，服务器 v24），零新依赖，
 *   打包形态（绿色包/exe 内嵌 Node）同运行时可用。
 * - 首次启动自动导入旧 JSON（tasks.json 等），旧文件保留不删作备份；
 *   meta 表记迁移标记，重复启动不重复导入。
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type JsonObject = Record<string, unknown>;
export type TaskKind = "tasks" | "gen_jobs" | "group_tasks" | "video_tasks";

interface Stmt {
  run(...args: unknown[]): { changes: number };
  get(...args: unknown[]): Record<string, unknown> | undefined;
  all(...args: unknown[]): Record<string, unknown>[];
}
interface DbHandle {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}

const require_ = createRequire(import.meta.url);

function openDb(file: string): DbHandle {
  const { DatabaseSync } = require_("node:sqlite") as {
    DatabaseSync: new (path: string) => DbHandle;
  };
  return new DatabaseSync(file);
}

const LEGACY_TASKS: Array<[TaskKind, string]> = [
  ["tasks", "tasks.json"],
  ["gen_jobs", "gen_jobs.json"],
  ["group_tasks", "group_tasks.json"],
  ["video_tasks", "video_tasks.json"],
];

export interface MediaEntry {
  name: string;
  kind: string;
  size: number;
  mtime: number;
}

export class AppDb {
  readonly dataDir: string;
  readonly file: string;
  private db: DbHandle;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "muse2api.db");
    this.db = openDb(this.file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        kind TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
        status TEXT, created_at INTEGER, data TEXT NOT NULL,
        PRIMARY KEY (kind, id));
      CREATE INDEX IF NOT EXISTS idx_tasks_kind_seq ON tasks(kind, seq);
      CREATE TABLE IF NOT EXISTS media_index (
        name TEXT PRIMARY KEY, kind TEXT NOT NULL,
        size INTEGER NOT NULL, mtime INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger (
        id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY, exp INTEGER NOT NULL,
        remember INTEGER NOT NULL DEFAULT 1);
    `);
    this.migrateLegacy();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch { /* 已回滚 */ }
      throw e;
    }
  }

  journalMode(): string {
    const row = this.db.prepare("PRAGMA journal_mode").get();
    return String(row?.journal_mode ?? "");
  }

  close(): void {
    try { this.db.close(); } catch { /* 重复关忽略 */ }
  }

  // ---- 旧 JSON 首次导入（旧文件保留不删） ----

  private migrated(key: string): boolean {
    return Boolean(this.db.prepare("SELECT value FROM meta WHERE key=?").get(key));
  }
  private markMigrated(key: string, note: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)")
      .run(key, `${new Date().toISOString()} ${note}`);
  }
  private readLegacy(name: string): unknown {
    const file = join(this.dataDir, name);
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, "utf-8")) as unknown;
    } catch {
      return null; // 损坏：不导入、不删原文件，标记后不重试
    }
  }

  private migrateLegacy(): void {
    for (const [kind, name] of LEGACY_TASKS) {
      const key = `migrated:${name}`;
      if (this.migrated(key)) continue;
      const d = this.readLegacy(name);
      const rows = Array.isArray(d)
        ? d
        : Array.isArray((d as JsonObject)?.tasks)
          ? ((d as JsonObject).tasks as unknown[])
          : [];
      this.tx(() => {
        this.insertTasks(kind, rows.filter(
          (r): r is JsonObject => Boolean(r && typeof r === "object")));
        this.markMigrated(key, `rows=${rows.length}`);
      });
    }
    if (!this.migrated("migrated:ledger.json")) {
      const d = this.readLegacy("ledger.json");
      this.tx(() => {
        if (d && typeof d === "object") this.setLedger(d as JsonObject);
        this.markMigrated("migrated:ledger.json", d ? "ok" : "empty");
      });
    }
    if (!this.migrated("migrated:auth-sessions.json")) {
      const d = this.readLegacy("auth-sessions.json");
      const now = Math.floor(Date.now() / 1000);
      this.tx(() => {
        let n = 0;
        if (d && typeof d === "object") {
          for (const [hash, v] of Object.entries(d as JsonObject)) {
            const rec = v as JsonObject;
            const exp = Number(rec?.exp ?? 0);
            if (exp > now) {
              this.putSession(hash, exp, rec.remember !== false);
              n += 1;
            }
          }
        }
        this.markMigrated("migrated:auth-sessions.json", `sessions=${n}`);
      });
    }
    this.syncMediaIndex();
  }

  // ---- 任务 ----

  private insertTasks(kind: TaskKind, rows: JsonObject[]): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO tasks(kind,id,seq,status,created_at,data) VALUES(?,?,?,?,?,?)");
    rows.forEach((row, i) => {
      const id = String(row.id ?? row.task_id ?? `${kind}-${i}`);
      stmt.run(kind, id, i,
        typeof row.status === "string" ? row.status : null,
        typeof row.created_at === "number" ? Math.trunc(row.created_at) : null,
        JSON.stringify(row));
    });
  }

  listTasks(kind: TaskKind): JsonObject[] {
    return this.db.prepare("SELECT data FROM tasks WHERE kind=? ORDER BY seq")
      .all(kind).map((r) => JSON.parse(String(r.data)) as JsonObject);
  }

  /** 整表替换（事务）：调用方内存表落盘口径不变，顺序按传入数组。 */
  replaceTasks(kind: TaskKind, rows: JsonObject[]): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM tasks WHERE kind=?").run(kind);
      this.insertTasks(kind, rows);
    });
  }

  deleteTask(kind: TaskKind, id: string): boolean {
    return this.db.prepare("DELETE FROM tasks WHERE kind=? AND id=?")
      .run(kind, id).changes > 0;
  }

  /** 保留前 keep 条（与旧 tasks.json slice 口径一致），回清除数。 */
  clearTasks(kind: TaskKind, keep: number): number {
    return this.tx(() => {
      const total = Number(this.db.prepare(
        "SELECT COUNT(*) AS c FROM tasks WHERE kind=?").get(kind)?.c ?? 0);
      this.db.prepare(
        `DELETE FROM tasks WHERE kind=? AND id NOT IN
         (SELECT id FROM tasks WHERE kind=? ORDER BY seq LIMIT ?)`)
        .run(kind, kind, keep);
      return Math.max(0, total - keep);
    });
  }

  // ---- 台账 ----

  getLedger(): JsonObject {
    const row = this.db.prepare("SELECT data FROM ledger WHERE id=1").get();
    if (!row) return { notes: [] };
    try {
      const d = JSON.parse(String(row.data)) as JsonObject;
      return d && typeof d === "object" ? d : { notes: [] };
    } catch {
      return { notes: [] };
    }
  }

  setLedger(data: JsonObject): void {
    this.db.prepare("INSERT OR REPLACE INTO ledger(id,data) VALUES(1,?)")
      .run(JSON.stringify(data));
  }

  // ---- 登录会话（只存令牌哈希） ----

  getSession(tokenHash: string): { exp: number; remember: boolean } | null {
    const row = this.db.prepare(
      "SELECT exp, remember FROM auth_sessions WHERE token_hash=?").get(tokenHash);
    if (!row) return null;
    return { exp: Number(row.exp), remember: Number(row.remember) !== 0 };
  }

  putSession(tokenHash: string, exp: number, remember: boolean): void {
    this.db.prepare(
      "INSERT OR REPLACE INTO auth_sessions(token_hash,exp,remember) VALUES(?,?,?)")
      .run(tokenHash, Math.trunc(exp), remember ? 1 : 0);
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM auth_sessions WHERE token_hash=?").run(tokenHash);
  }

  clearSessions(): void {
    this.db.exec("DELETE FROM auth_sessions");
  }

  pruneSessions(now: number): void {
    this.db.prepare("DELETE FROM auth_sessions WHERE exp<=?").run(now);
  }

  // ---- 媒体索引（文件本体仍在 data/media） ----

  /** 扫目录对齐索引：新文件入索引、已删文件出索引（事务）。 */
  syncMediaIndex(): MediaEntry[] {
    const dir = join(this.dataDir, "media");
    const entries: MediaEntry[] = [];
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        try {
          const st = statSync(join(dir, name));
          if (!st.isFile()) continue;
          entries.push({
            name,
            kind: /\.(mp4|webm|mov|m4v)$/i.test(name) ? "video" : "image",
            size: st.size,
            mtime: Math.floor(st.mtimeMs / 1000),
          });
        } catch { /* 单文件失败跳过 */ }
      }
    }
    this.tx(() => {
      this.db.exec("DELETE FROM media_index");
      const stmt = this.db.prepare(
        "INSERT INTO media_index(name,kind,size,mtime) VALUES(?,?,?,?)");
      for (const e of entries) stmt.run(e.name, e.kind, e.size, e.mtime);
    });
    return entries.sort((a, b) => b.mtime - a.mtime);
  }

  listMedia(): MediaEntry[] {
    return this.syncMediaIndex();
  }
}

const cache = new Map<string, AppDb>();

/** 同 dataDir 单例（core/auth/modules 共用一连接）。 */
export function getDb(dataDir: string): AppDb {
  let db = cache.get(dataDir);
  if (!db) {
    db = new AppDb(dataDir);
    cache.set(dataDir, db);
  }
  return db;
}

/** 测试用：关连接并清缓存，模拟重启。 */
export function closeDb(dataDir: string): void {
  cache.get(dataDir)?.close();
  cache.delete(dataDir);
}
