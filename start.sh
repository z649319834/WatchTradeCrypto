#!/usr/bin/env bash
# ==============================================================================
# WatchTradeCrypto 本地前后端一键启动与管理脚本
# 用法:
#   ./start.sh            # 前台一键启动后端与前端 (按 Ctrl+C 同时优雅退出)
#   ./start.sh --open     # 前台一键启动并自动在浏览器打开看盘页面
#   ./start.sh --daemon   # 后台常驻守护模式启动 (日志写入 logs/ 目录)
#   ./start.sh --status   # 查看后台常驻服务运行状态
#   ./start.sh --stop     # 一键停止前后端服务
# ==============================================================================

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

BACKEND_PORT="${BACKEND_PORT:-8000}"
FRONTEND_PORT="${FRONTEND_PORT:-5173}"
VENV_DIR="$PROJECT_DIR/.venv"
LOG_DIR="$PROJECT_DIR/logs"
BACKEND_PID_FILE="$LOG_DIR/backend.pid"
FRONTEND_PID_FILE="$LOG_DIR/frontend.pid"

mkdir -p "$LOG_DIR" "$PROJECT_DIR/data"

# ------------------------------------------------------------------------------
# 1. 自动探测补全 macOS / Linux 常见 Node (nvm/fnm/volta/brew) 与 Python3 路径
# ------------------------------------------------------------------------------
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

log_info() {
  printf "\033[1;36m[WatchTradeCrypto]\033[0m %s\n" "$*"
}

log_ok() {
  printf "\033[1;32m[WatchTradeCrypto]\033[0m %s\n" "$*"
}

log_warn() {
  printf "\033[1;33m[WatchTradeCrypto]\033[0m %s\n" "$*"
}

log_err() {
  printf "\033[1;31m[WatchTradeCrypto]\033[0m %s\n" "$*" >&2
}

calc_file_hash() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v md5 >/dev/null 2>&1; then
    md5 -q "$1"
  else
    wc -c <"$1" | tr -d ' '
  fi
}

# ------------------------------------------------------------------------------
# 2. 进程检查与优雅停止函数
# ------------------------------------------------------------------------------
stop_pid_file() {
  local pid_file="$1"
  local name="$2"
  if [ -f "$pid_file" ]; then
    local pid
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then
      log_info "正在停止 ${name} (PID: ${pid})..."
      kill "$pid" >/dev/null 2>&1 || true
      for _ in {1..15}; do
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
  stop_pid_file "$FRONTEND_PID_FILE" "React 前端服务"
  stop_pid_file "$BACKEND_PID_FILE" "Python 常驻采集后端"
  log_ok "前后端服务均已停止。"
}

show_status() {
  local b_status="未运行"
  local f_status="未运行"
  if [ -f "$BACKEND_PID_FILE" ] && kill -0 "$(cat "$BACKEND_PID_FILE" 2>/dev/null || echo 0)" >/dev/null 2>&1; then
    b_status="运行中 (PID: $(cat "$BACKEND_PID_FILE"), http://127.0.0.1:${BACKEND_PORT})"
  fi
  if [ -f "$FRONTEND_PID_FILE" ] && kill -0 "$(cat "$FRONTEND_PID_FILE" 2>/dev/null || echo 0)" >/dev/null 2>&1; then
    f_status="运行中 (PID: $(cat "$FRONTEND_PID_FILE"), http://localhost:${FRONTEND_PORT})"
  fi
  log_info "后端常驻服务: ${b_status}"
  log_info "前端交互终端: ${f_status}"
}

check_port_free() {
  local port="$1"
  local service_name="$2"
  if command -v lsof >/dev/null 2>&1; then
    local existing_pid
    existing_pid="$(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
    if [ -n "$existing_pid" ]; then
      log_err "端口 ${port} (${service_name}) 已被进程 PID=${existing_pid} 占用！请先执行 ./start.sh --stop 或释放该端口。"
      exit 1
    fi
  fi
}

# ------------------------------------------------------------------------------
# 3. 按需准备 Python 虚拟环境与前端 npm 依赖（已就绪则秒跳过）
# ------------------------------------------------------------------------------
prepare_dependencies() {
  setup_runtime_paths

  if ! command -v python3 >/dev/null 2>&1; then
    log_err "未找到 python3，请先安装 Python 3.9+。"
    exit 1
  fi
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    log_err "未找到 node 或 npm，请先安装 Node.js 18+。"
    exit 1
  fi

  # 准备 Python 隔离虚拟环境 (.venv)
  if [ ! -x "$VENV_DIR/bin/python" ]; then
    log_info "首次运行，正在创建本地 Python 虚拟环境 (.venv)..."
    python3 -m venv "$VENV_DIR"
  fi

  local req_hash
  req_hash="$(calc_file_hash "$PROJECT_DIR/requirements.txt")"
  local saved_req_hash=""
  if [ -f "$VENV_DIR/.req.sha256" ]; then
    saved_req_hash="$(cat "$VENV_DIR/.req.sha256" 2>/dev/null || true)"
  fi

  if [ "$req_hash" != "$saved_req_hash" ]; then
    log_info "正在安装/同步 Python 后端依赖..."
    "$VENV_DIR/bin/pip" install --disable-pip-version-check -q -r "$PROJECT_DIR/requirements.txt"
    echo "$req_hash" >"$VENV_DIR/.req.sha256"
  fi

  # 准备前端依赖 (frontend/node_modules)
  local pkg_hash
  pkg_hash="$(calc_file_hash "$PROJECT_DIR/frontend/package.json")"
  local saved_pkg_hash=""
  if [ -f "$PROJECT_DIR/frontend/node_modules/.pkg.sha256" ]; then
    saved_pkg_hash="$(cat "$PROJECT_DIR/frontend/node_modules/.pkg.sha256" 2>/dev/null || true)"
  fi

  if [ ! -d "$PROJECT_DIR/frontend/node_modules" ] || [ "$pkg_hash" != "$saved_pkg_hash" ]; then
    log_info "正在安装/同步 React 前端依赖 (npm install)..."
    (cd "$PROJECT_DIR/frontend" && npm install --no-audit --no-fund)
    echo "$pkg_hash" >"$PROJECT_DIR/frontend/node_modules/.pkg.sha256"
  fi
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
    sleep 0.5
  done
  return 1
}

# ------------------------------------------------------------------------------
# 4. 参数解析与启动调度
# ------------------------------------------------------------------------------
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

# 若上次存在残留 PID 先清理失效记录，再检测端口
stop_pid_file "$FRONTEND_PID_FILE" "旧前端记录"
stop_pid_file "$BACKEND_PID_FILE" "旧后端记录"
check_port_free "$BACKEND_PORT" "Python 后端"
check_port_free "$FRONTEND_PORT" "React 前端"

prepare_dependencies

if [ "$MODE" = "DAEMON" ]; then
  log_info "正在以【后台常驻守护模式】启动服务..."
  nohup "$VENV_DIR/bin/python" -m uvicorn backend.main:app --host 0.0.0.0 --port "$BACKEND_PORT" \
    >"$LOG_DIR/backend.log" 2>&1 &
  echo $! >"$BACKEND_PID_FILE"

  nohup bash -c "cd '$PROJECT_DIR/frontend' && exec npm run dev -- --host 0.0.0.0 --port '$FRONTEND_PORT'" \
    >"$LOG_DIR/frontend.log" 2>&1 &
  echo $! >"$FRONTEND_PID_FILE"

  wait_for_url "http://127.0.0.1:${BACKEND_PORT}/api/system/status" 30 || true
  log_ok "常驻后台启动完成！"
  log_ok "👉 前端看盘页面: http://localhost:${FRONTEND_PORT}"
  log_ok "👉 后端接口文档: http://127.0.0.1:${BACKEND_PORT}/docs"
  log_info "日志文件位于 logs/backend.log 与 logs/frontend.log，停止服务请执行: ./start.sh --stop"
  if [ "$AUTO_OPEN" = "true" ] && command -v open >/dev/null 2>&1; then
    open "http://localhost:${FRONTEND_PORT}"
  fi
  exit 0
fi

# 前台联动模式：捕获 Ctrl+C / 退出信号自动清理前后端子进程，严防孤儿进程残留
BACKEND_PID=""
FRONTEND_PID=""
CLEANED_UP="false"

cleanup_foreground() {
  if [ "$CLEANED_UP" = "true" ]; then
    return
  fi
  CLEANED_UP="true"
  echo ""
  log_info "收到退出信号，正在优雅关闭前端与常驻采集后端..."
  if [ -n "$FRONTEND_PID" ] && kill -0 "$FRONTEND_PID" >/dev/null 2>&1; then
    kill "$FRONTEND_PID" >/dev/null 2>&1 || true
  fi
  if [ -n "$BACKEND_PID" ] && kill -0 "$BACKEND_PID" >/dev/null 2>&1; then
    kill "$BACKEND_PID" >/dev/null 2>&1 || true
  fi
  rm -f "$FRONTEND_PID_FILE" "$BACKEND_PID_FILE"
  wait >/dev/null 2>&1 || true
  log_ok "所有服务已安全退出。"
}

trap cleanup_foreground INT TERM EXIT

log_info "1/2 正在启动 Python 多市场常驻采集与 7 天滚动存储后端 (端口 ${BACKEND_PORT})..."
"$VENV_DIR/bin/python" -m uvicorn backend.main:app --host 0.0.0.0 --port "$BACKEND_PORT" &
BACKEND_PID=$!
echo "$BACKEND_PID" >"$BACKEND_PID_FILE"

if wait_for_url "http://127.0.0.1:${BACKEND_PORT}/api/system/status" 35; then
  log_ok "后端常驻引擎已就绪！"
else
  log_warn "后端仍在初始化近 7 天历史数据，继续拉起前端..."
fi

log_info "2/2 正在启动 React + Vite 看盘前端终端 (端口 ${FRONTEND_PORT})..."
(cd "$PROJECT_DIR/frontend" && exec npm run dev -- --host 0.0.0.0 --port "$FRONTEND_PORT") &
FRONTEND_PID=$!
echo "$FRONTEND_PID" >"$FRONTEND_PID_FILE"

sleep 1.2
echo "------------------------------------------------------------------------"
log_ok "🚀 全栈服务已一键启动！"
log_ok "📊 前端看盘终端: http://localhost:${FRONTEND_PORT}"
log_ok "🔌 后端 API 网关: http://127.0.0.1:${BACKEND_PORT}/api/system/status"
log_info "按 Ctrl + C 可同时安全停止前后端服务（如需后台常驻请用 ./start.sh --daemon）"
echo "------------------------------------------------------------------------"

if [ "$AUTO_OPEN" = "true" ] && command -v open >/dev/null 2>&1; then
  open "http://localhost:${FRONTEND_PORT}"
fi

# 监听任一子进程意外退出
while kill -0 "$BACKEND_PID" >/dev/null 2>&1 && kill -0 "$FRONTEND_PID" >/dev/null 2>&1; do
  sleep 1
done
