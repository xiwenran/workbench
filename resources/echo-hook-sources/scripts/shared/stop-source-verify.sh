#!/usr/bin/env bash
# Stop Hook 共享脚本（Claude + Codex 通用）：核对 AI 回复是否把信息编造成用户原话/数字。
# 逻辑：
#   A 档（归因句式 + 窗口内有数字 N）：若 N 不在用户消息语料 → block（或 systemMessage 防循环）
#   B 档（归因句式但无数字）：带 5 分钟指纹去重的软提醒
# 防误伤：只在归因句式命中处的 ~20 字符窗口内找数字，普通工具返回数字不命中。

set -euo pipefail

INPUT=$(cat)
export STOP_SOURCE_VERIFY_INPUT="$INPUT"

python3 <<'PY'
import json
import hashlib
import os
import re
import sys
import time


# ── 工具函数（复用自 stop-closeout-check.sh 的双格式解析逻辑）──────────────────

def emit_stderr_summary(level: str, scene: str, reason: str, action: str) -> None:
    icon = "⛔" if level == "block" else "⚠️"
    label = "Echo Hook 拦截" if level == "block" else "Echo Hook 提醒"
    lines = [
        f"{icon} {label} [stop-source-verify/{scene}]",
        f"原因：{reason}",
        f"怎么办：{action}",
    ]
    print("\n".join(lines), file=sys.stderr)


def text_from_content(content):
    """从 message.content（字符串或块列表）提取文本。"""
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


# ── 工具返回块类型（从用户消息语料中排除）────────────────────────────────────────

TOOL_RESULT_TYPES = {
    "tool_result", "tool_use",
    "function_call_output", "function_result",
}


def is_user_text_block(block: dict) -> bool:
    """判断 content block 是否为真实用户输入（非工具返回）。"""
    if not isinstance(block, dict):
        return False
    btype = block.get("type", "")
    if btype in TOOL_RESULT_TYPES:
        return False
    return btype in {"text", "input_text", "output_text"} or btype == ""


# ── 读取 transcript，双格式解析 ──────────────────────────────────────────────────

def parse_transcript(transcript_path: str):
    """
    返回 (last_assistant_text, user_corpus) 二元组。
    last_assistant_text: 最后一条 assistant 消息文本
    user_corpus: 所有真实用户输入合并文本（排除 tool_result）
    """
    last_assistant_text = ""
    user_texts = []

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

                # ── Path 1: Claude 格式 message.role ────────────────────────────
                msg = ev.get("message", {})
                if isinstance(msg, dict):
                    role = msg.get("role", "")
                    content = msg.get("content", [])
                    if role == "assistant":
                        text = text_from_content(content)
                        if text:
                            last_assistant_text = text
                    elif role == "user":
                        if isinstance(content, str):
                            user_texts.append(content)
                        elif isinstance(content, list):
                            for block in content:
                                if is_user_text_block(block):
                                    t = block.get("text", "") or ""
                                    if t:
                                        user_texts.append(t)

                # ── Path 2: Codex 格式 payload.type ─────────────────────────────
                payload = ev.get("payload", {})
                if isinstance(payload, dict) and payload:
                    ev_type = ev.get("type", "")
                    p_type = payload.get("type", "")

                    # Codex agent_message → assistant
                    if ev_type == "event_msg" and p_type == "agent_message":
                        text = payload.get("message", "") or text_from_content(
                            payload.get("content", [])
                        )
                        if text:
                            last_assistant_text = text

                    # Codex response_item message → assistant
                    if ev_type == "response_item" and p_type == "message":
                        # 仅当 role=assistant（或无 role 字段时按 content 类型推断）
                        p_role = payload.get("role", "")
                        if p_role in {"assistant", ""} :
                            text = text_from_content(payload.get("content", []))
                            if text:
                                last_assistant_text = text

                    # Codex 用户输入：按 payload.type 判断（顶层 ev_type 对用户消息无效）
                    # - event_msg / payload.type="user_message" → 文本在 payload.message
                    # - response_item / payload.type="message" / role="user" → 文本在 payload.content
                    if p_type == "user_message":
                        text = payload.get("message", "") or text_from_content(
                            payload.get("content", [])
                        )
                        if text:
                            user_texts.append(text)
                    elif p_type == "message" and payload.get("role", "") == "user":
                        text = text_from_content(payload.get("content", []))
                        if text:
                            user_texts.append(text)

                    # response_item/message with role=assistant：只认 assistant/""，不重复计入 user
                    # （已在上方 if ev_type=="response_item" 段处理，此处无需再处理）

    except Exception:
        return "", ""

    return last_assistant_text, "\n".join(user_texts)


# ── 归因句式模式 ──────────────────────────────────────────────────────────────────

ATTRIBUTION_PATTERNS = [
    r"你说过",
    r"你说了",
    r"你刚说",
    r"你之前说",
    r"你明确说",
    r"你提到过?",
    r"你告诉我",
    r"你要求(?:过|的)?",
    r"按你说的",
    r"你不是说",
    r"如你所说",
    r"正如你说",
    r"你总共有",
    r"你一共有",
    r"你有",
]

ATTRIBUTION_RE = re.compile("|".join(ATTRIBUTION_PATTERNS))
NUMBER_RE = re.compile(r"\d+")

# 数字窗口大小（归因句式命中位置之后）
WINDOW_SIZE = 20

# ── P1：计数类量词白名单 ────────────────────────────────────────────────────────────
# 数字紧跟这些字之一才进 A 档强核对；否则降级为 B 档软提醒（不 block）
# 不含「年/步/版」——年份、序号、版本号降级 B 档
COUNT_UNITS = set("篇条个张份次页题项封组行字句段章节册本集轮批套部卷道则件名位")


def has_count_unit(text: str, num_end: int) -> bool:
    """检查数字之后（允许最多一个空格）是否紧跟计数类量词。"""
    rest = text[num_end:]
    if not rest:
        return False
    if rest[0] in COUNT_UNITS:
        return True
    # 允许数字与量词之间有一个空格
    if len(rest) >= 2 and rest[0] == " " and rest[1] in COUNT_UNITS:
        return True
    return False

# ── 5 分钟指纹去重（B 档软提醒，复用自 stop-rule-sync-check.sh）──────────────────

def try_dedupe(fingerprint: str) -> bool:
    """
    尝试写入指纹文件（独占创建）。
    返回 True 表示「新指纹，应发出提醒」；False 表示「已存在，跳过」。
    同时清理 5 分钟前的旧指纹。
    """
    dedupe_dir = os.path.expanduser("~/.echo/stop-hook-dedupe")
    try:
        os.makedirs(dedupe_dir, exist_ok=True)
        now = time.time()
        for name in os.listdir(dedupe_dir):
            path = os.path.join(dedupe_dir, name)
            try:
                if now - os.path.getmtime(path) > 300:
                    os.unlink(path)
            except OSError:
                pass
        dedupe_path = os.path.join(dedupe_dir, fingerprint)
        fd = os.open(dedupe_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        return True  # 新指纹
    except FileExistsError:
        return False  # 已有，跳过
    except Exception:
        return True  # 无法操作去重目录时，放行提醒（保守）


# ── 主逻辑 ────────────────────────────────────────────────────────────────────────

raw = os.environ.get("STOP_SOURCE_VERIFY_INPUT", "")
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

active = bool(data.get("stop_hook_active", False))

# 1. 取最后一条 assistant 回复文本
last_assistant_text = data.get("last_assistant_message", "")
user_corpus_from_top = ""

transcript_path = data.get("transcript_path", "")

if not last_assistant_text:
    # 兜底：从 transcript 解析
    if transcript_path and os.path.exists(transcript_path):
        last_assistant_text, user_corpus_from_top = parse_transcript(transcript_path)
    if not last_assistant_text:
        # 无法获取 assistant 文本，不误拦
        print(json.dumps({"continue": True}, ensure_ascii=False))
        sys.exit(0)

# 2. 取用户消息语料（如果上面已经从 transcript 解析过就复用）
if user_corpus_from_top:
    user_corpus = user_corpus_from_top
elif transcript_path and os.path.exists(transcript_path):
    _, user_corpus = parse_transcript(transcript_path)
else:
    # 拿不到 transcript → 无法核对，不误拦
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

# 3. 扫描归因句式
block_triggers = []  # (数字N, 命中片段) — A 档失败
remind_snippets = []  # 命中片段 — B 档

for m in ATTRIBUTION_RE.finditer(last_assistant_text):
    start = m.start()
    end = m.end()
    window_end = min(end + WINDOW_SIZE, len(last_assistant_text))
    window = last_assistant_text[end:window_end]
    snippet_start = max(0, start - 2)
    snippet_end = min(len(last_assistant_text), end + 10)
    snippet = last_assistant_text[snippet_start:snippet_end]

    # 找窗口内所有数字，同时记录各数字在原文中的末尾位置（用于量词判断）
    window_offset = end  # window 在原文中的起始偏移
    num_matches = list(NUMBER_RE.finditer(window))
    if num_matches:
        # 按量词白名单分流：有计数量词 → A 档强核对；无量词 → 降级 B 档
        a_tier_nums = []  # [(数字, 末尾偏移)]
        b_tier_downgrade = False
        for nm in num_matches:
            n = nm.group()
            abs_end = window_offset + nm.end()  # 数字在 last_assistant_text 中的末尾
            if has_count_unit(last_assistant_text, abs_end):
                a_tier_nums.append(n)
            else:
                b_tier_downgrade = True  # 有不带量词的数字，降级到 B 档软提醒

        if a_tier_nums:
            # A 档：有带计数量词的数字，核对是否在用户语料里
            # 使用 token 集合精确匹配，防止短数字被当作长数字的子串而漏拦
            # 例：用户说 "161"，AI 归因 "61" 时，"61" not in {"161"} → 正确 block
            user_numbers = set(re.findall(r"\d+", user_corpus))
            for n in a_tier_nums:
                if n not in user_numbers:
                    block_triggers.append((n, snippet))
                    break  # 找到一个失败的数字就够
                # 数字在语料里 → 放行此处
        elif b_tier_downgrade:
            # 所有数字均无计数量词，降级为 B 档软提醒
            remind_snippets.append(snippet)
    else:
        # B 档：无数字，软提醒
        remind_snippets.append(snippet)

# 4. 决策
if block_triggers:
    # A 档失败 → block（active 时降级 systemMessage）
    n, snippet = block_triggers[0]
    msg = (
        f"Echo 来源核实：检测到把数字「{n}」归因为用户原话"
        f"（「{snippet}」），但本会话用户消息中未出现该数字。"
        f"请撤回该表述，核实真实来源后重述——"
        f"若来自工具返回/AI 推断，请显式标注来源，不要写成「你说过 {n}」。"
    )
    emit_stderr_summary(
        "block", "source-fabrication",
        f"归因数字「{n}」未出现在用户消息语料中（命中：「{snippet}」）",
        "撤回该表述，标注真实来源（工具返回 / AI 推断），不要写成用户说过的话",
    )
    if active:
        print(json.dumps({
            "continue": True,
            "systemMessage": msg + "（stop_hook_active 防循环，改为软提醒）",
        }, ensure_ascii=False))
    else:
        print(json.dumps({"decision": "block", "reason": msg}, ensure_ascii=False))
    sys.exit(0)

if remind_snippets:
    # B 档：软提醒（5 分钟指纹去重）
    if active:
        # 已在 hook 循环中，跳过
        print(json.dumps({"continue": True}, ensure_ascii=False))
        sys.exit(0)

    snippet = remind_snippets[0]
    fp_raw = last_assistant_text + "|source-verify-B"
    fingerprint = hashlib.sha256(fp_raw.encode("utf-8", errors="ignore")).hexdigest()

    if try_dedupe(fingerprint):
        msg = (
            f"Echo 来源核实：检测到将信息归因为用户原话（「{snippet}」）。"
            f"请确认该表述确实出现在本会话用户消息中，否则改用"
            f"「如果我理解正确，你的意思是…」。"
        )
        emit_stderr_summary(
            "remind", "source-attribution",
            f"归因表述「{snippet}」未在用户消息中找到可核实数字",
            "核实原话是否真的出自用户消息，必要时改成推断性表述",
        )
        print(json.dumps({"continue": True, "systemMessage": msg}, ensure_ascii=False))
    else:
        print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

# 全部放行
print(json.dumps({"continue": True}, ensure_ascii=False))
PY
