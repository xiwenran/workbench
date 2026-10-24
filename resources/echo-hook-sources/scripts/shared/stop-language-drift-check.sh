#!/usr/bin/env bash
# Stop Hook 共享脚本：检测「AI 上一条回复整段飘成非中文」并软提醒
# 用于 Claude Code 和 Codex 两侧。
# 行为：advisory 模式（systemMessage），不 block，exit 0 放行。
# 触发条件（同时满足）：
#   1. 剥离代码块/URL/路径后的剩余正文 ≥ 80 字符
#   2. 中文字符 / (中文字符 + 英文字母) < 30%
# 即：只抓「整段英文叙述」，中英混合正常技术回复不触发。

set -euo pipefail

INPUT=$(cat)
export LANG_DRIFT_HOOK_INPUT="$INPUT"

# D-2 修复：python3 不可用时 || exit 0 静默放行，避免 exit 127 触发 set -e
python3 <<'PY' || exit 0
import json, os, sys, re
from pathlib import Path
from datetime import datetime, timedelta, timezone


def emit_stdout_json(already_warned: bool = False) -> None:
    """向 stdout 打印 continue:true + systemMessage（软提醒）"""
    msg = "⚠️ 语言漂移检测：上一条回复疑似整段非中文。若非用户要求英文或引用原文，请下一条改用简体中文。"
    if already_warned:
        msg += "（本轮已提醒过）"
    payload = {"continue": True, "systemMessage": msg}
    print(json.dumps(payload, ensure_ascii=False))


def append_violation_log(workspace_root: Path, cjk_count: int, alpha_count: int, total_len: int) -> None:
    """追加一行到 <workspace>/.echo/hook-violations.log"""
    try:
        log_path = workspace_root / ".echo" / "hook-violations.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        now_str = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%dT%H:%M:%S+08:00")
        ratio_pct = int(cjk_count * 100 / (cjk_count + alpha_count)) if (cjk_count + alpha_count) > 0 else 0
        log_line = (
            f"{now_str} stop-language-drift DRIFT_DETECTED "
            f"cjk={cjk_count} alpha={alpha_count} ratio={ratio_pct}% body_len={total_len}\n"
        )
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(log_line)
    except Exception:
        pass  # 审计日志写失败不影响主流程


def hook_workspace_root(transcript_path: str) -> Path:
    """从 transcript_path 推断 workspace 根（向上找含 .git 或 .echo 的目录）"""
    try:
        p = Path(transcript_path).resolve()
        for parent in [p] + list(p.parents):
            if (parent / ".git").exists() or (parent / ".echo").exists():
                return parent
    except Exception:
        pass
    return Path.home() / "Echo"


def strip_noise(text: str) -> str:
    """剥离代码块、行内代码、URL、文件路径，返回剩余正文"""
    # 1. 三反引号围栏代码块（含可选语言标识）
    text = re.sub(r'```[\s\S]*?```', ' ', text)
    # 2. 行内代码 `...`
    text = re.sub(r'`[^`\n]+`', ' ', text)
    # 3. Markdown 链接 [text](url) → 保留 text，去掉 url
    text = re.sub(r'\[([^\]]*)\]\([^)]*\)', r'\1', text)
    # 4. 裸 URL（http/https）
    text = re.sub(r'https?://\S+', ' ', text)
    # 5. 文件路径：~/... 或含 / 的 token（如绝对路径 /a/b/c、~/Echo/scripts/...）
    text = re.sub(r'~\/\S+', ' ', text)
    text = re.sub(r'(?<!\w)\/[a-zA-Z0-9_.\-\/]+', ' ', text)
    return text


def count_chars(text: str):
    """返回 (cjk_count, ascii_alpha_count)"""
    cjk = 0
    alpha = 0
    for ch in text:
        cp = ord(ch)
        if 0x4E00 <= cp <= 0x9FFF:   # CJK Unified Ideographs (最常用中文区)
            cjk += 1
        elif 0x3400 <= cp <= 0x4DBF:  # CJK Extension A
            cjk += 1
        elif 0x20000 <= cp <= 0x2A6DF: # CJK Extension B
            cjk += 1
        elif 0x2A700 <= cp <= 0x2CEAF: # CJK Extension C/D/E/F
            cjk += 1
        elif 0x3000 <= cp <= 0x303F:   # CJK Symbols and Punctuation
            cjk += 1
        elif 0xFF00 <= cp <= 0xFFEF:   # Halfwidth and Fullwidth Forms
            cjk += 1
        elif ch.isascii() and ch.isalpha():
            alpha += 1
    return cjk, alpha


def text_from_content(content) -> str:
    """从 message.content（str 或 list）提取纯文本"""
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


# ─── 主逻辑（D-1 修复：所有取字段、os.path.exists 都在顶层 try 内）─────────────

try:
    raw = os.environ.get("LANG_DRIFT_HOOK_INPUT", "")

    # 解析 JSON；非 dict 类型（array/number/string）直接放行
    try:
        data = json.loads(raw) if raw else {}
    except Exception:
        sys.exit(0)

    if not isinstance(data, dict):
        sys.exit(0)

    # stop_hook_active 防循环：本轮已提醒过时，仍输出 systemMessage 但加注
    already_warned = bool(data.get("stop_hook_active", False))

    # transcript_path 必须是非空字符串且文件存在
    transcript_path = data.get("transcript_path", "")
    if not isinstance(transcript_path, str) or not transcript_path:
        sys.exit(0)
    if not os.path.exists(transcript_path):
        sys.exit(0)

    # 遍历 JSONL，取最后一条 assistant 文本
    last_assistant_text = ""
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

                # Path 1: Claude/通用  {message: {role: "assistant", content: [...]}}
                msg = ev.get("message", {})
                if isinstance(msg, dict) and msg.get("role") == "assistant":
                    t = text_from_content(msg.get("content", []))
                    if t:
                        last_assistant_text = t

                # Path 2: Codex  {type: "event_msg", payload: {type: "agent_message", message: "..."}}
                payload = ev.get("payload", {})
                if isinstance(payload, dict):
                    ev_type = ev.get("type", "")
                    p_type = payload.get("type", "")
                    if ev_type == "event_msg" and p_type == "agent_message":
                        t = payload.get("message", "") or text_from_content(payload.get("content", []))
                        if t:
                            last_assistant_text = t
                    if ev_type == "response_item" and p_type == "message":
                        t = text_from_content(payload.get("content", []))
                        if t:
                            last_assistant_text = t

    except Exception:
        sys.exit(0)

    if not last_assistant_text:
        sys.exit(0)

    # 剥噪声
    body = strip_noise(last_assistant_text)
    body_len = len(body.strip())

    if body_len < 80:
        # 短回复不判
        sys.exit(0)

    cjk_count, alpha_count = count_chars(body)
    total = cjk_count + alpha_count

    if total == 0:
        sys.exit(0)

    cjk_ratio = cjk_count / total

    if cjk_ratio >= 0.30:
        # 中文占比 ≥ 30%，正常，不触发
        sys.exit(0)

    # 触发：整段英文叙述
    emit_stdout_json(already_warned=already_warned)

    workspace_root = hook_workspace_root(transcript_path)
    append_violation_log(workspace_root, cjk_count, alpha_count, body_len)

    sys.exit(0)

except Exception:
    # 任何未预期异常：静默放行，绝不打印 Traceback
    sys.exit(0)

PY

# 确保 Python 退出码不影响 hook 本身（兜底，|| exit 0 已覆盖 D-2）
exit 0
