#!/usr/bin/env python3
"""muse2834 旁聊批量清理：先清单后删。

参考 nikships/muse-cli 网关协议（sessions.list / session.delete，Noise WS）。
依赖 muse-cli 包（pip install muse-cli），本脚本只做三件事：
  1. 从 muse2api 的 data/accounts.json 读指定账号 cookie 与其 S5 代理；
  2. 给 muse_cli.gateway 的 HTTPS 与 WebSocket 两层注入该账号代理
     （muse-cli 本身不支持代理配置，服务器直连 muse.ai 出不去）；
  3. --list 只读出清单存 JSON；--delete 串行限速删旁聊。

安全规则（硬编码，不可绕过）：
  - 默认只删 is_thread=true、is_primary 不为 true、且 updated_at 超过 7 天
    未更新的会话（主人 2026-12-29 定：7 天内有用的旁聊保留）；
  - --all 忽略 7 天规则，即时删全部旁聊（仍只删 is_thread 且非 primary，
    须主人明确要求时才用，如演示/测试号清理）；
  - --delete 必须显式加 --yes，且默认先重新 list 再删；
  - 凭据（cookie/代理密码）只在内存里用，不打印、不写文件。
"""
import argparse
import json
import os
import sys
import time
from urllib.parse import quote, urlsplit

DEFAULT_ACCOUNTS = "/www/wwwroot/muse2api/data/accounts.json"
DEFAULT_LABEL = "muse2834"
DEFAULT_OUT = "/www/wwwroot/muse2api/data/cleanup-list.json"
STALE_DAYS = 7


def load_account(path, label):
    with open(path, encoding="utf-8") as fh:
        accounts = json.load(fh)
    if isinstance(accounts, dict):
        accounts = accounts.get("accounts", [])
    for acc in accounts:
        if acc.get("label") == label:
            return acc
    raise SystemExit(f"accounts.json 里没有标签为 {label} 的账号")


def proxy_url(acc):
    """把 muse2api 的 proxy {server, username, password} 拼成 curl 代理 URL。"""
    proxy = acc.get("proxy") or {}
    server = proxy.get("server")
    if not server:
        return None
    parsed = urlsplit(server)
    auth = ""
    if proxy.get("username") or proxy.get("password"):
        auth = (quote(proxy.get("username", ""), safe="") + ":"
                + quote(proxy.get("password", ""), safe="") + "@")
    return f"{parsed.scheme}://{auth}{parsed.netloc}"


def connect(acc):
    try:
        from muse_cli import gateway as gw_mod
    except ImportError:
        raise SystemExit("缺 muse-cli 包：先 pip install muse-cli（建议装进独立 venv）")

    url = proxy_url(acc)
    if url:
        # HTTPS 层：给 curl_cffi 的 post/get 注入 proxies
        orig_post, orig_get = gw_mod.rq.post, gw_mod.rq.get

        def post(*a, **kw):
            kw.setdefault("proxies", {"http": url, "https": url})
            return orig_post(*a, **kw)

        def get(*a, **kw):
            kw.setdefault("proxies", {"http": url, "https": url})
            return orig_get(*a, **kw)

        gw_mod.rq.post, gw_mod.rq.get = post, get

        # WebSocket 层：connect_websocket 加 CurlOpt.PROXY
        orig_connect_ws = gw_mod.connect_websocket

        def connect_ws(ws_url, timeout, curl_options=None):
            opts = dict(curl_options or {})
            opts[gw_mod.CurlOpt.PROXY] = url
            return orig_connect_ws(ws_url, timeout, opts)

        gw_mod.connect_websocket = connect_ws

    cookies = "; ".join(f"{k}={v}" for k, v in (acc.get("cookies") or {}).items())
    if "hatch_sess=" not in cookies:
        raise SystemExit("账号 cookie 里没有 hatch_sess，会话可能已失效")
    return gw_mod.Gateway(cookies)


def summarize(sessions, all_threads=False):
    rows = []
    for s in sessions:
        rows.append({
            "session_id": s.get("session_id"),
            "title": s.get("title"),
            "is_thread": bool(s.get("is_thread")),
            "is_primary": bool(s.get("is_primary")),
            "pinned": bool(s.get("pinned")),
            "archived": bool(s.get("archived")),
            "created_at_ms": s.get("created_at_ms"),
            "updated_at_ms": s.get("updated_at_ms"),
            "unread_count": s.get("unread_count"),
        })
    rows.sort(key=lambda r: r.get("updated_at_ms") or 0, reverse=True)
    now_ms = int(time.time() * 1000)
    stale_before = now_ms - STALE_DAYS * 86400 * 1000
    for r in rows:
        r["deletable"] = bool(
            r["is_thread"] and not r["is_primary"]
            and (all_threads
                 or (r.get("updated_at_ms") or 0) < stale_before))
    threads = [r for r in rows if r["deletable"]]
    recent_threads = [r for r in rows
                      if r["is_thread"] and not r["is_primary"] and not r["deletable"]]
    primary = [r for r in rows if r["is_primary"]]
    return rows, threads, primary, recent_threads


def cmd_list(args):
    acc = load_account(args.accounts, args.label)
    gw = connect(acc)
    try:
        d = gw.call_json("sessions.list")
    finally:
        gw.close()
    rows, threads, primary, recent = summarize(d.get("sessions", []))
    payload = {
        "label": args.label,
        "listed_at": int(time.time()),
        "rule": f"is_thread 且非 primary 且 updated_at 超过 {STALE_DAYS} 天未更新",
        "total": len(rows),
        "thread_count": len(threads) + len(recent),
        "deletable_count": len(threads),
        "recent_thread_count": len(recent),
        "primary": primary,
        "sessions": rows,
    }
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=1)
        os.chmod(args.out, 0o600)
    print(f"总数 {len(rows)}，旁聊 {len(threads) + len(recent)}"
          f"（超过{STALE_DAYS}天未更新可删 {len(threads)}，"
          f"{STALE_DAYS}天内保留 {len(recent)}），主对话 {len(primary)}")
    for r in primary:
        print(f"[主对话] {r['title']!r} id={r['session_id']}")
    print(f"可删旁聊前20（按最近更新）：")
    for r in threads[:20]:
        ts = time.strftime("%Y-%m-%d %H:%M",
                           time.localtime((r["updated_at_ms"] or 0) / 1000))
        print(f"  最后更新 {ts} {r['title']!r}")
    if recent:
        print(f"{STALE_DAYS}天内旁聊（保留）前5：")
        for r in recent[:5]:
            ts = time.strftime("%Y-%m-%d %H:%M",
                               time.localtime((r["updated_at_ms"] or 0) / 1000))
            print(f"  最后更新 {ts} {r['title']!r}")
    if args.out:
        print(f"清单已存 {args.out}")
    return payload


def cmd_delete(args):
    if not args.yes:
        raise SystemExit("--delete 必须加 --yes（主人确认清单后再跑）")
    acc = load_account(args.accounts, args.label)
    gw = connect(acc)
    try:
        d = gw.call_json("sessions.list")
        _, threads, _, _ = summarize(d.get("sessions", []),
                                     all_threads=args.all)
        if args.limit:
            threads = threads[:args.limit]
        print(f"待删旁聊 {len(threads)} 个，串行限速 {args.delay}s/个")
        ok = fail = 0
        for i, r in enumerate(threads, 1):
            try:
                gw.call_json("session.delete", body={
                    "method": "/api/session/delete",
                    "session_id": r["session_id"],
                })
                ok += 1
                print(f"[{i}/{len(threads)}] 已删 {r['title']!r}")
            except Exception as exc:  # noqa: BLE001 - 逐个报告不中断
                fail += 1
                print(f"[{i}/{len(threads)}] 失败 {r['title']!r}: {exc}")
            if i < len(threads):
                time.sleep(args.delay)
        print(f"完成：成功 {ok}，失败 {fail}")
        d = gw.call_json("sessions.list")
        rows, left, primary, recent = summarize(
            d.get("sessions", []), all_threads=args.all)
        print(f"删后验证：总数 {len(rows)}，主对话 {len(primary)}，"
              f"剩余旁聊 {len(left) + len(recent)}")
    finally:
        gw.close()


def main():
    p = argparse.ArgumentParser(description="muse2api 账号旁聊批量清理（先清单后删）")
    p.add_argument("--accounts", default=DEFAULT_ACCOUNTS)
    p.add_argument("--label", default=DEFAULT_LABEL)
    p.add_argument("--out", default=DEFAULT_OUT, help="--list 清单输出路径")
    p.add_argument("--delay", type=float, default=2.0, help="删除间隔秒数")
    p.add_argument("--limit", type=int, default=0, help="--delete 最多删几个（0=全部）")
    p.add_argument("--yes", action="store_true", help="--delete 的确认开关")
    p.add_argument("--all", action="store_true",
                   help="忽略7天规则，即时删全部旁聊（仍只删 is_thread 且非 primary）")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--list", action="store_true", help="只读出清单，不删")
    g.add_argument("--delete", action="store_true", help="删旁聊（需 --yes）")
    args = p.parse_args()
    if args.list:
        cmd_list(args)
    else:
        cmd_delete(args)


if __name__ == "__main__":
    main()
