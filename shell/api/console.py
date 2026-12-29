"""多账号网页控制台后端：多账号隔离视图、额度看板、群聊派活。

通道策略（主人定）：只按协议直连设计，无头浏览器暂时不考虑、
连回退都不先做，现有无头通道不投入新工作。
- 唯一通道 channel="protocol"，协议内核已验收接入（protocol_kernel）；
  依赖缺失时明确返回未接入错误，不回退无头。
- 单号聊天/群成员按 account_id 走协议真会话（每号独立 session）。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
GROUPS_FILE = ROOT / "data" / "groups.json"
CONSOLE_FILE = ROOT / "data" / "console.json"

# 协议内核：2026-12-29 真实账号验收通过后接入（protocol_kernel）
try:
    from api.protocol_kernel import protocol_chat as PROTOCOL_CHAT
except Exception:  # 缺 noiseprotocol/websockets 时明确未接入，不回退无头
    PROTOCOL_CHAT = None

_MULT = {"K": 1e3, "M": 1e6, "B": 1e9, "T": 1e12}


def parse_extra(v) -> float | None:
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    m = re.search(r"([\d.]+)\s*([KMBT])?", str(v).replace(",", ""), re.I)
    if not m:
        return None
    return float(m.group(1)) * _MULT.get((m.group(2) or "").upper(), 1)


def quota_score(a: dict) -> float:
    """额度分：额外额度（log 压缩）+ 周剩余%，可用号优先。"""
    q = a.get("quota") or {}
    score = 0.0
    pct = q.get("weekly_used_pct")
    if isinstance(pct, (int, float)):
        score += max(0.0, 100.0 - float(pct))
    extra = parse_extra(q.get("extra_left"))
    if extra:
        import math
        score += math.log10(extra + 1) * 20
    if a.get("ok") is False or a.get("enabled") is False:
        score -= 10000
    return round(score, 2)


def _expiry_alerts(a: dict, now: int) -> list[dict]:
    alerts = []
    q = a.get("quota") or {}
    label = a.get("label") or a.get("id")
    pct = q.get("weekly_used_pct")
    if isinstance(pct, (int, float)) and pct >= 85:
        alerts.append({"account_id": a.get("id"), "label": label,
                       "kind": "weekly_low",
                       "text": f"周额度已用 {pct}%，{q.get('weekly_reset') or ''} 重置"})
    exp = q.get("extra_expires")
    if exp and exp != "never":
        alerts.append({"account_id": a.get("id"), "label": label,
                       "kind": "extra_expiring",
                       "text": f"额外额度 {q.get('extra_left') or ''} {exp} 到期"})
    for field, name in (("vml_expires_at", "会话租约"),
                        ("expires_at", "会话租约"),
                        ("onetap_expires_at", "免密令牌")):
        ts = a.get(field)
        if isinstance(ts, (int, float)) and 0 < ts - now < 86400:
            alerts.append({"account_id": a.get("id"), "label": label,
                           "kind": "session_expiring",
                           "text": f"{name}剩 {int((ts - now) // 3600)} 小时"})
            break
    if a.get("ok") is False:
        alerts.append({"account_id": a.get("id"), "label": label,
                       "kind": "account_bad",
                       "text": f"账号异常：{a.get('note') or '验活未通过'}"})
    return alerts


def quota_overview(accounts: list[dict]) -> dict:
    now = int(time.time())
    rows = []
    total_extra = 0.0
    has_extra = False
    weekly_left = []
    for a in accounts:
        q = a.get("quota") or {}
        extra = parse_extra(q.get("extra_left"))
        if extra is not None:
            total_extra += extra
            has_extra = True
        pct = q.get("weekly_used_pct")
        left = max(0.0, 100.0 - float(pct)) if isinstance(pct, (int, float)) else None
        if left is not None:
            weekly_left.append(left)
        rows.append({
            "id": a.get("id"), "label": a.get("label") or a.get("id"),
            "ok": a.get("ok"), "enabled": a.get("enabled", True),
            "plan": q.get("plan") or "",
            "weekly_used_pct": pct, "weekly_left_pct": left,
            "weekly_reset": q.get("weekly_reset") or "",
            "extra_left": q.get("extra_left") or "",
            "extra_tokens": extra,
            "extra_expires": q.get("extra_expires") or "",
            "quota_checked_at": q.get("checked_at"),
            "score": quota_score(a),
            "proxy_source": a.get("proxy_source") or "none",
            "proxy_masked": a.get("proxy_masked") or "",
        })
    rows.sort(key=lambda r: r["score"], reverse=True)
    alerts = [al for a in accounts for al in _expiry_alerts(a, now)]
    return {
        "accounts": rows,
        "total_accounts": len(accounts),
        "usable_accounts": sum(1 for a in accounts
                               if a.get("ok") and a.get("enabled", True)),
        "total_extra_tokens": total_extra if has_extra else None,
        "avg_weekly_left_pct": (round(sum(weekly_left) / len(weekly_left), 1)
                                if weekly_left else None),
        "best_account_id": rows[0]["id"] if rows and rows[0]["score"] > -10000 else None,
        "alerts": alerts,
        "generated_at": now,
    }


def _load(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _save(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def load_groups() -> list[dict]:
    d = _load(GROUPS_FILE, {"groups": []})
    return d.get("groups") or []


def save_groups(groups: list[dict]) -> None:
    _save(GROUPS_FILE, {"groups": groups})


def load_console_state() -> dict:
    return _load(CONSOLE_FILE, {"active_account_id": None})


def save_console_state(st: dict) -> None:
    _save(CONSOLE_FILE, st)


def channel_status() -> dict:
    return {
        "default_channel": "protocol",
        "channels": [
            {"id": "protocol", "name": "协议直连",
             "available": PROTOCOL_CHAT is not None,
             "note": "原生协议真会话，验收接入中" if PROTOCOL_CHAT is None
                     else "已接入"},
        ],
        "account_pinning": {"protocol": "按 account_id 真会话"},
    }


class ProtocolNotReady(RuntimeError):
    pass


async def chat_via_channel(adapter, account: dict | None,
                           messages: list[dict],
                           channel: str = "protocol") -> dict:
    """唯一对话通道：协议直连。未接入明确报错，不回退无头。"""
    if PROTOCOL_CHAT is None:
        raise ProtocolNotReady("协议内核验收接入中，控制台对话待协议通道开通")
    text = await PROTOCOL_CHAT(account, messages)
    return {"reply": text, "channel_used": "protocol", "fallback": False}


def _reply_text(resp: dict) -> str:
    try:
        return resp["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        return json.dumps(resp, ensure_ascii=False)[:2000]


# ---- 群聊派活：后台任务，成员并行/指挥官两种模式 ----
_TASKS: dict[str, dict] = {}


def list_tasks() -> list[dict]:
    return sorted(_TASKS.values(), key=lambda t: t["created_at"], reverse=True)


def get_task(tid: str) -> dict | None:
    return _TASKS.get(tid)


def _mentioned(message: str, members: list[dict]) -> list[dict]:
    hit = [m for m in members
           if f"@{m.get('label')}" in message or f"@{m.get('account_id')}" in message]
    return hit or members


async def _member_reply(adapter, member: dict, accounts_by_id: dict,
                        history: list[dict], message: str,
                        channel: str) -> dict:
    account = accounts_by_id.get(member.get("account_id"))
    msgs = [{"role": "system",
             "content": f"你是群成员「{member.get('label')}」。"
                        f"{member.get('role') or ''}".strip()}]
    msgs += history
    msgs.append({"role": "user", "content": message})
    t0 = time.time()
    try:
        r = await chat_via_channel(adapter, account, msgs, channel)
        return {"account_id": member.get("account_id"),
                "label": member.get("label"), "status": "done",
                "reply": r["reply"], "channel_used": r["channel_used"],
                "fallback": r["fallback"],
                "elapsed_s": round(time.time() - t0, 1)}
    except Exception as e:
        return {"account_id": member.get("account_id"),
                "label": member.get("label"), "status": "failed",
                "error": str(e)[:300],
                "elapsed_s": round(time.time() - t0, 1)}


def start_group_task(adapter, group: dict, accounts: list[dict],
                     message: str, mode: str = "parallel",
                     channel: str = "protocol") -> dict:
    members = group.get("members") or []
    targets = _mentioned(message, members)
    task = {"id": uuid.uuid4().hex[:12], "group_id": group.get("id"),
            "group_name": group.get("name"), "mode": mode,
            "channel": channel, "message": message,
            "status": "running", "created_at": int(time.time()),
            "finished_at": None, "replies": [], "summary": ""}
    _TASKS[task["id"]] = task
    by_id = {a.get("id"): a for a in accounts}
    history = [{"role": "user", "content": h.get("message", "")}
               for h in (group.get("history") or [])[-10:]]

    async def run():
        try:
            if mode == "commander" and targets:
                commander, workers = targets[0], targets[1:] or targets
                plan = await _member_reply(
                    adapter, commander, by_id, history,
                    f"指挥官任务：{message}\n先拆解并给每位成员分工，"
                    f"成员：{[w.get('label') for w in workers]}", channel)
                task["replies"].append({**plan, "role": "commander"})
                if workers != targets:
                    rs = await asyncio.gather(*(
                        _member_reply(adapter, w, by_id, history,
                                      f"总任务：{message}\n指挥官分工："
                                      f"{plan.get('reply') or plan.get('error') or ''}\n"
                                      f"只完成分给你的部分并汇报结果。", channel)
                        for w in workers))
                    task["replies"].extend(rs)
                done = [r for r in task["replies"] if r["status"] == "done"]
                task["summary"] = (f"指挥官 {commander.get('label')} 派活，"
                                   f"{len(done)}/{len(task['replies'])} 完成")
            else:
                rs = await asyncio.gather(*(
                    _member_reply(adapter, m, by_id, history, message, channel)
                    for m in targets))
                task["replies"] = list(rs)
                done = [r for r in rs if r["status"] == "done"]
                task["summary"] = f"并行讨论 {len(done)}/{len(rs)} 完成"
            task["status"] = "done"
        except Exception as e:
            task["status"] = "failed"
            task["summary"] = str(e)[:300]
        task["finished_at"] = int(time.time())
        group.setdefault("history", []).append(
            {"message": message, "mode": mode, "task_id": task["id"],
             "at": task["created_at"]})
        group["history"] = group["history"][-50:]
        groups = load_groups()
        for i, g in enumerate(groups):
            if g.get("id") == group.get("id"):
                groups[i] = group
        save_groups(groups)

    asyncio.create_task(run())
    return task
