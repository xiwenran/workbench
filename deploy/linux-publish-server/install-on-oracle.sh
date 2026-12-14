#!/usr/bin/env bash
# 甲骨文 Ubuntu ARM64 一键编译并安装 workbench-publish-server（幂等）
# 预期目录：/opt/workbench-publish/src（含 apps/desktop-rust 与 deploy/linux-publish-server）
#          /opt/workbench-publish/web-dist（前端静态产物）
set -euo pipefail

SRC_DIR="/opt/workbench-publish/src"
WEB_DIST="/opt/workbench-publish/web-dist"
DATA_DIR="/var/lib/workbench-publish"
BIN_TARGET="/usr/local/bin/workbench-publish-server"
SERVICE_TARGET="/etc/systemd/system/workbench-publish.service"

if [[ ! -f "$SRC_DIR/apps/desktop-rust/Cargo.toml" ]]; then
  echo "缺少源码目录：$SRC_DIR/apps/desktop-rust/Cargo.toml" >&2
  exit 1
fi
if [[ ! -f "$WEB_DIST/index.html" || ! -f "$WEB_DIST/browser-session-worker.js" ]]; then
  echo "前端目录缺少 index.html 或 browser-session-worker.js：$WEB_DIST" >&2
  exit 1
fi

echo "=== 1. 校准时区与系统基础编译/音视频工具 ==="
sudo timedatectl set-timezone Asia/Shanghai
if ! command -v cc >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 || ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  sudo apt-get update -y
  sudo apt-get install -y build-essential curl ca-certificates ffmpeg
fi

echo "=== 2. 安装/检查 Rust 工具链 ==="
export PATH="$HOME/.cargo/bin:$PATH"
if [[ -f "$HOME/.cargo/env" ]]; then
  # shellcheck disable=SC1090
  source "$HOME/.cargo/env"
fi
if ! command -v cargo >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  # shellcheck disable=SC1090
  source "$HOME/.cargo/env"
fi
rustc --version
cargo --version

echo "=== 3. 编译无头发布服务（Linux ARM64 release，零桌面图形依赖） ==="
cargo build --release \
  --manifest-path "$SRC_DIR/apps/desktop-rust/Cargo.toml" \
  --no-default-features \
  --features publish-server \
  --bin workbench-publish-server

echo "=== 4. 创建受限系统用户与隔离目录（0700） ==="
if ! id -u workbench-pub >/dev/null 2>&1; then
  sudo useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin workbench-pub
fi
sudo install -d -m 0700 -o workbench-pub -g workbench-pub "$DATA_DIR"
sudo chmod -R a+rX "$WEB_DIST"
sudo install -m 0755 "$SRC_DIR/apps/desktop-rust/target/release/workbench-publish-server" "$BIN_TARGET"
sudo install -m 0644 "$SRC_DIR/deploy/linux-publish-server/workbench-publish.service" "$SERVICE_TARGET"

echo "=== 5. 前置 doctor 体检（缺件即停） ==="
sudo -H -u workbench-pub TZ=Asia/Shanghai "$BIN_TARGET" \
  --doctor --data-dir "$DATA_DIR" --web-dist "$WEB_DIST" --host-label cloud-oracle

echo "=== 6. 启用并启动 systemd 服务 ==="
sudo systemctl daemon-reload
sudo systemctl enable workbench-publish
sudo systemctl restart workbench-publish
sleep 1

echo "=== 7. 运行态与安全边界核验 ==="
echo "service: $(sudo systemctl is-active workbench-publish)"
sudo ss -tlnp | grep 18769 || { echo "错误：未检测到 127.0.0.1:18769 监听" >&2; exit 1; }
curl -sS http://127.0.0.1:18769/health
echo ""
if ls "$DATA_DIR" >/dev/null 2>&1; then
  echo "警告：当前普通用户可读 $DATA_DIR，请检查目录权限！" >&2
  exit 1
else
  echo "权限隔离验证通过：当前操作用户无法读取 $DATA_DIR（Permission denied）"
fi
echo "安装部署完成。"
