#!/usr/bin/env bash
# 合并单项目启动：upstream 内部 127.0.0.1:18611 + shell 127.0.0.1:18610（域名经 nginx 反代，不暴露公网）。
# 宝塔 Python 项目启动命令填：bash launcher/run.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/logs"
[ -f "$ROOT/.env" ] && set -a && . "$ROOT/.env" && set +a
[ -f "$ROOT/data/.env" ] && set -a && . "$ROOT/data/.env" && set +a
PY="${PYTHON:-python3}"
[ -x "/www/server/pyporject_evn/muse2api/bin/python" ] && PY="/www/server/pyporject_evn/muse2api/bin/python"

export MUSE2API_HOST=127.0.0.1
export MUSE2API_PORT=18611
export UPSTREAM_BASE_URL=http://127.0.0.1:18611
export UPSTREAM_API_KEY="${MUSE2API_KEY:-}"

# 宝塔重启不等待旧进程退出，先等端口释放（最多 30 秒）
for _ in $(seq 1 30); do
  "$PY" -c "
import socket,sys
for p in (18610,18611):
    s=socket.socket()
    try:
        s.bind(('127.0.0.1',p))
    except OSError:
        sys.exit(1)
    s.close()
" 2>/dev/null && break
  sleep 1
done

cd "$ROOT/upstream"
"$PY" -m uvicorn app:app --host 127.0.0.1 --port 18611 \
  >>"$ROOT/logs/upstream.log" 2>&1 &
UP_PID=$!
echo "$UP_PID" >"$ROOT/logs/upstream.pid"

cleanup() { kill "$UP_PID" 2>/dev/null; }
trap cleanup EXIT INT TERM

# 等 upstream 就绪（最多 30 秒），不就绪也先起 shell，代理会报 502
for _ in $(seq 1 30); do
  "$PY" -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:18611/healthz',timeout=2)" 2>/dev/null && break
  sleep 1
done

cd "$ROOT/shell"
"$PY" -m uvicorn api.main:app --host 127.0.0.1 --port 18610 &
SHELL_PID=$!
echo "$SHELL_PID" >"$ROOT/logs/shell.pid"
wait "$SHELL_PID"
