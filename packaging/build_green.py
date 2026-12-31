#!/usr/bin/env python3
"""组装绿色包：dist/muse2api-green-<platform>/ + 压缩包。

仓库不带内核本体/data/.env/密钥/代理：组装时只复制 shell、launcher、
kernels 清单、skills、文档；协议直连内核自研随包，无上游无头内核。
Python 运行时进 runtime/python（Win embeddable / Linux standalone），
依赖 pip install --target 进包内 site-packages，全程不写系统目录/变量。

用法：
  python packaging/build_green.py --platform linux|windows [--skip-python] [--skip-canvas]
  --skip-python  本地验证用：用当前 python 建 venv 到 runtime/python
  --skip-canvas  跳过专业画布（vendor + 内嵌 Node）；正式出包禁止跳过，
                 无画布的包在运行时自动降级旧画布

专业画布：vendor/infinite-canvas（@basketikun/infinite-canvas@1.0.0 锁定，
MIT 保留 LICENSE/出处）+ runtime/node 官方 Node 二进制（锁定版本+SHA-256
校验，只带二进制）。安装逻辑在 packaging/install_canvas.py，三形态共用。
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tarfile
import urllib.request
import zipfile
from pathlib import Path
sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
import install_canvas  # noqa: E402  专业画布 vendor + Node 运行时安装
DEPS = ["fastapi>=0.115", "uvicorn[standard]>=0.32", "pydantic>=2.9",
        "requests>=2.32", "websocket-client>=1.8", "python-multipart>=0.0.9",
        "httpx", "pip", "virtualenv", "noiseprotocol", "websockets", "python-socks"]  # pip/virtualenv: 绿色包内建 venv-cleanup 用
PY_VER = "3.12.7"
# python-build-standalone 固定版本（astral-sh），Linux x86_64
PBS_URL = ("https://github.com/astral-sh/python-build-standalone/releases/download/"
           "20241016/cpython-3.12.7+20241016-x86_64-unknown-linux-gnu-install_only.tar.gz")
EMBED_URL = f"https://www.python.org/ftp/python/{PY_VER}/python-{PY_VER}-embed-amd64.zip"


def copy_tree(src: Path, dst: Path):
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns(
        "__pycache__", "*.pyc", ".git", "data", "downloads", "*.zip", "*.exe",
        "*.apk", "*.keystore", "build", "app.res", "webview2_loader_bytes.h"))


def assemble(out: Path):
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    copy_tree(ROOT / "shell", out / "shell")
    copy_tree(ROOT / "kernels", out / "kernels")          # 只带清单
    copy_tree(ROOT / "skills", out / "skills")
    (out / "launcher").mkdir()
    for f in ("launcher.py", "cleanup_chats.py", "run.sh"):
        if (ROOT / "launcher" / f).exists():
            shutil.copy2(ROOT / "launcher" / f, out / "launcher" / f)
    copy_tree(ROOT / "launcher" / "account-login", out / "launcher" / "account-login")
    # 工作台桌面壳/安卓壳源码随包（可自己重编；产物 exe 在包根目录，APK 单独发 Release）
    copy_tree(ROOT / "launcher" / "workbench-desktop", out / "launcher" / "workbench-desktop")
    copy_tree(ROOT / "launcher" / "workbench-android", out / "launcher" / "workbench-android")
    for f in ("README.md", "开发说明.md", "扩展说明.md", "VERSION", ".env.example"):
        if (ROOT / f).exists():
            shutil.copy2(ROOT / f, out / f)
    for d in ("data", "logs", "tmp", "runtime"):
        (out / d).mkdir(exist_ok=True)
    (out / "data" / ".gitkeep").touch()
    (out / "data" / "canvas-pro").mkdir(exist_ok=True)  # 专业画布数据目录（空）
    # 画布安装/检测脚本随包：服务器或绿色包更新后可单独重装/自检画布
    (out / "packaging").mkdir(exist_ok=True)
    for f in ("install_canvas.py", "canvas_check.py"):
        shutil.copy2(ROOT / "packaging" / f, out / "packaging" / f)
    # 安全检查：绝不带密钥/代理/内核本体/画布私有数据（渠道密钥在 private/）
    for bad in (".env", "upstream", "data/account-proxy.txt", "data/accounts.json",
                "data/canvas-pro/private", "data/canvas-pro/projects"):
        assert not (out / bad).exists(), f"绿色包不应包含 {bad}"


def install_python(out: Path, platform: str, skip: bool):
    rt = out / "runtime" / "python"
    if skip:  # 本地验证：venv 冒充包内运行时
        subprocess.run([sys.executable, "-m", "venv", str(rt)], check=True)
        py = rt / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        subprocess.run([str(py), "-m", "pip", "install", "-q", *DEPS], check=True)
        return
    if platform == "windows":
        z = out / "tmp" / "embed.zip"
        urllib.request.urlretrieve(EMBED_URL, z)
        rt.mkdir(parents=True)
        with zipfile.ZipFile(z) as f:
            f.extractall(rt)
        # 开 site-packages
        for pth in rt.glob("python*._pth"):
            t = pth.read_text()
            pth.write_text(t.replace("#import site", "import site") + "Lib\\site-packages\n")
        site = rt / "Lib" / "site-packages"
        site.mkdir(parents=True)
        win_deps = [d.replace("uvicorn[standard]", "uvicorn") for d in DEPS]  # uvloop 无 Windows wheel
        subprocess.run([sys.executable, "-m", "pip", "install", "-q",
                        "--target", str(site), "--platform", "win_amd64",
                        "--python-version", "3.12", "--only-binary=:all:", *win_deps],
                       check=True)
    else:
        t = out / "tmp" / "pbs.tar.gz"
        urllib.request.urlretrieve(PBS_URL, t)
        with tarfile.open(t) as f:
            f.extractall(out / "tmp" / "pbs")
        shutil.move(str(out / "tmp" / "pbs" / "python"), str(rt))
        py = rt / "bin" / "python3"
        subprocess.run([str(py), "-m", "pip", "install", "-q", *DEPS], check=True)


def build_native(out: Path, platform: str):
    src = ROOT / "launcher" / "native" / "main.cpp"
    if platform == "windows":
        dst = out / "Muse2API.exe"
        zig = shutil.which("zig")
        if zig:
            subprocess.run([zig, "c++", "-target", "x86_64-windows-gnu", "-O2",
                            "-std=c++17", "-o", str(dst), str(src), "-static"], check=True)
        elif shutil.which("cl"):
            subprocess.run(["cl", "/O2", "/EHsc", str(src), f"/Fe:{dst}"], check=True)
        else:
            print("[build] 无 zig/cl，跳过 exe（CI 上构建）")
    else:
        dst = out / "Muse2API"
        cxx = shutil.which("g++") or shutil.which("c++")
        if cxx:
            subprocess.run([cxx, "-O2", "-std=c++17", "-o", str(dst), str(src)], check=True)
        else:
            print("[build] 无 g++，跳过原生启动器")


def build_account_login(out: Path, platform: str):
    """Windows 绿色包根目录带上号器：Muse账号登录器.exe + config.example.json。
    Release 不再单独发上号器 zip，用户解压绿色包即可在根目录找到。"""
    if platform != "windows":
        return
    here = ROOT / "launcher" / "account-login"
    src = here / "main.cpp"
    dst = out / "Muse账号登录器.exe"
    zig = shutil.which("zig")
    if zig:
        # 图标/版本信息走 app.rc（相对路径，在 here 下编）；ole32=WebView2 COM，
        # comdlg32=批量文件选择框，缺了链接期 undefined symbol
        res = here / "app.res"
        subprocess.run([zig, "rc", "/c", "65001", "/I", ".", "app.rc", "app.res"],
                       cwd=here, check=True)
        subprocess.run([zig, "c++", "-target", "x86_64-windows-gnu", "-O2",
                        "-std=c++17", "-o", str(dst), str(src), str(res),
                        "-lws2_32", "-lwinhttp", "-lshell32", "-lgdi32",
                        "-luser32", "-lkernel32", "-lole32", "-lcomdlg32",
                        "-Wl,--subsystem,windows", "-static"], check=True)
    else:
        print("[build] 无 zig，跳过上号器 exe（CI 上构建）")
    ex = ROOT / "launcher" / "account-login" / "config.example.json"
    if ex.exists():
        shutil.copy2(ex, out / "config.example.json")


def build_workbench_desktop(out: Path, platform: str):
    """Windows 绿色包根目录带工作台桌面版：Muse2API工作台.exe。
    双击无黑窗拉起包内服务 + WebView2 窗口开工作台，关窗收托盘。
    复用 launcher 嵌入 Python 方案，壳本身单文件（WebView2Loader 内嵌）。"""
    if platform != "windows":
        return
    if not (shutil.which("zig") or shutil.which("cl")):
        print("[build] 无 zig/cl，跳过工作台桌面版 exe（CI 上构建）")
        return
    subprocess.run([sys.executable,
                    str(ROOT / "launcher" / "workbench-desktop" / "build_exe.py"),
                    "--out", str(out / "Muse2API工作台.exe")], check=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--platform", choices=["linux", "windows"],
                    default="windows" if os.name == "nt" else "linux")
    ap.add_argument("--skip-python", action="store_true")
    ap.add_argument("--skip-canvas", action="store_true",
                    help="跳过专业画布 vendor+Node（仅本地快速验证，正式出包禁用）")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    out = Path(a.out) if a.out else ROOT / "dist" / f"muse2api-green-{a.platform}"
    assemble(out)
    install_python(out, a.platform, a.skip_python)
    if a.skip_canvas:
        print("[build] 已跳过专业画布（--skip-canvas），此包运行时降级旧画布")
    else:
        install_canvas.install(out, platform=a.platform)
    build_native(out, a.platform)
    build_account_login(out, a.platform)
    build_workbench_desktop(out, a.platform)
    shutil.rmtree(out / "tmp", ignore_errors=True)
    (out / "tmp").mkdir(exist_ok=True)
    if a.platform == "windows":
        arc = shutil.make_archive(str(out), "zip", out.parent, out.name)
    else:
        arc = shutil.make_archive(str(out), "gztar", out.parent, out.name)
    print(f"[build] 完成：{out}\n[build] 压缩包：{arc}")


if __name__ == "__main__":
    main()
