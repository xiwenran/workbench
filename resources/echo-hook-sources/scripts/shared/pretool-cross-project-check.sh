#!/usr/bin/env bash
# 机械兜底说明：
# - 本 hook 只是跨项目写检查的机械 backstop，不替代主会话的人类判断。
# - 授权只看最近一条 role=user 的消息；更早的授权不继续生效。
# - 它不替代主会话必须执行的「授权三要件」协议（文件清单 + 改动说明 + 明确授权词）。
# - 残余风险：如果最近一条用户消息恰好带有来自其他无关上下文的“执行”，仍可能被误判为授权。
# PreToolUse Hook：跨项目写拦截
# 输入：stdin JSON（tool_name/tool_input/transcript_path），当前项目 cwd 从环境变量 PWD 读取
# 输出：stdout JSON，始终 exit 0

set -euo pipefail

INPUT=$(cat || true)
export CROSS_PROJECT_HOOK_INPUT="$INPUT"

python3 <<'PY'
from __future__ import annotations  # 系统 Python 3.9 不支持 PEP 604 的 `X | Y` 注解，惰性化注解以兼容

import fnmatch
import importlib.util
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
from pathlib import Path


WRITE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch", "ApplyPatch"}
AUTH_WORDS = (
    "执行", "动手", "改吧", "可以改", "同意执行", "授权执行",
    "授权修改", "授权写入", "授权更新", "同意修改", "批准执行", "批准修改", "照做", "做吧",
)
IS_CODEX_ENV = os.environ.get("CODEX", "") == "1"

# 问号/吗 判断在 has_obsidian_confirm 和 has_explicit_authorization 之间共享
# （两者的 negative_re 动词表语义不同，不合并；只共享这部分 + 调用形态）。
# 「吗」后缀含硬标点（。！？）也含子句软标点（，、；），否则子句切分后
# 「写入 Obsidian 吗，先别」里的「吗」既不在子句末尾、后又跟软逗号，会漏判成疑问。
# 「吗」需紧跟标点或落在词/子句末尾，避免误伤「吗啡」等含「吗」的正常词。
_QUESTION_RE = re.compile(r"[?？]|吗(?:[。！!？?，、；;,]|$)")


def _is_negative_or_question(text: str, negative_re: "re.Pattern[str]") -> bool:
    return bool(negative_re.search(text) or _QUESTION_RE.search(text))


# 子句切分：按中文/半角标点切开，且保留每段的尾随标点（问号留在子句内，
# 疑问判定才能命中）。用于把「确认词 + 同行问句」按子句判定，避免整行被
# 行尾问句/否定吞掉确认词（同行问句误杀，2026-07-11 实测两例）。
_CLAUSE_RE = re.compile(r"[^，。；！？、,.;!?]+[，。；！？、,.;!?]?")


def _affirmative_clauses(latest_message: str, negative_re: "re.Pattern[str]"):
    """产出最近一条消息里既非否定也非疑问的子句原文（含尾随标点）。

    先按行、再按子句切分，逐子句判否定/疑问；确认词与否定/疑问共处同一
    子句才否决，跨子句的问句不再牵连含确认词的子句。
    """
    for line in latest_message.splitlines():
        for clause in _CLAUSE_RE.findall(line):
            text = clause.strip()
            if not text:
                continue
            if _is_negative_or_question(text, negative_re):
                continue
            yield text

# ── PersonalWiki 受控捕获通道 ──────────────────────────────────────────────
# 只允许 Write / Edit；MultiEdit / Bash / apply_patch / ApplyPatch 继续按跨项目授权处理。
PERSONALWIKI_ROOT = Path.home().resolve() / "Obsidian" / "PersonalWiki"
# 允许写入的根目录前缀（_templates/ 不在列）
PERSONALWIKI_ALLOWED_ROOTS = (
    "项目/", "认知/", "复盘/", "方案/", "规范/",
    "分享/", "操作/", "决策/", "关于我/", "想法库/", "选题库/",
    "来源资料/",
)
# 白名单内的显式排除前缀：个人档案（保单等隐私原件）AI 完全不碰，连 .md 摘要也不写。
# 优先级高于 PERSONALWIKI_ALLOWED_ROOTS（2026-07-11 用户拍板）。
PERSONALWIKI_EXCLUDED_PREFIXES = (
    "来源资料/个人档案/",
)
# Obsidian 绑定确认词（比通用授权词更严格，必须含 Obsidian/PersonalWiki 关键字）
OBSIDIAN_CONFIRM_WORDS = (
    "写入 Obsidian", "记录到 Obsidian", "记到 Obsidian",
    "归档到 Obsidian", "沉淀到 Obsidian", "捕获到 Obsidian",
    "写入 PersonalWiki", "记录到 PersonalWiki", "归档到 PersonalWiki",
    "执行归档", "执行写入",
)
# 归一化：去除所有空白字符（含半角/全角空格、不换行空格等）+ casefold，
# 避免用户输入「写入Obsidian」（无空格）时被漏判为未确认。
_WHITESPACE_RE = re.compile(r"[\s　 ]+")


def _normalize_confirm_text(s: str) -> str:
    return _WHITESPACE_RE.sub("", s).casefold()


OBSIDIAN_CONFIRM_WORDS_NORMALIZED = tuple(_normalize_confirm_text(w) for w in OBSIDIAN_CONFIRM_WORDS)
# PersonalWiki 内绝对禁区（路径片段）
PERSONALWIKI_FORBIDDEN_SEGMENTS = (
    "/.obsidian/", "/.git/", "/_templates/",
)
# PersonalWiki 内绝对禁区（文件名模式）
PERSONALWIKI_FORBIDDEN_NAMES = (".env", ".key", ".pem", "credentials", "secrets")


def is_personalwiki_forbidden(target: Path) -> bool:
    """目标在 PersonalWiki 内部但属于绝对禁区时返回 True。"""
    target_str = target.as_posix()
    for seg in PERSONALWIKI_FORBIDDEN_SEGMENTS:
        if seg in target_str or target_str.endswith(seg.rstrip("/")):
            return True
    name_lower = target.name.lower()
    for pattern in PERSONALWIKI_FORBIDDEN_NAMES:
        if pattern in name_lower:
            return True
    return False


def personalwiki_allowed_root(target: Path) -> bool:
    """目标路径相对于 PERSONALWIKI_ROOT 是否落在允许的根目录前缀内。"""
    try:
        rel = target.relative_to(PERSONALWIKI_ROOT)
    except ValueError:
        return False
    rel_str = rel.as_posix() + "/"  # 末尾加 / 使前缀匹配更精确
    if any(rel_str.startswith(prefix) for prefix in PERSONALWIKI_EXCLUDED_PREFIXES):
        return False
    return any(rel_str.startswith(prefix) for prefix in PERSONALWIKI_ALLOWED_ROOTS)


def has_obsidian_confirm(messages: list[str]) -> bool:
    """最近一条用户消息含 Obsidian 绑定确认词时返回 True。"""
    latest = messages[-1] if messages else ""
    # A structured answer is checked against its real question below. Never
    # scan the quoted question/options as if the user approved their contents.
    if "<send_user_message_question_reply>" in latest:
        return False
    negative_re = re.compile(
        r"(?:不|勿|莫|没|未)(?:要|能|可以|同意|归档|写入|记录|记|沉淀|捕获|同步|动|改|执行|写)"
        r"|别(?:归档|写入|记录|记|沉淀|捕获|同步|动|改|执行|写|要|能|可以|同意)"
    )
    for text in _affirmative_clauses(latest, negative_re):
        normalized_text = _normalize_confirm_text(text)
        if any(word in normalized_text for word in OBSIDIAN_CONFIRM_WORDS_NORMALIZED):
            return True
    return False


_PURE_CONTINUATION_RE = re.compile(
    r"^(?:那就)?(?:继续(?:吧|做|执行|完成|收尾|下去)?|接着(?:做|执行|完成)?|"
    r"做完吧?|把剩下的做完|完成剩余(?:工作)?|收尾吧?|继续吧做完)(?:啊|吧)?"
    r"(?:(?:不要|别)(?:过度|重复|频繁)?(?:验证|检查)|"
    r"(?:不要|别)?浪费(?:我的)?(?:token|额度))*$"
)
_PURE_STATUS_QUERY_RE = re.compile(
    r"^(?:也就是)?(?:全部|都|已经)?(?:做完|完成)了?吗$"
)
_PURE_RESOURCE_CONSTRAINT_RE = re.compile(
    r"^(?:(?:不要|别)(?:过度|重复|频繁)?(?:验证|检查)|"
    r"(?:不要|别)?浪费(?:我的)?(?:token|额度))+$"
)


def is_pure_continuation_message(message: str) -> bool:
    normalized = re.sub(r"[\s　，。；！？、,.;!?]+", "", message).casefold()
    return bool(_PURE_CONTINUATION_RE.fullmatch(normalized))


def is_task_continuity_context(message: str) -> bool:
    normalized = re.sub(r"[\s　，。；！？、,.;!?]+", "", message).casefold()
    return bool(
        _PURE_CONTINUATION_RE.fullmatch(normalized)
        or _PURE_STATUS_QUERY_RE.fullmatch(normalized)
        or _PURE_RESOURCE_CONSTRAINT_RE.fullmatch(normalized)
    )


def has_inherited_obsidian_confirm(messages: list[str]) -> bool:
    """纯续做消息可继承同一 transcript 中紧邻任务的 Obsidian 确认。"""
    if not messages or not is_pure_continuation_message(messages[-1]):
        return False
    for message in reversed(messages[:-1]):
        if has_obsidian_confirm([message]):
            return True
        if is_task_continuity_context(message):
            continue
        return False
    return False


def check_personalwiki_capture(
    tool_name: str, tool_input: dict, target: Path, messages: list[str]
) -> tuple[str, bool] | None:
    """
    检查是否满足 PersonalWiki 受控捕获通道的所有门禁。
    返回 None 表示放行；返回 (reason, can_fallback) 表示拦截原因，
    can_fallback=True 时允许调用方回落至跨项目授权三要件（has_explicit_authorization）再放行一次。
    调用前提：target 已确认在 PERSONALWIKI_ROOT 下。
    注意：此函数只处理 Write / Edit；调用方应在调用前过滤掉 MultiEdit 等其他工具。
    """
    # 门禁 1：绝对禁区（.obsidian/.git/_templates/.env/.key 等）——终局，不可回落
    if is_personalwiki_forbidden(target):
        return (
            f"目标路径属于 PersonalWiki 内绝对禁区（.obsidian/.git/_templates/.env 等），不在受控捕获通道内",
            False,
        )

    # 门禁 2：必须是 .md 文件——终局，不可回落
    if target.suffix.lower() != ".md":
        return (f"PersonalWiki 受控捕获通道只允许写入 .md 文件，当前后缀：{target.suffix}", False)

    # 门禁 3：路径前缀必须在白名单——终局，不可回落
    if not personalwiki_allowed_root(target):
        try:
            rel = target.relative_to(PERSONALWIKI_ROOT)
        except ValueError:
            rel = target
        return (
            (
                f"PersonalWiki 受控捕获通道：路径 {rel} 不在允许的根目录前缀内"
                f"（允许：{', '.join(PERSONALWIKI_ALLOWED_ROOTS[:-1])}… 等）"
            ),
            False,
        )

    # 门禁 4：最近用户消息必须含 Obsidian 绑定确认词，或存在覆盖该目标的
    # 有效结构化授权文件（write-authorization.sh grant --scope obsidian）——
    # 终局，不可回落。只认 scope=obsidian 的票，cross-project 票开不了这道门
    # （2026-08-10 独立审查 P1-1：scope 分区，两条防线互不通吃）。
    if not has_obsidian_confirm(messages) and not check_write_authorization(target, "obsidian"):
        return (
            (
                "PersonalWiki 受控捕获通道：未检测到 Obsidian 绑定确认词，也没有覆盖该路径的"
                "有效结构化授权文件（scope=obsidian）。需在最近一条消息中明确说「写入 Obsidian」"
                "「归档到 Obsidian」「执行归档」等确认词，或用 write-authorization.sh grant "
                "--scope obsidian 生成授权。"
            ),
            False,
        )

    # 门禁 5a：Write 只允许新建（目标文件不存在）——终局，不可回落
    if tool_name == "Write":
        if target.exists():
            return (
                (
                    f"PersonalWiki 受控捕获通道：Write 只允许新建 .md 文件，"
                    f"目标文件已存在：{target.name}。如需追加内容请使用 Edit。"
                ),
                False,
            )
        return None  # 放行

    # 门禁 5b：Edit 只允许追加式编辑（new_string 包含完整 old_string 且更长）——可回落至授权三要件
    # 注意：old_str 为空也拦截——空 old_string + new=整篇等同于整体写入，绕过 Write「文件必须不存在」门禁。
    if tool_name == "Edit":
        old_str = tool_input.get("old_string", "") or ""
        new_str = tool_input.get("new_string", "") or ""
        if not (old_str and new_str and old_str in new_str and len(new_str) > len(old_str)):
            return (
                (
                    "PersonalWiki 受控捕获通道：Edit 只允许追加式编辑"
                    "（old_string 不能为空，new_string 必须包含完整 old_string 且更长）。"
                    "改写/删除/移动内容属跨项目写：需满足授权三要件，并在最近一条用户消息中"
                    "包含明确授权词（执行/动手/改吧等）后重试。"
                ),
                True,
            )
        return None  # 放行

    # 其他情况（理论上不可达，因为调用方已过滤）——终局，不可回落
    return ("PersonalWiki 受控捕获通道：不支持的工具类型", False)


def emit_stderr_summary(level: str, scene: str, reason: str, action: str) -> None:
    icon = "⛔" if level == "block" else "⚠️"
    label = "Echo Hook 拦截" if level == "block" else "Echo Hook 提醒"
    lines = [
        f"{icon} {label} [pretool-cross-project/{scene}]",
        f"原因：{reason}",
        f"怎么办：{action}",
    ]
    print("\n".join(lines), file=sys.stderr)


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False))
    raise SystemExit(0)


def allow() -> None:
    emit({"continue": True})


def block(message: str) -> None:
    if IS_CODEX_ENV:
        emit({"decision": "block", "reason": message})
    emit({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": message,
        }
    })


def resolve_from(base: Path, raw_path: str) -> Path | None:
    if not isinstance(raw_path, str) or not raw_path.strip():
        return None
    candidate = Path(raw_path.strip()).expanduser()
    if not candidate.is_absolute():
        candidate = base / candidate
    try:
        return candidate.resolve()
    except Exception:
        return candidate.absolute()


def is_relative_to(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def content_text(content) -> str:
    if isinstance(content, str):
        return content
    parts: list[str] = []
    if isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") in {"text", "input_text", "output_text"}:
                text = block.get("text", "") or ""
                if text:
                    parts.append(text)
    return "\n".join(parts)


def extract_user_text(event: dict) -> str:
    if not isinstance(event, dict):
        return ""

    # isMeta 事件不是用户说的话：Stop hook 反馈、Skill 正文注入等都以
    # type=user / role=user + isMeta=true 落盘，且出现在真实用户消息之后。
    # 不排除会造成两类错误：①真实确认词被 meta 文本顶掉（该放行的被拦）；
    # ②Skill 正文里恰好含「记录到 Obsidian」等字样时冒充用户确认（该拦的被放）。
    # 真机证据见 ~/.claude/projects/-Users-xili-Echo/7ab7e8b3-*.jsonl 第 42/95/166/182 行。
    if event.get("isMeta") is True:
        return ""

    # mid-turn 排队消息：用户在 AI 执行过程中途发的消息先以
    # {"type":"queue-operation","operation":"enqueue","content":"..."} 落盘，
    # 要等当前轮结束 dequeue 后才补出 type=user 事件。期间 PreToolUse 触发时
    # 只有 enqueue 事件可见——不认它，中途说的确认词就等于没说。
    # 真机证据：同上 jsonl 第 173 行 enqueue（03:43:44.761）→ 第 178 行 user 事件，
    # 中间隔约 2 秒，执行中的工具调用全落在这个窗口里。
    if event.get("type") == "queue-operation" and event.get("operation") == "enqueue":
        content = event.get("content", "")
        return content if isinstance(content, str) else ""

    if event.get("type") == "event_msg":
        payload = event.get("payload", {})
        if isinstance(payload, dict) and payload.get("type") == "user_message":
            text = content_text(payload.get("content"))
            return text or (payload.get("message", "") or "")

    payload = event.get("payload", {})
    if event.get("type") == "response_item" and isinstance(payload, dict):
        if payload.get("type") == "message" and payload.get("role") == "user":
            kinds = payload.get("internal_chat_message_metadata_passthrough", {}).get("content_item_kinds")
            if kinds is not None and kinds != ["user.text"]:
                return ""
            return content_text(payload.get("content")) or ""

    message = event.get("message", {})
    if isinstance(message, dict) and message.get("role") == "user":
        return content_text(message.get("content")) or ""

    return ""


def recent_user_messages(transcript_path: str, limit: int = 40) -> list[str]:
    if not transcript_path:
        return []
    transcript = Path(transcript_path)
    if not transcript.exists():
        return []

    try:
        lines = transcript.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return []

    messages: list[str] = []
    for line in reversed(lines):
        if len(messages) >= limit:
            break
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except Exception:
            continue
        text = extract_user_text(event).strip()
        if text:
            messages.append(text)
    messages.reverse()
    return messages


def update_capture_scope(text: str, scope: dict) -> dict:
    """Apply direct scope instructions, not quoted rules or question text."""
    for line in text.splitlines():
        clauses = _CLAUSE_RE.findall(line)
        if not clauses:
            continue
        # Interpret the leading instruction only. A cancellation quoted later
        # inside an explanation is not a new instruction to cancel this task.
        clause = _normalize_confirm_text(clauses[0]).strip("，。；！？、,.;!?")
        if _QUESTION_RE.search(clauses[0]):
            continue
        revoke = r"(?:请)?(?:现在)?(?:先|暂时)?(?:撤销|取消|暂停|停止)(?:刚才|之前|前面|上述|本轮|本次|这次)?(?:的)?(?:授权|同步|写入)(?:到)?(?:obsidian|personalwiki|知识库|上述文件|这些文件)?(?:操作|任务)?(?:了|吧)?"
        pause = r"(?:请)?(?:现在)?(?:先|暂时)?(?:不要|别|暂不|先不)(?:再|继续)?(?:写入|同步)(?:到)?(?:obsidian|personalwiki|知识库|上述文件|这些文件)?(?:了|吧)?"
        if re.fullmatch(revoke, clause) or re.fullmatch(pause, clause) or re.match(r"(?:另起|开始新|换个|新)任务", clause):
            return {}
        if re.fullmatch(r"(?:其他|其余|另外)(?:[0-9一二两三四五六七八九十]+个?)?(?:文件|目标)(?:先|暂时)?(?:不写|不更新|不同步|不要写入)(?:了|吧)?", clause):
            return {}  # An unspecified remaining subset is not an approval.
        narrow = re.fullmatch(r"(?:请)?(?:只|仅|仅需|仅允许)(?:同步|写入|更新|保留)(.+)", clause)
        if narrow:
            remainder = narrow[1]
            selected = {}
            for path, operation in scope.items():
                aliases = (path.casefold(), Path(path).name.casefold(), Path(path).stem.casefold())
                if any(alias in remainder for alias in aliases):
                    selected[path] = operation
                    for alias in aliases:
                        remainder = remainder.replace(alias, "")
            remainder = re.sub(r"[`\s、，,和及与]|(?:这个|这些)?文件", "", remainder)
            # Unknown labels or ordinals must not preserve a guessed remainder.
            return selected if selected and not remainder else {}
    return scope


def scoped_capture_permission(transcript_path: str, command: str):
    """Recover only a direct answer bound to an actual scoped question.

    Returns None for legacy, unscoped confirmation. An observed scoped task
    remains scoped through mechanism/context updates, until canceled or replaced.
    No tool receipt, assistant text, parent message or confirmation cache grants it.
    """
    questions = {}
    scope = {}
    seen = False
    try:
        with Path(transcript_path).open(encoding="utf-8") as stream:
            for line in stream:
                event = json.loads(line)
                payload = event.get("payload", {})
                if event.get("type") != "response_item" or not isinstance(payload, dict):
                    continue
                if payload.get("type") == "function_call" and payload.get("name") == "request_user_input_async":
                    args = payload.get("arguments", {})
                    args = json.loads(args) if isinstance(args, str) else args
                    questions[payload.get("call_id")] = args.get("questions", [])
                    if len(questions) > 40:
                        questions.pop(next(iter(questions)))
                    continue
                if (payload.get("type") != "message" or payload.get("role") != "user"
                        or payload.get("internal_chat_message_metadata_passthrough", {}).get("content_item_kinds") != ["user.text"]
                        or event.get("isMeta") is True):
                    continue
                text = content_text(payload.get("content"))
                reply = re.fullmatch(r"\s*<send_user_message_question_reply>\s*(\[.*\])\s*</send_user_message_question_reply>\s*", text, re.S)
                if reply:
                    seen = True
                    for item in json.loads(reply[1]):
                        key = json.loads(item.get("questionItemId", "null"))
                        if not isinstance(key, list) or len(key) != 3 or key[0] != "request_user_input_async" or type(key[2]) is not int:
                            continue
                        choices = questions.get(key[1], [])
                        if not 0 <= key[2] < len(choices):
                            continue
                        question = choices[key[2]]
                        title = question.get("title", "")
                        if item.get("question") != title:
                            continue
                        proposed = {}
                        for path, description in re.findall(r"`(/[^`\n]+\.md)`[：:]([^\n]*)", title):
                            target = Path(path).resolve()
                            if not personalwiki_allowed_root(target) or is_personalwiki_forbidden(target):
                                continue
                            operation = "replace_zone" if "同步区" in description else ("append" if "追加" in description else ("create_only" if "新建" in description else ""))
                            if operation:
                                proposed[str(target)] = operation
                        if not proposed:
                            continue
                        seen = True
                        answer = item.get("answer", "")
                        options = question.get("options", [])
                        # accepted:true only means the question was displayed.
                        # Approval comes exclusively from the real user's answer.
                        if answer in options and re.fullmatch(r"(?:授权|批准)(?:同步|写入)(?:这)?\s*[0-9一二三四五六七八九十]+\s*个文件", answer):
                            scope = proposed
                        else:
                            scope = {}
                    continue
                scope = update_capture_scope(text, scope)
                paths = {str(Path(path).resolve()) for path in re.findall(r"/[^`\s<>]+\.md", text) if personalwiki_allowed_root(Path(path).resolve())}
                if seen and paths and not paths <= set(scope):
                    scope = {}  # A new target never inherits an earlier grant.
        if not seen:
            return None
        argv = shlex.split(command)
        canonical = (Path.home() / "Echo/scripts/obsidian_capture/capture.py").resolve()
        invoked = Path(argv[1]).expanduser() if len(argv) > 1 else Path("/")
        invoked = invoked if invoked.is_absolute() else Path(os.getcwd()) / invoked
        if (len(argv) != 8 or argv[0] != "python3" or invoked.resolve() != canonical
                or argv[2] not in {"write", "create"} or argv[3] != "--protocol"
                or argv[5] != "--content-file" or argv[7] != "--confirm"):
            return False, "已授权范围只支持原规范 write/create 命令及 --confirm。"
        spec = importlib.util.spec_from_file_location("echo_capture_scope_check", canonical)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        protocol = module.load_write_protocol(argv[4])
        target = module._resolve_target_file(module.DEFAULT_VAULT, protocol.get("target_file", ""))
        operation = protocol.get("operation")
        if scope.get(str(target.resolve())) != operation or (argv[2] == "create") != (operation == "create_only"):
            return False, "目标或操作不在本轮直接用户明确授权范围，或授权已撤销。"
        content = Path(argv[6]).read_text(encoding="utf-8")
        computed = module._compute_create(protocol, content, vault=module.DEFAULT_VAULT) if argv[2] == "create" else module._compute_write(protocol, content, vault=module.DEFAULT_VAULT)
        return not computed.blocked, computed.message
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError):
        return False, "无法核对本轮直接用户授权及现有捕获协议。"


def has_explicit_authorization(messages: list[str]) -> bool:
    negative_re = re.compile(
        r"(?:不|勿|莫|没|未)(?:要|能|可以|同意|授权|执行|动手|归档|写入|记录|记|沉淀|捕获|同步|动|改|写)"
        r"|别(?:动|改|执行|归档|写入|记录|记|沉淀|捕获|同步|要|能|可以|同意)"
    )

    latest_message = messages[-1] if messages else ""
    for text in _affirmative_clauses(latest_message, negative_re):
        if any(word in text for word in AUTH_WORDS):
            return True
    return False


def is_forbidden_path(target: Path) -> bool:
    target_str = target.as_posix()
    name = target.name.lower()
    home = Path.home().resolve()

    if "/.git/" in target_str or target_str.endswith("/.git"):
        return True
    if fnmatch.fnmatch(name, ".env*"):
        return True
    if "credentials" in name or "secrets" in name:
        return True
    if name.endswith(".key") or name.endswith(".pem"):
        return True
    if is_relative_to(target, home / ".ssh"):
        return True
    if any(parent.name == "hooks" and parent.parent.name.startswith(".") for parent in target.parents):
        return True
    return False


def is_scratchpad_path(target: Path) -> bool:
    """目标是否落在 Claude Code 会话级系统 scratchpad 目录树内。

    路径形态：/private/tmp/claude-<uid>/<project-slug>/<session-id>/scratchpad/**
    系统提示明确该目录可自由使用，不属于任何项目边界。
    只校验到 scratchpad 层，不精确匹配 session-id——因为子代理的 session_id
    与主会话不同，而 scratchpad 路径用的是主会话 ID，精确匹配会把子代理写入
    再度误拦（正是本次要修的场景）。该目录本身是系统级临时区，放宽整棵
    scratchpad 树风险极低。
    """
    try:
        base = Path(f"/private/tmp/claude-{os.getuid()}").resolve()
    except Exception:
        return False
    if not is_relative_to(target, base):
        return False
    rel = target.relative_to(base).parts
    return len(rel) >= 3 and rel[2] == "scratchpad"


def is_temp_area(target: Path) -> bool:
    """目标是否落在「临时产物公共区」：scratchpad ∪ /tmp(含 /private/tmp) ∪
    tempfile.gettempdir() ∪ ~/Downloads/_temp。

    Write/Edit 链与 Bash 链共用同一判定（P1-3 独立审查发现：原先 Bash 链单独放
    行 /tmp 而 Write 链只认 scratchpad，同一目标两链口径分裂会诱导「改用 Bash
    绕过 Write」；且全局规则约定的中间产物落点 ~/Downloads/_temp/{项目名}/ 未
    被任何一条链豁免，被跨项目写检测连带拦死）。调用方需自行保证 is_forbidden_path
    优先级更高（先拦禁区文件，再判本豁免）。
    """
    if is_scratchpad_path(target):
        return True
    bases: list[Path] = []
    for raw_base in ("/tmp", tempfile.gettempdir()):
        try:
            bases.append(Path(raw_base).resolve())
        except Exception:
            continue
    try:
        bases.append((Path.home() / "Downloads" / "_temp").resolve())
    except Exception:
        pass
    for base in bases:
        if target == base or is_relative_to(target, base):
            return True
    return False


def is_memory_path(target: Path) -> bool:
    """目标是否落在 Claude Code 的项目级 AI 自管记忆目录树内。

    Claude: ~/.claude/projects/<项目>/memory/**
    仅判定路径归属，.md 限制与禁区优先级由调用点负责。

    Codex 的 ~/.codex/memories/** 不在这里豁免：宿主只允许用户明确请求后
    更新 extensions/ad_hoc/notes，不能把整棵 memories 树视为自动授权区。
    """
    home = Path.home().resolve()
    claude_projects = (home / ".claude" / "projects").resolve()
    if is_relative_to(target, claude_projects):
        rel = target.relative_to(claude_projects).parts
        if len(rel) >= 2 and rel[1] == "memory":
            return True
    return False


CODEX_MEMORY_ROOT = (Path.home() / ".codex" / "memories").resolve()
CODEX_MEMORY_NOTES_ROOT = (CODEX_MEMORY_ROOT / "extensions" / "ad_hoc" / "notes").resolve()


def is_codex_memory_path(target: Path) -> bool:
    return target == CODEX_MEMORY_ROOT or is_relative_to(target, CODEX_MEMORY_ROOT)


def check_codex_memory_update(target: Path, messages: list[str]) -> str | None:
    """校验 Codex 宿主允许的用户显式记忆更新；返回 None 表示允许该目标。"""
    if not is_relative_to(target, CODEX_MEMORY_NOTES_ROOT):
        return "Codex 记忆更新只允许写入 extensions/ad_hoc/notes 目录"
    if target.suffix.lower() != ".md":
        return "Codex 记忆更新只允许写入 .md 文件"

    latest = messages[-1] if messages else ""
    negative_re = re.compile(
        r"(?:不|勿|莫|没|未)(?:要|能|可以|同意|记录|记|保存|更新|补充|添加|写入|执行|写)"
        r"|别(?:记录|记|保存|更新|补充|添加|写入|执行|写|要|能|可以|同意)"
    )
    request_re = re.compile(
        r"(?:写入|记录到|记到|保存到|更新|补充到|添加到).{0,24}"
        r"(?:codex)?(?:memory|memories|记忆)"
        r"|(?:请|帮我|麻烦)?记住(?:这|这个|这些|以上|下列|如下|[:：])"
    )
    for clause in _affirmative_clauses(latest, negative_re):
        normalized = _normalize_confirm_text(clause)
        if request_re.search(normalized):
            return None
    return "最近一条用户消息没有明确请求更新 Codex 记忆"


# ── 结构化授权文件机制 ──────────────────────────────────────────────────────
# 由 scripts/shared/write-authorization.sh grant 生成，供跨项目写检测（Write/
# Edit/MultiEdit 链与 Bash 链共用）作为字面词表判定之外的另一条放行路径。
# 目录可用 ECHO_WRITE_AUTH_DIR 覆盖（测试用，生产默认 ~/Echo/.echo/write-authorizations/）。
# 诚实边界：授权文件可被任何能写 ~/Echo 的会话伪造，本机制挡的是「顺手绕过」，
# 不是「蓄意绕过」——与既有 CLI selftest 环境变量口径一致。
WRITE_AUTH_DIR = Path(
    os.environ.get("ECHO_WRITE_AUTH_DIR", "") or str(Path.home() / "Echo" / ".echo" / "write-authorizations")
).expanduser()


def check_write_authorization(target: Path, required_scope: str) -> bool:
    """是否存在覆盖 target 的有效（未过期、未撤销、scope 匹配）结构化授权文件。

    scope 分区（2026-08-10 独立审查 P1-1）：cross-project 票只能开跨项目写检测
    链的门，obsidian 票只能开 PersonalWiki 门禁 4 的门，两条防线互不通吃。
    旧记录/未写 scope 字段的记录按 cross-project 处理（write-authorization.sh
    grant 默认 scope 就是 cross-project，向后兼容同一口径）。
    """
    if not WRITE_AUTH_DIR.exists():
        return False
    now = time.time()
    try:
        files = sorted(WRITE_AUTH_DIR.glob("*.json"))
    except Exception:
        return False
    for f in files:
        try:
            rec = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(rec, dict) or rec.get("revoked"):
            continue
        if rec.get("scope", "cross-project") != required_scope:
            continue
        try:
            if float(rec.get("expires_at", 0)) <= now:
                continue
        except (TypeError, ValueError):
            continue
        targets = rec.get("targets", [])
        if not isinstance(targets, list):
            continue
        for prefix in targets:
            if not isinstance(prefix, str) or not prefix:
                continue
            try:
                prefix_path = Path(prefix).expanduser().resolve()
            except Exception:
                continue
            if target == prefix_path or is_relative_to(target, prefix_path):
                return True
    return False


# ── Bash 通用跨项目写入检测 ──────────────────────────────────────────────────
def get_project_root(cwd: Path) -> Path:
    """当前项目根 = cwd 所在 git 仓库根；找不到则用 cwd 本身兜底。"""
    try:
        result = subprocess.run(
            ["git", "-C", str(cwd), "rev-parse", "--show-toplevel"],
            capture_output=True, text=True, timeout=5,
        )
        if result.returncode == 0:
            out = result.stdout.strip()
            if out:
                return Path(out).resolve()
    except Exception:
        pass
    return cwd


_BASH_CMD_SPLIT_RE = re.compile(r"&&|\|\||;|\|")
_BASH_REDIRECT_TARGET_RE = re.compile(r"(?:>>|>)\s*['\"]?(\S+?)['\"]?(?:\s|$)")
_BASH_CP_LIKE_CMDS = {"cp", "mv", "rsync"}
_BASH_DIRECT_TARGET_CMDS = {"mkdir", "rm", "touch", "tee"}


def _extract_bash_write_targets(cmd: str, cwd: Path) -> list[Path]:
    """启发式提取 Bash 命令里的写入目标候选路径（外部路径判断由调用方做）。

    只覆盖 cp/mv/rsync 最后一个参数、>/>> 重定向目标、sed -i/perl -pi/tee/
    mkdir/rm 的操作对象这几种明确写入语义形态；不是完整 shell 解析器，只读
    命令（grep/cat/ls 等引用外部路径）不会命中任何一条规则。
    """
    candidates: list[str] = []

    for m in _BASH_REDIRECT_TARGET_RE.finditer(cmd):
        candidates.append(m.group(1))

    for sub in _BASH_CMD_SPLIT_RE.split(cmd):
        sub = sub.strip()
        if not sub:
            continue
        tokens = sub.split()
        if not tokens:
            continue
        head = tokens[0].rsplit("/", 1)[-1]
        args = [t for t in tokens[1:] if not t.startswith("-")]
        if head in _BASH_CP_LIKE_CMDS:
            if args:
                candidates.append(args[-1])
        elif head in _BASH_DIRECT_TARGET_CMDS:
            candidates.extend(args)
        elif head in ("sed", "perl") and ("-i" in tokens or "-pi" in tokens):
            candidates.extend(args)

    targets: list[Path] = []
    home = str(Path.home())
    for raw in candidates:
        raw = raw.strip().strip("'\"")
        if not raw:
            continue
        if raw.startswith("~"):
            raw = home + raw[1:]
        elif raw.startswith("$HOME"):
            raw = home + raw[len("$HOME"):]
        elif not raw.startswith("/"):
            continue
        resolved = resolve_from(cwd, raw)
        if resolved is not None:
            targets.append(resolved)
    return targets


raw = os.environ.get("CROSS_PROJECT_HOOK_INPUT", "")
try:
    data = json.loads(raw) if raw else {}
except Exception:
    emit_stderr_summary(
        "warn", "malformed-json-fail-open",
        "Hook 输入不是可解析的 JSON，无法确认工具类型",
        "保持既有放行语义；检查宿主 Hook 包装与事件字段。",
    )
    allow()

if not isinstance(data, dict):
    emit_stderr_summary(
        "warn", "non-object-json-fail-open",
        "Hook 输入 JSON 不是对象，无法确认工具类型",
        "保持既有放行语义；检查宿主 Hook 包装与事件字段。",
    )
    allow()

tool_name = data.get("tool_name", "") or ""

# cwd 提前到这里计算：Bash 通用跨项目写入检测（下方）与 Write/Edit 链共用同一个 cwd。
# P1-4 修复：包 try/except，且不在此处 allow() 提前退出——PW 窄口（下面）不依赖
# cwd，cwd 解析失败（如所在目录已被删除，os.getcwd() 抛 FileNotFoundError）时
# 仍应正常执行 PW 窄口；只有依赖 cwd 的通用 Bash 检测和 Write/Edit 链需要各自
# 在 cwd 不可用时 fail-open（各自处理，见下方对应分支），不扩大原有 fail-open 语义。
try:
    cwd = resolve_from(Path("/"), os.environ.get("PWD", "") or os.getcwd())
except Exception:
    cwd = None

# 会话项目根：git root of cwd（找不到则退化为 cwd 本身）。修复 2026-08-14：
# 之前 Write/Edit 链直接用 `cwd` 做「当前项目」基准——shell 内执行端 `cd` 进
# 项目子目录（如 codex-skills/xxx/references/）后残留的 cwd 比项目根更深，
# 导致同项目内、但不在该子目录下的写入目标被误判跨项目拦下（乡愁 v5 单次
# 误拦等授权 36 分钟，2026-08-14 真机实证）。用 git root 收敛回项目边界：
# 无论 cd 到多深，只要仍在同一 git 仓库内，project_root 恒等，写入目标落在
# 仓库内一律不算跨项目；真正的跨仓库/跨项目写入（git root 不同）判定不变，
# 防线不弱化。get_project_root 内部已有 try/except，此处不重复包裹。
project_root = get_project_root(cwd) if cwd is not None else None
if cwd is None:
    emit_stderr_summary(
        "warn", "unknown-cwd-fail-open",
        "当前工作目录不可用，依赖 cwd 的跨项目路径判断将保持既有放行语义",
        "检查宿主传入的 PWD 与进程当前目录；PersonalWiki Bash 窄口仍继续执行。",
    )

# ── Bash 窄口：PersonalWiki 写入拦截 ────────────────────────────────────────
# 本拦截优先于 Echo 特权（对所有会话一致生效）。
# 原则：只拦 PersonalWiki 路径 + 明确写入信号的 Bash 命令；其余 Bash 一律放行。
# 这是「窄口」，不是通用 Bash 命令解析器：变量拼接路径、间接调用、复杂管道等
# 仍可能绕过，复杂 Bash 写入靠规则层 + 收尾检查兜底。
if tool_name == "Bash":
    _cmd = (data.get("tool_input") or {}).get("command", "") or ""

    # ── attach.py 受控二进制复制豁免 ─────────────────────────────────────
    # 目的：让 scripts/personalwiki-attach/attach.py 能通过 Bash 调用把附件
    # 复制进 PersonalWiki 白名单目录，而不被下面的写入信号判定拦下。
    # 条件（两者都满足才放行）：
    #   1) 命令整体只是一条 attach.py 调用——以 python3/python 开头，包含
    #      脚本路径标记，且全命令不含 ; & | ` $ 这些能拼接/注入第二条命令
    #      的字符（比裸正则匹配脚本路径更严格：任何分隔符都直接判不匹配）。
    #   2) 最近一条用户消息含 Obsidian 绑定确认词（has_obsidian_confirm）。
    # 诚实边界：这只是正则级别的窄口判断，挡不住 AI 用变量间接拼出等价命令
    # （如 CMD="attach.py ..."; python3 $CMD）。真正的兜底在规则层（不得绕过
    # 受控通道）和 attach.py 自身的全套校验（红线文件名/扩展名白名单/目标目录
    # 白名单/已存在拒绝等）——即便窄口被绕过，attach.py 本身仍会挡下越权操作。
    # fail-closed：attach.py 标记出现且命令是「执行形态」时，在本分支终局判定，
    # 绝不落回下方原窄口——否则 `python3 $HOME/.../attach.py --confirm` 这类含 $
    # 的变体会因不满足严格形态而落回原窄口，而原窄口不认识 attach.py（无 PW 路径
    # 字面量、无写入信号）→ 无确认词也被放行，绕过豁免分支的确认词门禁。
    # 执行形态 = 首 token 是解释器（python/bash/sh/zsh/env）或命令直接以脚本路径
    # 开头；grep/cat 等只是「提及」脚本路径的只读命令不进本分支（判动作不判话题，
    # 避坑手册第 125 条），走原窄口按写入信号判定。
    # 诚实边界：xargs、command、变量拼接等更深的间接执行形态挡不全，靠规则层 +
    # attach.py 自身全套校验（dry-run 默认、白名单、红线、只新建）兜底。
    _ATTACH_SCRIPT_MARKER = "scripts/personalwiki-attach/attach.py"
    _UNSAFE_CMD_CHARS_RE = re.compile(r"[;&|`$]")
    _attach_call_re = re.compile(r"^\s*python3?\s+\S*scripts/personalwiki-attach/attach\.py(?:\s|$)")
    _EXEC_FIRST_TOKENS = {"python", "python3", "bash", "sh", "zsh", "env"}
    _cmd_tokens = _cmd.split()
    _first_raw = _cmd_tokens[0] if _cmd_tokens else ""
    _is_exec_shape = (
        _first_raw.rsplit("/", 1)[-1] in _EXEC_FIRST_TOKENS  # python3 x.py / bash x
        or _ATTACH_SCRIPT_MARKER in _first_raw               # 直接以脚本路径执行
    )
    if _ATTACH_SCRIPT_MARKER in _cmd and _is_exec_shape:
        _is_strict_attach_call = (
            bool(_attach_call_re.match(_cmd))
            and not _UNSAFE_CMD_CHARS_RE.search(_cmd)
        )
        if not _is_strict_attach_call:
            emit_stderr_summary(
                "block", "bash-personalwiki-attach-exempt",
                "attach.py 调用形态不符合严格窄口（须单条 python3 调用，命令中不得含 ; & | ` $）",
                "改用形如「python3 ~/Echo/scripts/personalwiki-attach/attach.py <源文件> --dest <目录>」的单条命令重试。",
            )
            block(
                "Bash 窄口拦截：attach.py 调用形态不符合严格窄口"
                "（须以 python3 开头的单条调用，命令中不得含 ; & | ` $ 等可拼接字符）。"
            )
        _attach_messages = recent_user_messages(data.get("transcript_path", "") or "")
        if has_obsidian_confirm(_attach_messages):
            allow()
        else:
            emit_stderr_summary(
                "block", "bash-personalwiki-attach-exempt",
                "调用 attach.py 但最近一条用户消息未检测到 Obsidian 绑定确认词",
                "需在最近一条消息中明确说「写入 Obsidian」「归档到 Obsidian」「执行归档」等确认词后重试。",
            )
            block("Bash 窄口拦截：调用 scripts/personalwiki-attach/attach.py 需要 Obsidian 确认词。")
    # ── attach.py 豁免分支结束 ───────────────────────────────────────────

    # ── capture.py 受控写入通道豁免（2026-08-03，结构照抄 attach.py 分支） ──
    # 背景：obsidian-capture 统一 CLI 后，落地写入经 Bash 调 capture.py，会撞
    # 下方原窄口（PW 路径 + 写入信号）。本分支给受控 CLI 开严格形态白名单：
    #   1) 单条 python3 调用 capture.py，命令不含 ; & | ` $ 注入字符；
    #   2) 只读子命令（plan/draft/dry-run/suggest）直接放行；
    #   3) 写入类子命令（init-project、write、create）额外要求最近用户消息含
    #      Obsidian 确认词（与 attach.py 同门禁）；create 是新建页面的落盘入口，
    #      同样属于写入类。
    # fail-closed：capture.py 标记出现且是执行形态但不满足严格形态时终局拦截，
    # 不落回原窄口（原窄口不认识 capture.py，落回会绕过确认词门禁）。
    # 安全兜底：capture.py 自身有 vault 白名单（_resolve_target_file）、anchor
    # 校验、--confirm 闸门、init-project 越界与覆盖拒绝；窄口被变量拼接绕过时
    # 由脚本自身校验挡下（与 attach.py 豁免同构的诚实边界）。
    _CAPTURE_SCRIPT_MARKER = "scripts/obsidian_capture/capture.py"
    _capture_call_re = re.compile(r"^\s*python3?\s+\S*scripts/obsidian_capture/capture\.py(?:\s|$)")
    _capture_first_raw = _cmd_tokens[0] if _cmd_tokens else ""
    _capture_exec_shape = (
        _capture_first_raw.rsplit("/", 1)[-1] in _EXEC_FIRST_TOKENS
        or _CAPTURE_SCRIPT_MARKER in _capture_first_raw
    )
    if _CAPTURE_SCRIPT_MARKER in _cmd and _capture_exec_shape:
        _is_strict_capture_call = (
            bool(_capture_call_re.match(_cmd))
            and not _UNSAFE_CMD_CHARS_RE.search(_cmd)
        )
        if not _is_strict_capture_call:
            emit_stderr_summary(
                "block", "bash-personalwiki-capture-exempt",
                "capture.py 调用形态不符合严格窄口（须单条 python3 调用，命令中不得含 ; & | ` $）",
                "改用形如「python3 ~/Echo/scripts/obsidian_capture/capture.py <子命令> …」的单条命令重试；--content-file 用真实文件路径，不用管道。",
            )
            block(
                "Bash 窄口拦截：capture.py 调用形态不符合严格窄口"
                "（须以 python3 开头的单条调用，命令中不得含 ; & | ` $ 等可拼接字符）。"
            )
        # 子命令识别改为「取 capture.py 之后第一个非选项位置参数」，不再对
        # 全命令做正则搜索：全命令正则会误伤只读调用里恰好含 create/write/
        # init-project 字样的文件名（如 --protocol .../create-idea.json），
        # 这类命名对 create 协议文件很自然，误伤不罕见
        # （2026-08-08 独立审查阻断项：全命令正则误伤）。
        _CAPTURE_WRITE_SUBCOMMANDS = {"init-project", "write", "create"}
        _capture_subcommand = ""
        for _tok_idx, _tok in enumerate(_cmd_tokens):
            if _CAPTURE_SCRIPT_MARKER in _tok:
                for _next_tok in _cmd_tokens[_tok_idx + 1:]:
                    if not _next_tok.startswith("-"):
                        _capture_subcommand = _next_tok
                        break
                break
        _capture_is_write = _capture_subcommand in _CAPTURE_WRITE_SUBCOMMANDS
        # 确认词门禁只管真实 PersonalWiki：写入其他 vault（如 /tmp 测试假 vault）
        # 由 capture.py 自身校验兜底，不收确认词（2026-08-03 Codex 真机验证发现过宽）。
        # fail-closed：capture.py 的 --vault 默认值就是真实 PersonalWiki，
        # 命令行不写 --vault 时文本里不会出现 PW 字样——省略即视为触碰 PW
        # （2026-08-08 独立审查阻断项：默认值绕过确认词门禁）。
        _capture_touches_pw = (
            any(pat in _cmd for pat in (
                str(PERSONALWIKI_ROOT), "~/Obsidian/PersonalWiki", "$HOME/Obsidian/PersonalWiki",
            ))
            or "--vault" not in _cmd
        )
        if not _capture_is_write or not _capture_touches_pw:
            allow()
        _capture_messages = recent_user_messages(data.get("transcript_path", "") or "")
        _scoped_capture = scoped_capture_permission(data.get("transcript_path", "") or "", _cmd) if _capture_subcommand in {"write", "create"} else None
        if _scoped_capture is not None:
            if _scoped_capture[0]:
                allow()
            block("Bash 窄口拦截：" + _scoped_capture[1])
        if has_obsidian_confirm(_capture_messages) or (
            _capture_subcommand in {"write", "create"}
            and has_inherited_obsidian_confirm(_capture_messages)
        ):
            allow()
        else:
            emit_stderr_summary(
                "block", "bash-personalwiki-capture-exempt",
                "调用 capture.py 写入类子命令（init-project/write/create）但最近用户消息未检测到 Obsidian 确认词",
                "需在最近一条消息中明确说「写入 Obsidian」「归档到 Obsidian」「执行归档」等确认词后重试；只读子命令（plan/draft/dry-run/suggest）不受此限。",
            )
            block("Bash 窄口拦截：capture.py 写入类子命令需要 Obsidian 确认词。")
    # ── capture.py 豁免分支结束 ──────────────────────────────────────────

    # 1. 判断是否涉及 PersonalWiki 路径
    _PW_PATTERNS = (
        str(PERSONALWIKI_ROOT),
        "~/Obsidian/PersonalWiki",
        "$HOME/Obsidian/PersonalWiki",
        "PersonalWiki/sync.sh",
    )
    _touches_pw = any(pat in _cmd for pat in _PW_PATTERNS)

    if _touches_pw:
        # 2. 判断是否含写入信号（只拦明确写入；无信号则放行只读操作）
        _WRITE_SIGNALS = (
            # shell 重定向：裸 ">" / ">>" 已移至 _pw_redir_re（重定向目标匹配 PW 路径），
            # 此处不再列裸符号，避免误拦 grep '>' PW 等只读命令。
            # 常见写入命令
            " tee ", "| tee",
            " touch ", "touch ",
            " mkdir ", "mkdir ",
            " mv ", "mv ",
            " cp ", "cp ",
            " rm ", "rm ",
            "sed -i",
            "perl -pi",
            # sync 脚本（AI 不代跑）
            "sync.sh",
        )
        # python -c / python3 -c 内含写入 API
        _PYTHON_WRITE_RE = re.compile(
            r"""python3?\s+-c\s+['""].*(?:write_text|open\s*\(.*['""][wa]['""])""",
            re.DOTALL,
        )

        # C2 修复：裸 ">"/">>" 改为「重定向目标是 PersonalWiki 路径」检测，避免误拦 grep '>' PW 等只读命令。
        # 使用动态路径（PERSONALWIKI_ROOT / ~/Obsidian/PersonalWiki / $HOME/Obsidian/PersonalWiki），不硬编码 /Users。
        _PW_REDIRECT_PATTERNS = [
            re.escape(str(PERSONALWIKI_ROOT)),
            re.escape("~/Obsidian/PersonalWiki"),
            re.escape("$HOME/Obsidian/PersonalWiki"),
        ]
        _pw_redir_re = re.compile(
            r"""(?:>>|>)\s*['"]?(?:""" + "|".join(_PW_REDIRECT_PATTERNS) + r""")\b"""
        )
        _has_write_signal = (
            any(sig in _cmd for sig in _WRITE_SIGNALS)
            or bool(_PYTHON_WRITE_RE.search(_cmd))
            or bool(_pw_redir_re.search(_cmd))
        )

        if _has_write_signal:
            emit_stderr_summary(
                "block", "bash-personalwiki-narrow-gate",
                f"Bash 命令涉及 PersonalWiki 路径且含写入信号（请改用 Write/Edit 工具走受控捕获通道）",
                "PersonalWiki 写入必须通过 Write（新建）或 Edit（追加式）工具，"
                "并满足受控捕获通道全部门禁（Obsidian 确认词 + 白名单路由）。"
                "sync.sh 由用户手动执行，AI 不代劳。",
            )
            block(
                "Bash 窄口拦截：检测到对 PersonalWiki 的写入操作（含写入信号）。"
                "PersonalWiki 写入必须通过 Write/Edit 工具（受控捕获通道），不允许 Bash 直接写入。"
                "sync.sh 由用户手动执行，AI 不代劳。"
            )
        # 涉及 PersonalWiki 但无写入信号（只读：cat/ls/grep/rg/find/git status 等）→ 放行
    # 不涉及 PersonalWiki 的 Bash → 继续走原逻辑（Bash 不在 WRITE_TOOLS，最终 allow()）
# ── Bash 窄口结束 ─────────────────────────────────────────────────────────────

# ── Bash 通用跨项目写入检测（外部路径 + 写入信号）──────────────────────────
# P0-1 修复：不再用 `_touches_pw`（命令全文子串匹配）整体跳过本段——heredoc 正文
# 或 echo 内容里只要提到一句 PersonalWiki 路径字面量，_touches_pw 就会为 True，
# 导致命令里真正的外部写入目标（如 heredoc 写 ~/teacher/probe.txt）完全跳过通用
# 检测，两例实证绕过手法复活（独立审查实测：`cat > ~/teacher/probe.txt <<'EOF'`
# 正文夹一句 PW 路径即放行）。现在 PW 窄口（上面）与通用检测串行执行：PW 窄口
# 按现状判定是否拦截；无论其判定结果如何，通用检测都执行，只把「候选目标本身
# 落在 PERSONALWIKI_ROOT 下」的条目 continue 掉，交给 PW 窄口负责，不重复判定、
# 也不再靠命令全文提没提到 PW 字样来跳过整段。
# cwd 可能因 P1-4 的 try/except 而为 None（fail-open，不新增拦截面）。
if tool_name == "Bash" and cwd is not None:
    _project_root = project_root if project_root is not None else get_project_root(cwd)
    _bash_messages = None  # 惰性加载：没有命中候选目标时不必读 transcript
    for _wt in _extract_bash_write_targets(_cmd, cwd):
        # is_forbidden_path 必须最先判定，优先级高于任何豁免（含 is_temp_area/
        # PW 交接/项目内）——否则 `cp x ~/Downloads/_temp/.env` 这类禁区文件会
        # 因先命中 is_temp_area 而被 continue 掉，绕过绝对禁区拦截。
        if is_forbidden_path(_wt):
            emit_stderr_summary(
                "block", "forbidden-path",
                f"目标路径 {_wt.name} 属于绝对禁区（.git/.env/credentials 等）",
                "只能由用户手动操作，AI 不得代劳",
            )
            block(f"检测到目标路径 {_wt} 属于绝对禁区，只能由用户手动操作。")
        if is_relative_to(_wt, PERSONALWIKI_ROOT):
            continue  # 交给上面的 PW 专用窄口负责，这里不重复判定
        if is_relative_to(_wt, _project_root):
            continue
        if is_temp_area(_wt):
            continue
        # /dev/null 等设备特殊文件不是项目状态，`2>/dev/null` 这类重定向噪音
        # 极常见（本身在真机调试本次改动时就被误拦一次）——不算跨项目写。
        if _wt.as_posix().startswith("/dev/"):
            continue
        if check_write_authorization(_wt, "cross-project"):
            continue
        if _bash_messages is None:
            _bash_messages = recent_user_messages(data.get("transcript_path", "") or "")
        if has_explicit_authorization(_bash_messages):
            continue
        _auth_words_hint = "／".join(AUTH_WORDS)
        emit_stderr_summary(
            "block", "bash-cross-project-write",
            f"Bash 命令检测到写入外部路径 {_wt}，超出当前项目边界【{_project_root}】",
            f"用 scripts/shared/write-authorization.sh grant 生成结构化授权，"
            f"或让用户在最近一条消息中给出授权词（{_auth_words_hint}）后重试。",
        )
        block(
            "Bash 窄口拦截：检测到跨项目写入"
            f"【{_wt}】，超出当前项目【{_project_root}】。请用 "
            "scripts/shared/write-authorization.sh grant 生成结构化授权，或让用户在最近一条消息中"
            f"给出明确授权词（{_auth_words_hint}）后重试。"
        )
# ── Bash 通用跨项目写入检测结束 ─────────────────────────────────────────────

if tool_name not in WRITE_TOOLS:
    allow()

tool_input = data.get("tool_input", {}) or {}
if not isinstance(tool_input, dict):
    allow()

# cwd 已在文件前部（Bash 窄口之前）计算过，此处复用同一个变量。
# Write/Edit 链依赖 cwd 解析 target，cwd 解析失败时在此 fail-open（不新增拦截面，
# 维持收窄前的原始语义；P1-4：不再让 cwd 计算失败提前退出、连带跳过 PW 窄口）。
if cwd is None:
    allow()

if tool_name == "NotebookEdit":
    path_key = "notebook_path"
    target = resolve_from(cwd, tool_input.get(path_key, "") or "")
    targets = [target] if target is not None else []
elif tool_name in ("apply_patch", "ApplyPatch"):
    # Codex apply_patch：patch content 在 tool_input["input"] 或 tool_input["patch"]
    # 解析全部 Add/Update/Delete 源目标和 Move 目标；任一目标不合规都必须拦截。
    import re as _re
    patch_text = (
        tool_input.get("input", "")
        or tool_input.get("patch", "")
        or tool_input.get("command", "")
        or ""
    )
    _raw_paths = _re.findall(
        r"^\*\*\* (?:Update|Add|Delete) File: (.+)$"
        r"|^\*\*\* Move to: (.+)$"
        r"|^\+\+\+ b/(.+)$"
        r"|^--- a/(.+)$",
        patch_text,
        _re.MULTILINE,
    )
    _seen_paths = set()
    targets = []
    for _group in _raw_paths:
        for _raw_path in _group:
            _clean_path = _raw_path.strip()
            if not _clean_path or _clean_path == "/dev/null" or _clean_path in _seen_paths:
                continue
            _seen_paths.add(_clean_path)
            _resolved = resolve_from(cwd, _clean_path)
            if _resolved is not None:
                targets.append(_resolved)
    if not targets:
        emit_stderr_summary(
            "block", "unparseable-apply-patch",
            "apply_patch/ApplyPatch 输入中没有可识别的文件目标",
            "使用标准的 *** Add/Update/Delete File 或 *** Move to 补丁头后重试。",
        )
        block("apply_patch/ApplyPatch 无法识别任何文件目标，已停止写入。")
    target = targets[0]
else:
    target = resolve_from(cwd, tool_input.get("file_path", "") or "")
    targets = [target] if target is not None else []
if target is None:
    allow()

for _target in targets:
    if is_forbidden_path(_target):
        emit_stderr_summary(
            "block", "forbidden-path",
            f"目标路径 {_target.name} 属于绝对禁区（.git/.env/credentials 等）",
            "只能由用户手动操作，AI 不得代劳",
        )
        block(f"检测到目标路径 {_target} 属于绝对禁区，只能由用户手动操作。")

# ── AI 自管记忆目录豁免 ────────────────────────────────────────────────────
# Claude Code 的 ~/.claude/projects/<项目>/memory/ 是宿主授权的项目级记忆位置，
# Claude 会话写 .md 记忆无需当轮用户授权词；Codex memories 不享受该豁免。
# 置于 is_forbidden_path 之后：记忆目录内的 .git/.env/credentials/.key/.pem 等
# 禁区文件仍先被拦死。只豁免 .md；非 .md（脚本/配置）继续走跨项目授权三要件。
# 残留风险：Claude 记忆 .md 写入仍为无条件放行；缓解=仅 Claude 项目级 memory
# + 禁区优先 + 记忆为低权重上下文可人工复核。
if not IS_CODEX_ENV and all(is_memory_path(t) and t.suffix.lower() == ".md" for t in targets):
    allow()

# ── 临时产物公共区豁免（scratchpad ∪ /tmp ∪ tempfile.gettempdir() ∪ ~/Downloads/_temp）──
# is_temp_area() 与 Bash 通用检测共用同一判定（P1-3 独立审查：原先 Bash 链放行
# /tmp 而 Write 链只认 scratchpad，同一目标两链口径分裂，会诱导「改用 Bash 绕过
# Write」；且全局规则的中间产物落点 ~/Downloads/_temp/{项目名}/ 未被豁免，被新
# 逻辑连带拦死）。置于 is_forbidden_path 之后：临时区内的 .env/credentials/.key
# 等禁区文件仍先被拦死。
if all(is_temp_area(t) for t in targets):
    allow()

# Echo 根豁免（收窄，2026-08-10）：cwd 在 Echo 下且目标也在 Echo 下才放行。
# 收窄前：cwd 在 ~/Echo 下时对任意目标无条件 allow()，Echo 会话写任何外部
# 项目路径都不受跨项目授权约束——这本身就是待收窄的洞。收窄后目标在 Echo 外
# 时继续走下面的 PersonalWiki 通道 / 授权文件 / 跨项目授权词三要件检查链。
echo_root = (Path.home() / "Echo").resolve()
if is_relative_to(cwd, echo_root) and all(is_relative_to(t, echo_root) for t in targets):
    allow()


# 项目根豁免（2026-08-14 修复）：不再只认字面 cwd，改认 cwd 所在 git 仓库根
# （project_root，找不到 git 仓库时 project_root 等于 cwd，行为不变）。
# 原因见上方 project_root 计算处的注释：执行端 cd 进项目子目录后写同项目
# 工程文件不应被判跨项目。project_root 恒定于同一仓库内，不随 cd 深度变化，
# 不扩大到仓库外，真正的跨项目/跨仓库写入仍继续走下面的授权检查链。
if all(
    is_relative_to(t, cwd) or (project_root is not None and is_relative_to(t, project_root))
    for t in targets
):
    allow()

messages = recent_user_messages(data.get("transcript_path", "") or "")

# Codex 记忆更新使用宿主限定的窄入口：路径与用户直接请求缺一即终局拦截，
# 不允许落回通用「执行」授权词放宽整棵 ~/.codex/memories。
if IS_CODEX_ENV:
    for _target in targets:
        if not is_codex_memory_path(_target):
            continue
        _memory_error = check_codex_memory_update(_target, messages)
        if _memory_error is not None:
            emit_stderr_summary(
                "block", "codex-memory-update",
                _memory_error,
                "由用户在最近一条消息中明确请求记忆更新，并把单个 .md 更新说明写到 extensions/ad_hoc/notes。",
            )
            block(f"Codex 记忆更新检查不通过：{_memory_error}。")

# ── PersonalWiki 受控捕获通道 ──────────────────────────────────────────────
# 只对 Write / Edit 启用；MultiEdit / Bash / apply_patch / ApplyPatch 继续按跨项目授权处理。
# cwd 不是 Echo 时（非 Echo 会话）且目标在 PersonalWiki 下，才进此分支。
if tool_name in ("Write", "Edit") and is_relative_to(target, PERSONALWIKI_ROOT):
    capture_result = check_personalwiki_capture(tool_name, tool_input, target, messages)
    if capture_result is None:
        # 全部门禁通过，放行
        allow()
    else:
        # 某条门禁不满足；仅门禁 5b（Edit 非追加式）允许回落至跨项目授权三要件
        # （或覆盖该目标的有效结构化授权文件，scope=cross-project——这条回落走的
        # 是「跨项目授权三要件」语义，不是门禁 4 的 Obsidian 确认词语义，用
        # cross-project 票而非 obsidian 票，两者不通用）
        deny_reason, can_fallback = capture_result
        if can_fallback and (check_write_authorization(target, "cross-project") or has_explicit_authorization(messages)):
            allow()
        else:
            if can_fallback:
                action = (
                    "改写/删除/移动内容有两条路径：① 改回追加式编辑（new_string 包含完整 old_string 且更长）；"
                    "② 保持改写但补齐跨项目授权三要件（文件清单 + 改动说明 + 明确授权词『执行/动手/改吧』等）。"
                    "二选一后重试。"
                )
            else:
                action = (
                    "请确认满足受控捕获通道的全部条件（.md 文件 + 白名单路由 + Obsidian 确认词 + "
                    "Write 新建/Edit 追加式）后重试。"
                )
            emit_stderr_summary(
                "block", "personalwiki-capture-channel",
                deny_reason,
                action,
            )
            block(f"PersonalWiki 受控捕获通道检查不通过：{deny_reason}")
# ── 捕获通道检查结束 ──────────────────────────────────────────────────────

if has_explicit_authorization(messages):
    allow()

for _target in targets:
    if IS_CODEX_ENV and is_codex_memory_path(_target):
        continue
    if not IS_CODEX_ENV and is_memory_path(_target) and _target.suffix.lower() == ".md":
        continue
    if is_temp_area(_target):
        continue
    if is_relative_to(cwd, echo_root) and is_relative_to(_target, echo_root):
        continue
    if is_relative_to(_target, cwd) or (
        project_root is not None and is_relative_to(_target, project_root)
    ):
        continue
    if check_write_authorization(_target, "cross-project"):
        continue
    _auth_words_hint = "／".join(AUTH_WORDS)
    emit_stderr_summary(
        "block", "cross-project-write",
        f"写入 {_target.name} 超出当前项目边界",
        f"先满足授权三要件（文件清单 + 改动说明 + 用户明确授权词），再重试。可用授权词：{_auth_words_hint}",
    )
    block(
        "检测到跨项目写入"
        f"【{_target}】，超出当前项目【{cwd}】；按 Echo 跨项目写规则需先满足授权三要件"
        "（文件清单 + 改动说明 + 用户明确授权词）。如确认请在回复中包含以下任一授权词："
        f"{_auth_words_hint}。"
    )

allow()
PY
