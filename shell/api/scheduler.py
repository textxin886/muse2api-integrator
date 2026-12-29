"""账号调度：额度结构化返回 + 退让冷却 + 多号（100 号）轮转。

对照叠号的视频冷却形态（daily/weekly/region 分类、标记冷却、自动切
备用号重发、冷却只影响视频不影响聊天生图），自研实现：
- classify_quota：中英文额度文案 → 结构化 {kind, scope, label}
- mark_cooldown：指数退让（周额度优先到 weekly_reset_at），落盘账号记录
- candidates：跳过冷却号，按额度余量/成功率/最近使用排序轮转
- run_with_fallback：额度失败自动冷却并换下一个号重试，成功清冷却；
  全部失败抛 QuotaExhausted，detail 结构化（哪个号/什么额度/多久恢复）
- 并发上限：全局信号量（默认 8，可用环境变量 SCHED_MAX_CONCURRENT 调），
  每号独立 session 由协议内核按 account_id 隔离，不串号。
"""
from __future__ import annotations

import asyncio
import itertools
import math
import threading
import os
import time
from datetime import datetime

# 冷却基数（秒）：周额度最长，地区次之，日额度，通用最短
_RR = itertools.count()
_RR_LOCK = threading.Lock()
_BASE = {"video_weekly": 24 * 3600, "region": 24 * 3600,
         "video_daily": 6 * 3600, "video_limit": 3600,
         "image_limit": 3600, "weekly": 24 * 3600, "limit": 1800}
_CAP = {"video_weekly": 7 * 86400, "weekly": 7 * 86400}
_LABEL = {"video_weekly": "视频周额度已用完",
          "video_daily": "视频日额度已用完",
          "video_limit": "视频生成额度已达上限",
          "image_limit": "图片生成额度已达上限",
          "weekly": "周额度已用完",
          "region": "当前地区不支持该媒体生成",
          "limit": "额度已达上限"}


def classify_quota(text: str) -> dict | None:
    """额度文案（中英文）→ 结构化分类；不是额度问题返回 None。"""
    t = text or ""
    low = t.lower()
    if any(k in low for k in ("not available in your region",
                              "not available in your country")) \
            or any(k in t for k in ("该地区暂不支持", "所在地区不支持",
                                    "地区不支持")):
        kind = "region"
    elif any(k in low for k in ("video_weekly_budget_exhausted",
                                "media_weekly_budget_exhausted",
                                "weekly video generation limit",
                                "reached your weekly video")) \
            or ("视频" in t and any(k in t for k in
                                    ("近 7 天", "近7天", "周额度",
                                     "本周", "7 天的额度", "7天的额度"))):
        kind = "video_weekly"
    elif any(k in low for k in ("video_daily_budget_exhausted",
                                "media_daily_budget_exhausted",
                                "daily video generation limit",
                                "reached your daily video")) \
            or ("视频" in t and any(k in t for k in
                                    ("今日额度", "日额度", "今天的额度"))):
        kind = "video_daily"
    elif ("video" in low and "limit" in low and any(
            k in low for k in ("reached", "exhaust", "exceed", "used up"))) \
            or ("视频" in t and "额度" in t and any(
                k in t for k in ("上限", "用完", "耗尽", "限制", "不足"))):
        kind = "video_limit"
    elif ("图片" in t or "生图" in t) and "额度" in t and any(
            k in t for k in ("上限", "用完", "耗尽", "限制", "不足")):
        kind = "image_limit"
    elif "周额度" in t and any(k in t for k in ("用完", "耗尽", "上限")):
        kind = "weekly"
    elif "额度" in t and any(k in t for k in ("上限", "用完", "耗尽")) \
            and any(k in t for k in ("生成", "限制")):
        kind = "limit"
    else:
        return None
    scope = ("video" if kind.startswith("video")
             else "image" if kind == "image_limit" else "all")
    return {"kind": kind, "scope": scope, "label": _LABEL[kind]}


def cooldown_seconds(kind: str, streak: int) -> int:
    """指数退让：第 streak 次（从 1 起）= 基数 * 2^(streak-1)，封顶。"""
    base = _BASE.get(kind, 1800)
    cap = _CAP.get(kind, 24 * 3600)
    return int(min(cap, base * (2 ** max(0, streak - 1))))


def fmt_left(secs: float) -> str:
    secs = max(0, int(secs))
    if secs >= 86400:
        return f"{secs // 86400} 天 {(secs % 86400) // 3600} 小时"
    if secs >= 3600:
        return f"{secs // 3600} 小时 {(secs % 3600) // 60} 分"
    if secs >= 60:
        return f"{secs // 60} 分钟"
    return f"{secs} 秒"


def fmt_until(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime("%m-%d %H:%M")


class QuotaExhausted(RuntimeError):
    """全部候选号额度失败/冷却中。detail 给前端结构化显示。"""

    def __init__(self, detail: dict):
        self.detail = detail
        super().__init__(detail.get("message") or "账号额度已用完")


def _cooling(a: dict, scope: str, now: float) -> float:
    """该号在 scope 下冷却到期时间（0=未冷却）。视频冷却只挡视频。"""
    until = 0.0
    if scope in ("video", "all"):
        until = max(until, float(a.get("video_cooldown_until") or 0))
    if scope in ("image", "all"):
        until = max(until, float(a.get("image_cooldown_until") or 0))
    until = max(until, float(a.get("quota_cooldown_until") or 0))
    return until if until > now else 0.0


def quota_score(a: dict) -> float:
    q = a.get("quota") or {}
    score = 0.0
    pct = q.get("weekly_used_pct")
    if isinstance(pct, (int, float)):
        score += max(0.0, 100.0 - float(pct))
    else:
        score += 50.0          # 没刷过额度的号给中位分，不沉底
    extra = q.get("extra_balance")
    if isinstance(extra, (int, float)) and extra > 0:
        score += math.log10(extra + 1) * 20
    ok_n = int(a.get("gen_ok") or 0)
    fail_n = int(a.get("gen_fail") or 0)
    if ok_n + fail_n >= 3:
        score += (ok_n / (ok_n + fail_n) - 0.5) * 40   # 成功率 ±20
    return score


def candidates(accounts: list[dict], scope: str = "video",
               now: float | None = None) -> list[dict]:
    """可用号排序：未冷却 → 额度分高 → 久未用优先（轮转摊匀 100 号）。"""
    now = time.time() if now is None else now
    usable = [a for a in accounts
              if a.get("enabled", True) is not False
              and a.get("ok") is not False
              and not _cooling(a, scope, now)]
    usable.sort(key=lambda a: (-quota_score(a),
                               float(a.get("last_used") or 0)))
    # 同分档内轮转摊匀：100 号额度相近时不总打第一个
    if len(usable) > 1:
        top = quota_score(usable[0])
        tier = [a for a in usable if quota_score(a) >= top - 5]
        if len(tier) > 1:
            with _RR_LOCK:
                start = next(_RR) % len(tier)
            usable = tier[start:] + tier[:start] + usable[len(tier):]
    return usable


def cooling_accounts(accounts: list[dict], scope: str = "video",
                     now: float | None = None) -> list[dict]:
    now = time.time() if now is None else now
    out = []
    for a in accounts:
        until = _cooling(a, scope, now)
        if until:
            out.append({"id": a.get("id"),
                        "label": a.get("label") or a.get("id"),
                        "cooldown_until": int(until),
                        "cooldown_left_s": int(until - now),
                        "reason": a.get("video_cooldown_reason")
                        or a.get("quota_cooldown_reason") or ""})
    out.sort(key=lambda x: x["cooldown_until"])
    return out


def mark_cooldown(pool, account: dict, cls: dict,
                  now: float | None = None) -> dict:
    """额度失败落盘冷却（指数退让）。周额度优先冷却到重置时间。"""
    now = time.time() if now is None else now
    aid = account.get("id")
    scope = cls["scope"]
    streak_field = ("video_quota_streak" if scope == "video"
                    else "quota_streak")
    streak = int(account.get(streak_field) or 0) + 1
    secs = cooldown_seconds(cls["kind"], streak)
    until = now + secs
    reset_at = (account.get("quota") or {}).get("weekly_reset_at")
    if cls["kind"] in ("video_weekly", "weekly") \
            and isinstance(reset_at, (int, float)) and reset_at > now:
        until = max(until, float(reset_at))
    patch = {streak_field: streak, "gen_fail": int(account.get("gen_fail") or 0) + 1,
             "last_used": int(now)}
    if scope == "video":
        patch.update(video_cooldown_until=int(until),
                     video_cooldown_reason=cls["label"],
                     video_cooldown_kind=cls["kind"])
    elif scope == "image":
        patch.update(image_cooldown_until=int(until),
                     image_cooldown_reason=cls["label"])
    else:
        patch.update(quota_cooldown_until=int(until),
                     quota_cooldown_reason=cls["label"])
    try:
        pool.update_account(aid, patch)
    except Exception:
        pass
    return {"id": aid, "label": account.get("label") or aid,
            "quota_kind": cls["kind"], "quota_label": cls["label"],
            "scope": scope, "streak": streak,
            "cooldown_until": int(until),
            "cooldown_left_s": int(until - now),
            "reset_at": int(reset_at) if isinstance(reset_at, (int, float))
            else None}


def mark_success(pool, account: dict, now: float | None = None) -> None:
    """成功清冷却 streak + 记成功率/最近使用。"""
    now = time.time() if now is None else now
    try:
        pool.update_account(account.get("id"), {
            "video_quota_streak": 0, "quota_streak": 0,
            "gen_ok": int(account.get("gen_ok") or 0) + 1,
            "last_used": int(now)})
    except Exception:
        pass


def mark_failure(pool, account: dict, now: float | None = None) -> None:
    now = time.time() if now is None else now
    try:
        pool.update_account(account.get("id"), {
            "gen_fail": int(account.get("gen_fail") or 0) + 1,
            "last_used": int(now)})
    except Exception:
        pass


_SEM: asyncio.Semaphore | None = None


def _semaphore() -> asyncio.Semaphore:
    global _SEM
    if _SEM is None:
        try:
            n = int(os.environ.get("SCHED_MAX_CONCURRENT") or 8)
        except ValueError:
            n = 8
        _SEM = asyncio.Semaphore(max(1, min(32, n)))
    return _SEM


async def run_with_fallback(pool, scope: str, fn, *,
                            max_tries: int = 5,
                            pinned_id: str | None = None,
                            pinned_account: dict | None = None):
    """按调度顺序逐号尝试 fn(account)。

    - 额度失败：标记冷却（指数退让）→ 自动换下一个号
    - 其他失败：记失败率 → 换下一个号（最多 max_tries 个）
    - pinned_id：私聊指定号时只用该号（不换号串上下文），
      但额度失败仍标记冷却并结构化返回
    - 全部失败：额度类抛 QuotaExhausted（detail 结构化），
      其他抛最后一个错误
    返回 (result, account)。
    """
    accounts = pool.list_accounts()
    if pinned_id:
        cands = [a for a in accounts if a.get("id") == pinned_id]
        if not cands and pinned_account:
            cands = [pinned_account]
        if not cands:
            raise RuntimeError("指定账号不存在")
    else:
        cands = candidates(accounts, scope)
    tried: list[dict] = []
    last_err: Exception | None = None
    if not cands:
        cooling = cooling_accounts(accounts, scope)
        if cooling:
            soon = cooling[0]
            raise QuotaExhausted({
                "code": "all_cooling", "scope": scope,
                "message": (f"全部 {len(cooling)} 个账号都在冷却中，"
                            f"最早恢复：{soon['label']}，"
                            f"{fmt_until(soon['cooldown_until'])}"
                            f"（约 {fmt_left(soon['cooldown_left_s'])}后）"),
                "cooling": cooling, "tried": []})
        raise RuntimeError("没有可用账号（账号池为空或全部停用/异常）")
    async with _semaphore():
        for account in cands[:max_tries]:
            try:
                result = fn(account)
                if asyncio.iscoroutine(result):
                    result = await result
                mark_success(pool, account)
                if isinstance(result, dict):
                    result = {**result,
                              "account_id": account.get("id"),
                              "account_label": account.get("label")
                              or account.get("id"),
                              "tried_accounts": [t["label"] for t in tried]}
                return result, account
            except Exception as e:
                last_err = e
                cls = classify_quota(str(e))
                if cls:
                    info = mark_cooldown(pool, account, cls)
                    tried.append(info)
                    continue
                mark_failure(pool, account)
                tried.append({"id": account.get("id"),
                              "label": account.get("label")
                              or account.get("id"),
                              "error": str(e)[:200]})
                if pinned_id:
                    raise
    quota_tried = [t for t in tried if t.get("quota_kind")]
    if quota_tried and len(quota_tried) == len(tried):
        soon = min(quota_tried, key=lambda t: t["cooldown_until"])
        names = "、".join(t["label"] for t in quota_tried)
        raise QuotaExhausted({
            "code": "quota_exhausted", "scope": scope,
            "message": (f"{soon['quota_label']}：已自动切换 "
                        f"{len(quota_tried)} 个账号（{names}）均额度不足，"
                        f"已标记冷却。最早恢复：{soon['label']}，"
                        f"{fmt_until(soon['cooldown_until'])}"
                        f"（约 {fmt_left(soon['cooldown_left_s'])}后）。"
                        f"可换 Agnes 通道或等额度恢复"),
            "tried": tried,
            "soonest": soon})
    if last_err is not None:
        raise last_err
    raise RuntimeError("生成失败")
