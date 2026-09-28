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
  local index script_path style_path script_type style_type
  /usr/bin/curl --noproxy '*' -fsS --max-time 2 "$APP_URL/health" 2>/dev/null | /usr/bin/grep -q '"service":"content-workbench"' || return 1
  index="$(/usr/bin/curl --noproxy '*' -fsS --max-time 2 "$APP_URL/" 2>/dev/null)" || return 1
  [[ "$index" == *'id="root"'* ]] || return 1
  script_path="$(print -r -- "$index" | /usr/bin/grep -oE 'src="/assets/[^\"]+\.js"' | /usr/bin/head -1 | /usr/bin/cut -d '"' -f 2)"
  style_path="$(print -r -- "$index" | /usr/bin/grep -oE 'href="/assets/[^\"]+\.css"' | /usr/bin/head -1 | /usr/bin/cut -d '"' -f 2)"
  [[ -n "$script_path" && -n "$style_path" ]] || return 1
  script_type="$(/usr/bin/curl --noproxy '*' -fsS --max-time 2 -o /dev/null -w '%{content_type}' "$APP_URL$script_path" 2>/dev/null)" || return 1
  style_type="$(/usr/bin/curl --noproxy '*' -fsS --max-time 2 -o /dev/null -w '%{content_type}' "$APP_URL$style_path" 2>/dev/null)" || return 1
  [[ "$script_type" == text/javascript* && "$style_type" == text/css* ]]
}

listening_pid() {
  /usr/sbin/lsof -nP -t -iTCP:3722 -sTCP:LISTEN 2>/dev/null | /usr/bin/head -1
}

is_our_server() {
  local pid="$1" command
  /usr/sbin/lsof -nP -a -p "$pid" -d txt -Fn 2>/dev/null | /usr/bin/grep -Fxq "n$NODE" || return 1
  command="$(/bin/ps -ww -p "$pid" -o command= 2>/dev/null)" || return 1
  [[ "$command" == *'server/src/index.ts'* ]]
}

if ! /bin/mkdir -p "$LOG_DIR" "$STATE_DIR"; then
  show_error
fi

if is_ready; then
  /usr/bin/open "$APP_URL"
  exit 0
fi

existing_pid="$(listening_pid)"
if [[ -n "$existing_pid" ]]; then
  if ! is_our_server "$existing_pid"; then
    echo "端口 3722 被其他进程占用，未停止该进程：$existing_pid" >> "$LOG_FILE"
    show_error
  fi
  echo "旧服务页面资源失效，重启本应用进程：$existing_pid" >> "$LOG_FILE"
  /bin/kill -TERM "$existing_pid" || show_error
  for _ in {1..40}; do
    [[ -z "$(listening_pid)" ]] && break
    /bin/sleep 0.25
  done
  if [[ -n "$(listening_pid)" ]]; then
    echo "旧服务未在 10 秒内退出。" >> "$LOG_FILE"
    show_error
  fi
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
