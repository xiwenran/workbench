#!/usr/bin/env bash
# 共享库：从 PreToolUse Hook JSON 中定位「git <target_word> 命令实际作用的目录」
#
# 背景：hook JSON 的 cwd 是会话 shell 命令执行前的当前目录，不等于目标 git 子命令
# 实际作用的目录（例：「cd ~/Echo && git push」在 teacher 会话里，cwd 仍是 teacher，
# 若直接拿 cwd 判仓库会扫错/查错仓库）。本库从 pretool-git-push-sanitize.sh 的定位
# 逻辑中抽出，供多个 hook 复用，避免各自维护一份逻辑分叉。
#
# 用法：
#   source "$ECHO_DIR/scripts/shared/lib-resolve-target-repo.sh"
#   PARSED=$(resolve_target_repo_dir "push" <<< "$INPUT") || PARSED=$'unknown\n'
#   STATUS=$(echo "$PARSED" | sed -n '1p')   # yes/no/unknown
#   DIR=$(echo "$PARSED" | sed -n '2p')      # 推荐使用的目录
#
# 参数：
#   $1 = target_word，要匹配的 git 子命令词，如 push（git push）/ commit（git commit）
#   stdin = hook 原始 JSON（herestring `<<< "$INPUT"` 或管道均可；2026-08-14 起改用
#           stdin 传递，不再要求调用方预先 export PRETOOL_HOOK_INPUT——超长命令走
#           环境变量会撞 execve 的 ARG_MAX，stdin 走内核管道不受此限制）
#
# 输出（两行 stdout）：
#   第一行 yes/no/unknown —— 命令是否命中「git <target_word>」
#   第二行推荐目录 —— -C 取值 / cd 前缀累积解析结果 / 解析不可靠或目录不存在时
#                     回退 hook cwd（输入 JSON 里的 cwd 字段）
#
# 找不到/不可靠时永远回退 hook cwd，绝不落到进程 pwd（当前 shell 的实际工作目录
# 与 hook 语义无关，误用会比不解析更危险）。
#
# python 子进程的 stderr 不静默丢弃：非空时追加到 ~/.echo/logs/hook-errors.log
# （目录不存在则建；只追加），stdout 两行协议不变——上一版 2>/dev/null 会把「JSON
# 解析异常」「脚本自身语法错误」这类真实故障和「无匹配项」压成同一种空输出，
# 保险据此静默失效（源：CLAUDE.md「安全过滤器别吞 stderr」教训）。

LIB_RESOLVE_TARGET_REPO_DIR_SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

_lib_resolve_target_repo_log_error() {
    # $1=tag（标识是哪个调用点） $2=stderr 内容所在的临时文件
    local tag="$1" errfile="$2"
    local log_dir="$HOME/.echo/logs"
    local log_file="$log_dir/hook-errors.log"
    [ -s "$errfile" ] || return 0
    mkdir -p "$log_dir" 2>/dev/null || return 0
    # 🟡 返修（冷眼审查）：加大小上限，避免长期运行下无限增长；超过约 1MB 时
    # 截断重开（丢历史保留最新，简单可靠优于滚动切割，这是内部调试日志不是
    # 审计留证）。
    if [ -f "$log_file" ]; then
        local size
        size=$(wc -c < "$log_file" 2>/dev/null | tr -d '[:space:]')
        case "$size" in
            ''|*[!0-9]*) size=0 ;;
        esac
        if [ "$size" -gt 1048576 ]; then
            : > "$log_file" 2>/dev/null
        fi
    fi
    {
        printf '[%s] %s stderr:\n' "$(date '+%Y-%m-%dT%H:%M:%S%z' 2>/dev/null || date)" "$tag"
        cat "$errfile" 2>/dev/null
        printf '\n'
    } >> "$log_file" 2>/dev/null
    return 0
}

resolve_target_repo_dir() {
    local target_word="$1"
    local errfile out code
    errfile="$(mktemp "${TMPDIR:-/tmp}/echo-resolve-target-repo-err.XXXXXX")" || {
        # mktemp 本身失败（极端环境）：退化为原地丢弃 stderr，不因日志基础设施
        # 故障连累主流程；仍照常执行解析。
        TARGET_WORD="$target_word" python3 "$LIB_RESOLVE_TARGET_REPO_DIR_SELF/lib-resolve-target-repo.py" 2>/dev/null
        return $?
    }
    out=$(TARGET_WORD="$target_word" python3 "$LIB_RESOLVE_TARGET_REPO_DIR_SELF/lib-resolve-target-repo.py" 2>"$errfile")
    code=$?
    _lib_resolve_target_repo_log_error "lib-resolve-target-repo.py(target=$target_word)" "$errfile"
    rm -f "$errfile"
    echo "$out"
    return $code
}
