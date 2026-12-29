"""协议补齐离线测试：服务路由/activity/审批/错误分类/凭据缓存/代理订阅。"""
import base64
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api import muse_protocol as mp          # noqa: E402
from api.proxy_pool import parse_proxy_subscription  # noqa: E402


class ServiceRoute(unittest.TestCase):
    def test_approvals_sentinel(self):
        self.assertEqual(mp.service_for_path("/approvals"), 1)
        self.assertEqual(mp.service_for_path("/approvals/x/decide"), 1)
        self.assertEqual(mp.service_for_path("/chat/stream"), 0)
        self.assertEqual(mp.service_for_path("/chat/history?limit=5"), 0)


class Activity(unittest.TestCase):
    def test_classify(self):
        self.assertEqual(mp.classify_activity("idle"), "idle")
        self.assertEqual(mp.classify_activity("waiting_for_user"), "idle")
        self.assertEqual(mp.classify_activity("thinking"), "waiting")
        self.assertEqual(mp.classify_activity("running_tool"), "waiting")
        self.assertEqual(mp.classify_activity("composing"), "active")
        self.assertTrue(mp.is_approval_activity("permission_required"))
        self.assertTrue(mp.is_subagent_event({"stream_lane": "subagent"}))
        self.assertTrue(mp.is_terminal_tool_event("tool_result"))


class Approvals(unittest.TestCase):
    def test_parse_and_decide(self):
        val = {"data": {"pending": [
            {"approval_id": "a1", "title": "访问外网", "command": "curl x",
             "session_id": "s1", "options": ["allow_once", "deny_once"],
             "expected_message_revision": 3},
            {"approval_id": "a2", "status": "approved", "title": "旧的"},
        ]}}
        items = mp.parse_pending_approvals(val)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0].approval_id, "a1")
        path, body = mp.approval_decide_request(
            "a1", "allow", expected_message_revision=3)
        self.assertEqual(path, "/approvals/a1/decide")
        self.assertEqual(body["decision"], "allow_once")
        self.assertEqual(body["expected_message_revision"], 3)
        _, body2 = mp.approval_decide_request("a1", "allow_always")
        self.assertEqual(body2["always_scope"], "destination_domain")
        with self.assertRaises(ValueError):
            mp.approval_decide_request("../etc", "allow")
        with self.assertRaises(ValueError):
            mp.approval_decide_request("a1", "maybe")


class ErrorClass(unittest.TestCase):
    def test_classes(self):
        self.assertEqual(mp.classify_protocol_error("HTTP 401"), "auth")
        self.assertEqual(
            mp.classify_protocol_error("session not found"),
            "session_not_found")
        self.assertEqual(
            mp.classify_protocol_error("VM 暂未分配"), "startup_not_ready")
        self.assertEqual(
            mp.classify_protocol_error("connection closed"), "transport")


class CredsCache(unittest.TestCase):
    def test_ttl_and_invalidate(self):
        calls = []
        orig = mp.fetch_gateway_creds
        mp.fetch_gateway_creds = lambda cookie, opener=None, **kw: (
            calls.append(1) or mp.GatewayCreds("v", "wss://h", "t", None))
        try:
            mp.invalidate_creds_cache()
            a = mp.cached_gateway_creds("c=1", now=1000.0)
            b = mp.cached_gateway_creds("c=1", now=1100.0)
            self.assertIs(a, b)
            self.assertEqual(len(calls), 1)
            mp.cached_gateway_creds("c=1", now=1000.0 + mp.CREDS_CACHE_TTL + 1)
            self.assertEqual(len(calls), 2)
            mp.invalidate_creds_cache("c=1")
            mp.cached_gateway_creds("c=1", now=2000.0)
            self.assertEqual(len(calls), 3)
        finally:
            mp.fetch_gateway_creds = orig
            mp.invalidate_creds_cache()


class TextHelpers(unittest.TestCase):
    def test_merge_delta_dedup(self):
        self.assertEqual(mp.merge_delta_text("你好世", "世界"), "你好世界")
        self.assertEqual(mp.merge_delta_text("你好", "你好"), "你好")
        self.assertEqual(mp.strip_widget_placeholders(
            "好了[[hatch_widget:widget-1]]"), "好了")

    def test_session_helpers(self):
        self.assertEqual(
            mp.extract_session_id({"result": {"session_id": "abc123"}}),
            "abc123")
        url = mp.session_thread_url("abc12345")
        self.assertEqual(mp.parse_session_thread_url(url), "abc12345")

    def test_history_seq(self):
        hist = {"messages": [{"seq": 1}, {"seq": 5}, {"seq": 3}]}
        self.assertEqual(mp.history_latest_seq(hist), 5)
        self.assertEqual(len(mp.history_entries_after_seq(hist, 3)), 1)


class ProxySubscription(unittest.TestCase):
    def test_lines_and_unsupported(self):
        nodes = parse_proxy_subscription(
            "socks5://u:p@1.2.3.4:1080#洛杉矶\n"
            "http://5.6.7.8:8080\n"
            "ss://abc@9.9.9.9:8388#东京\n")
        self.assertEqual(len(nodes), 3)
        self.assertTrue(nodes[0].supported)
        self.assertEqual(nodes[0].name, "洛杉矶")
        self.assertFalse(nodes[2].supported)

    def test_clash_yaml(self):
        nodes = parse_proxy_subscription(
            "proxies:\n"
            "  - name: 美西\n    type: socks5\n    server: 1.1.1.1\n"
            "    port: 1080\n    username: u\n    password: p\n"
            "  - name: 港\n    type: vmess\n    server: 2.2.2.2\n"
            "    port: 443\n")
        self.assertEqual(nodes[0].url, "socks5://u:p@1.1.1.1:1080")
        self.assertFalse(nodes[1].supported)

    def test_base64_bundle(self):
        raw = base64.b64encode(
            b"socks5://1.2.3.4:1080#a\nhttp://5.6.7.8:80#b\n").decode()
        self.assertEqual(len(parse_proxy_subscription(raw)), 2)


if __name__ == "__main__":
    unittest.main()
