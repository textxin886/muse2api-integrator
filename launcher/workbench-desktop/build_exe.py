#!/usr/bin/env python3
"""构建 Muse2API工作台.exe（Windows 桌面壳，单文件、无黑窗）。

工具链二选一，自动探测：
  1) zig（推荐，Linux/CI/Windows 都能交叉编译，与绿色包/上号器同款）
  2) MSVC cl + rc（Windows 本机装了 VS 时）
版本号取仓库根 VERSION，注入 exe 版本信息与标题；图标/清单走 app.rc。
构建前自动取 WebView2Loader 嵌入（fetch_webview2_loader.py，可 --no-loader 跳过，
无 loader 时 exe 运行时找同目录 WebView2Loader.dll，再没有就回退系统浏览器）。

用法：
  python build_exe.py [--out <路径>] [--no-loader]
  默认产物：本目录 Muse2API工作台.exe（绿色包构建时由 build_green.py 指定 --out）
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path
sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # Windows runner 控制台 cp1252 打印中文不崩

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
LIBS = ["ws2_32", "winhttp", "shell32", "gdi32", "user32", "kernel32",
        "ole32", "comctl32"]


def version() -> tuple[str, tuple[int, int, int]]:
    raw = (ROOT / "VERSION").read_text(encoding="utf-8").strip().lstrip("v")
    parts = [int(x) if x.isdigit() else 0 for x in raw.split(".")[:3]]
    while len(parts) < 3:
        parts.append(0)
    return raw, tuple(parts)  # type: ignore[return-value]


def write_version_inc(ver: str, nums: tuple[int, int, int]):
    (HERE / "version.inc").write_text(
        "// 由 build_exe.py 按仓库根 VERSION 生成，勿手改版本号\n"
        f"#define WB_VER_MAJOR {nums[0]}\n"
        f"#define WB_VER_MINOR {nums[1]}\n"
        f"#define WB_VER_PATCH {nums[2]}\n"
        f'#define WB_VER_STR "{ver}"\n', encoding="utf-8")


def build_with_zig(zig: str, out: Path, ver: str):
    res = HERE / "app.res"
    # zig rc 编资源（图标/版本/清单）；旧版 zig 无 rc 子命令时回退 windres 语法
    # 在 HERE 下跑：app.rc 里 assets/icon.ico 是相对路径；/c 65001 按 UTF-8 读中文
    r = subprocess.run([zig, "rc", "/c", "65001", "/I", ".", "app.rc", "app.res"],
                       cwd=HERE, capture_output=True, text=True)
    if r.returncode != 0 or not res.exists():
        raise SystemExit(f"资源编译失败（zig rc）：\n{r.stdout}\n{r.stderr}")
    cmd = [zig, "c++", "-target", "x86_64-windows-gnu", "-O2", "-std=c++17",
           f'-DWORKBENCH_VERSION="{ver}"', "-o", str(out),
           str(HERE / "main.cpp"), str(res),
           *[f"-l{lib}" for lib in LIBS],
           "-Wl,--subsystem,windows", "-static"]
    subprocess.run(cmd, check=True)


def build_with_msvc(out: Path, ver: str):
    res = HERE / "app.res"
    subprocess.run(["rc", "/nologo", "/c", "65001", "/I.", "/foapp.res",
                    "app.rc"], cwd=HERE, check=True)
    subprocess.run(["cl", "/nologo", "/O2", "/EHsc", "/std:c++17",
                    "/utf-8", f'/DWORKBENCH_VERSION="{ver}"',
                    str(HERE / "main.cpp"), str(res),
                    *[f"{lib}.lib" for lib in LIBS],
                    "/link", "/SUBSYSTEM:WINDOWS", f"/OUT:{out}"], check=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(HERE / "Muse2API工作台.exe"))
    ap.add_argument("--no-loader", action="store_true",
                    help="不下载嵌入 WebView2Loader（离线构建）")
    a = ap.parse_args()
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    ver, nums = version()
    write_version_inc(ver, nums)
    if not a.no_loader:
        subprocess.run([sys.executable, str(HERE / "fetch_webview2_loader.py")],
                       check=True)
    zig = shutil.which("zig")
    if zig:
        print(f"[build] zig 交叉编译工作台桌面版 v{ver} → {out}")
        build_with_zig(zig, out, ver)
    elif shutil.which("cl") and shutil.which("rc"):
        print(f"[build] MSVC 编译工作台桌面版 v{ver} → {out}")
        build_with_msvc(out, ver)
    else:
        print("[build] 没找到 zig 或 MSVC（cl+rc），无法构建 exe。\n"
              "装 zig：https://ziglang.org/download/ 解压后把目录加进 PATH 再跑本脚本。")
        return 1
    print(f"[build] 完成：{out}（{out.stat().st_size // 1024} KB，单文件，"
          "放绿色包根目录双击运行）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
