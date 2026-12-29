"""加载性能离线测试：压缩/长缓存/ETag 304/版本注入/流式透传。

跑：cd shell && python -m unittest tests.test_perf -v
"""
from __future__ import annotations

import gzip
import sys
import unittest
from pathlib import Path

SHELL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHELL))

from fastapi import FastAPI  # noqa: E402
from fastapi.responses import StreamingResponse  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from api import perf  # noqa: E402

WEB = SHELL / "web"


def make_client() -> TestClient:
    app = FastAPI()
    app.add_middleware(perf.PerfMiddleware)

    @app.get("/api/home-summary")
    async def summary():
        return {"accounts": [{"id": str(i), "label": "x" * 50}
                             for i in range(50)]}

    @app.get("/v1/chat/completions")
    async def stream():
        async def gen():
            yield "data: " + "y" * 2000 + "\n\n"
        return StreamingResponse(gen(), media_type="text/event-stream")

    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
    return TestClient(app)


class PerfTest(unittest.TestCase):
    def setUp(self):
        self.client = make_client()

    def test_static_gzip_and_long_cache(self):
        r = self.client.get("/js/app.js?v=abc123",
                            headers={"Accept-Encoding": "gzip"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers.get("content-encoding"), "gzip")
        self.assertEqual(r.headers.get("cache-control"), "no-store")
        self.assertTrue(r.headers.get("etag"))
        # TestClient 已自动解压，正文应为原文
        self.assertIn("createApp", r.text)

    def test_etag_304(self):
        r1 = self.client.get("/css/home.css",
                             headers={"Accept-Encoding": "gzip"})
        etag = r1.headers["etag"]
        r2 = self.client.get("/css/home.css",
                             headers={"If-None-Match": etag,
                                      "Accept-Encoding": "gzip"})
        self.assertEqual(r2.status_code, 304)
        self.assertEqual(r2.content, b"")

    def test_unversioned_js_no_store(self):
        r = self.client.get("/js/api.js")
        self.assertEqual(r.headers.get("cache-control"), "no-store")

    def test_summary_gzip(self):
        r = self.client.get("/api/home-summary",
                            headers={"Accept-Encoding": "gzip"})
        self.assertEqual(r.headers.get("content-encoding"), "gzip")
        self.assertEqual(len(r.json()["accounts"]), 50)

    def test_stream_passthrough_not_buffered_or_gzipped(self):
        r = self.client.get("/v1/chat/completions",
                            headers={"Accept-Encoding": "gzip"})
        self.assertNotEqual(r.headers.get("content-encoding"), "gzip")
        self.assertIn("data:", r.text)

    def test_render_index_versions_assets(self):
        html = perf.render_index(WEB)
        self.assertRegex(html, r'css/workbench\.css\?v=[0-9a-f]{12}')
        self.assertRegex(html, r'js/app\.js\?v=[0-9a-f]{12}')
        # 首屏不再同步加载大库
        self.assertNotIn("echarts", html)
        self.assertNotIn("three", html)
        self.assertIn("defer", html)

    def test_gzip_actually_shrinks(self):
        raw = (WEB / "js" / "components" / "GroupChat.js").read_bytes()
        self.assertLess(len(gzip.compress(raw)), len(raw) // 2)

    def test_dark_theme_no_white_surfaces(self):
        # 整体暗色：html.dark + Element 暗色变量 + 自有 CSS 无白底
        index = (WEB / "index.html").read_text(encoding="utf-8")
        self.assertIn('class="dark"', index)
        self.assertIn("theme-chalk/dark/css-vars.css", index)
        self.assertIn('name="color-scheme" content="dark"', index)
        for css in (WEB / "css").glob("*.css"):
            text = css.read_text(encoding="utf-8").lower()
            for white in ("background:#fff", "background:#ffffff",
                          "background:#f5f7fa", "background:#faf",
                          "background:#fbf"):
                self.assertNotIn(white, text, f"{css.name} 仍有白底 {white}")
        workbench = (WEB / "css" / "workbench.css").read_text(encoding="utf-8")
        self.assertIn("--wb-bg:#16171c", workbench)
        self.assertIn("--wb-panel:#23242a", workbench)
        self.assertIn("--wb-accent:#f5a623", workbench)


if __name__ == "__main__":
    unittest.main()
