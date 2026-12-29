"""Agnes 通道离线测试：不联网、不用真实凭据（mock httpx）。

跑：cd shell && python -m unittest tests.test_agnes -v
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

SHELL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHELL))
os.environ.pop("AGNES_API_KEY", None)
os.environ.pop("AGNES_PUBLIC_BASE_URL", None)

from api import agnes  # noqa: E402


class PayloadTest(unittest.TestCase):
    def test_clamp_and_rewrite(self):
        with mock.patch.dict(os.environ,
                             {"AGNES_PUBLIC_BASE_URL": "https://example.com/"}):
            p = agnes.build_payload("让 @图片1 动起来 @Picture-2",
                                    ["/media/a.webp", "https://x/y.png"],
                                    ratio="9:16", dur=30)
        self.assertEqual(p["model"], "agnes-video-2.5-flash")
        self.assertEqual(p["seconds"], "12")
        self.assertEqual(p["size"], "720P")
        self.assertEqual(p["aspect_ratio"], "9:16")
        self.assertEqual(p["images"],
                         ["https://example.com/media/a.webp",
                          "https://x/y.png"])
        self.assertIn("<Picture 1>", p["prompt"])
        self.assertIn("<Picture 2>", p["prompt"])

    def test_refs_capped_at_5(self):
        p = agnes.build_payload("x", [f"https://x/{i}.png" for i in range(9)])
        self.assertEqual(len(p["images"]), 5)

    def test_local_ref_without_public_base_errors(self):
        with mock.patch.object(agnes, "public_base", return_value=""):
            with self.assertRaises(agnes.AgnesError):
                agnes.ref_url("/media/a.png")

    def test_data_url_ref_rejected(self):
        with self.assertRaises(agnes.AgnesError):
            agnes.ref_url("data:image/png;base64,AAAA")

    def test_no_key_errors_friendly(self):
        with mock.patch.object(agnes, "api_key", return_value=""):
            with self.assertRaisesRegex(agnes.AgnesError, "设置页"):
                asyncio.run(agnes.agnes_video("x"))


class FlowTest(unittest.TestCase):
    def test_create_poll_download_localizes(self):
        calls = []

        class Resp:
            def __init__(self, status, data=None, content=b""):
                self.status_code = status
                self._data = data or {}
                self.content = content

            def json(self):
                return self._data

            def raise_for_status(self):
                pass

        class Client:
            def __init__(self, *a, **k):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                pass

            async def request(self, method, url, json=None, headers=None,
                              follow_redirects=True):
                calls.append((method, url, json, headers, follow_redirects))
                if method == "POST":
                    return Resp(200, {"video_id": "v1"})
                return Resp(200, {"status": "completed",
                                  "url": "https://cdn.example.com/out.mp4"})

            async def get(self, url):
                return Resp(200, content=b"fake-mp4-bytes")

        async def no_sleep(_):
            pass

        import tempfile
        with tempfile.TemporaryDirectory() as td, \
                mock.patch.object(agnes, "MEDIA_DIR", Path(td)), \
                mock.patch.object(agnes, "api_key", return_value="k"), \
                mock.patch.object(agnes.httpx, "AsyncClient", Client), \
                mock.patch.object(agnes.asyncio, "sleep", no_sleep):
            r = asyncio.run(agnes.agnes_video(
                "动起来", refs=["https://x/a.png"], dur=3))
            self.assertTrue(r["url"].startswith("/media/"))
            self.assertTrue(r["url"].endswith(".mp4"))
            self.assertTrue((Path(td) / Path(r["url"]).name).is_file())
        post = calls[0]
        self.assertEqual(post[2]["seconds"], "4")  # 下限钳制
        self.assertFalse(post[4])  # 鉴权请求不跟随重定向
        self.assertEqual(post[3]["Authorization"], "Bearer k")


class McpCanvasAgnesTest(unittest.TestCase):
    def test_canvas_generate_agnes_no_account_needed(self):
        from api import mcp_bridge
        doc = {"workspaces": [{"id": "ws1", "name": "w", "edges": [],
                               "nodes": [{"id": "g1", "type": "gen",
                                          "title": "Agnes 视频", "mode": "video",
                                          "model": "agnes-video-2.5-flash",
                                          "text": "镜头缓推", "ratio": "16:9",
                                          "dur": 10, "x": 0, "y": 0}]}],
               "active": "ws1"}
        w = doc["workspaces"][0]

        async def fake_video(prompt, refs=None, ratio="16:9", dur=10):
            return {"url": "/media/fake.mp4", "model": agnes.MODEL}

        with mock.patch.object(mcp_bridge.agnes, "agnes_video", fake_video), \
                mock.patch.object(mcp_bridge, "_save_canvas", lambda d: None), \
                mock.patch.object(mcp_bridge, "_pick",
                                  side_effect=AssertionError("不该选账号")):
            r = asyncio.run(mcp_bridge._canvas_generate(
                doc, w, w["nodes"][0], None))
        self.assertEqual(r["channel"], "agnes")
        self.assertEqual(w["nodes"][0]["media"], "/media/fake.mp4")


if __name__ == "__main__":
    unittest.main()
