"""openai_api 离线测试：TestClient + mock 协议内核，不联网、不用真实凭据。

跑：cd shell && python -m unittest tests.test_openai_api -v
或：python shell/tests/test_openai_api.py
依赖：fastapi + httpx（shell/requirements.txt 已有）。
"""
from __future__ import annotations

import base64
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
os.environ["MUSE2API_KEY"] = "test-key"  # 优先于 UPSTREAM，防其他测试文件污染 env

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

        # 视频任务落盘指到临时目录，测试绝不写真实 data/video_tasks.json
        self._tasks_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tasks_dir.cleanup)
        self.tasks_file = Path(self._tasks_dir.name) / "video_tasks.json"

        patchers = [
            mock.patch.object(protocol_kernel, "protocol_chat", fake_chat),
            mock.patch.object(openai_api, "ACCOUNTS_FILES", (Path(tmp.name),)),
            mock.patch.object(openai_api, "VIDEO_TASKS_FILE",
                              self.tasks_file),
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


    # ---------------------------------------------- /v1 补齐（方案一）
    PNG = b"\x89PNG\r\n\x1a\n" + b"fake-png-bytes"

    def _decode_data_url(self, url):
        header, _, payload = url.partition(",")
        return header, base64.b64decode(payload)

    def _raw_multipart(self, fields):
        """手拼真 multipart（无文件时 httpx data= 会退化 urlencoded，
        画布 FormData 永远是 multipart，须单独覆盖此形态）。"""
        boundary = "----testboundary42"
        chunks = []
        for k, v in fields.items():
            chunks.append(
                f"--{boundary}\r\nContent-Disposition: form-data; "
                f'name="{k}"\r\n\r\n{v}\r\n'.encode())
        chunks.append(f"--{boundary}--\r\n".encode())
        return b"".join(chunks), {
            "Content-Type": f"multipart/form-data; boundary={boundary}"}

    def test_images_edits_single_and_multi(self):
        seen = []

        async def fake_image(account, prompt, refs=None, **kw):
            seen.append((prompt, list(refs or []), kw))
            return {"url": "https://example.invalid/edited.png"}
        with mock.patch.object(protocol_kernel, "protocol_image",
                               fake_image, create=True):
            # 单图：字段 image，n 字符串，画布脚本同款字段
            r = self.client.post(
                "/v1/images/edits", headers=AUTH,
                data={"model": "muse-image", "prompt": "把猫改成狗",
                      "n": "2", "output_format": "png",
                      "response_format": "b64_json", "size": "1024x1024"},
                files={"image": ("ref.png", self.PNG, "image/png")})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual([d["url"] for d in r.json()["data"]],
                             ["https://example.invalid/edited.png"] * 2)
            self.assertEqual(len(seen), 2)          # n=2 循环调内核
            prompt, refs, kw = seen[0]
            self.assertEqual(prompt, "把猫改成狗")
            self.assertEqual(len(refs), 1)
            header, raw = self._decode_data_url(refs[0])
            self.assertEqual(header, "data:image/png;base64")
            self.assertEqual(raw, self.PNG)          # 文件原样转 data_url
            self.assertEqual(kw.get("size"), "1024x1024")  # size 下发

            # 多图：字段 image[]，顺序保留
            seen.clear()
            png2 = b"\x89PNG\r\n\x1a\n" + b"second"
            r = self.client.post(
                "/v1/images/edits", headers=AUTH,
                data={"model": "muse-image", "prompt": "融合两图", "n": "1"},
                files=[("image[]", ("ref.png", self.PNG, "image/png")),
                       ("image[]", ("ref2.png", png2, "image/png"))])
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(len(r.json()["data"]), 1)
            refs = seen[0][1]
            self.assertEqual([self._decode_data_url(u)[1] for u in refs],
                             [self.PNG, png2])

    def test_images_edits_errors_and_n_clamp(self):
        async def fake_image(account, prompt, refs=None, **kw):
            return ["https://example.invalid/x.png"]
        with mock.patch.object(protocol_kernel, "protocol_image",
                               fake_image, create=True):
            # 无文件 -> 可读 400 _err（urlencoded 与真 multipart 两形态）
            r = self.client.post("/v1/images/edits", headers=AUTH,
                                 data={"prompt": "改图"})
            self.assertEqual(r.status_code, 400)
            self.assertEqual(r.json()["error"]["param"], "image")
            body, ctype = self._raw_multipart({"prompt": "改图"})
            r = self.client.post("/v1/images/edits", content=body,
                                 headers={**AUTH, **ctype})
            self.assertEqual(r.status_code, 400)
            self.assertEqual(r.json()["error"]["param"], "image")
            self.assertIn("参考图", r.json()["error"]["message"])
            # 空 prompt（带文件）-> 400 prompt
            r = self.client.post(
                "/v1/images/edits", headers=AUTH, data={"prompt": "  "},
                files={"image": ("ref.png", self.PNG, "image/png")})
            self.assertEqual(r.status_code, 400)
            self.assertEqual(r.json()["error"]["param"], "prompt")
            # n 非整数 -> 400；n 超上限钳到 4（与 generations 一致）
            r = self.client.post(
                "/v1/images/edits", headers=AUTH,
                data={"prompt": "改图", "n": "abc"},
                files={"image": ("ref.png", self.PNG, "image/png")})
            self.assertEqual(r.status_code, 400)
            self.assertEqual(r.json()["error"]["param"], "n")
            r = self.client.post(
                "/v1/images/edits", headers=AUTH,
                data={"prompt": "改图", "n": "99"},
                files={"image": ("ref.png", self.PNG, "image/png")})
            self.assertEqual(r.status_code, 200)
            self.assertEqual(len(r.json()["data"]), 4)
            # 非 multipart -> 可读 400，不是 FastAPI detail
            r = self.client.post("/v1/images/edits", headers=AUTH,
                                 json={"prompt": "改图"})
            self.assertEqual(r.status_code, 400)
            self.assertIn("error", r.json())
        # 鉴权与 generations 一致
        r = self.client.post(
            "/v1/images/edits", data={"prompt": "改图"},
            files={"image": ("ref.png", self.PNG, "image/png")})
        self.assertEqual(r.status_code, 401)
        self.assertEqual(r.json()["error"]["code"], "invalid_api_key")

    def test_images_generations_size_downstream_quality_ignored(self):
        seen = []

        async def fake_image(account, prompt, **kw):
            seen.append(kw)
            return ["https://example.invalid/cat.png"]
        with mock.patch.object(protocol_kernel, "protocol_image",
                               fake_image, create=True):
            r = self.client.post("/v1/images/generations", headers=AUTH,
                                 json={"prompt": "一只猫",
                                       "size": "1024x1024",
                                       "quality": "high",
                                       "response_format": "b64_json"})
            self.assertEqual(r.status_code, 200)
            # size 内核支持 -> 下发；quality 无对应参数 -> 不硬塞
            self.assertEqual(seen, [{"size": "1024x1024"}])
            # 无 size 时不传任何 kwarg（旧内核签名兼容）
            seen.clear()
            r = self.client.post("/v1/images/generations", headers=AUTH,
                                 json={"prompt": "一只猫"})
            self.assertEqual(r.status_code, 200)
            self.assertEqual(seen, [{}])

    def test_videos_multipart_with_and_without_reference(self):
        seen = []

        async def fake_video(account, prompt, **kw):
            seen.append((prompt, kw))
            return {"url": "https://example.invalid/wave.mp4"}
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video, create=True):
            # 无参考图：画布永远真 multipart，seconds 字符串
            body, ctype = self._raw_multipart(
                {"model": "muse-video", "prompt": "海浪",
                 "seconds": "5", "size": "1280x720"})
            r = self.client.post("/v1/videos", content=body,
                                 headers={**AUTH, **ctype})
            self.assertEqual(r.status_code, 200, r.text)
            j = r.json()
            self.assertEqual(j["status"], "completed")
            self.assertEqual(j["url"], "https://example.invalid/wave.mp4")
            self.assertEqual(j["seconds"], "5")       # 登记原样回显
            self.assertEqual(j["size"], "1280x720")
            prompt, kw = seen[-1]
            self.assertEqual(prompt, "海浪")
            self.assertNotIn("first_frame", kw)
            self.assertEqual(kw.get("duration"), 5.0)  # seconds 下发
            self.assertEqual(kw.get("size"), "1280x720")

            # 带参考图：input_reference -> first_frame data_url
            r = self.client.post(
                "/v1/videos", headers=AUTH,
                data={"model": "muse-video", "prompt": "让图动起来",
                      "seconds": "5"},
                files={"input_reference": ("reference.png", self.PNG,
                                           "image/png")})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()["status"], "completed")
            _prompt, kw = seen[-1]
            header, raw = self._decode_data_url(kw["first_frame"])
            self.assertEqual(header, "data:image/png;base64")
            self.assertEqual(raw, self.PNG)

            # multipart 空 prompt -> 可读 400
            r = self.client.post("/v1/videos", headers=AUTH,
                                 data={"model": "muse-video", "prompt": ""})
            self.assertEqual(r.status_code, 400)
            self.assertEqual(r.json()["error"]["param"], "prompt")
        # multipart 也要鉴权
        r = self.client.post("/v1/videos", data={"prompt": "海浪"})
        self.assertEqual(r.status_code, 401)
        self.assertEqual(r.json()["error"]["code"], "invalid_api_key")

    def test_videos_json_regression_seconds_size_downstream(self):
        seen = []

        async def fake_video(account, prompt, **kw):
            seen.append((prompt, kw))
            return "https://example.invalid/wave.mp4"
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video, create=True):
            r = self.client.post("/v1/videos", headers=AUTH, json={
                "model": "sora", "prompt": "海浪", "seconds": 5,
                "size": "1280x720"})
            self.assertEqual(r.status_code, 200)
            j = r.json()
            self.assertEqual(j["model"], "muse-video")  # 别名照旧
            self.assertEqual(j["seconds"], 5)           # JSON 原样回显
            self.assertEqual(seen[-1][1],
                             {"size": "1280x720", "duration": 5.0})
            # 无 seconds/size：不传 kwarg，旧签名兼容
            r = self.client.post("/v1/videos", headers=AUTH,
                                 json={"prompt": "海浪"})
            self.assertEqual(r.status_code, 200)
            self.assertEqual(seen[-1][1], {})
        # 非法 JSON 照旧 400 _err
        r = self.client.post("/v1/videos", headers=AUTH, content=b"not-json")
        self.assertEqual(r.status_code, 400)
        self.assertIn("error", r.json())

    def test_video_content_forward_no_url_and_unknown(self):
        self._without_kernel_fn("protocol_video_status")

        async def fake_video_url(account, prompt, **kw):
            return "https://example.invalid/wave.mp4"
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video_url, create=True):
            vid = self.client.post("/v1/videos", headers=AUTH,
                                   json={"prompt": "海浪"}).json()["id"]

        async def fake_fetch(url):
            self.assertEqual(url, "https://example.invalid/wave.mp4")
            return b"fake-mp4-bytes", "video/mp4"
        with mock.patch.object(openai_api, "_fetch_url_bytes", fake_fetch):
            r = self.client.get(f"/v1/videos/{vid}/content", headers=AUTH)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.content, b"fake-mp4-bytes")
        self.assertIn("video/mp4", r.headers["content-type"])

        # 转发下载失败 -> 502 可读 _err
        async def failing_fetch(url):
            raise OSError("连接被重置（mock）")
        with mock.patch.object(openai_api, "_fetch_url_bytes",
                               failing_fetch):
            r = self.client.get(f"/v1/videos/{vid}/content", headers=AUTH)
        self.assertEqual(r.status_code, 502)
        self.assertEqual(r.json()["error"]["code"],
                         "video_content_fetch_failed")

        # 进行中无 url -> 可读 404 _err
        async def fake_video_task(account, prompt, **kw):
            return "task-pending"
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video_task, create=True):
            self.client.post("/v1/videos", headers=AUTH,
                             json={"prompt": "海浪"})
        r = self.client.get("/v1/videos/task-pending/content",
                            headers=AUTH)
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json()["error"]["code"],
                         "video_content_not_available")
        self.assertIn("尚无可下载内容", r.json()["error"]["message"])

        # 未知 id -> 404 video_not_found；无鉴权 -> 401
        r = self.client.get("/v1/videos/nope/content", headers=AUTH)
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json()["error"]["code"], "video_not_found")
        r = self.client.get(f"/v1/videos/{vid}/content")
        self.assertEqual(r.status_code, 401)

        # 登记 url 是 data: 时直接解码，不走网络
        async def fake_video_data(account, prompt, **kw):
            return ("data:video/mp4;base64,"
                    + base64.b64encode(b"data-mp4").decode())
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video_data, create=True):
            vid2 = self.client.post("/v1/videos", headers=AUTH,
                                    json={"prompt": "海浪"}).json()["id"]
        r = self.client.get(f"/v1/videos/{vid2}/content", headers=AUTH)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.content, b"data-mp4")
        self.assertIn("video/mp4", r.headers["content-type"])

        # completed 但登记无 url：先问内核补 url 再转发，不直接 404
        openai_api._register_video_task({
            "id": "task-nourl", "model": "muse-video",
            "status": "completed", "progress": 100,
            "created_at": 1000, "seconds": None, "size": None,
            "url": None, "account_id": "a1"})

        async def fake_status(account, task_id):
            return {"status": "completed", "progress": 100,
                    "url": "https://example.invalid/wave.mp4"}
        with mock.patch.object(protocol_kernel, "protocol_video_status",
                               fake_status, create=True), \
                mock.patch.object(openai_api, "_fetch_url_bytes",
                                  fake_fetch):
            r = self.client.get("/v1/videos/task-nourl/content",
                                headers=AUTH)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.content, b"fake-mp4-bytes")

    def test_video_tasks_persist_reload_and_status_change(self):
        self._without_kernel_fn("protocol_video_status")

        async def fake_video_url(account, prompt, **kw):
            return "https://example.invalid/done.mp4"
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video_url, create=True):
            done_id = self.client.post(
                "/v1/videos", headers=AUTH,
                data={"model": "muse-video", "prompt": "海浪",
                      "seconds": "5"}).json()["id"]

        async def fake_video_task(account, prompt, **kw):
            return "task-persist"
        with mock.patch.object(protocol_kernel, "protocol_video",
                               fake_video_task, create=True):
            self.client.post("/v1/videos", headers=AUTH,
                             json={"prompt": "海浪"})

        # 已落盘：两条都在，字段齐全
        self.assertTrue(self.tasks_file.exists())
        saved = json.loads(self.tasks_file.read_text(encoding="utf-8"))
        by_id = {t["id"]: t for t in saved["tasks"]}
        self.assertEqual(by_id[done_id]["status"], "completed")
        self.assertEqual(by_id[done_id]["url"],
                         "https://example.invalid/done.mp4")
        self.assertEqual(by_id[done_id]["seconds"], "5")
        self.assertTrue(by_id[done_id]["account_id"])
        self.assertEqual(by_id["task-persist"]["status"], "in_progress")

        # 模拟重启：清内存 -> 从盘加载 -> GET 不 404
        openai_api._VIDEO_TASKS.clear()
        openai_api._VIDEO_TASKS.update(openai_api._load_video_tasks())
        r = self.client.get(f"/v1/videos/{done_id}", headers=AUTH)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["status"], "completed")
        self.assertEqual(r.json()["url"],
                         "https://example.invalid/done.mp4")
        r = self.client.get("/v1/videos/task-persist", headers=AUTH)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["status"], "in_progress")

        # 状态变更（轮询刷到 completed）也落盘，重启后仍是 completed
        async def fake_status(account, task_id):
            return {"status": "completed", "progress": 100,
                    "url": "https://example.invalid/late.mp4"}
        with mock.patch.object(protocol_kernel, "protocol_video_status",
                               fake_status, create=True):
            r = self.client.get("/v1/videos/task-persist", headers=AUTH)
        self.assertEqual(r.json()["status"], "completed")
        openai_api._VIDEO_TASKS.clear()
        openai_api._VIDEO_TASKS.update(openai_api._load_video_tasks())
        r = self.client.get("/v1/videos/task-persist", headers=AUTH)
        self.assertEqual(r.json()["status"], "completed")
        self.assertEqual(r.json()["url"],
                         "https://example.invalid/late.mp4")

        # 文件损坏容错：加载回 {}，不抛
        self.tasks_file.write_text("{不是 json", encoding="utf-8")
        self.assertEqual(openai_api._load_video_tasks(), {})
        self.tasks_file.write_text('{"tasks": "形态不对"}',
                                   encoding="utf-8")
        self.assertEqual(openai_api._load_video_tasks(), {})
        # 文件缺失同样回 {}
        self.tasks_file.unlink()
        self.assertEqual(openai_api._load_video_tasks(), {})

    def test_video_tasks_concurrent_register(self):
        import threading
        openai_api._VIDEO_TASKS.clear()

        def register(i):
            openai_api._register_video_task({
                "id": f"task-{i}", "model": "muse-video",
                "status": "completed", "progress": 100,
                "created_at": 1000 + i, "seconds": None, "size": None,
                "url": f"https://example.invalid/{i}.mp4",
                "account_id": "a1"})
        threads = [threading.Thread(target=register, args=(i,))
                   for i in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        # 并发写盘不丢条目、不写坏文件
        loaded = openai_api._load_video_tasks()
        self.assertEqual(len(loaded), 20)
        self.assertEqual(loaded["task-7"]["url"],
                         "https://example.invalid/7.mp4")


if __name__ == "__main__":
    unittest.main(verbosity=2)
