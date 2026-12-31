#!/usr/bin/env bash
# muse2api Node/Fastify 部署辅助（宝塔 Node 形态，见 docs/DEPLOY-NODE.md）。
#
# 只做检查与构建，绝不启动/停止进程、不改 nginx、不删文件：
#   bash packaging/deploy-node.sh check   # 只读：Node 版本/入口/vendor/env 名/端口占用
#   bash packaging/deploy-node.sh build   # npm ci + build + typecheck
#   bash packaging/deploy-node.sh test    # build 后跑后端测试
# 进程启停走宝塔 Node 项目（工程根 npm run start）人工确认。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend-node"
CANVAS_ENTRY="$ROOT/vendor/infinite-canvas/node_modules/@basketikun/infinite-canvas/dist/index.js"
CMD="${1:-check}"
FAIL=0

note() { printf '[deploy-node] %s\n' "$*"; }
bad() { printf '[deploy-node] 缺失/异常: %s\n' "$*" >&2; FAIL=1; }

check() {
  # Node >= 22（后端 engines 与画布本体共同要求）
  if command -v node >/dev/null 2>&1; then
    local ver major
    ver="$(node --version 2>/dev/null || echo unknown)"
    major="${ver#v}"; major="${major%%.*}"
    if [ "${major:-0}" -ge 22 ] 2>/dev/null; then
      note "Node $ver (>=22 ok)"
    else
      bad "Node $ver < 22，后端与画布都要求 >=22"
    fi
  else
    bad "PATH 里没有 node（宝塔 Node 项目请确认 Node 版本已选 >=22）"
  fi

  [ -f "$BACKEND/package.json" ] || bad "缺 backend-node/package.json"
  if [ -f "$BACKEND/dist/src/server.js" ]; then
    note "构建产物 backend-node/dist/src/server.js 存在"
  else
    note "尚无构建产物（先跑 build 子命令）"
  fi

  if [ -f "$CANVAS_ENTRY" ]; then
    note "画布 vendor 入口存在（@basketikun/infinite-canvas）"
  else
    bad "画布 vendor 未现装: $CANVAS_ENTRY（见 docs/DEPLOY-NODE.md §2）"
  fi

  # 数据目录与 .env 只报存在性，绝不打印内容/密钥
  local data_dir="${MUSE2API_HOME:-$ROOT/data}"
  [ -d "$data_dir" ] && note "数据目录存在: $data_dir" \
    || note "数据目录不存在（首跑将创建）: $data_dir"
  if [ -f "$ROOT/.env" ]; then
    note ".env 存在（内容不打印）"
    grep -q '^MUSE2API_KEY=.\+' "$ROOT/.env" 2>/dev/null \
      && note ".env 已配置 MUSE2API_KEY（值不打印）" \
      || note ".env 未见 MUSE2API_KEY 非空行（若走宝塔环境变量可忽略）"
  else
    note "无 .env（管理密钥须经宝塔环境变量 MUSE2API_KEY 注入）"
  fi
  [ -n "${MUSE2API_KEY:-}" ] && note "进程环境已注入 MUSE2API_KEY（值不打印）"

  # 部署戳：archive 同步注入，updater 优先读它判断当前 commit
  if [ -f "$ROOT/.beichen-commit" ]; then
    note "部署戳 .beichen-commit: $(tr -d '[:space:]' < "$ROOT/.beichen-commit")"
  else
    note "无部署戳 .beichen-commit（版本判断回退 git HEAD；archive 同步请用 packaging/make-deploy-archive.sh）"
  fi

  # 端口占用只读提示（部署前确认旧 Python 残留，见 DEPLOY-NODE §8）
  if command -v ss >/dev/null 2>&1; then
    local lines
    lines="$(ss -ltnp 2>/dev/null | grep -E ':(18610|17372|18611)[[:space:]]' || true)"
    if [ -n "$lines" ]; then
      note "相关端口监听现状（核对绑定地址应为 127.0.0.1）:"
      printf '%s\n' "$lines"
    else
      note "18610/17372/18611 当前无监听"
    fi
  fi
  return "$FAIL"
}

build() {
  check || note "check 有缺失项，继续构建（vendor 缺失不阻塞后端构建）"
  note "npm ci（含 dev 依赖，tsc 构建需要）..."
  (cd "$BACKEND" && npm ci) || return 1
  note "npm run build ..."
  (cd "$BACKEND" && npm run build) || return 1
  note "npm run typecheck ..."
  (cd "$BACKEND" && npm run typecheck) || return 1
  [ -f "$BACKEND/dist/src/server.js" ] || { bad "构建后仍缺 dist/src/server.js"; return 1; }
  note "构建完成。起进程走宝塔 Node 项目: 工程根 npm run start（端口 18610）"
}

case "$CMD" in
  check) check ;;
  build) build ;;
  test) build && (cd "$BACKEND" && npm test) ;;
  *) echo "用法: bash packaging/deploy-node.sh [check|build|test]" >&2; exit 2 ;;
esac
