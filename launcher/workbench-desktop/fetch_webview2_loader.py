#!/usr/bin/env python3
"""构建前运行：从微软官方 NuGet 取 WebView2Loader.dll (x64)，
生成 webview2_loader_bytes.h 嵌入 exe，保持单文件分发（跨平台版，
与上号器 fetch_webview2_loader.ps1 同源同版本）。
用法：python fetch_webview2_loader.py [--force]
生成物不进 git（.gitignore 已忽略）。
"""
from __future__ import annotations

import io
import sys
import urllib.request
import zipfile
from pathlib import Path
sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # Windows runner 控制台 cp1252 打印中文不崩

VERSION = "1.0.2903.40"
HERE = Path(__file__).resolve().parent
OUT = HERE / "webview2_loader_bytes.h"


def main() -> int:
    if OUT.exists() and "--force" not in sys.argv:
        print(f"已有 {OUT.name}，跳过下载（--force 强制重取）")
        return 0
    url = f"https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/{VERSION}"
    print(f"下载 WebView2 SDK {VERSION} …")
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        dll = z.read("build/native/x64/WebView2Loader.dll")
    lines = ["// 由 fetch_webview2_loader.py 生成，勿手改、勿进 git。",
             "static const unsigned char kWebView2LoaderDll[] = {"]
    for i in range(0, len(dll), 16):
        lines.append("  " + ",".join(f"0x{b:02X}" for b in dll[i:i + 16]) + ",")
    lines.append("};")
    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"已生成 {OUT.name}（loader {len(dll)} 字节），再用 build_exe.py 构建。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
