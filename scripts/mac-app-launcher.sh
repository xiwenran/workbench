#!/bin/zsh

set -u
unsetopt bg_nice 2>/dev/null || true

MACOS_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_ROOT="$(cd "$MACOS_DIR/../Resources/app" && pwd)"
NODE="$MACOS_DIR/node"
APP_URL="http://127.0.0.1:3722"
LOG_DIR="$HOME/Library/Logs/ContentWorkbench"
STATE_DIR="$HOME/Library/Application Support/ContentWorkbench"
LOG_FILE="$LOG_DIR/startup.log"
PID_FILE="$STATE_DIR/server.pid"

show_error() {
  /usr/bin/osascript -e 'display dialog "内容工作台启动失败。请查看 ~/Library/Logs/ContentWorkbench/startup.log。" buttons {"好"} default button "好" with icon stop' >/dev/null 2>&1 || true
  exit 1
}

is_ready() {
  /usr/bin/curl --noproxy '*' -fsS --max-time 2 "$APP_URL/health" 2>/dev/null | /usr/bin/grep -q '"service":"content-workbench"'
}

if ! /bin/mkdir -p "$LOG_DIR" "$STATE_DIR"; then
  show_error
fi

if is_ready; then
  /usr/bin/open "$APP_URL"
  exit 0
fi

if ! test -x "$NODE" || ! test -f "$APP_ROOT/web/dist/index.html"; then
  echo "安装包缺少 Node 或网页资源。" >> "$LOG_FILE"
  show_error
fi

echo "启动内容工作台 $(date '+%Y-%m-%d %H:%M:%S')" >> "$LOG_FILE"
cd "$APP_ROOT" || show_error
export PATH="$MACOS_DIR:$PATH"
export NODE_USE_ENV_PROXY=1
export NO_OPEN=1
/usr/bin/nohup "$NODE" --import tsx server/src/index.ts >> "$LOG_FILE" 2>&1 &
server_pid=$!
echo "$server_pid" > "$PID_FILE"

for _ in {1..40}; do
  if is_ready; then
    /usr/bin/open "$APP_URL"
    exit 0
  fi
  if ! /bin/kill -0 "$server_pid" 2>/dev/null; then
    show_error
  fi
  /bin/sleep 0.5
done

echo "服务在 20 秒内未就绪。" >> "$LOG_FILE"
show_error
