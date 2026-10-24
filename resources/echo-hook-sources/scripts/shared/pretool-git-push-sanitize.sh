#!/usr/bin/env bash
# PreToolUse Hook 共享脚本：拦截 git push 前做脱敏扫描（Claude / Codex 通用）
#
# 背景：旧版 Claude 端 hook 用 inline 命令 grep $CLAUDE_TOOL_INPUT，但 Claude Code
# 通过 stdin 传 JSON 给 hook、不注入该环境变量，导致脱敏扫描从未触发（P0 静默失效）。
# 本脚本统一从 stdin 读 Hook JSON（两端 stdin 均含 tool_input.command 和 cwd 字段），
# 用 shlex 解析命令识别 git push（含 git -C dir push、/usr/bin/git push 等变体），
# 命中后 cd 到项目目录调用主体 pre-push-sanitize.sh，未通过则阻断。
#
# 2026-08-14 修复：hook JSON 的 cwd 是会话 shell 的当前目录（命令执行前的值），
# 不等于 git push 实际作用的目录——「cd ~/Echo && git push」在 teacher 会话里，
# cwd 仍是 teacher，旧逻辑直接拿 cwd 去扫，扫的是错误仓库（真实事故：Echo 待推
# 内容被 teacher 的脱敏结果放行/拦截，两边都对不上）。现在从命令里额外识别
# 「git -C <dir> push」的 -C 取值、「cd <dir> && git push」前缀的 cd 目标，解析
# 不可靠（cd -、cd 无参、变量展开等）时保守回退 hook cwd 并照常扫描；最终目录
# 收敛到 git 仓库根再执行扫描。
#
# 测试钩子：PRETOOL_SANITIZE_SCRIPT 环境变量可覆盖主体脚本路径（单测用 stub）。
#
# 2026-08-14 二次修复：「命令解析 + 定位 push 实际作用目录」逻辑抽到共享库
# scripts/shared/lib-resolve-target-repo.sh（供 pretool-roadmap-done-evidence.sh
# 复用同一套 cd/-C 解析，避免逻辑分叉），本文件只保留调用方特有部分。
set -e

ECHO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SANITIZE_SCRIPT="${PRETOOL_SANITIZE_SCRIPT:-$ECHO_DIR/scripts/pre-push-sanitize.sh}"
IS_CODEX_ENV="${CODEX:-0}"

# 2026-08-14 R3 返修（冷眼审查）：source 前先做存在性 + 语法预检（bash -n），
# 避免共享库缺失/损坏时 `source` 本身在 `set -e` 下直接把整个脚本带崩溃退出
# （崩溃退出 = 没有任何 hookSpecificOutput JSON 输出，比明确阻断更危险，等于
# 放行）。预检失败时 LIB_OK=0，走下面的「lib 不可用」兜底分支：本 hook 是 push
# 脱敏闸门，绝不能因为 lib 不可用就静默放行——退化为 unknown（保守扫描）而不
# 是 no（跳过）。
LIB_RESOLVE_SH="$ECHO_DIR/scripts/shared/lib-resolve-target-repo.sh"
LIB_OK=0
if [ -f "$LIB_RESOLVE_SH" ] && bash -n "$LIB_RESOLVE_SH" 2>/dev/null; then
    if source "$LIB_RESOLVE_SH" 2>/dev/null; then
        LIB_OK=1
    fi
fi
if [ "$LIB_OK" != "1" ]; then
    # lib 不可用时 _lib_resolve_target_repo_log_error 也不存在——下面 REASON
    # 解析分支仍会调用它，定义一个 no-op 兜底，避免 set -e 下因「函数未定义」
    # (exit 127) 把脚本直接带崩溃退出（崩溃退出=无 JSON 输出=等同放行）。
    _lib_resolve_target_repo_log_error() { return 0; }
fi

emit_block() {
    # 2026-08-14 🟡 返修（冷眼审查）：改用 python json.dumps 转义 reason，不再
    # 手写 \" 拼接——REASON 里可能含路径（如 $SANITIZE_SCRIPT 缺失场景），路径
    # 含引号/反斜杠时手写拼接会产出非法 JSON，下游解析器读到坏 JSON 等同拦截
    # 结果丢失。
    local reason="$1"
    if [ "$IS_CODEX_ENV" = "1" ]; then
        python3 -c "
import json, sys
print(json.dumps({'decision': 'block', 'reason': sys.argv[1]}))
" "$reason"
    else
        python3 -c "
import json, sys
print(json.dumps({
    'hookSpecificOutput': {
        'hookEventName': 'PreToolUse',
        'permissionDecision': 'deny',
        'permissionDecisionReason': sys.argv[1],
    }
}))
" "$reason"
    fi
}

INPUT=$(cat)

# 命令解析 + 定位 push 实际作用目录：委托共享库（与 roadmap commit hook 共用同一套
# cd/-C 解析逻辑，见 lib-resolve-target-repo.sh 顶部说明）。改用 stdin 传 $INPUT，
# 不再 export 到环境变量——超长命令 export 后随整个环境传给 python3 子进程会撞
# execve 的 ARG_MAX（静默放行本该扫描的 git push）。
if [ "$LIB_OK" = "1" ]; then
    PARSED=$(resolve_target_repo_dir "push" <<< "$INPUT") || PARSED=$'unknown\n'
    IS_GIT_PUSH=$(echo "$PARSED" | sed -n '1p')
    CWD=$(echo "$PARSED" | sed -n '2p')
else
    # 共享库缺失/损坏：不做 cd/-C 前缀解析，但仍用一次性内联 python（不依赖
    # 共享库）取出 command/cwd，命令里含 "git" 字样才保守判 unknown（走下面的
    # 扫描分支）——语义对齐 lib 正常时的快速路径（"git" not in cmd 直接判
    # no），既不因 lib 不可用而跳过该扫的 push，也不让完全无关的命令（如 ls）
    # 被牵连触发扫描。
    FALLBACK_PARSED=$(printf '%s' "$INPUT" | python3 -c '
import json, sys
try:
    d = json.loads(sys.stdin.read())
except Exception:
    d = {}
if not isinstance(d, dict):
    d = {}
ti = d.get("tool_input", {})
if not isinstance(ti, dict):
    ti = {}
cmd = str(ti.get("command", "") or "")
cwd = d.get("cwd", "") or ""
print("unknown" if "git" in cmd else "no")
print(cwd)
' 2>/dev/null)
    IS_GIT_PUSH=$(echo "$FALLBACK_PARSED" | sed -n '1p')
    CWD=$(echo "$FALLBACK_PARSED" | sed -n '2p')
fi
[ -n "$IS_GIT_PUSH" ] || IS_GIT_PUSH="unknown"

if [ "$IS_GIT_PUSH" = "yes" ] || [ "$IS_GIT_PUSH" = "unknown" ]; then
    if [ ! -x "$SANITIZE_SCRIPT" ]; then
        # 2026-08-14 修复：脱敏扫描主体缺失/不可执行时，旧逻辑直接跳过 if 块、
        # 一路放行到 exit 0——命中 git push 却完全不扫描，是最危险的静默失效。
        # 改为直接阻断，把「环境缺失」显式暴露给调用方，而不是悄悄放行。
        REASON="脱敏脚本缺失/不可执行: $SANITIZE_SCRIPT"
        echo "⛔ Echo Hook 拦截 [pretool-git-push-sanitize]: $REASON" >&2
        emit_block "$REASON"
        exit 2
    fi
    if [ -n "$CWD" ] && [ -d "$CWD" ]; then
        # 收敛到 git 仓库根再扫描；rev-parse 失败（非 git 目录等）则退回解析出的目录
        GIT_ROOT=$(git -C "$CWD" rev-parse --show-toplevel 2>/dev/null) || GIT_ROOT=""
        if [ -n "$GIT_ROOT" ] && [ -d "$GIT_ROOT" ]; then
            cd "$GIT_ROOT"
        else
            cd "$CWD"
        fi
    fi
    RESULT=$("$SANITIZE_SCRIPT" 2>&1 </dev/null) || {
        # python stderr 不再吞掉：非空则落到 ~/.echo/logs/hook-errors.log（复用
        # 共享库的日志函数），stdout 协议（REASON 文本）不变。
        # 2026-08-14 R2 返修（冷眼审查）：mktemp 在极端环境（如 TMPDIR 指向不存在
        # 的目录）可能失败；旧逻辑没有兜底，mktemp 失败时 REASON_ERRFILE 是空
        # 命令替换结果，后续 `2>"$REASON_ERRFILE"` 会重定向到字面量空文件名，
        # 报错但不影响本次阻断结论——仍需保证扫描失败时依旧 exit 2 阻断，不能
        # 因日志基础设施故障连累主流程放行。
        REASON_ERRFILE="$(mktemp "${TMPDIR:-/tmp}/echo-push-sanitize-reason-err.XXXXXX" 2>/dev/null)" || REASON_ERRFILE=""
        REASON_TEXT=$(echo "$RESULT" | python3 -c "
import sys
text = sys.stdin.read().strip().replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"').replace('\n', ' ')
print(text)
" 2>"${REASON_ERRFILE:-/dev/null}")
        REASON_CODE=$?
        [ -n "$REASON_ERRFILE" ] && _lib_resolve_target_repo_log_error "pretool-git-push-sanitize REASON-parse" "$REASON_ERRFILE"
        [ -n "$REASON_ERRFILE" ] && rm -f "$REASON_ERRFILE"
        if [ $REASON_CODE -eq 0 ] && [ -n "$REASON_TEXT" ]; then
            REASON="$REASON_TEXT"
        else
            REASON="脱敏扫描未通过"
        fi
        echo "⛔ Echo Hook 拦截 [pretool-git-push-sanitize]: 脱敏扫描未通过，已阻止 git push" >&2
        echo "原因：$REASON" >&2
        emit_block "Echo 脱敏扫描未通过: $REASON"
        exit 2
    }
fi

exit 0
