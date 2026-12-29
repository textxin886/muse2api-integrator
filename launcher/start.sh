#!/usr/bin/env bash
# 拉起 upstream（若存在）+ shell api。密钥从 data/.env 读，不写死。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/logs" "$ROOT/data"
[ -f "$ROOT/data/.env" ] && set -a && . "$ROOT/data/.env" && set +a
PY="${PYTHON:-python3}"
[ -x "$ROOT/runtime/python/bin/python" ] && PY="$ROOT/runtime/python/bin/python"

if [ -f "$ROOT/upstream/app.py" ]; then
  (cd "$ROOT/upstream" && nohup "$PY" -m uvicorn app:app \
    --host "${UPSTREAM_HOST:-127.0.0.1}" --port "${UPSTREAM_PORT:-18610}" \
    >>"$ROOT/logs/upstream.log" 2>&1 & echo $! >"$ROOT/logs/upstream.pid")
  echo "upstream started"
else
  echo "upstream/ 为空，跳过（把上游 git clone 到 upstream/）"
fi

(cd "$ROOT/shell" && nohup "$PY" -m uvicorn api.main:app \
  --host "${SHELL_HOST:-127.0.0.1}" --port "${SHELL_PORT:-18620}" \
  >>"$ROOT/logs/shell.log" 2>&1 & echo $! >"$ROOT/logs/shell.pid")
echo "shell: http://${SHELL_HOST:-127.0.0.1}:${SHELL_PORT:-18620}"
