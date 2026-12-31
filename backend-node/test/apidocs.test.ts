import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../shell/web/js/components/ApiDocs.js", import.meta.url), "utf8");

test("二级侧栏跳转: getElementById 用原始 id, 不 CSS.escape", () => {
  assert.ok(!src.includes('getElementById("ep-" + CSS.escape'),
    "CSS.escape 转义后 id 查不到元素, 点了不滚动");
  assert.ok(src.includes('document.getElementById("ep-" + k)'));
});

test("二级侧栏跳转: 祖先链全部可滚容器按 rect 定位", () => {
  // 真实滚动容器随布局变(宽屏 ad-main 内滚/窄屏整页/外壳多一层),
  // 不能假设只有 ad-main 一个容器, 服务器实测停在文档顶部就是这么来的
  assert.ok(src.includes("scrollEpToTop(el, \"smooth\")"));
  assert.ok(src.includes("el.parentElement"), "沿祖先链找可滚容器");
  assert.ok(src.includes("document.scrollingElement"), "整页滚动容器也要定位");
  assert.ok(src.includes("box.scrollTo({ top,"));
  assert.ok(src.includes("el.scrollIntoView"));
  assert.ok(!src.includes("el.offsetTop - box.offsetTop"), "offsetTop 口径不一致定位会偏");
});

test("二级侧栏跳转: 平滑滚动被打断时校正兜底到顶", () => {
  assert.ok(src.includes("_jumpFix"), "动画后校正定时器");
  assert.ok(src.includes('this.scrollEpToTop(el, "auto")'), "没到顶瞬时定位兜底");
});

test("二级侧栏高亮跟随滚动", () => {
  assert.ok(src.includes('@scroll.passive="onScroll"'));
  assert.ok(src.includes("onScroll()"));
});
