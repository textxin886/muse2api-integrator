"""调度：额度分类/退让冷却/换号重试/100号排序。"""
import asyncio
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api import scheduler as sch  # noqa: E402


class FakePool:
    def __init__(self, accts):
        self.accts = [dict(a) for a in accts]

    def list_accounts(self):
        return [dict(a) for a in self.accts]

    def update_account(self, aid, patch):
        for a in self.accts:
            if a["id"] == aid:
                a.update(patch)
                return dict(a)
        raise KeyError(aid)


def acct(i, **kw):
    return {"id": f"a{i}", "label": f"号{i}", "enabled": True, "ok": True,
            **kw}


class TestClassify(unittest.TestCase):
    def test_chinese_weekly_video(self):
        c = sch.classify_quota(
            "这次也没生成出来：还是视频生成额度限制，近 7 天的额度已达上限")
        self.assertEqual(c["kind"], "video_weekly")
        self.assertEqual(c["scope"], "video")

    def test_english_and_region_and_none(self):
        self.assertEqual(
            sch.classify_quota("reached your weekly video limit")["kind"],
            "video_weekly")
        self.assertEqual(
            sch.classify_quota("not available in your region")["kind"],
            "region")
        self.assertIsNone(sch.classify_quota("生成好了"))
        self.assertIsNone(sch.classify_quota("网络超时"))


class TestCooldown(unittest.TestCase):
    def test_exponential_backoff(self):
        self.assertEqual(sch.cooldown_seconds("video_limit", 1), 3600)
        self.assertEqual(sch.cooldown_seconds("video_limit", 2), 7200)
        self.assertEqual(sch.cooldown_seconds("video_limit", 9), 86400)
        self.assertEqual(sch.cooldown_seconds("video_weekly", 9),
                         7 * 86400)

    def test_mark_cooldown_weekly_reset(self):
        pool = FakePool([acct(1, quota={"weekly_reset_at": 9999999999})])
        info = sch.mark_cooldown(pool, pool.accts[0],
                                 sch.classify_quota("视频周额度已用完"),
                                 now=1000)
        self.assertEqual(info["cooldown_until"], 9999999999)
        self.assertEqual(pool.accts[0]["video_quota_streak"], 1)


class TestFallback(unittest.TestCase):
    def run_coro(self, coro):
        return asyncio.new_event_loop().run_until_complete(coro)

    def test_quota_fail_switches_account(self):
        pool = FakePool([acct(1), acct(2)])
        calls = []

        async def fn(a):
            calls.append(a["id"])
            if a["id"] == "a1":
                raise RuntimeError("视频生成额度限制，近 7 天的额度已达上限")
            return {"url": "/media/x.mp4"}
        r, used = self.run_coro(
            sch.run_with_fallback(pool, "video", fn))
        self.assertEqual(used["id"], "a2")
        self.assertEqual(r["account_label"], "号2")
        self.assertGreater(pool.accts[0]["video_cooldown_until"], 0)
        self.assertEqual(pool.accts[1]["gen_ok"], 1)

    def test_all_quota_structured(self):
        pool = FakePool([acct(1), acct(2)])

        async def fn(a):
            raise RuntimeError("视频周额度已用完")
        with self.assertRaises(sch.QuotaExhausted) as cm:
            self.run_coro(sch.run_with_fallback(pool, "video", fn))
        d = cm.exception.detail
        self.assertEqual(d["code"], "quota_exhausted")
        self.assertEqual(len(d["tried"]), 2)
        self.assertIn("最早恢复", d["message"])
        self.assertIn("Agnes", d["message"])

    def test_all_cooling(self):
        import time
        pool = FakePool([acct(1, video_cooldown_until=int(time.time()) + 3600,
                              video_cooldown_reason="视频周额度已用完")])
        with self.assertRaises(sch.QuotaExhausted) as cm:
            self.run_coro(sch.run_with_fallback(
                pool, "video", lambda a: {"url": "x"}))
        self.assertEqual(cm.exception.detail["code"], "all_cooling")

    def test_video_cooldown_does_not_block_image(self):
        import time
        pool = FakePool([acct(1, video_cooldown_until=int(time.time()) + 3600)])
        r, used = self.run_coro(sch.run_with_fallback(
            pool, "image", lambda a: {"url": "/media/i.png"}))
        self.assertEqual(used["id"], "a1")

    def test_pinned_no_switch_but_cools(self):
        pool = FakePool([acct(1), acct(2)])

        async def fn(a):
            raise RuntimeError("视频周额度已用完")
        with self.assertRaises(sch.QuotaExhausted):
            self.run_coro(sch.run_with_fallback(
                pool, "video", fn, pinned_id="a1"))
        self.assertGreater(pool.accts[0]["video_cooldown_until"], 0)
        self.assertNotIn("video_cooldown_until", pool.accts[1])


class Test100Accounts(unittest.TestCase):
    def test_sorting_and_skip_cooling(self):
        import time
        now = time.time()
        accts = [acct(i, quota={"weekly_used_pct": i % 100},
                      last_used=now - i) for i in range(100)]
        accts[0]["video_cooldown_until"] = int(now) + 3600  # 额度最好但冷却
        cands = sch.candidates(accts, "video", now=now)
        self.assertEqual(len(cands), 99)
        self.assertNotIn("a0", [a["id"] for a in cands])
        # 周剩余最高（used 最低且未冷却）排前面
        self.assertLessEqual(cands[0]["quota"]["weekly_used_pct"], 2)


if __name__ == "__main__":
    unittest.main()
