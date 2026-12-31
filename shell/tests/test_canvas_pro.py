"""infinite-canvas 集成离线测试：mock 上游，不联网、不用真实凭据。

跑：cd shell && python -m unittest tests.test_canvas_pro -v
覆盖：未授权 401、登录会话放行、Host/Origin 改写、Cookie/密钥不转发、
HTML 主题注入、SSE 流式不缓冲、WS 透传、渠道预置补缺不覆盖、无 Node 降级。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SHELL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHELL))

from api import auth, canvas_pro  # noqa: E402


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class MockCanvas:
    """最小 infinite-canvas 替身：health / HTML / channels / SSE / WS。"""

    def __init__(self):
        self.channels: list = []
        self.seen: dict[str, dict] = {}
        self.server = None
        self.port = free_port()

    async def start(self):
        self.server = await asyncio.start_server(
            self.handle, "127.0.0.1", self.port)

    async def stop(self):
        self.server.close()
        await self.server.wait_closed()

    async def handle(self, reader, writer):
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
            lines = head.decode("iso-8859-1").split("\r\n")
            method, target = lines[0].split(" ", 2)[:2]
            headers = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            self.seen[target] = headers
            path = target.split("?")[0]

            def reply(status, body, ctype="application/json"):
                if isinstance(body, str):
                    body = body.encode()
                writer.write(
                    f"HTTP/1.1 {status} OK\r\nContent-Type: {ctype}\r\n"
                    f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
                    .encode() + body)

            if path == "/health":
                reply(200, "{}")
            elif method == "GET" and path in ("/", "/create", "/canvas", "/prompts"):
                reply(200, "<html><head><title>canvas</title></head>"
                           "<body>mock-canvas</body></html>",
                      "text/html; charset=utf-8")
            elif path == "/api/channels" and method == "GET":
                reply(200, json.dumps({"channels": self.channels}))
            elif path == "/api/channels" and method == "PUT":
                n = int(headers.get("content-length") or 0)
                body = await reader.readexactly(n)
                self.channels = json.loads(body)["channels"]
                reply(200, "{}")
            elif path == "/api/models/execute":
                writer.write(b"HTTP/1.1 200 OK\r\n"
                             b"Content-Type: text/event-stream\r\n"
                             b"Connection: close\r\n\r\n"
                             b"data: first\n\n")
                await writer.drain()
                await asyncio.sleep(0.4)
                writer.write(b"data: second\n\n")
            elif path == "/events" and headers.get("upgrade") == "websocket":
                accept = base64.b64encode(hashlib.sha1(
                    (headers["sec-websocket-key"]
                     + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()
                ).digest()).decode()
                writer.write(
                    ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                     f"Connection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n")
                    .encode())
                await writer.drain()
                data = await asyncio.wait_for(reader.read(1024), 10)
                writer.write(b"echo:" + data)
            else:
                reply(404, "{}")
            await writer.drain()
        except Exception:
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass


async def raw_request(port: int, request: bytes, read_all=True) -> bytes:
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(request)
    await writer.drain()
    data = b""
    try:
        while read_all:
            chunk = await asyncio.wait_for(reader.read(65536), 10)
            if not chunk:
                break
            data += chunk
    except asyncio.TimeoutError:
        pass
    writer.close()
    return data


class CanvasProTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self._patchers = [
            mock.patch.object(auth, "AUTH_FILE", root / "auth.json"),
            mock.patch.object(auth, "SESSION_FILE", root / "sessions.json"),
            mock.patch.dict(os.environ, {"MUSE2API_KEY": "test-key-123",
                                         "MUSE2API_PORT": "18610"}),
        ]
        for p in self._patchers:
            p.start()
        auth.set_password("pw-for-test")
        tok, _ = auth.create_session(True)
        self.cookie = f"{auth.COOKIE}={tok}"
        self.upstream = MockCanvas()
        await self.upstream.start()
        self.mgr = canvas_pro.CanvasProManager(
            spawn=False, proxy_port=0, proxy_host="127.0.0.1",
            internal_port=self.upstream.port,
            data_dir=root / "canvas-pro")
        await self.mgr.start()
        for _ in range(50):
            if self.mgr.healthy and self.mgr.channel_preset.startswith("ok"):
                break
            await asyncio.sleep(0.1)
        self.proxy_port = self.mgr.status()["proxy_port"]

    async def asyncTearDown(self):
        await self.mgr.stop()
        await self.upstream.stop()
        for p in self._patchers:
            p.stop()
        self.tmp.cleanup()

    def req(self, path, extra=""):
        return (f"GET {path} HTTP/1.1\r\nHost: example.test:18611\r\n"
                f"{extra}\r\n").encode()

    async def test_unauthorized_401(self):
        data = await raw_request(self.proxy_port, self.req(
            "/", "Accept: text/html\r\n"))
        self.assertIn(b"401", data.split(b"\r\n")[0])
        data = await raw_request(self.proxy_port, self.req("/api/channels"))
        self.assertIn(b"401", data.split(b"\r\n")[0])

    async def test_authed_html_theme_and_header_rewrite(self):
        data = await raw_request(self.proxy_port, self.req(
            "/", f"Accept: text/html\r\nCookie: {self.cookie}\r\n"
                 "Origin: http://example.test:18611\r\n"))
        text = data.decode("utf-8", "replace")
        self.assertIn("200", text.split("\r\n")[0])
        self.assertIn("mock-canvas", text)
        self.assertIn("muse2api-canvas-theme", text)      # 主题注入
        self.assertIn("--background:oklch", text)
        seen = self.upstream.seen["/"]
        self.assertEqual(seen["host"], f"127.0.0.1:{self.upstream.port}")
        self.assertEqual(seen["origin"],
                         f"http://127.0.0.1:{self.upstream.port}")
        self.assertNotIn("cookie", seen)                  # 会话不转发上游

    async def test_api_key_auth_and_no_key_forward(self):
        data = await raw_request(self.proxy_port, self.req(
            "/api/channels", "Authorization: Bearer test-key-123\r\n"))
        self.assertIn(b"200", data.split(b"\r\n")[0])
        self.assertNotIn("authorization", self.upstream.seen["/api/channels"])

    async def test_channel_preset(self):
        self.assertTrue(self.mgr.channel_preset.startswith("ok"))
        ch = next(c for c in self.upstream.channels
                  if c["id"] == "muse2api")
        self.assertEqual(ch["baseUrl"], "http://127.0.0.1:18610/v1")
        grp = ch["groups"][0]
        self.assertEqual(grp["apiKey"], "test-key-123")
        models = {(m["name"], m["capability"], m["scriptId"])
                  for m in grp["models"]}
        self.assertEqual(models, {
            ("muse-spark", "text", "openai-chat-text"),
            ("muse-image", "image", "openai-image"),
            ("muse-video", "video", "openai-video")})

    async def test_sse_not_buffered(self):
        reader, writer = await asyncio.open_connection(
            "127.0.0.1", self.proxy_port)
        writer.write(self.req(
            "/api/models/execute",
            f"Cookie: {self.cookie}\r\nAccept: text/event-stream\r\n"))
        await writer.drain()
        first = await asyncio.wait_for(reader.readuntil(b"first"), 5)
        self.assertIn(b"text/event-stream", first)
        # second 要 0.4s 后才来：能先读到 first 即未整包缓冲
        rest = await asyncio.wait_for(reader.readuntil(b"second"), 5)
        self.assertIn(b"second", rest)
        writer.close()

    async def test_websocket_passthrough(self):
        key = base64.b64encode(b"0123456789abcdef").decode()
        reader, writer = await asyncio.open_connection(
            "127.0.0.1", self.proxy_port)
        writer.write((
            "GET /events?clientId=t1 HTTP/1.1\r\nHost: example.test:18611\r\n"
            f"Cookie: {self.cookie}\r\nUpgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
            "Origin: http://example.test:18611\r\n\r\n").encode())
        await writer.drain()
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        self.assertIn(b"101", head.split(b"\r\n")[0])
        seen = self.upstream.seen["/events?clientId=t1"]
        self.assertEqual(seen["origin"],
                         f"http://127.0.0.1:{self.upstream.port}")
        self.assertNotIn("cookie", seen)
        writer.write(b"ping-frame")
        await writer.drain()
        echo = await asyncio.wait_for(reader.readuntil(b"ping-frame"), 5)
        self.assertIn(b"echo:ping-frame", echo)
        writer.close()


class MergeChannelsTest(unittest.TestCase):
    def test_fill_missing_keep_user_changes(self):
        existing = [
            {"id": "mine", "name": "我的渠道", "baseUrl": "https://x.test/v1",
             "groups": [{"id": "g", "name": "组", "apiKey": "k",
                         "models": []}]},
            {"id": "muse2api", "name": "我改的名字",
             "baseUrl": "https://proxy.test/v1",
             "groups": [{"id": "muse2api-default", "name": "默认组",
                         "apiKey": "", "hasApiKey": True,
                         "models": [{"name": "muse-image",
                                     "capability": "image",
                                     "scriptId": "my-script"}]}]},
        ]
        out, changed = canvas_pro.merge_channels(
            existing, "http://127.0.0.1:18610/v1", "mgmt-key")
        self.assertTrue(changed)
        self.assertEqual(out[0], existing[0])             # 用户渠道不动
        ch = out[1]
        self.assertEqual(ch["name"], "我改的名字")
        self.assertEqual(ch["baseUrl"], "https://proxy.test/v1")  # 外部地址不覆盖
        models = {(m["name"], m["scriptId"]) for m in ch["groups"][0]["models"]}
        self.assertIn(("muse-image", "my-script"), models)  # 已有模型不覆盖
        self.assertIn(("muse-spark", "openai-chat-text"), models)
        self.assertIn(("muse-video", "openai-video"), models)
        self.assertEqual(ch["groups"][0]["apiKey"], "mgmt-key")  # 托管钥对齐

    def test_loopback_base_aligned_and_idempotent(self):
        out, changed = canvas_pro.merge_channels(
            [], "http://127.0.0.1:18610/v1", "k")
        self.assertTrue(changed)
        out2, changed2 = canvas_pro.merge_channels(
            out, "http://127.0.0.1:18610/v1", "k",
            key_needs_write=False)
        self.assertFalse(changed2)
        out3, _ = canvas_pro.merge_channels(
            out, "http://127.0.0.1:9999/v1", "k", key_needs_write=False)
        self.assertEqual(out3[0]["baseUrl"], "http://127.0.0.1:9999/v1")


class DegradeTest(unittest.IsolatedAsyncioTestCase):
    async def test_no_node_degrades_not_crashes(self):
        tmp = tempfile.TemporaryDirectory()
        root = Path(tmp.name)
        with mock.patch.object(auth, "AUTH_FILE", root / "auth.json"), \
                mock.patch.object(auth, "SESSION_FILE", root / "s.json"), \
                mock.patch.object(canvas_pro, "find_node",
                                  return_value=(None, "未找到 Node >=22")):
            auth.set_password("pw")
            tok, _ = auth.create_session(True)
            mgr = canvas_pro.CanvasProManager(
                spawn=True, proxy_port=0, proxy_host="127.0.0.1",
                internal_port=free_port(), data_dir=root / "d")
            await mgr.start()
            for _ in range(50):
                if mgr.state == "degraded":
                    break
                await asyncio.sleep(0.1)
            self.assertEqual(mgr.state, "degraded")
            self.assertIn("Node", mgr.reason)
            port = mgr.status()["proxy_port"]
            data = await raw_request(port, (
                "GET / HTTP/1.1\r\nHost: x\r\n"
                f"Cookie: {auth.COOKIE}={tok}\r\n\r\n").encode())
            self.assertIn(b"502", data.split(b"\r\n")[0])
            self.assertIn("本地/兜底".encode(), data)
            data = await raw_request(port, b"GET / HTTP/1.1\r\nHost: x\r\n\r\n")
            self.assertIn(b"401", data.split(b"\r\n")[0])
            await mgr.stop()
        tmp.cleanup()


class EntryPageTest(unittest.TestCase):
    def test_entry_and_status_auth(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        tmp = tempfile.TemporaryDirectory()
        root = Path(tmp.name)
        with mock.patch.object(auth, "AUTH_FILE", root / "auth.json"), \
                mock.patch.object(auth, "SESSION_FILE", root / "s.json"):
            auth.set_password("pw")
            tok, _ = auth.create_session(True)
            app = FastAPI()
            app.include_router(canvas_pro.router)
            client = TestClient(app, raise_server_exceptions=False)
            r = client.get("/canvas-pro", follow_redirects=False)
            self.assertEqual(r.status_code, 302)
            r = client.get("/api/canvas-pro/status")
            self.assertEqual(r.status_code, 401)
            client.cookies.set(auth.COOKIE, tok)
            r = client.get("/canvas-pro")
            self.assertEqual(r.status_code, 200)
            self.assertIn("旧画布（本地/兜底）", r.text)
            self.assertIn("basketikun", r.text)
            r = client.get("/api/canvas-pro/status")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()["proxy_port"], 18611)
            self.assertEqual(r.json()["internal_port"], 17372)
            self.assertEqual(r.json()["same_origin_entry"], "/create")
            self.assertNotIn("https 页面内嵌", r.text)
        tmp.cleanup()


class SameOriginProxyTest(unittest.TestCase):
    """同源根路径代理：https 域名下 /create 等直达画布，无混合内容。"""

    def test_same_origin_pages_and_api(self):
        import threading
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        tmp = tempfile.TemporaryDirectory()
        root = Path(tmp.name)
        upstream = MockCanvas()
        loop = asyncio.new_event_loop()
        thread = threading.Thread(
            target=lambda: (asyncio.set_event_loop(loop),
                            loop.run_until_complete(upstream.start()),
                            loop.run_forever()), daemon=True)
        thread.start()
        for _ in range(50):
            if upstream.server is not None:
                break
            import time; time.sleep(0.1)
        mgr = canvas_pro.manager
        old_port, old_healthy = mgr.internal_port, mgr.healthy
        mgr.internal_port, mgr.healthy = upstream.port, True
        mgr._health_cache = (0.0, False)
        try:
            with mock.patch.object(auth, "AUTH_FILE", root / "auth.json"), \
                    mock.patch.object(auth, "SESSION_FILE", root / "s.json"):
                auth.set_password("pw")
                tok, _ = auth.create_session(True)
                app = FastAPI()
                app.include_router(canvas_pro.router)
                client = TestClient(app, raise_server_exceptions=False)
                self.assertEqual(client.get("/create").status_code, 401)
                self.assertEqual(
                    client.get("/api/storage/projects").status_code, 401)
                client.cookies.set(auth.COOKIE, tok)
                r = client.get("/create")
                self.assertEqual(r.status_code, 200)
                self.assertIn("mock-canvas", r.text)
                self.assertIn("muse2api-canvas-theme", r.text)
                r = client.get("/api/channels")
                self.assertEqual(r.status_code, 200, r.text[:200])
                self.assertIn("channels", r.json())
                # 工作台图标优先本地文件，不被画布 /assets 代理吞掉
                r = client.get("/assets/icons/logo.png")
                self.assertEqual(r.status_code, 200)
                self.assertIn("image/png", r.headers["content-type"])
        finally:
            mgr.internal_port, mgr.healthy = old_port, old_healthy
            loop.call_soon_threadsafe(loop.stop)
            tmp.cleanup()


if __name__ == "__main__":
    unittest.main()
