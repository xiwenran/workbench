"""content_draft.py — 步骤 11 统一图文卡片短文案生成。

输入一个主题或关键词，复用检索底座与选题建议：
- `retrieve` 负责召回 raw / compiled 证据材料
- `topic_suggest` 负责给出可写角度（如果已有沉淀）

输出严格收敛到本期范围：
- 只生成一份小红书风格短文案（标题 + 短正文 + 标签）
- 渠道固定同步到 `xiaohongshu` / `wechat_xiaolushu`
- 不为两个平台各写一份
- 不做公众号长文
- 不绑定飞书、不调发布、不引入 RAG
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

from scripts.obsidian_pipeline.retrieve import RetrievalCandidate, retrieve
from scripts.obsidian_pipeline.topic_suggest import TopicSuggestion, suggest_topics


_CHANNELS = ["xiaohongshu", "wechat_xiaolushu"]
_EVIDENCE_LAYER_ORDER = {"compiled": 0, "raw": 1}
_EVIDENCE_ALLOWED_LAYERS = tuple(_EVIDENCE_LAYER_ORDER.keys())


@dataclass
class ContentSourceMaterial:
    """文案引用的来源材料。"""

    path: str
    title: str
    obsidian_layer: str
    snippet: str
    canonical_url: str = ""
    matched_by: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "title": self.title,
            "obsidian_layer": self.obsidian_layer,
            "snippet": self.snippet,
            "canonical_url": self.canonical_url,
            "matched_by": list(self.matched_by),
        }


@dataclass
class ContentDraftResult:
    """步骤 11 的统一短文案结果。"""

    query: str
    title: str
    body: str
    tags: list[str]
    channels: list[str] = field(default_factory=lambda: list(_CHANNELS))
    source_materials: list[ContentSourceMaterial] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "query": self.query,
            "title": self.title,
            "body": self.body,
            "tags": list(self.tags),
            "channels": list(self.channels),
            "source_materials": [item.to_dict() for item in self.source_materials],
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        tags = " ".join(f"#{tag}" for tag in self.tags)
        lines = [
            "## 统一图文卡片文案",
            "",
            f"- **主题**: {self.query}",
            f"- **渠道**: {', '.join(self.channels)}",
            "",
            "### 标题",
            self.title,
            "",
            "### 正文",
            self.body,
            "",
            "### 标签",
            tags or "（未生成标签）",
            "",
            "### 来源材料",
        ]
        if not self.source_materials:
            lines.append("未召回到可追溯来源材料。")
        else:
            for index, item in enumerate(self.source_materials, start=1):
                title = item.title or item.path
                lines.append(
                    f"{index}. [[{item.path}|{title}]] "
                    f"(layer={item.obsidian_layer or '-'})"
                )
                lines.append(f"   - 摘要：{item.snippet or '（无摘要）'}")
                if item.canonical_url:
                    lines.append(f"   - URL：{item.canonical_url}")
                if item.matched_by:
                    lines.append(f"   - 命中方式：{', '.join(item.matched_by)}")
        if self.warnings:
            lines += ["", "### 提示", *[f"- {warning}" for warning in self.warnings]]
        lines += [
            "",
            "> 本结果只生成一份短文案，供小红书和微信小绿书共用；不拆双平台版本，也不接外部发布。",
        ]
        return "\n".join(lines)


def generate_content_draft(
    query: str,
    *,
    vault_path: str | Path,
    max_sources: int = 3,
    max_candidates: int = 20,
) -> ContentDraftResult:
    """为步骤 11 生成统一图文卡片短文案。"""

    normalized_query = query.strip()
    if not normalized_query:
        return ContentDraftResult(
            query=query,
            title="",
            body="",
            tags=[],
            warnings=["query 为空。"],
        )

    safe_max_sources = max(1, max_sources)
    safe_max_candidates = max(safe_max_sources * 2, max_candidates)
    topic_result = suggest_topics(
        normalized_query,
        vault_path=vault_path,
        max_suggestions=1,
        max_sources=safe_max_sources,
        max_candidates=safe_max_candidates,
    )
    retrieval = retrieve(
        normalized_query,
        vault_path=vault_path,
        max_candidates=safe_max_candidates,
        max_hits_per_file=max(8, safe_max_sources * 4),
    )

    warnings = list(topic_result.warnings)
    warnings.extend(item for item in retrieval.warnings if item not in warnings)

    source_materials = _collect_source_materials(
        retrieval.candidates,
        max_sources=safe_max_sources,
    )
    if not source_materials:
        warnings.append(
            "未从 raw / compiled 层召回可用材料，返回空骨架。"
        )
        return ContentDraftResult(
            query=normalized_query,
            title=f"做{normalized_query}，先别急着铺开",
            body="先把最关键的一步说清，再补两条能立刻照做的动作。",
            tags=_build_tags(normalized_query, []),
            source_materials=[],
            warnings=warnings,
        )

    lead_topic = topic_result.suggestions[0] if topic_result.suggestions else None
    title = _build_title(normalized_query, lead_topic, source_materials)
    body = _build_body(normalized_query, lead_topic, source_materials)
    tags = _build_tags(normalized_query, source_materials)
    return ContentDraftResult(
        query=normalized_query,
        title=title,
        body=body,
        tags=tags,
        source_materials=source_materials,
        warnings=warnings,
    )


def _collect_source_materials(
    candidates: list[RetrievalCandidate],
    *,
    max_sources: int,
) -> list[ContentSourceMaterial]:
    chosen: list[ContentSourceMaterial] = []
    seen_paths: set[str] = set()
    allowed = [
        item for item in candidates if item.obsidian_layer in _EVIDENCE_ALLOWED_LAYERS
    ]
    ranked = sorted(
        allowed,
        key=lambda item: (
            _EVIDENCE_LAYER_ORDER.get(item.obsidian_layer, 999),
            -item.score,
            item.path,
        ),
    )
    for candidate in ranked:
        if candidate.path in seen_paths:
            continue
        snippet = _choose_snippet(candidate)
        chosen.append(
            ContentSourceMaterial(
                path=candidate.path,
                title=candidate.title or Path(candidate.path).stem,
                obsidian_layer=candidate.obsidian_layer,
                snippet=snippet,
                canonical_url=candidate.canonical_url,
                matched_by=list(candidate.matched_by),
            )
        )
        seen_paths.add(candidate.path)
        if len(chosen) >= max_sources:
            break
    return chosen


def _choose_snippet(candidate: RetrievalCandidate) -> str:
    parts = [
        hit.line
        for hit in candidate.hits
        if _is_content_hit_line(hit.line) and hit.source != "frontmatter"
    ]
    if not parts:
        parts = [candidate.title]
    return _shorten_text("；".join(parts), limit=120)


def _build_title(
    query: str,
    lead_topic: TopicSuggestion | None,
    source_materials: list[ContentSourceMaterial],
) -> str:
    if lead_topic and "步骤" in lead_topic.title:
        return _shorten_text(lead_topic.title, limit=26)
    first = source_materials[0]
    if first.obsidian_layer == "compiled":
        return _shorten_text(f"做{query}，先把这 3 步排对", limit=26)
    if first.obsidian_layer == "note":
        return _shorten_text(f"做{query}，最容易漏掉的其实是这一步", limit=26)
    return _shorten_text(f"做{query}，先把证据和动作对上", limit=26)


def _build_body(
    query: str,
    lead_topic: TopicSuggestion | None,
    source_materials: list[ContentSourceMaterial],
) -> str:
    evidence_bits = [_material_phrase(item) for item in source_materials[:3]]
    while len(evidence_bits) < 3:
        evidence_bits.append("把动作顺序说清")

    opening = f"最近重看「{query}」资料，我发现真正拉开差距的不是多做，而是先把顺序排对。"
    if lead_topic and lead_topic.angle:
        opening = _shorten_text(
            f"最近重看「{query}」资料，我更确定了：{lead_topic.angle}。",
            limit=54,
        )
    middle = (
        f"这条卡片我只保留 3 个动作：先{evidence_bits[0]}，再{evidence_bits[1]}，最后{evidence_bits[2]}。"
    )
    closing = "这样写出来会短，但读者一眼就知道先做什么，不会越写越散。"
    body = f"{opening}\n\n{middle}\n\n{closing}"
    return _shorten_text(body, limit=230, preserve_newlines=True)


def _material_phrase(item: ContentSourceMaterial) -> str:
    snippet = _shorten_text(item.snippet, limit=18)
    snippet = snippet.strip("：:；;，,。. ")
    if not snippet:
        snippet = item.title or item.path
    if snippet.startswith(("先", "再", "把", "用", "看")):
        return snippet
    return f"把{snippet}"


def _is_content_hit_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return False
    if stripped == "---" or stripped.startswith("#"):
        return False
    lower = stripped.lower()
    metadata_prefixes = (
        "source:",
        "title:",
        "obsidian_layer:",
        "layer:",
        "asset_shape:",
        "tags:",
        "canonical_url:",
        "author:",
        "published_at:",
        "fetched_at:",
        "url:",
        "来源:",
        "来源：",
        "作者:",
        "作者：",
        "发布时间:",
        "发布时间：",
        "获取时间:",
        "获取时间：",
        "原链接:",
        "原链接：",
    )
    return not lower.startswith(metadata_prefixes)


def _build_tags(query: str, source_materials: list[ContentSourceMaterial]) -> list[str]:
    seen: set[str] = set()
    tags: list[str] = []
    for raw_tag in [query, *(_extract_tags(source_materials))]:
        normalized = _normalize_tag(raw_tag)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        tags.append(normalized)
        if len(tags) >= 5:
            break
    if len(tags) < 3:
        fallbacks = ["图文卡片", "内容创作", "实操复盘"]
        for fallback in fallbacks:
            if fallback in seen:
                continue
            seen.add(fallback)
            tags.append(fallback)
            if len(tags) >= 5:
                break
    return tags


def _extract_tags(source_materials: list[ContentSourceMaterial]) -> list[str]:
    collected: list[str] = []
    for item in source_materials:
        pieces = re.split(r"[\s,，/]+", item.title)
        collected.extend(piece for piece in pieces if 1 < len(piece) <= 12)
    return collected


def _normalize_tag(text: str) -> str:
    normalized = re.sub(r"[#\[\]\(\)\|]+", "", text).strip()
    normalized = normalized.replace(".md", "")
    return _shorten_text(normalized, limit=12).strip()


def _shorten_text(text: str, *, limit: int, preserve_newlines: bool = False) -> str:
    if not text:
        return ""
    cleaned = text.strip()
    if preserve_newlines:
        cleaned = re.sub(r"[ \t]+", " ", cleaned)
        cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    else:
        cleaned = re.sub(r"\s+", " ", cleaned)
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: max(0, limit - 1)].rstrip() + "…"
