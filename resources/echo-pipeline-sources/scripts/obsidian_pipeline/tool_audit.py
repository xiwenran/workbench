"""tool_audit.py — 工具尽调表输出。

从 channel_tools.py 获取静态数据，格式化为 Markdown 表格。
不做网络请求，不写文件（由 cli.py --apply 负责落盘）。
"""

from __future__ import annotations

from pathlib import Path

from .channel_tools import ToolCandidate, FailureMode, get_tool_candidates, get_failure_modes


# ---------------------------------------------------------------------------
# 工具尽调表 Markdown 渲染
# ---------------------------------------------------------------------------

_TOOL_TABLE_HEADER = (
    "| 渠道 | 候选工具 | 为什么选 | 安装方式 | 典型失败 | fallback "
    "| 是否本地跑 | 社区活跃度 | AI 熟悉度 | 当前结论 |"
)
_TOOL_TABLE_SEP = (
    "|------|----------|----------|----------|----------|----------"
    "|-----------|-----------|-----------|----------|"
)

_CHANNEL_DISPLAY = {
    "webpage":         "普通网页",
    "wechat_article":  "公众号",
    "pdf_docx_pptx":   "PDF / DOCX / PPTX",
    "github":          "GitHub",
    "feishu_doc":      "飞书文档",
    "video_transcript":"视频字幕",
}


def _render_tool_row(tc: ToolCandidate) -> str:
    channel_name = _CHANNEL_DISPLAY.get(tc.channel, tc.channel)
    local_str = "✅ 本地" if tc.is_local else "☁️ 远端"
    return (
        f"| {channel_name} | {tc.tool_name} | {tc.why_chosen} "
        f"| {tc.install} | {tc.typical_failure} | {tc.fallback} "
        f"| {local_str} | {tc.community_activity} | {tc.ai_familiarity} "
        f"| {tc.conclusion} |"
    )


def render_tool_candidates_md(candidates: list[ToolCandidate] | None = None) -> str:
    """渲染工具尽调表为 Markdown 字符串。"""
    if candidates is None:
        candidates = get_tool_candidates()

    rows = [_TOOL_TABLE_HEADER, _TOOL_TABLE_SEP]
    rows += [_render_tool_row(tc) for tc in candidates]

    header = """\
# 渠道工具尽调表

> 本文档由 `obsidian_pipeline tool-audit` 命令生成。
> 不包含任何密钥、token 或个人凭据。

工具选择原则：
- 先按真实样例成功率选，不按偏好选。
- 公众号按 `WebFetch → curl → Playwright` 记录，保留 Jina Reader 等候选的成功率比较。
- PDF / DOCX / PPTX 优先本地转换，保留源文件。
- GitHub 优先结构化接口或 raw 文件，不优先网页抓取。
- 飞书文档优先已有 lark Skill / CLI。
- 视频字幕优先平台字幕，其次本地或半本地转写。

"""
    return header + "\n".join(rows) + "\n"


# ---------------------------------------------------------------------------
# 渠道失败模式 Markdown 渲染
# ---------------------------------------------------------------------------

def render_failure_modes_md(modes: list[FailureMode] | None = None) -> str:
    """渲染渠道失败模式文档为 Markdown 字符串。"""
    if modes is None:
        modes = get_failure_modes()

    # 按渠道分组
    grouped: dict[str, list[FailureMode]] = {}
    for m in modes:
        grouped.setdefault(m.channel, []).append(m)

    lines = [
        "# 渠道失败模式",
        "",
        "> 本文档由 `obsidian_pipeline tool-audit` 命令生成。",
        "> 记录各渠道的典型失败场景及降级策略。",
        "",
    ]

    for channel_key in [
        "webpage", "wechat_article", "pdf_docx_pptx",
        "github", "feishu_doc", "video_transcript"
    ]:
        channel_modes = grouped.get(channel_key, [])
        if not channel_modes:
            continue
        channel_name = _CHANNEL_DISPLAY.get(channel_key, channel_key)
        lines.append(f"## {channel_name}")
        lines.append("")

        for fm in channel_modes:
            lines += [
                f"### 场景：{fm.failure_input}",
                "",
                f"- **失败工具**: {fm.failing_tool}",
                f"- **错误类型**: {fm.error_type}",
                f"- **可重试**: {'是' if fm.retryable else '否'}",
                f"- **需要 Playwright**: {'是' if fm.needs_playwright else '否'}",
                f"- **需要人工补充**: {'是' if fm.needs_human else '否'}",
                f"- **降级产出**: `{fm.degraded_output}`",
                f"- **对 router 的影响**: {fm.router_impact}",
                "",
            ]

    return "\n".join(lines)
