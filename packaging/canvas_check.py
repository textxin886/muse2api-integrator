#!/usr/bin/env python3
"""专业画布可用性检测（运维/CI 用，也是 shell 降级判定的参考实现）。

判定：Node>=22 可用（顺序 CANVAS_PRO_NODE > runtime/node > PATH）
且 vendor 入口存在 => available=true，shell 拉起新画布；
否则 available=false 并给出 reason，shell 降级旧画布（不报错、不白屏）。

用法：
  python packaging/canvas_check.py [--root <包根目录>] [--smoke] [--port 17399]
  --smoke  真起一次画布服务（临时数据目录、只绑 127.0.0.1）探 /health 后关掉。
           注意：画布启动会写 ~/.infinite-canvas/canvas-mcp.json（其自身行为）。
输出 JSON，available=false 时退出码 1（--smoke 失败退出码 2）。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from install_canvas import ENTRY_REL, find_node, host_platform  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def check(root: Path, platform: str | None = None) -> dict:
    platform = platform or host_platform()
    entry = root / ENTRY_REL
    node, why = find_node(root, platform)
    reasons = []
    if node is None:
        reasons.append(why + "；装 Node>=22 或跑 packaging/install_canvas.py 内嵌运行时")
    if not entry.exists():
        reasons.append(f"vendor 缺失: {entry}；跑 packaging/install_canvas.py 安装")
    return {
        "available": node is not None and entry.exists(),
        "platform": platform,
        "node": str(node) if node else None,
        "node_detail": why,
        "entry": str(entry),
        "data_dir": str(root / "data" / "canvas-pro"),
        "fallback": "old-canvas",
        "reason": "；".join(reasons) if reasons else "ok",
    }


def smoke(root: Path, info: dict, port: int) -> dict:
    with tempfile.TemporaryDirectory(prefix="canvas-smoke-") as td:
        proc = subprocess.Popen(
            [info["node"], info["entry"], "serve",
             "--data-dir", td, "--port", str(port)],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            deadline = time.time() + 20
            while time.time() < deadline:
                if proc.poll() is not None:
                    out = proc.stdout.read() if proc.stdout else ""
                    return {"smoke": False, "error": f"画布进程提前退出: {out[-500:]}"}
                try:
                    with urllib.request.urlopen(
                            f"http://127.0.0.1:{port}/health", timeout=2) as r:
                        body = r.read().decode("utf-8", "replace")
                    return {"smoke": True, "health": json.loads(body)}
                except Exception:
                    time.sleep(0.5)
            return {"smoke": False, "error": "20 秒内 /health 无响应"}
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


def main():
    ap = argparse.ArgumentParser(description="专业画布可用性检测")
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent))
    ap.add_argument("--platform", choices=["windows", "linux"], default=None)
    ap.add_argument("--smoke", action="store_true", help="真起服务探 /health")
    ap.add_argument("--port", type=int, default=17399)
    a = ap.parse_args()
    root = Path(a.root)
    info = check(root, a.platform)
    if a.smoke and info["available"]:
        info.update(smoke(root, info, a.port))
    print(json.dumps(info, ensure_ascii=False, indent=2))
    if not info["available"]:
        sys.exit(1)
    if a.smoke and not info.get("smoke"):
        sys.exit(2)


if __name__ == "__main__":
    main()
