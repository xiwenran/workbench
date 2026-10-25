"""topic_suggest.py — 基于检索底座的只读选题建议。

回答「最近做 X 能写什么」时，只从 note / compiled / published 三层召回证据，
生成带角度、读者、证据来源和简短理由的选题建议。

本模块只读：
- 不写 PersonalWiki
- 不调飞书 API
- 不发布
- 不引入 SQLite / 向量库 / RAG
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from scripts.obsidian_pipeline.retrieve import RetrievalCandidate, retrieve


_ALLOWED_LAYERS = ("compiled", "note", "published")
_LAYER_ORDER = {layer: index for index, layer in enumerate(_ALLOWED_LAYERS)}


@dataclass
class TopicSuggestion:
    """单条选题建议。"""

    title: str
    angle: str
    audience: str
    evidence_sources: list[str] = field(default_factory=list)
    rationale: str = ""

    def to_dict(self) -> dict:
        return {
            "title": self.title,
            "angle": self.angle,
            "audience": self.audience,
            "evidence_sources": self.evidence_sources,
            "rationale": self.rationale,
        }


@dataclass
class TopicSuggestionResult:
    """一次选题建议结果。"""

    query: str
    suggestions: list[TopicSuggestion] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "query": self.query,
            "suggestions": [item.to_dict() for item in self.suggestions],
            "warnings": self.warnings,
        }

    def to_markdown(self) -> str:
        lines = [
            "## 选题建议结果",
            "",
            f"- **主题**: {self.query}",
            f"- **建议数量**: {len(self.suggestions)}",
            "",
        ]
        if not self.suggestions:
            lines.append("未生成可用选题建议。")
        else:
            for index, suggestion in enumerate(self.suggestions, start=1):
                lines.append(f"{index}. **{suggestion.title}**")
                lines.append(f"   - 角度：{suggestion.angle}")
                lines.append(f"   - 读者：{suggestion.audience}")
                lines.append(f"   - 证据来源：{', '.join(suggestion.evidence_sources)}")
                lines.append(f"   - 理由：{suggestion.rationale}")
        if self.warnings:
            lines += ["", "提示：", *[f"- {warning}" for warning in self.warnings]]
        lines += ["", "> 本命令只读：不写文件、不调飞书 API、不发布。"]
        return "\n".join(lines)


def suggest_topics(
    query: str,
    *,
    vault_path: str | Path,
    max_suggestions: int = 3,
    max_sources: int = 3,
    max_candidates: int = 20,
) -> TopicSuggestionResult:
    """基于检索底座生成选题建议。"""

    normalized_query = query.strip()
    if not normalized_query:
        return TopicSuggestionResult(
            query=query,
            suggestions=[],
            warnings=["query 为空。"],
        )

    safe_max_suggestions = max(1, max_suggestions)
    safe_max_sources = max(1, max_sources)
    retrieve_limit = max(max_candidates, safe_max_suggestions * safe_max_sources * 2)
    retrieval = retrieve(
        normalized_query,
        vault_path=vault_path,
        max_candidates=retrieve_limit,
    )
    warnings = list(retrieval.warnings)
    allowed_candidates = [
        candidate for candidate in retrieval.candidates if candidate.obsidian_layer in _ALLOWED_LAYERS
    ]

    if not allowed_candidates:
        if retrieval.candidates:
            warnings.append(
                "命中的候选不在 note / compiled / published 层，按步骤 10 规则不作为证据来源主候选。"
            )
        else:
            warnings.append("未找到 note / compiled / published 候选，返回空建议。")
        return TopicSuggestionResult(
            query=normalized_query,
            suggestions=[],
            warnings=warnings,
        )

    suggestions: list[TopicSuggestion] = []
    used_titles: set[str] = set()
    for seed_index, seed in enumerate(allowed_candidates):
        suggestion = _build_suggestion(
            query=normalized_query,
            seed=seed,
            candidates=allowed_candidates,
            seed_index=seed_index,
            max_sources=safe_max_sources,
        )
        if suggestion is None or not suggestion.evidence_sources:
            continue
        if suggestion.title in used_titles:
            continue
        used_titles.add(suggestion.title)
        suggestions.append(suggestion)
        if len(suggestions) >= safe_max_suggestions:
            break

    if not suggestions:
        warnings.append("检索命中了候选，但未能组织出带证据来源的选题建议。")

    return TopicSuggestionResult(
        query=normalized_query,
        suggestions=suggestions,
        warnings=warnings,
    )


def _build_suggestion(
    *,
    query: str,
    seed: RetrievalCandidate,
    candidates: list[RetrievalCandidate],
    seed_index: int,
    max_sources: int,
) -> TopicSuggestion | None:
    title_hint = seed.title or Path(seed.path).stem
    evidence_candidates = _collect_evidence_candidates(
        candidates=candidates,
        seed_index=seed_index,
        max_sources=max_sources,
    )
    evidence_sources = [candidate.path for candidate in evidence_candidates]
    if not evidence_sources:
        return None

    layer = seed.obsidian_layer
    if layer == "compiled":
        return TopicSuggestion(
            title=f"{query}：把「{title_hint}」拆成一套可执行步骤",
            angle="从已沉淀的方法论里抽出可直接照做的动作清单",
            audience="已经在做这件事，想把零散经验固化成稳定动作的人",
            evidence_sources=evidence_sources,
            rationale="优先命中了 compiled 层，说明库里已有较成熟的方法论，适合做教程型选题。",
        )
    if layer == "published":
        return TopicSuggestion(
            title=f"{query}：围绕「{title_hint}」补一篇续篇或升级版",
            angle="从已发布内容继续往下讲，补充上次没展开的部分",
            audience="已经看过你上一条内容，想继续深入的人",
            evidence_sources=evidence_sources,
            rationale="命中了 published 层，说明这个主题已有公开表达，适合做续篇、更新版或补充版。",
        )
    return TopicSuggestion(
        title=f"{query}：从「{title_hint}」延展一张实操避坑卡",
        angle="把最近资料和案例提炼成一个具体问题的实操提醒",
        audience="刚准备上手，想先避坑的人",
        evidence_sources=evidence_sources,
        rationale="命中了 note 层，说明最近有新资料或新案例，适合写成问题导向的实操选题。",
    )


def _collect_evidence_candidates(
    *,
    candidates: list[RetrievalCandidate],
    seed_index: int,
    max_sources: int,
) -> list[RetrievalCandidate]:
    evidence: list[RetrievalCandidate] = []
    seen_paths: set[str] = set()
    preferred_order = [candidates[seed_index]]
    preferred_order.extend(candidates[:seed_index])
    preferred_order.extend(candidates[seed_index + 1 :])

    for layer in _ALLOWED_LAYERS:
        for candidate in preferred_order:
            if candidate.obsidian_layer != layer:
                continue
            if candidate.path in seen_paths:
                continue
            evidence.append(candidate)
            seen_paths.add(candidate.path)
            break
        if len(evidence) >= max_sources:
            return evidence[:max_sources]

    for candidate in preferred_order:
        if candidate.path in seen_paths:
            continue
        evidence.append(candidate)
        seen_paths.add(candidate.path)
        if len(evidence) >= max_sources:
            break

    return sorted(
        evidence[:max_sources],
        key=lambda item: (_LAYER_ORDER.get(item.obsidian_layer, 999), -item.score, item.path),
    )
