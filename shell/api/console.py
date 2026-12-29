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
CHATS_FILE = ROOT / "data" / "chats.json"
TASKS_FILE = ROOT / "data" / "group_tasks.json"

# 协议内核：2026-12-29 真实账号验收通过后接入（protocol_kernel）
try:
    from api.protocol_kernel import protocol_chat as PROTOCOL_CHAT
    from api.protocol_kernel import protocol_media as PROTOCOL_MEDIA
    from api.protocol_kernel import reset_session as RESET_SESSION
except Exception:  # 缺 noiseprotocol/websockets 时明确未接入，不回退无头
    PROTOCOL_CHAT = None
    PROTOCOL_MEDIA = None
    RESET_SESSION = None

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


# ---- 私聊记录落盘：刷新/重启恢复，session 由 protocol_kernel 落盘 ----
def load_chats() -> dict:
    d = _load(CHATS_FILE, {"accounts": {}})
    return d.get("accounts") or {}


def get_private_chat(account_id: str) -> dict:
    return load_chats().get(account_id) or {"messages": []}


def append_private(account_id: str, msgs: list[dict]) -> dict:
    chats = load_chats()
    cur = chats.get(account_id) or {"messages": []}
    cur["messages"] = (cur.get("messages") or []) + msgs
    cur["messages"] = cur["messages"][-200:]
    cur["updated_at"] = int(time.time())
    chats[account_id] = cur
    _save(CHATS_FILE, {"accounts": chats})
    return cur


def clear_private(account_id: str) -> None:
    chats = load_chats()
    chats.pop(account_id, None)
    _save(CHATS_FILE, {"accounts": chats})
    if RESET_SESSION:
        try:
            RESET_SESSION(account_id, "private")
        except Exception:
            pass


_MEDIA_RE = re.compile(
    r"^\s*(?:/(?:生图|图片|image)|(?:生成图片|生图|画一张|画个))\s*[:：]?\s*(.+)$"
    r"|^\s*(?:/(?:生视频|视频|video)|(?:生成视频|生视频))\s*[:：]?\s*(.+)$",
    re.S)


def parse_media_command(text: str) -> tuple[str, str] | None:
    """聊天内生图/生视频指令：/生图 xxx、生成图片 xxx、/生视频 xxx。"""
    text = re.sub(r"^\s*(?:@\S+\s+)+", "", text or "")  # 群聊 @成员 前缀
    m = _MEDIA_RE.match(text)
    if not m:
        return None
    if m.group(1):
        return "image", m.group(1).strip()
    return "video", (m.group(2) or "").strip()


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
                           channel: str = "protocol",
                           scope: str = "private",
                           attachments: list | None = None) -> dict:
    """唯一对话通道：协议直连。生图/生视频指令走媒体通道，
    结果 media 列表随回复返回，前端气泡内显示可下载。"""
    if PROTOCOL_CHAT is None:
        raise ProtocolNotReady("协议内核验收接入中，控制台对话待协议通道开通")
    last = next((m.get("content") or "" for m in reversed(messages)
                 if m.get("role") == "user"), "")
    cmd = parse_media_command(last)
    if cmd and PROTOCOL_MEDIA is not None:
        kind, prompt = cmd
        # 私聊指定号不换号（串上下文），但额度失败标记冷却+结构化返回；
        # 群聊成员同样按成员号走。调度在 scheduler。
        from api import accounts as _ap, scheduler as _sched
        r, _acct = await _sched.run_with_fallback(
            _ap.get_default_pool(), kind,
            lambda acct: PROTOCOL_MEDIA(
                acct, kind, prompt,
                refs=list(attachments or []) or None, scope=scope),
            pinned_id=(account or {}).get("id"),
            pinned_account=account)
        media = [{"kind": m.get("kind") or kind, "url": m.get("url") or "",
                   "mime_type": m.get("mime_type") or "",
                   "name": m.get("name") or ""}
                  for m in (r.get("media") or []) if m.get("url")]
        if not media and r.get("url"):
            media = [{"kind": kind, "url": r["url"],
                       "mime_type": r.get("mime_type") or "",
                       "name": r.get("name") or ""}]
        label = "图片" if kind == "image" else "视频"
        return {"reply": r.get("text") or f"已生成{label}",
                "media": media, "channel_used": "protocol",
                "fallback": False}
    try:
        text = await PROTOCOL_CHAT(account, messages, scope=scope,
                                   attachments=attachments)
    except TypeError:  # 测试假通道旧签名
        text = await PROTOCOL_CHAT(account, messages)
    return {"reply": text, "media": [], "channel_used": "protocol",
            "fallback": False}


def _reply_text(resp: dict) -> str:
    try:
        return resp["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        return json.dumps(resp, ensure_ascii=False)[:2000]


# ---- 群聊派活：后台任务，四种协作模式 ----
# parallel 并行：被 @ 的成员（没 @ 则全员）同时作答，互不可见。
# review   评审流：成员按顺序接力，后一位能看到前面所有回复，负责评审补漏并给出改进版。
# relay    A2A 接力：首轮被 @ 成员作答，回复正文里 @ 到的其他成员自动成为下一跳，
#          最多 relay_limit 跳（1~3），没人被 @ 就停。
# commander 指挥官：第一个被 @ 的成员（没 @ 则第一个成员）先拆解分工，
#          其余成员并行执行，最后指挥官汇总成结论。
# kind="conclude" 沉淀本轮结论：指挥官只读上一轮各成员回复，汇总成一条结论消息。
GROUP_MODES = ("parallel", "review", "relay", "commander")


def _load_tasks() -> dict[str, dict]:
    d = _load(TASKS_FILE, {"tasks": []})
    out = {}
    for t in d.get("tasks") or []:
        if t.get("status") == "running":  # 重启时还在跑的标记中断
            t["status"] = "failed"
            t["summary"] = "服务重启，任务中断"
        out[t["id"]] = t
    return out


_TASKS: dict[str, dict] = _load_tasks()


def _save_tasks() -> None:
    tasks = sorted(_TASKS.values(), key=lambda t: t["created_at"])[-200:]
    _save(TASKS_FILE, {"tasks": tasks})


def list_tasks() -> list[dict]:
    return sorted(_TASKS.values(), key=lambda t: t["created_at"], reverse=True)


def get_task(tid: str) -> dict | None:
    return _TASKS.get(tid)


def delete_task(tid: str) -> bool:
    """删一条任务记录，返回是否真删到。"""
    if tid not in _TASKS:
        return False
    del _TASKS[tid]
    _save_tasks()
    return True


def clear_tasks(keep: int = 0) -> int:
    """清空任务记录（保留最近 keep 条已完成/失败的，运行中的不删）。"""
    keep = max(0, int(keep or 0))
    done = [t for t in list_tasks() if t.get("status") != "running"]
    drop = done[keep:] if keep else done
    for t in drop:
        _TASKS.pop(t["id"], None)
    if drop:
        _save_tasks()
    return len(drop)


def clear_group_tasks(gid: str) -> int:
    """清空某群的任务记录（内存），返回删掉的条数。"""
    ids = [tid for tid, t in _TASKS.items() if t.get("group_id") == gid]
    for tid in ids:
        del _TASKS[tid]
    _save_tasks()
    return len(ids)


def _mentioned(message: str, members: list[dict]) -> list[dict]:
    hit = [m for m in members
           if f"@{m.get('label')}" in message or f"@{m.get('account_id')}" in message]
    return hit or members


def _mentioned_in_reply(text: str, members: list[dict],
                        exclude_ids: set) -> list[dict]:
    """回复正文里 @ 到的成员（排除本跳刚答完的人，避免自己 @ 自己打转）。"""
    return [m for m in members
            if m.get("account_id") not in exclude_ids
            and (f"@{m.get('label')}" in text
                 or f"@{m.get('account_id')}" in text)]


async def _member_reply(adapter, member: dict, accounts_by_id: dict,
                        history: list[dict], message: str,
                        channel: str, kind: str = "",
                        scope: str = "private",
                        attachments: list | None = None) -> dict:
    account = accounts_by_id.get(member.get("account_id"))
    msgs = [{"role": "system",
             "content": f"你是群成员「{member.get('label')}」。"
                        f"{member.get('role') or ''}".strip()}]
    msgs += history
    msgs.append({"role": "user", "content": message})
    t0 = time.time()
    base = {"account_id": member.get("account_id"),
            "label": member.get("label"),
            "role_label": (member.get("role") or "").strip(),
            "kind": kind, "at": int(time.time())}
    try:
        r = await chat_via_channel(adapter, account, msgs, channel,
                                   scope=scope, attachments=attachments)
        return {**base, "status": "done", "reply": r["reply"],
                "media": r.get("media") or [],
                "channel_used": r["channel_used"],
                "fallback": r["fallback"],
                "elapsed_s": round(time.time() - t0, 1)}
    except Exception as e:
        return {**base, "status": "failed", "error": str(e)[:300],
                "elapsed_s": round(time.time() - t0, 1)}


def _done_count(replies: list[dict]) -> int:
    return sum(1 for r in replies if r["status"] == "done")


def start_group_task(adapter, group: dict, accounts: list[dict],
                     message: str, mode: str = "parallel",
                     channel: str = "protocol", relay_limit: int = 2,
                     kind: str = "", source_task_id: str = "",
                     attachments: list | None = None) -> dict:
    if mode not in GROUP_MODES:
        mode = "parallel"
    relay_limit = max(1, min(3, int(relay_limit or 2)))
    members = group.get("members") or []
    targets = _mentioned(message, members)
    task = {"id": uuid.uuid4().hex[:12], "group_id": group.get("id"),
            "group_name": group.get("name"), "mode": mode, "kind": kind,
            "relay_limit": relay_limit if mode == "relay" else None,
            "channel": channel, "message": message,
            "status": "running", "created_at": int(time.time()),
            "finished_at": None, "replies": [], "summary": "",
            "attachments": [{"kind": "image", "url": u}
                             for u in (attachments or [])]}
    _TASKS[task["id"]] = task
    _save_tasks()
    by_id = {a.get("id"): a for a in accounts}
    scope = f"group:{group.get('id')}"
    history = []
    for h in (group.get("history") or [])[-10:]:
        history.append({"role": "user", "content": h.get("message", "")})
        for r in h.get("replies") or []:
            if r.get("reply"):
                history.append({"role": "assistant",
                                "content": f"【{r.get('label')}】{r['reply']}"})

    async def run_parallel():
        rs = await asyncio.gather(*(
            _member_reply(adapter, m, by_id, history, message, channel, scope=scope, attachments=attachments)
            for m in targets))
        task["replies"] = list(rs)
        task["summary"] = f"并行 {_done_count(rs)}/{len(rs)} 完成"

    async def run_review():
        chain: list[dict] = []
        for i, m in enumerate(targets):
            if i == 0:
                prompt = f"评审流任务（你是第一棒，先给出你的方案）：{message}"
            else:
                prior = "\n\n".join(
                    f"【{r.get('label')}】{r.get('reply') or ('失败：' + r.get('error', ''))}"
                    for r in chain)
                prompt = (f"评审流任务（你是第 {i + 1} 棒）：{message}\n\n"
                          f"前面成员的回复：\n{prior}\n\n"
                          f"请评审上面的方案：指出问题与遗漏，"
                          f"然后给出你改进后的完整版本，不要只重复前文。")
            r = await _member_reply(adapter, m, by_id, history, prompt,
                                    channel, kind="review", scope=scope,
                                    attachments=attachments)
            r["hop"] = i + 1
            chain.append(r)
            task["replies"] = list(chain)  # 边跑边露，前端轮询能看到进度
        task["summary"] = (f"评审流 {_done_count(chain)}/{len(chain)} 完成，"
                           f"最后一棒为改进版")

    async def run_relay():
        current = list(targets)
        hops = 0
        while current and hops <= relay_limit:
            prompt = message if hops == 0 else (
                f"接力任务（第 {hops} 跳，上一跳在回复里 @ 了你）：{message}\n\n"
                f"到目前为止的讨论：\n" + "\n\n".join(
                    f"【{r.get('label')}】{r.get('reply') or ('失败：' + r.get('error', ''))}"
                    for r in task["replies"]) +
                f"\n\n请接着往下推进；如果需要某位成员继续，"
                f"在回复里写 @成员名 点名（成员："
                f"{'、'.join(str(m.get('label')) for m in members)}），"
                f"不需要就不要 @ 任何人。")
            rs = await asyncio.gather(*(
                _member_reply(adapter, m, by_id, history, prompt, channel,
                              kind="relay", scope=scope,
                              attachments=attachments)
                for m in current))
            for r in rs:
                r["hop"] = hops
            task["replies"].extend(rs)
            hops += 1
            if hops > relay_limit:
                break
            just = {r.get("account_id") for r in rs}
            nxt: list[dict] = []
            for r in rs:
                if r["status"] != "done":
                    continue
                for m in _mentioned_in_reply(r.get("reply") or "", members, just):
                    if m not in nxt:
                        nxt.append(m)
            current = nxt
        task["summary"] = (f"A2A 接力 {hops - 1} 跳，"
                           f"{_done_count(task['replies'])}/"
                           f"{len(task['replies'])} 完成")

    async def run_commander():
        commander, workers = targets[0], targets[1:]
        if not workers:  # 只 @ 了指挥官一人：他直接作答
            r = await _member_reply(adapter, commander, by_id, history,
                                    message, channel, kind="commander",
                                    scope=scope, attachments=attachments)
            task["replies"] = [r]
            task["summary"] = f"指挥官 {commander.get('label')} 直接作答"
            return
        plan = await _member_reply(
            adapter, commander, by_id, history,
            f"指挥官任务：{message}\n先拆解并给每位成员分工，"
            f"成员：{[w.get('label') for w in workers]}", channel,
            kind="commander", scope=scope, attachments=attachments)
        task["replies"].append(plan)
        rs = await asyncio.gather(*(
            _member_reply(adapter, w, by_id, history,
                          f"总任务：{message}\n指挥官分工："
                          f"{plan.get('reply') or plan.get('error') or ''}\n"
                          f"只完成分给你的部分并汇报结果。", channel,
                          scope=scope, attachments=attachments)
            for w in workers))
        task["replies"].extend(rs)
        done = [r for r in rs if r["status"] == "done"]
        if done:
            report = "\n\n".join(
                f"【{r.get('label')}】{(r.get('reply') or '')[:2000]}"
                for r in done)
            final = await _member_reply(
                adapter, commander, by_id, history,
                f"你是指挥官。总任务：{message}\n\n成员汇报：\n{report}\n\n"
                f"请汇总成最终结论：先给结论，再列关键依据与待办，"
                f"不要复述分工过程。", channel, kind="conclusion",
                scope=scope)
            task["replies"].append(final)
        task["summary"] = (f"指挥官 {commander.get('label')} 派活，"
                           f"{_done_count(task['replies'])}/"
                           f"{len(task['replies'])} 完成")

    async def run_conclude():
        src = get_task(source_task_id) if source_task_id else None
        if src is None:  # 没指定就取本群最近一轮有回复的任务
            src = next((t for t in list_tasks()
                        if t.get("group_id") == group.get("id")
                        and t["id"] != task["id"] and t.get("replies")
                        and t.get("kind") != "conclude"), None)
        commander = targets[0] if targets else None
        if commander is None:
            raise RuntimeError("群里没有成员，无法沉淀结论")
        if src is None:
            raise RuntimeError("还没有可沉淀的本轮回复，先发一轮任务")
        body = "\n\n".join(
            f"【{r.get('label')}】{(r.get('reply') or ('失败：' + r.get('error', '')))[:2000]}"
            for r in src.get("replies") or [])
        r = await _member_reply(
            adapter, commander, by_id, [],
            f"你是本群指挥官，请把下面这一轮讨论沉淀成结论。\n"
            f"本轮话题：{src.get('message') or ''}\n\n各成员回复：\n{body}\n\n"
            f"输出格式：先一行「结论：…」，再列关键依据（注明是谁的观点），"
            f"最后列分歧与待办。只汇总已有内容，不要引入新观点。",
            channel, kind="conclusion", scope=scope)
        task["replies"] = [r]
        task["summary"] = f"已沉淀本轮结论（{commander.get('label')} 汇总）" \
            if r["status"] == "done" else "沉淀结论失败"

    async def run():
        try:
            if kind == "conclude":
                await run_conclude()
            elif mode == "commander" and targets:
                await run_commander()
            elif mode == "review" and targets:
                await run_review()
            elif mode == "relay" and targets:
                await run_relay()
            else:
                await run_parallel()
            task["status"] = "done"
        except Exception as e:
            task["status"] = "failed"
            task["summary"] = str(e)[:300]
        task["finished_at"] = int(time.time())
        _save_tasks()
        if kind != "conclude":  # 结论不进话题上下文，避免下一轮被自己的汇总带偏
            group.setdefault("history", []).append(
                {"message": message, "mode": mode, "task_id": task["id"],
                 "at": task["created_at"],
                 "replies": [{"label": r.get("label"),
                               "reply": (r.get("reply") or "")[:2000]}
                              for r in task["replies"]
                              if r.get("status") == "done"]})
            group["history"] = group["history"][-50:]
            groups = load_groups()
            for i, g in enumerate(groups):
                if g.get("id") == group.get("id"):
                    groups[i] = group
            save_groups(groups)

    asyncio.create_task(run())
    return task
