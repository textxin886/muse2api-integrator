#!/usr/bin/env python3
"""秋叶式绿色包启动器（Win/Linux 同一份逻辑）。

定版要求：所有环境依赖都在项目目录内，不占 C 盘/其他盘，不写系统环境变量。
- HOME / XDG_* / TEMP / pip 缓存全部指向包内 data/home、tmp/
- Python 用包内 runtime/python，Chromium 探测系统或包内 runtime/chromium
- 内核不带本体：首次运行按 kernels/upstream-muse2api/kernel.json 下载到 upstream/
- 数据 data/、配置 .env 在包内，删文件夹即卸载干净
用法：python launcher/launcher.py [--no-browser] [--port 18610]
"""
from __future__ import annotations

import argparse
import os
import secrets
import shutil
import signal
import json
import subprocess
import threading
import sys
import time
import urllib.request
import webbrowser
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IS_WIN = os.name == "nt"


def portable_env() -> dict:
    env = dict(os.environ)
    home = ROOT / "data" / "home"
    tmp = ROOT / "tmp"
    for d in (home, tmp, ROOT / "logs", ROOT / "data"):
        d.mkdir(parents=True, exist_ok=True)
    env.update({
        "HOME": str(home),
        "USERPROFILE": str(home),
        "APPDATA": str(home / "AppData" / "Roaming"),
        "LOCALAPPDATA": str(home / "AppData" / "Local"),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
        "TEMP": str(tmp), "TMP": str(tmp), "TMPDIR": str(tmp),
        "PIP_CACHE_DIR": str(home / ".cache" / "pip"),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONNOUSERSITE": "1",
    })
    return env


def python_exe() -> Path:
    cands = [ROOT / "runtime" / "python" / ("python.exe" if IS_WIN else "bin/python3"),
             ROOT / "runtime" / "python" / "bin" / "python"]
    for c in cands:
        if c.exists():
            return c
    return Path(sys.executable)  # 开发模式兜底：系统 python


def ensure_env_file() -> dict:
    """首次运行生成 .env 与管理密钥（只存包内，不回显完整密钥到日志文件外）。"""
    p = ROOT / ".env"
    vals = {}
    if p.exists():
        for line in p.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                vals[k.strip()] = v.strip()
    if not vals.get("MUSE2API_KEY"):
        vals["MUSE2API_KEY"] = "m2a_" + secrets.token_urlsafe(24)
        vals.setdefault("MUSE2API_HOST", "127.0.0.1")
        vals.setdefault("MUSE2API_PORT", "18611")
        vals.setdefault("MUSE2API_CONCURRENCY", "1")
        p.write_text("".join(f"{k}={v}\n" for k, v in vals.items()), encoding="utf-8")
        print("=" * 60)
        print("[launcher] 首次运行：已生成管理密钥并写入 .env")
        print(f"[launcher] 管理密钥（登录器 API Key / 客户端密钥都填它）: {vals['MUSE2API_KEY']}")
        print("[launcher] 工作台地址: http://127.0.0.1:18610")
        print("[launcher] 密钥也可在 .env 的 MUSE2API_KEY 查看，请妥善保管")
        print("=" * 60)
    return vals


def ensure_kernel(env: dict) -> bool:
    """upstream 内核本体不随包分发，首次运行下载。"""
    up = ROOT / "upstream"
    if (up / "app.py").exists():
        return True
    print("[launcher] 未检测到 upstream 内核，首次运行下载中…")
    git = shutil.which("git")
    if git:
        r = subprocess.run([git, "clone", "--depth", "1",
                            "https://github.com/czg86389-hub/muse2api.git", str(up)],
                           env=env)
        if r.returncode == 0 and (up / "app.py").exists():
            return True
        shutil.rmtree(up, ignore_errors=True)
    # 无 git：下载 zip 解压（codeload）
    try:
        zpath = ROOT / "tmp" / "upstream.zip"
        urllib.request.urlretrieve(
            "https://codeload.github.com/czg86389-hub/muse2api/zip/refs/heads/main", zpath)
        with zipfile.ZipFile(zpath) as z:
            z.extractall(ROOT / "tmp" / "upstream-extract")
        src = next((ROOT / "tmp" / "upstream-extract").iterdir())
        shutil.move(str(src), str(up))
        return (up / "app.py").exists()
    except Exception as e:  # noqa: BLE001
        print(f"[launcher] 内核下载失败：{e}\n请联网重试，或手动把 muse2api 仓库放到 upstream/ 目录。")
        return False


def wait_health(url: str, timeout: int = 60) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            urllib.request.urlopen(url, timeout=2)
            return True
        except Exception:  # noqa: BLE001
            time.sleep(1)
    return False


def check_update_async():
    """启动时后台检测本体新版，不阻塞启动。"""
    def run():
        try:
            cur = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
            req = urllib.request.Request(
                "https://api.github.com/repos/textxin886/muse2api-integrator/releases/latest",
                headers={"Accept": "application/vnd.github+json",
                         "User-Agent": "muse2api-integrator"})
            with urllib.request.urlopen(req, timeout=8) as r:
                j = json.load(r)
            latest = (j.get("tag_name") or "").lstrip("v")
            vt = lambda v: tuple(int(x) if x.isdigit() else 0 for x in v.split(".")[:3])
            if latest and vt(latest) > vt(cur):
                print(f"\n[launcher] ★ 本体有新版本 v{latest}（当前 v{cur}）")
                print(f"[launcher] 下载: {j.get('html_url')}")
                for a in j.get("assets", []):
                    print(f"[launcher]   {a.get('name')}: {a.get('browser_download_url')}")
            else:
                print(f"[launcher] 本体 v{cur} 已是最新")
        except Exception:
            pass  # 无网/无 Release 静默
    threading.Thread(target=run, daemon=True).start()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--port", type=int, default=18610)
    args = ap.parse_args()

    env = portable_env()
    check_update_async()
    vals = ensure_env_file()
    if not ensure_kernel(env):
        return 1
    py = str(python_exe())
    env.update({
        "MUSE2API_HOST": "127.0.0.1", "MUSE2API_PORT": "18611",
        "MUSE2API_KEY": vals["MUSE2API_KEY"],
        "MUSE2API_HOME": str(ROOT / "data"),
        "UPSTREAM_BASE_URL": "http://127.0.0.1:18611",
        "UPSTREAM_API_KEY": vals["MUSE2API_KEY"],
    })
    # upstream 读同目录 .env：软链/复制到 upstream/.env（gitignore 忽略，不冲突更新）
    up_env = ROOT / "upstream" / ".env"
    if not up_env.exists():
        try:
            up_env.symlink_to(ROOT / ".env")
        except OSError:
            shutil.copyfile(ROOT / ".env", up_env)

    logs = ROOT / "logs"
    up_log = open(logs / "upstream.log", "ab")
    up = subprocess.Popen([py, "-m", "uvicorn", "app:app", "--host", "127.0.0.1",
                           "--port", "18611"], cwd=ROOT / "upstream", env=env,
                          stdout=up_log, stderr=subprocess.STDOUT)
    print("[launcher] upstream 启动中 (127.0.0.1:18611)…")
    wait_health("http://127.0.0.1:18611/healthz", 60)

    shell = subprocess.Popen([py, "-m", "uvicorn", "api.main:app", "--host", "127.0.0.1",
                              "--port", str(args.port)], cwd=ROOT / "shell", env=env)
    url = f"http://127.0.0.1:{args.port}/"
    if wait_health(url + "api/health", 60):
        print(f"[launcher] 工作台已就绪：{url}（Ctrl+C 退出）")
        print("[launcher] 管理密钥在 .env 的 MUSE2API_KEY（登录器/客户端填它）")
        if not args.no_browser:
            webbrowser.open(url)
    else:
        print("[launcher] shell 未在 60 秒内就绪，请看上方日志")

    def stop(*_):
        for p in (shell, up):
            if p.poll() is None:
                p.terminate()
    signal.signal(signal.SIGINT, stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, stop)
    try:
        shell.wait()
    finally:
        stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
