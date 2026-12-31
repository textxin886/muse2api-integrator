#!/usr/bin/env bash
# 停 start.sh 拉起的 launcher（其 SIGTERM 会一并停 Fastify 与画布子进程）。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
pid_file="$ROOT/logs/shell.pid"
if [ -f "$pid_file" ]; then
  kill "$(cat "$pid_file")" 2>/dev/null && echo "muse2api stopped"
  rm -f "$pid_file"
fi
