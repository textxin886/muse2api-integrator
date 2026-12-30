#!/usr/bin/env python3
"""构建 Muse2API 工作台安卓 APK（原生 Java + WebView，无 Gradle/AndroidX）。

本地模式前端：构建时把 ../../shell/web 拷贝到 build/assets/web，
aapt2 link -A 打进 APK assets，手机内本地服务从 assets/web 提供，
与服务器版同一套前端零改动复用。

为什么不用 Gradle：壳只有一个 Activity、零第三方依赖，直接用 Android SDK
build-tools（aapt2 → javac → d8 → zipalign → apksigner）构建，
不用下载 AGP/Gradle 发行包，CI 和本机都快且可复现。

前置：JDK 17 + Android SDK（platforms;android-34、build-tools;34.0.0），
SDK 位置从 ANDROID_HOME / ANDROID_SDK_ROOT / 常见默认路径探测。
版本号取仓库根 VERSION（versionCode = 主*10000+次*100+补丁）。

签名：默认用自动生成的 debug keystore（build/debug.keystore，自用/侧载够用）；
正式分发设环境变量 MUSE2API_KEYSTORE / MUSE2API_KEYSTORE_PASS /
MUSE2API_KEY_ALIAS（+ 可选 MUSE2API_KEY_PASS），或加 --release 强制要求。
keystore 绝不进 git（.gitignore 已忽略 *.keystore）。

用法：python build_apk.py [--out <路径>] [--release]
默认产物：本目录 muse2api-workbench.apk
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
BUILD = HERE / "build"


def fail(msg: str) -> SystemExit:
    return SystemExit(f"[build] {msg}")


def version() -> tuple[str, int]:
    raw = (ROOT / "VERSION").read_text(encoding="utf-8").strip().lstrip("v")
    parts = [int(x) if x.isdigit() else 0 for x in raw.split(".")[:3]]
    while len(parts) < 3:
        parts.append(0)
    return raw, parts[0] * 10000 + parts[1] * 100 + parts[2]


def find_sdk() -> Path:
    cands = [os.environ.get("ANDROID_HOME"), os.environ.get("ANDROID_SDK_ROOT"),
             str(Path.home() / "Android" / "Sdk"),
             str(Path.home() / "Library" / "Android" / "sdk"),
             "/opt/android-sdk", "/usr/lib/android-sdk"]
    local = os.environ.get("LOCALAPPDATA")
    if local:
        cands.append(str(Path(local) / "Android" / "Sdk"))
    for c in cands:
        if c and (Path(c) / "build-tools").is_dir():
            return Path(c)
    raise fail("没找到 Android SDK。装 Android Studio 或 command-line tools 后，"
               "设 ANDROID_HOME 指向 SDK 目录，并安装 "
               "platforms;android-34 与 build-tools;34.0.0。")


def find_tool(sdk: Path, name: str) -> Path:
    exe = name + (".exe" if os.name == "nt" else "")
    versions = sorted((sdk / "build-tools").iterdir(), reverse=True)
    for v in versions:
        p = v / exe
        if p.exists():
            return p
        bat = v / (name + ".bat")
        if bat.exists():
            return bat
    raise fail(f"SDK build-tools 里没有 {name}，请安装 build-tools;34.0.0。")


def find_android_jar(sdk: Path) -> Path:
    platforms = sorted((sdk / "platforms").glob("android-*"), reverse=True)
    for p in platforms:
        jar = p / "android.jar"
        if jar.exists():
            return jar
    raise fail("SDK 里没有 platforms/android-*/android.jar，"
               "请安装 platforms;android-34。")


def find_jdk_tool(name: str) -> str:
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        p = Path(java_home) / "bin" / (name + (".exe" if os.name == "nt" else ""))
        if p.exists():
            return str(p)
    found = shutil.which(name)
    if found:
        return found
    raise fail(f"没找到 {name}，请安装 JDK 17 并设 JAVA_HOME 或加进 PATH。")


def run(cmd, **kw):
    print("[build] $", " ".join(str(c) for c in cmd))
    env = dict(os.environ)
    java_home = env.get("JAVA_HOME")
    if java_home:  # d8/apksigner 是脚本，要靠 PATH 找 java
        env["PATH"] = str(Path(java_home) / "bin") + os.pathsep + env.get("PATH", "")
    subprocess.run([str(c) for c in cmd], check=True, env=env, **kw)


def signing(release: bool) -> tuple[Path, str, str, str]:
    ks = os.environ.get("MUSE2API_KEYSTORE")
    if ks:
        return (Path(ks),
                os.environ.get("MUSE2API_KEYSTORE_PASS", ""),
                os.environ.get("MUSE2API_KEY_ALIAS", "muse2api"),
                os.environ.get("MUSE2API_KEY_PASS")
                or os.environ.get("MUSE2API_KEYSTORE_PASS", ""))
    if release:
        raise fail("--release 需要正式签名：设 MUSE2API_KEYSTORE / "
                   "MUSE2API_KEYSTORE_PASS / MUSE2API_KEY_ALIAS 环境变量。")
    ks_path = BUILD / "debug.keystore"
    if not ks_path.exists():
        print("[build] 生成 debug 签名（自用侧载；正式分发请用自己的 keystore）")
        run([find_jdk_tool("keytool"), "-genkeypair", "-v",
             "-keystore", ks_path, "-alias", "androiddebugkey",
             "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
             "-storepass", "android", "-keypass", "android",
             "-dname", "CN=Muse2API Workbench Debug,O=muse2api-integrator,C=CN"])
    return ks_path, "android", "androiddebugkey", "android"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(HERE / "muse2api-workbench.apk"))
    ap.add_argument("--release", action="store_true",
                    help="正式签名（要求 MUSE2API_KEYSTORE 等环境变量）")
    a = ap.parse_args()
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    ver, code = version()
    sdk = find_sdk()
    aapt2 = find_tool(sdk, "aapt2")
    d8 = find_tool(sdk, "d8")
    zipalign = find_tool(sdk, "zipalign")
    apksigner = find_tool(sdk, "apksigner")
    android_jar = find_android_jar(sdk)
    javac = find_jdk_tool("javac")
    print(f"[build] 工作台安卓版 v{ver}（versionCode {code}）SDK={sdk}")

    if BUILD.exists():
        shutil.rmtree(BUILD)
    (BUILD / "gen").mkdir(parents=True)
    (BUILD / "classes").mkdir()
    (BUILD / "dex").mkdir()

    # 0) 本地模式前端：shell/web -> build/assets/web（APK assets/web/）
    web_src = ROOT / "shell" / "web"
    assets_dir = BUILD / "assets"
    if web_src.is_dir():
        shutil.copytree(web_src, assets_dir / "web")
        n = sum(1 for p in (assets_dir / "web").rglob("*") if p.is_file())
        print(f"[build] 本地模式前端：{web_src} -> assets/web（{n} 个文件）")
    else:
        print(f"[build] 警告：没找到 {web_src}，APK 不含本地模式前端"
              "（只能连服务器）。在完整仓库里构建可带上。")
        assets_dir.mkdir(parents=True)

    # 1) 资源编译 + 链接（生成 R.java，注入版本号，-A 打 assets）
    run([aapt2, "compile", "--dir", HERE / "res", "-o", BUILD / "res.zip"])
    unsigned = BUILD / "unsigned.apk"
    run([aapt2, "link", "-o", unsigned,
         "--manifest", HERE / "AndroidManifest.xml",
         "-I", android_jar,
         "-A", assets_dir,
         "--java", BUILD / "gen",
         "--version-code", str(code), "--version-name", ver,
         "--min-sdk-version", "26", "--target-sdk-version", "34",
         BUILD / "res.zip"])
    # 2) Java 编译（源码 + R.java）
    sources = [str(p) for p in (HERE / "src").rglob("*.java")]
    sources += [str(p) for p in (BUILD / "gen").rglob("*.java")]
    # 不用 -bootclasspath：android.jar 桩里没有 LambdaMetafactory，
    # lambda 会编译失败；-classpath + source/target 8 即可，d8 负责脱糖
    run([javac, "-encoding", "UTF-8", "-source", "8", "-target", "8",
         "-classpath", android_jar, "-d", BUILD / "classes", *sources])
    # 3) dex
    classes = [str(p) for p in (BUILD / "classes").rglob("*.class")]
    run([d8, "--lib", android_jar, "--min-api", "26",
         "--output", BUILD / "dex", *classes])
    # 4) classes.dex 塞进 apk → 对齐 → 签名 → 校验
    with zipfile.ZipFile(unsigned, "a", zipfile.ZIP_DEFLATED) as z:
        z.write(BUILD / "dex" / "classes.dex", "classes.dex")
    aligned = BUILD / "aligned.apk"
    run([zipalign, "-f", "4", unsigned, aligned])
    ks, ks_pass, alias, key_pass = signing(a.release)
    run([apksigner, "sign", "--ks", ks,
         "--ks-pass", f"pass:{ks_pass}", "--ks-key-alias", alias,
         "--key-pass", f"pass:{key_pass}", "--out", out, aligned])
    run([apksigner, "verify", "--print-certs", out])
    print(f"[build] 完成：{out}（{out.stat().st_size // 1024} KB，"
          f"v{ver}，传到手机安装即可）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
