"""accounts.py 离线测试：临时目录、假凭据、假联网，绝不碰真实账号。

运行：cd integrator/shell && python3 -m unittest discover -s tests -v
"""
from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api import accounts as ac          # noqa: E402
from api import muse_protocol as mp    # noqa: E402

NOW = 1_800_000_000
SESS = "fake-sess-value-123"
PROXY_PW = "fake-proxy-pw"


def make_pool(tmp: str, **kw) -> ac.AccountPool:
    kw.setdefault("now_fn", lambda: NOW)
    return ac.AccountPool(Path(tmp) / "data" / "accounts.json", **kw)


def seed(pool: ac.AccountPool, **over) -> dict:
    body = {"label": "甲号",
            "cookies": {"hatch_sess": SESS, "hatch_vml": "fake-vml",
                        "__Host-hatch_one_tap": "fake-onetap"},
            "cookies_exp": {"hatch_sess": NOW + 20 * 86400,
                            "hatch_vml": NOW + 86400},
            "proxy": f"socks5h://user1:{PROXY_PW}@proxy.example:1080"}
    body.update(over)
    return pool.add_account(body)


class StoreCompatTest(unittest.TestCase):
    def test_list_format_unknown_fields_and_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            pool.path.parent.mkdir(parents=True)
            raw = [{"id": "acc000000001", "label": "旧号",
                    "cookies": {"hatch_sess": SESS},
                    "cookies_exp": {"hatch_vml": NOW + 3600},
                    "enabled": True, "created_at": NOW - 100,
                    "quota": {"plan": "Free plan", "weekly_used_pct": 3},
                    "video_cooldown_until": NOW + 600,
                    "some_future_field": {"nested": [1, 2]},
                    "proxy": {"server": "socks5h://proxy.example:1080",
                              "username": "u", "password": PROXY_PW}}]
            pool.path.write_text(json.dumps(raw), encoding="utf-8")
            listed = pool.list_accounts()
            self.assertEqual(listed[0]["quota"]["weekly_used_pct"], 3)
            self.assertEqual(listed[0]["some_future_field"],
                             {"nested": [1, 2]})
            pool.update_account("acc000000001", {"note": "hi"})
            on_disk = json.loads(pool.path.read_text(encoding="utf-8"))
            self.assertIsInstance(on_disk, list)          # 仍是 list 顶层
            self.assertEqual(on_disk[0]["some_future_field"],
                             {"nested": [1, 2]})          # 未知字段不丢
            self.assertEqual(on_disk[0]["cookies"]["hatch_sess"], SESS)
            if os.name == "posix":
                mode = stat.S_IMODE(os.stat(pool.path).st_mode)
                self.assertEqual(mode, 0o600)
            leftovers = [p.name for p in pool.path.parent.iterdir()
                         if p.suffix == ".tmp"]
            self.assertEqual(leftovers, [])

    def test_wrapper_format_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            pool.path.parent.mkdir(parents=True)
            pool.path.write_text(json.dumps(
                {"app": "x", "version": 1, "accounts": []}),
                encoding="utf-8")
            seed(pool)
            on_disk = json.loads(pool.path.read_text(encoding="utf-8"))
            self.assertEqual(on_disk["app"], "x")         # 包装键保留
            self.assertEqual(len(on_disk["accounts"]), 1)

    def test_corrupt_file_never_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            pool.path.parent.mkdir(parents=True)
            pool.path.write_text("{broken json", encoding="utf-8")
            with self.assertRaises(ac.AccountStoreError):
                pool.list_accounts()
            with self.assertRaises(ac.AccountStoreError):
                seed(pool)
            self.assertEqual(pool.path.read_text(encoding="utf-8"),
                             "{broken json")

    def test_missing_file_is_empty_pool(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            self.assertEqual(pool.list_accounts(), [])
            self.assertIsNone(pool.get_account("nope"))


class CrudTest(unittest.TestCase):
    def test_add_patch_delete_and_expiry(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            pub = seed(pool)
            aid = pub["id"]
            self.assertEqual(len(aid), 12)
            self.assertEqual(pub["expires_at"], NOW + 86400)  # vml 真值
            self.assertTrue(pub["essential_ok"])
            self.assertTrue(pub["one_tap_ready"])
            # 改标签/停用
            pub = pool.update_account(aid, {"label": "甲号2",
                                            "enabled": False})
            self.assertEqual((pub["label"], pub["enabled"]),
                             ("甲号2", False))
            # id 不可改
            with self.assertRaises(ac.AccountError):
                pool.update_account(aid, {"id": "other"})
            # 补 cookie：瞬时 cookie 被剔除，锚点重置
            pub = pool.update_cookies(
                aid, {"hatch_sess": "new-sess",
                      "hatch_native_auth_csrf": "junk"})
            raw = pool.get_raw(aid)
            self.assertEqual(raw["cookies"], {"hatch_sess": "new-sess"})
            self.assertEqual(raw["expiry_anchor"], NOW)
            self.assertIsNone(pub["ok"])
            # 清冷却
            pool.update_account(aid, {"video_cooldown_until": NOW + 999})
            pub = pool.clear_cooldown(aid)
            self.assertIsNone(pub["video_cooldown_until"])
            # 删除
            self.assertTrue(pool.delete_account(aid))
            self.assertFalse(pool.delete_account(aid))
            self.assertEqual(pool.list_accounts(), [])

    def test_add_requires_cookie_and_cookie_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            with self.assertRaises(ac.AccountError):
                pool.add_account({"label": "空号", "cookies": {}})
            pub = pool.add_account(
                {"label": "头号",
                 "cookie_header": f"hatch_sess={SESS}; hatch_gw=g1"})
            self.assertEqual(pub["cookie_count"], 2)


class ProxyTest(unittest.TestCase):
    def test_normalize_mask_public(self):
        pr = ac.normalize_proxy(f"socks5h://user1:{PROXY_PW}@h.example")
        self.assertEqual(pr, {"server": "socks5h://h.example:1080",
                              "username": "user1", "password": PROXY_PW})
        self.assertEqual(ac.proxy_url_of(pr),
                         f"socks5h://user1:{PROXY_PW}@h.example:1080")
        self.assertEqual(ac.mask_proxy(pr),
                         "socks5h://user1:***@h.example:1080")
        self.assertEqual(ac.public_proxy(pr),
                         {"server": "socks5h://h.example:1080",
                          "username": "user1", "has_password": True})
        self.assertIsNone(ac.normalize_proxy(None))
        self.assertIsNone(ac.normalize_proxy(""))
        self.assertIsNone(ac.normalize_proxy({"server": ""}))
        with self.assertRaises(ac.AccountError):
            ac.normalize_proxy("ftp://h.example:21")
        with self.assertRaises(ac.AccountError):
            ac.normalize_proxy("not a url")

    def test_proxy_change_resets_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            aid = seed(pool)["id"]
            pool.update_account(aid, {"ok": True, "note": "会话有效"})
            pub = pool.set_proxy(aid, "http://u:p@other.example:8080")
            self.assertIsNone(pub["ok"])
            self.assertEqual(pub["proxy_masked"],
                             "http://u:***@other.example:8080")
            pub = pool.set_proxy(aid, None)               # 清代理=直连
            self.assertIsNone(pub["proxy"])
            self.assertEqual(pub["proxy_masked"], "")


class RedactionTest(unittest.TestCase):
    def test_public_view_leaks_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            aid = seed(pool)["id"]
            pool.update_account(aid, {"weird": {
                "auth_token": "tok-secret", "keep": 1,
                "deep": [{"password": "pw-secret"}]}})
            blob = json.dumps(pool.list_accounts(), ensure_ascii=False)
            for secret in (SESS, PROXY_PW, "tok-secret", "pw-secret",
                           "fake-vml", "fake-onetap"):
                self.assertNotIn(secret, blob)
            pub = pool.get_account(aid)
            self.assertEqual(pub["weird"]["keep"], 1)
            self.assertNotIn("cookies", pub)
            # 脱敏导出同样干净；明文导出含 cookie（调用方须验密码）
            red = json.dumps(pool.export_accounts(redacted=True))
            self.assertNotIn(SESS, red)
            full = pool.export_accounts()
            self.assertEqual(full["app"], "muse2api-integrator")
            self.assertIn(SESS, json.dumps(full))


class ImportExportTest(unittest.TestCase):
    def test_roundtrip_into_empty_pool_preserves_everything(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = make_pool(tmp)
            aid = seed(src)["id"]
            src.update_account(aid, {"quota": {"plan": "Plus",
                                               "weekly_used_pct": 42},
                                     "custom": "keep-me"})
            exported = src.export_accounts()
            dst = ac.AccountPool(Path(tmp) / "other" / "accounts.json",
                                 now_fn=lambda: NOW)
            res = dst.import_accounts(exported)
            self.assertEqual((res["added"], res["updated"]), (1, 0))
            raw = dst.get_raw(aid)                        # id 不变
            self.assertEqual(raw["custom"], "keep-me")
            self.assertEqual(raw["quota"]["weekly_used_pct"], 42)
            self.assertEqual(raw["cookies"]["hatch_sess"], SESS)
            # 再导一次：同 id 更新，不重复新增
            res = dst.import_accounts(exported)
            self.assertEqual((res["added"], res["updated"]), (0, 1))
            self.assertEqual(len(dst.list_accounts()), 1)

    def test_merge_by_sess_and_label_skip_and_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            aid = seed(pool)["id"]
            res = pool.import_accounts({"accounts": [
                # 同 hatch_sess（标签变了）→ 更新并改标签
                {"label": "甲号改名",
                 "cookies": {"hatch_sess": SESS, "hatch_gw": "g2"}},
                # 同标签不同 sess → 更新现有
                {"label": "甲号改名",
                 "cookies": {"hatch_sess": "another-sess"}},
                # 文件内重复 → 跳过
                {"label": "甲号改名",
                 "cookies": {"hatch_sess": "another-sess"}},
                # 无 cookie → 跳过；非对象 → 跳过
                {"label": "空", "cookies": {}},
                "junk",
                # 新账号
                {"label": "乙号", "cookies": {"hatch_sess": "sess-b"}},
                # 代理非法 → failed，不影响其余
                {"label": "丙号", "cookies": {"hatch_sess": "sess-c"},
                 "proxy": "ftp://bad"},
            ]})
            self.assertEqual(res["added"], 1)
            self.assertEqual(res["updated"], 2)
            self.assertEqual(res["skipped"], 3)
            self.assertEqual(len(res["failed"]), 1)
            labels = [a["label"] for a in pool.list_accounts()]
            self.assertEqual(labels, ["甲号改名", "乙号"])
            self.assertEqual(pool.get_raw(aid)["cookies"]["hatch_sess"],
                             "another-sess")
            with self.assertRaises(ac.AccountError):
                pool.import_accounts({"accounts": []})


class FakeNet:
    """记录调用的假联网层。"""

    def __init__(self, auth=True, quota_body=None, action_in_js=True):
        self.auth = auth
        self.quota_body = quota_body
        self.action_in_js = action_in_js
        self.calls = []
        self.openers = []

    def opener_factory(self, proxy_url):
        self.openers.append(proxy_url)
        return ("opener", proxy_url)

    def auth_check(self, cookie, opener=None):
        self.calls.append(("auth", cookie, opener))
        if isinstance(self.auth, Exception):
            raise self.auth
        return self.auth

    def fetch_creds(self, cookie, opener=None, rounds=14, sleep=None):
        self.calls.append(("creds", cookie, opener))
        return mp.GatewayCreds("vm-fake", "https://gw.example",
                               "token-secret", "notary-secret")

    def http_fetch(self, method, url, cookie, proxy_url, headers,
                   data, timeout):
        self.calls.append(("http", method, url, proxy_url, headers,
                           data))
        if method == "GET" and url.endswith("muse.ai/"):
            return 200, ('<script src="/_next/static/chunks/main-abc.js">'
                         "</script>")
        if method == "GET" and url.endswith(".js"):
            if self.action_in_js:
                return 200, ('x=(0,r.createServerReference)'
                             '("0123456789abcdef0123456789abcdef",'
                             'r.callServer,void 0,r.findSourceMapURL,'
                             '"fetchSubscriptionAction")')
            return 200, "no action here"
        if method == "POST":
            return 200, self.quota_body or ""
        return 404, ""


RSC = ('0:["$","$L1",null,{}]\n'
       '1:{"subscription":{"subscriptionType":"PAID",'
       '"tier":{"name":"Plus"},'
       '"usage":{"state":"ACTIVE","percentUsed":42.4,'
       '"quotaStatus":"NORMAL","resetsAt":%d},'
       '"topupBalance":30,"topupTotal":100}}\n' % ((NOW + 3 * 86400) * 1000))


class VerifyQuotaKeepaliveTest(unittest.TestCase):
    def pool_with(self, tmp, net):
        return make_pool(tmp, opener_factory=net.opener_factory,
                         auth_check_fn=net.auth_check,
                         fetch_creds_fn=net.fetch_creds,
                         http_fetch=net.http_fetch)

    def test_test_account_ok_uses_account_proxy(self):
        with tempfile.TemporaryDirectory() as tmp:
            net = FakeNet()
            pool = self.pool_with(tmp, net)
            aid = seed(pool)["id"]
            res = pool.test_account(aid)
            self.assertTrue(res["ok"])
            self.assertTrue(pool.get_account(aid)["ok"])
            # 经账号代理、带全部 cookie
            self.assertEqual(net.openers[0],
                             f"socks5h://user1:{PROXY_PW}@proxy.example:1080")
            self.assertIn(f"hatch_sess={SESS}", net.calls[0][1])
            self.assertNotIn(SESS, json.dumps(res))

    def test_test_account_needs_auth_and_transient(self):
        with tempfile.TemporaryDirectory() as tmp:
            net = FakeNet(auth=mp.NeedsAuth("Muse 登录已过期"))
            pool = self.pool_with(tmp, net)
            aid = seed(pool)["id"]
            res = pool.test_account(aid)
            self.assertFalse(res["ok"])
            self.assertFalse(pool.get_account(aid)["ok"])
            # 瞬时网络失败：不把账号打成坏号，错误里不漏凭据
            pool.update_account(aid, {"ok": True})
            net.auth = RuntimeError(f"boom {SESS} {PROXY_PW}")
            res = pool.test_account(aid)
            self.assertTrue(res["transient"])
            self.assertTrue(pool.get_account(aid)["ok"])
            self.assertNotIn(SESS, res["message"])
            self.assertNotIn(PROXY_PW, res["message"])

    def test_refresh_quota_maps_and_caches(self):
        with tempfile.TemporaryDirectory() as tmp:
            net = FakeNet(quota_body=RSC)
            pool = self.pool_with(tmp, net)
            aid = seed(pool)["id"]
            quota = pool.refresh_quota(aid)
            self.assertEqual(quota["plan"], "Plus")
            self.assertEqual(quota["weekly_used_pct"], 42)
            self.assertEqual(quota["weekly_reset_at"], NOW + 3 * 86400)
            self.assertTrue(quota["weekly_reset"])
            self.assertEqual(quota["extra_balance"], 30)
            self.assertEqual(quota["extra_used_pct"], 70)
            self.assertEqual(quota["extra_expires"], "never")
            self.assertEqual(quota["source"], ac.QUOTA_SOURCE)
            self.assertEqual(quota["checked_at"], NOW)
            raw = pool.get_raw(aid)
            self.assertEqual(raw["quota"]["weekly_used_pct"], 42)
            self.assertEqual(raw["weekly_used_pct"], 42)   # 旧顶层字段
            # POST 带发现的 action id 与约定 body
            post = [c for c in net.calls if c[0] == "http"
                    and c[1] == "POST"][0]
            self.assertEqual(post[4]["next-action"],
                             "0123456789abcdef0123456789abcdef")
            self.assertEqual(post[5], b'[{"includeAgreement":true}]')

    def test_refresh_quota_failure_keeps_old_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            net = FakeNet(quota_body="garbage, no subscription")
            pool = self.pool_with(tmp, net)
            aid = seed(pool)["id"]
            pool.update_account(aid, {"quota": {"plan": "旧",
                                                "weekly_used_pct": 7}})
            with self.assertRaises(ac.QuotaUnavailable):
                pool.refresh_quota(aid)
            self.assertEqual(pool.get_raw(aid)["quota"]["plan"], "旧")
            self.assertTrue(pool.get_account(aid)["ok"])  # auth 是好的

    def test_refresh_quota_auth_expired(self):
        with tempfile.TemporaryDirectory() as tmp:
            net = FakeNet(auth=mp.NeedsAuth("过期"))
            pool = self.pool_with(tmp, net)
            aid = seed(pool)["id"]
            with self.assertRaises(ac.AccountAuthError):
                pool.refresh_quota(aid)
            self.assertFalse(pool.get_account(aid)["ok"])

    def test_keepalive_single_and_all_no_token_leak(self):
        with tempfile.TemporaryDirectory() as tmp:
            net = FakeNet()
            pool = self.pool_with(tmp, net)
            aid = seed(pool)["id"]
            seed(pool, label="乙号",
                 cookies={"hatch_sess": "sess-b"}, proxy=None)
            res = pool.keepalive(aid)
            self.assertTrue(res["ok"])
            self.assertEqual(res["lease"]["vm_id"], "vm-fake")
            self.assertNotIn("token-secret", json.dumps(res))
            self.assertEqual(pool.get_raw(aid)["last_keepalive"], NOW)
            all_res = pool.keepalive()
            self.assertEqual((all_res["total"], all_res["succeeded"]),
                             (2, 2))
            kinds = [c[0] for c in net.calls]
            self.assertIn("auth", kinds)
            self.assertIn("creds", kinds)

    def test_async_wrappers(self):
        with tempfile.TemporaryDirectory() as tmp:
            net = FakeNet(quota_body=RSC)
            pool = self.pool_with(tmp, net)
            aid = seed(pool)["id"]
            self.assertTrue(asyncio.run(pool.atest_account(aid))["ok"])
            self.assertEqual(
                asyncio.run(pool.arefresh_quota(aid))["plan"], "Plus")
            self.assertTrue(asyncio.run(pool.akeepalive(aid))["ok"])


class QuotaParseTest(unittest.TestCase):
    def test_variants(self):
        q = ac.parse_subscription_response(RSC)
        self.assertEqual(q["weekly_used_pct"], 42)
        # 纯 JSON + snake_case + 免费版 + 已用尽
        q = ac.parse_subscription_response(json.dumps({"data": {
            "subscription_type": "FREE",
            "usage": {"state": "ACTIVE", "quota_status": "DEPLETED",
                      "resets_at": NOW + 3600}}}))
        self.assertEqual(q["plan"], "免费版")
        self.assertEqual(q["weekly_used_pct"], 100)
        self.assertEqual(q["extra_left"], "")
        # 无限额度
        q = ac.parse_subscription_response(json.dumps(
            {"subscription": {"usage": {"state": "UNLIMITED"}}}))
        self.assertTrue(q["unlimited"])
        self.assertIsNone(q["weekly_used_pct"])
        # 不是订阅数据
        self.assertIsNone(ac.parse_subscription_response('{"a":1}'))
        self.assertIsNone(ac.parse_subscription_response(""))

    def test_action_id_extract(self):
        js = ('createServerReference)("aabbccddeeff00112233445566778899"'
              ',"x","fetchSubscriptionAction")')
        self.assertEqual(ac.extract_subscription_action_id(js),
                         "aabbccddeeff00112233445566778899")
        self.assertIsNone(ac.extract_subscription_action_id("nothing"))


class CleanupReserveTest(unittest.TestCase):
    def test_candidates_and_unwired_runner(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = make_pool(tmp)
            aid = seed(pool)["id"]
            seed(pool, label="停用号", cookies={"hatch_sess": "s2"},
                 enabled=False)
            self.assertEqual(pool.cleanup_candidates(),
                             [{"id": aid, "label": "甲号"}])
            res = asyncio.run(pool.cleanup_side_chats(dry_run=True))
            self.assertTrue(res["skipped"])               # 不假装删除
            pool.cleanup_runner = lambda i, label, dry: {
                "deleted": 0, "dry_run": dry}
            res = asyncio.run(pool.cleanup_side_chats(aid))
            self.assertTrue(res["ok"])
            self.assertEqual(res["results"][0]["result"]["deleted"], 0)


if __name__ == "__main__":
    unittest.main()
