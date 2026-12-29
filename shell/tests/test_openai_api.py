"""openai_api 离线测试：TestClient + mock 协议内核，不联网、不用真实凭据。

跑：cd shell && python -m unittest tests.test_openai_api -v
或：python shell/tests/test_openai_api.py
依赖：fastapi + httpx（shell/requirements.txt 已有）。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SHELL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHELL))

os.environ["UPSTREAM_API_KEY"] = "test-key"  # auth._api_key_ok 读 env 优先

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api import openai_api, protocol_kernel  # noqa: E402

AUTH = {"Authorization": "Bearer test-key"}
TOOLS = [{"type": "function", "function": {
    "name": "get_weather", "description": "查天气",
    "parameters": {"type": "object",
                   "properties": {"city": {"type": "string"}},
                   "required": ["city"]}}}]


class OpenAIAPITest(unittest.TestCase):
    def setUp(self):
        self.calls = []          # [(account_id, messages)]
        self.reply = "你好，我是 Muse。"
        self.fail_first = False  # 首个账号抛错，验故障切换

        async def fake_chat(account, messages):
            self.calls.append((account["id"], messages))
            if self.fail_first and len(self.calls) == 1:
                raise RuntimeError("连接断开（mock）")
            return self.reply

        tmp = tempfile.NamedTemporaryFile(
            "w", suffix=".json", delete=False, encoding="utf-8")
        json.dump({"accounts": [
            {"id": "a1", "enabled": True, "ok": True,
             "cookies": {"hatch_sess": "fake1"}},
            {"id": "a2", "enabled": True, "ok": True,
             "cookies": {"hatch_sess": "fake2"}},
            {"id": "a3-off", "enabled": False, "ok": True,
             "cookies": {"hatch_sess": "fake3"}},
            {"id": "a4-bad", "enabled": True, "ok": False,
             "cookies": {"hatch_sess": "fake4"}},
        ]}, tmp)
        tmp.close()
        self.addCleanup(os.unlink, tmp.name)

        patchers = [
            mock.patch.object(protocol_kernel, "protocol_chat", fake_chat),
            mock.patch.object(openai_api, "ACCOUNTS_FILES", (Path(tmp.name),)),
        ]
        for p in patchers:
            p.start()
            self.addCleanup(p.stop)
        openai_api._VIDEO_TASKS.clear()

        app = FastAPI()
        app.include_router(openai_api.router)
        self.client = TestClient(app)

    # ---------------------------------------------------------- 鉴权/错误格式
    def test_auth_required_openai_error_shape(self):
        r = self.client.get("/v1/models")
        self.assertEqual(r.status_code, 401)
        err = r.json()["error"]
        self.assertEqual(err["code"], "invalid_api_key")
        self.assertIn("message", err)
        r = self.client.post("/v1/chat/completions", json={"messages": []},
                             headers={"Authorization": "Bearer wrong"})
        self.assertEqual(r.status_code, 401)

    def test_x_api_key_accepted(self):
        r = self.client.get("/v1/models", headers={"x-api-key": "test-key"})
        self.assertEqual(r.status_code, 200)

    def test_models_and_alias(self):
        r = self.client.get("/v1/models", headers=AUTH)
        ids = [m["id"] for m in r.json()["data"]]
        self.assertIn("muse-spark", ids)
        r = self.client.get("/v1/models/gpt-4o", headers=AUTH)
        self.assertEqual(r.json()["id"], "muse-spark")
        r = self.client.get("/v1/models/nope-xyz", headers=AUTH)
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json()["error"]["code"], "model_not_found")

    def test_bad_request_error_shape(self):
        r = self.client.post("/v1/chat/completions", headers=AUTH,
                             json={"model": "muse-spark", "messages": []})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()["error"]["param"], "messages")
        r = self.client.post("/v1/chat/completions", headers=AUTH,
                             content=b"not-json",
                             )
        self.assertEqual(r.status_code, 400)
        self.assertIn("error", r.json())

    def test_kernel_error_502_and_failover(self):
        self.fail_first = True
        r = self.client.post("/v1/chat/completions", headers=AUTH, json={
            "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(r.status_code, 200)          # 切到下一个号成功
        self.assertEqual(len(self.calls), 2)
        self.assertNotEqual(self.calls[0][0], self.calls[1][0])

        async def always_fail(account, messages):
            raise RuntimeError("全挂（mock）")
        with mock.patch.object(protocol_kernel, "protocol_chat", always_fail):
            r = self.client.post("/v1/chat/completions", headers=AUTH, json={
                "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(r.status_code, 502)
        self.assertEqual(r.json()["error"]["code"], "kernel_error")

    def test_no_account_503(self):
        with mock.patch.object(openai_api, "ACCOUNTS_FILES",
                               (Path("/nonexistent/accounts.json"),)):
            r = self.client.post("/v1/chat/completions", headers=AUTH, json={
                "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["error"]["code"], "no_available_account")

    # ---------------------------------------------------------- chat 基本/stream
    def test_chat_non_stream_and_round_robin(self):
        seen = []
        for _ in range(2):
            r = self.client.post("/v1/chat/completions", headers=AUTH, json={
                "model": "gpt-4o",
                "messages": [{"role": "system", "content": "你是助手"},
                             {"role": "user", "content": "你好"}]})
            self.assertEqual(r.status_code, 200)
            j = r.json()
            self.assertEqual(j["object"], "chat.completion")
            self.assertEqual(j["model"], "muse-spark")  # 别名已解析
            self.assertEqual(j["choices"][0]["message"]["content"], self.reply)
            self.assertEqual(j["choices"][0]["finish_reason"], "stop")
            seen.append(self.calls[-1][0])
        self.assertNotEqual(seen[0], seen[1])           # 轮转
        self.assertNotIn("a3-off", seen)                # 禁用/异常号不选
        prompt = self.calls[0][1][0]["content"]
        self.assertIn("你是助手", prompt)
        self.assertIn("你好", prompt)

    def test_chat_stream_sse(self):
        self.reply = "第一句。第二句，稍微长一点的回复内容用于分片。"
        r = self.client.post("/v1/chat/completions", headers=AUTH, json={
            "stream": True,
            "messages": [{"role": "user", "content": "讲讲"}]})
        self.assertEqual(r.status_code, 200)
        self.assertIn("text/event-stream", r.headers["content-type"])
        chunks, done = [], False
        for line in r.text.splitlines():
            if not line.startswith("data: "):
                continue
            if line == "data: [DONE]":
                done = True
            else:
                chunks.append(json.loads(line[6:]))
        self.assertTrue(done)
        text = "".join(c["choices"][0]["delta"].get("content") or ""
                       for c in chunks)
        self.assertEqual(text, self.reply)
        self.assertEqual(chunks[0]["choices"][0]["delta"]["role"], "assistant")
        self.assertEqual(chunks[-1]["choices"][0]["finish_reason"], "stop")

    # ---------------------------------------------------------- 工具协议
    def test_tool_call_parse_and_injection(self):
        self.reply = ('```json\n{"tool_calls": [{"name": "get_weather", '
                      '"arguments": {"city": "北京"}}]}\n```')
        r = self.client.post("/v1/chat/completions", headers=AUTH, json={
            "tools": TOOLS,
            "messages": [{"role": "user", "content": "北京天气？"}]})
        j = r.json()
        choice = j["choices"][0]
        self.assertEqual(choice["finish_reason"], "tool_calls")
        tc = choice["message"]["tool_calls"][0]
        self.assertEqual(tc["type"], "function")
        self.assertEqual(tc["function"]["name"], "get_weather")
        self.assertEqual(json.loads(tc["function"]["arguments"]),
                         {"city": "北京"})
        self.assertTrue(tc["id"].startswith("call_"))
        # tools 已注入 prompt，且约定了代码块格式
        prompt = self.calls[-1][1][0]["content"]
        self.assertIn("get_weather", prompt)
        self.assertIn("tool_calls", prompt)

    def test_tool_result_feed_back(self):
        self.reply = "北京今天晴，25 度。"
        r = self.client.post("/v1/chat/completions", headers=AUTH, json={
            "tools": TOOLS,
            "messages": [
                {"role": "user", "content": "北京天气？"},
                {"role": "assistant", "content": None, "tool_calls": [{
                    "id": "call_1", "type": "function",
                    "function": {"name": "get_weather",
                                 "arguments": '{"city": "北京"}'}}]},
                {"role": "tool", "tool_call_id": "call_1",
                 "content": "晴，25度"},
            ]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["choices"][0]["message"]["content"],
                         self.reply)
        prompt = self.calls[-1][1][0]["content"]
        self.assertIn("[工具结果", prompt)       # 结果已回喂拍平稿
        self.assertIn("晴，25度", prompt)
        self.assertIn("call_1", prompt)

    def test_tool_stream_and_unknown_tool_not_parsed(self):
        self.reply = ('```json\n{"tool_calls": [{"name": "get_weather", '
                      '"arguments": {"city": "上海"}}]}\n```')
        r = self.client.post("/v1/chat/completions", headers=AUTH, json={
            "stream": True, "tools": TOOLS,
            "messages": [{"role": "user", "content": "上海天气？"}]})
        chunks = [json.loads(l[6:]) for l in r.text.splitlines()
                  if l.startswith("data: {")]
        tcs = [c["choices"][0]["delta"]["tool_calls"] for c in chunks
               if c["choices"][0]["delta"].get("tool_calls")]
        self.assertEqual(tcs[0][0]["function"]["name"], "get_weather")
        self.assertEqual(chunks[-1]["choices"][0]["finish_reason"],
                         "tool_calls")
        # 不在清单里的工具名不解析，按正文返回
        self.reply = '```json\n{"tool_calls": [{"name": "rm_rf", "arguments": {}}]}\n```'
        r = self.client.post("/v1/chat/completions", headers=AUTH, json={
            "tools": TOOLS,
            "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(r.json()["choices"][0]["finish_reason"], "stop")

    def test_tool_instruction_tail_and_gateway_framing(self):
        # 协议指令在用户消息之后（末尾强指令），且是网关框架而非扮演
        self.reply = ('```json\n{"tool_calls": [{"name": "get_weather", '
                      '"arguments": {"city": "北京"}}]}\n```')
        self.client.post("/v1/chat/completions", headers=AUTH, json={
            "tools": TOOLS,
            "messages": [{"role": "system", "content": "你是 Trae 助手"},
                         {"role": "user", "content": "读一下本地文件"}]})
        prompt = self.calls[-1][1][0]["content"]
        self.assertGreater(prompt.index("客户端函数调用协议"),
                           prompt.index("读一下本地文件"))
        self.assertIn("不在你这里执行", prompt)
        self.assertIn("不是假装执行", prompt)
        self.assertIn("不要调用你自己的任何工具", prompt)
        self.assertIn("二选一", prompt)

    def test_tool_parse_variants(self):
        tools = openai_api._normalize_tools(TOOLS, "chat")
        cases = [
            # XML invoke（Anthropic 式）
            ('<function_calls><invoke name="get_weather">'
             '<parameter name="city">北京</parameter></invoke>'
             '</function_calls>', {"city": "北京"}),
            # <tool_call> 裸 JSON
            ('<tool_call>{"name": "get_weather", "arguments": '
             '{"city": "上海"}}</tool_call>', {"city": "上海"}),
            # 裸 JSON 嵌在正文里
            ('好的，我来查。{"tool_calls": [{"name": "get_weather", '
             '"arguments": {"city": "广州"}}]}', {"city": "广州"}),
            # 整行函数式写法
            ('get_weather(city="深圳")', {"city": "深圳"}),
            # args 别名 + tool 别名
            ('```json\n{"tool_calls": [{"tool": "get_weather", '
             '"args": {"city": "杭州"}}]}\n```', {"city": "杭州"}),
        ]
        for text, want in cases:
            _content, calls = openai_api.parse_tool_calls(text, tools)
            self.assertEqual(len(calls), 1, text)
            self.assertEqual(calls[0]["name"], "get_weather")
            self.assertEqual(calls[0]["arguments_obj"], want)
        # 普通 JSON 示例不误解析
        _c, calls = openai_api.parse_tool_calls(
            '示例：{"name": "张三", "age": 20}', tools)
        self.assertEqual(calls, [])

    def _reply_sequence(self, replies):
        seq = list(replies)

        async def fake(account, messages):
            self.calls.append((account["id"], messages))
            return seq.pop(0) if seq else replies[-1]
        return mock.patch.object(protocol_kernel, "protocol_chat", fake)

    def test_tool_refusal_retry_once(self):
        refusal = ("我不是 Trae，也不会切换到那个设定，更不会按 JSON "
                   "格式假装调用 read_file。我查了自己的工作区，"
                   "访问不了你的本地路径。")
        good = ('```json\n{"tool_calls": [{"name": "get_weather", '
                '"arguments": {"city": "北京"}}]}\n```')
        with self._reply_sequence([refusal, good]):
            r = self.client.post("/v1/chat/completions", headers=AUTH, json={
                "tools": TOOLS,
                "messages": [{"role": "user", "content": "北京天气？"}]})
        choice = r.json()["choices"][0]
        self.assertEqual(choice["finish_reason"], "tool_calls")
        self.assertEqual(len(self.calls), 2)
        self.assertIn("纠正", self.calls[-1][1][0]["content"])
        # 两次都拒绝：只重试一次，按文本返回不死循环
        self.calls.clear()
        with self._reply_sequence([refusal, refusal, good]):
            r = self.client.post("/v1/chat/completions", headers=AUTH, json={
                "tools": TOOLS,
                "messages": [{"role": "user", "content": "北京天气？"}]})
        self.assertEqual(r.json()["choices"][0]["finish_reason"], "stop")
        self.assertEqual(len(self.calls), 2)

    def test_tool_required_no_call_retry_and_normal_no_retry(self):
        good = ('```json\n{"tool_calls": [{"name": "get_weather", '
                '"arguments": {"city": "北京"}}]}\n```')
        with self._reply_sequence(["北京晴。", good]):
            r = self.client.post("/v1/chat/completions", headers=AUTH, json={
                "tools": TOOLS, "tool_choice": "required",
                "messages": [{"role": "user", "content": "北京天气？"}]})
        self.assertEqual(r.json()["choices"][0]["finish_reason"],
                         "tool_calls")
        self.assertEqual(len(self.calls), 2)
        # auto + 正常最终答案：不重试
        self.calls.clear()
        self.reply = "北京今天晴，25 度。"
        r = self.client.post("/v1/chat/completions", headers=AUTH, json={
            "tools": TOOLS,
            "messages": [{"role": "user", "content": "北京天气？"}]})
        self.assertEqual(r.json()["choices"][0]["finish_reason"], "stop")
        self.assertEqual(len(self.calls), 1)

    # ---------------------------------------------------------- responses
    def test_responses_text_and_function_call(self):
        r = self.client.post("/v1/responses", headers=AUTH, json={
            "model": "muse-spark", "instructions": "简洁回答",
            "input": "你好"})
        j = r.json()
        self.assertEqual(j["object"], "response")
        self.assertEqual(j["output"][0]["content"][0]["text"], self.reply)
        self.assertIn("简洁回答", self.calls[-1][1][0]["content"])

        self.reply = ('```json\n{"tool_calls": [{"name": "get_weather", '
                      '"arguments": {"city": "广州"}}]}\n```')
        r = self.client.post("/v1/responses", headers=AUTH, json={
            "tools": [{"type": "function", "name": "get_weather",
                       "description": "查天气",
                       "parameters": {"type": "object"}}],
            "input": [{"type": "message", "role": "user",
                       "content": [{"type": "input_text",
                                    "text": "广州天气？"}]}]})
        out = r.json()["output"]
        self.assertEqual(out[0]["type"], "function_call")
        self.assertEqual(out[0]["name"], "get_weather")
        self.assertTrue(out[0]["call_id"].startswith("call_"))

    def test_responses_stream_events(self):
        r = self.client.post("/v1/responses", headers=AUTH, json={
            "stream": True, "input": "你好"})
        self.assertIn("event: response.created", r.text)
        self.assertIn("event: response.output_text.delta", r.text)
        self.assertIn("event: response.completed", r.text)

    # ---------------------------------------------------------- anthropic
    def test_messages_anthropic_shape_and_tool_use(self):
        r = self.client.post("/v1/messages", headers=AUTH, json={
            "model": "claude-sonnet-4", "max_tokens": 1024,
            "system": "你是助手",
            "messages": [{"role": "user", "content": "你好"}]})
        j = r.json()
        self.assertEqual(j["type"], "message")
        self.assertEqual(j["content"][0], {"type": "text", "text": self.reply})
        self.assertEqual(j["stop_reason"], "end_turn")

        self.reply = ('```json\n{"tool_calls": [{"name": "get_weather", '
                      '"arguments": {"city": "深圳"}}]}\n```')
        r = self.client.post("/v1/messages",
                             headers={"x-api-key": "test-key"}, json={
            "model": "claude-sonnet-4", "max_tokens": 1024,
            "tools": [{"name": "get_weather", "description": "查天气",
                       "input_schema": {"type": "object"}}],
            "messages": [{"role": "user", "content": "深圳天气？"}]})
        j = r.json()
        self.assertEqual(j["stop_reason"], "tool_use")
        block = j["content"][0]
        self.assertEqual(block["type"], "tool_use")
        self.assertEqual(block["input"], {"city": "深圳"})
        self.assertTrue(block["id"].startswith("toolu_"))

    def test_messages_tool_result_and_error_shape(self):
        r = self.client.post("/v1/messages", headers=AUTH, json={
            "model": "claude-sonnet-4", "max_tokens": 1024,
            "messages": [
                {"role": "user", "content": "深圳天气？"},
                {"role": "assistant", "content": [{
                    "type": "tool_use", "id": "toolu_1",
                    "name": "get_weather", "input": {"city": "深圳"}}]},
                {"role": "user", "content": [{
                    "type": "tool_result", "tool_use_id": "toolu_1",
                    "content": "多云"}]},
            ]})
        self.assertEqual(r.status_code, 200)
        prompt = self.calls[-1][1][0]["content"]
        self.assertIn("多云", prompt)
        self.assertIn("toolu_1", prompt)

        r = self.client.post("/v1/messages", json={"messages": []})
        self.assertEqual(r.status_code, 401)
        self.assertEqual(r.json()["type"], "error")
        self.assertEqual(r.json()["error"]["type"], "authentication_error")

    def test_messages_stream(self):
        r = self.client.post("/v1/messages", headers=AUTH, json={
            "model": "claude-sonnet-4", "max_tokens": 1024, "stream": True,
            "messages": [{"role": "user", "content": "你好"}]})
        for ev in ("message_start", "content_block_delta",
                   "message_delta", "message_stop"):
            self.assertIn(f"event: {ev}", r.text)

    # ---------------------------------------------------------- 媒体
    def _without_kernel_fn(self, name):
        """确保内核函数缺失（并行任务落地后本测试仍成立）。"""
        saved = getattr(protocol_kernel, name, None)
        if saved is not None:
            delattr(protocol_kernel, name)
            self.addCleanup(setattr, protocol_kernel, name, saved)

    def test_image_missing_kernel_503_then_mock_ok(self):
        self._without_kernel_fn("protocol_image")
        r = self.client.post("/v1/images/generations", headers=AUTH,
                             json={"prompt": "一只猫"})
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["error"]["code"], "kernel_not_implemented")

        async def fake_image(account, prompt):
            return ["https://example.invalid/cat.png"]
        with mock.patch.object(protocol_kernel, "protocol_image",
                               fake_image, create=True):
            r = self.client.post("/v1/images/generations", headers=AUTH,
                                 json={"prompt": "一只猫", "n": 2})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(len(r.json()["data"]), 2)
        self.assertEqual(r.json()["data"][0]["url"],
                         "https://example.invalid/cat.png")

    def test_video_missing_503_then_url_and_task_id(self):
        self._without_kernel_fn("protocol_video")
        self._without_kernel_fn("protocol_video_status")
        r = self.client.post("/v1/videos", headers=AUTH,
                             json={"prompt": "海浪"})
        self.assertEqual(r.status_code, 503)

        async def fake_video_url(account, prompt):
            return "https://example.invalid/wave.mp4"
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video_url, create=True):
            r = self.client.post("/v1/videos", headers=AUTH,
                                 json={"prompt": "海浪"})
        j = r.json()
        self.assertEqual(j["status"], "completed")
        self.assertEqual(j["url"], "https://example.invalid/wave.mp4")
        r = self.client.get(f"/v1/videos/{j['id']}", headers=AUTH)
        self.assertEqual(r.json()["status"], "completed")

        async def fake_video_task(account, prompt):
            return "task-123"
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video_task, create=True):
            r = self.client.post("/v1/videos", headers=AUTH,
                                 json={"prompt": "海浪"})
        self.assertEqual(r.json()["id"], "task-123")
        self.assertEqual(r.json()["status"], "in_progress")
        r = self.client.get("/v1/videos/task-123", headers=AUTH)
        self.assertEqual(r.json()["status"], "in_progress")
        r = self.client.get("/v1/videos/nope", headers=AUTH)
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json()["error"]["code"], "video_not_found")


if __name__ == "__main__":
    unittest.main(verbosity=2)
