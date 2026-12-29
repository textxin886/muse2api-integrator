#!/usr/bin/env python3
"""muse2api 媒体技能 CLI：查额度 / 对话 / 生图 / 生视频。纯标准库。

配置（环境变量）：
  MUSE2API_BASE  服务地址，默认 http://127.0.0.1:18610
  MUSE2API_KEY   管理/API 密钥，必填（勿写入代码或外传）
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get("MUSE2API_BASE", "http://127.0.0.1:18610").rstrip("/")
KEY = os.environ.get("MUSE2API_KEY", "")


def req(method, path, body=None, timeout=120):
    if not KEY:
        sys.exit("错误：未设置环境变量 MUSE2API_KEY")
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method, headers={
        "Authorization": f"Bearer {KEY}",
        "Content-Type": "application/json",
    })
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:500]
        sys.exit(f"HTTP {e.code} {path}: {detail}")
    except urllib.error.URLError as e:
        sys.exit(f"连接失败 {BASE}{path}: {e.reason}")


def download(url, out):
    r = urllib.request.Request(url, headers={"Authorization": f"Bearer {KEY}"})
    with urllib.request.urlopen(r, timeout=300) as resp, open(out, "wb") as f:
        while True:
            chunk = resp.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    return os.path.getsize(out)


def cmd_quota(_args):
    data = req("GET", "/admin/accounts")
    accounts = data if isinstance(data, list) else data.get("accounts", [])
    usable = 0
    rows = []
    for a in accounts:
        q = a.get("quota") or {}
        ok = bool(a.get("enabled")) and a.get("ok") is not False
        usable += 1 if ok else 0
        rows.append({
            "label": a.get("label"),
            "enabled": a.get("enabled"),
            "ok": a.get("ok"),
            "plan": q.get("plan"),
            "weekly_used_pct": q.get("weekly_used_pct"),
            "weekly_reset": q.get("weekly_reset"),
            "extra_left": q.get("extra_left"),
            "extra_used_pct": q.get("extra_used_pct"),
            "extra_expires": q.get("extra_expires"),
            "video_24h_count": a.get("video_24h_count"),
            "video_cooldown_until": a.get("video_cooldown_until"),
        })
    print(json.dumps({"accounts_total": len(accounts), "accounts_usable": usable,
                      "accounts": rows}, ensure_ascii=False, indent=2))


def cmd_chat(args):
    data = req("POST", "/v1/chat/completions", {
        "model": "muse-spark",
        "messages": [{"role": "user", "content": args.prompt}],
        "stream": False,
    }, timeout=600)
    print(data["choices"][0]["message"]["content"])


def cmd_image(args):
    body = {"model": "muse-image", "prompt": args.prompt, "response_format": "url"}
    if args.size:
        body["size"] = args.size
    data = req("POST", "/v1/images/generations", body, timeout=900)
    url = data["data"][0]["url"]
    if args.out:
        size = download(url, args.out)
        print(json.dumps({"url": url, "saved": args.out, "bytes": size}, ensure_ascii=False))
    else:
        print(url)


def cmd_video(args):
    body = {"model": "muse-video-2.0", "prompt": args.prompt,
            "duration": args.duration, "aspect_ratio": args.ratio}
    task = req("POST", "/v1/videos", body, timeout=300)
    tid = task["id"]
    print(f"任务 {tid} 已创建，轮询中…", file=sys.stderr)
    deadline = time.time() + args.timeout
    while time.time() < deadline:
        time.sleep(10)
        st = req("GET", f"/v1/videos/{tid}", timeout=60)
        status = st.get("status")
        print(f"  {status} {st.get('progress', '')}%", file=sys.stderr)
        if status == "succeeded":
            url = (st.get("result") or {}).get("url") or f"{BASE}/v1/videos/{tid}/content"
            if args.out:
                size = download(url, args.out)
                print(json.dumps({"url": url, "saved": args.out, "bytes": size},
                                 ensure_ascii=False))
            else:
                print(url)
            return
        if status in ("failed", "error", "cancelled"):
            sys.exit(f"视频生成失败: {json.dumps(st, ensure_ascii=False)[:500]}")
    sys.exit(f"轮询超时（{args.timeout}s），任务 {tid} 可稍后用 GET /v1/videos/{tid} 查询")


def main():
    p = argparse.ArgumentParser(description="muse2api 媒体技能：额度/对话/生图/生视频")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("quota", help="查账号池额度汇总").set_defaults(fn=cmd_quota)
    c = sub.add_parser("chat", help="对话")
    c.add_argument("prompt")
    c.set_defaults(fn=cmd_chat)
    i = sub.add_parser("image", help="文生图")
    i.add_argument("prompt")
    i.add_argument("--size", default=None, help="画幅，如 16:9 / 9:16 / 1:1")
    i.add_argument("--out", default=None, help="下载保存到文件")
    i.set_defaults(fn=cmd_image)
    v = sub.add_parser("video", help="文生视频（创建任务并轮询下载）")
    v.add_argument("prompt")
    v.add_argument("--duration", type=int, default=10, help="秒，4-30，超出自动收紧")
    v.add_argument("--ratio", default="16:9", help="21:9/16:9/4:3/1:1/3:4/9:16")
    v.add_argument("--out", default=None, help="下载保存到文件")
    v.add_argument("--timeout", type=int, default=1200, help="轮询超时秒数")
    v.set_defaults(fn=cmd_video)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
