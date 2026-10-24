#!/usr/bin/env bash
# precheck-zhifa.sh
# 用途：在 Codex 启动 zhifa 类长任务时，作为外部 anchor 注入 CRITICAL 节点清单，
#       兜底"Codex 主会话只读 AGENTS.md 没有 skill 节点级 anchor"的覆盖缺口。
#
# 触发：UserPromptSubmit hook。stdin 传入 Codex Hook JSON（含 prompt 字段），
#       识别 prompt 中的 zhifa 关键词，命中时通过 stdout JSON 的
#       hookSpecificOutput.additionalContext 注入 CRITICAL 节点清单（exit 0 不阻断）。
#
# 2026-06-10 修复：旧版只把清单打到 stderr + exit 0——经 Codex 0.125.0 二进制内嵌
# 协议核实，stderr 仅在 exit 2 阻断时作为 blocking reason 被消费，exit 0 时框架
# 只解析 stdout JSON（user-prompt-submit.command.output schema），stderr 会被丢弃，
# 清单从未进入会话上下文（静默失效）。现改为与 correction-counter.sh 同协议：
# stdout 输出 {"continue": true, "hookSpecificOutput": {"hookEventName":
# "UserPromptSubmit", "additionalContext": "..."}}，两端（Claude/Codex）均支持。
# stderr 同步保留一份给终端可见性（不影响协议）。

set -euo pipefail

INPUT="$(cat -)"
export PRECHECK_ZHIFA_INPUT="$INPUT"

python3 <<'PY'
import json
import os
import sys

raw = os.environ.get("PRECHECK_ZHIFA_INPUT", "")

# 优先解析 Hook JSON 的 prompt 字段；解析失败时退回对原始输入全文匹配
prompt = ""
try:
    data = json.loads(raw) if raw.strip() else {}
    if isinstance(data, dict):
        prompt = data.get("prompt", "") or ""
except Exception:
    prompt = ""
haystack = prompt if prompt else raw

ZHIFA_KEYWORDS = [
    "zhifa-pipeline", "zhifa-upload",
    "知发", "PPT 一键发布", "笔记发布", "上传到知发", "上传到飞书",
    "排期到小红书", "排期到抖音", "批量制作笔记", "批量发布笔记",
    "课件转笔记", "全链路发布", "做好发到小红书", "做好发到抖音",
    "skill_upload.py", "import/scan-folder", "import/schedule",
]

matched = next((kw for kw in ZHIFA_KEYWORDS if kw in haystack), None)

if not matched:
    print(json.dumps({"continue": True}, ensure_ascii=False))
    sys.exit(0)

CHECKLIST = """🚨 检测到 zhifa 类任务，本任务包含以下 CRITICAL 节点必须派子代理（不得豁免）：

【上传链路统一编号 U1–U11，zhifa-pipeline 与 zhifa-upload 共用同一套】
  规范正文：~/zhifa/skills/_upload-chain/（00-总纲 / 01-上传前 / 02-上传 / 03-收尾）
  - U3  生成标题/正文/标签      → 必停点①，预览「标题/字数/违规项」三列等用户确认
  - U4  排期 + 构建 records     → 必停点②，排期计划等用户确认
  - U5  上传前冷眼审查          → 派 reviewer，结论落盘后粘贴绝对路径
  - U7  上传完整性验证          → 必须粘贴 verify 原始 stdout（不允许只写"已校验通过"）
  - U8  上传后强制后处理        → 必须粘贴 N 条记录已更新（操作数字）
  - U9  上传后回执核验          → 默认机械回执；异常时派 reviewer
  - U10 归档                    → 必须粘贴操作的笔记数

执行约束（AGENTS.md「CRITICAL 节点子代理产出依赖锁」硬规则）：
  ① 事前定位：进入该 U 前必须粘贴链路文档该步骤的标题及第一句原文
  ② 无条件派：不得以"用户已审 / dry-run 已过 / 流程简单"豁免
  ③ 产出落盘 + 引文件路径：粘贴结论文件绝对路径，不粘贴内容

  落盘位置：写到本任务工作目录下的 .tmp/ 或本会话 scratchpad 目录。
  不要写 /tmp——Echo 跨项目写闸会机械阻断 /tmp 写入，派单指定 /tmp 会让
  子代理连续撞闸、零产出（2026-07-28 实测）。

派发硬规则提醒：
  - 拉丁方分配 / 调度矩阵生成 → 必须派 worker（机械代码任务），主会话不得用 Python heredoc 自己写
  - 标题生成 → 派 writer 时派单必须字面注入 ai-writer.js SYSTEM_PROMPT 文本，
    用 sed -n '/^const SYSTEM_PROMPT/,/;$/p' 按标记抽出（不依赖行号），不许只写路径让子代理"自行读取"

立规则依据：2026-05-16 zhifa-pipeline 60 条任务踩坑（跳过上传前审查 / 标题写偏 3 轮 / 自写拉丁方 / 未触发复发停 / Edit 没自检），圆桌讨论结论。
2026-07-28 更新：节点编号随链路重构统一为 U1–U11（原 Step 4.5/5.5/6/6.5/6.8/8 已废弃），
落盘路径改为工作目录/scratchpad，SYSTEM_PROMPT 抽取改为按标记不依赖行号。"""

# stderr 留一份给终端可见性（协议上 exit 0 时不会被框架消费，仅供人工查看）
print(CHECKLIST, file=sys.stderr)

print(json.dumps({
    "continue": True,
    "hookSpecificOutput": {
        "hookEventName": "UserPromptSubmit",
        "additionalContext": f"[Echo precheck-zhifa] 命中关键词「{matched}」\n" + CHECKLIST,
    },
}, ensure_ascii=False))
PY
