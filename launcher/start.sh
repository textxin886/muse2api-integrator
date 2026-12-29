#!/usr/bin/env bash
# 拉起自研 shell（协议直连内核）。密钥从 .env 读，不写死。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/logs" "$ROOT/data"
[ -f "$ROOT/.env" ] && set -a && . "$ROOT/.env" && set +a
PY="${PYTHON:-python3}"
[ -x "$ROOT/runtime/python/bin/python" ] && PY="$ROOT/runtime/python/bin/python"
(cd "$ROOT/shell" && nohup "$PY" -m uvicorn api.main:app \
  --host "${SHELL_HOST:-127.0.0.1}" --port "${SHELL_PORT:-18610}" --timeout-keep-alive 30 --backlog 2048 --no-access-log \
  >>"$ROOT/logs/shell.log" 2>&1 & echo $! >"$ROOT/logs/shell.pid")
echo "shell: http://${SHELL_HOST:-127.0.0.1}:${SHELL_PORT:-18610}"
