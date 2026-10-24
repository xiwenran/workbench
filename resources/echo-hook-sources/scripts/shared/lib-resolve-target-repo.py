#!/usr/bin/env python3
# 共享库主体：从 PreToolUse Hook JSON 中定位「git <target_word> 命令实际作用的目录」
#
# 从 pretool-git-push-sanitize.sh（HEAD，含 e52a3d1 累积 cd/多行切段/$HOME 白名单/
# 目录存在性回退全部修复）里原地抽出的定位逻辑，把「要匹配的 git 子命令词」从写死
# 的 "push" 改成参数 TARGET_WORD，供 push（pretool-git-push-sanitize.sh）与 commit
# （pretool-roadmap-done-evidence.sh）两个调用方共用，避免逻辑分叉。
#
# 输入：stdin（Hook 原始 JSON）、环境变量 TARGET_WORD（要匹配的 git 子命令词，
# 如 push / commit）。
# 输出：两行 stdout —— 第一行 yes/no/unknown，第二行推荐目录（-C 取值 / cd 前缀
# 累积解析结果 / 解析不可靠或目录不存在时回退 hook cwd）。
#
# 2026-08-14 修复：原先用环境变量 PRETOOL_HOOK_INPUT 传超长 JSON，export 后随整个
# 环境一起传给 python3 子进程，命令超长时会撞 execve 的 ARG_MAX（进程创建即失败，
# exit 126/E2BIG，静默放行了本该扫描的 git push/commit）。改用 stdin 传递——调用方
# 负责把 Hook 原始 JSON 接到本进程 stdin（herestring/pipe 均可），stdin 走内核管道
# 不受 ARG_MAX 限制。
import json
import os
import shlex
import sys

raw = sys.stdin.read()
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

cmd = ""
cwd = ""
if isinstance(data, dict):
    ti = data.get("tool_input", {})
    if isinstance(ti, dict):
        # 🟡 返修（冷眼审查）：command 字段理论上应是字符串，但 hook JSON 是外部
        # 输入，防御性地强制 str()——非字符串类型（如误传数字/列表）时若不转换，
        # 下面 `"git" not in cmd` 会直接抛 TypeError 导致整个脚本崩溃退出（无
        # 输出=等同放行，比明确判定 no 更危险）。
        cmd = str(ti.get("command", "") or "")
    cwd = data.get("cwd", "") or ""

TARGET_WORD = os.environ.get("TARGET_WORD", "push")

# 用 && / || / ; / | 把复合命令切成段，逐段找 git <TARGET_WORD>（cd a && git push 这类
# 前缀里的 cd 目标才是命令实际作用目录，而不是 hook 传来的会话 cwd）
SEPARATORS = {"&&", "||", ";", "|"}
# 跳过 git 全局参数（-C、-c、--git-dir 等带值参数）
OPTS_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace",
                   "--super-prefix", "--exec-path", "--config-env"}


def split_segments(tokens):
    segments = []
    cur = []
    for t in tokens:
        if t in SEPARATORS:
            segments.append(cur)
            cur = []
        else:
            cur.append(t)
    segments.append(cur)
    return segments


def find_git_target(segment, target_word):
    # 在单个命令段中查找 git <target_word>，返回 (是否命中, -C 取值或 None)
    git_idx = -1
    for i, t in enumerate(segment):
        if t == "git" or t.endswith("/git"):
            git_idx = i
            break
    if git_idx < 0:
        return False, None

    dash_c_dir = None
    i = git_idx + 1
    while i < len(segment):
        t = segment[i]
        if t in OPTS_WITH_VALUE:
            if t == "-C" and i + 1 < len(segment):
                dash_c_dir = segment[i + 1]
            i += 2
        elif "=" in t and t.startswith("-"):
            i += 1
        elif t.startswith("-"):
            i += 1
        else:
            break
    if i < len(segment) and segment[i] == target_word:
        return True, dash_c_dir
    return False, None


def is_reliable_cd_arg(arg: str) -> bool:
    # cd -、cd 无参、含变量展开/反引号(chr(96))/通配符的目标判不可靠，保守回退
    if not arg or arg == "-":
        return False
    unreliable_markers = ("$", chr(96), "*", "?", "(", ")")
    return not any(m in arg for m in unreliable_markers)


HOME_ENV = os.environ.get("HOME", "")


def expand_home_prefix(arg: str):
    # 白名单精确放行 $HOME / ${HOME} 前缀（其余 $ 变量仍判不可靠回退）；
    # 命中返回展开后的绝对路径，未命中或 HOME 未知返回 None
    if not HOME_ENV:
        return None
    for prefix in ("${HOME}", "$HOME"):
        if arg == prefix:
            return HOME_ENV
        if arg.startswith(prefix + "/"):
            return HOME_ENV + arg[len(prefix):]
    return None


def resolve_path(path: str, base: str) -> str:
    if path.startswith("~"):
        path = os.path.expanduser(path)
    if not os.path.isabs(path):
        path = os.path.join(base or os.getcwd(), path)
    return os.path.normpath(path)


def split_lines_to_tokens(text: str):
    # 按物理行预切后逐行 shlex；未加分隔符的换行（如 heredoc/多行粘贴命令）
    # 原先会被 shlex.split 当成普通空白吞掉，导致 "cd a\ngit push" 里的 cd
    # 和 git push 落进同一段、cd 前缀识别不到。这里把「行边界」当成隐式 ";"
    # 分隔符插入 token 流；引号内的真实换行（多行字符串）不会被切断——
    # 单行解析因引号未闭合失败时，并入下一行重试，直到闭合或耗尽全部行。
    lines = text.split("\n")
    all_tokens = []
    buf_lines = []
    for line in lines:
        buf_lines.append(line)
        candidate = "\n".join(buf_lines)
        try:
            toks = shlex.split(candidate)
        except ValueError:
            continue
        all_tokens.extend(toks)
        all_tokens.append(";")
        buf_lines = []
    if buf_lines:
        # 到文本结尾仍有引号未闭合，判整体解析失败
        return None
    if all_tokens and all_tokens[-1] == ";":
        all_tokens.pop()
    return all_tokens


def pad_shell_metachars(text: str) -> str:
    # 2026-08-14 修复：shlex 只在空白处断词，"git push;"／"cd X;git push"／
    # "(cd X && git push)" 里未加空格的 ; ( ) 会和相邻 token 粘连（"push;"
    # 不会被识别成独立的 "push"），导致这三种形态的 git push/commit 逃过扫描
    # （静默放行本该拦截的命令，是最危险的一类 fail-open）。这里逐字符扫描，
    # 只在非引号态给未加空格的 ; ( ) 两侧补空格；引号内内容原样保留，不做
    # 任何改动，避免误伤字符串字面量里的这些字符。
    #
    # 2026-08-14 R1 返修（冷眼审查）：同样的粘连问题在 && 与 |／|| 上也存在
    # （"cd X&&git push"／"git push||true"／"git push&&echo ok" 会漏扫，
    # 因为 SEPARATORS 需要 shlex 切出独立的 "&&"/"||"/"|" token）。这里按
    # 「先看是不是连续两个同字符」的方式识别 && 与 ||，各当一个整体补两侧
    # 空格；单个 | 同样补空格（属于 SEPARATORS 之一）。单个 & 明确不动——
    # "2>&1" 这类重定向粘连的单 & 一旦被拆开会破坏原命令语义。
    out = []
    quote = None  # None / "'" / '"'
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        if quote:
            out.append(c)
            if c == quote:
                quote = None
            i += 1
            continue
        if c in ("'", '"'):
            quote = c
            out.append(c)
            i += 1
            continue
        if c in (";", "(", ")"):
            if out and out[-1] != " ":
                out.append(" ")
            out.append(c)
            out.append(" ")
            i += 1
            continue
        if c == "&" and i + 1 < n and text[i + 1] == "&":
            if out and out[-1] != " ":
                out.append(" ")
            out.append("&&")
            out.append(" ")
            i += 2
            continue
        if c == "&":
            # 单个 &（如 2>&1）原样保留，不补空格、不当分隔符处理
            out.append(c)
            i += 1
            continue
        if c == "|" and i + 1 < n and text[i + 1] == "|":
            if out and out[-1] != " ":
                out.append(" ")
            out.append("||")
            out.append(" ")
            i += 2
            continue
        if c == "|":
            if out and out[-1] != " ":
                out.append(" ")
            out.append("|")
            out.append(" ")
            i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


if "git" not in cmd:
    print("no")
    print(cwd)
    sys.exit(0)

try:
    tokens = split_lines_to_tokens(pad_shell_metachars(cmd.strip()))
except Exception:
    tokens = None
if tokens is None:
    # 解析异常但含 git 字样，保守触发扫描，用 hook cwd
    print("unknown")
    print(cwd)
    sys.exit(0)

# 子 shell 分组括号 (...) 只影响执行分组，不改变段内 cd/git 语义；这里已把
# 目标目录识别收窄到"push/commit 段之前的 cd 前缀"，把裸括号当噪声 token
# 剔除即可，不需要额外建模子 shell 边界。
tokens = [t for t in tokens if t not in ("(", ")")]

segments = split_segments(tokens)

target_seg_idx = -1
dash_c_dir = None
for idx, seg in enumerate(segments):
    ok, dc = find_git_target(seg, TARGET_WORD)
    if ok:
        target_seg_idx = idx
        dash_c_dir = dc
        break

if target_seg_idx < 0:
    print("no")
    print(cwd)
    sys.exit(0)

if dash_c_dir is not None:
    # git -C <dir> <target_word>：直接取 -C 的值
    last_base = resolve_path(dash_c_dir, cwd)
else:
    # 累积解析目标段之前所有 cd：每个可靠 cd 基于上一步已解析目录（last_base）
    # 继续解析；遇到不可靠 cd（变量展开等）立即重置回 hook cwd，避免带着错误
    # 基准继续累积（例：cd nested && cd deep && git push 要落到 cwd/nested/deep）
    last_base = cwd
    for seg in segments[:target_seg_idx]:
        if not seg:
            continue
        if seg[0] == "cd":
            if len(seg) == 2:
                home_expanded = expand_home_prefix(seg[1])
                if home_expanded is not None:
                    last_base = resolve_path(home_expanded, last_base)
                elif is_reliable_cd_arg(seg[1]):
                    last_base = resolve_path(seg[1], last_base)
                else:
                    last_base = cwd
            else:
                last_base = cwd

result_dir = last_base
if not os.path.isdir(result_dir):
    # 解析出的目录不存在（如 cd 到不存在的路径）：回退 hook cwd，仍照常扫描
    result_dir = cwd

print("yes")
print(result_dir)
