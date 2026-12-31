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

test("登录器下载直链 GitHub Release 最新资产", async () => {
  const { LOGIN_DOWNLOAD_URL } = await import("../src/login-download.js");
  assert.equal(LOGIN_DOWNLOAD_URL,
    "https://github.com/textxin886/muse2api-integrator/releases/latest/download/muse-account-login.exe");
});
