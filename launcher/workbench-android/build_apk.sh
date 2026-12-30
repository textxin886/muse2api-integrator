#!/usr/bin/env bash
# 构建工作台安卓 APK（需要 JDK 17 + Android SDK，见 README.md）
set -euo pipefail
cd "$(dirname "$0")"
python3 build_apk.py "$@"
