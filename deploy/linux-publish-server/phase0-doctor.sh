#!/usr/bin/env bash
# Phase 0 只读体检脚本（不安装软件、不修改系统配置）
# 用法：bash phase0-doctor.sh
set -euo pipefail

echo "=== 1. 系统、架构、内存、磁盘与时区 ==="
uname -a
grep -E '^(PRETTY_NAME|ID|VERSION_ID)=' /etc/os-release 2>/dev/null || true
free -h
df -h / /var /home 2>/dev/null || df -h /
timedatectl 2>/dev/null | grep -E 'Local time|Universal time|Time zone' || date

echo ""
echo "=== 2. 工具链与运行依赖 ==="
for cmd in curl git python3 node npm cargo rustc pkg-config systemctl loginctl; do
  if command -v "$cmd" >/dev/null 2>&1; then
    ver="$("$cmd" --version 2>/dev/null | head -n 1 || true)"
    printf "  %-12s OK   %s (%s)\n" "$cmd" "$(command -v "$cmd")" "$ver"
  else
    printf "  %-12s MISS\n" "$cmd"
  fi
done
if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists sqlite3 2>/dev/null; then
  printf "  %-12s OK   %s\n" "sqlite3-dev" "$(pkg-config --modversion sqlite3)"
else
  printf "  %-12s MISS (Phase 2 编译 echo-sessiond 需 libsqlite3-dev 或开启 bundled)\n" "sqlite3-dev"
fi

echo ""
echo "=== 3. 海外到国内发布核心域名连通性测试（仅测握手与首包耗时） ==="
for url in \
  "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal" \
  "https://www.yixiaoer.cn/" \
  "https://oss-cn-hangzhou.aliyuncs.com/" \
  "https://cos.ap-guangzhou.myqcloud.com/"; do
  printf "  %-58s " "$url"
  curl -sS -o /dev/null --connect-timeout 15 --max-time 25 \
    -w "http=%{http_code} dns=%{time_namelookup}s tls=%{time_appconnect}s total=%{time_total}s\n" \
    "$url" || echo "FAILED"
done

echo ""
echo "=== 4. SSH 端口转发配置检查 ==="
grep -iE '^\s*AllowTcpForwarding' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null || echo "  未显式覆盖（OpenSSH 默认允许本地转发）"
echo "体检完成。"
