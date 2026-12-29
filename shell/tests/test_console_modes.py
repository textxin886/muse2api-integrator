"""console.py 群聊模式离线测试：假协议通道，绝不碰真实账号。

运行：cd integrator/shell && python3 -m unittest discover -s tests -v
"""
from __future__ import annotations

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api import console  # noqa: E402

MEMBERS = [
    {"account_id": "a1", "label": "甲", "role": "架构师"},
    {"account_id": "a2", "label": "乙", "role": "安全审计"},
    {"account_id": "a3", "label": "丙", "role": ""},
]
ACCOUNTS = [{"id": m["account_id"], "label": m["label"]} for m in MEMBERS]


class GroupModeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self._groups_file = console.GROUPS_FILE
        self._tasks_file = console.TASKS_FILE
        console.GROUPS_FILE = Path(self.tmp.name) / "groups.json"
        console.TASKS_FILE = Path(self.tmp.name) / "group_tasks.json"
        console._TASKS.clear()
        self.calls = []
        self._chat = console.PROTOCOL_CHAT
        console.PROTOCOL_CHAT = self.fake_chat
        self.group = {"id": "g1", "name": "评审组",
                      "members": [dict(m) for m in MEMBERS], "history": []}
        console.save_groups([self.group])

    def tearDown(self):
        console.PROTOCOL_CHAT = self._chat
        console.GROUPS_FILE = self._groups_file
        console.TASKS_FILE = self._tasks_file
        console._TASKS.clear()
        self.tmp.cleanup()

    async def fake_chat(self, account, messages):
        label = (account or {}).get("label", "?")
        prompt = messages[-1]["content"]
        self.calls.append((label, prompt))
        if "评审流" in prompt:
            return f"{label}的评审版"
        if "沉淀成结论" in prompt or "汇总成最终结论" in prompt:
            return "结论：采用方案一"
        if label == "甲" and "接力" in prompt or label == "甲":
            return "甲先答，请 @乙 继续"
        if label == "乙":
            return "乙接着答，请 @丙 收尾"
        return f"{label}答完"

    def run_task(self, message, mode, **kw):
        async def go():
            task = console.start_group_task(
                None, self.group, ACCOUNTS, message, mode, **kw)
            for _ in range(100):
                if task["status"] != "running":
                    break
                await asyncio.sleep(0.02)
            return task
        return asyncio.run(go())

    def test_parallel_mentioned_only(self):
        t = self.run_task("@甲 @乙 评估方案", "parallel")
        self.assertEqual(t["status"], "done")
        self.assertEqual([r["label"] for r in t["replies"]], ["甲", "乙"])
        self.assertEqual(t["replies"][0]["role_label"], "架构师")
        self.assertIn("at", t["replies"][0])

    def test_review_chain_sees_prior(self):
        t = self.run_task("评估方案", "review")
        self.assertEqual([r["hop"] for r in t["replies"]], [1, 2, 3])
        self.assertTrue(all(r["kind"] == "review" for r in t["replies"]))
        # 第二棒的提示词里带第一棒回复
        self.assertIn("甲的评审版", self.calls[1][1])

    def test_relay_follows_mentions_up_to_limit(self):
        t = self.run_task("@甲 开始", "relay", relay_limit=1)
        # 首发甲 -> @乙 一跳即停，不再到丙
        self.assertEqual([r["label"] for r in t["replies"]], ["甲", "乙"])
        self.assertEqual(t["replies"][1]["hop"], 1)
        self.assertEqual(t["relay_limit"], 1)

    def test_relay_two_hops(self):
        t = self.run_task("@甲 开始", "relay", relay_limit=2)
        self.assertEqual([r["label"] for r in t["replies"]],
                         ["甲", "乙", "丙"])

    def test_commander_plan_workers_conclusion(self):
        t = self.run_task("做方案", "commander")
        kinds = [r["kind"] for r in t["replies"]]
        self.assertEqual(kinds[0], "commander")
        self.assertEqual(kinds[-1], "conclusion")
        self.assertEqual(len(t["replies"]), 4)  # 分工+2执行+汇总

    def test_conclude_summarizes_last_round(self):
        first = self.run_task("评估方案", "parallel")
        t = self.run_task("沉淀本轮结论", "commander", kind="conclude",
                          source_task_id=first["id"])
        self.assertEqual(t["status"], "done")
        self.assertEqual(len(t["replies"]), 1)
        self.assertEqual(t["replies"][0]["kind"], "conclusion")
        self.assertIn("结论", t["replies"][0]["reply"])
        # 结论不进话题上下文
        hist = console.load_groups()[0]["history"]
        self.assertEqual([h["message"] for h in hist], ["评估方案"])

    def test_clear_group_tasks(self):
        self.run_task("评估方案", "parallel")
        self.assertEqual(console.clear_group_tasks("g1"), 1)
        self.assertEqual(console.list_tasks(), [])

    def test_bad_mode_falls_back_parallel(self):
        t = self.run_task("@甲 你好", "whatever")
        self.assertEqual(t["mode"], "parallel")


if __name__ == "__main__":
    unittest.main()
