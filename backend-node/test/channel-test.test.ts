import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-ignore 前端纯逻辑模块
import { channelTestState } from "../../shell/web/js/channel-test.js";

const src = readFileSync(
  new URL("../../shell/web/js/components/SettingsPage.js", import.meta.url), "utf8");
const formSrc = readFileSync(
  new URL("../../shell/web/js/components/ChannelForm.js", import.meta.url), "utf8");

test("测试连接: 未填 Base URL/Key 禁用并提示", () => {
  const empty = { baseUrl: "", keys: [{ apiKey: "", enabled: true }] };
  assert.equal(channelTestState(empty).ready, false);
  assert.match(channelTestState(empty).hint, /Base URL/);
  const noKey = { baseUrl: "https://api.example.com/v1", keys: [{ apiKey: " ", enabled: true }] };
  assert.equal(channelTestState(noKey).ready, false);
  assert.match(channelTestState(noKey).hint, /API Key/);
  const badUrl = { baseUrl: "api.example.com/v1", keys: [{ apiKey: "k", enabled: true }] };
  assert.equal(channelTestState(badUrl).ready, false);
  assert.match(channelTestState(badUrl).hint, /http/);
});

test("测试连接: 填齐或已保存 Key 可点, 停用 Key 不算", () => {
  assert.equal(channelTestState({
    baseUrl: "https://api.example.com/v1", keys: [{ apiKey: "k", enabled: true }],
  }).ready, true);
  assert.equal(channelTestState({
    baseUrl: "http://127.0.0.1:18610/v1", keys: [{ apiKey: "", has_key: true, enabled: true }],
  }).ready, true);
  assert.equal(channelTestState({
    baseUrl: "https://api.example.com/v1", keys: [{ apiKey: "k", enabled: false }],
  }).ready, false);
});

test("测试连接按钮: 新建表单 id 为空不再误进 loading 灰置", () => {
  // 根因: testing="" 且 form.id="" 时 testing===form.id 为真, 打开即 loading
  assert.ok(!formSrc.includes(`:loading="testing==='form' || testing===form.id"`));
  assert.ok(formSrc.includes(`testing!=='' && (testing==='form' || testing===form.id)`));
  assert.ok(formSrc.includes(`:disabled="!testReady"`));
  assert.ok(src.includes(`:test-ready="formTestState().ready"`));
  assert.ok(src.includes(`:test-hint="formTestState().hint"`), "禁用时页面上有明确提示");
});

test("渠道表单: 新建与编辑共用 ChannelForm, 模型手填+获取下拉", () => {
  // 两处入口都只填 this.form, 渲染同一组件, 编辑态不会再是纯文本框
  assert.match(src, /chNew\(\)[\s\S]*?this\.form = \{ id: ""/);
  assert.match(src, /chEdit\(c\)[\s\S]*?this\.form = \{ id: c\.id/);
  assert.equal((src.match(/<ChannelForm /g) || []).length, 1);
  assert.ok(formSrc.includes("allow-create"), "模型可手填");
  assert.ok(formSrc.includes("获取模型"), "有获取模型按钮");
  assert.ok(formSrc.includes("fetchedModels"), "获取后下拉选择");
  assert.ok(formSrc.includes("多选模型批量填入"));
});

test("模型池: 自动轮询不显示, 外部模型显示原名不带 ext 前缀", () => {
  assert.ok(src.includes(`.filter(m => m.source !== "auto")`), "ext:auto 三行不进模型池列表");
  assert.ok(src.includes(`<b>{{ m.model || m.id }}</b>`), "显示 agnes-3.0-flash 原名");
  assert.ok(!src.includes(`<b>{{ m.id }}</b>`), "不再显示 ext:ch_xxx: 前缀 id");
});
