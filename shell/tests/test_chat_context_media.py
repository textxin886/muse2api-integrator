"""私聊/群聊刷新上下文 + 聊天生图生视频离线测试（假协议通道）。"""
from __future__ import annotations

import asyncio
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api import console, protocol_kernel as pk  # noqa: E402


class ChatContextMediaTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self._old = (console.GROUPS_FILE, console.CHATS_FILE,
                     console.TASKS_FILE, pk.SESSIONS_FILE,
                     console.PROTOCOL_CHAT, console.PROTOCOL_MEDIA)
        console.GROUPS_FILE = d / "groups.json"
        console.CHATS_FILE = d / "chats.json"
        console.TASKS_FILE = d / "group_tasks.json"
        pk.SESSIONS_FILE = d / "sessions.json"
        console._TASKS.clear()
        self.calls = []

        async def fake_chat(account, messages, scope="private",
                            attachments=None):
            self.calls.append((account["id"], scope, messages, attachments))
            return "答:" + messages[-1]["content"]

        async def fake_media(account, kind, prompt, refs=None, scope=None):
            self.calls.append((account["id"], scope, kind, prompt, refs))
            return {"kind": kind, "url": f"data:{kind}/x;base64,AA",
                    "text": "生成好了",
                    "media": [{"kind": kind,
                               "url": f"data:{kind}/x;base64,AA",
                               "mime_type": "", "name": "a"}]}

        console.PROTOCOL_CHAT = fake_chat
        console.PROTOCOL_MEDIA = fake_media

    def tearDown(self):
        (console.GROUPS_FILE, console.CHATS_FILE, console.TASKS_FILE,
         pk.SESSIONS_FILE, console.PROTOCOL_CHAT,
         console.PROTOCOL_MEDIA) = self._old
        console._TASKS.clear()
        self.tmp.cleanup()

    def test_private_persist_and_clear(self):
        console.append_private("a1", [
            {"role": "user", "content": "记住7391", "at": 1},
            {"role": "assistant", "content": "记住了", "at": 2}])
        # 模拟刷新/重启：重新读落盘
        got = console.get_private_chat("a1")["messages"]
        self.assertEqual([m["content"] for m in got], ["记住7391", "记住了"])
        mode = stat.S_IMODE(os.stat(console.CHATS_FILE).st_mode)
        self.assertEqual(mode, 0o600)
        console.clear_private("a1")
        self.assertEqual(console.get_private_chat("a1")["messages"], [])

    def test_session_persist_scope_isolated(self):
        pk._save_session("a1:private", "sid-p")
        pk._save_session("a1:group:g1", "sid-g")
        d = pk._load_sessions()
        self.assertEqual(d["a1:private"], "sid-p")
        self.assertEqual(d["a1:group:g1"], "sid-g")
        self.assertEqual(
            stat.S_IMODE(os.stat(pk.SESSIONS_FILE).st_mode), 0o600)
        pk.reset_session("a1", "private")
        self.assertNotIn("a1:private", pk._load_sessions())
        self.assertIn("a1:group:g1", pk._load_sessions())

    def test_media_command_parse(self):
        self.assertEqual(console.parse_media_command("/生图 一只猫"),
                         ("image", "一只猫"))
        self.assertEqual(console.parse_media_command("生成视频：海边日落"),
                         ("video", "海边日落"))
        self.assertIsNone(console.parse_media_command("聊聊生图技巧"))

    def test_chat_media_and_attachment(self):
        async def go():
            r = await console.chat_via_channel(
                None, {"id": "a1"},
                [{"role": "user", "content": "/生图 一只猫"}],
                attachments=["data:image/png;base64,AA"])
            self.assertEqual(r["media"][0]["kind"], "image")
            r2 = await console.chat_via_channel(
                None, {"id": "a1"},
                [{"role": "user", "content": "看这张图"}],
                attachments=["data:image/png;base64,BB"])
            self.assertEqual(r2["reply"], "答:看这张图")
            self.assertEqual(self.calls[-1][3],
                             ["data:image/png;base64,BB"])
        asyncio.run(go())

    def test_group_task_persist_and_history_replies(self):
        group = {"id": "g1", "name": "组", "history": [],
                 "members": [{"account_id": "a1", "label": "甲", "role": ""}]}
        console.save_groups([group])
        accounts = [{"id": "a1", "label": "甲"}]

        async def go():
            t = console.start_group_task(None, group, accounts,
                                         "第一轮问题", "parallel")
            for _ in range(100):
                if t["status"] != "running":
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(t["status"], "done")
            # 模拟服务重启：任务从落盘恢复
            restored = console._load_tasks()
            self.assertIn(t["id"], restored)
            self.assertEqual(restored[t["id"]]["replies"][0]["reply"],
                             "答:第一轮问题")
            # 第二轮历史带上一轮回复
            g2 = console.load_groups()[0]
            self.assertEqual(g2["history"][0]["replies"][0]["reply"],
                             "答:第一轮问题")
            t2 = console.start_group_task(None, g2, accounts,
                                          "第二轮", "parallel")
            for _ in range(100):
                if t2["status"] != "running":
                    break
                await asyncio.sleep(0.02)
            hist_msgs = self.calls[-1][2]
            self.assertTrue(any("答:第一轮问题" in m["content"]
                                for m in hist_msgs))
            self.assertEqual(self.calls[-1][1], "group:g1")
        asyncio.run(go())

    def test_group_media_reply(self):
        group = {"id": "g1", "name": "组", "history": [],
                 "members": [{"account_id": "a1", "label": "甲", "role": ""}]}
        console.save_groups([group])

        async def go():
            t = console.start_group_task(
                None, group, [{"id": "a1", "label": "甲"}],
                "@甲 /生视频 海边", "parallel")
            for _ in range(100):
                if t["status"] != "running":
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(t["replies"][0]["media"][0]["kind"], "video")
        asyncio.run(go())


if __name__ == "__main__":
    unittest.main()
