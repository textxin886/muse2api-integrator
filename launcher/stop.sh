#!/usr/bin/env bash
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
for name in shell upstream; do
  pid_file="$ROOT/logs/$name.pid"
  if [ -f "$pid_file" ]; then
    kill "$(cat "$pid_file")" 2>/dev/null && echo "$name stopped"
    rm -f "$pid_file"
  fi
done
