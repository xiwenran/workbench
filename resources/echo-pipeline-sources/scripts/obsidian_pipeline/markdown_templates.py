"""markdown_templates.py — Obsidian Markdown 草稿生成。

根据 StandardSourceObject + RouterOutput 生成 Obsidian Markdown 文件内容。
只产生字符串，不写文件（由 cli.py 的 --apply 模式负责落盘）。
"""

from __future__ import annotations

import textwrap
from datetime import datetime, timezone
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    pass

# 尝试导入 schema（支持作为子模块或直接运行两种方式）
try:
    from scripts.obsidian_router.schema import StandardSourceObject, RouterOutput
except ModuleNotFoundError:
    import sys
    from pathlib import Path
    _repo = Path(__file__).resolve().parents[2]
    if str(_repo) not in sys.path:
        sys.path.insert(0, str(_repo))
    from scripts.obsidian_router.schema import StandardSourceObject, RouterOutput


# ---------------------------------------------------------------------------
# frontmatter 生成
# ---------------------------------------------------------------------------

def _build_frontmatter(obj: StandardSourceObject, router: RouterOutput) -> str:
    """生成 YAML frontmatter 块。不包含密钥或个人敏感信息。"""
    today = (obj.captured_at or datetime.now(timezone.utc).isoformat())[:10]
    canonical_url = obj.canonical_url or obj.source_locator or ""
    lines = [
        "---",
        f"schema_version: {obj.schema_version}",
        f"source_type: {obj.source_type}",
        f"intent_type: {obj.intent_type or 'unknown'}",
        f"fetch_state: {obj.fetch_state}",
        f"raw_level: {obj.raw_level}",
        f"obsidian_layer: {router.obsidian_layer}",
        f"asset_shape: {router.asset_shape}",
        f"destination: {router.destination}",
        f"feishu_action: {router.feishu_action}",
        f"captured_date: {today}",
    ]
    if obj.title:
        lines.append(f"title: \"{obj.title}\"")
    if obj.author:
        lines.append(f"author: \"{obj.author}\"")
    if obj.published_at:
        lines.append(f"published_at: {obj.published_at}")
    if obj.canonical_url:
        lines.append(f"canonical_url: \"{obj.canonical_url}\"")
    if router.obsidian_layer == "published":
        lines.extend([
            f"platform: \"{obj.source_type or 'unknown'}\"",
            f"published_url: \"{canonical_url}\"",
            "campaign_id: \"\"",
            "source_materials:",
            f"  - \"raw: {canonical_url or '待补 raw wikilink'}\"",
            "  - \"note: 待补 note wikilink\"",
            "  - \"compiled: 待补 compiled wikilink\"",
            "review:",
            "  what_worked: \"\"",
            "  what_failed: \"\"",
            "  next_iteration: \"\"",
        ])
    if obj.language != "zh":
        lines.append(f"language: {obj.language}")
    lines.append("---")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 各 asset_shape 的正文模板
# ---------------------------------------------------------------------------

_RAW_FULL_SNAPSHOT_LIMIT = 6000
_RAW_FULL_HEAD_LIMIT = 4200
_RAW_FULL_TAIL_LIMIT = 1200


def _fetch_method_label(fetch_state: str) -> str:
    labels = {
        "raw-link": "仅保留链接，未获取正文",
        "fetched-html": "已抓取 HTML，未进一步清洗",
        "fetched-text": "自动抓取并提取文本",
        "converted-markdown": "已转换为 Markdown",
        "manual-note": "用户手动粘贴正文",
        "fetch-failed": "自动抓取失败，降级保留线索",
        "conversion-failed": "抓取成功但转换失败",
    }
    return labels.get(fetch_state, fetch_state or "未知")


def _product_research_display_locator(obj: StandardSourceObject) -> str:
    """商品调研正文只展示用户可读链接，不暴露 manual locator。"""
    locator = (obj.canonical_url or "").strip()
    if locator:
        return locator

    source_locator = (obj.source_locator or "").strip()
    if source_locator.startswith(("http://", "https://")):
        return source_locator

    return "（待补商品链接）"


def _raw_full_snapshot(obj: StandardSourceObject) -> str:
    content = (obj.content_markdown or "").strip()
    excerpt = (obj.content_excerpt or "").strip()

    if content:
        total = len(content)
        if total <= _RAW_FULL_SNAPSHOT_LIMIT:
            return textwrap.dedent(f"""\
                ## 正文快照

                保存边界：正文约 {total} 字，未超过边界，本次保存完整可用快照。

                {content}
            """)

        head = content[:_RAW_FULL_HEAD_LIMIT].rstrip()
        tail = content[-_RAW_FULL_TAIL_LIMIT:].lstrip()
        omitted = total - len(head) - len(tail)
        return textwrap.dedent(f"""\
            ## 正文快照

            保存边界：正文约 {total} 字，超过 {_RAW_FULL_SNAPSHOT_LIMIT} 字边界；本次只保存开头与结尾关键段，省略约 {omitted} 字。需要核对全文时回访来源链接或原附件。

            ### 结构化摘录

            {excerpt or "无可用结构化摘录"}

            ### 开头片段

            {head}

            ### 结尾片段

            {tail}
        """)

    return textwrap.dedent(f"""\
        ## 关键摘录

        保存边界：本次没有可用正文快照，仅保留摘要/摘录与可回访线索。

        {excerpt or "（无可用摘录）"}
    """)


def _raw_full_block(obj: StandardSourceObject) -> str:
    locator = obj.canonical_url or obj.source_locator or obj.original_attachment or "（无链接）"
    metadata_lines = [
        f"- 原链接 / 定位：{locator}",
        f"- 来源类型：{obj.source_type}",
        f"- 标题：{obj.title or '未知'}",
        f"- 作者：{obj.author or '未知'}",
        f"- 发布时间：{obj.published_at or '未知'}",
        f"- 获取时间：{obj.captured_at or '未知'}",
        f"- 抓取方式：{_fetch_method_label(obj.fetch_state)}（{obj.fetch_state}）",
        f"- 原附件：{obj.original_attachment or '无'}",
        f"- 内容哈希：{obj.content_hash or '未生成'}",
    ]
    return "\n".join([
        "## raw-full 留底",
        "",
        "### 元数据",
        "",
        *metadata_lines,
        "",
        "### 可回访线索",
        "",
        f"- 优先回访：{locator}",
        "- 若正文被截断，以来源链接 / 原附件 / 内容哈希作为事实核对线索。",
        "",
        _raw_full_snapshot(obj).strip(),
    ])


def _body_raw_note(obj: StandardSourceObject, router: RouterOutput) -> str:
    """raw/raw_note — 最简存档，保留来源链接和摘要。"""
    excerpt = obj.content_excerpt or "（无摘要）"
    url_line = f"- 来源：{obj.canonical_url or obj.source_locator}" if (
        obj.canonical_url or obj.source_locator
    ) else ""
    return textwrap.dedent(f"""\
        # {obj.title or "（未命名）"}

        > 存档来源资料，待后续整理。

        ## 基本信息

        {url_line}
        - 作者：{obj.author or "未知"}
        - 发布时间：{obj.published_at or "未知"}
        - 内容状态：{obj.fetch_state}

        ## 摘要

        {excerpt}

        {_raw_full_block(obj) if obj.raw_level == "raw-full" else ""}

        ## 路由建议

        - 落点：`{router.candidate_target or "待定"}`
        - 原因：{router.reason}
        - 置信度：{router.confidence:.0%}
    """)


def _body_note(obj: StandardSourceObject, router: RouterOutput) -> str:
    """note/note — 通用笔记。"""
    essence = obj.content_excerpt or obj.content_markdown or "（待补：原文中最值得保留的事实、观点或案例）"
    return textwrap.dedent(f"""\
        # {obj.title or "笔记"}

        ## 来源

        - {obj.canonical_url or obj.source_locator or "（无链接）"}
        - 作者：{obj.author or "未知"}

        ## 原文精华

        {essence}

        ## 我的判断

        （待补：这条资料对我当前项目、判断或行动的意义；不要只复述原文。）

        ## 可复用方法

        （待补：可以迁移到其他项目、内容生产或工作流里的做法。）

        ## 反对理由

        （待补：哪些前提不成立时，这条判断可能不适用。）

        ## 路由判定

        - 层级：{router.obsidian_layer} / {router.asset_shape}
        - 理由：{router.reason}
    """)


def _body_product_research(obj: StandardSourceObject, router: RouterOutput) -> str:
    """note/product_research — 商品调研条目，固定输出商品资料与分析框架。"""
    locator = _product_research_display_locator(obj)
    excerpt = obj.content_excerpt or "（未记录商品信息摘录；建议回看原始输入补齐价格、卖点、评论关键词和适用人群）"
    structured_breakdown = (
        obj.content_markdown or
        "（未记录结构化拆解；建议从定位、人群、卖点、价格带、素材表达和评论反馈继续补强）"
    )
    captured_time = obj.captured_at or obj.published_at or "（待补时间）"
    excerpt_signal = _product_research_signal(obj.content_excerpt)
    breakdown_signal = _product_research_signal(obj.content_markdown)
    return textwrap.dedent(f"""\
        # {obj.title or "商品调研"}

        ## raw 字段

        - 链接：{locator}
        - 时间：{captured_time}

        ### 商品信息摘录

        {excerpt}

        ### 结构化拆解

        {structured_breakdown}

        ## 分析字段

        ### 我的分析

        这条商品资料已经记录了可观察信号：{excerpt_signal}。先按需求场景、卖点表达和转化线索进入商品调研库，后续人工复核时重点补价格带、目标人群和评论反馈。

        ### 可迁移经验

        可迁移点先从现有拆解提取：{breakdown_signal}。后续可迁移到内容产品时，优先检查“具体场景 + 清晰卖点 + 可验证反馈”是否同时成立。

        ### 选题价值

        这条记录可作为小红书商品案例进入选题评估：若飞书侧评分达到 4 分以上，再升级为可复用案例或内容选题；未达标则保留为来源资料。

        ## 路由判定

        - 落点：`{router.candidate_target or "来源资料/小红书商品/"}`
        - 理由：{router.reason}
        - 飞书动作：{router.feishu_action}
    """)


def _product_research_signal(text: str | None) -> str:
    cleaned = (text or "").strip()
    if not cleaned:
        return "目前只有商品调研入口信号，具体商品信息需要回看来源继续核对"
    return cleaned[:160]


def _body_idea(obj: StandardSourceObject, router: RouterOutput) -> str:
    """note/idea — 想法库条目。"""
    return textwrap.dedent(f"""\
        # {obj.title or "想法"}

        状态：seed

        ## 核心想法

        {obj.content_excerpt or "（待补充）"}

        ## 来源背景

        {obj.value_hypothesis or "（用户未提供价值假设）"}

        ## 我的判断

        （待补：这个想法为什么值得保留，它对我当前判断或行动的意义是什么。）

        ## 可复用方法

        （待补：这个想法可以复用到哪些内容、项目或工作流里。）

        ## 反对理由

        （待补：哪些前提不成立时，这个想法不适用。）

        ## 触发来源

        - {obj.canonical_url or obj.source_locator or "（无链接）"}
    """)


def _body_topic(obj: StandardSourceObject, router: RouterOutput) -> str:
    """topic/topic — 选题库短草稿，不套用 note 的判断结构。"""
    evidence = obj.content_excerpt or obj.content_markdown or "（待补：这次选题对应的事实片段或案例线索）"
    return textwrap.dedent(f"""\
        # {obj.title or "选题草稿"}

        ## 一句话选题

        {evidence}

        ## 适合切入角度

        - 读者最先会被什么问题吸引？
        - 这条资料里最值得展开的一个细节点是什么？
        - 适合做成经验提醒、案例拆解，还是方法清单？

        ## 可直接引用的证据

        - {obj.canonical_url or obj.source_locator or "（无链接）"}
        - {obj.author or "来源待补"}

        ## 下一步

        - 补一个更具体的卡片标题
        - 判断是否升级成图文卡片草稿
    """)


def _body_topic_draft(obj: StandardSourceObject, router: RouterOutput) -> str:
    """topic/draft — 图文卡片短文案草稿，不进入长文创作流。"""
    evidence = obj.content_excerpt or obj.content_markdown or "（待补：本条草稿要引用的事实片段）"
    return textwrap.dedent(f"""\
        # {obj.title or "图文卡片草稿"}

        ## 图文卡片草稿

        {evidence}

        ## 建议标题

        - （待补：一句能直接放到封面或首图的标题）

        ## 正文骨架

        1. 开头钩子：先说读者最容易共鸣的问题。
        2. 事实支撑：放 1-2 条能回访的原始证据。
        3. 收束动作：给一个可执行提醒或判断。

        ## 可直接引用的证据

        - {obj.canonical_url or obj.source_locator or "（无链接）"}
        - {obj.author or "来源待补"}
    """)


def _body_cognition_experience(obj: StandardSourceObject, router: RouterOutput) -> str:
    """compiled/cognition_experience — 经验性认知。"""
    content = obj.content_markdown or obj.content_excerpt or "（内容待填写）"
    return textwrap.dedent(f"""\
        # {obj.title or "经验总结"}

        ## 背景

        来自：{obj.intent_type} / {obj.source_type}
        {('来源：' + (obj.canonical_url or obj.source_locator)) if (obj.canonical_url or obj.source_locator) else ''}

        ## 核心内容

        {content}

        ## 价值假设

        {obj.value_hypothesis or "（未提供）"}

        ## 适用边界

        （待补充：哪些场景适用，哪些不适用）
    """)


def _body_engineering_project(obj: StandardSourceObject, router: RouterOutput) -> str:
    """compiled/engineering_project — 工程项目事实。"""
    content = obj.content_markdown or obj.content_excerpt or "（内容待填写）"
    return textwrap.dedent(f"""\
        # {obj.title or "工程项目记录"}

        ## 项目背景

        {content}

        ## 来源

        - {obj.canonical_url or obj.source_locator or "（无链接）"}
        - 作者：{obj.author or "未知"}

        ## 路由说明

        - 层级：compiled/engineering_project
        - 目标目录：{router.candidate_target}
    """)


def _body_decision(obj: StandardSourceObject, router: RouterOutput) -> str:
    """compiled/decision — 决策记录。"""
    content = obj.content_markdown or obj.content_excerpt or "（决策内容待填写）"
    return textwrap.dedent(f"""\
        # {obj.title or "决策记录"}

        ## 决策内容

        {content}

        ## 决策依据

        {obj.value_hypothesis or "（未提供）"}

        ## 来源

        - {obj.canonical_url or obj.source_locator or "（无链接）"}

        ## 结论

        （待用户补充：引入 / 不引入 / 暂缓）
    """)


def _body_published(obj: StandardSourceObject, router: RouterOutput) -> str:
    """published/published — 发布记录。"""
    content = obj.content_markdown or obj.content_excerpt or "（内容待填写）"
    return textwrap.dedent(f"""\
        # {obj.title or "发布记录"}

        ## 发布信息

        - 平台：{obj.source_type or "未知"}
        - 标题：{obj.title or "未知"}
        - URL：{obj.canonical_url or obj.source_locator or "（无链接）"}
        - 发布时间：{obj.published_at or "未知"}
        - campaign_id：待确认

        ## source_materials

        - raw：{obj.canonical_url or obj.source_locator or "待补 raw wikilink"}
        - note：待补 note wikilink
        - compiled：待补 compiled wikilink

        ## review

        - what_worked：待复盘
        - what_failed：待复盘
        - next_iteration：待复盘

        ## 内容摘要

        {content}
    """)


# 默认 fallback 模板
def _body_generic(obj: StandardSourceObject, router: RouterOutput) -> str:
    content = obj.content_markdown or obj.content_excerpt or "（内容待填写）"
    return textwrap.dedent(f"""\
        # {obj.title or "（未命名）"}

        {content}

        ---
        来源：{obj.canonical_url or obj.source_locator or "未知"}
        层级：{router.obsidian_layer} / {router.asset_shape}
    """)


_BODY_BUILDERS = {
    "raw_note":             _body_raw_note,
    "note":                 _body_note,
    "product_research":     _body_product_research,
    "idea":                 _body_idea,
    "cognition_experience": _body_cognition_experience,
    "engineering_project":  _body_engineering_project,
    "decision":             _body_decision,
    "published":            _body_published,
    "content_product":      _body_cognition_experience,  # 复用 experience 模板
    "operation_learning":   _body_note,
    "operation_work":       _body_note,
    "topic":                _body_topic,
    "draft":                _body_topic_draft,
}


# ---------------------------------------------------------------------------
# 公共接口
# ---------------------------------------------------------------------------

def generate_draft(
    obj: StandardSourceObject,
    router: RouterOutput,
) -> str:
    """生成完整的 Obsidian Markdown 草稿字符串（不落盘）。

    Returns:
        完整 Markdown 内容，包含 frontmatter + 正文。
    """
    fm = _build_frontmatter(obj, router)
    builder = _BODY_BUILDERS.get(router.asset_shape, _body_generic)
    body = builder(obj, router)
    return fm + "\n\n" + body


def suggest_filename(obj: StandardSourceObject, router: RouterOutput) -> str:
    """建议文件名（不含目录前缀）。

    格式：YYYY-MM-DD-<slug>.md
    slug 来自 title，经过简单清洗。
    """
    today = (obj.captured_at or datetime.now(timezone.utc).isoformat())[:10]
    raw_title = obj.title or "untitled"
    # 简单 slug：保留字母/数字/中文/连字符，其余替换为 -
    import re
    slug = re.sub(r"[^\w一-鿿]+", "-", raw_title, flags=re.UNICODE)
    slug = slug.strip("-")[:40]  # 最多 40 字符
    return f"{today}-{slug}.md"
