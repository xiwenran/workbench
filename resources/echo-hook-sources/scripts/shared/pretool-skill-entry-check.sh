#!/usr/bin/env bash
# PreToolUse Hook 共享脚本：任务入口 skill 优先检查 + Skill 归属检查
# 触发条件（任务入口检查）：
#   - 当前调用是 Bash/Edit/Write/MultiEdit/apply_patch
#   - 近 1 条用户消息含批量任务触发词
#   - 本 session transcript 没出现过对应 SKILL.md 的 Read
# 触发条件（Skill 归属检查）：按 tool_input 动作判定，不再按用户消息关键词——
#   Bash 命令段首 token 是写命令（mkdir/ln/cp/mv/touch/tee/rsync/install）且该段
#   引用三个全局 skills 目录，或重定向目标落在全局 skills 目录；
#   Edit/Write/MultiEdit/apply_patch 目标路径在全局 skills 目录下且文件当前不存在（= 新建）。
# 行为：命中明确流程/Skill 入口缺失或真实创建动作时阻断；避免绕过入口 Skill / 形成孤立 Skill
# 逃生口：用户最近一条消息含「跳过 skill 检查」「我知道我在做什么」→ 放行

set -euo pipefail

INPUT=$(cat)
export PRETOOL_HOOK_INPUT="$INPUT"

python3 <<'PY'
import json, os, sys, re, shlex
from pathlib import Path

raw = os.environ.get("PRETOOL_HOOK_INPUT", "")
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

tool_name = data.get("tool_name", "") or ""
transcript_path = data.get("transcript_path", "") or ""
is_codex_env = os.environ.get("CODEX", "") == "1"


# ────────────────────────────────────────────────────────────────────
# 多信号子代理判定（第十七期闸门 4 单 A，对齐 precheck-self-claim.sh）
#
# 与 scripts/shared/precheck-self-claim.sh 的 is_subagent_context 保持同款语义，
# 改一处须同步另一处。
#
# 背景：agent_id 字段在 tool_name ∈ {Task, Agent} 的 hook 输入里出现与否不稳定
# （第十六期闸门 5a 真机采样发现单信号反噬）。已知更稳定的第二信号：子代理的
# transcript_path 指向 .claude/projects/<proj>/subagents/agent-<id>.jsonl 这种
# 路径形态，主会话 transcript 不落在 subagents/ 目录下。
#
# 用路径分段匹配（normpath + expanduser + split(os.sep)）而非裸子串，避免用户
# 自建同名目录（如 ~/my-subagents-notes/）被误判为子代理上下文。
#
# 保底：agent_id 和 transcript_path 两个信号都缺失/不匹配 → 判定为非子代理上下文，
# 维持原有 fail-open（不误伤主会话）。
#
# Codex 端诚实边界（第十七期闸门 4 单 A 调研结论）：Codex CLI 会话落盘在
# ~/.codex/sessions/<年>/<月>/<日>/rollout-<timestamp>-<uuid>.jsonl，没有
# "subagents/" 路径段这种约定；Codex 侧的"子代理"（.codex/agents/*.toml，
# 如 echo_worker/echo_writer）是另起一个独立 Codex CLI 进程/会话执行，其
# PreToolUse hook 输入同样不含 agent_id 顶层字段。即两个信号在 Codex 端均不
# 可判定，Codex 端子代理场景目前无法与主会话区分，行为退化为与主会话同款
# 硬拦（见 tests/test_codex_block_protocol.py::test_codex_subagent_form_undetectable_still_hard_blocks
# 钉桩用例）。这不是遗漏，是没有可用信号时不伪造判定；未来 Codex 侧若新增
# 可靠的子代理标识字段，需要回来补第三个信号分支。
def is_subagent_context(payload):
    agent_id = payload.get("agent_id", "") or ""
    if agent_id:
        return True
    tpath = payload.get("transcript_path", "") or ""
    if not isinstance(tpath, str) or not tpath:
        return False
    try:
        normalized = os.path.normpath(os.path.expanduser(tpath))
    except Exception:
        return False
    return "subagents" in normalized.split(os.sep)


# 子代理场景下「任务入口检查」（SKILL_MAP 命中）降级为软提醒，不硬 deny/block：
# 子代理是被主会话派单派发的执行末端，派单本身已过主会话判断该走哪个 skill；
# 派单背景文本顺带出现的其它 skill 触发词不应把子代理的 Bash/Edit 锁死——
# 且「跳过 skill 检查」逃生口检测的是 user 角色消息文本，子代理没有能力生成新的
# user 消息来触发它，一旦被锁死没有恢复手段（2026-07-04 真实事故）。
# 「Skill 归属检查」（真实创建动作）风险更高，子代理场景不降级，继续硬拦。
is_subagent_ctx = is_subagent_context(data)


def emit_block(message: str) -> None:
    if is_codex_env:
        print(json.dumps({"decision": "block", "reason": message}, ensure_ascii=False))
    else:
        print(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": message,
            }
        }, ensure_ascii=False))
    sys.exit(0)


def emit_stderr_summary(level: str, scene: str, reason: str, action: str) -> None:
    icon = "⛔" if level == "block" else "⚠️"
    label = "Echo Hook 拦截" if level == "block" else "Echo Hook 提醒"
    lines = [
        f"{icon} {label} [pretool-skill-entry/{scene}]",
        f"原因：{reason}",
        f"怎么办：{action}",
    ]
    print("\n".join(lines), file=sys.stderr)


# 只关心可能动手的工具
if tool_name not in ("Bash", "Edit", "Write", "MultiEdit", "apply_patch", "ApplyPatch"):
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

# 触发词 → 入口 skill 映射
SKILL_MAP = [
    # (关键词正则, skill 名, SKILL.md 路径关键字)
    (r"PPT.*笔记|笔记.*PPT|批量.*笔记|做.*笔记.*发", "zhifa-pipeline", "zhifa-pipeline"),
    (r"上传.*知发|发布.*小红书|发布.*抖音|笔记.*上传|上传.*笔记|排期.*发布", "zhifa-upload", "zhifa-upload"),
    (r"PPT.*转.*图|Word.*转.*图|文档.*转.*图|资料.*导出|批量.*导出.*PPT|课件.*转.*图", "material-exporter", "material-exporter"),
    (r"融景|合成图|嵌入大屏|PPT嵌入", "rongjing", "rongjing"),
    (r"教师.*逐字稿|课件.*逐字稿|课件.*讲稿|教师讲稿", "teacher-script", "teacher-script"),
    (r"课件.*二创|PPT.*原创化|课件.*原创化|PPT.*背景润色|替换.*课件.*背景|复习课件.*改版|课件.*改版", "teacher-ppt-redesign", "teacher-ppt-redesign"),
    (r"生成.*封面|封面.*生成|粉色.*封面|同款.*封面|封面图|emoji.*换|换.*emoji|小红书.*封面|笔记.*封面", "teacher-cover-imagegen", "teacher-cover-imagegen"),
    (r"全链路.*发布|一键.*发布.*笔记|做完.*发布", "zhifa-pipeline", "zhifa-pipeline"),
    # review / obsidian-capture / roundtable（软提醒场景：这三个 skill 主要靠 /skill 工具调用，
    # 此处只拦"明确指向派 reviewer 做独立审查 / 写入 Obsidian / 启动圆桌"的高置信度意图，
    # 避免把日常"检查一下""记录一下"这类口语误拦。）
    (r"冷眼审查|派.*review.*审|派.*reviewer|独立.*审查.*产出|审查.*diff|对.*产出.*做.*审查", "review", "review"),
    (r"记录到\s*[Oo]bsidian|写入\s*[Oo]bsidian|写入\s*PersonalWiki|记录到\s*PersonalWiki|归档到\s*[Oo]bsidian|沉淀到\s*[Oo]bsidian|捕获到\s*[Oo]bsidian", "obsidian-capture", "obsidian-capture", True),
    (r"圆桌讨论|三省会议|方案评审.*多.*角度|多.*角度.*分析.*方案|帮我.*分析.*方案.*多.*角度", "roundtable", "roundtable"),
]

if not transcript_path or not os.path.exists(transcript_path):
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

# 扫 transcript，收集：
# - 最近 N 条用户消息
# - 已 Read 过的 SKILL.md 路径
# 兼容两种 transcript 格式：
#   Claude: 每行 {"message": {"role": ..., "content": [...]}}
#   Codex:  每行 {"type": "event_msg"/"response_item", "payload": {...}}
#           用户消息在 event_msg/user_message 和 response_item/message(role=user)，
#           文件读取在 response_item/function_call(arguments) 与 custom_tool_call(input)
recent_user = []
read_paths = []


def business_user_text(message, event):
    """Keep actual business text while excluding instruction/context frames."""
    if event.get("isMeta") is True or message.get("isMeta") is True:
        return ""
    content = message.get("content", message.get("message", ""))
    if isinstance(content, str):
        content = [{"type": "input_text", "text": content}]
    if not isinstance(content, list):
        return ""
    metadata = message.get("internal_chat_message_metadata_passthrough")
    kinds = metadata.get("content_item_kinds", []) if isinstance(metadata, dict) else []
    if not isinstance(kinds, list):
        kinds = []  # Older message formats use role and explicit context prefixes.
    context_prefixes = ("agents_md.", "environment", "skills.", "skill.", "developer.", "system.")
    if kinds and all(isinstance(k, str) and k.startswith(context_prefixes) for k in kinds):
        return ""
    texts = []
    for index, block in enumerate(content):
        if not isinstance(block, dict) or block.get("type") not in {"text", "input_text"}:
            continue
        if len(kinds) == len(content) and isinstance(kinds[index], str) and kinds[index].startswith(context_prefixes):
            continue
        text = block.get("text", "") or ""
        if text.lstrip().startswith(("# AGENTS.md instructions", "# CLAUDE.md instructions", "<environment_context>", "<skills_instructions>", "Base directory for this skill:")):
            continue
        if text:
            texts.append(text)
    return "\n".join(texts)


try:
    with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue

            # ── Claude 格式 ──
            msg = ev.get("message", {})
            if isinstance(msg, dict) and msg:
                role = msg.get("role")
                content = msg.get("content", [])
                if role == "user":
                    text = business_user_text(msg, ev)
                    if text:
                        recent_user.append(text)
                if isinstance(content, list):
                    for block in content:
                        if not isinstance(block, dict):
                            continue
                        btype = block.get("type")
                        if btype == "tool_use" and block.get("name") == "Skill":
                            # Skill 工具调用等价于"已读过对应 SKILL.md"
                            ti = block.get("input", {}) or {}
                            sk = ti.get("skill", "") or ""
                            if sk:
                                read_paths.append(f"skills/{sk}/SKILL.md")
                        if btype == "tool_use" and block.get("name") == "Read":
                            ti = block.get("input", {}) or {}
                            fp = ti.get("file_path", "") or ""
                            read_paths.append(fp)

            # ── Codex 格式 ──
            payload = ev.get("payload", {})
            if isinstance(payload, dict) and payload:
                ev_type = ev.get("type")
                ptype = payload.get("type")
                if ev_type == "event_msg" and ptype == "user_message":
                    text = business_user_text(payload, ev)
                    if text:
                        recent_user.append(text)
                elif ev_type == "response_item":
                    if ptype == "message" and payload.get("role") == "user":
                        text = business_user_text(payload, ev)
                        if text:
                            recent_user.append(text)
                    elif ptype in ("function_call", "custom_tool_call"):
                        args = payload.get("arguments") or payload.get("input") or ""
                        if isinstance(args, str) and "SKILL.md" in args:
                            for m in re.findall(r"[^\s\"'\\,;]+SKILL\.md", args):
                                read_paths.append(m)
except Exception:
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

recent_user = recent_user[-1:]  # 第 1 层：窗口收到最近 1 条，避免旧消息（含触发词粘贴）污染后续无关操作（历史污染修复）
joined_user = "\n".join(recent_user)
joined_reads = "\n".join(read_paths)

# 逃生口
if re.search(r"跳过\s*skill\s*检查|我知道我在做什么|skip\s*skill\s*check", joined_user, re.IGNORECASE):
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

skill_registry_read = "project-registry.yml" in joined_reads

# ── Bash 只读命令豁免（窄口）──
# 目的：消除 wc/cat/grep/date 等纯只读命令被误拦的问题。
# 前移到归属检查之前：只读命令（含 ls ~/.claude/skills/ 这类只读引用）不应被归属检查拦截。
# 注意：这是保守窄口，复杂管道（变量拼接路径、间接调用、子shell）不保证完全覆盖，
#       目的只是消除最常见的只读命令误拦，不是通用 Bash 命令解析器。
_READONLY_CMDS = frozenset([
    "wc", "cat", "head", "tail", "less", "more",
    "grep", "egrep", "fgrep", "rg", "ag",
    "ls", "find", "fd", "stat", "file", "du", "df",
    "echo", "printf", "pwd", "cd", "date", "cal",
    "tree", "realpath", "dirname", "basename", "readlink",
    "cksum", "md5", "md5sum", "shasum", "sha1sum", "sha256sum",
    "sort", "uniq", "cut", "column", "nl", "tac", "comm",
    "diff", "cmp", "awk", "sed",
    "jq", "yq", "xxd", "od",
    "true",
])

# 检索/读取类命令族：_READONLY_CMDS 去掉输出型/无副作用型命令后的子集。
# 仅这些命令的重定向到临时/无害目标才豁免——输出型命令（echo/printf 等）
# 一旦出现重定向就是真实写文件（如 echo hi > /tmp/f.txt），不属于检索输出，仍判非只读。
_SCAN_CMDS = _READONLY_CMDS - frozenset({"echo", "printf", "pwd", "cd", "date", "cal", "true"})

# 写入信号：命中任一则非只读，不豁免
# 注意：重定向（>/>>）不在此处统一判定——是否算写入信号交给 _has_non_temp_redirect
# 按重定向目标是否落在临时目录/无害目标（/dev/null、fd 复制、~/Downloads/_temp/ 等）区分，
# 详见 _has_non_temp_redirect 及其在 _is_readonly_bash 中的调用点。
_WRITE_SIGNALS = re.compile(
    r"(?:^|[\s;|&])tee(?:\s|$)|sed\s+.*-i|perl\s+.*-p?i|perl\s+-i",
    re.MULTILINE,
)

# python -c 内联脚本的写入信号（2026-07-17 补，配合 _is_readonly_bash 的 python 窄口）
# 命中任一 → 该 python -c 不算只读。宁可漏放行（继续拦），不可误放行：
# 覆盖文件写、shutil/os 副作用、子进程、图像保存（PIL .save）、eval/exec 等。
_PY_WRITE_SIGNALS = re.compile(
    r"\bopen\s*\([^)]*['\"][rbt]*[wax]"      # open(..., 'w'/'a'/'x') 各种模式组合
    r"|\.write\s*\(|\.writelines\s*\(|\.save\s*\(|\.to_csv\s*\(|\.to_excel\s*\("
    r"|\bshutil\.|\bos\.(?:remove|unlink|rmdir|mkdir|makedirs|rename|replace|symlink|chmod|chown)\b"
    r"|\bsubprocess\b|\bos\.system\b|\bos\.popen\b|\bPopen\b"
    r"|\bpathlib\b.*\b(?:write_text|write_bytes|mkdir|unlink|rename)\b"
    r"|\bwrite_text\s*\(|\bwrite_bytes\s*\("
    r"|\beval\s*\(|\bexec\s*\("
    r"|\bpickle\.dump|\bjson\.dump\s*\("
)

# 临时目录/无害重定向目标前缀（expanduser 后的绝对路径判断用）
_TEMP_REDIRECT_PREFIXES = (
    "/tmp/",
    "/private/tmp/",
    os.path.expanduser("~/Downloads/_temp/"),
)


def _is_harmless_redirect_target(target: str) -> bool:
    """判断单个重定向目标是否为临时/无害目标。"""
    if not target:
        return True
    if target == "/dev/null":
        return True
    if target.startswith("&"):
        # fd 复制，如 2>&1 / >&2
        return True
    try:
        target_abs = os.path.expanduser(target)
    except Exception:
        return False
    # 路径归一化：防 `..` 穿越绕过临时目录豁免（如 /tmp/../etc/passwd 归一为
    # /etc/passwd，不再 startswith /tmp/ → 判非临时 → 判写 → 仍拦）。
    # normpath 是纯字符串归一、不碰文件系统，安全。
    target_abs = os.path.normpath(target_abs)
    if any(target_abs.startswith(p) for p in _TEMP_REDIRECT_PREFIXES):
        return True
    parts = target_abs.split(os.sep)
    if ".tmp" in parts or "scratchpad" in parts:
        return True
    return False


def _has_non_temp_redirect(cmd: str) -> bool:
    """判断 cmd 是否存在应判「写入」的重定向（返回 True = 非只读）。

    背景（Bug①-b）：脱敏扫描类命令常见 `grep ... > /tmp/scan.txt` 这类写到
    临时目录的重定向，此前 _WRITE_SIGNALS 里的 `>>?` 分支把任何重定向都判
    非只读，导致这类只读检索命令被误拦。

    豁免（返回 False）只在同时满足两条时成立：
      ① 全部重定向目标都是临时/无害目标（/dev/null、fd 复制、/tmp、
         /private/tmp、~/Downloads/_temp/、路径段含 .tmp 或 scratchpad）；
      ② 每个段首命令都属于检索/读取类命令族 _SCAN_CMDS。
    只要有非临时目标，或存在段首命令不在 _SCAN_CMDS（如 echo/printf 这类
    输出型命令，`echo hi > /tmp/f.txt` 是真实写文件而非检索输出），就返回
    True（判非只读）。前缀 sudo/env/VAR= 不剥离，保守即可。
    """
    redirects = re.findall(r">>?\s*([^\s;|&]+)", cmd)
    if not redirects:
        return False
    # ① 任一重定向目标非临时/无害 → 判写
    if any(not _is_harmless_redirect_target(t) for t in redirects):
        return True
    # ② 目标全无害，但需确认每个段首命令都是检索/读取族，否则（如 echo）仍判写
    for seg in re.split(r"[|&;\n]+", cmd):
        seg = seg.strip()
        if not seg:
            continue
        first = seg.split()
        if not first:
            continue
        cmd_name = os.path.basename(first[0])
        if cmd_name not in _SCAN_CMDS:
            return True
    return False

# shlex 分词后，标点 token 视为段分隔符（管道/与/或/分号）
_SHELL_SEPARATOR_TOKENS = frozenset(["|", "||", "&", "&&", ";"])

# git 只读子命令白名单（保守窄口，只放明确无写风险的子命令）
# 其余 git 子命令（add/commit/push/rm/mv/checkout/reset/clean/config/branch/
# tag/remote/fetch/pull/... 因带参可写）一律判非只读；裸 `git`（无子命令）判非只读。
_GIT_READONLY_SUBCMDS = frozenset([
    "grep", "log", "show", "diff", "status", "blame",
    "ls-files", "ls-tree", "cat-file", "rev-parse",
    "describe", "shortlog", "reflog", "whatchanged",
])


def _has_unsafe_command_substitution(cmd: str) -> bool:
    """判断 cmd 中是否存在「非单引号保护」的 $()/反引号命令替换。

    bash 语义：单引号内不做任何展开（$() 和反引号都是字面量）；
    双引号内和未加引号处，$()/反引号会被 shell 真实执行 → 视为非只读执行信号。
    手写状态机而非正则：需要精确区分单引号/双引号语境，逐字符扫描最可靠。
    """
    in_single = False
    in_double = False
    i, n = 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if in_single:
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_double = False
                i += 1
                continue
            if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
                return True
            if ch == "`":
                return True
            i += 1
            continue
        # 不在任何引号内
        if ch == "'":
            in_single = True
            i += 1
            continue
        if ch == '"':
            in_double = True
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            return True
        if ch == "`":
            return True
        i += 1
    return False


def _is_readonly_bash(cmd: str) -> bool:
    """判断 Bash 命令是否为纯只读命令（保守窄口）。

    用 shlex 做真正的 shell 级分词（正确处理引号、转义、标点分隔符），
    替代旧版「遮罩引号字面量再用正则切分」的简单字符替换实现。
    旧实现已知漏报：引号内 $()/反引号命令替换会被遮罩连带放行（非期望行为）。
    修复方向：收紧漏报——引号内命令替换视为执行信号，判非只读。
    """
    if not cmd.strip():
        return False
    # 1. 检查写入信号
    if _WRITE_SIGNALS.search(cmd):
        return False
    # 1b. 重定向目标非临时目录/无害目标 → 视为写入信号，非只读
    if _has_non_temp_redirect(cmd):
        return False
    # 2. 引号内命令替换（非单引号保护）→ 视为执行信号，非只读
    if _has_unsafe_command_substitution(cmd):
        return False
    # 3. shlex 分词：换行先归一为分号（shlex 把换行当空白，不当分隔符；
    #    quoted 内的换行归一后仍留在同一 token 内，不影响引号语义）
    normalized = cmd.replace("\n", ";")
    try:
        lexer = shlex.shlex(normalized, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:
        # 未闭合引号等畸形命令 → 保守方向判非只读（block 优先于误放行）
        return False
    # 4. 按标点分隔符 token 切段，检查每段首 token（命令名）是否在只读白名单
    segments = []
    current = []
    for tok in tokens:
        if tok in _SHELL_SEPARATOR_TOKENS:
            segments.append(current)
            current = []
        else:
            current.append(tok)
    segments.append(current)
    for segment in segments:
        if not segment:
            continue
        # 4a. 剥离变量赋值前缀（2026-07-17 补）
        # `F=~/path; grep -n x "$F"` 这类写法，段首 token 是 `F=~/path` 而非命令名，
        # 原实现直接查白名单 → 判非只读 → 只读检索被误拦（2026-07-17 真机复现多次）。
        # 只剥离形如 NAME=... 的合法赋值前缀（NAME 限 [A-Za-z_][A-Za-z0-9_]*），
        # 剥完若整段只剩赋值（纯赋值段，如 `F=/tmp/x`），无命令执行 → 视为只读段。
        while segment and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", segment[0], re.DOTALL):
            segment = segment[1:]
        if not segment:
            continue
        first_token = segment[0]
        # 去掉路径前缀（如 /usr/bin/wc → wc）
        cmd_name = os.path.basename(first_token)
        # sudo → 非只读
        if cmd_name == "sudo":
            return False
        # 4b. python -c 只读窄口（2026-07-17 补）
        # 背景：`python3 -c "统计字数"` 这类纯检索被判非只读误拦；但 python 能写文件，
        # 不能整体放进 _READONLY_CMDS。窄口：只有 -c 内联脚本、且脚本文本里不含任何
        # 写入信号时才算只读。跑脚本文件（python3 x.py）一律判非只读——脚本内容不可见。
        # 保守方向：宁可漏放行（继续拦），不可误放行。
        if cmd_name in ("python", "python3"):
            if len(segment) < 3 or segment[1] != "-c":
                return False  # 非 -c 形式（含跑 .py 文件）→ 判非只读
            script = " ".join(segment[2:])
            if _PY_WRITE_SIGNALS.search(script):
                return False
            continue
        if cmd_name == "git":
            # git 需要看第二个 token（子命令）判断只读性，不能直接查 _READONLY_CMDS
            if len(segment) < 2:
                return False  # 裸 git（无子命令）判非只读
            subcmd = segment[1]
            if subcmd not in _GIT_READONLY_SUBCMDS:
                return False
            continue
        if cmd_name not in _READONLY_CMDS:
            return False
    return True


if tool_name == "Bash":
    bash_cmd = (data.get("tool_input", {}) or {}).get("command", "") or ""
    if _is_readonly_bash(bash_cmd):
        print(json.dumps({"continue": True}, ensure_ascii=False))
        sys.exit(0)


# 第 2 层：从 tool_input 提取目标文件路径
def extract_target_path(data: dict) -> str:
    """从 tool_input 中提取目标文件路径。
    支持：
    - apply_patch/ApplyPatch：解析 patch 头中的 '*** Update/Add/Delete File: <path>'
    - Edit/Write/MultiEdit：tool_input.file_path
    - Bash：不提取（Bash 命令不做路径过滤）
    """
    ti = data.get("tool_input", {}) or {}
    tn = data.get("tool_name", "") or ""
    if tn in ("Edit", "Write"):
        fp = ti.get("file_path", "") or ""
        if fp:
            return os.path.expanduser(fp)
    if tn == "MultiEdit":
        fp = ti.get("file_path", "") or ""
        if fp:
            return os.path.expanduser(fp)
    if tn in ("apply_patch", "ApplyPatch"):
        patch = ti.get("patch", "") or ti.get("input", "") or ti.get("command", "") or ""
        if isinstance(patch, str):
            m = re.search(r"^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$", patch, re.MULTILINE)
            if m:
                return os.path.expanduser(m.group(1).strip())
    return ""


# ── Skill 归属检查：动作判定（tool_input 而非用户消息关键词）──
# 三个全局 skills 目录（两种形态：未展开写法用正则匹配命令文本；展开后前缀用于路径判断）
# 家目录用运行时真实路径拼进正则（不写死用户名字面量，兼顾脱敏扫描与跨平台；
# 其他用户家目录下的 skills 路径不识别，属诚实边界）
_HOME_ESCAPED = re.escape(os.path.expanduser("~"))
_SKILLS_DIR_TEXT_PAT = re.compile(
    rf"(?:~|\$HOME|\$\{{HOME\}}|{_HOME_ESCAPED})/\.(?:claude|agents|codex)/skills/",
    re.IGNORECASE,
)
_SKILLS_DIR_PREFIXES = [
    os.path.expanduser(f"~/.{base}/skills/") for base in ("claude", "agents", "codex")
]
_SKILL_WRITE_CMDS = frozenset(["mkdir", "ln", "cp", "mv", "touch", "tee", "rsync", "install"])


def detect_skill_creation_action(data: dict) -> bool:
    """判定本次 tool 调用是否为真实的 skill 创建动作。
    Bash：某段命令首 token 是写命令且该段引用全局 skills 目录；或重定向目标落在全局 skills 目录。
    Edit/Write/MultiEdit/apply_patch：目标路径在全局 skills 目录下且文件当前不存在（= 新建）。
    只读引用（grep/ls/cat 参数里出现 skills 路径）不算创建。
    诚实边界：变量拼接路径、相对路径写入（cd 进目录后再建）、git clone 等命令性写入、
    python 间接写入识别不了，靠规则层兜底；sudo/env/VAR= 前缀会剥离后再识别。
    """
    tn = data.get("tool_name", "") or ""
    ti = data.get("tool_input", {}) or {}
    if tn == "Bash":
        cmd = ti.get("command", "") or ""
        if not cmd:
            return False
        # 重定向目标落在 skills 目录
        for m in re.finditer(r">{1,2}\s*([^\s;|&]+)", cmd):
            if _SKILLS_DIR_TEXT_PAT.search(m.group(1)):
                return True
        # 分段检查：写命令 + 段内引用 skills 目录
        for seg in re.split(r"[|&;\n]+", cmd):
            seg = seg.strip().lstrip("(").strip()
            if not seg:
                continue
            tokens = seg.split()
            # 剥离 sudo/env/nohup/VAR=/flag 前缀再取命令名（与只读豁免的 sudo 特判对称，
            # 防 sudo mkdir / FOO=1 mkdir / env mkdir 指向 skills 目录时绕过）
            while tokens and (
                tokens[0] in ("sudo", "env", "nohup", "command")
                or tokens[0].startswith("-")
                or re.match(r"^[A-Za-z_][A-Za-z_0-9]*=", tokens[0])
            ):
                tokens.pop(0)
            if not tokens:
                continue
            cmd_name = os.path.basename(tokens[0])
            if cmd_name in _SKILL_WRITE_CMDS and _SKILLS_DIR_TEXT_PAT.search(seg):
                return True
        return False
    if tn in ("Edit", "Write", "MultiEdit", "apply_patch", "ApplyPatch"):
        target = extract_target_path(data)
        if not target:
            return False
        target_abs = os.path.abspath(os.path.expanduser(target))
        for prefix in _SKILLS_DIR_PREFIXES:
            if target_abs.startswith(os.path.abspath(prefix) + os.sep):
                return not os.path.exists(target_abs)
        return False
    return False


if detect_skill_creation_action(data) and not skill_registry_read:
    msg = (
        "⚠️ Echo Skill 归属检查：检测到准备向全局 skills 目录写入新 Skill。"
        "动手前必须先查 `~/Echo/config/project-registry.yml`，再查 "
        "`~/.claude/skills/`、`~/.agents/skills/` 与 `~/.codex/skills/` 的现有软链，"
        "判断这是独立业务流程、已有 Skill 的子步骤，还是需要独立全局 Skill。"
        "独立流程级 Skill 必须落在归属项目或 Echo 管理目录内，再由 Echo 统一软链到 Claude/Codex；"
        "禁止直接写入某一端全局 skills 目录形成孤立 Skill。"
    )
    emit_stderr_summary(
        "block", "skill-ownership",
        "准备新建/拆分 Skill 但未先查归属项目",
        "先 Read ~/Echo/config/project-registry.yml，再确认落点",
    )
    emit_block(msg)


# 业务路径白名单：只有目标路径命中这些前缀，才触发 skill 检查
# 注意：~/.claude/skills/ 不在白名单（安装位置 ≠ 任务目标）
BUSINESS_PATH_PREFIXES = [
    os.path.expanduser("~/zhifa/"),
    os.path.expanduser("~/teacher/"),
    os.path.expanduser("~/lark-knowledge/"),
    os.path.expanduser("~/PPT_XL/"),
    os.path.expanduser("~/rongjing/"),
    os.path.expanduser("~/bjfb/"),
    os.path.expanduser("~/xhsbj/"),
    os.path.expanduser("~/Obsidian/PersonalWiki/"),  # obsidian-capture 动作条件需要，见下方 requires_vault_action
]


def in_business_path(target: str) -> bool:
    """判断目标路径是否在业务范围内（命中白名单）。
    - target 为空（如 Bash 命令无明确路径）→ 返回 False，不触发 skill 检查
    - /tmp/、~/Desktop/ 等不在白名单 → 返回 False
    """
    if not target:
        return False
    target_abs = os.path.abspath(target)
    for prefix in BUSINESS_PATH_PREFIXES:
        if target_abs.startswith(os.path.abspath(prefix)):
            return True
    return False


# 在关键词检查前：提取目标路径，若路径不在业务白名单且路径非空则跳过检查
# 注意：tool_name==Bash 时 target 为空，走正常关键词检查（Bash 命令无法精确过滤路径）
#       tool_name 属于 Edit/Write/MultiEdit/apply_patch 时必须有具体路径，才做白名单过滤
target_path = extract_target_path(data)
# 只对有明确文件路径的工具做白名单过滤（Bash 无路径仍走全量检查）
EXACT_PATH_TOOLS = ("Edit", "Write", "MultiEdit", "apply_patch", "ApplyPatch")
if tool_name in EXACT_PATH_TOOLS and target_path and not in_business_path(target_path):
    # 路径明确且不在业务范围 → 放行，无需检查 skill
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)


def skill_md_already_read(path_key: str) -> bool:
    """判断本会话是否已 Read 过该 skill 的 SKILL.md。

    旧实现只匹配 `skills/{key}/SKILL.md`，当 skill 目录是软链、Read 用的是
    解析后的真实路径（如 ~/teacher/SKILL.md）时匹配失败 → 重复误拦截。
    修复：① 放宽正则为 `{key}/SKILL.md`（不要求 skills/ 前缀）；
          ② realpath 兜底比对已知 skill 安装位置的软链目标。
    """
    if re.search(rf"(?:^|/){re.escape(path_key)}/SKILL\.md", joined_reads):
        return True
    home = Path.home()
    real_targets = set()
    for base in (".claude", ".codex", ".agents"):
        cand = home / base / "skills" / path_key / "SKILL.md"
        try:
            if cand.exists():
                real_targets.add(os.path.realpath(cand))
        except OSError:
            pass
    if not real_targets:
        return False
    for rp in read_paths:
        if not rp:
            continue
        try:
            if os.path.realpath(os.path.expanduser(rp)) in real_targets:
                return True
        except OSError:
            continue
    return False


# ── 引用已有 SKILL.md 路径处理 ──
# 从 joined_user 提取所有形如 (claude|agents|codex)/skills/<名字>/SKILL.md 的路径
# 兼容 ~/.claude/skills/... 和 家目录展开后的绝对路径形式 .../skills/... 两种写法
#
# BUG-2 修复：原正则用可选前缀贪婪匹配，导致 ~ 被前缀捕获进去，group(0) 丢失开头 ~
#             修复方案：两分支正则，各自完整匹配 ~ 写法和绝对路径写法，
#             提取后对 group(0) 无条件 expanduser，无需 startswith("~") 判断
#
# BUG-1 修复：引用处理块不再 sys.exit，改为暂存 pending_remind，控制流继续走到 SKILL_MAP 检查
# - 路径存在 + 已读 → 什么都不做，继续
# - 路径存在 + 未读 → 暂存软提醒到 pending_remind，继续（SKILL_MAP 命中 block 时 pending_remind 被丢弃）
# - 路径不存在 → 什么都不做（让 ownership check 兜底）
_skill_ref_pattern = re.compile(
    # 分支1：~ 写法（~/.claude/skills/<name>/SKILL.md）
    r"(~[/\\]\.?(claude|agents|codex)[/\\]skills[/\\]([^\s/\"'\\,;]+)[/\\]SKILL\.md"
    # 分支2：绝对路径写法（家目录展开后的 .../.claude/skills/<name>/SKILL.md）
    r"|(/[^\s\"'\\,;]*[/\\]\.?(claude|agents|codex)[/\\]skills[/\\]([^\s/\"'\\,;]+)[/\\]SKILL\.md))",
    re.IGNORECASE,
)
pending_remind = None
for _m in _skill_ref_pattern.finditer(joined_user):
    _raw_full = _m.group(0)
    # 无条件 expanduser：~ 写法展开，绝对路径写法无变化（BUG-2 修复）
    _exp_path = os.path.expanduser(_raw_full)
    # skill_name 在分支1的 group(3) 或分支2的 group(6)
    _skill_name_from_ref = _m.group(3) or _m.group(6)
    if os.path.exists(_exp_path):
        # 文件存在 = 引用已有 skill
        if skill_md_already_read(_skill_name_from_ref):
            # 已 Read 过 → 什么都不做，继续往下走 SKILL_MAP 检查
            pass
        else:
            # 未 Read 过 → 暂存软提醒，不退出，继续往下走 SKILL_MAP 检查
            # （若 SKILL_MAP 命中 block，pending_remind 被丢弃；只在 continue 时才输出）
            pending_remind = (
                f"你引用了已有 skill 的 SKILL.md（{_exp_path}），"
                f"建议先 Read 它确认用法再操作。"
            )
            emit_stderr_summary(
                "remind", "skill-ref-unread",
                f"引用了已有 SKILL.md 但本会话未 Read：{_exp_path}",
                f"先执行：Read {_exp_path}",
            )
    else:
        # 文件不存在 = 疑似新建，走 ownership block（已在上方处理）
        # 此处不重复判断，让 ownership check 自然兜底
        pass

# 动作条件：requires_vault_action=True 的条目（目前只有 obsidian-capture）除了
# 消息关键词命中，还必须本次工具调用真的触碰 PersonalWiki vault 才算命中；否则消息里
# 举例/顺带提及的确认词短语（如「写入 Obsidian」连写）不应拦住无关的 Bash/Edit/Write。
# 诚实边界：Bash 里变量拼接出的路径（如 $DIR/Obsidian/PersonalWiki，DIR 是变量）检测不到，
# 靠后端受控捕获通道（obsidian-capture 独立完整门禁）兜底；本检查只是「先读 SKILL.md」的
# 提醒，不是最后防线。
_PERSONALWIKI_ABS = str(Path.home() / "Obsidian" / "PersonalWiki")
_PERSONALWIKI_BASH_LITERALS = (
    _PERSONALWIKI_ABS,
    "~/Obsidian/PersonalWiki",
    "$HOME/Obsidian/PersonalWiki",
    "${HOME}/Obsidian/PersonalWiki",
)


def _action_touches_personalwiki(tn: str, d: dict) -> bool:
    if tn in ("Edit", "Write", "MultiEdit", "apply_patch", "ApplyPatch"):
        target = extract_target_path(d)
        if not target:
            return False
        target_abs = os.path.abspath(os.path.expanduser(target))
        return target_abs == _PERSONALWIKI_ABS or target_abs.startswith(_PERSONALWIKI_ABS + os.sep)
    if tn == "Bash":
        cmd = (d.get("tool_input", {}) or {}).get("command", "") or ""
        return any(lit in cmd for lit in _PERSONALWIKI_BASH_LITERALS)
    return False


def _skill_installed_on_current_end(path_key: str) -> bool:
    """当前端是否真的装了这个 skill（装了才有拦的意义）。

    2026-07-17 修复：原逻辑不判存在性，于是「当前端根本没有的 skill」也会被拦，
    还让 AI 去 Read 一份按设计就不存在的 SKILL.md —— 这类命中 100% 是误拦，
    永远不可能拦对，只能靠用户每次喊「跳过 skill 检查」放行。

    真实案例：teacher-cover-imagegen 在 project-registry.yml 里是 claude: false
    （Codex 专属：实现绑死 Codex 原生 image_gen + 解析 Codex 会话 jsonl），
    ~/.claude/skills/ 下按设计就没有它的软链。但它的触发词含「封面」，于是在
    IP内容实操 项目里做小红书笔记封面时被反复误拦（2026-07-17 真机复现多次）。

    必须判「当前端」而不是「任一端」：上述 skill 在 Codex 端是装了的，按「任一端」
    判会继续在 Claude 端误拦，等于没修。端标识复用脚本顶部既有的 is_codex_env
    （CODEX 环境变量），与本脚本其它 Codex 分支保持同一判据。

    ~/.agents/skills 一并纳入当前端候选：Echo 有部分 skill 装在该目录并对 Claude
    生效（如 codex-image-gen），只查 ~/.claude/skills 会漏判成「未安装」而放行。

    以后把某 skill 开成双端并建好软链后，本函数自动跟上，无需再改这里。
    """
    if is_codex_env:
        bases = ("~/.codex/skills",)
    else:
        bases = ("~/.claude/skills", "~/.agents/skills")
    return any(
        os.path.exists(os.path.expanduser(f"{base}/{path_key}/SKILL.md"))
        for base in bases
    )


# 找命中的 skill
hit = None
for entry in SKILL_MAP:
    pattern, skill_name, path_key = entry[0], entry[1], entry[2]
    requires_vault_action = entry[3] if len(entry) > 3 else False
    if re.search(pattern, joined_user):
        if requires_vault_action and not _action_touches_personalwiki(tool_name, data):
            # 关键词命中但本次动作没碰 PersonalWiki → 不算命中，继续看其它条目
            continue
        if not _skill_installed_on_current_end(path_key):
            # 当前端没装这个 skill → 拦了也无路可走（AI 读不到不存在的 SKILL.md），放行
            continue
        # 检查是否已 Read 过对应 SKILL.md
        if not skill_md_already_read(path_key):
            hit = (skill_name, path_key)
            break

if hit:
    skill_name, path_key = hit
    if is_subagent_ctx:
        # 子代理场景：降级为软提醒，不硬 deny/block（见上方 is_subagent_ctx 注释）。
        # 子代理逃生口机制性失灵，硬拦会造成整场锁死且无法自行解锁。
        msg = (
            f"⚠️ Echo 任务入口提醒（子代理上下文，仅提醒不拦截）：检测到批量/流程类任务"
            f"（命中 skill: {skill_name}），本会话尚未 Read 对应 `SKILL.md`"
            f"（Claude: `~/.claude/skills/{path_key}/SKILL.md`；"
            f"Codex: `~/.codex/skills/{path_key}/SKILL.md`）。"
            f"若本单任务确实涉及该 skill 流程，建议先 Read 确认入口数据格式；"
            f"若只是派单背景文本提及、与本单执行动作无关，可忽略继续。"
        )
        emit_stderr_summary(
            "remind", "skill-entry-subagent",
            f"子代理上下文命中 {skill_name} 触发词但未 Read SKILL.md（仅提醒）",
            f"如确实需要该 skill：Read ~/.claude/skills/{path_key}/SKILL.md",
        )
        print(json.dumps({"continue": True, "systemMessage": msg}, ensure_ascii=False))
        sys.exit(0)
    msg = (
        f"⚠️ Echo 任务入口检查：检测到批量/流程类任务（命中 skill: {skill_name}），"
        f"但本会话尚未 Read 对应 `SKILL.md`（Claude: `~/.claude/skills/{path_key}/SKILL.md`；"
        f"Codex: `~/.codex/skills/{path_key}/SKILL.md`）。"
        f"按全局「任务入口 skill 优先」规则，请先 Read SKILL.md 确认入口数据格式，"
        f"再执行 Bash/Edit。如确认无需走 skill（如只读检索/脱敏扫描），"
        f"请由用户回复「跳过 skill 检查」放行——AI 在自己回复中声明无效，"
        f"逃生口仅识别用户消息。"
    )
    emit_stderr_summary(
        "block", "skill-entry",
        f"批量/流程任务未先 Read {skill_name} 的 SKILL.md",
        f"先执行：Read ~/.claude/skills/{path_key}/SKILL.md；"
        f"如需放行须由用户（非 AI）回复「跳过 skill 检查」",
    )
    # BUG-1 修复：SKILL_MAP block 优先于 pending_remind（block 直接输出，不输出软提醒）
    emit_block(msg)
else:
    # BUG-1 修复：统一在末尾输出 pending_remind（若有）
    if pending_remind:
        print(json.dumps({"continue": True, "systemMessage": pending_remind}, ensure_ascii=False))
    else:
        print(json.dumps({"continue": True}, ensure_ascii=False))
PY
