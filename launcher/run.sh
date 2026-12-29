#!/usr/bin/env bash
# 单项目启动：自研 shell + 协议直连内核，127.0.0.1:18610（域名经 nginx 反代）。
# 宝塔 Python 项目启动命令填：bash launcher/run.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/logs"
[ -f "$ROOT/.env" ] && set -a && . "$ROOT/.env" && set +a
PY="${PYTHON:-python3}"
[ -x "/www/server/pyporject_evn/muse2api/bin/python" ] && PY="/www/server/pyporject_evn/muse2api/bin/python"
export MUSE2API_HOST=127.0.0.1
export MUSE2API_PORT=18610
for _ in $(seq 1 30); do
  "$PY" -c "
import socket,sys
s=socket.socket()
try:
    s.bind(('127.0.0.1',18610))
except OSError:
    sys.exit(1)
s.close()
" 2>/dev/null && break
  sleep 1
done
cd "$ROOT/shell"
"$PY" -m uvicorn api.main:app --host 127.0.0.1 --port 18610 --timeout-keep-alive 30 --backlog 2048 --no-access-log &
SHELL_PID=$!
echo "$SHELL_PID" >"$ROOT/logs/shell.pid"
wait "$SHELL_PID"
