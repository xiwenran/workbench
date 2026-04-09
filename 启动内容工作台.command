#!/bin/zsh

set -u

PROJECT_DIR="/Users/xili/xhsbj"

cd "$PROJECT_DIR" || {
  echo "无法进入项目目录: $PROJECT_DIR"
  read -r "?按回车键退出..."
  exit 1
}

clear
echo "=============================="
echo "  Content Workbench 启动器"
echo "=============================="
echo

if ! command -v node >/dev/null 2>&1; then
  echo "没有检测到 Node.js。"
  echo "请先安装 Node.js，再重新双击这个脚本。"
  echo
  read -r "?按回车键退出..."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "第一次启动，正在安装依赖..."
  npm install
  if [ $? -ne 0 ]; then
    echo
    echo "依赖安装失败。"
    read -r "?按回车键退出..."
    exit 1
  fi
fi

echo "正在启动桌面程序..."
echo "首次编译可能需要几十秒。"
echo "看到 Electron 窗口弹出后，就可以直接操作了。"
echo

npm run dev

EXIT_CODE=$?
echo
echo "程序已退出，退出码: $EXIT_CODE"
read -r "?按回车键关闭窗口..."
