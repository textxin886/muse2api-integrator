"""旁聊清理面板任务：每天检查一次，或 muse 调用时触发，一天最多一次。

规则（主人 2026-12-29 定）：删 is_thread 且非 primary 且超过 7 天
未更新的旁聊。实际删除走 launcher/cleanup_chats.py 子进程
（依赖 venv-cleanup 里的 muse-cli，见该脚本说明），本模块只负责
调度、限频与状态记录，不碰 upstream。

状态文件 data/cleanup-state.json：
  last_run     上次实际执行时间戳（限频依据）
  last_trigger 上次触发来源 daily / call / manual
  last_result  上次结果摘要（每账号输出尾行）
  running      是否正在执行
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]          # integrator/
DATA = ROOT / "data"
STATE = DATA / "cleanup-state.json"
SCRIPT = ROOT / "launcher" / "cleanup_chats.py"
ACCOUNTS = DATA / "accounts.json"
INTERVAL = float(os.environ.get("CLEANUP_INTERVAL_HOURS", "24")) * 3600
ENABLED = os.environ.get("CLEANUP_ENABLED", "1") != "0"

_lock = asyncio.Lock()
_state: dict = {}


def _load_state() -> dict:
    global _state
    if not _state and STATE.is_file():
        try:
            _state = json.loads(STATE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            _state = {}
    return _state


def _save_state() -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(_state, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    os.replace(tmp, STATE)


def status() -> dict:
    st = _load_state()
    last = st.get("last_run") or 0
    return {
        "enabled": ENABLED,
        "interval_hours": INTERVAL / 3600,
        "rule": "删 is_thread 且非 primary 且超过7天未更新的旁聊",
        "last_run": last or None,
        "last_trigger": st.get("last_trigger"),
        "last_result": st.get("last_result"),
        "running": bool(st.get("running")),
        "next_due": (last + INTERVAL) if last else None,
        "due": ENABLED and (time.time() - last >= INTERVAL),
    }


def _python() -> str:
    """优先 venv-cleanup（装了 muse-cli），其次环境变量/当前解释器。"""
    env = os.environ.get("CLEANUP_PYTHON")
    if env:
        return env
    for cand in (ROOT / "venv-cleanup" / "bin" / "python",
                 ROOT / "venv-cleanup" / "Scripts" / "python.exe"):
        if cand.is_file():
            return str(cand)
    import sys
    return sys.executable


def _labels() -> list[str]:
    try:
        data = json.loads(ACCOUNTS.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    accounts = data.get("accounts", []) if isinstance(data, dict) else data
    return [a["label"] for a in accounts
            if a.get("label") and a.get("enabled", True)]


async def _run_list(label: str) -> dict:
    proc = await asyncio.create_subprocess_exec(
        _python(), str(SCRIPT), "--list",
        "--accounts", str(ACCOUNTS), "--label", label,
        "--out", str(DATA / "cleanup-list.json"),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=600)
    except asyncio.TimeoutError:
        proc.kill()
        return {"label": label, "ok": False, "error": "超时10分钟已终止"}
    text = out.decode("utf-8", "replace").strip()
    result = {"label": label, "ok": proc.returncode == 0,
              "output_tail": text.splitlines()[-5:] if text else []}
    lst = DATA / "cleanup-list.json"
    if proc.returncode == 0 and lst.is_file():
        try:
            d = json.loads(lst.read_text(encoding="utf-8"))
            result.update(total=d.get("total"),
                          thread_count=d.get("thread_count"),
                          deletable_count=d.get("deletable_count"),
                          recent_thread_count=d.get("recent_thread_count"),
                          listed_at=d.get("listed_at"))
        except (OSError, json.JSONDecodeError):
            pass
    return result


async def list_chats() -> dict:
    """只读清单：各启用账号旁聊总数/可删数，不删除、不占每日限频。"""
    async with _lock:
        labels = _labels()
        results = [await _run_list(lb) for lb in labels] or [
            {"ok": False, "error": "accounts.json 无启用账号"}]
    return {"results": results, **status()}


async def _run_script(label: str) -> dict:
    proc = await asyncio.create_subprocess_exec(
        _python(), str(SCRIPT), "--delete", "--yes",
        "--accounts", str(ACCOUNTS), "--label", label,
        "--out", str(DATA / "cleanup-list.json"),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=1800)
    except asyncio.TimeoutError:
        proc.kill()
        return {"label": label, "ok": False, "error": "超时30分钟已终止"}
    text = out.decode("utf-8", "replace").strip()
    return {"label": label, "ok": proc.returncode == 0,
            "output_tail": text.splitlines()[-5:] if text else []}


async def run_cleanup(trigger: str, force: bool = False) -> dict:
    """执行一次清理；未到期且非 force 时跳过（一天最多一次）。"""
    if not ENABLED:
        return {"skipped": True, "reason": "CLEANUP_ENABLED=0"}
    async with _lock:
        st = _load_state()
        now = time.time()
        if not force and now - (st.get("last_run") or 0) < INTERVAL:
            return {"skipped": True, "reason": "一天最多一次，未到期",
                    **status()}
        st.update(running=True, last_trigger=trigger)
        _save_state()
        try:
            labels = _labels()
            results = [await _run_script(lb) for lb in labels] or [
                {"ok": False, "error": "accounts.json 无启用账号"}]
        finally:
            st.update(running=False, last_run=int(time.time()))
            _save_state()
        st["last_result"] = results
        _save_state()
        return {"skipped": False, "trigger": trigger, "results": results,
                **status()}


def maybe_check(trigger: str = "call") -> None:
    """muse 调用时触发：到期才后台跑，不阻塞当前请求。"""
    if ENABLED and status()["due"]:
        asyncio.get_running_loop().create_task(run_cleanup(trigger))


async def daily_loop() -> None:
    """每天检查一次：每小时醒来看到期没有，到期跑清理。"""
    while True:
        try:
            if status()["due"]:
                await run_cleanup("daily")
        except Exception:  # noqa: BLE001 - 后台任务不拖垮服务
            pass
        await asyncio.sleep(3600)
