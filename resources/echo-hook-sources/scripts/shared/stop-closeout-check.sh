#!/usr/bin/env bash
# Stop Hook 共享脚本：收尾时核对可机械验证的完成声明
# 用于 Claude Code 和 Codex 两侧。
# 行为：advisory 模式（systemMessage），不 block，避免循环。
# 只检查有直接证据可机械核对的声明，不要求固定收尾模板或空状态。

set -euo pipefail

INPUT=$(cat)
export STOP_HOOK_INPUT="$INPUT"

python3 <<'PY'
import hashlib, json, os, sys, re, time


def emit_stderr_summary(level: str, scene: str, reason: str, action: str) -> None:
    icon = "⛔" if level == "block" else "⚠️"
    label = "Echo Hook 拦截" if level == "block" else "Echo Hook 提醒"
    lines = [
        f"{icon} {label} [stop-closeout/{scene}]",
        f"原因：{reason}",
        f"怎么办：{action}",
    ]
    print("\n".join(lines), file=sys.stderr)


raw = os.environ.get("STOP_HOOK_INPUT", "")
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

transcript_path = data.get("transcript_path", "")
stop_active = bool(data.get("stop_hook_active", False))

# 已经触发过一次 → 不再打扰，避免循环
if stop_active:
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

if not transcript_path or not os.path.exists(transcript_path):
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

EDIT_TOOLS = {
    "Edit", "Write", "MultiEdit", "NotebookEdit",
    "apply_patch", "ApplyPatch", "functions.apply_patch",
}
CRITICAL_RE = re.compile(r"CRITICAL|agent-return|Step\s*\d+(?:\.\d+)?", re.I)
AGENT_RETURN_RE = re.compile(r"/tmp/agent-return-[^\s`]+\.txt")
SKILL_GAP_RE = re.compile(r"Skill\s*缺口|技能缺口|升级/修复报告|修复报告")
COMMIT_CLAIM_RE = re.compile(r"已提交|\bcommit\b.*(?:完成|成功)|提交完成", re.I)
PUSH_CLAIM_RE = re.compile(r"已推送|已提交并推送|\bpush\b.*(?:完成|成功)|推送完成", re.I)
TEST_PASS_CLAIM_RE = re.compile(r"测试通过|测试全过|单测通过|unittest\s*通过|pytest\s*通过", re.I)
RULE_SYNC_PASS_CLAIM_RE = re.compile(
    r"规则同步检查通过|check-rule-sync.*(?:通过|全绿)|规则同步.*(?:通过|全绿)",
    re.I,
)
TEST_EVIDENCE_CMD_RE = re.compile(
    r"\bpytest\b|\bpython3?\s+-m\s+unittest\b|\bunittest\b|npm\s+test|pnpm\s+test|yarn\s+test|go\s+test|cargo\s+test",
    re.I,
)
RULE_SYNC_EVIDENCE_CMD_RE = re.compile(r"check-rule-sync\.sh|scripts/codex/check-rule-sync\.sh", re.I)
EXIT_CODE_RE = re.compile(r"Process exited with code\s+(\d+)")

def text_from_content(content):
    """Extract assistant text from message.content (str or list of text/output_text/input_text blocks)."""
    parts = []
    if isinstance(content, str):
        parts.append(content)
    elif isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") in {"text", "output_text", "input_text"}:
                parts.append(block.get("text", "") or "")
    return "\n".join(p for p in parts if p)

def flatten_strings(value):
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return "\n".join(flatten_strings(v) for v in value.values())
    if isinstance(value, list):
        return "\n".join(flatten_strings(v) for v in value)
    return ""

def payload_text(payload):
    if not isinstance(payload, dict):
        return ""
    return flatten_strings(payload.get("arguments", "")) + "\n" + flatten_strings(payload.get("tool_input", ""))

def command_kinds(command_text):
    kinds = set()
    if re.search(r"\bgit\s+commit\b", command_text):
        kinds.add("commit")
    if re.search(r"\bgit\s+push\b", command_text):
        kinds.add("push")
    if TEST_EVIDENCE_CMD_RE.search(command_text):
        kinds.add("test")
    if RULE_SYNC_EVIDENCE_CMD_RE.search(command_text):
        kinds.add("rule_sync")
    return kinds

def explicit_failure(text):
    match = EXIT_CODE_RE.search(text)
    return bool(match and match.group(1) != "0")

def explicit_success(text):
    match = EXIT_CODE_RE.search(text)
    return bool(match and match.group(1) == "0")

def successful_object(kind, output_text):
    if kind == "commit":
        return bool(re.search(r"\[[^\]]+\s+[0-9a-f]{7,40}\]", output_text, re.I))
    if kind == "push":
        return bool(re.search(r"[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}.*->", output_text, re.I | re.S))
    if kind == "test":
        return bool(re.search(r"Ran\s+\d+\s+tests?", output_text, re.I) and re.search(r"\bOK\b|\bpassed\b", output_text, re.I))
    if kind == "rule_sync":
        return "规则同步检查通过" in output_text
    return False

has_git_commit_or_push = False
has_git_commit = False
has_git_push = False
has_test_evidence = False
has_rule_sync_evidence = False
used_temp_script = False
mentions_critical = False
last_assistant_text = ""
pending_calls = {}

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
            if not isinstance(ev, dict):
                continue
            # Path 1: Claude/通用 message.role=assistant + message.content
            msg = ev.get("message", {})
            if isinstance(msg, dict):
                role = msg.get("role", "")
                content = msg.get("content", [])
                if isinstance(content, list):
                    for block in content:
                        if isinstance(block, dict) and block.get("type") == "tool_use":
                            block_text = flatten_strings(block.get("input", "")) + "\n" + flatten_strings(block)
                            if block.get("name", "") in EDIT_TOOLS:
                                if CRITICAL_RE.search(block_text):
                                    mentions_critical = True
                            if block.get("name", "") == "Bash":
                                command_text = block_text
                                if re.search(r"\bgit\s+(commit|push)\b", command_text):
                                    has_git_commit_or_push = True
                                if "commit" in command_kinds(command_text):
                                    has_git_commit = True
                                if "push" in command_kinds(command_text):
                                    has_git_push = True
                                if "test" in command_kinds(command_text):
                                    has_test_evidence = True
                                if "rule_sync" in command_kinds(command_text):
                                    has_rule_sync_evidence = True
                                if explicit_failure(block_text):
                                    for kind in command_kinds(command_text):
                                        if kind == "commit":
                                            has_git_commit = False
                                        elif kind == "push":
                                            has_git_push = False
                                        elif kind == "test":
                                            has_test_evidence = False
                                        elif kind == "rule_sync":
                                            has_rule_sync_evidence = False
                                if re.search(r"(/tmp/|/private/tmp/)[^\s`'\"]+\.py\b", command_text):
                                    used_temp_script = True
                if role == "assistant":
                    text = text_from_content(content)
                    if text:
                        last_assistant_text = text

            # Path 2: Codex event_msg / response_item / function_call
            payload = ev.get("payload", {})
            if isinstance(payload, dict) and payload:
                ev_type = ev.get("type", "")
                p_type = payload.get("type", "")
                tool_name = payload.get("tool_name") or payload.get("name") or ""
                tool_text = payload_text(payload)
                if tool_name in EDIT_TOOLS:
                    if CRITICAL_RE.search(tool_text):
                        mentions_critical = True
                if p_type not in {"function_call", "tool_call"} and tool_name in {"Bash", "functions.exec_command"}:
                    command_text = flatten_strings(payload)
                    if re.search(r"\bgit\s+(commit|push)\b", command_text):
                        has_git_commit_or_push = True
                    if "commit" in command_kinds(command_text):
                        has_git_commit = True
                    if "push" in command_kinds(command_text):
                        has_git_push = True
                    if "test" in command_kinds(command_text):
                        has_test_evidence = True
                    if "rule_sync" in command_kinds(command_text):
                        has_rule_sync_evidence = True
                    if explicit_failure(command_text):
                        for kind in command_kinds(command_text):
                            if kind == "commit":
                                has_git_commit = False
                            elif kind == "push":
                                has_git_push = False
                            elif kind == "test":
                                has_test_evidence = False
                            elif kind == "rule_sync":
                                has_rule_sync_evidence = False
                    if re.search(r"(/tmp/|/private/tmp/)[^\s`'\"]+\.py\b", command_text):
                        used_temp_script = True
                if ev_type == "event_msg" and p_type == "agent_message":
                    text = payload.get("message", "") or text_from_content(payload.get("content", []))
                    if text:
                        last_assistant_text = text
                if ev_type == "response_item" and p_type == "message":
                    text = text_from_content(payload.get("content", []))
                    if text:
                        last_assistant_text = text
                if p_type in {"function_call", "tool_call"}:
                    name = payload.get("name") or ""
                    tool_text = payload_text(payload)
                    if name in EDIT_TOOLS:
                        if CRITICAL_RE.search(tool_text):
                            mentions_critical = True
                    if name in {"Bash", "functions.exec_command"}:
                        command_text = flatten_strings(payload)
                        call_id = payload.get("call_id") or payload.get("id") or ""
                        if call_id:
                            pending_calls[call_id] = {
                                "kinds": command_kinds(command_text),
                                "command": command_text,
                            }
                        if re.search(r"\bgit\s+(commit|push)\b", command_text):
                            has_git_commit_or_push = True
                        if explicit_failure(command_text):
                            for kind in command_kinds(command_text):
                                if kind == "commit":
                                    has_git_commit = False
                                elif kind == "push":
                                    has_git_push = False
                                elif kind == "test":
                                    has_test_evidence = False
                                elif kind == "rule_sync":
                                    has_rule_sync_evidence = False
                        if re.search(r"(/tmp/|/private/tmp/)[^\s`'\"]+\.py\b", command_text):
                            used_temp_script = True
                if p_type == "function_call_output":
                    call_id = payload.get("call_id") or ""
                    output_text = flatten_strings(payload.get("output", ""))
                    if explicit_success(output_text):
                        pending = pending_calls.get(call_id, {})
                        for kind in pending.get("kinds", set()):
                            if not successful_object(kind, output_text):
                                continue
                            if kind == "commit":
                                has_git_commit = True
                            elif kind == "push":
                                has_git_push = True
                            elif kind == "test":
                                has_test_evidence = True
                            elif kind == "rule_sync":
                                has_rule_sync_evidence = True
except Exception:
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

missing = []
if has_git_commit_or_push and not re.search(r"(GitHub|push|推送|commit|提交).*?(已|未|不涉及|原因|状态)", last_assistant_text, re.S | re.I):
    missing.append("检测到 git commit/push 操作，但最终回复缺少 GitHub commit/push 状态。")

if mentions_critical and not AGENT_RETURN_RE.search(last_assistant_text):
    missing.append("检测到 CRITICAL / agent-return 信号，但最终回复缺少 /tmp/agent-return-*.txt 产物路径。")

if used_temp_script and not SKILL_GAP_RE.search(last_assistant_text):
    missing.append("检测到 /tmp 或 /private/tmp 临时 Python 脚本，但最终回复未说明是否需要 Skill 缺口升级/修复报告。")

claim_missing = []
if COMMIT_CLAIM_RE.search(last_assistant_text) and not has_git_commit:
    claim_missing.append("声称已 commit/提交，但 transcript 里没有对应 git commit 命令记录或其他机械证据。")
if PUSH_CLAIM_RE.search(last_assistant_text) and not has_git_push:
    claim_missing.append("声称已 push/推送，但 transcript 里没有对应 git push 命令记录或其他机械证据。")
if TEST_PASS_CLAIM_RE.search(last_assistant_text) and not has_test_evidence:
    claim_missing.append("声称测试通过，但 transcript 里没有对应测试命令记录或其他机械证据。")
if RULE_SYNC_PASS_CLAIM_RE.search(last_assistant_text) and not has_rule_sync_evidence:
    claim_missing.append("声称规则同步检查通过，但 transcript 里没有对应 check-rule-sync 命令记录或其他机械证据。")
if claim_missing:
    missing.append("轻量 claim-check：" + " ".join(claim_missing) + " 这里只核验最容易机械对照的声明，不覆盖全部语义真伪。")

if missing:
    session_id = data.get("session_id", "")
    turn_id = data.get("turn_id", "")
    if isinstance(session_id, str) and session_id and isinstance(turn_id, str) and turn_id:
        dedupe_dir = os.environ.get(
            "STOP_CLOSEOUT_DEDUPE_DIR",
            os.path.expanduser("~/.echo/stop-closeout-dedupe"),
        )
        try:
            os.makedirs(dedupe_dir, mode=0o700, exist_ok=True)
            os.chmod(dedupe_dir, 0o700)
            now = time.time()
            for name in os.listdir(dedupe_dir):
                candidate = os.path.join(dedupe_dir, name)
                try:
                    if now - os.path.getmtime(candidate) > 300:
                        os.unlink(candidate)
                except OSError:
                    pass
            state_key = hashlib.sha256(
                json.dumps([session_id, turn_id], separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            state_path = os.path.join(dedupe_dir, state_key)
            descriptor = os.open(state_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(str(now))
        except FileExistsError:
            print(json.dumps({"continue": True}, ensure_ascii=False))
            sys.exit(0)
        except OSError:
            pass
    msg = "Echo 收尾检查：" + " ".join(missing)
    emit_stderr_summary(
        "remind", "closeout",
        "本会话有文件改动但收尾检查未通过",
        "补写缺失的 Git 状态、冷眼审查证据或完成声明证据（按 missing 列表）",
    )
    print(json.dumps({"continue": True, "systemMessage": msg}, ensure_ascii=False))
else:
    print(json.dumps({"continue": True}, ensure_ascii=False))
PY
