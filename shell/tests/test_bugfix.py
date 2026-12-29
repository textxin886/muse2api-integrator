"""全面 bug 自查回归：参考图 /media/ 本地路径、任务真删真清、
画布任务不假 completed、空提示词拦截、设置换行注入。

跑：cd shell && python -m unittest tests.test_bugfix -v
"""
from __future__ import annotations

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SHELL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHELL))

from api import console, protocol_kernel  # noqa: E402

PNG_1PX = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000a49444154789c6360000000020001e221bc3300000000"
    "49454e44ae426082")


class ResolveRefMediaTest(unittest.TestCase):
    def test_media_relative_path_reads_local_file(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "data" / "media").mkdir(parents=True)
            (root / "data" / "media" / "asset.png").write_bytes(PNG_1PX)
            with mock.patch.object(protocol_kernel, "ROOT", root):
                mime, data, name = asyncio.run(
                    protocol_kernel._resolve_ref(None, "/media/asset.png"))
            self.assertEqual(mime, "image/png")
            self.assertEqual(data, PNG_1PX)
            self.assertEqual(name, "asset.png")

    def test_media_missing_friendly_error(self):
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.object(protocol_kernel, "ROOT", Path(td)):
                with self.assertRaisesRegex(ValueError, "本地文件不存在"):
                    asyncio.run(protocol_kernel._resolve_ref(
                        None, "/media/nope.png"))

    def test_media_traversal_only_basename(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "data" / "media").mkdir(parents=True)
            (root / "secret.png").write_bytes(PNG_1PX)
            with mock.patch.object(protocol_kernel, "ROOT", root):
                with self.assertRaisesRegex(ValueError, "本地文件不存在"):
                    asyncio.run(protocol_kernel._resolve_ref(
                        None, "/media/../secret.png"))


class TaskDeleteClearTest(unittest.TestCase):
    def setUp(self):
        self._old = dict(console._TASKS)
        console._TASKS.clear()
        console._TASKS.update({
            "t1": {"id": "t1", "status": "done", "created_at": 1},
            "t2": {"id": "t2", "status": "failed", "created_at": 2},
            "t3": {"id": "t3", "status": "running", "created_at": 3},
        })

    def tearDown(self):
        console._TASKS.clear()
        console._TASKS.update(self._old)

    def test_delete_task_real(self):
        with mock.patch.object(console, "_save_tasks"):
            self.assertTrue(console.delete_task("t1"))
            self.assertFalse(console.delete_task("t1"))
            self.assertNotIn("t1", console._TASKS)

    def test_clear_tasks_keeps_running_and_recent(self):
        with mock.patch.object(console, "_save_tasks"):
            self.assertEqual(console.clear_tasks(keep=1), 1)
            self.assertIn("t3", console._TASKS)   # 运行中不删
            self.assertIn("t2", console._TASKS)   # 最近 1 条保留
            self.assertNotIn("t1", console._TASKS)


class MainApiBugfixTest(unittest.TestCase):
    """main.py 接口层：不联网，TestClient 直打。"""

    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from api import auth, main
        cls.main = main
        # 登录拦截 mock 掉：本文件只测接口逻辑，不测登录
        cls._patches = [
            mock.patch.object(auth, "has_password", return_value=True),
            mock.patch.object(auth, "is_authed", return_value=True),
        ]
        for pt in cls._patches:
            pt.start()
        cls.client = TestClient(main.app, raise_server_exceptions=False)

    def test_canvas_task_not_fake_completed(self):
        r = self.client.get("/api/canvas/task/no-such-task")
        self.assertEqual(r.json()["status"], "failed")

    def test_canvas_empty_prompt_400(self):
        for path in ("/api/canvas/image", "/api/canvas/video"):
            r = self.client.post(path, json={"prompt": "  "})
            self.assertEqual(r.status_code, 400, path)

    def test_group_chat_empty_members_400(self):
        r = self.client.post("/api/chat",
                             json={"members": [], "message": "hi"})
        self.assertEqual(r.status_code, 400)

    def test_delete_missing_task_404(self):
        r = self.client.delete("/api/tasks/no-such-task")
        self.assertEqual(r.status_code, 404)

    def test_settings_newline_injection_stripped(self):
        with tempfile.TemporaryDirectory() as td:
            env = Path(td) / ".env"
            env.write_text("MUSE2API_KEY=keep-me\n", encoding="utf-8")
            with mock.patch.object(self.main, "ENV_FILE", env):
                r = self.client.put("/api/settings", json={"settings": {
                    "MUSE2API_CONCURRENCY": "2\nMUSE2API_KEY=hacked"}})
            self.assertEqual(r.status_code, 200)
            text = env.read_text(encoding="utf-8")
            self.assertIn("MUSE2API_KEY=keep-me", text)
            self.assertNotIn("\nMUSE2API_KEY=hacked", text)

    def test_workflow_put_bad_shape_400(self):
        r = self.client.put("/api/canvas/workflow", json={"nodes": []})
        self.assertEqual(r.status_code, 400)

    def test_ledger_corrupt_not_500(self):
        with tempfile.TemporaryDirectory() as td:
            led = Path(td) / "ledger.json"
            led.write_text("{broken", encoding="utf-8")
            with mock.patch.object(self.main, "LEDGER", led):
                r = self.client.get("/api/ledger")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json(), {"notes": "", "projects": []})


if __name__ == "__main__":
    unittest.main()
