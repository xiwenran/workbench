"""retrieve.py — Obsidian 只读检索底座。

基于三类可解释信号召回材料：
1. 索引页中的 wikilink 行；
2. Markdown frontmatter（title / layer / asset_shape / tags / canonical_url）；
3. ripgrep 全文命中片段（rg 不可用时降级为 Python 只读扫描）。

本模块不写 PersonalWiki，不引入 SQLite、向量库或 RAG。
"""

from __future__ import annotations

import re
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Sequence

from scripts.obsidian_relations.index_update import INDEX_PAGES


_SKIP_DIRS = {".git", ".obsidian", "_templates"}

# 极小中文虚词停用集——只收纯虚词/查询套话，绝不收实义词
# 「案例/内容/方法/写作/技巧/选题/工作/知识/检索/复盘」等实义词绝对不在此处
_STOPWORDS_ZH: frozenset[str] = frozenset({
    "关于", "我想", "想写", "这个", "那个", "可以", "就是", "然后",
    "因为", "所以", "但是", "一篇", "一个", "一种", "怎么", "什么",
    "如何", "时候", "已经", "还是", "或者", "而且", "不过", "这样", "那样",
    "的内", "作的",
})
_LAYER_PRIORITY = {
    "compiled": 5,
    "note": 4,
    "topic": 3,
    "published": 2,
    "raw": 1,
}


@dataclass(frozen=True)
class RetrievalHit:
    """单条命中片段。"""

    source: str
    line_number: int
    line: str


@dataclass
class RetrievalCandidate:
    """召回候选条目。"""

    path: str
    title: str = ""
    obsidian_layer: str = ""
    asset_shape: str = ""
    status: str = ""
    canonical_url: str = ""
    tags: list[str] = field(default_factory=list)
    score: int = 0
    matched_by: list[str] = field(default_factory=list)
    hits: list[RetrievalHit] = field(default_factory=list)


@dataclass
class RetrievalResult:
    """一次检索结果。"""

    query: str
    candidates: list[RetrievalCandidate]
    warnings: list[str] = field(default_factory=list)

    def to_markdown(self) -> str:
        if not self.candidates:
            lines = [f"## 检索结果：{self.query}", "", "未找到候选材料。"]
            if self.warnings:
                lines += ["", *[f"- {warning}" for warning in self.warnings]]
            return "\n".join(lines)

        lines = [
            f"## 检索结果：{self.query}",
            "",
            f"候选数量：{len(self.candidates)}",
            "",
        ]
        for index, candidate in enumerate(self.candidates, start=1):
            title = candidate.title or candidate.path
            lines.append(f"{index}. [[{candidate.path}|{title}]]  score={candidate.score}")
            if candidate.obsidian_layer or candidate.asset_shape:
                lines.append(
                    f"   - layer={candidate.obsidian_layer or '-'} "
                    f"asset_shape={candidate.asset_shape or '-'}"
                )
            if candidate.status:
                lines.append(f"   - status={candidate.status}")
            lines.append(f"   - matched_by={', '.join(candidate.matched_by)}")
            for hit in candidate.hits[:3]:
                lines.append(f"   - {hit.source}:{hit.line_number} {hit.line}")
            lines.append("")
        if self.warnings:
            lines += ["提示：", *[f"- {warning}" for warning in self.warnings]]
        return "\n".join(lines).rstrip()


def retrieve(
    query: str,
    *,
    vault_path: str | Path,
    max_candidates: int = 20,
    max_files: int = 2000,
    max_hits_per_file: int = 3,
    layers: Sequence[str] | None = None,
    asset_shapes: Sequence[str] | None = None,
    statuses: Sequence[str] | None = None,
) -> RetrievalResult:
    """从 Obsidian vault 只读召回候选材料。"""

    normalized_query = query.strip()
    if not normalized_query:
        return RetrievalResult(query=query, candidates=[], warnings=["query 为空。"])

    vault = Path(vault_path).expanduser().resolve()
    if not vault.exists():
        return RetrievalResult(
            query=query,
            candidates=[],
            warnings=[f"vault 不存在：{vault}"],
        )

    terms = _query_terms(normalized_query)
    candidates: dict[str, RetrievalCandidate] = {}
    md_files = _iter_markdown_files(vault, max_files=max_files)

    _collect_frontmatter_matches(candidates, vault, md_files, terms)
    _collect_index_matches(candidates, vault, terms)
    _collect_fulltext_matches(candidates, vault, terms, max_hits_per_file=max_hits_per_file)

    filtered = _filter_candidates(
        candidates.values(),
        layers=layers,
        asset_shapes=asset_shapes,
        statuses=statuses,
    )
    ranked = sorted(
        filtered,
        key=lambda item: (
            -item.score,
            -_LAYER_PRIORITY.get(item.obsidian_layer, 0),
            item.path,
        ),
    )[:max_candidates]
    return RetrievalResult(query=normalized_query, candidates=ranked)


def _filter_candidates(
    candidates,
    *,
    layers: Sequence[str] | None,
    asset_shapes: Sequence[str] | None,
    statuses: Sequence[str] | None,
) -> list[RetrievalCandidate]:
    wanted_layers = _normalize_filter(layers)
    wanted_shapes = _normalize_filter(asset_shapes)
    wanted_statuses = _normalize_filter(statuses)
    result: list[RetrievalCandidate] = []
    for candidate in candidates:
        if wanted_layers and candidate.obsidian_layer.lower() not in wanted_layers:
            continue
        if wanted_shapes and candidate.asset_shape.lower() not in wanted_shapes:
            continue
        if wanted_statuses and candidate.status.lower() not in wanted_statuses:
            continue
        result.append(candidate)
    return result


def _normalize_filter(values: Sequence[str] | None) -> set[str]:
    normalized: set[str] = set()
    for value in values or []:
        for part in str(value).split(","):
            item = part.strip().lower()
            if item:
                normalized.add(item)
    return normalized


def _query_terms(query: str) -> list[str]:
    """Return deduplicated search terms from query.

    Splits ASCII words and Chinese bigrams so natural-language queries can
    recall topic-relevant lines even when the query string does not appear
    verbatim in the document.

    中文段 bigram 全切（阈值 ≥2）：长度≥2 的连续汉字段均拆成 bigram，
    长度==1 保留单字。从结果中过滤 _STOPWORDS_ZH 里的双字虚词 bigram。
    """
    terms = [query]
    # ASCII / numeric tokens
    terms += re.findall(r"[A-Za-z0-9.-]{2,}", query)
    # Chinese bigrams: extract continuous Chinese character runs, then bigram-split.
    # Threshold lowered to ≥2 (full bigram expansion) for better recall.
    for seg in re.findall(r"[一-鿿]+", query):
        if len(seg) >= 2:
            bigrams = [seg[i:i+2] for i in range(len(seg) - 1)]
            # Filter stopword bigrams; keep single chars from length-2 segments intact
            terms += [b for b in bigrams if b not in _STOPWORDS_ZH]
            # Also keep the whole segment as a term for exact-phrase matching
            terms.append(seg)
        else:
            # Single Chinese character — keep as-is
            terms.append(seg)
    # deduplicate, lowercase, drop empty
    result, seen = [], set()
    for t in terms:
        n = t.strip().lower()
        if n and n not in seen:
            seen.add(n)
            result.append(n)
    return result


def _iter_markdown_files(vault: Path, *, max_files: int) -> list[Path]:
    files: list[Path] = []
    for path in vault.rglob("*.md"):
        if any(part in _SKIP_DIRS for part in path.relative_to(vault).parts):
            continue
        files.append(path)
        if len(files) >= max_files:
            break
    return files


def _collect_frontmatter_matches(
    candidates: dict[str, RetrievalCandidate],
    vault: Path,
    md_files: list[Path],
    terms: list[str],
) -> None:
    for path in md_files:
        try:
            content = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        frontmatter = _parse_frontmatter(content)
        rel = _relative(vault, path)
        candidate = _candidate_for(candidates, rel, frontmatter)
        haystack = " ".join(
            [
                candidate.title,
                candidate.obsidian_layer,
                candidate.asset_shape,
                candidate.canonical_url,
                " ".join(candidate.tags),
            ]
        ).lower()
        matched = [term for term in terms if term in haystack]
        if not matched:
            continue
        _mark(candidate, "frontmatter", score=40 + len(matched) * 5)
        candidate.hits.append(
            RetrievalHit(
                source="frontmatter",
                line_number=1,
                line=_crop(" / ".join([candidate.title, *candidate.tags, candidate.canonical_url])),
            )
        )


def _collect_index_matches(
    candidates: dict[str, RetrievalCandidate],
    vault: Path,
    terms: list[str],
) -> None:
    index_pages = {Path(value) for value in INDEX_PAGES.values()}
    for index_page in sorted(index_pages):
        path = vault / index_page
        if not path.exists():
            continue
        try:
            lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
        except OSError:
            continue
        for line_number, line in enumerate(lines, start=1):
            lower = line.lower()
            if not any(term in lower for term in terms):
                continue
            for target in _wikilinks(line):
                target_path = _normalize_wikilink_target(target)
                target_file = vault / target_path
                frontmatter = {}
                if target_file.exists():
                    try:
                        frontmatter = _parse_frontmatter(
                            target_file.read_text(encoding="utf-8", errors="ignore")
                        )
                    except OSError:
                        frontmatter = {}
                candidate = _candidate_for(candidates, target_path.as_posix(), frontmatter)
                _mark(candidate, "index", score=30)
                candidate.hits.append(
                    RetrievalHit(source="index", line_number=line_number, line=_crop(line))
                )


def _collect_fulltext_matches(
    candidates: dict[str, RetrievalCandidate],
    vault: Path,
    terms: list[str],
    *,
    max_hits_per_file: int,
) -> None:
    hits = _ripgrep_hits(vault, terms)
    source = "ripgrep"
    if not hits:
        hits = _python_fulltext_hits(vault, terms)
        source = "fulltext"
    per_file: dict[str, int] = {}
    for rel, line_number, line in hits:
        count = per_file.get(rel, 0)
        if count >= max_hits_per_file:
            continue
        per_file[rel] = count + 1
        candidate = _candidate_for(candidates, rel, _frontmatter_for_file(vault / rel))
        _mark(candidate, source, score=10)
        candidate.hits.append(
            RetrievalHit(source=source, line_number=line_number, line=_crop(line))
        )


def _ripgrep_hits(vault: Path, terms: list[str]) -> list[tuple[str, int, str]]:
    if shutil.which("rg") is None:
        return []
    hits: list[tuple[str, int, str]] = []
    for term in terms:
        try:
            proc = subprocess.run(
                [
                    "rg",
                    "--line-number",
                    "--ignore-case",
                    "--fixed-strings",
                    "--glob",
                    "*.md",
                    term,
                    str(vault),
                ],
                check=False,
                text=True,
                capture_output=True,
            )
        except OSError:
            return []
        if proc.returncode not in (0, 1):
            continue
        for raw in proc.stdout.splitlines():
            parsed = _parse_rg_line(raw, vault)
            if parsed:
                hits.append(parsed)
    return hits


def _python_fulltext_hits(vault: Path, terms: list[str]) -> list[tuple[str, int, str]]:
    hits: list[tuple[str, int, str]] = []
    for path in _iter_markdown_files(vault, max_files=2000):
        try:
            lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
        except OSError:
            continue
        for line_number, line in enumerate(lines, start=1):
            lower = line.lower()
            if any(term in lower for term in terms):
                hits.append((_relative(vault, path), line_number, line))
    return hits


def _parse_frontmatter(content: str) -> dict[str, str | list[str]]:
    if not content.startswith("---\n"):
        return {}
    end = content.find("\n---", 4)
    if end == -1:
        return {}
    block = content[4:end].splitlines()
    parsed: dict[str, str | list[str]] = {}
    current_key = ""
    for line in block:
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("- ") and current_key:
            value = _clean_scalar(stripped[2:])
            existing = parsed.setdefault(current_key, [])
            if isinstance(existing, list):
                existing.append(value)
            continue
        if ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        current_key = key.strip()
        parsed[current_key] = _parse_value(value.strip())
    return parsed


def _parse_value(value: str) -> str | list[str]:
    if not value:
        return []
    if value.startswith("[") and value.endswith("]"):
        inner = value[1:-1].strip()
        if not inner:
            return []
        return [_clean_scalar(item) for item in inner.split(",")]
    return _clean_scalar(value)


def _clean_scalar(value: str) -> str:
    return value.strip().strip("\"'")


def _frontmatter_for_file(path: Path) -> dict[str, str | list[str]]:
    try:
        return _parse_frontmatter(path.read_text(encoding="utf-8", errors="ignore"))
    except OSError:
        return {}


def _candidate_for(
    candidates: dict[str, RetrievalCandidate],
    rel: str,
    frontmatter: dict[str, str | list[str]],
) -> RetrievalCandidate:
    rel = rel.replace("\\", "/")
    candidate = candidates.get(rel)
    if candidate is None:
        candidate = RetrievalCandidate(path=rel)
        candidates[rel] = candidate
    candidate.title = candidate.title or _as_str(frontmatter.get("title"))
    candidate.obsidian_layer = candidate.obsidian_layer or (
        _as_str(frontmatter.get("obsidian_layer")) or _as_str(frontmatter.get("layer"))
    )
    candidate.asset_shape = candidate.asset_shape or _as_str(frontmatter.get("asset_shape"))
    candidate.status = candidate.status or _as_str(frontmatter.get("status"))
    candidate.canonical_url = candidate.canonical_url or _as_str(frontmatter.get("canonical_url"))
    if not candidate.tags:
        candidate.tags = _as_list(frontmatter.get("tags"))
    return candidate


def _mark(candidate: RetrievalCandidate, source: str, *, score: int) -> None:
    candidate.score += score
    if source not in candidate.matched_by:
        candidate.matched_by.append(source)


def _as_str(value: object) -> str:
    if isinstance(value, str):
        return value
    return ""


def _as_list(value: object) -> list[str]:
    if isinstance(value, list):
        return [str(item) for item in value if str(item).strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def _wikilinks(line: str) -> list[str]:
    return re.findall(r"\[\[([^\]|]+)(?:\|[^\]]+)?\]\]", line)


def _normalize_wikilink_target(target: str) -> Path:
    path = Path(target.strip())
    if path.suffix != ".md":
        path = path.with_suffix(".md")
    return path


def _parse_rg_line(raw: str, vault: Path) -> tuple[str, int, str] | None:
    parts = raw.split(":", 2)
    if len(parts) != 3:
        return None
    path_text, line_number_text, line = parts
    try:
        line_number = int(line_number_text)
        path = Path(path_text).resolve()
        rel = path.relative_to(vault).as_posix()
    except (ValueError, OSError):
        return None
    if any(part in _SKIP_DIRS for part in Path(rel).parts):
        return None
    return rel, line_number, line


def _relative(vault: Path, path: Path) -> str:
    return path.resolve().relative_to(vault).as_posix()


def _crop(text: str, limit: int = 160) -> str:
    one_line = " ".join(text.strip().split())
    if len(one_line) <= limit:
        return one_line
    return one_line[: limit - 1] + "…"
