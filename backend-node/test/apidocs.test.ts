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
  assert.ok(src.includes('el.scrollIntoView({ block: "start", behavior: "auto" })'), "瞬时 scrollIntoView");
  assert.ok(!src.includes('"smooth"'), "不用 smooth, 服务器实测平滑被打断停顶部");
  assert.ok(src.includes("el.parentElement"), "沿祖先链找可滚容器");
  assert.ok(src.includes("document.scrollingElement"), "整页滚动容器也要定位");
  assert.ok(src.includes("n.scrollTop +="), "祖先容器逐个瞬时校正(含 overflow hidden)");
  assert.ok(src.includes("el.scrollIntoView"));
  assert.ok(!src.includes("el.offsetTop - box.offsetTop"), "offsetTop 口径不一致定位会偏");
});

test("二级侧栏跳转: 展开动画后二次校正", () => {
  assert.ok(src.includes("_jumpFix"), "展开后二次校正定时器");
  assert.ok(src.includes("this.scrollEpToTop(el)"), "瞬时定位无 smooth 参数");
});

test("二级侧栏高亮跟随滚动", () => {
  assert.ok(src.includes('@scroll.passive="onScroll"'));
  assert.ok(src.includes("onScroll()"));
});

test("二级侧栏点选只显示该端点, 不依赖滚动位置", () => {
  // 服务器实测: 点击后滚动位置被复位到文档顶部, 条目在下方不可见;
  // 本地同代码同布局滚动正常, 差异在真实浏览器滚动不保持。
  // 点选后右侧只渲染选中端点, 滚动复位也直接可见。
  assert.ok(src.includes('v-show="!cur || cur===id(g,e)"'), "只显示选中端点");
  assert.ok(src.includes('v-if="!cur"'), "选中时隐藏文档头/错误码");
  assert.ok(src.includes("showAll"), "全部文档入口恢复全量");
});
