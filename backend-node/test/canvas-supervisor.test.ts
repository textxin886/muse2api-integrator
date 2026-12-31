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

test("画布内层侧边栏删 DOM 节点而非 CSS 隐藏", () => {
  const html = injectCanvasTheme(
    "<html><head><title>x</title></head><body></body></html>",
  );
  assert.doesNotMatch(html, /beichen-hide-inner-sidebar/);
  assert.doesNotMatch(html, /aside[^}]*display:none/);
  assert.match(html, /querySelectorAll\('aside,\[class\*="sidebar"\]/);
  assert.match(html, /el\.remove\(\)/);
  assert.match(html, /new MutationObserver\(kill\)/);
});
