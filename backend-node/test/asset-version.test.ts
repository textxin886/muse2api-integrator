import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildVersion, rewriteModuleImports, stampIndexHtml } from "../src/asset-version.js";

test("构建号: 部署戳优先, 无戳按内容哈希改文件即换版", () => {
  const root = mkdtempSync(join(tmpdir(), "beichen-ver-"));
  const web = join(root, "web");
  mkdirSync(join(web, "js"), { recursive: true });
  writeFileSync(join(web, "index.html"), "<html></html>");
  writeFileSync(join(web, "js", "app.js"), "export const a=1;");
  const v1 = buildVersion(root, web);
  assert.match(v1, /^[0-9a-f]{12}$/);
  writeFileSync(join(web, "js", "app.js"), "export const a=2;");
  assert.notEqual(buildVersion(root, web), v1, "内容变构建号必须变");
  writeFileSync(join(root, ".beichen-commit"), "5245501\n");
  assert.equal(buildVersion(root, web), "5245501", "部署戳作版本号");
});

test("子模块 import 全部加部署戳 query, 已带 query 不重复", () => {
  const code = [
    `import ApiDocs from "./components/ApiDocs.js";`,
    `import { api } from "../api.js";`,
    `export { x } from "./x.js?v=old";`,
    `const m = await import("./lazy.js");`,
    `import "./side.js";`,
  ].join("\n");
  const out = rewriteModuleImports(code, "abc1234");
  assert.ok(out.includes(`"./components/ApiDocs.js?v=abc1234"`));
  assert.ok(out.includes(`"../api.js?v=abc1234"`));
  assert.ok(out.includes(`"./lazy.js?v=abc1234"`));
  assert.ok(out.includes(`"./side.js?v=abc1234"`));
  assert.ok(out.includes(`"./x.js?v=old"`));
  assert.ok(!out.includes("v=old?v="));
});

test("index 注入构建号: 入口 query + meta + window 标记可确认新版", () => {
  const html = `<html><head><link rel="stylesheet" href="css/a.css"></head>` +
    `<body><script type="module" src="js/app.js"></script></body></html>`;
  const out = stampIndexHtml(html, "abc1234");
  assert.ok(out.includes(`href="css/a.css?v=abc1234"`));
  assert.ok(out.includes(`src="js/app.js?v=abc1234"`));
  assert.ok(out.includes(`<meta name="beichen-build" content="abc1234">`));
  assert.ok(out.includes(`window.__BEICHEN_BUILD__="abc1234"`));
});

test("zip 抽登录器条目: stored/deflate 都能抽", async () => {
  const { extractZipEntry } = await import("../src/login-download.js");
  const { deflateRawSync } = await import("node:zlib");
  const mk = (method: number, data: Buffer) => {
    const name = Buffer.from("Muse账号登录器.exe");
    const comp = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(46 + name.length, 12);
    eocd.writeUInt32LE(30 + name.length + comp.length, 16);
    return Buffer.concat([local, name, comp, central, name, eocd]);
  };
  const exe = Buffer.from("MZ-fake-exe-bytes");
  assert.deepEqual(extractZipEntry(mk(0, exe), "Muse账号登录器.exe"), exe);
  assert.deepEqual(extractZipEntry(mk(8, exe), "Muse账号登录器.exe"), exe);
  assert.equal(extractZipEntry(mk(0, exe), "不存在.exe"), null);
});
