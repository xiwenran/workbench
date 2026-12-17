#!/usr/bin/env bash
# 从本机 Mac 一键推送源码与前端构建产物至甲骨文服务器并完成编译安装
# 用法：
#   推荐（走 ~/.ssh/config 别名）：
#     bash deploy/linux-publish-server/deploy-from-mac.sh [--web-only] <SSH别名>
#   兼容旧用法（显式指定私钥）：
#     bash deploy/linux-publish-server/deploy-from-mac.sh [--web-only] <私钥路径> <用户@服务器IP>
set -euo pipefail

usage() {
  echo "用法：" >&2
  echo "  bash $0 [--web-only] <SSH别名>                  # 推荐：使用 ~/.ssh/config 别名" >&2
  echo "  bash $0 [--web-only] <私钥路径> <用户@服务器IP> # 兼容旧用法" >&2
  exit 1
}

WEB_ONLY=0
FORCE_RESTART=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --web-only)
      WEB_ONLY=1
      shift
      ;;
    --force-restart)
      FORCE_RESTART=1
      shift
      ;;
    *)
      break
      ;;
  esac
done

if [[ $# -eq 1 ]]; then
  TARGET="$1"
  if [[ -z "$TARGET" || "$TARGET" == -* || "$TARGET" == */* || "$TARGET" == *.key || "$TARGET" == *.pem ]]; then
    echo "单参数模式仅接受 ~/.ssh/config 主机别名，不接受私钥路径或选项：$TARGET" >&2
    usage
  fi
  SSH_OPTS=(-o ConnectTimeout=10)
elif [[ $# -eq 2 ]]; then
  KEY_PATH="$1"
  TARGET="$2"
  SSH_OPTS=(-i "$KEY_PATH" -o ConnectTimeout=10)
else
  usage
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

if [[ ! -f "$REPO_ROOT/web/dist/index.html" ]]; then
  echo "缺少前端产物 $REPO_ROOT/web/dist/index.html，请先执行 npm run build:web" >&2
  exit 1
fi

if (( WEB_ONLY )); then
  echo "=== 仅同步精简发布端前端产物 web/dist 至 $TARGET（约 3 MB） ==="
  (cd "$REPO_ROOT/web/dist" && COPYFILE_DISABLE=1 tar -czf - --exclude='./workflow-previews' --exclude='./visual-ui' --exclude='./animation-effects' .) | ssh "${SSH_OPTS[@]}" "$TARGET" \
    'set -euo pipefail; U="$(id -un)"; G="$(id -gn)"; sudo install -d -o "$U" -g "$G" /opt/workbench-publish/web-dist; find /opt/workbench-publish/web-dist -mindepth 1 -delete; tar -xzf - -C /opt/workbench-publish/web-dist; sudo chmod -R a+rX /opt/workbench-publish/web-dist'
  echo "前端更新完成，请在浏览器按 Command+R 刷新。"
  exit 0
fi

echo "=== [1/2] 打包并传输最新源码与精简发布前端产物至 $TARGET ==="
(
  cd "$REPO_ROOT"
  COPYFILE_DISABLE=1 tar -czf - \
    --exclude='web/dist/workflow-previews' \
    --exclude='web/dist/visual-ui' \
    --exclude='web/dist/animation-effects' \
    apps/desktop-rust/Cargo.toml \
    apps/desktop-rust/Cargo.lock \
    apps/desktop-rust/build.rs \
    apps/desktop-rust/src \
    deploy/linux-publish-server \
    web/dist
) | ssh "${SSH_OPTS[@]}" "$TARGET" \
  'set -euo pipefail; U="$(id -un)"; G="$(id -gn)"; sudo install -d -o "$U" -g "$G" /opt/workbench-publish/src /opt/workbench-publish/web-dist; rm -rf /opt/workbench-publish/src/apps/desktop-rust/src /opt/workbench-publish/src/deploy /opt/workbench-publish/src/web; find /opt/workbench-publish/web-dist -mindepth 1 -delete; tar -xzf - -C /opt/workbench-publish/src; cp -r /opt/workbench-publish/src/web/dist/. /opt/workbench-publish/web-dist/'

GIT_SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
INSTALL_FLAGS=""
if (( FORCE_RESTART )); then
  INSTALL_FLAGS="--force-restart"
fi

echo "=== [2/2] 在服务器执行编译、doctor 体检与 systemd 安装（commit=${GIT_SHA}） ==="
ssh "${SSH_OPTS[@]}" "$TARGET" \
  "WORKBENCH_GIT_SHA='${GIT_SHA}' WORKBENCH_BUILD_TIME='${BUILD_TIME}' bash /opt/workbench-publish/src/deploy/linux-publish-server/install-on-oracle.sh ${INSTALL_FLAGS}"
