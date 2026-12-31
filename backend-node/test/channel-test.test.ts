import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-ignore 前端纯逻辑模块
import { channelTestState } from "../../shell/web/js/channel-test.js";

const src = readFileSync(
  new URL("../../shell/web/js/components/SettingsPage.js", import.meta.url), "utf8");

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
  assert.ok(!src.includes(`:loading="testing==='form' || testing===form.id"`));
  assert.ok(src.includes(`testing!=='' && (testing==='form' || testing===form.id)`));
  assert.ok(src.includes(`:disabled="!formTestState().ready"`));
  assert.ok(src.includes("formTestState().hint"), "禁用时页面上有明确提示");
});
