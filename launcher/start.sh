#!/usr/bin/env bash
# 后台拉起 Fastify 工作台 + 无限画布（launcher 守护两进程）。密钥从 .env 读。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/logs" "$ROOT/data"
[ -f "$ROOT/.env" ] && set -a && . "$ROOT/.env" && set +a
NODE="${NODE:-node}"
[ -x "$ROOT/runtime/node/bin/node" ] && NODE="$ROOT/runtime/node/bin/node"
(cd "$ROOT" && nohup "$NODE" launcher/launcher.mjs --no-browser \
  --port "${MUSE2API_PORT:-18610}" \
  >>"$ROOT/logs/shell.log" 2>&1 & echo $! >"$ROOT/logs/shell.pid")
echo "muse2api: http://${MUSE2API_HOST:-127.0.0.1}:${MUSE2API_PORT:-18610}"
