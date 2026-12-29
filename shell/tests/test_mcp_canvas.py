"""MCP 桥 + 画布页离线测试：不联网、不用真实凭据。

跑：cd shell && python -m unittest tests.test_mcp_canvas -v
"""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest import mock

SHELL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHELL))
os.environ["MUSE2API_KEY"] = "test-mcp-key"

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api import mcp_bridge  # noqa: E402

AUTH = {"Authorization": "Bearer test-mcp-key"}


def rpc(client, method, params=None, headers=AUTH):
    return client.post("/mcp", headers=headers, json={
        "jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}})


class McpTest(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(mcp_bridge.router)
        self.client = TestClient(app)

    def test_unauthorized(self):
        r = rpc(self.client, "tools/list", headers={})
        self.assertEqual(r.status_code, 401)

    def test_initialize_and_tools(self):
        r = rpc(self.client, "initialize").json()
        self.assertEqual(r["result"]["serverInfo"]["name"], "muse2api-mcp")
        names = [t["name"] for t in rpc(self.client, "tools/list").json()["result"]["tools"]]
        for want in ("accounts_list", "quota_overview", "chat",
                     "image_generate", "video_generate", "canvas_get",
                     "canvas_node_create", "canvas_node_update",
                     "canvas_node_delete", "canvas_connect",
                     "canvas_disconnect", "canvas_config_batch",
                     "canvas_arrange", "canvas_generate",
                     "canvas_result_get", "canvas_workflow_get",
                     "canvas_workflow_put", "protocol_sessions"):
            self.assertIn(want, names)

    def test_canvas_put_needs_confirm(self):
        r = rpc(self.client, "tools/call", {
            "name": "canvas_workflow_put",
            "arguments": {"workflow": {"workspaces": []}}}).json()
        self.assertTrue(r["result"]["isError"])

    def test_unknown_tool_is_error_not_crash(self):
        r = rpc(self.client, "tools/call", {"name": "nope", "arguments": {}}).json()
        self.assertTrue(r["result"]["isError"])


class McpCanvasOpsTest(unittest.TestCase):
    """画布操作工具：临时 canvas.json，建/连/改/批量/整理/删全链路。"""

    def setUp(self):
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        self.orig = mcp_bridge.CANVAS
        mcp_bridge.CANVAS = Path(self.tmp.name) / "canvas.json"
        app = FastAPI()
        app.include_router(mcp_bridge.router)
        self.client = TestClient(app)

    def tearDown(self):
        mcp_bridge.CANVAS = self.orig
        self.tmp.cleanup()

    def call(self, name, args=None):
        import json as _j
        r = rpc(self.client, "tools/call",
                {"name": name, "arguments": args or {}}).json()
        self.assertFalse(r["result"].get("isError"), r)
        return _j.loads(r["result"]["content"][0]["text"])

    def test_canvas_ops(self):
        ref = self.call("canvas_node_create",
                        {"type": "ref", "title": "人物三视图"})["node"]
        gen = self.call("canvas_node_create",
                        {"type": "gen", "title": "M01",
                         "text": "病房清晨"})["node"]
        self.call("canvas_connect",
                  {"from_id": ref["id"], "to_id": gen["id"]})
        self.call("canvas_node_update",
                  {"node_id": gen["id"], "ratio": "9:16", "dur": 10})
        out = self.call("canvas_config_batch",
                        {"ratio": "16:9", "res": "720p", "dur": 15})
        self.assertEqual(out["updated"], 1)
        self.call("canvas_arrange")
        summary = self.call("canvas_get")
        nodes = {n["id"]: n for n in summary["nodes"]}
        self.assertEqual(nodes[gen["id"]]["ratio"], "16:9")
        self.assertEqual(len(summary["edges"]), 1)
        res = self.call("canvas_result_get", {"node_id": gen["id"]})
        self.assertFalse(res["has_media"])
        self.call("canvas_disconnect",
                  {"from_id": ref["id"], "to_id": gen["id"]})
        self.call("canvas_node_delete", {"node_id": ref["id"]})
        self.assertEqual(len(self.call("canvas_get")["nodes"]), 1)


class CanvasPageTest(unittest.TestCase):
    def test_canvas_markers(self):
        html = (SHELL / "web" / "canvas.html").read_text(encoding="utf-8")
        for marker in ("专业画布", "生成配置", "开始生成", "历史结果",
                       "小助理", "号池", "时间线", "剧本转节点",
                       "自动整理", "隐藏连线", "批量管理", "尾帧接力",
                       "/api/canvas/image", "/api/canvas/video",
                       "/api/accounts", "/api/chat/single"):
            self.assertIn(marker, html)
        self.assertNotIn("museflow", html.lower())
        self.assertNotIn("比特", html)


if __name__ == "__main__":
    unittest.main()


class CanvasFixTest(unittest.TestCase):
    """真实使用问题回归：config 嵌套、默认生图、排布避让、空提示词。"""

    def setUp(self):
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        self.orig = mcp_bridge.CANVAS
        mcp_bridge.CANVAS = Path(self.tmp.name) / "canvas.json"
        app = FastAPI()
        app.include_router(mcp_bridge.router)
        self.client = TestClient(app)

    def tearDown(self):
        mcp_bridge.CANVAS = self.orig
        self.tmp.cleanup()

    def call(self, name, args=None, ok=True):
        import json as _j
        r = rpc(self.client, "tools/call",
                {"name": name, "arguments": args or {}}).json()
        if ok:
            self.assertFalse(r["result"].get("isError"), r)
            return _j.loads(r["result"]["content"][0]["text"])
        return r

    def test_config_nested_and_default_image(self):
        n = self.call("canvas_node_create", {
            "type": "gen", "title": "1 提示词生图",
            "config": {"mode": "image", "prompt": "清晨早点铺",
                       "ratio": "16:9"}})["node"]
        self.assertEqual(n["mode"], "image")
        self.assertEqual(n["model"], "muse-image")
        self.assertEqual(n["text"], "清晨早点铺")
        v = self.call("canvas_node_create",
                      {"type": "gen", "title": "3 图片生成视频",
                       "config": {"mode": "video", "prompt": "缓推",
                                  "duration": 5}})["node"]
        self.assertEqual((v["mode"], v["dur"]), ("video", 5))
        d = self.call("canvas_node_create",
                      {"type": "gen", "title": "新卡"})["node"]
        self.assertEqual(d["mode"], "image")

    def test_arrange_no_overlap_chain(self):
        ids = [self.call("canvas_node_create",
                         {"type": "gen", "title": f"卡{i}",
                          "x": 0, "y": 0})["node"]["id"] for i in range(3)]
        self.call("canvas_connect", {"from_id": ids[0], "to_id": ids[1]})
        self.call("canvas_connect", {"from_id": ids[1], "to_id": ids[2]})
        self.call("canvas_arrange")
        nodes = {n["id"]: n for n in self.call("canvas_get")["nodes"]}
        xs = [nodes[i]["x"] for i in ids]
        self.assertEqual(xs, sorted(xs))
        self.assertEqual(len(set(xs)), 3)

    def test_empty_prompt_blocked(self):
        n = self.call("canvas_node_create",
                      {"type": "gen", "title": "空卡"})["node"]
        r = self.call("canvas_generate", {"node_id": n["id"]}, ok=False)
        self.assertTrue(r["result"].get("isError"))
        self.assertIn("提示词为空", r["result"]["content"][0]["text"])
