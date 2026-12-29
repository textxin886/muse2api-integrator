#!/usr/bin/env python3
"""绿色包启动器（Win/Linux 同一份逻辑）。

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


def apply_pending_exe() -> None:
    """一键更新留下的 <名字>.exe.new 在启动时换上。

    运行中的 exe 不能直接覆盖，但 Windows 允许改名运行中的 exe：
    先把旧 exe 改名 .old，再把 .new 改成正式名，.old 下次启动清理。
    上号器若正开着改名也成立；失败就留着 .new 下次再试，不阻塞启动。
    """
    for old in ROOT.glob("*.exe.old"):
        try:
            old.unlink()
        except OSError:
            pass  # 还在运行，下次再清
    for new in ROOT.glob("*.exe.new"):
        dst = new.with_name(new.name[:-4])  # 去掉 .new
        bak = new.with_name(new.name[:-4] + ".old")
        try:
            if dst.exists():
                os.replace(dst, bak)
            os.replace(new, dst)
            print(f"[launcher] 已换新版 {dst.name}（一键更新）")
        except OSError as e:
            print(f"[launcher] {dst.name} 换新版失败（{e}），下次启动再试")
            if not dst.exists() and bak.exists():
                try:
                    os.replace(bak, dst)
                except OSError:
                    pass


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


def _retry(label, fn, tries=3):
    for i in range(1, tries+1):
        try:
            if fn(): return True
        except Exception as e:
            print(f"[launcher] {label} 第{i}次失败: {e}")
        if i < tries: time.sleep(3*i)
    print(f"[launcher] {label} 下载失败，请联网后重启重试（或在工作台内核管理页手动下载）")
    return False

def ensure_pip_kernel(env, manifest):
    venv = ROOT / manifest.get("path", "venv-cleanup")
    py = venv / ("Scripts/python.exe" if IS_WIN else "bin/python")
    pkg = manifest.get("package") or manifest["id"]
    if py.exists():
        r = subprocess.run([str(py), "-c", f"import importlib.metadata as m; m.version({pkg!r})"], env=env, capture_output=True)
        if r.returncode == 0: return True
    def go():
        if not py.exists():
            r = subprocess.run([str(python_exe()), "-m", "venv", str(venv)],
                               env=env, capture_output=True, text=True)
            if r.returncode != 0:
                # Windows 绿色包是嵌入式 Python，没有 venv 模块：
                # 装 virtualenv 顶上，别重试三次刷屏报错。
                print("[launcher] 包内 Python 无 venv 模块，改用 virtualenv 创建环境…")
                subprocess.run([str(python_exe()), "-m", "pip", "install",
                                "virtualenv"], env=env, check=True)
                subprocess.run([str(python_exe()), "-m", "virtualenv",
                                str(venv)], env=env, check=True)
        subprocess.run([str(py), "-m", "pip", "install", "--upgrade", "pip", pkg], env=env, check=True)
        return py.exists()
    return _retry(manifest.get("name", pkg), go)

def ensure_all_kernels(env) -> bool:
    """首次运行自动下载全部内核与技能清单，逐个重试。upstream 必需，其余失败不阻断启动。"""
    ok = True; results = {}
    for mf in sorted((ROOT / "kernels").glob("*/kernel.json")):
        m = json.loads(mf.read_text(encoding="utf-8"))
        t = m.get("type")
        if t == "git":
            r = _retry(m.get("name", m["id"]), lambda: ensure_kernel(env))
            ok = ok and r
        elif t == "pip":
            r = ensure_pip_kernel(env, m)
        else:
            r = (ROOT / m.get("path", "")).exists()
            if not r: print(f"[launcher] 本地内核缺失: {m.get('name')}")
        results[m["id"]] = r
        print(f"[launcher] 内核 {m.get('name', m['id'])}: {'就绪' if r else '未就绪'}")
    for sf in sorted((ROOT / "skills").glob("*/skill.json")):
        if sf.parent.name.startswith("_"): continue
        m = json.loads(sf.read_text(encoding="utf-8"))
        deps = m.get("dependencies") or []
        r = True
        if deps:
            r = _retry(f"技能 {m.get('name')} 依赖", lambda deps=deps: subprocess.run([str(python_exe()), "-m", "pip", "install", *deps], env=env).returncode == 0)
        results["skill:" + m.get("name", sf.parent.name)] = r
        print(f"[launcher] 技能 {m.get('name')}: {'就绪' if r else '依赖未装'}")
    try:
        (ROOT / "data" / ".kernels-ready.json").write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")
    except OSError: pass
    return ok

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
                print("[launcher] 打开工作台点「有新版」即可一键更新，"
                      "不用去 GitHub 手动下载覆盖")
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

    apply_pending_exe()
    env = portable_env()
    check_update_async()
    vals = ensure_env_file()
    if not ensure_all_kernels(env):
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
