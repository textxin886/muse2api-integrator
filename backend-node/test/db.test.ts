import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppDb, closeDb, getDb } from "../src/db.js";

function legacyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "m2a-db-"));
  writeFileSync(join(dir, "tasks.json"), JSON.stringify([
    { id: "t1", status: "done", created_at: 1 },
    { id: "t2", status: "failed", created_at: 2 },
  ]));
  writeFileSync(join(dir, "gen_jobs.json"), JSON.stringify({
    tasks: [{ id: "g1", status: "done", created_at: 3 }],
  }));
  writeFileSync(join(dir, "group_tasks.json"), JSON.stringify({
    tasks: [{ id: "gt1", status: "done", created_at: 4 }],
  }));
  writeFileSync(join(dir, "video_tasks.json"), JSON.stringify({
    tasks: [{ id: "v1", model: "muse-video", status: "completed", created_at: 5 }],
  }));
  writeFileSync(join(dir, "ledger.json"), JSON.stringify({
    notes: [{ id: "n1", text: "台账" }], projects: [{ id: "p1" }],
  }));
  const hash = createHash("sha256").update("tok").digest("hex");
  writeFileSync(join(dir, "auth-sessions.json"), JSON.stringify({
    [hash]: { exp: Math.floor(Date.now() / 1000) + 86400, remember: true },
    dead: { exp: 1, remember: true },
  }));
  mkdirSync(join(dir, "media"));
  writeFileSync(join(dir, "media", "a.png"), "png");
  writeFileSync(join(dir, "media", "b.mp4"), "mp4");
  return dir;
}

test("sqlite: 旧JSON首次导入不丢、旧文件保留、WAL", () => {
  const dir = legacyDir();
  const db = new AppDb(dir);
  assert.equal(db.journalMode(), "wal");
  assert.deepEqual(db.listTasks("tasks").map((t) => t.id), ["t1", "t2"]);
  assert.equal(db.listTasks("gen_jobs")[0]?.id, "g1");
  assert.equal(db.listTasks("group_tasks")[0]?.id, "gt1");
  assert.equal(db.listTasks("video_tasks")[0]?.id, "v1");
  assert.equal((db.getLedger().notes as unknown[]).length, 1);
  assert.equal((db.getLedger().projects as unknown[]).length, 1);
  const hash = createHash("sha256").update("tok").digest("hex");
  assert.equal(db.getSession(hash)?.remember, true);
  assert.equal(db.getSession("dead"), null);
  assert.deepEqual(db.listMedia().map((m) => m.kind).sort(), ["image", "video"]);
  for (const f of ["tasks.json", "gen_jobs.json", "ledger.json", "auth-sessions.json"])
    assert.ok(existsSync(join(dir, f)), `${f} 保留备份`);
  db.close();
});

test("sqlite: 读写/删除/清理/重启持久化且不重复导入", () => {
  const dir = legacyDir();
  let db = getDb(dir);
  assert.equal(db.deleteTask("tasks", "t1"), true);
  assert.equal(db.deleteTask("tasks", "nope"), false);
  db.replaceTasks("gen_jobs", [{ id: "g2", status: "running", created_at: 9 }]);
  db.setLedger({ notes: [{ id: "n2" }] });
  db.putSession("h2", Math.floor(Date.now() / 1000) + 3600, false);
  assert.equal(db.clearTasks("tasks", 0), 1);
  closeDb(dir);
  // 模拟重启：旧 JSON 还在，但已迁移标记在，不回滚已删数据
  db = getDb(dir);
  assert.deepEqual(db.listTasks("tasks"), []);
  assert.equal(db.listTasks("gen_jobs")[0]?.id, "g2");
  assert.equal((db.getLedger().notes as { id: string }[])[0]?.id, "n2");
  assert.equal(db.getSession("h2")?.remember, false);
  db.deleteSession("h2");
  assert.equal(db.getSession("h2"), null);
  closeDb(dir);
});
