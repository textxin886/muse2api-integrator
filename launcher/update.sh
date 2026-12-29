#!/usr/bin/env bash
# 只更新 upstream：先备份 data，绝不覆盖 data/ 与 config/。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -d "$ROOT/upstream/.git" ] || { echo "upstream 不是 git 仓库，跳过"; exit 0; }
ts="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$ROOT/data/backups"
tar -czf "$ROOT/data/backups/data-$ts.tar.gz" -C "$ROOT" data config 2>/dev/null || true
echo "已备份 data+config -> data/backups/data-$ts.tar.gz"
cd "$ROOT/upstream"
git fetch origin
echo "上游最新：$(git log origin/main -1 --oneline 2>/dev/null || git log -1 --oneline)"
echo "确认无误后手动切换：git -C upstream checkout <目标版本>，再装依赖、重启。"
echo "（不自动 pull 硬覆盖，避免冲突与数据风险）"
