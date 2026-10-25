"""mvp_recall.py — 步骤 17 MVP 召回验收。

本模块只做验收编排：
- 复用步骤 8 的只读检索底座；
- 复用步骤 11 的统一图文卡片短文案；
- 机验 raw 层至少 2 条事实依据可回指。

不写 PersonalWiki，不自动发布，不调飞书 API，不引入 SQLite / 向量库 / RAG。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from scripts.obsidian_pipeline.content_draft import ContentDraftResult, generate_content_draft
from scripts.obsidian_pipeline.retrieve import RetrievalCandidate, RetrievalHit, retrieve


_RECALL_LAYERS = {"raw", "note", "compiled"}


@dataclass(frozen=True)
class RawFactEvidence:
    """raw 层事实依据。"""

    path: str
    title: str
    line_number: int
    snippet: str

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "title": self.title,
            "line_number": self.line_number,
            "snippet": self.snippet,
        }


@dataclass
class MvpRecallResult:
    """步骤 17 的可机验结果。"""

    query: str
    found_layers: list[str]
    draft: ContentDraftResult
    raw_fact_evidence: list[RawFactEvidence]
    passed: bool
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "query": self.query,
            "found_layers": list(self.found_layers),
            "draft": self.draft.to_dict(),
            "raw_fact_evidence": [item.to_dict() for item in self.raw_fact_evidence],
            "passed": self.passed,
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        lines = [
            "## MVP 召回验收",
            "",
            f"- **自然语言请求**: {self.query}",
            f"- **验收结论**: {'通过' if self.passed else '未通过'}",
            f"- **召回层级**: {', '.join(self.found_layers) if self.found_layers else '（无）'}",
            f"- **raw 事实依据数**: {len(self.raw_fact_evidence)}",
            "",
            "### 生成草稿",
            "",
            self.draft.to_markdown(),
            "",
            "### raw 层事实依据",
        ]
        if not self.raw_fact_evidence:
            lines.append("未找到可回指 raw 层事实依据。")
        else:
            for index, item in enumerate(self.raw_fact_evidence, start=1):
                title = item.title or item.path
                lines.append(f"{index}. [[{item.path}|{title}]]:{item.line_number}")
                lines.append(f"   - {item.snippet}")

        if self.warnings:
            lines += ["", "### 验收提示", *[f"- {warning}" for warning in self.warnings]]
        lines += [
            "",
            "> 本验收只读：不写库、不发布、不调飞书 API；草稿仍是一份图文卡片短文案，同步小红书与微信小绿书。",
        ]
        return "\n".join(lines)


def run_mvp_recall_check(
    query: str,
    *,
    vault_path: str | Path,
    max_sources: int = 5,
    max_candidates: int = 30,
    min_raw_facts: int = 2,
) -> MvpRecallResult:
    """运行步骤 17 的 MVP 召回验收。"""

    normalized_query = query.strip()
    if not normalized_query:
        draft = generate_content_draft("", vault_path=vault_path)
        return MvpRecallResult(
            query=query,
            found_layers=[],
            draft=draft,
            raw_fact_evidence=[],
            passed=False,
            warnings=["query 为空。"],
        )

    safe_min_raw_facts = max(1, min_raw_facts)
    safe_max_candidates = max(max_candidates, safe_min_raw_facts * 2, max_sources * 2)
    # max_hits_per_file 需要额外余量：fulltext 命中会先捡到 title:/tags:/# 等
    # 元数据行（这些行会被 _is_fact_hit 过滤），真正的正文事实行排在后面。
    # 给每条需要的 raw 事实多留 4 个 slot 的余量，保证正文行有机会进入 hits。
    retrieval = retrieve(
        normalized_query,
        vault_path=vault_path,
        max_candidates=safe_max_candidates,
        max_hits_per_file=max(8, safe_min_raw_facts * 4),
    )
    draft = generate_content_draft(
        normalized_query,
        vault_path=vault_path,
        max_sources=max(max_sources, safe_min_raw_facts),
        max_candidates=safe_max_candidates,
    )

    found_layers = _found_recall_layers(retrieval.candidates)
    raw_fact_evidence = _collect_raw_fact_evidence(
        retrieval.candidates,
        vault_path=vault_path,
        limit=max(safe_min_raw_facts, 5),
    )
    warnings = list(retrieval.warnings)
    warnings.extend(item for item in draft.warnings if item not in warnings)

    # 验证草稿确实回指了主题相关 raw 事实：
    # draft.source_materials 中 layer==raw 的条目必须有正文事实摘要，
    # 且该摘要要与同路径 raw_fact_evidence 的主题相关事实行有文本重叠。
    draft_links_raw = _draft_links_raw_facts(
        draft.source_materials, raw_fact_evidence, min_links=safe_min_raw_facts
    )

    if not found_layers:
        warnings.append("未召回 raw / note / compiled 任一层。")
    if not draft.title or not draft.body:
        warnings.append("未生成可继续打磨的草稿。")
    if len(raw_fact_evidence) < safe_min_raw_facts:
        warnings.append(f"raw 层事实依据不足 {safe_min_raw_facts} 条。")
    if raw_fact_evidence and not draft_links_raw:
        warnings.append("草稿来源材料未回指 raw 层事实依据。")

    passed = (
        bool(found_layers)
        and bool(draft.title and draft.body)
        and len(raw_fact_evidence) >= safe_min_raw_facts
        and draft_links_raw
    )
    return MvpRecallResult(
        query=normalized_query,
        found_layers=found_layers,
        draft=draft,
        raw_fact_evidence=raw_fact_evidence,
        passed=passed,
        warnings=warnings,
    )


def _found_recall_layers(candidates: list[RetrievalCandidate]) -> list[str]:
    found = {
        candidate.obsidian_layer
        for candidate in candidates
        if candidate.obsidian_layer in _RECALL_LAYERS
    }
    return [layer for layer in ["raw", "note", "compiled"] if layer in found]


def _collect_raw_fact_evidence(
    candidates: list[RetrievalCandidate],
    *,
    vault_path: str | Path,
    limit: int,
) -> list[RawFactEvidence]:
    evidence: list[RawFactEvidence] = []
    seen: set[tuple[str, int, str]] = set()
    vault = Path(vault_path).expanduser().resolve()
    for candidate in candidates:
        if candidate.obsidian_layer != "raw":
            continue
        for line_number, snippet in _iter_raw_fact_lines(candidate, vault=vault):
            key = (candidate.path, line_number, snippet)
            if key in seen:
                continue
            seen.add(key)
            evidence.append(
                RawFactEvidence(
                    path=candidate.path,
                    title=candidate.title or Path(candidate.path).stem,
                    line_number=line_number,
                    snippet=snippet,
                )
            )
            if len(evidence) >= limit:
                return evidence
    return evidence


def _is_fact_hit(hit: RetrievalHit) -> bool:
    if hit.source == "frontmatter":
        return False
    return _is_fact_line(hit.line)


def _iter_raw_fact_lines(
    candidate: RetrievalCandidate,
    *,
    vault: Path,
) -> list[tuple[int, str]]:
    """只返回来自 candidate.hits 且通过 _is_fact_hit 的行。

    不遍历全文补充非元数据行：全文补充会把与 query 无关的正文行
    当作主题相关事实依据，造成假阳性。若需要更多命中行，应提高
    retrieve() 的 max_hits_per_file 参数。
    """
    facts: list[tuple[int, str]] = []
    for hit in candidate.hits:
        if not _is_fact_hit(hit):
            continue
        facts.append((hit.line_number, hit.line))
    return facts


def _draft_links_raw_facts(
    source_materials: list,
    raw_fact_evidence: list[RawFactEvidence],
    *,
    min_links: int,
) -> bool:
    """验证草稿 source_materials 是否真正回指 raw 事实内容。"""
    if not raw_fact_evidence:
        return False

    facts_by_path: dict[str, list[str]] = {}
    for ev in raw_fact_evidence:
        facts_by_path.setdefault(ev.path, []).append(ev.snippet)

    link_count = 0
    seen_paths: set[str] = set()
    for mat in source_materials:
        if mat.obsidian_layer != "raw":
            continue
        if mat.path in seen_paths:
            continue
        link_count += _source_material_fact_match_count(
            mat.snippet,
            facts_by_path.get(mat.path, []),
        )
        if link_count:
            seen_paths.add(mat.path)

    return link_count >= min_links


def _source_material_fact_match_count(snippet: str, facts: list[str]) -> int:
    normalized_snippet = _normalize_fact_text(snippet)
    if len(normalized_snippet) < 4:
        return 0
    count = 0
    for fact in facts:
        normalized_fact = _normalize_fact_text(fact)
        if len(normalized_fact) < 4:
            continue
        if normalized_snippet in normalized_fact or normalized_fact in normalized_snippet:
            count += 1
            continue
        if _longest_common_substring_length(normalized_snippet, normalized_fact) >= 8:
            count += 1
    return count


def _normalize_fact_text(text: str) -> str:
    return "".join(ch for ch in text.strip() if ch.isalnum() or "\u4e00" <= ch <= "\u9fff").lower()


def _longest_common_substring_length(left: str, right: str) -> int:
    if not left or not right:
        return 0
    prev = [0] * (len(right) + 1)
    best = 0
    for left_ch in left:
        curr = [0] * (len(right) + 1)
        for index, right_ch in enumerate(right, start=1):
            if left_ch == right_ch:
                curr[index] = prev[index - 1] + 1
                if curr[index] > best:
                    best = curr[index]
        prev = curr
    return best


def _is_fact_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return False
    if stripped == "---" or stripped.startswith("#"):
        return False
    lowered = stripped.lower()
    metadata_prefixes = (
        "source:",
        "title:",
        "obsidian_layer:",
        "layer:",
        "asset_shape:",
        "tags:",
        "canonical_url:",
    )
    return not lowered.startswith(metadata_prefixes)
