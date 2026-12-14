#!/usr/bin/env bash
# 从本机 Mac 一键推送源码与前端构建产物至甲骨文服务器并完成编译安装
# 用法：
#   完整部署：bash deploy/linux-publish-server/deploy-from-mac.sh <私钥路径> <用户@服务器IP>
#   仅更前端：bash deploy/linux-publish-server/deploy-from-mac.sh --web-only <私钥路径> <用户@服务器IP>
set -euo pipefail

WEB_ONLY=0
if [[ "${1:-}" == "--web-only" ]]; then
  WEB_ONLY=1
  shift
fi

if [[ $# -ne 2 ]]; then
  echo "用法：bash $0 [--web-only] <私钥路径> <用户@服务器IP>" >&2
  exit 1
fi

KEY_PATH="$1"
TARGET="$2"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

if [[ ! -f "$REPO_ROOT/web/dist/index.html" ]]; then
  echo "缺少前端产物 $REPO_ROOT/web/dist/index.html，请先执行 npm run build:web" >&2
  exit 1
fi

if (( WEB_ONLY )); then
  echo "=== 仅同步最新前端产物 web/dist 至 $TARGET（约 3 秒） ==="
  (cd "$REPO_ROOT/web/dist" && COPYFILE_DISABLE=1 tar -czf - .) | ssh -i "$KEY_PATH" -o ConnectTimeout=10 "$TARGET" \
    'set -euo pipefail; U="$(id -un)"; G="$(id -gn)"; sudo install -d -o "$U" -g "$G" /opt/workbench-publish/web-dist; find /opt/workbench-publish/web-dist -mindepth 1 -delete; tar -xzf - -C /opt/workbench-publish/web-dist; sudo chmod -R a+rX /opt/workbench-publish/web-dist'
  echo "前端更新完成，请在浏览器按 Command+R 刷新。"
  exit 0
fi

echo "=== [1/2] 打包并传输最新源码与前端产物至 $TARGET ==="
(
  cd "$REPO_ROOT"
  COPYFILE_DISABLE=1 tar -czf - \
    apps/desktop-rust/Cargo.toml \
    apps/desktop-rust/Cargo.lock \
    apps/desktop-rust/build.rs \
    apps/desktop-rust/src \
    deploy/linux-publish-server \
    web/dist
) | ssh -i "$KEY_PATH" -o ConnectTimeout=10 "$TARGET" \
  'set -euo pipefail; U="$(id -un)"; G="$(id -gn)"; sudo install -d -o "$U" -g "$G" /opt/workbench-publish/src /opt/workbench-publish/web-dist; rm -rf /opt/workbench-publish/src/apps/desktop-rust/src /opt/workbench-publish/src/deploy /opt/workbench-publish/src/web; find /opt/workbench-publish/web-dist -mindepth 1 -delete; tar -xzf - -C /opt/workbench-publish/src; cp -r /opt/workbench-publish/src/web/dist/. /opt/workbench-publish/web-dist/'

echo "=== [2/2] 在服务器执行编译、doctor 体检与 systemd 安装 ==="
ssh -i "$KEY_PATH" -o ConnectTimeout=10 "$TARGET" \
  'bash /opt/workbench-publish/src/deploy/linux-publish-server/install-on-oracle.sh'
