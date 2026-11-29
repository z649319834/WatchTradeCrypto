#!/usr/bin/env bash
# ==============================================================================
# WatchTradeCrypto 本地前后端一键启动与异常自愈守护管理脚本
# 用法:
#   ./start.sh            # 前台启动全栈服务 + 异常崩溃自动重启守护 (按 Ctrl+C 同时优雅退出)
#   ./start.sh --open     # 前台启动并自动在浏览器打开看盘页面
#   ./start.sh --daemon   # 后台常驻守护模式启动 (带崩溃秒级自启与假死看门狗，日志写入 logs/)
#   ./start.sh --status   # 查看服务运行状态与异常自愈重启统计
#   ./start.sh --stop     # 一键安全停止守护器与前后端服务
# ==============================================================================

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

BACKEND_PORT="${BACKEND_PORT:-8000}"
FRONTEND_PORT="${FRONTEND_PORT:-5173}"
LOG_DIR="$PROJECT_DIR/logs"
SUPERVISOR_PID_FILE="$LOG_DIR/supervisor.pid"
BACKEND_PID_FILE="$LOG_DIR/backend.pid"
FRONTEND_PID_FILE="$LOG_DIR/frontend.pid"
STATE_FILE="$LOG_DIR/supervisor-state.json"

mkdir -p "$LOG_DIR" "$PROJECT_DIR/data"

setup_runtime_paths() {
  export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.fnm/current/bin:$PATH"
  if ! command -v node >/dev/null 2>&1 && [ -d "$HOME/.nvm/versions/node" ]; then
    local latest_node
    latest_node="$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$latest_node" ] && [ -d "$HOME/.nvm/versions/node/$latest_node/bin" ]; then
      export PATH="$HOME/.nvm/versions/node/$latest_node/bin:$PATH"
    fi
  fi
}

log_info() { printf "\033[1;36m[WatchTradeCrypto]\033[0m %s\n" "$*"; }
log_ok()   { printf "\033[1;32m[WatchTradeCrypto]\033[0m %s\n" "$*"; }
log_warn() { printf "\033[1;33m[WatchTradeCrypto]\033[0m %s\n" "$*"; }
log_err()  { printf "\033[1;31m[WatchTradeCrypto]\033[0m %s\n" "$*" >&2; }

calc_file_hash() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v md5 >/dev/null 2>&1; then
    md5 -q "$1"
  else
    wc -c <"$1" | tr -d ' '
  fi
}

stop_pid_file() {
  local pid_file="$1"
  local name="$2"
  if [ -f "$pid_file" ]; then
    local pid
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then
      log_info "正在停止 ${name} (PID: ${pid})..."
      kill "$pid" >/dev/null 2>&1 || true
      for _ in {1..25}; do
        if ! kill -0 "$pid" >/dev/null 2>&1; then
          break
        fi
        sleep 0.2
      done
      if kill -0 "$pid" >/dev/null 2>&1; then
        kill -9 "$pid" >/dev/null 2>&1 || true
      fi
    fi
    rm -f "$pid_file"
  fi
}

stop_all_services() {
  # 优先通知外层守护监管器停机（锁定 shuttingDown 防止停止过程中误触发自动重启）
  stop_pid_file "$SUPERVISOR_PID_FILE" "异常自愈守护监管器"
  stop_pid_file "$FRONTEND_PID_FILE" "React 前端服务"
  stop_pid_file "$BACKEND_PID_FILE" "Node.js 常驻采集后端"
  log_ok "守护监管器与前后端服务均已安全停止。"
}

show_status() {
  setup_runtime_paths
  local s_status="未运行"
  local b_status="未运行"
  local f_status="未运行"

  if [ -f "$SUPERVISOR_PID_FILE" ] && kill -0 "$(cat "$SUPERVISOR_PID_FILE" 2>/dev/null || echo 0)" >/dev/null 2>&1; then
    s_status="守护中 (PID: $(cat "$SUPERVISOR_PID_FILE"))"
  fi
  if [ -f "$BACKEND_PID_FILE" ] && kill -0 "$(cat "$BACKEND_PID_FILE" 2>/dev/null || echo 0)" >/dev/null 2>&1; then
    b_status="运行中 (PID: $(cat "$BACKEND_PID_FILE"), http://127.0.0.1:${BACKEND_PORT})"
  fi
  if [ -f "$FRONTEND_PID_FILE" ] && kill -0 "$(cat "$FRONTEND_PID_FILE" 2>/dev/null || echo 0)" >/dev/null 2>&1; then
    f_status="运行中 (PID: $(cat "$FRONTEND_PID_FILE"), http://localhost:${FRONTEND_PORT})"
  fi

  log_info "异常自愈守护器: ${s_status}"
  log_info "Node.js 后端服务: ${b_status}"
  log_info "React 前端终端:   ${f_status}"

  if [ -f "$STATE_FILE" ] && command -v node >/dev/null 2>&1; then
    node -e "
      const fs = require('fs');
      try {
        const st = JSON.parse(fs.readFileSync('$STATE_FILE', 'utf8'));
        const bRes = st.backend?.restarts ?? 0;
        const fRes = st.frontend?.restarts ?? 0;
        const bWhy = st.backend?.last_exit_reason ? ' (最近原因: ' + st.backend.last_exit_reason + ')' : '';
        const fWhy = st.frontend?.last_exit_reason ? ' (最近原因: ' + st.frontend.last_exit_reason + ')' : '';
        console.log('\x1b[1;36m[WatchTradeCrypto]\x1b[0m 自愈重启统计:   后端累计自启 ' + bRes + ' 次' + bWhy + ' | 前端累计自启 ' + fRes + ' 次' + fWhy);
      } catch {}
    " || true
  fi
}

check_port_free() {
  local port="$1"
  local service_name="$2"
  if command -v lsof >/dev/null 2>&1; then
    local existing_pid
    existing_pid="$(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
    if [ -n "$existing_pid" ]; then
      log_err "端口 ${port} (${service_name}) 已被外部进程 PID=${existing_pid} 占用！请先执行 ./start.sh --stop 或释放该端口。"
      exit 1
    fi
  fi
}

ensure_npm_dir() {
  local dir_path="$1"
  local label="$2"
  local pkg_hash
  pkg_hash="$(calc_file_hash "$dir_path/package.json")"
  local saved_hash=""
  if [ -f "$dir_path/node_modules/.pkg.sha256" ]; then
    saved_hash="$(cat "$dir_path/node_modules/.pkg.sha256" 2>/dev/null || true)"
  fi
  if [ ! -d "$dir_path/node_modules" ] || [ "$pkg_hash" != "$saved_hash" ]; then
    log_info "正在安装/同步 ${label} 依赖 (npm install)..."
    (cd "$dir_path" && npm install --no-audit --no-fund)
    echo "$pkg_hash" >"$dir_path/node_modules/.pkg.sha256"
  fi
}

prepare_dependencies() {
  setup_runtime_paths
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    log_err "未找到 node 或 npm，请先安装 Node.js 20+。"
    exit 1
  fi
  ensure_npm_dir "$PROJECT_DIR/backend" "Node.js 后端"
  ensure_npm_dir "$PROJECT_DIR/frontend" "React 前端"
}

wait_for_url() {
  local url="$1"
  local max_wait_loops="${2:-30}"
  if ! command -v curl >/dev/null 2>&1; then
    sleep 2
    return 0
  fi
  for _ in $(seq 1 "$max_wait_loops"); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.4
  done
  return 1
}

MODE="FOREGROUND"
AUTO_OPEN="false"

for arg in "$@"; do
  case "$arg" in
    --stop|stop)
      stop_all_services
      exit 0
      ;;
    --status|status)
      show_status
      exit 0
      ;;
    --daemon|-d)
      MODE="DAEMON"
      ;;
    --open|-o)
      AUTO_OPEN="true"
      ;;
    --help|-h)
      sed -n '3,9p' "${BASH_SOURCE[0]}" | sed 's/^# //'
      exit 0
      ;;
    *)
      log_warn "忽略未知参数: $arg (使用 --help 查看帮助)"
      ;;
  esac
done

stop_pid_file "$SUPERVISOR_PID_FILE" "旧守护监管器"
stop_pid_file "$FRONTEND_PID_FILE" "旧前端记录"
stop_pid_file "$BACKEND_PID_FILE" "旧后端记录"
check_port_free "$BACKEND_PORT" "Node.js 后端"
check_port_free "$FRONTEND_PORT" "React 前端"

prepare_dependencies

if [ "$MODE" = "DAEMON" ]; then
  log_info "正在以【后台常驻 + 异常自愈守护模式】启动全栈 Node.js 服务..."
  BACKEND_PORT="$BACKEND_PORT" FRONTEND_PORT="$FRONTEND_PORT" \
    nohup node "$PROJECT_DIR/scripts/supervisor.mjs" --mode=daemon \
    < /dev/null >>"$LOG_DIR/supervisor.log" 2>&1 &

  wait_for_url "http://127.0.0.1:${BACKEND_PORT}/api/system/status" 35 || true
  log_ok "常驻自愈守护启动完成！（后端崩溃秒级自启 + 15s 假死心跳巡检已激活）"
  log_ok "👉 前端看盘页面: http://localhost:${FRONTEND_PORT}"
  log_ok "👉 后端健康状态: http://127.0.0.1:${BACKEND_PORT}/api/system/status"
  log_info "日志文件位于 logs/supervisor.log、logs/backend.log、logs/frontend.log"
  log_info "查看自启统计请执行: ./start.sh --status | 停止服务请执行: ./start.sh --stop"
  if [ "$AUTO_OPEN" = "true" ] && command -v open >/dev/null 2>&1; then
    open "http://localhost:${FRONTEND_PORT}"
  fi
  exit 0
fi

echo "------------------------------------------------------------------------"
log_ok "🚀 正在启动全栈服务与异常崩溃自动重启守护器..."
log_ok "📊 前端看盘终端: http://localhost:${FRONTEND_PORT}"
log_ok "🔌 后端 API 网关: http://127.0.0.1:${BACKEND_PORT}/api/system/status"
log_info "子服务若遇致命错误或假死将自动在 1s~15s 内重启自愈；按 Ctrl + C 可同时安全停止所有服务"
echo "------------------------------------------------------------------------"

EXTRA_ARGS=()
if [ "$AUTO_OPEN" = "true" ]; then
  EXTRA_ARGS+=("--open")
fi

BACKEND_PORT="$BACKEND_PORT" FRONTEND_PORT="$FRONTEND_PORT" \
  exec node "$PROJECT_DIR/scripts/supervisor.mjs" --mode=foreground "${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}"
