#!/usr/bin/env bash
# Codex PreToolUse Hook：拦截 git push 前做脱敏扫描 —— wrapper，收敛到 shared 版。
#
# 2026-06-10 收敛：旧版本地实现含 eval "$(python3 -c ...)" 写法（理论 shell 注入面）。
# Claude/Codex 通用逻辑已统一在 scripts/shared/pretool-git-push-sanitize.sh（无 eval，
# Python 内闭环解析 stdin JSON → shlex 判定 git push → 调脱敏脚本 → block JSON）。
# 本文件保留为 wrapper 而不是直接改 .codex/hooks.json 指向 shared 版，原因：
# ~/.codex/config.toml 的 [hooks.state] 按「hooks.json 路径:事件:位置」登记 trusted_hash，
# 哈希配方不可在外部复现（实测命令串/脚本内容/JSON 块均不匹配），改 hooks.json 的
# command 字符串可能使该 hook 进入未信任状态、需要用户重新授权；保留本路径零风险。
#
# 退出码语义不变：0 = 放行，2 = 阻断（stdout 输出 {"decision":"block",...}）。
# 测试钩子兼容：历史 env 名 PRETOOL_GIT_PUSH_SANITIZE_SCRIPT 映射为 shared 版的
# PRETOOL_SANITIZE_SCRIPT。
set -euo pipefail

SHARED="$(cd "$(dirname "${BASH_SOURCE[0]}")/../shared" && pwd)/pretool-git-push-sanitize.sh"

if [[ -n "${PRETOOL_GIT_PUSH_SANITIZE_SCRIPT:-}" && -z "${PRETOOL_SANITIZE_SCRIPT:-}" ]]; then
    export PRETOOL_SANITIZE_SCRIPT="$PRETOOL_GIT_PUSH_SANITIZE_SCRIPT"
fi

exec bash "$SHARED"
