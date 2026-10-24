#!/usr/bin/env bash
# UserPromptSubmit Hook 共享脚本：同根复发计数器（2026-07-25 三层改造）
# 分层：正则只管便宜召回；语义判断由会话模型在两个后果点做（≥3 复盘前核对
#       history 原句、模糊重置词只问不清零）；月度 ark-worker 抽样审计误报率。
# 重置：仅精确词「计数清零」「重置计数」立即清零；模糊词（误触/这个不算/
#       重新开始等）只在有计数时注入确认询问，绝不静默清零（防误重置抹防线）。
# 状态文件：~/.echo/correction-log/{session_id}.json
# 行为：通过 hookSpecificOutput.additionalContext 注入到下一轮上下文（不阻断）

set -euo pipefail

INPUT=$(cat)
export PROMPT_HOOK_INPUT="$INPUT"

python3 <<'PY'
import json, os, sys, re, time
from pathlib import Path


def emit_stderr_summary(level: str, scene: str, reason: str, action: str) -> None:
    icon = "⛔" if level == "block" else "⚠️"
    label = "Echo Hook 拦截" if level == "block" else "Echo Hook 提醒"
    lines = [
        f"{icon} {label} [correction-counter/{scene}]",
        f"原因：{reason}",
        f"怎么办：{action}",
    ]
    print("\n".join(lines), file=sys.stderr)


raw = os.environ.get("PROMPT_HOOK_INPUT", "")
try:
    data = json.loads(raw) if raw else {}
except Exception:
    data = {}

prompt = data.get("prompt", "") or ""
session_id = data.get("session_id", "") or "default"

# 状态目录
state_dir = Path.home() / ".echo" / "correction-log"
state_dir.mkdir(parents=True, exist_ok=True)
state_file = state_dir / f"{session_id}.json"

# 读历史状态
state = {"count": 0, "denial_count": 0, "last_signal": "", "history": []}
if state_file.exists():
    try:
        loaded = json.loads(state_file.read_text(encoding="utf-8"))
        state = {"count": 0, "denial_count": 0, "last_signal": "", "history": []}
        state.update(loaded)
    except Exception:
        pass

# 否认用户原话/强烈不满信号（独立计数，不污染全局 count）
denial_patterns = [
    r"我没说过", r"我从来没说", r"我没有说过", r"我没提过",
    r"我什么时候说", r"我哪里说了",
    # 「你编.*的」误伤写代码语境（「你编的脚本挺好用」，2026-07-25 探针实证），
    # 收窄为明确的编造语义
    r"你他妈", r"编造", r"瞎编", r"乱编", r"是你编的吧", r"你在.*胡说",
    r"根本没说过", r"从没说过",
]

# 明确纠错/不满信号。避免使用「又.*了」「你又」这类宽泛模式，
# 它们会把新增需求或方案补充误判成纠错。
signal_patterns = [
    # 「(?<!对)不对」排除「对不对」提问（2026-07-25 探针实证误计）；
    # 「撤回」排除 git/消息语境（撤回那个 commit 是指令不是纠错）
    r"不是这样", r"不是这个", r"(?<!对)不对", r"错了",
    r"还是.*错", r"还是不", r"第\s*[二三四五]\s*次", r"我说过",
    r"我都说过", r"meta\s*信号", r"不要降维",
    r"撤回(?!.{0,8}(commit|Commit|提交|消息|推送|PR|pr))",
    r"停一下", r"停下来", r"不要这样", r"别这么", r"先别",
    r"你又(?:错|忘|没|漏|乱|跳过|忽略|搞错|理解错|自作主张)",
    r"又(?:错|忘|没|漏|乱|跳过|忽略|搞错|理解错|自作主张)了?",
    r"同一个问题", r"同根",
]

# 新增需求、方案补充、命名咨询等不计入纠错。若同一条消息同时命中
# 明确纠错信号，仍按纠错处理。
# 信息询问类：防止否认词或 signal 词误伤正常提问（前置白名单，优先于否认词和普通纠错）
non_correction_patterns = [
    r"还有一个问题", r"另外[，,]?", r"补充一下", r"顺便",
    r"我想加", r"可以加入", r"新增需求", r"新需求",
    r"我觉得很好", r"有什么.*推荐", r"有.*推荐",
    r"怎么.*更好", r"是否可以", r"是不是可以",
    r"这个.*(哪里|哪来|从哪)", r"在哪里(找到|查到|看到)", r"从哪里(找|查|下载|获取)",
]

# 假设性提问强白名单：疑问语境里的「错了」不是纠错（「万一写错了怎么办」，
# 2026-07-25 探针实证）。与 info_query 同级前置，优先于 signal。
question_context_patterns = [
    r"万一.*怎么办", r"如果.*(怎么办|如何处理|怎么处理)",
]

# 重置词分两级：精确词立即清零；模糊词只问不清（误清零会静默抹掉防线，
# 比误累加严重——「误触发」含「误触」子串曾致真实误重置，2026-07-25 实证）
reset_exact_patterns = [r"计数清零", r"重置计数"]
reset_fuzzy_patterns = [
    r"误触(?!发)", r"这个不算", r"这次不算", r"重新开始", r"忘掉之前",
]

# 来源过滤（2026-08-14 修复）：本 hook 是 UserPromptSubmit，`prompt` 字段
# 理论上应是用户真敲的话，但子代理 task-notification 回执、系统提醒等注入
# 内容也会以同一字段落入 hook（与 ~/Echo/tools/wechat-bridge/src/bridge/
# bridge-adapters.claude.ts 里 CLAUDE_SYSTEM_TASK_NOTIFICATION_RE /
# CLAUDE_SYSTEM_REMINDER_RE 面对的是同一个协议现象）。真机实证：本会话
# af0df78f-8378-42b0-bd18-d8ba39afd070 的三次纠错计数全部来自
# `<task-notification>...<result>...挂错了/落点错了...</result>...</task-notification>`
# 回执正文，而非用户本人的话。
# 处理两种形态：①整条消息就是注入块（prompt 去空白后以标签开头）——最常见，
#   task-notification 落地时通常独占一条 prompt——直接整条放行，不计数；
# ②消息里嵌了完整的 <task-notification>...</task-notification> 或
#   [SYSTEM NOTIFICATION ...] 块（前后还夹了真人文字）——把块内文本剥离后
#   再做下面的纠错/否认信号匹配，避免块内片段（如回执里的「挂错了」）命中
#   正则、块外真人文字被连带吞掉。
_NON_USER_PREFIXES = ("<task-notification", "[system notification")
_prompt_head = prompt.strip().lower()
if _prompt_head.startswith(_NON_USER_PREFIXES):
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

_INJECTED_BLOCK_RE = re.compile(
    r"<task-notification\b.*?</task-notification\s*>|\[system notification\b.*?\]",
    re.IGNORECASE | re.DOTALL,
)
prompt = _INJECTED_BLOCK_RE.sub(" ", prompt)

prompt_lower = prompt.strip()

# 精确重置：立即清零
if any(re.search(p, prompt_lower) for p in reset_exact_patterns):
    state = {"count": 0, "denial_count": 0, "last_signal": "", "history": []}
    state_file.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    out = {
        "continue": True,
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": "[Echo correction-counter] 已重置本会话纠错计数。"
        }
    }
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0)

# 模糊重置：有计数才问、绝不清零；无计数静默走后续正常判定
if any(re.search(p, prompt_lower) for p in reset_fuzzy_patterns):
    cur = int(state.get("count", 0)) + int(state.get("denial_count", 0))
    if cur > 0:
        out = {
            "continue": True,
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": (
                    f"[Echo correction-counter] 检测到疑似清零意图（当前纠错计数 {state.get('count',0)}、"
                    f"否认计数 {state.get('denial_count',0)}，未清零）。若用户确想清零，请提醒用户回复"
                    "『计数清零』；否则忽略本提示，按用户消息正常处理。"
                )
            }
        }
        print(json.dumps(out, ensure_ascii=False))
        sys.exit(0)

# 触发判定
# 优先级：reset(已处理) → 信息询问白名单(non_correction前置) → denial → non_correction → signal

# 信息询问白名单（前置过滤，优先于否认词和普通纠错，防误伤）
# 注：这里只检查信息询问类的3条，完整 non_correction 在 signal 检测后
# 修复 N1：白名单只在「纯信息询问、不含纠错信号」时放行；
# 若同句也命中 signal_patterns 或 denial_patterns，跳过白名单继续走计数逻辑。
info_query_patterns = [
    r"这个.*(哪里|哪来|从哪)", r"在哪里(找到|查到|看到)", r"从哪里(找|查|下载|获取)",
]
# 假设性提问强白名单：命中且无否认词即放行（优先于 signal，疑问语境压过信号词）
if any(re.search(p, prompt_lower) for p in question_context_patterns):
    if not any(re.search(p, prompt_lower) for p in denial_patterns):
        print(json.dumps({"continue": True}, ensure_ascii=False))
        sys.exit(0)

if any(re.search(p, prompt_lower) for p in info_query_patterns):
    # 检查同句是否也含纠错/否认信号
    has_signal_also = any(re.search(p, prompt_lower) for p in signal_patterns)
    has_denial_also = any(re.search(p, prompt_lower) for p in denial_patterns)
    if not has_signal_also and not has_denial_also:
        # 纯信息询问，无纠错信号 → 放行
        print(json.dumps({"continue": True}, ensure_ascii=False))
        sys.exit(0)
    # 否则：同句含 signal 或 denial → 跳过白名单，继续走正常计数逻辑

# 否认词检测（独立计数，不影响全局 count）
hit_denial = None
for p in denial_patterns:
    if re.search(p, prompt_lower):
        hit_denial = p
        break

if hit_denial is not None:
    state["denial_count"] = int(state.get("denial_count", 0)) + 1
    state_file.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    denial_msg = (
        "⚠️ Echo 来源核实：检测到用户否认 AI 转述的原话/数字。"
        "请立刻停下，核实该表述是否真实出现在本会话用户消息中——"
        "不确定就改用「如果我理解正确，你的意思是…」；"
        "涉及数字要标明来源（用户原话 / 工具返回 / AI 推断）。"
        "不要继续辩解或打补丁。"
    )
    emit_stderr_summary(
        "remind", "source-denial",
        f"用户否认 AI 转述（denial_count={state['denial_count']}），命中: {hit_denial}",
        "立刻核实该表述来源，不要辩解",
    )
    out = {
        "continue": True,
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": denial_msg
        }
    }
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0)

# signal 检测
hit_signal = None
for p in signal_patterns:
    if re.search(p, prompt_lower):
        hit_signal = p
        break

if hit_signal is None and any(re.search(p, prompt_lower) for p in non_correction_patterns):
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

if hit_signal:
    state["count"] = int(state.get("count", 0)) + 1
    state["last_signal"] = hit_signal
    state["history"] = (state.get("history") or [])[-9:] + [{
        "ts": time.time(),
        "signal": hit_signal,
        "snippet": prompt_lower[:80]
    }]
    state_file.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")

count = int(state.get("count", 0))

if count >= 3:
    msg = (
        f"⚠️ Echo correction-counter：本会话纠错信号已累计 {count} 次（最近命中: {state.get('last_signal','')}）。"
        "先做语义核对再行动：状态文件 ~/.echo/correction-log/<session_id>.json 的 history 存有每次命中的原话片段，"
        "逐条判断是否真属用户纠错且同根——正则只管粗筛，误报由你此刻剔除；存疑条目直接问用户『这句算纠错吗』。"
        f"剔除后仍 ≥3 且同根，才在回复开头发起：『同根纠错已达 {count} 次，根因可能是 [简述]，"
        "先规则层复盘还是继续纠正？』；剔除后 <3 则向用户说明属误报累积，请用户回复『计数清零』。"
        "任何情况下不要自行修改状态文件——清零一律由用户回复清零词触发。"
    )
    emit_stderr_summary(
        "remind", "repeated-correction",
        f"本会话纠错信号已累计 {count} 次，可能同根复发",
        "停下，在下一条回复开头主动触发会话级复盘",
    )
    out = {
        "continue": True,
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": msg
        }
    }
    print(json.dumps(out, ensure_ascii=False))
else:
    print(json.dumps({"continue": True}, ensure_ascii=False))
PY
