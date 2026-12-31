#!/usr/bin/env bash
# 生成服务器同步包：git archive HEAD + 注入部署戳 .beichen-commit（短 hash）。
# archive 不更新服务器 .git，updater 优先读部署戳判断当前版本，避免误报新版。
# 用法: bash packaging/make-deploy-archive.sh [输出路径，默认 /tmp/muse2api-head.tgz]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-/tmp/muse2api-head.tgz}"
cd "$ROOT"

SHORT="$(git rev-parse --short HEAD)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
printf '%s\n' "$SHORT" > "$TMP/.beichen-commit"
git archive --format=tar -o "$TMP/head.tar" HEAD
tar -rf "$TMP/head.tar" -C "$TMP" .beichen-commit
gzip -c "$TMP/head.tar" > "$OUT"
printf '[deploy-archive] %s (commit %s, 含 .beichen-commit)\n' "$OUT" "$SHORT"
