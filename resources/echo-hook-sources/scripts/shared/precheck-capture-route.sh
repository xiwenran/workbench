#!/usr/bin/env bash
# PreToolUse Hook：避坑手册路由自检
# 触发条件：Write|Edit|MultiEdit 写入文件名含「避坑手册」时，
#           检查上一条 assistant 消息是否包含以「路由自检：」开头的行。
# 行为：
#   - 有「路由自检：」声明 → 放行
#   - 缺声明 → systemMessage 软提醒 + 追加 .echo/hook-violations.log
#   - 任何读取异常 → 静默放行（exit 0），不阻断正常工作流
# 硬约束：NEVER emit continue:false 或 decision:block —— 永远只软提醒

set -euo pipefail

INPUT=$(cat)
export CAPTURE_ROUTE_HOOK_INPUT="$INPUT"

command -v python3 >/dev/null 2>&1 || { echo '{"continue": true}'; exit 0; }

python3 <<'PY'
import json, os, sys
from pathlib import Path
from datetime import datetime, timedelta, timezone

raw = os.environ.get("CAPTURE_ROUTE_HOOK_INPUT", "")
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

tool_name = data.get("tool_name", "") or ""
tool_input_raw = data.get("tool_input", {}) or {}
tool_input = tool_input_raw if isinstance(tool_input_raw, dict) else {}
transcript_path = data.get("transcript_path", "") or ""

# ────────────────────────────────────────────────────────────────────
# 辅助函数
# ────────────────────────────────────────────────────────────────────

def emit_pass():
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

def emit_remind(msg):
    print(json.dumps({"continue": True, "systemMessage": msg}, ensure_ascii=False))
    sys.exit(0)

def hook_workspace_root():
    for key in ("cwd", "working_dir"):
        value = data.get(key, "")
        if isinstance(value, str) and value:
            return Path(value).expanduser().resolve()
    return Path(os.getcwd()).resolve()

def append_violation_log(scene: str, violation: str) -> None:
    """追加一行到 <workspace>/.echo/hook-violations.log"""
    try:
        root = hook_workspace_root()
        log_path = root / ".echo" / "hook-violations.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        session_id = ""
        if transcript_path:
            name = Path(transcript_path).stem
            session_id = name[-8:] if len(name) >= 8 else name
        now_str = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%dT%H:%M:%S+08:00")
        log_line = f"{now_str} {scene} {violation} session={session_id}\n"
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(log_line)
    except Exception:
        pass  # 审计日志写失败不影响主流程

def get_last_assistant_text(path: str) -> str:
    """读取 transcript JSONL，返回最后一条 assistant 消息的文本。"""
    if not path or not os.path.exists(path):
        return ""
    last_text = ""

    def remember(text):
        nonlocal last_text
        if text:
            last_text = text

    def clear():
        nonlocal last_text
        last_text = ""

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
                # event_msg 格式（Claude Code 常见）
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
                # response_item 格式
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

def extract_patch_paths(patch_text: str) -> list:
    """从 apply_patch 的 patch 文本中提取目标文件路径。
    识别 '*** Update File: <path>' / '*** Add File: <path>' / '*** Delete File: <path>' 模式。
    """
    import re
    if not isinstance(patch_text, str):
        return []
    paths = []
    for line in patch_text.splitlines():
        m = re.match(r"^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$", line.strip())
        if m:
            p = m.group(1).strip()
            if p:
                paths.append(p)
    return paths

def filename_contains_pitfall_handbook(file_path: str) -> bool:
    """判断文件名（basename）是否含「避坑手册」。"""
    if not file_path:
        return False
    name = Path(file_path).name
    return "避坑手册" in name

def last_assistant_has_route_check(text: str) -> bool:
    """判断 assistant 文本中是否有以「路由自检：」或「路由自检:」开头的行。"""
    if not text:
        return False
    import re
    # 支持全角冒号和半角冒号，允许行首有可选空白
    return bool(re.search(r"^\s*路由自检\s*[：:]", text, re.MULTILINE))

# ────────────────────────────────────────────────────────────────────
# 主逻辑
# ────────────────────────────────────────────────────────────────────

# 1. 只处理 Write / Edit / MultiEdit / apply_patch / ApplyPatch
if tool_name not in ("Write", "Edit", "MultiEdit", "apply_patch", "ApplyPatch"):
    emit_pass()

# 2. 提取文件路径
file_path = tool_input.get("file_path", "") or ""

# MultiEdit 可能有顶层 file_path，也可能在 edits[].file_path
if not file_path and tool_name == "MultiEdit":
    for edit in (tool_input.get("edits") or []):
        if isinstance(edit, dict) and edit.get("file_path"):
            file_path = edit["file_path"]
            break

# apply_patch / ApplyPatch：从 patch 文本解析路径
if not file_path and tool_name in ("apply_patch", "ApplyPatch"):
    patch_text = tool_input.get("patch", "") or tool_input.get("input", "") or tool_input.get("content", "") or ""
    patch_paths = extract_patch_paths(patch_text)
    # 只要其中有一个路径含「避坑手册」即触发检查；取第一个命中的作为代表
    pitfall_paths = [p for p in patch_paths if filename_contains_pitfall_handbook(p)]
    if not pitfall_paths:
        emit_pass()
    file_path = pitfall_paths[0]

# 3. 判断是否写入「避坑手册」文件
if not filename_contains_pitfall_handbook(file_path):
    emit_pass()

# 4. 读取最后一条 assistant 文本
last_assistant = get_last_assistant_text(transcript_path)

# 5. 如果有「路由自检：」声明，放行
if last_assistant_has_route_check(last_assistant):
    emit_pass()

# 6. 缺声明 → 软提醒 + 写 violations log
append_violation_log("capture-route", "missing-route-self-check")

REMIND_MSG = (
    "⚠️ Echo 路由自检提醒：准备写入「避坑手册」，但上一条回复中缺少「路由自检：」声明。\n"
    "请先在回复中输出一行：\n"
    "  路由自检：本条属于 {Claude-Code工具/代码/hook/测试技术坑 或 工程纪律与项目治理经验}，"
    "写入 认知/经验性/{对应文件}.md\n"
    "规则：避坑手册只收 Claude Code 工具/代码/hook/测试/运行时技术坑；"
    "工作流纪律/项目规划/治理洞察归 工程纪律与项目治理经验.md。"
)

emit_remind(REMIND_MSG)
PY
