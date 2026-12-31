#!/usr/bin/env bash
# 单项目启动（宝塔 Node 项目形态）：工程根 npm run start 等价物。
# 宝塔 Node 项目：项目目录填工程根，启动命令 npm run start，端口 18610，
# 域名 muse-api.yqtoolbox.cn 经 nginx 反代 127.0.0.1:18610。
# 本脚本作兜底：bash launcher/run.sh（前台守护 Fastify + 无限画布子进程）。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/logs"
[ -f "$ROOT/.env" ] && set -a && . "$ROOT/.env" && set +a
NODE="${NODE:-node}"
[ -x "$ROOT/runtime/node/bin/node" ] && NODE="$ROOT/runtime/node/bin/node"
export MUSE2API_HOST="${MUSE2API_HOST:-127.0.0.1}"
export MUSE2API_PORT="${MUSE2API_PORT:-18610}"
cd "$ROOT"
exec "$NODE" launcher/launcher.mjs --no-browser --port "$MUSE2API_PORT"
