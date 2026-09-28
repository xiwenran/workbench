#!/bin/zsh

set -u
unsetopt bg_nice 2>/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:$HOME/.nvm/versions/node/current/bin:$PATH"

APP_URL="http://127.0.0.1:3722"
HEALTH_URL="$APP_URL/health"
LOG_DIR=""
STATE_DIR=""
LOG_FILE=""
PID_FILE=""

pause_and_exit() {
  local code="${1:-0}"
  echo
  read -r "?按回车键关闭窗口..."
  exit "$code"
}

run_or_fail() {
  "$@"
  local code=$?
  if [ $code -ne 0 ]; then
    echo
    echo "启动失败，退出码: $code"
    echo "日志位置：$LOG_FILE"
    pause_and_exit "$code"
  fi
}

is_workbench_ready() {
  curl --noproxy '*' -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null | grep -q '"service":"content-workbench"'
}

open_workbench() {
  open "$APP_URL" >/dev/null 2>&1
}

prepare_runtime_dirs() {
  LOG_DIR="$HOME/Library/Logs/ContentWorkbench"
  STATE_DIR="$HOME/Library/Application Support/ContentWorkbench"

  if ! mkdir -p "$LOG_DIR" "$STATE_DIR" >/dev/null 2>&1; then
    LOG_DIR="${TMPDIR:-/tmp}/ContentWorkbench"
    STATE_DIR="$LOG_DIR"
    mkdir -p "$LOG_DIR" "$STATE_DIR"
  fi

  LOG_FILE="$LOG_DIR/startup.log"
  PID_FILE="$STATE_DIR/server.pid"
}

cd "$SCRIPT_DIR" || {
  echo "无法进入项目目录：$SCRIPT_DIR"
  pause_and_exit 1
}

clear
echo "=============================="
echo "  内容工作台 启动器"
echo "=============================="
echo

prepare_runtime_dirs

if ! command -v node >/dev/null 2>&1; then
  echo "没有检测到 Node.js。"
  echo "请先安装 Node.js，再重新双击这个脚本。"
  echo "下载地址：https://nodejs.org"
  pause_and_exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "检测到了 Node.js，但没有检测到 npm。"
  echo "请确认 Node.js 安装完整后再重新启动。"
  pause_and_exit 1
fi

if is_workbench_ready; then
  echo "内容工作台已经在运行。"
  echo "正在打开页面：$APP_URL"
  open_workbench
  pause_and_exit 0
fi

if [ ! -d "node_modules" ]; then
  echo "第一次启动，正在安装依赖..."
  run_or_fail npm install
  echo
fi

if [ ! -f "web/dist/index.html" ]; then
  echo "前端还没有构建，正在准备页面..."
  run_or_fail npm run build:web
  echo
fi

echo "正在启动内容工作台..."
echo "启动日志：$LOG_FILE"
echo

{
  echo "=============================="
  echo "启动时间：$(date '+%Y-%m-%d %H:%M:%S')"
  echo "项目目录：$SCRIPT_DIR"
  echo "Node：$(command -v node) $(node -v)"
  echo "npm：$(command -v npm) $(npm -v)"
  echo "=============================="
} > "$LOG_FILE"

nohup env NO_OPEN=1 node --import tsx server/src/index.ts >> "$LOG_FILE" 2>&1 &!
server_pid=$!
echo "$server_pid" > "$PID_FILE"

for _ in {1..40}; do
  if is_workbench_ready; then
    echo "启动成功。"
    echo "正在打开页面：$APP_URL"
    open_workbench
    pause_and_exit 0
  fi

  if ! kill -0 "$server_pid" >/dev/null 2>&1; then
    echo "启动失败，服务进程已退出。"
    echo "日志位置：$LOG_FILE"
    echo
    tail -40 "$LOG_FILE"
    pause_and_exit 1
  fi

  sleep 0.5
done

echo "启动超时。"
echo "日志位置：$LOG_FILE"
echo
tail -40 "$LOG_FILE"
pause_and_exit 1
