"""协议媒体通道离线测试：事件样本解析 + fake conn 全流程，不联网。

运行：python3 -m unittest discover -s shell/tests -v
（在 integrator/ 目录下）
"""
import asyncio
import base64
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api import muse_protocol as mp          # noqa: E402
from api import protocol_kernel as pk        # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
MP4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 32
GRANT_URL = "https://vm.metaaivm.com/media/raw/workspace/rain.png?media_grant=abc.def"


def kinds(cands):
    return [(c.kind, c.source_type, c.value) for c in cands]


class TextForms(unittest.TestCase):
    def test_markdown_daemon(self):
        c = mp.collect_media_from_text("好了 ![cat](/fs/raw/workspace/cat.png)")
        self.assertEqual(kinds(c), [("image", "daemon", "workspace/cat.png")])

    def test_bracket_tag(self):
        c = mp.collect_media_from_text("[video: video/mp4 workspace/out/clip.mp4]")
        self.assertEqual(kinds(c), [("video", "daemon", "workspace/out/clip.mp4")])
        self.assertEqual(c[0].mime_type, "video/mp4")

    def test_bracket_http_and_hex16(self):
        c = mp.collect_media_from_text(
            f"[image: image/png {GRANT_URL}] [0123456789abcdef.png]")
        self.assertIn(("image", "http", GRANT_URL), kinds(c))
        self.assertIn(("image", "daemon", "0123456789abcdef.png"), kinds(c))

    def test_plain_path_and_uploaded_excluded(self):
        c = mp.collect_media_from_text(
            "成品 workspace/out/a.mp4 参考 workspace/user/files/ref_0_x.png")
        self.assertEqual(kinds(c), [("video", "daemon", "workspace/out/a.mp4")])

    def test_strip_placeholders(self):
        t = mp.strip_media_placeholders(
            "生成好了 ![x](sandbox://workspace/a.png) 请查收")
        self.assertNotIn("sandbox", t)
        self.assertIn("生成好了", t)


class StructuredForms(unittest.TestCase):
    def test_variants_path_fallback_merge(self):
        ev = {"event": "delta.message_done", "payload": {"media": [
            {"type": "image", "path": "workspace/rain.png",
             "variants": {"original": GRANT_URL}}]}}
        c = mp.collect_media_candidates(ev)
        self.assertEqual(len(c), 1)
        self.assertEqual(c[0].source_type, "daemon")
        self.assertEqual(c[0].fallback_url, GRANT_URL)

    def test_variants_only_http(self):
        ev = {"payload": {"attachments": [
            {"type": "video",
             "variants": {"original": "https://cdn.example.com/v.mp4?media_grant=xyz"}}]}}
        c = mp.collect_media_candidates(ev)
        self.assertEqual(c[0].source_type, "http")
        self.assertEqual(c[0].kind, "video")

    def test_tool_metadata_media_paths(self):
        ev = {"payload": {"content": [
            {"type": "tool_call", "result": {"metadata": {
                "output": json.dumps({"media_type": "video",
                                      "media_paths": ["workspace/v.mp4"]})}}}]}}
        self.assertEqual(kinds(mp.collect_media_candidates(ev)),
                         [("video", "daemon", "workspace/v.mp4")])

    def test_tool_file_paths(self):
        ev = {"payload": {"content": [
            {"type": "tool_call", "result": {"metadata": {
                "file_type": "image",
                "file_paths": ["/home/hatch/workspace/pic.jpg"]}}}]}}
        self.assertEqual(kinds(mp.collect_media_candidates(ev)),
                         [("image", "daemon", "workspace/pic.jpg")])

    def test_data_base64_and_image_url_obj(self):
        b64 = base64.b64encode(PNG).decode()
        ev = {"payload": {"images": [
            {"type": "image", "mime_type": "image/png", "data_base64": b64},
            {"type": "image_url",
             "image_url": {"url": "/fs/raw/workspace/out.jpg"}}]}}
        c = mp.collect_media_candidates(ev)
        self.assertEqual(c[0].source_type, "data")
        self.assertTrue(c[0].value.startswith("data:image/png;base64,"))
        self.assertEqual(kinds(c)[1], ("image", "daemon", "workspace/out.jpg"))

    def test_http_grant_and_plain_link_ignored(self):
        ev = {"payload": {"resources": [
            {"type": "file", "url": GRANT_URL},
            {"type": "link", "url": "https://example.com/page"}]}}
        c = mp.collect_media_candidates(ev)
        # media_grant 直链归一为 daemon 路径，原 URL 留作 fallback
        self.assertEqual(kinds(c), [("image", "daemon", "workspace/rain.png")])
        self.assertEqual(c[0].fallback_url, GRANT_URL)

    def test_user_echo_skipped_and_uploaded_filtered(self):
        ev = {"payload": {"messages": [
            {"role": "user", "content": [
                {"type": "image", "path": "workspace/user/files/r.png"}]},
            {"role": "assistant", "content": [
                {"type": "image", "path": "workspace/user/files/r.png"},
                {"type": "image", "path": "workspace/new.png"}]}]}}
        c = mp.filter_uploaded(mp.collect_media_candidates(ev),
                               ["workspace/user/files/r.png"])
        self.assertEqual(kinds(c), [("image", "daemon", "workspace/new.png")])

    def test_display_text_scanned(self):
        ev = {"event": "message.assistant",
              "payload": {"display_text": "![v](/media/raw/workspace/v.mp4)"}}
        self.assertEqual(kinds(mp.collect_media_candidates(ev)),
                         [("video", "daemon", "workspace/v.mp4")])


class HistoryTurn(unittest.TestCase):
    HIST = {"chat_events": [
        {"event": "message.user", "node_id": "old",
         "payload": {"display_text": "旧"}},
        {"event": "message.assistant",
         "payload": {"display_text": "![o](/fs/raw/workspace/old.png)"}},
        {"event": "message.user", "payload": {"node_id": "node-1"}},
        {"event": "delta.presentation", "payload": {"media": [
            {"type": "video", "path": "workspace/clip.mp4"}]}},
        {"event": "message.user", "node_id": "next", "payload": {}},
        {"event": "message.assistant",
         "payload": {"display_text": "![n](/fs/raw/workspace/next.png)"}},
    ]}

    def test_turn_window_by_node(self):
        c = mp.extract_media_from_history(self.HIST, "node-1")
        self.assertEqual(kinds(c), [("video", "daemon", "workspace/clip.mp4")])

    def test_no_match_no_fallback(self):
        self.assertEqual(mp.extract_media_from_history(self.HIST, "nope"), [])
        c = mp.extract_media_from_history(self.HIST, "nope",
                                          fallback_latest=True)
        self.assertEqual(kinds(c), [("image", "daemon", "workspace/next.png")])


class Helpers(unittest.TestCase):
    def test_normalize_path(self):
        self.assertEqual(mp.normalize_daemon_rel_path(
            "sandbox://workspace/a/b.png?x=1"), "workspace/a/b.png")
        self.assertEqual(mp.normalize_daemon_rel_path(
            "https://h/fs/raw/workspace/a.png?media_grant=z"),
            "workspace/a.png")
        self.assertIsNone(mp.normalize_daemon_rel_path("workspace/../etc/passwd"))
        self.assertIsNone(mp.normalize_daemon_rel_path(""))

    def test_pending_and_quota(self):
        self.assertTrue(mp.message_done_has_pending_work(
            {"stop_reason": "tool_use"}))
        self.assertTrue(mp.message_done_has_pending_work(
            {"placeholders": [{"resolved": False}]}))
        self.assertFalse(mp.message_done_has_pending_work(
            {"stop_reason": "end_turn"}))
        self.assertEqual(mp.detect_media_quota_exhausted(
            "video_weekly_budget_exhausted"), "视频周额度已用完")
        self.assertIsNone(mp.detect_media_quota_exhausted("生成好了"))

    def test_prompt_and_manifest(self):
        p = mp.build_media_prompt("video", "一只猫跑", has_refs=True,
                                  aspect_ratio="9:16", duration=10)
        self.assertIn("第一张作为起始帧", p)
        self.assertIn("内置通道", p)
        self.assertIn("9:16", p)
        items = [mp.file_ref_item("image/png", "workspace/user/files/r.png",
                                  "r.png")]
        p2 = mp.append_uploaded_manifest(p, items)
        self.assertIn("[已上传至工作区的参考附件]", p2)
        self.assertIn("workspace/user/files/r.png", p2)

    def test_chat_body_items_before_text(self):
        body, node = mp.chat_stream_body(
            "hi", session_id="s", node_id="n",
            items=[mp.inline_image_item("image/png", PNG, "r.png")])
        d = json.loads(body)
        self.assertEqual([i["type"] for i in d["items"]], ["image", "text"])
        self.assertEqual(d["node_id"], "n")

    def test_parse_data_url_and_payload_bytes(self):
        mime, data = mp.parse_data_url(
            "data:image/png;base64," + base64.b64encode(PNG).decode())
        self.assertEqual((mime, data), ("image/png", PNG))
        self.assertEqual(mp.extract_daemon_payload_bytes(PNG, 1024),
                         (PNG, "image/png"))
        wrapped = json.dumps({"result": {
            "mime_type": "video/mp4",
            "data_base64": base64.b64encode(MP4).decode()}}).encode()
        self.assertEqual(mp.extract_daemon_payload_bytes(wrapped, 1024),
                         (MP4, "video/mp4"))
        self.assertIsNone(mp.extract_daemon_payload_bytes(PNG, 4))


class FakeConn:
    """鸭子类型 conn：预置事件、记录请求、unary 按路由返回。"""

    def __init__(self, events=(), unary_routes=None):
        self.events = asyncio.Queue()
        self._preset = list(events)
        self.session_id = "sess-1"
        self.next_stream = 2
        self.cookie_header = ""
        self.proxy_url = ""
        self.sent = []
        self.unary_calls = []
        self.unary_routes = unary_routes or {}

    async def ensure_session(self):
        return self.session_id

    async def send_req(self, stream_id, verb, path, body=b""):
        self.sent.append((verb, path, body))
        for ev in self._preset:
            await self.events.put(ev)
        self._preset = []

    async def unary(self, verb, path, body=b"", timeout=20):
        self.unary_calls.append((verb, path, body))
        for (v, prefix), resp in self.unary_routes.items():
            if verb == v and path.startswith(prefix):
                return resp(body) if callable(resp) else resp
        return 404, b"{}"


def ev_line(obj):
    return mp.StreamEvent("body_chunk", 1,
                          body=(json.dumps(obj) + "\n").encode())


class KernelOffline(unittest.TestCase):
    def run_async(self, coro):
        return asyncio.run(coro)

    def test_attachment_inline_vs_upload(self):
        conn = FakeConn(unary_routes={("POST", "/fs/write"): (200, b"{}")})
        small = "data:image/png;base64," + base64.b64encode(PNG).decode()
        big = "data:image/png;base64," + base64.b64encode(
            PNG + b"\x00" * (2 * 1024 * 1024)).decode()
        items, uploaded = self.run_async(
            pk._build_attachment_items(conn, [small, big]))
        self.assertEqual(items[0]["type"], "image")
        self.assertEqual(items[1]["type"], "file_ref")
        self.assertTrue(uploaded[0].startswith("workspace/user/files/"))
        writes = [c for c in conn.unary_calls if c[1] == "/fs/write"]
        self.assertGreaterEqual(len(writes), 8)  # 2MB / 256KB 分片
        first = json.loads(writes[0][2])
        self.assertTrue(first["overwrite"] and first["create_parent"])
        second = json.loads(writes[1][2])
        self.assertTrue(second["append"] and not second["overwrite"])

    def test_fetch_daemon_and_resolve(self):
        conn = FakeConn(unary_routes={
            ("GET", "/fs/raw/"): (404, b""),
            ("POST", "/fs/read"): (200, MP4)})
        cand = mp.MediaCandidate("video", "daemon", "workspace/clip.mp4",
                                 "video/mp4", "clip.mp4")
        item = self.run_async(pk._resolve_candidate(
            conn, cand, 10 * 1024 * 1024, True, False))
        self.assertTrue(item["url"].startswith("data:video/mp4;base64,"))
        self.assertEqual(item["path"], "workspace/clip.mp4")
        self.assertEqual(item["size_bytes"], len(MP4))

    def test_resolve_http_video_keeps_url(self):
        conn = FakeConn()
        cand = mp.MediaCandidate("video", "http",
                                 "https://cdn.example.com/v.mp4",
                                 "video/mp4", "v.mp4")
        item = self.run_async(pk._resolve_candidate(
            conn, cand, 1024, True, False))
        self.assertEqual(item["url"], "https://cdn.example.com/v.mp4")
        self.assertEqual(conn.unary_calls, [])

    def test_run_media_image_event_flow(self):
        conn = FakeConn(
            events=[
                ev_line({"event": "message.user", "payload": {"items": [
                    {"type": "image", "mime_type": "image/png",
                     "data_base64": base64.b64encode(PNG).decode()}]}}),
                ev_line({"event": "delta.text_append",
                         "payload": {"text": "生成中"}}),
                ev_line({"event": "delta.message_done", "payload": {
                    "display_text": "好了 ![cat](/fs/raw/workspace/cat.png)",
                    "stop_reason": "end_turn"}}),
            ],
            unary_routes={("GET", "/fs/raw/"): (200, PNG)})
        ref = "data:image/png;base64," + base64.b64encode(PNG).decode()
        out = self.run_async(pk._run_media(
            conn, "image", "画猫", [ref], timeout=30, inline=True,
            max_bytes=1024 * 1024, allow_thumbnail=False))
        self.assertTrue(out["url"].startswith("data:image/png;base64,"))
        self.assertEqual(out["path"], "workspace/cat.png")
        self.assertEqual(out["text"], "好了")
        sent = json.loads(conn.sent[0][2])
        self.assertEqual([i["type"] for i in sent["items"]],
                         ["image", "text"])
        self.assertEqual(sent["session_id"], "sess-1")

    def test_run_media_video_history_fallback(self):
        def history(body):
            node = None
            return 200, json.dumps({"chat_events": [
                {"event": "message.user",
                 "payload": {"node_id": history.node_id}},
                {"event": "message.assistant", "payload": {"media": [
                    {"type": "video", "path": "workspace/clip.mp4"}]}},
            ]}).encode()

        conn = FakeConn(
            events=[ev_line({"event": "delta.message_done", "payload": {
                "display_text": "视频生成中，稍后交付",
                "stop_reason": "end_turn"}})],
            unary_routes={("GET", "/chat/history"): history,
                          ("GET", "/fs/raw/"): (200, MP4)})

        orig_send = conn.send_req

        async def send_req(stream_id, verb, path, body=b""):
            history.node_id = json.loads(body)["node_id"]
            await orig_send(stream_id, verb, path, body)

        conn.send_req = send_req
        out = self.run_async(pk._run_media(
            conn, "video", "跑", [], timeout=60, inline=True,
            max_bytes=10 * 1024 * 1024, allow_thumbnail=False))
        self.assertTrue(out["url"].startswith("data:video/mp4;base64,"))
        self.assertEqual(out["path"], "workspace/clip.mp4")

    def test_protocol_media_validation(self):
        with self.assertRaises(ValueError):
            self.run_async(pk.protocol_media({"id": "a"}, "audio", "x"))
        with self.assertRaises(RuntimeError):
            self.run_async(pk.protocol_media({"id": "a"}, "image", "  "))
        with self.assertRaises(RuntimeError):
            self.run_async(pk.protocol_image(None, "x"))

    def test_run_media_video_disconnect_reconnect_history(self):
        """视频长等待断线：重连重订阅后靠 history 捞成品，不抛 close frame。"""
        def history(body):
            return 200, json.dumps({"chat_events": [
                {"event": "message.user",
                 "payload": {"node_id": history.node_id}},
                {"event": "message.assistant", "payload": {"media": [
                    {"type": "video", "path": "workspace/clip.mp4"}]}},
            ]}).encode()

        conn = FakeConn(unary_routes={("GET", "/chat/history"): history,
                                      ("GET", "/fs/raw/"): (200, MP4)})
        conn.dead = True
        conn.dead_reason = "no close frame received or sent"
        orig_send = conn.send_req

        async def send_req(stream_id, verb, path, body=b""):
            if path == "/chat/stream":
                history.node_id = json.loads(body)["node_id"]
            await orig_send(stream_id, verb, path, body)
        conn.send_req = send_req

        reconnected = []

        async def fake_reconnect(c, account_id):
            reconnected.append(account_id)
            c.dead = False
            c.dead_reason = ""
        orig = pk._reconnect
        pk._reconnect = fake_reconnect
        try:
            out = self.run_async(pk._run_media(
                conn, "video", "跑", [], timeout=60, inline=True,
                max_bytes=10 * 1024 * 1024, allow_thumbnail=False,
                account_id="acc-1"))
        finally:
            pk._reconnect = orig
        self.assertEqual(reconnected, ["acc-1"])
        self.assertTrue(out["url"].startswith("data:video/mp4;base64,"))

    def test_ws_keepalive_enabled(self):
        src = Path(pk.__file__).read_text(encoding="utf-8")
        self.assertIn('"ping_interval": 20', src)
        self.assertNotIn('"ping_interval": None', src)


if __name__ == "__main__":
    unittest.main()
