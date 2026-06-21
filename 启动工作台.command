#!/bin/bash
# 内容工作台启动脚本（本地网页版）
# 双击此文件，浏览器会自动打开 http://localhost:3722

# 切换到脚本所在目录（即仓库根）
cd "$(dirname "$0")"

# 检查 Node.js
if ! command -v node &>/dev/null; then
  osascript -e 'display alert "缺少 Node.js" message "请先安装 Node.js 后再启动工作台。\nhttps://nodejs.org" as critical'
  exit 1
fi

echo "正在启动内容工作台..."

# 使用本地 tsx（已通过 npm install 安装）
node --import ./node_modules/tsx/dist/esm/index.cjs server/src/index.ts
