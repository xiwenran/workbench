"""course_outline.py — 步骤 14 教程课程流。

回答「基于我的 Obsidian 做 AI 培训课程」时，只从以下两类材料召回并组织课程大纲：
1. compiled：认知/经验性、认知/哲科性、规范、方案/工程项目、方案/内容产品，
   或 frontmatter 显式标注 `obsidian_layer=compiled`
2. 项目经验 / SOP：项目/**/changelog、项目踩坑、操作/学习、操作/工作，
   或 `asset_shape` 含 `sop/changelog/experience`

本模块只读：
- 不写 PersonalWiki
- 不改 compiled 正文
- 不调飞书 API
- 不自动发布
- 不引入 SQLite / 向量库 / RAG
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from scripts.obsidian_pipeline.retrieve import RetrievalCandidate, retrieve


_COMPILED_ROOTS = {
    ("认知", "经验性"),
    ("认知", "哲科性"),
    ("规范",),
    ("方案", "工程项目"),
    ("方案", "内容产品"),
}
_PROJECT_ROOTS = {
    ("项目踩坑",),
    ("操作", "学习"),
    ("操作", "工作"),
}
_TYPE_ORDER = {"compiled": 0, "project_experience": 1}
_PROJECT_SHAPE_KEYWORDS = ("sop", "changelog", "experience")


@dataclass
class CourseOutlineEvidence:
    """课程模块引用的证据。"""

    path: str
    title: str
    snippet: str
    source_type: str

    def to_dict(self) -> dict[str, str]:
        return {
            "path": self.path,
            "title": self.title,
            "snippet": self.snippet,
            "source_type": self.source_type,
        }


@dataclass
class CourseModule:
    """课程模块。"""

    title: str
    angle: str
    learning_goal: str
    evidence_items: list[CourseOutlineEvidence] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "title": self.title,
            "angle": self.angle,
            "learning_goal": self.learning_goal,
            "evidence_items": [item.to_dict() for item in self.evidence_items],
        }


@dataclass
class CourseOutlineResult:
    """教程课程流输出。"""

    query: str
    course_title: str
    audience: str
    modules: list[CourseModule] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "query": self.query,
            "course_title": self.course_title,
            "audience": self.audience,
            "modules": [module.to_dict() for module in self.modules],
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        lines = [
            "## 课程大纲结果",
            "",
            f"- **主题**: {self.query}",
            f"- **课程标题**: {self.course_title or '（未生成）'}",
            f"- **适合对象**: {self.audience or '（未生成）'}",
            f"- **模块数量**: {len(self.modules)}",
            "",
            "### 课程模块",
        ]
        if not self.modules:
            lines.append("未生成可用课程模块。")
        else:
            for index, module in enumerate(self.modules, start=1):
                lines.append(f"{index}. **{module.title}**")
                lines.append(f"   - 角度：{module.angle}")
                lines.append(f"   - 学习目标：{module.learning_goal}")
                for evidence in module.evidence_items:
                    lines.append(f"   - 证据路径：{evidence.path}")
                    lines.append(f"   - 证据片段：{evidence.snippet}")
        if self.warnings:
            lines += ["", "提示：", *[f"- {warning}" for warning in self.warnings]]
        lines += [
            "",
            "> 本命令只读：不写 PersonalWiki、不改 compiled 正文、不调飞书 API、不自动发布。",
        ]
        return "\n".join(lines)


def generate_course_outline(
    query: str,
    *,
    vault_path: str | Path,
    max_items: int = 4,
    max_candidates: int = 20,
) -> CourseOutlineResult:
    """基于 compiled / 项目经验 / SOP 生成课程大纲。"""

    normalized_query = query.strip()
    if not normalized_query:
        return CourseOutlineResult(
            query=query,
            course_title="",
            audience="",
            warnings=["query 为空。"],
        )

    safe_max_items = max(1, max_items)
    retrieval = retrieve(
        normalized_query,
        vault_path=vault_path,
        max_candidates=max(max_candidates, safe_max_items * 3),
    )
    warnings = list(retrieval.warnings)
    eligible = _filter_candidates(retrieval.candidates)

    if not eligible:
        warnings.append(
            "未找到 compiled / 项目经验 / SOP 候选；raw/published/topic 与普通 note 已按规则过滤。"
        )
        return CourseOutlineResult(
            query=normalized_query,
            course_title=f"基于 Obsidian 的《{normalized_query}》课程大纲",
            audience="想把已有沉淀整理成培训课的人",
            warnings=warnings,
        )

    modules: list[CourseModule] = []
    seen_paths: set[str] = set()
    for candidate, source_type in eligible:
        if candidate.path in seen_paths:
            continue
        module = _build_module(
            query=normalized_query,
            candidate=candidate,
            source_type=source_type,
            all_candidates=eligible,
        )
        if not module.evidence_items:
            continue
        modules.append(module)
        seen_paths.add(candidate.path)
        if len(modules) >= safe_max_items:
            break

    if not modules:
        warnings.append("检索命中了候选，但未能组织出带证据回指的课程模块。")

    return CourseOutlineResult(
        query=normalized_query,
        course_title=_build_course_title(normalized_query, modules),
        audience=_build_audience(modules),
        modules=modules,
        warnings=warnings,
    )


def _filter_candidates(
    candidates: list[RetrievalCandidate],
) -> list[tuple[RetrievalCandidate, str]]:
    allowed: list[tuple[RetrievalCandidate, str]] = []
    for candidate in candidates:
        source_type = _classify_candidate(candidate)
        if source_type is None:
            continue
        allowed.append((candidate, source_type))
    return sorted(
        allowed,
        key=lambda item: (
            _TYPE_ORDER.get(item[1], 99),
            -item[0].score,
            item[0].path,
        ),
    )


def _classify_candidate(candidate: RetrievalCandidate) -> str | None:
    layer = (candidate.obsidian_layer or "").strip().lower()
    if layer in {"raw", "published", "topic"}:
        return None

    parts = Path(candidate.path).parts
    if layer == "compiled" or _matches_prefix(parts, _COMPILED_ROOTS):
        return "compiled"

    asset_shape = (candidate.asset_shape or "").strip().lower()
    if _is_project_experience_or_sop(parts, asset_shape):
        return "project_experience"

    return None


def _matches_prefix(parts: tuple[str, ...], prefixes: set[tuple[str, ...]]) -> bool:
    return any(parts[: len(prefix)] == prefix for prefix in prefixes)


def _is_project_experience_or_sop(parts: tuple[str, ...], asset_shape: str) -> bool:
    lower_parts = {part.lower() for part in parts}
    if parts and parts[0] == "项目" and "changelog" in lower_parts:
        return True
    if _matches_prefix(parts, _PROJECT_ROOTS):
        return True
    return any(keyword in asset_shape for keyword in _PROJECT_SHAPE_KEYWORDS)


def _build_module(
    *,
    query: str,
    candidate: RetrievalCandidate,
    source_type: str,
    all_candidates: list[tuple[RetrievalCandidate, str]],
) -> CourseModule:
    title_hint = candidate.title or Path(candidate.path).stem
    evidence_items = _collect_evidence_items(candidate, source_type, all_candidates)
    if source_type == "compiled":
        return CourseModule(
            title=f"{title_hint}：课程主线与方法框架",
            angle=f"把「{query}」拆成可以讲清楚的主线、原则和动作顺序。",
            learning_goal="学完后能说清这门课为什么这样排，以及每一段要解决什么问题。",
            evidence_items=evidence_items,
        )
    return CourseModule(
        title=f"{title_hint}：项目复盘与落地演练",
        angle=f"把「{query}」放回真实项目现场，讲清楚怎么落地、哪里最容易踩坑。",
        learning_goal="学完后能拿项目案例做演练，并把 SOP 和复盘要点讲成可照做动作。",
        evidence_items=evidence_items,
    )


def _collect_evidence_items(
    seed: RetrievalCandidate,
    seed_type: str,
    candidates: list[tuple[RetrievalCandidate, str]],
) -> list[CourseOutlineEvidence]:
    evidence: list[CourseOutlineEvidence] = []
    seen_paths: set[str] = set()
    ordered = [(seed, seed_type)]
    ordered.extend(item for item in candidates if item[0].path != seed.path)

    for candidate, source_type in ordered:
        if candidate.path in seen_paths:
            continue
        if source_type != seed_type and evidence:
            if seed_type == "compiled":
                if source_type != "project_experience":
                    continue
            else:
                if source_type != "compiled":
                    continue
        evidence.append(
            CourseOutlineEvidence(
                path=candidate.path,
                title=candidate.title or Path(candidate.path).stem,
                snippet=_choose_snippet(candidate),
                source_type=source_type,
            )
        )
        seen_paths.add(candidate.path)
        if len(evidence) >= 2:
            break

    return evidence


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


def _build_course_title(query: str, modules: list[CourseModule]) -> str:
    if not modules:
        return f"基于 Obsidian 的《{query}》课程大纲"
    return f"基于你的 Obsidian：{query} 培训课程大纲"


def _build_audience(modules: list[CourseModule]) -> str:
    has_project_module = any(
        any(item.source_type == "project_experience" for item in module.evidence_items)
        for module in modules
    )
    if has_project_module:
        return "已经在做 AI 项目、准备做内部培训或团队分享，想把经验讲成课程的人"
    return "已经积累了一批方法论，想整理成系统培训课的人"
