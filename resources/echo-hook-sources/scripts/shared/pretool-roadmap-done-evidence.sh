#!/usr/bin/env bash
# PreToolUse Hook 共享脚本：提醒「防假✅」—— commit 前检查 roadmap/开发计划类
# md 文件里新增的 ✅ 行是否带回溯信息（Claude / Codex 通用）。
#
# 背景：roadmap / 开发计划文件里 AI 自标 ✅ 但实际未实现的问题反复发生（规则层
# 靠自觉不可靠）。本 hook 在 git commit 前扫描 staged diff，若新增的 ✅ 行落在
# roadmap / 开发计划类文件里，且既没有 commit hash + 「验证」信息，也没有显式
# 「验证豁免:原因」说明，则只提醒，不阻断 commit 或收尾。实际完成依据仍由规则与验收核对。
#
# 触发范围：仅当 Bash 命令是 git commit（含 -m/--amend 等变体）时检查；其余一律
# fail-open 放行，不能因 hook bug 卡死所有 commit。
#
# 测试钩子：PRETOOL_ROADMAP_CHECK_TARGET_CWD 环境变量可覆盖工作目录（单测用）。
#
# 2026-07-21 扩展：Roadmap 结构改造（teacher 试点验证通过）后新增「子文件零状态」
# 组织约定——docs/roadmap/ 及其 pending/ 下的详情子文件不维护状态记号、进度或
# 「下一步」。本 hook 在 Write/Edit 工具调用时（不依赖 git commit 触发）额外提示：
# 目标路径含 /roadmap/ 目录（但不含主文件 docs/roadmap.md 本身——主文件写 🚧 是
# 「先改状态再施工」的合法动作）且写入内容含 🚧 记号或「下一步:」/「下一步：」
# 文字型状态时，写 stderr 提示后退出 0。豁免：写入内容或目标文件头部含「原文快照」声明时整体
# 放行，不做逐行豁免。
set -e

INPUT=$(cat)

# 2026-08-14 R5 返修（冷眼审查）：export 到环境变量再传给 python 子进程，超长
# 命令（如 1.2MB 的 git commit -m）会撞 execve 的 ARG_MAX——更严重的是，一旦
# export，这个大 payload 会随环境变量一起传给本脚本后续*任何*外部命令调用
# （sed、python3、git……不只是直接用到它的那一处），命中即整段脚本后续外部
# 命令全部 E2BIG 失败（真机复现：`/usr/bin/sed: Argument list too long`）。
# 改用临时文件传递：mktemp 建文件写入 $INPUT，python 侧改读文件路径（env 只
# 传路径字符串，不再传大 payload 本身）；mktemp 失败时退化为空路径，下游 python
# 读不到文件内容会走空输入分支（SUBFILE_CHECK 判 no，不拦截，不影响主流程）。
INPUT_FILE="$(mktemp "${TMPDIR:-/tmp}/echo-roadmap-hook-input.XXXXXX" 2>/dev/null)" || INPUT_FILE=""
if [ -n "$INPUT_FILE" ]; then
    printf '%s' "$INPUT" > "$INPUT_FILE" 2>/dev/null || INPUT_FILE=""
fi
export PRETOOL_HOOK_INPUT_FILE="$INPUT_FILE"

# 子文件零状态提示：独立于 git commit 触发，直接对 Write/Edit 工具调用生效。
# 目标路径含 /roadmap/ 目录（不含主文件 docs/roadmap.md 本身）且写入内容出现
# 🚧 记号或「下一步:」/「下一步：」文字型状态时提示；写入内容或目标文件头部
# 含「原文快照」声明时整体豁免。
SUBFILE_CHECK=$(python3 <<'PY' 2>/dev/null
import json, os, re, sys

raw = ""
_input_file = os.environ.get("PRETOOL_HOOK_INPUT_FILE", "")
if _input_file:
    try:
        with open(_input_file, "r", encoding="utf-8", errors="ignore") as f:
            raw = f.read()
    except Exception:
        raw = ""
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

tool = ""
ti = {}
if isinstance(data, dict):
    tool = data.get("tool_name", "") or data.get("tool", "") or ""
    ti = data.get("tool_input", {}) or {}
    if not isinstance(ti, dict):
        ti = {}

if tool not in ("Write", "Edit", "MultiEdit"):
    print("no")
    sys.exit(0)

file_path = ti.get("file_path", "") or ""
norm_path = file_path.replace("\\", "/")

# 只提示 /roadmap/ 目录下的子文件；主文件 docs/roadmap.md 本身不在 /roadmap/
# 目录下（它是 docs/roadmap.md，不是 docs/roadmap/xxx.md），不受本检查影响。
if "/roadmap/" not in norm_path:
    print("no")
    sys.exit(0)

if tool == "Write":
    content = ti.get("content", "") or ""
elif tool == "Edit":
    content = ti.get("new_string", "") or ""
else:
    # MultiEdit: tool_input.edits[] 数组各项的 new_string 字段拼接检查，
    # 顶层没有 content/new_string。
    edits = ti.get("edits", []) or []
    if not isinstance(edits, list):
        edits = []
    parts = []
    for e in edits:
        if isinstance(e, dict):
            parts.append(e.get("new_string", "") or "")
    content = "\n".join(parts)

SNAPSHOT_MARK = "原文快照"
if SNAPSHOT_MARK in content:
    print("no")
    sys.exit(0)

# 目标文件已存在时，其现有头部若已声明「原文快照」，同样整体豁免（针对只改
# 局部内容、头部声明已在文件中的 Edit 场景）。
existing_head = ""
try:
    if os.path.isfile(file_path):
        with open(file_path, "r", encoding="utf-8", errors="ignore") as f:
            existing_head = f.read(2000)
except Exception:
    existing_head = ""

if SNAPSHOT_MARK in existing_head:
    print("no")
    sys.exit(0)

VIOLATION_PATTERN = re.compile(r"🚧|下一步[:：]")
if VIOLATION_PATTERN.search(content):
    print("yes")
    print(file_path)
    sys.exit(0)

print("no")
PY
) || SUBFILE_CHECK=$'unknown\n'

[ -n "$INPUT_FILE" ] && rm -f "$INPUT_FILE"

SUBFILE_STATUS=$(echo "$SUBFILE_CHECK" | sed -n '1p')
SUBFILE_PATH=$(echo "$SUBFILE_CHECK" | sed -n '2p')
[ -n "$SUBFILE_STATUS" ] || SUBFILE_STATUS="unknown"

# 🟡 返修（冷眼审查）：python 子进程本身崩溃（非 JSON 解析异常，那类已在脚本内
# try/except 兜底）时，旧逻辑静默 fallback 到 "no"（放行），无法区分「确认无
# 违规」与「检查失败」。unknown 与 yes 都明确提示，但不阻断；内部异常不能伪称检查通过。
if [ "$SUBFILE_STATUS" = "yes" ] || [ "$SUBFILE_STATUS" = "unknown" ]; then
    if [ "$SUBFILE_STATUS" = "unknown" ]; then
        SUBFILE_REASON="⚠️ Roadmap 子文件状态格式检查内部异常（python 子进程失败），无法确认本次写入是否符合组织约定；本次仅提示，不伪称检查通过。"
    else
        SUBFILE_REASON="⚠️ Roadmap 子文件状态格式提醒：${SUBFILE_PATH} 位于 docs/roadmap/ 详情子文件目录，写入内容含 🚧 记号或「下一步」文字型状态。请核对是否应留在主文件，或为历史内容补「原文快照」声明；本次不阻断。"
    fi
    echo "⚠️ Echo Hook 提醒 [pretool-roadmap-done-evidence]: 子文件状态格式（不阻断）" >&2
    echo "$SUBFILE_REASON" >&2
    exit 0
fi

# 命令解析 + 识别 git commit + 定位 commit 实际作用目录：委托共享库
# scripts/shared/lib-resolve-target-repo.sh（与 push 脱敏 hook 共用同一套
# cd/-C 解析逻辑）。
#
# 2026-08-14 修复：旧逻辑直接拿 hook JSON 的 cwd 字段判仓库，等同 push hook
# 同款缺陷——「cd ~/Echo && git commit ...」在 teacher 会话里，cwd 仍是
# teacher，会拿 teacher 仓库的暂存 diff 去查✅证据，查错仓库。现在改用共享库
# 解析出的「commit 实际作用目录」；解析不可靠时该库保守回退 hook cwd，行为
# 不倒退。
ECHO_DIR_FOR_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 2026-08-14 R3 返修（冷眼审查）：source 前先做存在性 + 语法预检（bash -n），
# 避免共享库缺失/损坏时 `source` 本身在 `set -e` 下把脚本带崩溃退出（无 JSON
# 输出）。本 hook 是「防假✅」闸门，设计上本就是 fail-open（宁可放行也不能因
# hook bug 卡死所有 commit）——lib 不可用时直接按其 fail-open 设计放行，不再
# 尝试任何 cd/-C 解析或 diff 检查（没有可靠目录信息，硬查会查错仓库）。
LIB_OK=0
if [ -f "$ECHO_DIR_FOR_LIB/lib-resolve-target-repo.sh" ] && bash -n "$ECHO_DIR_FOR_LIB/lib-resolve-target-repo.sh" 2>/dev/null; then
    if source "$ECHO_DIR_FOR_LIB/lib-resolve-target-repo.sh" 2>/dev/null; then
        LIB_OK=1
    fi
fi
if [ "$LIB_OK" != "1" ]; then
    exit 0
fi

# 共享库 2026-08-14 起改用 stdin 传 JSON（避免超长命令撞 ARG_MAX），此处沿用
# 本文件已读入的 $INPUT。
PARSED=$(resolve_target_repo_dir "commit" <<< "$INPUT") || PARSED=$'no\n'

IS_GIT_COMMIT=$(echo "$PARSED" | sed -n '1p')
CWD=$(echo "$PARSED" | sed -n '2p')
[ -n "$IS_GIT_COMMIT" ] || IS_GIT_COMMIT="no"

# unknown（解析异常）与 yes 一样保守触发检查，语义等价旧版「解析异常但含
# git commit 字样，保守触发检查」分支。
if [ "$IS_GIT_COMMIT" != "yes" ] && [ "$IS_GIT_COMMIT" != "unknown" ]; then
    exit 0
fi

TARGET_CWD="${PRETOOL_ROADMAP_CHECK_TARGET_CWD:-$CWD}"
if [ -n "$TARGET_CWD" ] && [ -d "$TARGET_CWD" ]; then
    cd "$TARGET_CWD" 2>/dev/null || true
fi

# 2026-08-14 R4 返修（冷眼审查）：收敛到 git 仓库根再扫描——`git diff -- '*.md'`
# 的 pathspec 是相对当前目录解析的，不是相对仓库根；「cd <repo>/sub && git
# commit」若不收敛到仓库根，pathspec 会被当前子目录限死范围，漏查仓库根或
# 其他子目录下真正违规的 ✅ 行（真实复现：repoB/sub 场景漏拦）。rev-parse
# 失败（非 git 目录等）时保持原目录，交给下面的 fail-open 判断处理。
R=$(git rev-parse --show-toplevel 2>/dev/null) && cd "$R"

# fail-open：非 git 仓库直接放行
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

DIFF=$(git diff --cached -U0 -- '*.md' 2>/dev/null) || exit 0
[ -n "$DIFF" ] || exit 0

# 2026-08-14 R5 返修（冷眼审查）：同 PRETOOL_HOOK_INPUT，export 大 diff 内容到
# 环境变量会连累后续所有外部命令 exec（E2BIG）；改走临时文件传递。
DIFF_FILE="$(mktemp "${TMPDIR:-/tmp}/echo-roadmap-diff.XXXXXX" 2>/dev/null)" || DIFF_FILE=""
if [ -n "$DIFF_FILE" ]; then
    printf '%s' "$DIFF" > "$DIFF_FILE" 2>/dev/null || DIFF_FILE=""
fi
export PRETOOL_ROADMAP_DIFF_FILE="$DIFF_FILE"
REPORT=$(python3 <<'PY' 2>/dev/null
import os
import re

diff_text = ""
_diff_file = os.environ.get("PRETOOL_ROADMAP_DIFF_FILE", "")
if _diff_file:
    try:
        with open(_diff_file, "r", encoding="utf-8", errors="ignore") as f:
            diff_text = f.read()
    except Exception:
        diff_text = ""

FILENAME_PATTERN = re.compile(r"roadmap|development-plan|gap-fix-plan|施工计划|开发计划", re.IGNORECASE)
HASH_PATTERN = re.compile(r"\b[0-9a-f]*[a-f][0-9a-f]{6,39}\b", re.IGNORECASE)
SNAPSHOT_MARK = "原文快照"


def is_snapshot_exempt_subfile(path: str) -> bool:
    """docs/roadmap/ 子目录下（不含主文件 docs/roadmap.md 本身）、且文件头部
    （前 2000 字符）声明「原文快照」的文件，commit 阶段防假✅检查整体豁免。
    主文件与其他文件不受影响：主文件不含 "/roadmap/" 子串（是 roadmap.md 不是
    roadmap/xxx.md），不会进入这条判断。
    """
    norm_path = (path or "").replace("\\", "/")
    if "/roadmap/" not in norm_path:
        return False
    try:
        with open(norm_path, "r", encoding="utf-8", errors="ignore") as f:
            head = f.read(2000)
    except Exception:
        return False
    return SNAPSHOT_MARK in head


current_file = None
in_target_file = False
line_no_new = 0
violations = []

for raw_line in diff_text.splitlines():
    if raw_line.startswith("+++ "):
        path = raw_line[4:].strip()
        if path.startswith("b/"):
            path = path[2:]
        current_file = path
        in_target_file = bool(FILENAME_PATTERN.search(path or "")) and not is_snapshot_exempt_subfile(path)
        line_no_new = 0
        continue
    if raw_line.startswith("@@"):
        m = re.search(r"\+(\d+)", raw_line)
        if m:
            line_no_new = int(m.group(1)) - 1
        continue
    if raw_line.startswith("+++") or raw_line.startswith("---"):
        continue
    if raw_line.startswith("+"):
        line_no_new += 1
        if not in_target_file:
            continue
        content = raw_line[1:]
        if "✅" not in content:
            continue
        if "验证豁免:" in content or "验证豁免：" in content:
            continue
        has_hash = bool(HASH_PATTERN.search(content))
        has_verify_word = "验证" in content
        if has_hash and has_verify_word:
            continue
        violations.append((current_file, line_no_new, content.strip()))
    elif raw_line.startswith("-"):
        continue
    else:
        line_no_new += 1

if violations:
    lines = []
    for f, ln, content in violations:
        snippet = content if len(content) <= 80 else content[:80] + "..."
        lines.append(f"{f}:{ln} 「{snippet}」")
    print("VIOLATIONS")
    print("\n".join(lines))
else:
    print("OK")
PY
) || REPORT=$'VIOLATIONS\n(内部检查异常：python 子进程失败，无法自动核验本次改动是否含缺证据的 ✅ 行)'
[ -n "$DIFF_FILE" ] && rm -f "$DIFF_FILE"

STATUS=$(echo "$REPORT" | head -n1)

# 🟡 返修（冷眼审查）：python 子进程崩溃时，旧逻辑静默 fallback 到 "OK"（放行），
# 无法区分「确认无违规」与「检查失败」——防假✅ hook 存在的意义就是不信任自评，
# 检查本身失败时也按提示分支处理，DETAIL 会带上「内部检查异常」，与真实缺项文案区分开。
if [ "$STATUS" = "VIOLATIONS" ]; then
    DETAIL=$(echo "$REPORT" | tail -n +2)
    REASON="⚠️ 防假✅ 提醒：以下 roadmap/开发计划文件新增 ✅ 行缺少建议的回溯信息（commit hash + 「验证:...」，或「验证豁免:原因」）：${DETAIL}。请核对该项确有实际产物或结果依据；格式缺项不阻断本次 commit。"
    echo "⚠️ Echo Hook 提醒 [pretool-roadmap-done-evidence]: 新增 ✅ 行回溯信息不完整（不阻断）" >&2
    echo "$REASON" >&2
    exit 0
fi

exit 0
