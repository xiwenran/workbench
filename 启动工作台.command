#!/bin/zsh

set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:$HOME/.nvm/versions/node/current/bin:$PATH"

pause_and_exit() {
  local code="${1:-1}"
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
    pause_and_exit "$code"
  fi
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

if [ ! -d "node_modules" ]; then
  echo "第一次启动，正在安装依赖..."
  run_or_fail npm install
  echo
fi

echo "正在启动内容工作台..."
echo "首次构建可能需要几十秒，请不要关闭这个窗口。"
echo

run_or_fail npm start
