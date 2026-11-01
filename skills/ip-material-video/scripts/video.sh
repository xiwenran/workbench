#!/bin/sh
# GUI-launched engines may not inherit the terminal's Node path.
video_script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || exit 1
video_resource_root=$(CDPATH= cd -- "$video_script_dir/../../../.." && pwd -P) || exit 1
video_app_node="$video_resource_root/../../MacOS/Tuyan"
if [ -f "$video_resource_root/material-video/bundle.json" ] && [ -x "$video_app_node" ]; then
  ELECTRON_RUN_AS_NODE=1 exec "$video_app_node" "$video_script_dir/video.mjs" "$@"
fi
for video_node_bin in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
  if [ -x "$video_node_bin" ] && "$video_node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
    exec "$video_node_bin" "$video_script_dir/video.mjs" "$@"
  fi
done
echo '没有找到可用的 Node.js 22 或更新版本。请提供现有 Node 路径，不会自动安装或读取登录配置。' >&2
exit 1
