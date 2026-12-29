"""生成后台任务回归：画布生图/生视频、聊天生成立刻返回 task_id，
轮询拿结果，不占长连接（防网关 504/重启 502）。

跑：cd shell && python -m unittest tests.test_gen_jobs -v
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SHELL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHELL))


class GenJobApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from api import auth, main
        cls.main = main
        cls._patches = [
            mock.patch.object(auth, "has_password", return_value=True),
            mock.patch.object(auth, "is_authed", return_value=True),
        ]
        for pt in cls._patches:
            pt.start()
        cls.client = TestClient(main.app, raise_server_exceptions=False)
        cls.client.__enter__()  # 保持事件循环，后台任务才能跑

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self._old_file = self.main.GEN_JOBS_FILE
        self.main.GEN_JOBS_FILE = Path(self._td.name) / "gen_jobs.json"
        self.main._GEN_JOBS.clear()

    def tearDown(self):
        self.main.GEN_JOBS_FILE = self._old_file
        self.main._GEN_JOBS.clear()
        self._td.cleanup()

    def _poll(self, tid, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            r = self.client.get(f"/api/gen/task/{tid}")
            self.assertEqual(r.status_code, 200)
            if r.json()["status"] != "running":
                return r.json()
            time.sleep(0.05)
        self.fail("任务轮询超时")

    def test_canvas_video_returns_immediately_then_done(self):
        async def slow_video(account, prompt, first_frame=None, refs=None):
            await asyncio.sleep(0.3)
            return {"url": "/media/abc.mp4"}

        with mock.patch.object(self.main.pool, "list_accounts",
                               return_value=[{"id": "a1", "label": "甲",
                                              "enabled": True, "ok": True}]), \
                mock.patch.object(self.main.pool, "update_account",
                                  return_value={}), \
                mock.patch.object(self.main.protocol_kernel,
                                  "protocol_video", slow_video):
            t0 = time.time()
            r = self.client.post("/api/canvas/video",
                                 json={"prompt": "首帧动起来",
                                       "first_frame": "/media/f.png"})
            self.assertLess(time.time() - t0, 0.25)  # 不等生成完成
            self.assertEqual(r.status_code, 200)
            body = r.json()
            self.assertEqual(body["status"], "running")
            self.assertTrue(body["task_id"])
            done = self._poll(body["task_id"])
            self.assertEqual(done["status"], "done")
            self.assertEqual(done["result"]["url"], "/media/abc.mp4")
            # 画布任务接口同路可查
            r2 = self.client.get(f"/api/canvas/task/{body['task_id']}")
            self.assertEqual(r2.json()["status"], "done")

    def test_canvas_image_failure_lands_in_task(self):
        async def boom(account, prompt, refs=None):
            raise RuntimeError("视频额度已达上限")

        with mock.patch.object(self.main.pool, "list_accounts",
                               return_value=[{"id": "a1", "label": "甲",
                                              "enabled": True, "ok": True}]), \
                mock.patch.object(self.main.pool, "update_account",
                                  return_value={}), \
                mock.patch.object(self.main.protocol_kernel,
                                  "protocol_image", boom):
            r = self.client.post("/api/canvas/image",
                                 json={"prompt": "资产图"})
            done = self._poll(r.json()["task_id"])
            self.assertEqual(done["status"], "failed")
            self.assertIn("额度", done["error"])

    def test_unknown_task_404(self):
        r = self.client.get("/api/gen/task/nope")
        self.assertEqual(r.status_code, 404)

    def test_restart_marks_running_failed(self):
        f = Path(self._td.name) / "gen_jobs.json"
        f.write_text(json.dumps({"tasks": [
            {"id": "t1", "kind": "canvas_video", "status": "running",
             "created_at": 1, "finished_at": None, "result": None,
             "error": ""}]}), encoding="utf-8")
        jobs = self.main._load_gen_jobs()
        self.assertEqual(jobs["t1"]["status"], "failed")
        self.assertIn("重启", jobs["t1"]["error"])


if __name__ == "__main__":
    unittest.main()
