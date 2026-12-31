import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../shell/web/js/components/ApiDocs.js", import.meta.url), "utf8");

test("二级侧栏跳转: getElementById 用原始 id, 不 CSS.escape", () => {
  assert.ok(!src.includes('getElementById("ep-" + CSS.escape'),
    "CSS.escape 转义后 id 查不到元素, 点了不滚动");
  assert.ok(src.includes('document.getElementById("ep-" + k)'));
});

test("二级侧栏跳转: 内滚容器按 rect 定位, 窄屏整页 scrollIntoView", () => {
  assert.ok(src.includes("box.scrollTo({ top, behavior: \"smooth\" })"));
  assert.ok(src.includes("el.scrollIntoView"));
  assert.ok(!src.includes("el.offsetTop - box.offsetTop"), "offsetTop 口径不一致定位会偏");
});

test("二级侧栏高亮跟随滚动", () => {
  assert.ok(src.includes('@scroll.passive="onScroll"'));
  assert.ok(src.includes("onScroll()"));
});
