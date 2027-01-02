import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore 前端纯逻辑模块
import { paramsToForm, formToParams, fieldsOf } from "../../shell/web/js/params-form.js";

test("按能力字段: 聊天/生图/生视频", () => {
  assert.deepEqual(fieldsOf("chat").map((f: any) => f.key), ["temperature", "max_tokens", "top_p"]);
  assert.deepEqual(fieldsOf("image").map((f: any) => f.key), ["size", "quality", "ratio", "watermark", "n"]);
  assert.deepEqual(fieldsOf("video").map((f: any) => f.key), ["duration", "resolution", "ratio"]);
});

test("旧 params 回填表单, 未知键进自定义行", () => {
  const pf = paramsToForm("chat", { temperature: 0.7, max_tokens: 4096, seed: 42, stop: ["x"] });
  assert.equal(pf.fields.temperature, 0.7);
  assert.equal(pf.fields.max_tokens, 4096);
  assert.equal(pf.fields.top_p, null);
  assert.deepEqual(pf.custom, [{ key: "seed", value: "42" }, { key: "stop", value: '["x"]' }]);
});

test("表单落 params: 留空不设, 自定义类型解析", () => {
  const pf = paramsToForm("image", { size: "1024x1024" });
  pf.custom.push({ key: "seed", value: "7" }, { key: "hd", value: "true" },
    { key: "note", value: "abc" }, { key: "", value: "" });
  assert.deepEqual(formToParams("image", pf),
    { size: "1024x1024", seed: 7, hd: true, note: "abc" });
  assert.deepEqual(formToParams("video", paramsToForm("video", {})), {});
});

test("往返一致 + 重复键报错", () => {
  const src = { duration: 5, resolution: "720p", ratio: "16:9", watermark: false };
  assert.deepEqual(formToParams("video", paramsToForm("video", src)), src);
  const pf = paramsToForm("chat", { temperature: 0.5 });
  pf.custom.push({ key: "temperature", value: "1" });
  assert.throws(() => formToParams("chat", pf), /重复/);
});
