"""channel_tools.py — 渠道工具尽调数据与渠道失败模式。

本模块只提供静态数据；不做任何网络请求、不读写文件。
外部通过 get_tool_candidates() 和 get_failure_modes() 获取结构化数据，
再由 tool_audit.py / cli.py 负责格式化输出。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

# ---------------------------------------------------------------------------
# 渠道类型
# ---------------------------------------------------------------------------

ChannelType = Literal[
    "webpage",
    "wechat_article",
    "pdf_docx_pptx",
    "github",
    "feishu_doc",
    "video_transcript",
]

CHANNEL_TYPES: list[str] = [
    "webpage",
    "wechat_article",
    "pdf_docx_pptx",
    "github",
    "feishu_doc",
    "video_transcript",
]


# ---------------------------------------------------------------------------
# 工具尽调条目
# ---------------------------------------------------------------------------

@dataclass
class ToolCandidate:
    channel: str
    tool_name: str
    why_chosen: str
    install: str
    typical_failure: str
    fallback: str
    is_local: bool
    community_activity: str   # "高" / "中" / "低"
    ai_familiarity: str       # "高" / "中" / "低"
    conclusion: str           # "推荐" / "备选" / "暂缓" / "不推荐"


def get_tool_candidates() -> list[ToolCandidate]:
    """返回六类渠道的工具尽调条目（静态，不依赖网络）。"""
    return [
        # ----------------------------------------------------------------
        # 普通网页
        # ----------------------------------------------------------------
        ToolCandidate(
            channel="webpage",
            tool_name="WebFetch（Claude Code 内置）",
            why_chosen="无需安装；直接拿 HTML 然后提取正文；适合大多数可公开访问页面",
            install="内置，无需安装",
            typical_failure="JS 渲染页面返回空壳 HTML；某些 CDN 防爬返回 403",
            fallback="curl + html2text；或 Playwright（browser_batch）",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="推荐",
        ),
        ToolCandidate(
            channel="webpage",
            tool_name="Jina Reader（r.jina.ai）",
            why_chosen="一次 GET 返回干净 Markdown；对新闻/博客类页面成功率高",
            install="无需安装；`curl https://r.jina.ai/<url>`",
            typical_failure="付费墙内容返回登录提示；某些 SPA 页只返回导航结构",
            fallback="WebFetch 直接抓原始 HTML",
            is_local=False,
            community_activity="中",
            ai_familiarity="高",
            conclusion="备选",
        ),
        ToolCandidate(
            channel="webpage",
            tool_name="Playwright（mcp__Claude_in_Chrome__*）",
            why_chosen="可处理 JS 渲染、需要登录态的页面；完整 DOM 快照",
            install="Claude in Chrome MCP 扩展",
            typical_failure="扩展未连接时不可用；headless 环境无法使用",
            fallback="WebFetch / curl",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="备选（JS 渲染时升级）",
        ),
        # ----------------------------------------------------------------
        # 公众号
        # ----------------------------------------------------------------
        ToolCandidate(
            channel="wechat_article",
            tool_name="WebFetch → curl",
            why_chosen="公众号文章有公开链接；直接 GET HTML 后提取正文字段",
            install="内置",
            typical_failure="wx 域防盗链偶发；图片资源有防盗链导致无法内嵌",
            fallback="curl + html2text；Jina Reader",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="推荐",
        ),
        ToolCandidate(
            channel="wechat_article",
            tool_name="Jina Reader",
            why_chosen="公众号文章对 Jina 成功率较高，正文提取干净",
            install="无需安装",
            typical_failure="需要微信客户端打开的私信链接（非 mp.weixin 链接）无法抓取",
            fallback="WebFetch 手动抓",
            is_local=False,
            community_activity="中",
            ai_familiarity="高",
            conclusion="备选",
        ),
        ToolCandidate(
            channel="wechat_article",
            tool_name="Playwright",
            why_chosen="仅当链接需要微信 Cookie 登录态时使用",
            install="Claude in Chrome MCP",
            typical_failure="微信 OAuth 需手机确认，自动化不可行",
            fallback="用户手动复制正文 → manual-note",
            is_local=True,
            community_activity="高",
            ai_familiarity="中",
            conclusion="暂缓（需登录时人工兜底）",
        ),
        # ----------------------------------------------------------------
        # PDF / DOCX / PPTX
        # ----------------------------------------------------------------
        ToolCandidate(
            channel="pdf_docx_pptx",
            tool_name="anthropic-skills:pdf / pptx / docx（Claude Skill）",
            why_chosen="直接内置在 Claude Code；读取文件内容后 AI 自行转 Markdown；不需要额外安装",
            install="内置 skill，通过 Skill 工具调用",
            typical_failure="超过 20 页 PDF 需分段；扫描版 PDF（纯图片）无法提取文字",
            fallback="pandoc 命令行转换；tesseract OCR（扫描版）",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="推荐",
        ),
        ToolCandidate(
            channel="pdf_docx_pptx",
            tool_name="pandoc",
            why_chosen="本地运行；支持 DOCX → Markdown 转换质量稳定",
            install="`brew install pandoc`",
            typical_failure="复杂表格/嵌套列表转换后格式错乱；图片不提取",
            fallback="Claude Skill 直接读",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="备选（DOCX 转换质量好）",
        ),
        ToolCandidate(
            channel="pdf_docx_pptx",
            tool_name="pdftotext（poppler）",
            why_chosen="速度快；适合纯文字 PDF；本地跑无依赖外网",
            install="`brew install poppler`",
            typical_failure="多栏 PDF 文字顺序混乱；扫描版 PDF 无法提取",
            fallback="anthropic-skills:pdf",
            is_local=True,
            community_activity="中",
            ai_familiarity="中",
            conclusion="备选（简单 PDF 快速提取）",
        ),
        # ----------------------------------------------------------------
        # GitHub
        # ----------------------------------------------------------------
        ToolCandidate(
            channel="github",
            tool_name="GitHub REST API（raw.githubusercontent.com）",
            why_chosen="直接拿 raw 文件；无需认证（公开 repo）；结构化 JSON 响应",
            install="无需安装；`curl https://raw.githubusercontent.com/...`",
            typical_failure="私有 repo 需 token；rate limit 60 req/h（无认证）",
            fallback="WebFetch 抓 GitHub 页面 HTML",
            is_local=False,
            community_activity="高",
            ai_familiarity="高",
            conclusion="推荐",
        ),
        ToolCandidate(
            channel="github",
            tool_name="gh CLI",
            why_chosen="本地有 gh 配置时；可列 issues/PR/releases；已认证",
            install="`brew install gh && gh auth login`",
            typical_failure="未认证时失败；CI 环境未安装",
            fallback="GitHub REST API",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="备选（本地开发环境首选）",
        ),
        # ----------------------------------------------------------------
        # 飞书文档
        # ----------------------------------------------------------------
        ToolCandidate(
            channel="feishu_doc",
            tool_name="lark-doc skill（Echo 内置）",
            why_chosen="已集成飞书 OAuth；可读取飞书文档正文和评论；与 lark-knowledge 体系兼容",
            install="内置 skill；需配置飞书 App 凭据（不硬编码）",
            typical_failure="token 过期需重新授权；企业版需额外权限申请",
            fallback="用户手动复制内容 → manual-note",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="推荐",
        ),
        ToolCandidate(
            channel="feishu_doc",
            tool_name="WebFetch（飞书分享链接）",
            why_chosen="飞书公开分享链接可直接 GET；无需认证",
            install="内置",
            typical_failure="非公开文档返回登录页；部分内容需要企业账号",
            fallback="lark-doc skill",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="备选（公开链接时使用）",
        ),
        # ----------------------------------------------------------------
        # 视频字幕
        # ----------------------------------------------------------------
        ToolCandidate(
            channel="video_transcript",
            tool_name="平台字幕接口（YouTube / B站）",
            why_chosen="优先平台原生字幕；质量最高；YouTube 通过 timedtext API 获取",
            install="无需安装；直接 GET 字幕 XML/SRT",
            typical_failure="部分视频无字幕；YouTube 需规避 429；B站需 cookie",
            fallback="yt-dlp 提取内嵌字幕；whisper 本地转写",
            is_local=False,
            community_activity="高",
            ai_familiarity="中",
            conclusion="推荐（有字幕时优先）",
        ),
        ToolCandidate(
            channel="video_transcript",
            tool_name="yt-dlp（--write-subs）",
            why_chosen="支持 YouTube/B站/播客等多平台；可提取内嵌字幕或自动字幕",
            install="`brew install yt-dlp`",
            typical_failure="平台反爬更新频繁需保持版本；部分视频地区限制",
            fallback="whisper 本地语音转写",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="备选（无原生字幕时）",
        ),
        ToolCandidate(
            channel="video_transcript",
            tool_name="whisper（openai/whisper 本地）",
            why_chosen="完全本地运行；无隐私风险；支持中/英/多语",
            install="`pip install openai-whisper`；需 ffmpeg",
            typical_failure="长视频转写时间长（1h 视频约 10-20min）；GPU 加速需 CUDA",
            fallback="手动听录 → manual-note",
            is_local=True,
            community_activity="高",
            ai_familiarity="高",
            conclusion="备选（本地转写兜底）",
        ),
    ]


# ---------------------------------------------------------------------------
# 渠道失败模式
# ---------------------------------------------------------------------------

@dataclass
class FailureMode:
    channel: str
    failure_input: str          # 什么输入会触发失败
    failing_tool: str           # 哪个工具失败
    error_type: str             # 错误类型描述
    retryable: bool             # 是否可重试
    needs_playwright: bool      # 是否需要 Playwright
    needs_human: bool           # 是否需要人工补充
    degraded_output: str        # 降级后能产出什么（raw-link / manual-note / 无）
    router_impact: str          # 对 router 的影响（fetch_state 会变成什么）


def get_failure_modes() -> list[FailureMode]:
    """返回六类渠道的典型失败模式（静态数据）。"""
    return [
        # 普通网页
        FailureMode(
            channel="webpage",
            failure_input="React/Next.js SPA，首屏内容完全由 JS 渲染",
            failing_tool="WebFetch / curl",
            error_type="返回空壳 HTML，正文字段为空",
            retryable=False,
            needs_playwright=True,
            needs_human=False,
            degraded_output="raw-link",
            router_impact="fetch_state=fetch-failed → destination=manual_review",
        ),
        FailureMode(
            channel="webpage",
            failure_input="Cloudflare 保护的页面",
            failing_tool="WebFetch / curl",
            error_type="403 / 429 / Cloudflare challenge 拦截",
            retryable=True,
            needs_playwright=True,
            needs_human=False,
            degraded_output="raw-link",
            router_impact="fetch_state=fetch-failed",
        ),
        FailureMode(
            channel="webpage",
            failure_input="付费墙文章（NYT / 经济学人等）",
            failing_tool="所有自动工具",
            error_type="返回订阅提示页，无正文内容",
            retryable=False,
            needs_playwright=False,
            needs_human=True,
            degraded_output="manual-note",
            router_impact="fetch_state=manual-note；需用户提供摘要",
        ),
        # 公众号
        FailureMode(
            channel="wechat_article",
            failure_input="需要微信客户端才能打开的私信链接（非 mp.weixin 域名）",
            failing_tool="所有自动工具",
            error_type="链接不可访问 / 重定向到微信下载页",
            retryable=False,
            needs_playwright=False,
            needs_human=True,
            degraded_output="manual-note",
            router_impact="fetch_state=manual-note",
        ),
        FailureMode(
            channel="wechat_article",
            failure_input="公众号文章图片（微信防盗链）",
            failing_tool="WebFetch",
            error_type="图片 URL 返回 403（防盗链）",
            retryable=False,
            needs_playwright=False,
            needs_human=False,
            degraded_output="fetched-text（文字内容仍可提取，图片缺失）",
            router_impact="fetch_state=fetched-text；图片标注缺失",
        ),
        # PDF / DOCX / PPTX
        FailureMode(
            channel="pdf_docx_pptx",
            failure_input="扫描版 PDF（全图片，无文字层）",
            failing_tool="anthropic-skills:pdf / pdftotext",
            error_type="提取到空白或乱码文本",
            retryable=False,
            needs_playwright=False,
            needs_human=True,
            degraded_output="raw-link（保留文件路径）",
            router_impact="fetch_state=conversion-failed；建议 tesseract OCR",
        ),
        FailureMode(
            channel="pdf_docx_pptx",
            failure_input="超过 20 页的 PDF",
            failing_tool="anthropic-skills:pdf（单次 ≤20 页限制）",
            error_type="超出页数限制，工具报错",
            retryable=True,
            needs_playwright=False,
            needs_human=False,
            degraded_output="分段读取（pages 参数）",
            router_impact="需分页处理；fetch_state=converted-markdown（分页后）",
        ),
        FailureMode(
            channel="pdf_docx_pptx",
            failure_input="包含大量表格/复杂排版的 DOCX",
            failing_tool="pandoc",
            error_type="表格转换后格式错乱；合并单元格丢失",
            retryable=False,
            needs_playwright=False,
            needs_human=True,
            degraded_output="fetched-text（文字可用，表格需人工整理）",
            router_impact="fetch_state=converted-markdown；标注表格质量低",
        ),
        # GitHub
        FailureMode(
            channel="github",
            failure_input="私有 repo，无认证 token",
            failing_tool="GitHub REST API（无认证）",
            error_type="404 / 401",
            retryable=False,
            needs_playwright=False,
            needs_human=True,
            degraded_output="raw-link",
            router_impact="fetch_state=fetch-failed；需用户提供 token 或手动复制",
        ),
        FailureMode(
            channel="github",
            failure_input="高频请求触发 rate limit（60 req/h 无认证）",
            failing_tool="GitHub REST API",
            error_type="403 rate limit exceeded",
            retryable=True,
            needs_playwright=False,
            needs_human=False,
            degraded_output="raw-link（等待后重试）",
            router_impact="fetch_state=fetch-failed；建议添加 GitHub token（不硬编码）",
        ),
        # 飞书文档
        FailureMode(
            channel="feishu_doc",
            failure_input="非公开飞书文档，token 过期",
            failing_tool="lark-doc skill",
            error_type="401 / token_expired",
            retryable=True,
            needs_playwright=False,
            needs_human=True,
            degraded_output="raw-link",
            router_impact="fetch_state=fetch-failed；需重新授权",
        ),
        FailureMode(
            channel="feishu_doc",
            failure_input="企业内部文档（需企业管理员权限）",
            failing_tool="lark-doc skill",
            error_type="403 权限不足",
            retryable=False,
            needs_playwright=False,
            needs_human=True,
            degraded_output="manual-note",
            router_impact="fetch_state=manual-note；需用户手动导出",
        ),
        # 视频字幕
        FailureMode(
            channel="video_transcript",
            failure_input="无字幕的 YouTube 视频（播主未开启自动字幕）",
            failing_tool="平台字幕接口 / yt-dlp",
            error_type="字幕文件不存在",
            retryable=False,
            needs_playwright=False,
            needs_human=False,
            degraded_output="raw-link（触发 whisper 本地转写建议）",
            router_impact="fetch_state=fetch-failed；建议升级到 whisper",
        ),
        FailureMode(
            channel="video_transcript",
            failure_input="超过 2 小时的长视频",
            failing_tool="whisper（本地）",
            error_type="转写时间过长（>30min）；内存溢出",
            retryable=True,
            needs_playwright=False,
            needs_human=True,
            degraded_output="raw-link（建议分段或人工标记关键时间戳）",
            router_impact="fetch_state=fetch-failed；建议人工标记后 manual-note",
        ),
    ]
