#!/usr/bin/env bash
# Muse 账号登录器（安卓版）构建脚本
# 用法: ./build.sh [--release]
# 前置: JDK 17 + Android SDK（ANDROID_HOME / ANDROID_SDK_ROOT / local.properties）
# 没有 gradle 时自动下载 Gradle 8.7 到 .gradle-dist/（不装系统目录）。
set -euo pipefail
cd "$(dirname "$0")"

TASK="assembleDebug"
APK="app/build/outputs/apk/debug/app-debug.apk"
if [ "${1:-}" = "--release" ]; then
  TASK="assembleRelease"
  APK="app/build/outputs/apk/release/app-release.apk"
fi

# --- JDK ---
if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then
  JAVA="$JAVA_HOME/bin/java"
elif command -v java >/dev/null 2>&1; then
  JAVA="$(command -v java)"
else
  echo "✗ 没找到 JDK 17。装法：Android Studio 自带 JBR，或 https://adoptium.net 下载 Temurin 17 后设 JAVA_HOME。" >&2
  exit 1
fi
echo "Java: $("$JAVA" -version 2>&1 | head -1)"

# --- Android SDK ---
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -z "$SDK" ] && [ -f local.properties ]; then
  SDK="$(sed -n 's/^sdk\.dir=//p' local.properties | head -1)"
fi
if [ -z "$SDK" ] || [ ! -d "$SDK" ]; then
  echo "✗ 没找到 Android SDK。装 Android Studio 后 SDK 在 ~/Android/Sdk（Linux）/ ~/Library/Android/sdk（macOS），" >&2
  echo "  然后 export ANDROID_HOME=<SDK路径>，或在 local.properties 写 sdk.dir=<SDK路径>。" >&2
  echo "  还需在 SDK Manager 装：Android SDK Platform 34 + Build-Tools 34。" >&2
  exit 1
fi
export ANDROID_HOME="$SDK" ANDROID_SDK_ROOT="$SDK"
echo "Android SDK: $SDK"

# --- Gradle：wrapper jar > 系统 gradle > 自动下载 ---
GRADLE=""
if [ -f gradle/wrapper/gradle-wrapper.jar ] && [ -x ./gradlew ]; then
  GRADLE="./gradlew"
elif command -v gradle >/dev/null 2>&1; then
  GRADLE="gradle"
else
  DIST=".gradle-dist/gradle-8.7"
  if [ ! -x "$DIST/bin/gradle" ]; then
    echo "下载 Gradle 8.7 到 .gradle-dist/ …"
    mkdir -p .gradle-dist
    ZIP=".gradle-dist/gradle-8.7-bin.zip"
    URL="https://services.gradle.org/distributions/gradle-8.7-bin.zip"
    if command -v curl >/dev/null 2>&1; then
      curl -fL "$URL" -o "$ZIP"
    elif command -v wget >/dev/null 2>&1; then
      wget -O "$ZIP" "$URL"
    else
      echo "✗ 需要 curl 或 wget 下载 Gradle，或手动装 Gradle 8.7+。" >&2
      exit 1
    fi
    if command -v unzip >/dev/null 2>&1; then
      unzip -q -o "$ZIP" -d .gradle-dist
    else
      (cd .gradle-dist && "$JAVA_HOME/bin/jar" xf ../$ZIP 2>/dev/null || jar xf ../$ZIP)
    fi
    chmod +x "$DIST/bin/gradle"
  fi
  GRADLE="$DIST/bin/gradle"
fi

echo "Gradle: $GRADLE $TASK"
"$GRADLE" "$TASK" --console=plain

if [ -f "$APK" ]; then
  echo "✓ APK: $(pwd)/$APK"
  ls -lh "$APK"
  echo "安装: adb install -r \"$APK\"，或把 APK 发到手机点开安装（需允许未知来源）。"
else
  echo "✗ 构建结束但没找到 $APK（release 未签名时产物名为 app-release-unsigned.apk，见 README 签名说明）" >&2
  ls -lh app/build/outputs/apk/release/ 2>/dev/null || true
  exit 1
fi
