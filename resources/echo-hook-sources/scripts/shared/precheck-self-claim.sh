#!/usr/bin/env bash
# PreToolUse Hook 共享脚本：自检声明强制（已升级为「独立判定」模式）
#
# 覆盖 3 类越权场景:
#   1. 编辑代码（.py/.ts/.tsx/.js/.css/.jsx/.go/.rs/.java/.rb/.swift/.kt 等）
#   2. 写入文本成稿（.md/.mdx/.txt 等）
#   3. 派子代理（Task/Agent/spawn_agent/multi_agent_v1.spawn_agent）
#
# ★ Codex 首调用派发判定门禁（2026-07-20）★
#   Codex 主会话承担正式执行或正式事实／根因／审查结论前，必须先显式完成派发判定。
#   - 任务类型优先；改动行数只作补充信号，不能让连续小补丁、Bash 写入或 NotebookEdit 绕过
#   - 非轻量执行责任调用没有判定、选择派发后又由主会话抢做、或直跑例外不合法时，直接 block
#   - Hook 不自动派发，只要求改派或写明合法直跑例外
#   - 子代理：Claude Task/Agent 与旧 v1 检查 tool_input.model；Codex v2 spawn_agent 不检查不存在的 model 字段
#   - Claude 端原有软提醒行为保持不变
#
# 保留的安全红线（仍走 emit_block）:
#   - 显式声明「派 主会话 自做」+ 无效豁免理由（如「子代理未获当轮显式授权」）
#   - 代码和文本成稿混合改动声明主会话自做
#
# 旧手写声明的兼容路径仍保留:
#   - 完整「自检：派 worker 自做，理由：...」声明可放行
#   - 「自检：≤10 行小改」/「修 hook 机制本身」等显式豁免仍生效
#   - quota/rate limit/agent_thread_limit 最小闭环兜底仍生效（不再依赖 .echo/worker-status 状态文件判定）
#
# ★ 子代理不可用状态机下线（2026-07-06）★
#   .echo/worker-status / scripts/codex_status.py 机制已整体退役：Sonnet 子代理与主会话共用账号
#   额度，quota 登记无意义；线程池满按实际关闭/续发能力处理或主会话兜底，不再需要跨会话冷却文件。
#   本脚本已移除 worker_status_active() / active_codex_status_message() 相关判定逻辑。

set -euo pipefail

INPUT=$(cat)
export PRECHECK_HOOK_INPUT="$INPUT"
export PRECHECK_SELF_CLAIM_PATH="${BASH_SOURCE[0]}"

python3 <<'PY'
import json, os, sys, re, shlex
from pathlib import Path
from datetime import datetime, timedelta, timezone

raw = os.environ.get("PRECHECK_HOOK_INPUT", "")
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

tool_name = data.get("tool_name", "") or ""

# 注：agent_id 字段已于 2026-07-04 完成真机验证（第十五期闸门1）：真实子代理 hook 输入
# 含 agent_id/agent_type 顶层字段（46 条真机样本，含 Write/Bash），主会话不含。
# 采证观测点已移除；证据存档 ~/.echo/agent-id-probe.log 与闸门1冷眼审查返回文件。

# Codex端检测（Method B）：CODEX=1 由 .codex/hooks.json 命令前缀注入
# Claude端的 ~/.claude/settings.json 不注入此变量，因此 is_codex_env=False 时行为不变
is_codex_env = os.environ.get("CODEX", "") == "1"

# ────────────────────────────────────────────────────────────────────
# 多信号子代理判定（第十六期闸门 5b，修复 5a 排查发现的单信号反噬）
#
# 与 scripts/shared/pretool-skill-entry-check.sh 的 is_subagent_context 保持
# 同款语义，改一处须同步另一处（第十七期闸门 4 单 A 已对齐）。
#
# 背景：agent_id 字段在 tool_name ∈ {Task, Agent} 的 hook 输入里出现与否不稳定
# （真机采样 55/55 缺失），单独依赖它会让「子代理再派子代理」的拦截被绕过。
# 已知更稳定的第二信号：子代理的 transcript_path 指向
# .claude/projects/<proj>/subagents/agent-<id>.jsonl 这种路径形态，
# 主会话 transcript 不落在 subagents/ 目录下。
#
# 用路径分段匹配（而非裸子串），避免用户自建同名目录（如 ~/my-subagents-notes/）
# 被误判为子代理上下文。
#
# 保底：agent_id 和 transcript_path 两个信号都缺失/不匹配 → 判定为非子代理上下文，
# 维持原有 fail-open（不误伤主会话）。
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

# ────────────────────────────────────────────────────────────────────
# agent_id 观测埋点（默认关闭，零开销）：ECHO_HOOK_PROBE=1 时才写日志。
# 第十五期闸门1的埋点做完就地移除、从未进 git；这次带开关重新加回并纳入版本控制，
# 方便未来复查 Claude Code 对 Task/Agent 调用的 hook 输入形状是否有变化。
def probe_agent_id(payload, name):
    if os.environ.get("ECHO_HOOK_PROBE", "") != "1":
        return
    try:
        probe_path = Path.home() / ".echo" / "agent-id-probe.log"
        probe_path.parent.mkdir(parents=True, exist_ok=True)
        entry = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "tool_name": name,
            "has_agent_id": bool(payload.get("agent_id")),
            "top_level_keys": sorted(payload.keys()) if isinstance(payload, dict) else [],
        }
        with open(probe_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass  # 埋点写失败不影响主流程

probe_agent_id(data, tool_name)

# ────────────────────────────────────────────────────────────────────
# 公共辅助：stderr 摘要输出（同时给用户看）
# level: "block" → ⛔  "remind" → ⚠️
# ────────────────────────────────────────────────────────────────────
def emit_stderr_summary(level: str, scene: str, reason: str, action: str) -> None:
    icon = "⛔" if level == "block" else "⚠️"
    label = "Echo Hook 拦截" if level == "block" else "Echo Hook 提醒"
    lines = [
        f"{icon} {label} [precheck-self-claim/{scene}]",
        f"原因：{reason}",
        f"怎么办：{action}",
    ]
    print("\n".join(lines), file=sys.stderr)


def append_violation_log(scene: str, violation: str) -> None:
    """漏声明事后审计：追加一行到 <workspace>/.echo/hook-violations.log"""
    try:
        root = hook_workspace_root()
        log_path = root / ".echo" / "hook-violations.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        # session_id 从 transcript_path basename 提取
        session_id = ""
        if transcript_path:
            from pathlib import Path as _P
            name = _P(transcript_path).stem
            # uuid 通常是 basename 去掉扩展，取后 8 位做短 id
            session_id = name[-8:] if len(name) >= 8 else name
        now_str = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%dT%H:%M:%S+08:00")
        log_line = f"{now_str} {scene} {violation} session={session_id}\n"
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(log_line)
    except Exception:
        pass  # 审计日志写失败不影响主流程
tool_input_raw = data.get("tool_input", {}) or {}
tool_input = tool_input_raw if isinstance(tool_input_raw, dict) else {}
transcript_path = data.get("transcript_path", "") or ""

CODE_EXTS = {".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss",
             ".go", ".rs", ".java", ".rb", ".swift", ".kt", ".cpp",
             ".c", ".h", ".hpp", ".cs", ".php", ".sh", ".bash", ".zsh"}
TEXT_EXTS = {".md", ".mdx", ".txt", ".rst"}

def get_last_assistant_text(path):
    if not path or not os.path.exists(path):
        return ""
    last_text = ""

    def remember(text):
        nonlocal last_text
        if text:
            last_text = text

    def content_text(content):
        parts = []
        if isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") in {"text", "output_text", "input_text"}:
                    t = block.get("text", "") or ""
                    if t:
                        parts.append(t)
        elif isinstance(content, str):
            parts.append(content)
        return "\n".join(parts)

    def clear():
        nonlocal last_text
        last_text = ""

    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except Exception:
                    continue
                msg = None
                if ev.get("type") == "event_msg":
                    payload = ev.get("payload", {})
                    if isinstance(payload, dict) and payload.get("type") == "agent_message":
                        text = content_text(payload.get("content"))
                        if not text:
                            text = payload.get("message", "") or ""
                        phase = payload.get("phase", "") or ""
                        if phase == "analysis":
                            clear()
                        elif text and phase in {"commentary", "final", ""}:
                            remember(text)
                        else:
                            clear()
                        continue
                msg = ev.get("message", {})
                if ev.get("type") == "response_item":
                    payload = ev.get("payload", {})
                    if isinstance(payload, dict) and payload.get("type") == "message":
                        msg = payload
                if not isinstance(msg, dict) or msg.get("role") != "assistant":
                    continue
                text = content_text(msg.get("content", []))
                if text:
                    remember(text)
                else:
                    clear()
    except Exception:
        return ""
    return last_text


def get_last_user_text(path):
    """读取 transcript 中最近一条真实 user 消息；解析失败时返回空字符串。"""
    if not path or not os.path.exists(path):
        return ""
    last_text = ""

    def content_text(content):
        if isinstance(content, str):
            return content
        if not isinstance(content, list):
            return ""
        parts = []
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") in {"text", "input_text", "output_text"}:
                text = block.get("text", "") or ""
                if text:
                    parts.append(text)
        return "\n".join(parts)

    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                try:
                    event = json.loads(line)
                except Exception:
                    continue
                if event.get("type") == "event_msg":
                    payload = event.get("payload", {})
                    if isinstance(payload, dict) and payload.get("type") == "user_message":
                        text = payload.get("message", "") or content_text(payload.get("content"))
                        if text:
                            last_text = text
                        continue
                message = event.get("message", {})
                if event.get("type") == "response_item":
                    payload = event.get("payload", {})
                    if isinstance(payload, dict) and payload.get("type") == "message":
                        message = payload
                if isinstance(message, dict) and message.get("role") == "user":
                    text = content_text(message.get("content", []))
                    if text:
                        last_text = text
    except Exception:
        return ""
    return last_text


def get_codex_subagent_evidence(path):
    """只认 Codex runtime 写入的 subagent session_meta，不认 assistant 自述。"""
    if not path or not os.path.exists(path):
        return False
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                try:
                    event = json.loads(line)
                except Exception:
                    continue
                if event.get("type") != "session_meta":
                    continue
                payload = event.get("payload", {})
                if not isinstance(payload, dict) or payload.get("thread_source") != "subagent":
                    continue
                source = payload.get("source", {})
                subagent = source.get("subagent", {}) if isinstance(source, dict) else {}
                spawn = subagent.get("thread_spawn", {}) if isinstance(subagent, dict) else {}
                if isinstance(spawn, dict) and spawn.get("parent_thread_id") and spawn.get("agent_path"):
                    return True
    except Exception:
        return False
    return False


def has_successful_spawn_after_last_user(path):
    """Recognize real creation or successful reuse after the latest user input."""
    if not path or not os.path.exists(path):
        return False
    events = []
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                try:
                    events.append(json.loads(line))
                except Exception:
                    continue
    except Exception:
        return False

    last_user_index = -1
    for index, event in enumerate(events):
        if event.get("type") == "event_msg":
            payload = event.get("payload", {})
            if isinstance(payload, dict) and payload.get("type") == "user_message":
                last_user_index = index
                continue
        if event.get("type") == "response_item":
            payload = event.get("payload", {})
            if isinstance(payload, dict) and payload.get("type") == "message" and payload.get("role") == "user":
                last_user_index = index
                continue
        message = event.get("message", {})
        if isinstance(message, dict) and message.get("role") == "user":
            last_user_index = index

    pending = {}
    known_agents = set()
    active = False
    for index, event in enumerate(events):
        if event.get("type") != "response_item":
            continue
        payload = event.get("payload", {})
        if not isinstance(payload, dict):
            continue
        if (
            payload.get("type") == "function_call"
            and payload.get("namespace") == "collaboration"
            and payload.get("name") in {"spawn_agent", "followup_task"}
            and payload.get("call_id")
        ):
            try:
                arguments = payload.get("arguments", {})
                arguments = json.loads(arguments) if isinstance(arguments, str) else arguments
            except Exception:
                arguments = {}
            if isinstance(arguments, dict):
                pending[payload["call_id"]] = (payload["name"], arguments, index)
            continue
        if payload.get("type") != "function_call_output" or payload.get("call_id") not in pending:
            continue
        name, arguments, call_index = pending.pop(payload["call_id"])
        output = payload.get("output", {})
        if name == "followup_task":
            target = arguments.get("target")
            matches = [agent for agent in known_agents if target in (agent, agent.rsplit("/", 1)[-1])]
            # This API returns an empty successful receipt. A target is trusted
            # only after its canonical path came from a real spawn receipt.
            if output == "" and len(matches) == 1 and call_index > last_user_index:
                active = True
            continue
        try:
            output = json.loads(output) if isinstance(output, str) else output
        except Exception:
            output = {}
        agent = output.get("task_name") if isinstance(output, dict) else None
        if (isinstance(agent, str) and agent.startswith("/root/")
                and agent.rsplit("/", 1)[-1] == arguments.get("task_name")
                and not output.get("error")):
            known_agents.add(agent)
            if call_index > last_user_index:
                active = True
    return active

PATH_KEYS = {"file_path", "notebook_path", "path", "filename"}

def extract_structured_paths(value):
    paths = []
    if isinstance(value, dict):
        for key, item in value.items():
            if key in PATH_KEYS and isinstance(item, str) and item:
                paths.append(item)
            else:
                paths.extend(extract_structured_paths(item))
    elif isinstance(value, list):
        for item in value:
            paths.extend(extract_structured_paths(item))
    return paths

def extract_patch_paths(value):
    text = value if isinstance(value, str) else ""
    paths = []
    for pattern in (
        r"^\*\*\* (?:Update|Add|Delete) File: (.+)$",
        r"^\*\*\* Move to: (.+)$",
        r"^\+\+\+ b/(.+)$",
        r"^--- a/(.+)$",
    ):
        for match in re.finditer(pattern, text, re.MULTILINE):
            item = match.group(1).strip()
            if item and item != "/dev/null":
                paths.append(item)
    return paths

def strip_shell_quotes(value):
    item = value.strip()
    while len(item) >= 2 and item[0] == item[-1] and item[0] in {"'", '"'}:
        item = item[1:-1].strip()
    return item

def clean_shell_path(value):
    item = strip_shell_quotes(value)
    item = item.replace(r"\"", '"').replace(r"\'", "'")
    item = item.rstrip(".,;)")
    if not item or item.startswith("&"):
        return ""
    if item in {"/dev/null", "/dev/stdout", "/dev/stderr"}:
        return ""
    if item.startswith(("-", "$", "`", "<")):
        return ""
    return item

def extract_bash_write_paths(command):
    text = command if isinstance(command, str) else ""
    text = text.replace(r"\"", '"').replace(r"\'", "'")
    paths = []

    path_patterns = (
        r"\bPath\(\s*(['\"])([^'\"]+)\1\s*\)(?:\s*\.\s*\w+\([^)]*\))*\s*\.\s*write_(?:text|bytes)\b",
        r"\bopen\(\s*(['\"])([^'\"]+)\1\s*,\s*(['\"])[waax]\3",
        r"\bwriteFile(?:Sync)?\(\s*(['\"])([^'\"]+)\1",
        r"\bFile\.(?:write|open)\(\s*(['\"])([^'\"]+)\1",
    )
    for pattern in path_patterns:
        for match in re.finditer(pattern, text):
            item = clean_shell_path(match.group(2))
            if item:
                paths.append(item)

    shell_patterns = (
        r"(?<![0-9])(?:>>|>)\s*([^\s;&|)]+)",
        r"\btee\s+(?:-[a-zA-Z]+\s+)*([^\s;&|)]+)",
    )
    for pattern in shell_patterns:
        for match in re.finditer(pattern, text):
            item = clean_shell_path(match.group(1))
            if item:
                paths.append(item)

    return list(dict.fromkeys(paths))

def bash_command_may_write(command):
    text = command if isinstance(command, str) else ""
    text = text.replace(r"\"", '"').replace(r"\'", "'")
    if not text:
        return False
    write_markers = (
        ".write_text",
        ".write_bytes",
        "writeFile",
        "File.write",
        "File.open",
        " tee ",
        " tee\n",
        " tee\t",
        "cat >",
        "cat >>",
    )
    if any(marker in text for marker in write_markers):
        return True
    if re.search(r"(?<![0-9])(?:>>|>)\s*(?!/dev/null\b)[^\s;&|)]+", text):
        return True
    if re.search(r"\bopen\(\s*(['\"])[^'\"]+\1\s*,\s*(['\"])[waax]\2", text):
        return True
    return False

def bash_command_is_readonly_probe(command):
    """纯只读查看命令（无副作用）：允许直接执行，不触发执行责任/成本/自检打断。
    仅当命令各段首词都是只读查看工具、且不含写/危险操作时返回 True。
    注意：本放行只跳过执行责任/成本/自检提醒，不影响 may_write 写判断和跨项目保护（独立 hook）。"""
    text = command if isinstance(command, str) else ""
    if not text.strip():
        return False
    # 命令替换/进程替换内可能藏写操作或重命令,不视为纯只读(冷眼审查 2026-06-09)
    if re.search(r"\$\(|`|<\(|>\(", text):
        return False
    if re.search(r"\b(rm|mv|cp|mkdir|touch|dd|chmod|chown|ln|truncate|install|tee)\b", text):
        return False
    if re.search(r"\bgit\s+(?:commit|push|add|reset|rebase|merge|checkout|restore|clean|tag|stash|init)\b", text):
        return False
    if re.search(r"\bsed\b[^|;&]*-i\b", text) or re.search(r"\bfind\b[^|;&]*-(?:exec|delete)\b", text):
        return False
    readonly_cmds = {
        "grep", "rg", "sed", "ls", "cat", "head", "tail", "wc", "find", "echo", "printf",
        "pwd", "date", "which", "type", "file", "stat", "du", "df", "diff", "comm",
        "sort", "uniq", "cut", "tr", "nl", "basename", "dirname", "realpath",
        "readlink", "column", "jq", "true", "test", "[",
    }
    for seg in re.split(r"\|\||&&|[|;&\n]+", text):
        seg = seg.strip()
        if not seg:
            continue
        parts = seg.split()
        if not parts:
            continue
        first = parts[0].split("/")[-1]
        if first not in readonly_cmds:
            return False
    return True

def bash_command_is_single_readonly_probe(command):
    """Codex lightweight probes are single commands with at most one path."""
    if re.search(r"[$`|;&<>\n\\*?\[\]{}~]", command or ""):
        return False
    try:
        parts = shlex.split(command)
    except ValueError:
        return False
    if not parts:
        return False
    if parts[0] in {"pwd", "date"}:
        return len(parts) == 1
    if parts[0] == "sed":
        return bash_command_is_bounded_acceptance_probe(command)
    if parts[0] not in {"cat", "ls", "stat", "file", "readlink", "realpath", "head", "tail", "wc", "du", "df"}:
        return False
    operands = []
    index = 1
    while index < len(parts):
        part = parts[index]
        if part == "--":
            operands.extend(parts[index + 1:])
            break
        if parts[0] in {"head", "tail"} and part in {"-n", "-c"}:
            index += 1
            if index == len(parts) or not parts[index].isdecimal():
                return False
        elif part == "-" or not part.startswith("-"):
            operands.append(part)
        index += 1
    return len(operands) <= 1


def _single_shell_argv(command):
    """只解析无 shell 组合、替换、重定向的单命令；其余一律返回空。"""
    text = (command or "").strip()
    if not text or re.search(r"(?:\$|`|[|;&<>]|\n)", text):
        return []
    try:
        return shlex.split(text)
    except ValueError:
        return []


def bash_command_is_mandatory_skill_read(command):
    """派发前只允许 cat/sed 读取一个字面量 SKILL.md，禁止批量和组合命令。"""
    parts = _single_shell_argv(command)
    if not parts:
        return False
    if parts[0] == "cat":
        operands = parts[1:]
        if operands[:1] == ["--"]:
            operands = operands[1:]
        if len(operands) != 1:
            return False
        skill_path = operands[0]
    elif (
        parts[0] == "sed"
        and len(parts) == 4
        and parts[1] == "-n"
        and re.fullmatch(r"[1-9][0-9]*(?:,[1-9][0-9]*)?p", parts[2])
    ):
        skill_path = parts[3]
    else:
        return False
    if any(char in skill_path for char in "*?[]{}") or ".." in Path(skill_path).parts:
        return False
    normalized = skill_path.replace("\\", "/")
    return normalized.endswith("/SKILL.md") and "/skills/" in f"/{normalized.lstrip('/')}"


def bash_command_is_deterministic_single_command(command):
    """自动识别少量可证明无共享写入、结果可直接回复的固定命令。"""
    parts = _single_shell_argv(command)
    if parts in (["pwd"], ["date"]):
        return True
    if parts in (["git", "diff", "--check"], ["git", "rev-parse", "--show-toplevel"]):
        return True
    return False


def context_requires_formal_conclusion(last, user_text):
    """正式审计／统计／根因／核验结论不是纯讨论，也不是轻量只读探针。"""
    context = f"{user_text}\n{last}"
    return bool(re.search(
        r"(?:正式(?:事实|结论)|审计|审查(?:结论|报告)?|统计(?:结果|结论)?|根因|"
        r"形成[^。\n]{0,12}结论|确认(?:一下)?[^。\n]{0,12}(?:结果|问题|是否)|核验)",
        context,
        re.IGNORECASE,
    ))


def user_forbids_initial_dispatch(user_text):
    """只识别禁止首次派发；“不再／禁止再派”属于执行末端约束，不在此列。"""
    text = user_text or ""
    return bool(re.search(
        r"(?:不要|不准|禁止|不得|无需|不用)\s*派(?:发)?(?:任何)?(?:子代理|agent|Agent|worker)",
        text,
        re.IGNORECASE,
    ))


def user_assigns_main_personally(user_text):
    text = user_text or ""
    return bool(re.search(
        r"(?:由)?(?:主会话|你)(?:来)?亲自(?:完成|执行|核验|检查|确认|审查|分析)",
        text,
        re.IGNORECASE,
    ))


def user_exclusively_authorized_main(user_text):
    """禁止首次派发或指定主会话亲自执行，任一成立；普通核验与禁套娃均不算。"""
    return user_forbids_initial_dispatch(user_text) or user_assigns_main_personally(user_text)


def user_assigned_execution_endpoint(user_text):
    """派单正文明确“执行端/执行末端 + 禁止再派”时，当前 worker 可亲自闭环。"""
    text = user_text or ""
    return bool(
        re.search(r"执行(?:末端|端)", text)
        and re.search(r"(?:(?:禁止|不得|不能)(?:再)?|不再)派(?:发)?(?:子代理|独立任务|任务)", text)
        and re.search(r"(?:目标档位|范围锁|scope lock|scope_lock)", text, re.IGNORECASE)
    )


def user_requested_obsidian_changelog_write(user_text):
    text = user_text or ""
    return bool(re.search(r"(?:Obsidian|PersonalWiki|知识库|changelog|更新日志)", text, re.IGNORECASE))


def path_is_obsidian_project_changelog(file_path):
    try:
        item = Path(str(file_path)).expanduser().resolve()
    except Exception:
        return False
    parts = item.parts
    return (
        item.suffix.lower() == ".md"
        and "Obsidian" in parts
        and "PersonalWiki" in parts
        and "项目" in parts
        and "changelog" in parts
    )


def assistant_chose_dispatch(last):
    """只认正向选择派发；先剔除禁止首次派发和禁止执行末端套娃的否定短语。"""
    text = re.sub(
        r"(?:不要|不准|禁止|不得|无需|不用|不再|禁止再|不得再|不能再)\s*"
        r"派(?:发)?(?:任何)?(?:子代理|agent|Agent|worker|独立任务|任务)",
        "",
        last or "",
        flags=re.IGNORECASE,
    )
    return bool(re.search(
        r"(?:派发判定|自检)[^\n]*(?:派|交给)\s*(?:worker|writer|子代理|Agent|agent)",
        text,
        re.IGNORECASE,
    ))


def has_followup_judgment_promise(last, user_text=""):
    context = f"{user_text}\n{last}"
    return bool(re.search(
        r"(?:随后|之后|跑完后|完成后|再|并)(?:由我|我会|继续)?[^。；\n]{0,16}"
        r"(?:深度)?(?:分析|判断|排查|诊断|审查|形成结论)|"
        r"(?:深度分析|异常根因|形成正式结论|给出审查结论)",
        context,
        re.IGNORECASE,
    ))


def has_explicit_dispatch_decision(last):
    return bool(
        re.search(r"(?:派发判定|三档派发判断)\s*[：:]", last, re.IGNORECASE)
        or re.search(r"自检\s*[：:][^\n]*(?:派|主会话自做|主会话亲自)", last, re.IGNORECASE)
    )


def bash_command_is_bounded_acceptance_probe(command):
    """One repository file and an explicit range of at most 200 lines."""
    text = (command or "").strip()
    if not text or re.search(r"[$`;&<>\n\\*?\[\]{}~]", text):
        return False
    try:
        parts = shlex.split(text)
    except ValueError:
        return False
    if len(parts) == 4 and parts[:2] == ["sed", "-n"]:
        selector, filename = parts[2:]
    elif len(parts) == 7 and parts[:2] == ["nl", "-ba"] and parts[3:6] == ["|", "sed", "-n"]:
        filename, selector = parts[2], parts[6]
    else:
        return False
    match = re.fullmatch(r"([1-9][0-9]*),([1-9][0-9]*)p", selector)
    if not match or not 0 <= int(match[2]) - int(match[1]) < 200:
        return False
    path = Path(filename)
    if any(part in {"..", ".git", ".ssh"} or part.startswith(".env") for part in path.parts):
        return False
    if re.search(r"credentials|secrets|\.(?:key|pem)$", filename, re.I):
        return False
    root = hook_workspace_root()
    try:
        inp = data.get("tool_input", {})
        workdir = inp.get("workdir", inp.get("cwd", str(root)))
        if not isinstance(workdir, str) or Path(workdir).resolve() != root:
            return False
        resolved = (root / path).resolve() if not path.is_absolute() else path.resolve()
        resolved.relative_to(root)
        if any(part in {".git", ".ssh"} or part.startswith(".env") for part in resolved.parts):
            return False
        if re.search(r"credentials|secrets|\.(?:key|pem)$", resolved.name, re.I):
            return False
        return resolved.is_file()
    except (OSError, ValueError):
        return False


def bash_command_is_git_acceptance_probe(command):
    """验收抽查只允许单条、无 shell 组合与重定向的只读 git diff/status。"""
    text = (command or "").strip()
    if not text or re.search(r"(?:\$|`|[|;&<>]|\n)", text):
        return False
    try:
        parts = shlex.split(text)
    except ValueError:
        return False
    if len(parts) < 2 or parts[0] != "git" or parts[1] not in {"diff", "status"}:
        return False
    forbidden = {"--no-index", "--ext-diff", "--textconv", "-c", "--config-env"}
    root = hook_workspace_root()
    for part in parts[2:]:
        if part in forbidden or part.startswith("--output=") or part.startswith("--config-env="):
            return False
        if part in {"--output", "~"} or part.startswith("~/"):
            return False
        if ".." in Path(part).parts:
            return False
        if os.path.isabs(part):
            try:
                Path(part).resolve().relative_to(root)
            except Exception:
                return False
    return True


HOOK_MECHANISM_GIT_ADD_ALLOWLIST = {
    "docs/roadmap.md",
    "scripts/shared/precheck-self-claim.sh",
    "tests/test_precheck_self_claim_subagent_multisignal.py",
    "tests/test_codex_block_protocol.py",
}


def assistant_declares_hook_mechanism_work(text):
    return bool(re.search(
        r"(?:修|验证|测试)\s*hook\s*机制本身|"
        r"hook\s*机制(?:本身)?[^。\n]*(?:修复|验证|测试|收口|提交)",
        text or "",
        re.IGNORECASE,
    ))


def bash_command_is_hook_mechanism_git_closeout(command):
    """Hook 机制自修的 Git 收口动作，仅允许单条窄命令。"""
    parts = _single_shell_argv(command)
    if len(parts) < 2 or parts[0] != "git":
        return False
    subcommand = parts[1]
    if subcommand in {"status", "diff", "log", "rev-parse"}:
        return True
    if subcommand == "commit":
        return "-m" in parts
    if subcommand == "push":
        return len(parts) == 2
    if subcommand != "add":
        return False
    operands = [part for part in parts[2:] if part != "--"]
    if not operands:
        return False
    root = hook_workspace_root()
    allowed = {str((root / item).resolve()) for item in HOOK_MECHANISM_GIT_ADD_ALLOWLIST}
    for item in operands:
        if item.startswith("-") or any(char in item for char in "*?[]{}"):
            return False
        try:
            candidate = Path(item).expanduser()
            if not candidate.is_absolute():
                candidate = root / candidate
            resolved = str(candidate.resolve())
        except Exception:
            return False
        if resolved not in allowed:
            return False
    return True


def path_is_hook_mechanism_scope(file_path):
    try:
        item = Path(str(file_path)).expanduser()
        if not item.is_absolute():
            item = hook_workspace_root() / item
        resolved = str(item.resolve())
    except Exception:
        return False
    allowed = {
        str((hook_workspace_root() / item).resolve())
        for item in HOOK_MECHANISM_GIT_ADD_ALLOWLIST
    }
    return resolved in allowed


def bash_command_is_hook_mechanism_validation(command):
    parts = _single_shell_argv(command)
    if parts == ["bash", "-n", "scripts/shared/precheck-self-claim.sh"]:
        return True
    if len(parts) >= 4 and parts[:3] == ["python3", "-m", "unittest"]:
        allowed_tests = {
            "tests.test_precheck_self_claim_subagent_multisignal",
            "tests.test_codex_block_protocol.TestSelfClaimBlockProtocol",
            "tests.test_codex_block_protocol.TestCodexDispatchDecisionGate",
        }
        return all(item in allowed_tests for item in parts[3:])
    if len(parts) >= 3 and parts[:3] == ["git", "diff", "--check"]:
        return all(path_is_hook_mechanism_scope(item) for item in parts[3:])
    return False


def codex_execution_gate_issue(last, user_text, tool_name, changed_lines=None, command="", paths=None):
    """计算分工建议；调用端仅提醒，真实权限检查由独立门禁负责。"""
    if get_codex_subagent_evidence(transcript_path):
        return ""
    if assistant_declares_hook_mechanism_work(last):
        if tool_name == "Bash" and (
            bash_command_is_hook_mechanism_git_closeout(command)
            or bash_command_is_hook_mechanism_validation(command)
        ):
            return ""
        if (
            tool_name in {"Edit", "Write", "MultiEdit", "apply_patch", "ApplyPatch"}
            and paths
            and all(path_is_hook_mechanism_scope(p) for p in paths)
        ):
            return ""
    call_paths = paths or []
    if (
        tool_name in {"Edit", "Write", "MultiEdit", "apply_patch", "ApplyPatch"}
        and call_paths
        and user_requested_obsidian_changelog_write(user_text)
        and all(path_is_obsidian_project_changelog(p) for p in call_paths)
    ):
        return ""

    if (tool_name == "Bash" and bash_command_is_bounded_acceptance_probe(command)
            and has_successful_spawn_after_last_user(transcript_path)):
        return ""

    if re.search(r"自检\s*[：:][^\n]*验收抽查", last) and tool_name == "Bash":
        if not bash_command_is_git_acceptance_probe(command):
            return "⛔ Echo[Codex] 已阻断：验收抽查例外仅允许仓库内单条只读 git diff/status，不允许越界路径、危险参数、脚本、写入或 shell 组合。"
        if user_exclusively_authorized_main(user_text) or has_successful_spawn_after_last_user(transcript_path):
            return ""
        return "⛔ Echo[Codex] 已阻断：验收抽查缺少本轮真实 spawn_agent 成功回执，不能靠 assistant 自述绕过派发。"

    if user_assigned_execution_endpoint(user_text):
        return ""
    if re.search(r"执行末端", user_text or "") and re.search(r"(?:(?:禁止|不得|不能)(?:再)?|不再)派(?:发)?(?:子代理|独立任务|任务)", user_text or ""):
        return (
            "⛔ Echo[Codex] 已阻断：『执行末端／不再派子代理』缺少完整目标档位或范围锁，"
            "且当前 transcript 缺少 Codex runtime 的 subagent session_meta 结构证据。"
        )

    if tool_name == "Bash" and bash_command_is_mandatory_skill_read(command):
        return ""

    if tool_name == "Bash" and bash_command_is_deterministic_single_command(command):
        if not has_followup_judgment_promise(last, user_text) and not context_requires_formal_conclusion(last, user_text):
            return ""

    if not has_explicit_dispatch_decision(last):
        if has_successful_spawn_after_last_user(transcript_path):
            return (
                "⛔ Echo[Codex] 已阻断：该命令不在主会话已开放的准备/验收范围；"
                "交执行端处理，或使用既有合法验收例外。"
            )
        return (
            "⛔ Echo[Codex] 已阻断：首个非轻量执行责任工具调用前缺少显式派发判定。"
            "请先选择派子代理，或写明合法直跑例外；Hook 只阻断，不会自动派发。"
        )

    if re.search(r"(?:用户|上级).*(?:排他授权|不要派子代理)|主会话亲自", last, re.IGNORECASE):
        if user_exclusively_authorized_main(user_text):
            return ""
        return (
            "⛔ Echo[Codex] 已阻断：普通“看看／确认／核验”不构成主会话亲自执行的排他授权。"
            "只有用户明确说不要派子代理，或明确指定由主会话亲自完成，才是合法例外。"
        )

    if assistant_chose_dispatch(last):
        return (
            "⛔ Echo[Codex] 已阻断：派发判定已经选择子代理，主会话不能继续抢做执行调用。"
            "请实际派发；若要改判为合法直跑例外，须重新明确理由。"
        )

    if re.search(r"零判断确定性单命令", last):
        if has_followup_judgment_promise(last, user_text):
            return (
                "⛔ Echo[Codex] 已阻断：零判断单命令附带后续深度判断、异常分析或正式结论承诺。"
                "动作与结果都能直接回复才可直跑；后续分析须重新进入派发判断。"
            )
        if tool_name != "Bash" or not bash_command_is_deterministic_single_command(command):
            return "⛔ Echo[Codex] 已阻断：零判断单命令例外仅允许可自动证明无共享写入的固定单命令。"
        return ""

    if re.search(r"(?:≤\s*10|<=\s*10)\s*行|小改", last, re.IGNORECASE):
        if changed_lines is not None and changed_lines <= 10 and tool_name not in {"Bash", "NotebookEdit"}:
            return ""
        return "⛔ Echo[Codex] 已阻断：小改例外与实际调用不符；行数未知、Notebook 或 Bash 写入不能靠小改声明放行。"

    if re.search(
        r"(?:子代理两次(?:未完成|失败)|(?:quota|rate limit|额度|agent_thread_limit).*最小闭环兜底|"
        r"最小闭环兜底.*(?:quota|rate limit|额度|agent_thread_limit))",
        last,
        re.IGNORECASE,
    ):
        return ""

    return (
        "⛔ Echo[Codex] 已阻断：已写派发判定，但没有选择子代理，也没有命中合法直跑例外。"
        "纯讨论必须无执行工具、无正式事实／根因／审查结论；普通核验请求不等于亲自执行授权。"
    )

def bash_command_has_execution_responsibility(command):
    text = command if isinstance(command, str) else ""
    lowered = text.lower()
    if not lowered:
        return False

    responsibility_patterns = (
        r"\b(pytest|unittest|go\s+test|cargo\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test)\b",
        r"\b(npm|pnpm|yarn)\s+(?:run\s+)?(?:build|audit|export|package|pack|dist|render|convert)\b",
        r"\bmake\s+(?:build|test|audit|export|package|dist|render|convert)\b",
        r"\b(?:python3?|node|ruby|bash|sh|zsh)\b[^\n;&|]*(?:audit|repair|test|convert|ocr|render|export|generate|build|package|dist)",
        r"\b(?:soffice|libreoffice|tesseract|ffmpeg|magick|convert|paddleocr)\b",
        r"\b(?:for|while)\b.+\b(?:git|python3?|node|rg|grep|jq|find)\b",
        r"\bxargs\b.+\b(?:git|python3?|node|rg|grep|jq)\b",
        r"\bfind\b.+-exec\b",
        r"\bprs\.save\s*\(",
        r"\b(?:cv2\.imwrite|image\.save)\s*\(",
        r"\bjson\b[^\n;&|]*(?:len\(|count|统计|数量)",
        r"\blen\s*\([^\n;&|]*\bjson\b",
    )
    if any(re.search(pattern, lowered, re.IGNORECASE | re.DOTALL) for pattern in responsibility_patterns):
        return True

    # git status/log/diff are allowed for single-repo closeout probes, but not
    # when wrapped in batching or cross-directory audit commands.
    git_hits = len(re.findall(r"\bgit\b[^\n;&|]*(?:status|log|diff)\b", lowered))
    if git_hits >= 2 or re.search(r"\bgit\b[^\n;&|]*(?:status|log|diff)\b[^\n]*(?:统计|审计|count|json|wc\s+-l)", lowered):
        return True

    return False

def bash_command_has_costly_action(command):
    text = command if isinstance(command, str) else ""
    lowered = text.lower()
    if not lowered:
        return False

    costly_patterns = (
        r"\b(pytest|unittest|go\s+test|cargo\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|jest|vitest)\b",
        r"\b(npm|pnpm|yarn)\s+(?:run\s+)?(?:build|export|package|pack|dist|render|convert)\b",
        r"\b(?:docker)\s+(?:build|buildx)\b",
        r"\b(?:cmake|gradle|mvn|make)\s+(?:build|test|export|package|pack|dist|render|convert|install|assemble)\b",
        r"\b(?:python3?|node|ruby|bash|sh|zsh)\b[^\n;&|]*(?:convert|ocr|render|export|generate|build|package|dist)",
        r"\b(?:soffice|libreoffice|tesseract|ffmpeg|magick|convert|paddleocr)\b",
        r"\b(?:for|while)\b.+\b(?:python3?|node|rg|grep|jq|find)\b",
        r"\bxargs\b.+\b(?:python3?|node|rg|grep|jq)\b",
        r"\bfind\b.+-exec\b",
    )
    return any(re.search(pattern, lowered, re.IGNORECASE | re.DOTALL) for pattern in costly_patterns)

def action_necessity_issue(last):
    if re.search(r"(必要性|最小足够|轻量(?:替代|证据)|成本|外部(?:状态|副作用)|用户确认|剩余风险)", last):
        return ""
    return (
        "⚠️ Echo 动作必要性闸门：检测到完整测试 / build / 打包 / 批量转换 / 产物生成等成本型动作。"
        "执行前请先说明它为什么是本轮最小必要动作，是否有轻量证据可替代，预计成本或外部副作用是什么。"
        "安全底线、默认 git push 收尾、高风险冷眼审查、规则同步不因成本降级。"
    )

def execution_self_check_issue(last):
    if re.search(r"自检\s*[：:].*?(?:轻量只读探针|极短只读|验收抽查|收尾状态)", last):
        return ""
    has_self = re.search(r"自检\s*[：:].*?执行类任务", last)
    # 兼容两套命名：Codex 端用 worker/Codex，Claude 端用 Sonnet/Opus 子代理
    has_choice = re.search(r"派\s*(worker|writer|Sonnet|主会话|Codex|Opus|fable)(?![A-Za-z/／])", last, re.IGNORECASE)
    has_parallel = has_disallowed_parallel_choice(last, ("worker", "writer", "Sonnet", "主会话", "Codex", "Opus", "fable"))
    if has_self and has_choice and not has_parallel:
        return ""
    return (
        "⚠️ Echo 执行类自检：运行批处理 / 转换 / 构建 / 审计 / 统计 / 产物生成 / 任务内验证命令前，"
        "需在回复中输出『自检：本次为执行类任务,派 worker,理由:...』。"
        "只有同时满足单命令、单文件/单路径、无通配批量、无后续分析承诺、无落盘或外部状态变化、结果可直接回复的轻量只读探针，才可由主会话执行。"
    )

def main_execution_block_issue(last):
    if not has_role_choice(last, ("主会话", "Opus")):
        return ""
    if stale_or_invalid_main_reason(last):
        return (
            "⚠️ Echo 已阻断：执行类任务命中主会话自做的无效理由。"
            "「子代理未获当轮显式授权」「子代理工具要求用户显式要求才可派」「当前环境没有可用子代理调用工具」「新增文件范围清楚」「脚本可自测」都不是主会话自做理由。"
        )
    if re.search(r"自检\s*[：:].*?(?:轻量只读探针|极短只读|验收抽查|收尾状态|最小闭环兜底)", last):
        return ""
    if main_self_allow_reason(last):
        return ""
    return (
        "⚠️ Echo 已阻断：该命令属于执行责任任务，不能声明「派 主会话 自做」。"
        "请派 worker；只有轻量只读探针、验收抽查，或 quota/rate limit/agent_thread_limit 等可验证失败状态下的最小闭环兜底可例外。"
    )

def extension_flags(paths):
    has_code = False
    has_text = False
    for file_path in paths:
        ext = Path(file_path).suffix.lower()
        has_code = has_code or ext in CODE_EXTS
        has_text = has_text or ext in TEXT_EXTS
    return has_code, has_text

def emit_pass():
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

def emit_remind(msg):
    print(json.dumps({"continue": True, "systemMessage": msg}, ensure_ascii=False))
    sys.exit(0)

def emit_role_reminder():
    # Role/cost guidance never grants permission or overrides another hook.
    print("Echo 分工提醒：主会话可在既有授权内执行，按必要性、成本和专业分工选择是否派发。", file=sys.stderr)
    sys.exit(0)

def emit_block(msg):
    if is_codex_env:
        print(json.dumps({"decision": "block", "reason": msg}, ensure_ascii=False))
    else:
        print(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": msg,
            }
        }, ensure_ascii=False))
    sys.exit(0)

def has_disallowed_parallel_choice(text, roles):
    role_group = r"(?:%s)" % "|".join(re.escape(role) for role in roles)
    separators = r"(?:/|／|、|,|，|或|and|or|&|和|及)"
    pattern = r"派\s*" + role_group + r"(?:\s*" + separators + r"\s*" + role_group + r")+"
    return re.search(pattern, text, re.IGNORECASE)

def has_role_choice(text, roles):
    role_group = r"(?:%s)" % "|".join(re.escape(role) for role in roles)
    return re.search(r"派\s*" + role_group + r"(?![A-Za-z/／])", text, re.IGNORECASE)

def approx_changed_lines(tool_name, tool_input, paths):
    if tool_name in ("apply_patch", "ApplyPatch"):
        patch = tool_input.get("patch", "") if isinstance(tool_input, dict) else ""
        if not isinstance(patch, str):
            return 0
        changed = 0
        for line in patch.splitlines():
            if line.startswith(("+++", "---", "***", "@@")):
                continue
            if line.startswith(("+", "-")):
                changed += 1
        return changed
    if tool_name == "Write":
        content = tool_input.get("content", "")
        return len(str(content).splitlines()) if content else 0
    if tool_name == "Edit":
        new_string = tool_input.get("new_string", "")
        old_string = tool_input.get("old_string", "")
        return max(len(str(new_string).splitlines()), len(str(old_string).splitlines()))
    if tool_name == "MultiEdit":
        total = 0
        for edit in tool_input.get("edits", []) or []:
            if not isinstance(edit, dict):
                continue
            total += max(len(str(edit.get("new_string", "")).splitlines()), len(str(edit.get("old_string", "")).splitlines()))
        return total
    if tool_name == "Bash":
        command = str(tool_input.get("command", "") or tool_input.get("cmd", ""))
        return max(0, command.count("\\n") + command.count("\n"))
    # NotebookEdit: 已知缺口 N1（本轮不覆盖）——notebook cell 内容无法从工具入参直接统计行数，
    # 返回 0 导致 >10 行的 notebook 写入不触发 B类 block。后续可从 cell source 字段提取。
    return 0

HOOK_MECHANISM_WHITELIST = {
    "precheck-self-claim.sh",
    "hooks.json",
    "check-rule-sync.sh",
    "test_codex_block_protocol.py",
}

def _path_in_hook_whitelist(file_path: str) -> bool:
    """判断单个路径是否属于 hook 机制白名单（basename 匹配）。"""
    name = Path(file_path.replace("~", str(Path.home()))).name
    return name in HOOK_MECHANISM_WHITELIST

def main_self_allow_reason(text, paths=None, changed_lines=None):
    """
    返回 True 表示"修 hook 机制本身"以外的通用豁免命中，或文件路径全部在白名单内的 hook 豁免命中。
    paths: 当前工具调用涉及的文件路径列表（可为 None 表示无路径信息）。
    changed_lines: 实际改动行数（int 或 None）。None 表示未知，按宽松处理（向后兼容）。
    """
    # ── 行数声明豁免（只在实际改动 ≤10 行时有效）────────────────────────────
    # 这三个 pattern 声明"改动很小"，但如果实际改了 >10 行就是谎报，不予放行。
    # changed_lines is None 表示调用方未传行数（如 Bash 执行类任务），按宽松处理放行。
    line_count_patterns = [
        r"≤\s*10\s*行",
        r"<=\s*10\s*行",
        r"小改",
    ]
    if any(re.search(p, text, re.IGNORECASE) for p in line_count_patterns):
        if changed_lines is None or changed_lines <= 10:
            return True
        # changed_lines > 10：声明小改但实际大改 → 不接受此豁免，继续向下检查其他豁免

    # ── 无条件通用豁免（不依赖行数）────────────────────────────────────────
    generic_allow_patterns = [
        r"方向讨论",
        r"给用户解释",
        r"解释问题",
        r"子代理两次(?:未完成|失败)",
        r"(?:worker|Codex|子代理).*(?:quota|rate limit|额度|agent_thread_limit).*最小闭环兜底",
        r"最小闭环兜底.*(?:worker|Codex|子代理).*(?:quota|rate limit|额度|agent_thread_limit)",
    ]
    if any(re.search(pattern, text, re.IGNORECASE) for pattern in generic_allow_patterns):
        return True
    # 修 hook 机制本身（CLAUDE.md 豁免③）：必须且仅当所有目标文件都在白名单内才放行。
    # 若 paths 为空（工具未提供路径信息），视为不在白名单，拒绝豁免（保守策略）。
    if re.search(r"修.*hook.*机制本身", text, re.IGNORECASE):
        if paths and all(_path_in_hook_whitelist(p) for p in paths):
            return True
        # paths 为空或有白名单外文件 → 豁免不生效
        return False
    return False

def stale_or_invalid_main_reason(text):
    has_verifiable_fallback = re.search(
        r"(?:quota|rate limit|额度|agent_thread_limit).*最小闭环兜底|最小闭环兜底.*(?:quota|rate limit|额度|agent_thread_limit)",
        text,
        re.IGNORECASE,
    )
    bad_patterns = [
        (r"子代理.*(?:未获|没有).*当轮.*授权", False),
        (r"子代理.*工具.*(?:要求|需要).*用户.*(?:显式|明确).*要求", False),
        (r"用户.*(?:显式|明确).*要求.*子代理.*才可派", False),
        (r"(?:当前环境|环境).*(?:没有|无).*子代理.*(?:调用)?工具", True),
        (r"(?:没有|无).*可用.*子代理.*(?:调用)?工具", True),
        (r"子代理.*(?:调用)?工具.*(?:没有|无|不可用)", True),
        (r"当轮显式授权", False),
        (r"新增文件范围清楚", False),
        (r"范围清楚", False),
        (r"可用脚本.*(?:自测|验证)", False),
        (r"脚本.*(?:自测|验证)", False),
        (r"自测验证", False),
        # 「正在修子代理派发机制本身」是明确无效豁免理由（CLAUDE.md 自检豁免条款）
        (r"修.*子代理派发机制本身", False),
        (r"正在修.*派发机制", False),
    ]
    for pattern, allow_with_verifiable_fallback in bad_patterns:
        if has_verifiable_fallback and allow_with_verifiable_fallback:
            continue
        if re.search(pattern, text, re.IGNORECASE):
            return True
    return False

def main_self_block_issue(last, paths, has_code, has_text, changed_lines, is_codex_env=False):
    """返回 (level, msg) 元组：
    - level="block"  → 旧分工分类，调用端已统一只提醒，不表示权限拒绝
    - level="remind" → B3/B4 仅漏写自检，降为软提醒（Claude端）
    - level=""       → 无问题，放行
    """
    path_list = ", ".join(Path(item).name for item in paths[:4]) if paths else "未知文件"
    code_main = has_role_choice(last, ("主会话", "Opus"))
    text_main = has_role_choice(last, ("主会话", "Opus"))
    # 1. 优先：有声明 + 无效理由 → 具体提示"无效理由"
    if (code_main or text_main) and stale_or_invalid_main_reason(last):
        return "block", (
            f"⚠️ Echo 已阻断：{path_list} 命中主会话自做的无效理由。"
            "「子代理未获当轮显式授权」「子代理工具要求用户显式要求才可派」「当前环境没有可用子代理调用工具」「新增文件范围清楚」「脚本可自测」都不是主会话自做理由；"
            "Echo 已有常驻授权，应按任务类型派 worker / writer。"
        )
    # 2. 独立判定（机制对齐闸门 ④-A 补漏）：混合代码+文本无论有无声明都 block（安全红线）
    if has_code and has_text:
        return "block", (
            f"⚠️ Echo 已阻断：{path_list} 同时包含代码和文本成稿改动，不能由主会话一单自做。"
            "请拆成 worker 处理代码、writer 处理 SKILL.md/README/规则文本，主会话只做验收。"
        )
    if not (code_main or text_main):
        return "", ""
    if main_self_allow_reason(last, paths, changed_lines):
        return "", ""
    if has_code and (changed_lines > 10 or re.search(r"超过\s*10\s*行|>\s*10\s*行", last)):
        if is_codex_env:
            # A类（Codex端）：代码 ≥10 行声明主会话自做 → 硬拦 block
            return "block", (
                f"⛔ Echo[Codex] 已阻断：{path_list} 是超过 10 行的代码改动，主会话自做违反分工协议。"
                "必须派 worker 子代理执行；仅以下情况可豁免："
                "① ≤10 行小改（写明「≤10 行小改，主会话自做」）"
                "② 子代理两次未完成（写明「子代理两次未完成，主会话接手」）"
                "③ 修 hook 机制本身且目标文件在白名单内（写明「修 hook 机制本身」）。"
            )
        else:
            # B3（Claude端）：代码 ≥10 行无自检 → 降为软提醒
            return "remind", (
                f"⚠️ Echo 代码改动提醒：{path_list} 是超过 10 行的代码改动，声明「派 主会话 自做」。"
                "请确认：只有 ≤10 行小改、方向讨论、子代理两次失败，或 quota/rate limit/agent_thread_limit 等可验证失败状态下的最小闭环兜底可例外。"
            )
    if has_text and changed_lines > 10:
        # B4: 文本 ≥10 行无自检 → 降为软提醒（两端均软提醒，不升 block）
        return "remind", (
            f"⚠️ Echo 文本改动提醒：{path_list} 是超过 10 行的文本成稿改动，声明「派 主会话 自做」。"
            "请确认：短文本、草稿、内联说明，或 quota/rate limit/agent_thread_limit 等可验证失败状态下的最小闭环兜底可例外。"
        )
    return "", ""

def code_self_check_issue(last, path_label, changed_lines=None, paths=None):
    """检查代码自检声明是否有效。

    独立判定改造（机制对齐闸门 ①）：
    - hook 自己用 approx_changed_lines 算改动行数，**≤10 行直接放行**（独立判定小改无需声明）
    - >10 行：若无有效自检声明（无声明 或 含并列写法），仅触发软提醒，提示主会话改了大改动
    - 仍兼容旧手写声明：完整「自检：派 worker/writer/Sonnet/...」声明可放行（不算"必须"）
    - 「小改」/「≤10行」字面声明：仅在 changed_lines ≤ 10 时仍生效（与 main_self_allow_reason 一致）
    - 修 hook 机制本身等结构豁免：放行

    changed_lines: 实际改动行数（int 或 None）。None 表示未知（如 NotebookEdit 或部分 Bash 形态）。
    paths: 当前工具调用涉及的文件路径列表（用于 hook 机制白名单豁免判断）。
    """
    # ── 独立判定：≤10 行小改直接放行，不再要求 AI 写「自检：≤10 行小改」────
    # changed_lines is None（NotebookEdit 等无法测量）保持宽松放行，避免误报
    if changed_lines is None or changed_lines <= 10:
        return ""

    # ── 结构豁免（修 hook 机制本身 / 子代理两次失败等）──
    if main_self_allow_reason(last, paths, changed_lines):
        return ""

    # ── changed_lines > 10：保留旧兼容路径，但只用作"已写声明 → 放行" ──
    # 「小改」/「≤10行」字面声明在大改场景下视为谎报，不予放行
    has_self = re.search(r"自检\s*[：:]", last)
    has_choice = re.search(r"派\s*(worker|writer|Sonnet|主会话|Codex|Opus|fable)(?![A-Za-z/／])", last, re.IGNORECASE)
    has_parallel = has_disallowed_parallel_choice(last, ("worker", "writer", "Sonnet", "主会话", "Codex", "Opus", "fable"))
    if has_self and has_choice and not has_parallel:
        return ""

    # 独立判定结论：>10 行代码 + 无有效声明 + 无结构豁免 → 软提醒
    return (
        f"⚠️ Echo 代码改动提醒（独立判定）：编辑 {path_label} 改动约 {changed_lines} 行 (>10)，"
        "建议派 worker 子代理处理；如确实是主会话最小闭环兜底或修 hook 机制本身，请在回复中说明理由。"
    )

def text_self_check_issue(last, path_label, changed_lines=None, paths=None):
    """检查文本成稿自检声明是否有效。

    独立判定改造（机制对齐闸门 ①）：
    - hook 自己用 approx_changed_lines 算改动行数，**≤10 行直接放行**
    - >10 行：若无有效自检声明，仅触发软提醒（不依赖手写自检作为放行依据）
    - 仍兼容旧手写声明：「自检：xxx 成稿，派 writer/主会话...」可放行
    """
    # ── 独立判定：≤10 行小改/草稿/内联说明直接放行 ────────────────────
    if changed_lines is None or changed_lines <= 10:
        return ""

    # ── 结构豁免（修 hook 机制本身等）──
    if main_self_allow_reason(last, paths, changed_lines):
        return ""

    # ── changed_lines > 10：保留兼容路径 ────────────────────────────
    has_self = re.search(r"自检\s*[：:].*?成稿", last)
    has_choice = re.search(r"派\s*(writer|主会话|Sonnet|Opus)(?![A-Za-z/／])", last, re.IGNORECASE)
    has_parallel = has_disallowed_parallel_choice(last, ("writer", "主会话", "Sonnet", "Opus"))
    if has_self and has_choice and not has_parallel:
        return ""

    return (
        f"⚠️ Echo 文本改动提醒（独立判定）：写入 {path_label} 改动约 {changed_lines} 行 (>10)，"
        "建议派 writer 子代理处理；如确实是主会话最小闭环兜底或紧急修订，请在回复中说明理由。"
    )

def get_last_model_claim(text):
    model_pattern = r"(?:gpt-5\.3-codex-spark|gpt-5\.3-codex|gpt-5\.4-mini|gpt-5\.4|gpt-5\.5|sonnet|opus|haiku)"
    claim_pattern = re.compile(
        r"子代理\s*[:：][^\n]*?model\s*[:：]\s*`?([^`\n]+?)`?(?:[，,。；;]|$)",
        re.IGNORECASE,
    )
    model_re = re.compile(r"^" + model_pattern + r"$", re.IGNORECASE)
    parallel_re = re.compile(
        r"(?:/|／|、|,|，|或|and|or|&|和|及)",
        re.IGNORECASE,
    )
    matches = claim_pattern.findall(text)
    if not matches:
        return "", False
    raw_claim = matches[-1].strip()
    if not raw_claim or parallel_re.search(raw_claim):
        return "", True
    if not model_re.match(raw_claim):
        return "", True
    return raw_claim, False

def parse_time(value):
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))

def hook_workspace_root():
    for key in ("cwd", "working_dir"):
        value = data.get(key, "")
        if isinstance(value, str) and value:
            return Path(value).expanduser().resolve()
    return Path(os.getcwd()).resolve()

def bash_invokes_cleanup_entry(command, *, native_trash=False):
    """Inspect shell headers; quoted source and heredoc bodies are input data."""
    lines = command.splitlines(keepends=True)
    tokens = []
    index = 0
    header = ""
    while index < len(lines):
        header += lines[index]
        index += 1
        try:
            lexer = shlex.shlex(header, posix=False, punctuation_chars=";&|()<>\n")
            lexer.whitespace = " \t\r"
            lexer.whitespace_split = True
            line_tokens = list(lexer)
        except ValueError:
            # A quoted argument can span physical lines; finish it before parsing.
            continue
        header = ""
        tokens.extend(line_tokens)
        heredocs = []
        for pos, token in enumerate(line_tokens[:-1]):
            if token == "<<":
                delimiter = line_tokens[pos + 1]
                strip_tabs = delimiter.startswith("-")
                if strip_tabs:
                    delimiter = delimiter[1:]
                try:
                    delimiter = shlex.split(delimiter)[0]
                except (ValueError, IndexError):
                    continue
                heredocs.append((delimiter, strip_tabs))
        for delimiter, strip_tabs in heredocs:
            while index < len(lines):
                body_line = lines[index].rstrip("\r\n")
                index += 1
                if (body_line.lstrip("\t") if strip_tabs else body_line) == delimiter:
                    break
    segments = [[]]
    for token in tokens:
        if token and all(char in ";&|()\n" for char in token):
            segments.append([])
        else:
            try:
                decoded = shlex.split(token)
            except ValueError:
                decoded = [token]
            segments[-1].extend(decoded)
    for argv in segments:
        while argv and (re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", argv[0]) or Path(argv[0]).name in {"env", "command", "exec"}):
            argv = argv[1:]
            while argv and argv[0].startswith("-"):
                argv = argv[1:]
        if not argv:
            continue
        name = Path(argv[0]).name
        if native_trash and name == "trash":
            return True
        if not native_trash and name == "cleanup-authorization.py":
            return True
        if not re.fullmatch(r"python[0-9.]*|pypy[0-9.]*|bash|sh|zsh|node|ruby|perl", name):
            continue
        for i, arg in enumerate(argv[1:], 1):
            if arg == "-c" or (name in {"bash", "sh", "zsh"} and re.fullmatch(r"-[A-Za-z]*c[A-Za-z]*", arg)):
                if name in {"bash", "sh", "zsh"} and i + 1 < len(argv) and bash_invokes_cleanup_entry(argv[i + 1], native_trash=native_trash):
                    return True
                break
            if arg in {"-", "-m"} or arg.startswith("<"):
                break
            if arg.startswith("-"):
                continue
            if not native_trash and Path(arg).name == "cleanup-authorization.py":
                return True
            break
    return False


# Cleanup closeout is a narrow root-only entry, before the generic subagent pass.
# The helper re-reads official human evidence; local JSON state never grants approval.
if is_codex_env and tool_name == "Bash":
    cleanup_command = tool_input.get("command", "") or tool_input.get("cmd", "")
    if bash_invokes_cleanup_entry(cleanup_command, native_trash=True):
        emit_block("⛔ Echo[Codex] 清理入口拒绝：主会话判断用户授权后，使用 cleanup-authorization.py 核对清理范围并执行。")
    if bash_invokes_cleanup_entry(cleanup_command):
        try:
            import importlib.util
            cleanup_path = Path(os.environ["PRECHECK_SELF_CLAIM_PATH"]).resolve().with_name("cleanup-authorization.py")
            cleanup_spec = importlib.util.spec_from_file_location("echo_cleanup_authorization", cleanup_path)
            cleanup_module = importlib.util.module_from_spec(cleanup_spec)
            cleanup_spec.loader.exec_module(cleanup_module)
            cleanup_module.validate_hook(data)
        except Exception as exc:
            emit_block("⛔ Echo[Codex] 清理入口拒绝：" + str(exc))
        emit_pass()

# ---------- 1. Edit/Write/Bash 写文件自检 ----------
if tool_name in ("Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "ApplyPatch", "Bash"):
    file_path = tool_input.get("file_path", "") or tool_input.get("notebook_path", "") or ""
    if file_path:
        paths = [file_path]
    elif tool_name in ("apply_patch", "ApplyPatch"):
        paths = extract_patch_paths(tool_input.get("patch", ""))
    elif tool_name == "Bash":
        command = tool_input.get("command", "") or tool_input.get("cmd", "")
        if not bash_command_may_write(command):
            last = get_last_assistant_text(transcript_path)
            user_text = get_last_user_text(transcript_path)
            is_light_probe = (
                bash_command_is_readonly_probe(command)
                and (not is_codex_env or bash_command_is_single_readonly_probe(command))
                and not context_requires_formal_conclusion(last, user_text)
                and not has_followup_judgment_promise(last, user_text)
            )
            if is_light_probe:
                emit_pass()
            if is_codex_env:
                gate_issue = codex_execution_gate_issue(
                    last,
                    user_text,
                    tool_name,
                    changed_lines=None,
                    command=command,
                    paths=[],
                )
                if gate_issue:
                    emit_role_reminder()
                if get_codex_subagent_evidence(transcript_path):
                    emit_pass()
            if bash_command_has_execution_responsibility(command):
                # ★ 第十六期闸门 5b：子代理上下文跳过 main_execution_block_issue。
                # 该检查判断"最近一条 assistant 文本是否声明了『派 主会话/Opus 自做』的
                # 无效理由"，前提是 last 这段文本出自主会话本人。但子代理常与主会话
                # 共享同一份 transcript 文件，get_last_assistant_text() 读到的最近一条
                # assistant 文本可能是主会话历史发言（如"派 Opus 冷眼审查"），与子代理
                # 自己即将执行的 Bash 命令毫无关系——子代理本身也不是"主会话"，
                # 这条检查的前提对子代理结构性不成立，误伤已有真机实证
                # （闸门2施工子代理的 pytest 命令被主会话历史文案误拦）。
                # 选择"跳过"而非"降级为软提醒"：因为这不是"证据不足所以从宽"，
                # 而是判断对象（子代理）根本不在该检查的适用范围内，降级仍会在
                # 无关场景下打扰子代理执行；不影响同分支下的 execution_self_check_issue
                # （只读软提醒，未在事故里观察到误伤，维持原样）。
                block_issue = "" if is_subagent_context(data) else main_execution_block_issue(last)
                if block_issue:
                    emit_role_reminder()
                issue = execution_self_check_issue(last)
                if issue:
                    emit_role_reminder()
            if bash_command_has_costly_action(command):
                issue = action_necessity_issue(last)
                if issue:
                    emit_remind(issue)
            emit_pass()
        paths = extract_bash_write_paths(command)
    else:
        paths = extract_structured_paths(tool_input_raw)
    path_label = Path(paths[0]).name if paths else tool_name
    if len(paths) > 1:
        path_label = f"{path_label} 等 {len(paths)} 个文件"
    has_code, has_text = extension_flags(paths)
    unknown_patch = not paths and tool_name in ("apply_patch", "ApplyPatch")
    if not paths and not unknown_patch:
        emit_pass()

    last = get_last_assistant_text(transcript_path)
    user_text = get_last_user_text(transcript_path)
    msgs = []

    changed_lines = approx_changed_lines(tool_name, tool_input, paths)
    if is_codex_env:
        gate_issue = codex_execution_gate_issue(
            last,
            user_text,
            tool_name,
            changed_lines=changed_lines,
            command=command if tool_name == "Bash" else "",
            paths=paths,
        )
        if gate_issue:
            emit_role_reminder()
        if get_codex_subagent_evidence(transcript_path):
            emit_pass()
    block_level, block_issue = main_self_block_issue(last, paths, has_code or unknown_patch, has_text, changed_lines, is_codex_env)
    if block_issue:
        emit_role_reminder()

    if has_code or unknown_patch:
        if code_self_check_issue(last, path_label, changed_lines, paths):
            emit_role_reminder()
    if has_text:
        if text_self_check_issue(last, path_label, changed_lines, paths):
            emit_role_reminder()

    if msgs:
        emit_remind("；".join(msgs))

    emit_pass()

# ---------- 2. Task/Agent/spawn_agent 派子代理自检 ----------
if tool_name in ("Task", "Agent", "spawn_agent", "multi_agent_v1.spawn_agent"):
    if is_codex_env and get_codex_subagent_evidence(transcript_path):
        emit_block("执行末端约束：真实子代理禁止再次派发，请在本单范围内执行或回报阻塞。")
    subagent_type = tool_input.get("subagent_type", "") or ""
    prompt = tool_input.get("prompt", "") or tool_input.get("message", "") or ""
    requested_model = tool_input.get("model", "") or ""

    # Codex v2 正式派单必须显式写目标二元组「目标档位：模型／effort」，并按当前
    # 子任务而非父会话整体风险判级。未显式传 model 时，只有父线程真实 model 与
    # effort 都相同才能继承；任一字段不同或未知，必须显式覆盖或改走独立桌面任务。
    if is_codex_env and tool_name == "spawn_agent":
        task_name = str(tool_input.get("task_name", "") or "")
        agent_type = str(tool_input.get("agent_type", "") or "")
        normalized_agent_type = agent_type.strip().lower().replace("-", "_")
        requested_effort = str(tool_input.get("reasoning_effort", "") or "")
        fork_turns = str(tool_input.get("fork_turns", "") or "")
        probe_scope = re.sub(
            r"(?:不|无需|不得|禁止|不会)(?:直接)?(?:修改|修复|实现|写入|删除|创建|提交|推送|发布|部署|执行施工|运行\S{0,12}测试)",
            "",
            prompt,
            flags=re.IGNORECASE,
        )
        probe_has_business_work = bool(re.search(
            r"(?:修改|修复|写入|删除|创建|提交|推送|发布|部署|执行施工|运行\S{0,12}测试)"
            r"|(?:请|直接|开始|继续|负责|需要|必须|并)\s*(?:直接\s*)?实现"
            r"|\b(?:modify|fix|implement|write|delete|create|commit|push|publish|deploy)\b",
            probe_scope,
            re.IGNORECASE,
        ))
        diagnostic_probe = bool(
            re.search(r"(?:^|[_-])diagnostic[_-]?probe(?:$|[_-])", task_name, re.IGNORECASE)
            and re.search(r"诊断探针|diagnostic\s+probe", prompt, re.IGNORECASE)
            and re.search(r"诊断非业务交付|non[-\s]+business\s+diagnostic", prompt, re.IGNORECASE)
            and re.search(r"只读|read[-\s]+only", prompt, re.IGNORECASE)
            and not probe_has_business_work
        )
        tier_match = re.search(
            r"(?:目标档位|target_tier)\s*[:=：]\s*(Luna|Terra|Sol)\s*[／/]\s*(low|medium|high|xhigh)\b",
            prompt,
            re.IGNORECASE,
        )
        target_tier = tier_match.group(1).title() if tier_match else ""
        target_effort = tier_match.group(2).lower() if tier_match else ""

        if not diagnostic_probe and not target_tier:
            emit_stderr_summary(
                "block", "spawn-agent-tier",
                "Codex 正式派单未显式写当前子任务的目标二元组",
                "按当前子任务写『目标档位：Luna／low、Terra／medium』后再选择派发通道",
            )
            append_violation_log("spawn-agent-tier", "missing-target-tier")
            emit_block(
                "Codex 模型派发已阻断：正式派单必须显式写当前子任务的目标二元组（如"
                "『目标档位：Terra／medium』），不得默认继承父任务档位。请先按当前子任务风险判级，"
                "再重新选择 spawn_agent 或独立桌面任务。"
            )

        expected_model = {
            "Luna": "gpt-5.6-luna",
            "Terra": "gpt-5.6-terra",
            "Sol": "gpt-6.2-sol",
        }.get(target_tier, "")

        allowed_pairs = {
            "Luna": {"low"},
            "Terra": {"medium", "high", "xhigh"},
            "Sol": {"medium", "high", "xhigh"},
        }
        if not diagnostic_probe and target_tier and target_effort not in allowed_pairs.get(target_tier, set()):
            emit_stderr_summary(
                "block", "spawn-agent-tier",
                f"目标二元组 {target_tier}／{target_effort} 不在允许路由内",
                "改为 Luna／low、Terra／medium|high|xhigh 或 Sol／medium|high|xhigh",
            )
            append_violation_log("spawn-agent-tier", "invalid-target-model-effort-pair")
            emit_block(
                f"Codex 模型派发已阻断：目标二元组 `{target_tier}／{target_effort}` 不在允许路由内。"
            )

        # Sol／high 及以上的用户明确指定／另批重大风险授权属于人工合同门禁。
        # 当前 Hook 输入只有派单正文，无法区分真实用户消息与主会话伪造文本，故不得
        # 把正文中的授权短语当作机械放行证据；由主会话在派发前核对可验证来源。

        if not diagnostic_probe and target_tier == "Luna":
            emit_stderr_summary(
                "block", "spawn-agent-tier",
                "当前任务内子代理入口未提供 Luna 模型覆盖",
                "改走 Luna 独立桌面任务，并回读真实 turn_context 证据",
            )
            append_violation_log("spawn-agent-tier", "unsupported-luna-override")
            emit_block(
                "Codex 模型派发已阻断：当前任务内 spawn_agent 的可选模型清单不含 Luna。"
                "请改走 Luna 独立桌面任务，并在完成后回读真实 turn_context.model/effort。"
            )

        if not diagnostic_probe and normalized_agent_type.startswith("echo_"):
            emit_stderr_summary(
                "block", "spawn-agent-tier",
                f"agent_type={agent_type} 是固定模型角色",
                "固定模型角色改走独立桌面任务；需要任务内显式 Terra/Sol 时改用普通角色",
            )
            append_violation_log("spawn-agent-tier", "fixed-role-task-channel")
            emit_block(
                f"Codex 模型派发已阻断：`{agent_type}` 是固定模型角色，"
                "无论是否传 tool_input.model 都不能走当前任务内显式模型通道。"
                "请创建独立桌面任务，或改用可覆盖模型的普通角色。"
            )

        if not diagnostic_probe and requested_model:
            if requested_model.lower() != expected_model:
                emit_stderr_summary(
                    "block", "spawn-agent-tier",
                    f"目标档位 {target_tier} 与 model {requested_model} 不一致",
                    f"改为 model={expected_model}，或重新判定目标档位",
                )
                append_violation_log("spawn-agent-tier", "target-model-mismatch")
                emit_block(
                    f"Codex 模型派发已阻断：目标档位是 {target_tier}，"
                    f"但 tool_input.model 是 `{requested_model}`；应为 `{expected_model}`。"
                )
            if not requested_effort:
                emit_stderr_summary(
                    "block", "spawn-agent-tier",
                    f"显式 model={requested_model} 缺少 reasoning_effort",
                    "在首次 spawn_agent 调用中同时显式传入 reasoning_effort",
                )
                append_violation_log("spawn-agent-tier", "missing-reasoning-effort")
                emit_block(
                    "Codex 模型派发已阻断：显式指定任务内子代理 model 时，"
                    "必须在同一次调用中显式传入 `reasoning_effort`。"
                )
            if requested_effort.lower() != target_effort:
                emit_stderr_summary(
                    "block", "spawn-agent-tier",
                    f"目标档位 {target_tier} 与 reasoning_effort={requested_effort} 不一致",
                    f"改为 reasoning_effort={target_effort}",
                )
                append_violation_log("spawn-agent-tier", "target-effort-mismatch")
                emit_block(
                    f"Codex 模型派发已阻断：目标档位是 {target_tier}，"
                    f"但 `reasoning_effort` 是 `{requested_effort}`；应为 `{target_effort}`。"
                )
            # Current schema accepts all/none; explicit overrides use none.
            if fork_turns and fork_turns != "none":
                emit_stderr_summary(
                    "block", "spawn-agent-tier",
                    f"显式模型覆盖的 fork_turns={fork_turns} 非法",
                    "改用 fork_turns=none；完整历史继承仅用于同模型继承",
                )
                append_violation_log("spawn-agent-tier", "invalid-model-override-fork-turns")
                emit_block(
                    f"Codex 模型派发已阻断：显式 model 覆盖要求 `fork_turns=none`，当前值为 `{fork_turns}`。"
                )

        parent_tier = ""
        parent_effort = ""
        if not diagnostic_probe and target_tier and not requested_model and transcript_path and os.path.exists(transcript_path):
            try:
                with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        try:
                            event = json.loads(line)
                        except Exception:
                            continue
                        if not isinstance(event, dict) or event.get("type") != "turn_context":
                            continue
                        parent_tier = ""
                        parent_effort = ""
                        payload = event.get("payload")
                        model = str(payload.get("model", "") if isinstance(payload, dict) else "").lower()
                        effort = str(payload.get("effort", payload.get("reasoning_effort", "")) if isinstance(payload, dict) else "").lower()
                        if model.endswith("-luna"):
                            parent_tier = "Luna"
                        elif model.endswith("-terra"):
                            parent_tier = "Terra"
                        elif model.endswith("-sol"):
                            parent_tier = "Sol"
                        parent_effort = effort
            except OSError:
                parent_tier = ""
                parent_effort = ""

        if not diagnostic_probe and target_tier and not requested_model and (not parent_tier or not parent_effort):
            emit_stderr_summary(
                "block", "spawn-agent-tier",
                f"当前子任务目标为 {target_tier}／{target_effort}，但无法识别父任务真实二元组",
                "先从 transcript 的 turn_context.model 与 effort 取得父任务证据，再选择派发通道",
            )
            append_violation_log("spawn-agent-tier", "unknown-parent-tier")
            emit_block(
                f"Codex 模型派发已阻断：当前子任务显式目标二元组是 {target_tier}／{target_effort}，"
                "但未能从 transcript 的 turn_context.model 与 effort 识别父任务真实二元组。"
                "未知二元组不得默认放行 spawn_agent；请先取得真实父任务证据，"
                f"再决定使用完全相同的继承、显式 model 覆盖或 {target_tier} 独立桌面任务。"
            )

        if not diagnostic_probe and not requested_model and (target_tier != parent_tier or target_effort != parent_effort):
            emit_stderr_summary(
                "block", "spawn-agent-tier",
                f"当前子任务目标为 {target_tier}／{target_effort}，父任务为 {parent_tier}／{parent_effort}，但未显式传 model",
                f"显式传 model={expected_model} + reasoning_effort={target_effort}，或改走独立桌面任务",
            )
            append_violation_log("spawn-agent-tier", "cross-tier-used-spawn-agent")
            emit_block(
                f"Codex 跨二元组派发已阻断：当前子任务显式目标是 {target_tier}／{target_effort}，"
                f"父任务是 {parent_tier}／{parent_effort}，但 tool_input.model 为空。"
                f"请显式传入 `model={expected_model}` 与 `reasoning_effort={target_effort}`，"
                f"并使用 `fork_turns=none`；也可改走 {target_tier} 独立桌面任务。"
            )

    # ── 执行末端拦截（套娃链治理）────────────────────────────────────
    # Claude Code 官方机制：子代理继承主会话 PreToolUse hook；
    # hook 输入 JSON 顶层在子代理上下文中"通常"会多出 agent_id 字段
    # （主会话触发时无此字段），用于区分「谁在调用这个 hook」。
    # ★ 第十六期闸门 5b：agent_id 单信号在 tool_name∈{Task,Agent} 时不稳定
    # （真机 55/55 缺失，见 5a 排查），改用 is_subagent_context() 多信号判定
    # （agent_id 非空 或 transcript_path 落在 subagents/ 目录下）。
    # 若被派发的子代理自己又想再派子代理，视为套娃转包，默认拦截；
    # 除非上级派单已在 prompt 里显式写明「允许再派子代理」的授权口令。
    # fail-open：两个信号都缺失/取值异常 → 一律不拦，走既有逻辑
    # （不误伤主会话，也兼容不带 agent_id/subagents 路径特征的旧版本 Claude Code）。
    if is_subagent_context(data) and "允许再派子代理" not in prompt:
        emit_stderr_summary(
            "block", "spawn-agent-terminal",
            "你是被派发的子代理（检测到 agent_id 或 subagents/ transcript 路径），禁止再派子代理",
            "亲自执行本单任务；确需再派须由上级派单显式写明『允许再派子代理』",
        )
        append_violation_log("spawn-agent-terminal", "subagent-spawned-subagent")
        emit_block(
            "执行末端约束：你是被派发的子代理，禁止再派子代理。"
            "请亲自执行本单任务；任务超出能力或范围时停止并返回报告，不转包。"
            "确需再派须由上级派单显式授权，并在你的派单 prompt 中包含『允许再派子代理』。"
            "本次派发调用已被拒绝：你必须在最终报告中如实说明派发被拦截，不得声称『已派出/后台运行中』。"
        )

    last = get_last_assistant_text(transcript_path)

    # Codex v2 的普通任务内子代理可显式覆盖 Terra / Sol；未传 model 时继承父线程。
    # Claude Task/Agent 与旧 multi_agent_v1.spawn_agent 仍必须显式传 model。
    requires_explicit_model = tool_name in ("Task", "Agent", "multi_agent_v1.spawn_agent")
    model_claim, invalid_model_claim = get_last_model_claim(last)
    has_model_claim = bool(model_claim)
    model_matches_request = requested_model and has_model_claim and requested_model.lower() == model_claim.lower()

    msgs = []
    has_model_issue = False
    has_scope_issue = False

    # ── Claude / 旧 v1：无 model 入参 → 软提醒 ─────────────────────
    if requires_explicit_model and not requested_model:
        has_model_issue = True
        msgs.append(
            "Claude Task/Agent 与旧 multi_agent_v1.spawn_agent 必须在工具入参里显式传 `model`，"
            "否则子代理可能继承默认模型。建议入参形如 `{\"model\": \"sonnet\", ...}` 或 `{\"model\": \"gpt-5.4\", ...}`。"
        )

    # ── 兼容路径：仅在确有 model 入参时检查声明并列写法或与入参冲突 ──
    if requested_model and invalid_model_claim:
        has_model_issue = True
        msgs.append(
            "可见的 model 声明使用了并列写法（如『model: sonnet/opus』『model: gpt-5.4／gpt-5.5』），"
            "请改成二选一并与 tool_input.model 一致。"
        )
    elif requested_model and has_model_claim and not model_matches_request:
        has_model_issue = True
        msgs.append(
            f"tool_input.model 是 `{requested_model}`，但上一条 assistant 的最后一条 model 声明是 `{model_claim}`；"
            "两者不一致，请核对再派发。"
        )

    # ── B 期 Q7=(b)：范围锁扫描（独立判定，只做软提醒不阻断）────────────────
    # 触发条件：
    #   - prompt 长度 > 500 字符（疑似真实派单，不是 ping/短测试）
    #   - prompt 不含范围锁关键词
    # 行为：emit_remind，引导从 subagent-dispatch Skill 复制范围锁模板
    SCOPE_LOCK_KEYWORDS = ("范围锁", "scope lock", "scope_lock", "发现清单",
                           "不动任何\"相邻", "不动任何「相邻", "相邻/将来阶段",
                           "相邻/未来阶段")
    if len(prompt) > 500 and not any(kw in prompt for kw in SCOPE_LOCK_KEYWORDS):
        has_scope_issue = True
        msgs.append(
            "派子代理 prompt 未包含「范围锁」「scope lock」「发现清单」等关键词，"
            "建议从 subagent-dispatch Skill 复制范围锁模板进 prompt，"
            "防止子代理顺手处理本期外问题。"
        )

    if msgs:
        stderr_actions = []
        if has_model_issue:
            stderr_actions.append("核对 model 入参或可见声明")
        if has_scope_issue:
            stderr_actions.append("核对范围锁条款")
        emit_stderr_summary(
            "remind", "spawn-agent",
            msgs[0][:60],
            "；".join(stderr_actions),
        )
        append_violation_log("spawn-agent", "model-or-scope-remind")
        emit_remind("⚠️ Echo 子代理派发提醒：" + "；".join(msgs))

    # 各入口所需 model 检查通过 + prompt 含范围锁（或短测试） → 放行
    emit_pass()

# ---------- 其他工具 ----------
emit_pass()
PY
