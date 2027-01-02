import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canvasVendorState } from "../src/canvas-supervisor.js";

function vendorRoot(entry: string | null, ui: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "canvas-vendor-"));
  const dist = join(
    root, "vendor", "infinite-canvas", "node_modules",
    "@basketikun", "infinite-canvas", "dist",
  );
  mkdirSync(join(dist, "ui"), { recursive: true });
  if (entry !== null) writeFileSync(join(dist, "index.js"), entry);
  if (ui !== null) writeFileSync(join(dist, "ui", "index.html"), ui);
  return root;
}

test("canvas vendor 完整性：入口与 ui 都非空才 ok", () => {
  assert.equal(canvasVendorState(vendorRoot("x", "<html>")).ok, true);
  const noUi = canvasVendorState(vendorRoot("x", null));
  assert.equal(noUi.ok, false);
  assert.match(noUi.reason, /界面缺失或为空/);
  const emptyUi = canvasVendorState(vendorRoot("x", ""));
  assert.equal(emptyUi.ok, false);
  const noEntry = canvasVendorState(vendorRoot(null, "<html>"));
  assert.equal(noEntry.ok, false);
  assert.match(noEntry.reason, /入口缺失或为空/);
});

import { injectCanvasTheme } from "../src/modules/canvas.js";

test("画布 HTML 注入 https WebSocket 升级垫片（ws:// 同源改 wss://）", () => {
  const html = injectCanvasTheme(
    "<html><head><title>x</title></head><body></body></html>",
  );
  assert.match(html, /location\.protocol!=='https:'/);
  assert.match(html, /'ws:\/\/'\+location\.host/);
  assert.match(html, /'wss:\/\/'\+url\.slice\(5\)/);
  // 垫片须在 head 内、本体模块脚本之前注入，且不重复注入
  assert.ok(html.indexOf("wss://") < html.indexOf("</head>"));
  assert.equal(injectCanvasTheme(html), html);
});

test("画布内层侧边栏移出渲染树且不删 React 节点", () => {
  const html = injectCanvasTheme(
    "<html><head><title>x</title></head><body></body></html>",
  );
  // display:none 删除效果：不可见不占宽；严禁 el.remove() 删 React 节点
  // （折叠/展开重渲染 removeChild 报错且不恢复）
  assert.match(html, /beichen-no-inner-sidebar/);
  assert.match(html, /aside,\[class\*="sidebar"\][^}]*display:none!important/);
  assert.doesNotMatch(html, /el\.remove\(\)/);
  assert.doesNotMatch(html, /MutationObserver\(kill\)/);
});

test("画布顶栏/书本/配置设置面板注入删除", () => {
  const html = injectCanvasTheme(
    "<html><head><title>x</title></head><body></body></html>",
  );
  assert.match(html, /beichen-no-canvas-chrome/);
  // 宽屏 h-11 与窄屏二级菜单 h-14（画布/创作/资产/素材）都删
  assert.match(html, /header\.h-11,header\.h-14\{display:none!important\}/);
  assert.match(html, /button\[title="配置"\]/);
  assert.match(html, /button\[title="提示词库"\]/);
  assert.match(html, /div\[class\*="_settings_"\]\{display:none!important\}/);
  // 画布内 GitHub 标志删除，改包装页与小助理同排
  assert.match(html, /a\[href\*="github\.com"\]\{display:none!important\}/);
});

test("画布版本号换北晨 VERSION，不显示本体 v1.0.0", () => {
  const html = injectCanvasTheme(
    "<html><head><title>x</title></head><body></body></html>",
    "0.3.0",
  );
  assert.match(html, /button\[title="查看版本更新"\]/);
  assert.match(html, /var V='v0\.3\.0'/);
  assert.doesNotMatch(html, /v1\.0\.0/);
});

test("画布空白右键转双击开选择节点菜单，节点上不拦截", () => {
  const html = injectCanvasTheme(
    "<html><head><title>x</title></head><body></body></html>",
  );
  assert.match(html, /addEventListener\('contextmenu'/);
  assert.match(html, /\[data-node-id\],button,a,input,textarea,select/);
  assert.match(html, /new MouseEvent\('dblclick'/);
  assert.match(html, /clientX:e\.clientX,clientY:e\.clientY/);
});

import { decideHasUpdate, deployStampHead, localHead, sameCommit } from "../src/updater.js";

test("版本判断：commit 对齐不误报，落后才报", () => {
  const base = { current: "0.1.0", latest: "0.2.0", head: "abc", remoteHead: "abc" };
  assert.equal(decideHasUpdate(base), false);
  assert.equal(decideHasUpdate({ ...base, remoteHead: "def", behindBy: 0 }), false);
  assert.equal(decideHasUpdate({ ...base, remoteHead: "def", behindBy: 3 }), true);
  assert.equal(decideHasUpdate({ ...base, head: "", remoteHead: "" }), true);
  assert.equal(decideHasUpdate({ current: "0.2.0", latest: "0.2.0", head: "", remoteHead: "" }), false);
});

test("部署戳优先于 git：archive 同步后同 commit 不报更新", async () => {
  const root = mkdtempSync(join(tmpdir(), "beichen-stamp-"));
  // 服务器形态：.git 残留旧 HEAD（c9f1219），实际部署已是新 commit，戳为准
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".beichen-commit"), "42c9c95\n");
  assert.equal(deployStampHead(root), "42c9c95");
  assert.equal(await localHead(root), "42c9c95");
  // 短戳与远程全 hash 前缀对齐即最新，不误报
  const remoteFull = "42c9c95" + "0".repeat(33);
  assert.equal(sameCommit("42c9c95", remoteFull), true);
  assert.equal(decideHasUpdate({
    current: "0.1.0", latest: "0.2.0", head: "42c9c95", remoteHead: remoteFull,
  }), false);
  assert.equal(decideHasUpdate({
    current: "0.1.0", latest: "0.2.0", head: "c9f1219", remoteHead: remoteFull, behindBy: 2,
  }), true);
  // 非法戳忽略，回退 git（此处 .git 为空目录，git 失败回空）
  writeFileSync(join(root, ".beichen-commit"), "not-a-hash\n");
  assert.equal(deployStampHead(root), "");
  assert.equal(await localHead(root), "");
});
