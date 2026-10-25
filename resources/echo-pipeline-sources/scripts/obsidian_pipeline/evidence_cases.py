"""evidence_cases.py — 步骤 13 证据案例流。

回答「这个观点有什么案例」时，只从 raw / note / 项目 changelog 三类材料里
召回可追溯案例，不写 PersonalWiki、不改正文、不调飞书 API。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from scripts.obsidian_pipeline.retrieve import RetrievalCandidate, retrieve


_CASE_TYPE_ORDER = {"raw": 0, "project_changelog": 1, "note": 2}
_NOTE_ROOTS = {"资料页", "想法库", "操作", "决策", "项目踩坑"}
_RAW_ROOTS = {"来源资料", "收件箱"}
_CASE_KEYWORDS = ("案例", "复盘", "问题", "踩坑", "修复", "落地", "经验")


@dataclass
class EvidenceCase:
    """单条证据案例。"""

    path: str
    title: str
    layer: str
    case_type: str
    snippet: str
    relevance_reason: str
    source_url: str = ""

    def to_dict(self) -> dict[str, str]:
        return {
            "path": self.path,
            "title": self.title,
            "layer": self.layer,
            "case_type": self.case_type,
            "snippet": self.snippet,
            "relevance_reason": self.relevance_reason,
            "source_url": self.source_url,
        }


@dataclass
class EvidenceCaseResult:
    """步骤 13 的证据案例结果。"""

    query: str
    cases: list[EvidenceCase] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "query": self.query,
            "cases": [case.to_dict() for case in self.cases],
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        lines = [
            "## 证据案例结果",
            "",
            f"- **观点 / 关键词**: {self.query}",
            f"- **案例数量**: {len(self.cases)}",
            "",
        ]
        if not self.cases:
            lines.append("未找到可用案例。")
        else:
            for index, case in enumerate(self.cases, start=1):
                title = case.title or case.path
                lines.append(f"{index}. [[{case.path}|{title}]]")
                lines.append(f"   - 类型：{case.case_type}")
                lines.append(f"   - 层级：{case.layer}")
                lines.append(f"   - 片段：{case.snippet}")
                lines.append(f"   - 理由：{case.relevance_reason}")
                lines.append(f"   - 来源链接：{case.source_url or '（无）'}")
        if self.warnings:
            lines += ["", "提示：", *[f"- {warning}" for warning in self.warnings]]
        lines += ["", "> 本命令只读：不写文件、不改 compiled/published 正文、不调飞书 API。"]
        return "\n".join(lines)


def find_evidence_cases(
    query: str,
    *,
    vault_path: str | Path,
    max_cases: int = 5,
    max_candidates: int = 30,
) -> EvidenceCaseResult:
    """只读召回 raw / note / 项目 changelog 三类证据案例。"""

    normalized_query = query.strip()
    if not normalized_query:
        return EvidenceCaseResult(query=query, cases=[], warnings=["query 为空。"])

    safe_max_cases = max(1, max_cases)
    retrieval = retrieve(
        normalized_query,
        vault_path=vault_path,
        max_candidates=max(max_candidates, safe_max_cases * 3),
    )

    ranked_cases: list[tuple[tuple[int, int, int, str], EvidenceCase]] = []
    for candidate in retrieval.candidates:
        case_type = _classify_case_type(candidate)
        if case_type is None:
            continue
        ranked_cases.append((_case_sort_key(candidate, case_type), _to_case(candidate, case_type)))

    cases = [case for _, case in sorted(ranked_cases, key=lambda item: item[0])[:safe_max_cases]]
    warnings = list(retrieval.warnings)
    if not cases:
        warnings.append("未命中 raw / note / 项目 changelog 案例。")
    return EvidenceCaseResult(query=normalized_query, cases=cases, warnings=warnings)


def _classify_case_type(candidate: RetrievalCandidate) -> str | None:
    parts = Path(candidate.path).parts
    lower_parts = {part.lower() for part in parts}
    layer = (candidate.obsidian_layer or "").strip().lower()
    asset_shape = (candidate.asset_shape or "").strip().lower()

    if parts and parts[0] == "项目" and ("changelog" in lower_parts or asset_shape == "changelog"):
        return "project_changelog"
    if layer == "raw" or (parts and parts[0] in _RAW_ROOTS):
        return "raw"
    if layer in {"compiled", "published", "topic"}:
        return None
    if layer == "note":
        return "note"
    if parts and parts[0] in _NOTE_ROOTS:
        return "note"
    return None


def _to_case(candidate: RetrievalCandidate, case_type: str) -> EvidenceCase:
    snippet = _choose_snippet(candidate)
    matched_by = " + ".join(candidate.matched_by) or "全文命中"
    layer = case_type
    reason_parts = [
        f"命中 {case_type} 案例",
        f"路径 {candidate.path}",
        f"命中方式 {matched_by}",
    ]
    if _looks_like_case(candidate):
        reason_parts.append("文本里出现案例/复盘类信号")
    return EvidenceCase(
        path=candidate.path,
        title=candidate.title or Path(candidate.path).stem,
        layer=layer,
        case_type=case_type,
        snippet=snippet,
        relevance_reason="；".join(reason_parts),
        source_url=candidate.canonical_url or "",
    )


def _case_sort_key(candidate: RetrievalCandidate, case_type: str) -> tuple[int, int, int, str]:
    return (
        _CASE_TYPE_ORDER.get(case_type, 99),
        -_case_bonus(candidate),
        -candidate.score,
        candidate.path,
    )


def _case_bonus(candidate: RetrievalCandidate) -> int:
    bonus = 0
    if _looks_like_case(candidate):
        bonus += 2
    if any(hit.source == "index" for hit in candidate.hits):
        bonus += 1
    if candidate.canonical_url:
        bonus += 1
    return bonus


def _looks_like_case(candidate: RetrievalCandidate) -> bool:
    haystack = " ".join(
        [
            candidate.title,
            candidate.path,
            *[hit.line for hit in candidate.hits],
        ]
    )
    return any(keyword in haystack for keyword in _CASE_KEYWORDS)


def _choose_snippet(candidate: RetrievalCandidate) -> str:
    for hit in candidate.hits:
        if hit.source == "frontmatter":
            continue
        snippet = " ".join(hit.line.strip().split())
        if snippet:
            return snippet
    for hit in candidate.hits:
        snippet = " ".join(hit.line.strip().split())
        if snippet:
            return snippet
    return candidate.title or Path(candidate.path).stem
