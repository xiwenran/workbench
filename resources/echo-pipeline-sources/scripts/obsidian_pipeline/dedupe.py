"""dedupe.py — 去重 dry-run。

只做检查和报告，绝不执行自动删除、覆盖或合并正文。

匹配顺序（优先级从高到低）：
1. canonical_url
2. content_hash
3. source_fingerprint
4. 标题 + 发布时间 + 作者
5. 人工确认（无自动判断）

输出字段：
  duplicate_status: none | possible | likely | exact
  matched_by: list[str]
  matched_files: list[str]
  recommended_action: create_new | append_to_existing | skip | manual_review
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

try:
    from scripts.obsidian_router.schema import StandardSourceObject
    from scripts.obsidian_pipeline.retrieve import RetrievalCandidate, retrieve
except ModuleNotFoundError:
    import sys
    _repo = Path(__file__).resolve().parents[2]
    if str(_repo) not in sys.path:
        sys.path.insert(0, str(_repo))
    from scripts.obsidian_router.schema import StandardSourceObject
    from scripts.obsidian_pipeline.retrieve import RetrievalCandidate, retrieve


# ---------------------------------------------------------------------------
# 结果类型
# ---------------------------------------------------------------------------

DuplicateStatus = str   # "none" | "possible" | "likely" | "exact"
RecommendedAction = str  # "create_new" | "append_to_existing" | "skip" | "manual_review"

DUPLICATE_STATUS_VALUES = frozenset(["none", "possible", "likely", "exact"])
RECOMMENDED_ACTION_VALUES = frozenset(
    ["create_new", "append_to_existing", "skip", "manual_review"]
)


@dataclass
class DedupeResult:
    duplicate_status: str = "none"
    matched_by: list[str] = field(default_factory=list)
    matched_files: list[str] = field(default_factory=list)
    recommended_action: str = "create_new"
    notes: str = ""

    def to_dict(self) -> dict:
        return {
            "duplicate_status":   self.duplicate_status,
            "matched_by":         self.matched_by,
            "matched_files":      self.matched_files,
            "recommended_action": self.recommended_action,
            "notes":              self.notes,
        }

    def to_yaml_str(self) -> str:
        lines = [
            f"duplicate_status: {self.duplicate_status}",
            "matched_by:",
        ]
        if self.matched_by:
            for m in self.matched_by:
                lines.append(f"  - {m}")
        else:
            lines.append("  []")
        lines.append("matched_files:")
        if self.matched_files:
            for f in self.matched_files:
                lines.append(f"  - {f}")
        else:
            lines.append("  []")
        lines.append(f"recommended_action: {self.recommended_action}")
        if self.notes:
            lines.append(f"notes: \"{self.notes}\"")
        return "\n".join(lines)

    def to_markdown(self) -> str:
        """渲染为人类可读的 Markdown dry-run 输出。"""
        status_emoji = {
            "none":     "✅ 无重复",
            "possible": "🟡 可能重复",
            "likely":   "🟠 较可能重复",
            "exact":    "🔴 确定重复",
        }.get(self.duplicate_status, self.duplicate_status)

        action_desc = {
            "create_new":          "建议新建文件",
            "append_to_existing":  "建议追加到现有文件",
            "skip":                "建议跳过（已有完全相同记录）",
            "manual_review":       "建议人工核查",
        }.get(self.recommended_action, self.recommended_action)

        lines = [
            "## 去重检查结果",
            "",
            f"- **重复状态**: {status_emoji}",
            f"- **推荐动作**: {action_desc}",
            f"- **匹配依据**: {', '.join(self.matched_by) if self.matched_by else '（无匹配）'}",
        ]
        if self.matched_files:
            lines += [
                "",
                "**匹配到的文件**:",
                *[f"  - `{f}`" for f in self.matched_files],
            ]
        if self.notes:
            lines += ["", f"**备注**: {self.notes}"]
        lines += [
            "",
            "> ⚠️ 本检查仅报告，不执行任何删除、覆盖或合并操作。",
        ]
        return "\n".join(lines)


@dataclass
class TopicDedupeCandidate:
    """主题查重候选。"""

    path: str
    layer: str
    title: str
    matched_by: list[str] = field(default_factory=list)
    snippets: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "layer": self.layer,
            "title": self.title,
            "matched_by": self.matched_by,
            "snippets": self.snippets,
        }


@dataclass
class TopicDedupeResult:
    """主题查重结果。"""

    topic: str
    published_before: bool
    has_topic_candidate: bool = False
    candidates: list[TopicDedupeCandidate] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "topic": self.topic,
            "published_before": self.published_before,
            "has_topic_candidate": self.has_topic_candidate,
            "candidates": [candidate.to_dict() for candidate in self.candidates],
            "warnings": self.warnings,
        }

    def to_markdown(self) -> str:
        if self.published_before:
            status = "已发布"
        elif self.has_topic_candidate:
            status = "未发现已发布但已有相近选题"
        else:
            status = "未发现已发布或选题重复"
        lines = [
            "## 主题查重结果",
            "",
            f"- **主题**: {self.topic}",
            f"- **结论**: {status}",
            f"- **候选数量**: {len(self.candidates)}",
            "",
        ]
        if self.candidates:
            lines.append("**发在哪 / 候选位置**:")
            for index, candidate in enumerate(self.candidates, start=1):
                lines.append(f"{index}. `{candidate.path}`")
                lines.append(f"   - layer={candidate.layer}")
                lines.append(f"   - 标题={candidate.title or '-'}")
                lines.append(f"   - matched_by={', '.join(candidate.matched_by)}")
                for snippet in candidate.snippets[:3]:
                    lines.append(f"   - 命中片段：{snippet}")
        else:
            lines.append("未找到 published / topic 层的标题或摘要候选。")
        if self.warnings:
            lines += ["", "提示：", *[f"- {warning}" for warning in self.warnings]]
        lines += ["", "> 本查询只读，不写文件、不调飞书 API、不做自动发布。"]
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# frontmatter 解析工具（轻量，不依赖 PyYAML）
# ---------------------------------------------------------------------------

def _extract_frontmatter_field(content: str, field_name: str) -> Optional[str]:
    """从 Markdown frontmatter 中提取单个字段值（简单正则，不做完整 YAML 解析）。"""
    pattern = rf"^{re.escape(field_name)}:\s*[\"']?(.+?)[\"']?\s*$"
    for line in content.split("\n"):
        m = re.match(pattern, line.strip())
        if m:
            return m.group(1).strip()
    return None


def _compute_content_hash(text: str) -> str:
    """计算内容的 SHA-256 哈希（十六进制字符串）。"""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# vault 扫描（只读，无副作用）
# ---------------------------------------------------------------------------

@dataclass
class VaultRecord:
    """从 vault 中读取到的一条 Markdown 文件摘要。"""
    path: str
    canonical_url: Optional[str] = None
    content_hash: Optional[str] = None
    source_fingerprint: Optional[str] = None
    title: Optional[str] = None
    published_at: Optional[str] = None
    author: Optional[str] = None


def scan_vault_records(vault_path: Path, max_files: int = 2000) -> list[VaultRecord]:
    """扫描 vault 中 Markdown 文件的 frontmatter，返回去重所需字段。

    Args:
        vault_path: Obsidian vault 根目录。
        max_files:  最大扫描文件数（防止大 vault 过慢）。

    Returns:
        VaultRecord 列表（只读，不修改任何文件）。
    """
    records: list[VaultRecord] = []
    if not vault_path.exists():
        return records

    md_files = list(vault_path.rglob("*.md"))[:max_files]
    for md_file in md_files:
        try:
            content = md_file.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        rec = VaultRecord(
            path=str(md_file),
            canonical_url=_extract_frontmatter_field(content, "canonical_url"),
            content_hash=_extract_frontmatter_field(content, "content_hash"),
            source_fingerprint=_extract_frontmatter_field(content, "source_fingerprint"),
            title=_extract_frontmatter_field(content, "title"),
            published_at=_extract_frontmatter_field(content, "published_at"),
            author=_extract_frontmatter_field(content, "author"),
        )
        records.append(rec)
    return records


# ---------------------------------------------------------------------------
# 去重判定（纯函数，不写任何文件）
# ---------------------------------------------------------------------------

def check_dedupe(
    obj: StandardSourceObject,
    vault_records: list[VaultRecord],
) -> DedupeResult:
    """按优先级顺序做去重判定，返回 DedupeResult。

    绝不执行删除、覆盖、合并。仅报告。
    """
    matched_by: list[str] = []
    matched_files: list[str] = []

    # 1. canonical_url 精确匹配
    if obj.canonical_url:
        for rec in vault_records:
            if rec.canonical_url and rec.canonical_url == obj.canonical_url:
                matched_by.append("canonical_url")
                matched_files.append(rec.path)

        if matched_files:
            return DedupeResult(
                duplicate_status="exact",
                matched_by=matched_by,
                matched_files=matched_files,
                recommended_action="skip",
                notes="canonical_url 完全一致，建议跳过或追加新节到已有文件。",
            )

    # 2. content_hash
    if obj.content_hash:
        for rec in vault_records:
            if rec.content_hash and rec.content_hash == obj.content_hash:
                matched_by.append("content_hash")
                matched_files.append(rec.path)

        if matched_files:
            return DedupeResult(
                duplicate_status="exact",
                matched_by=matched_by,
                matched_files=matched_files,
                recommended_action="skip",
                notes="content_hash 完全一致，内容相同，建议跳过。",
            )

    # 3. source_fingerprint
    if obj.source_fingerprint:
        for rec in vault_records:
            if rec.source_fingerprint and rec.source_fingerprint == obj.source_fingerprint:
                matched_by.append("source_fingerprint")
                matched_files.append(rec.path)

        if matched_files:
            return DedupeResult(
                duplicate_status="likely",
                matched_by=matched_by,
                matched_files=matched_files,
                recommended_action="manual_review",
                notes="source_fingerprint 匹配，来源身份相同但内容可能有更新，建议人工核查。",
            )

    # 4. 标题 + 发布时间 + 作者（三者都有时才判定）
    if obj.title and obj.published_at and obj.author:
        for rec in vault_records:
            title_match = (rec.title or "").lower() == obj.title.lower()
            date_match = rec.published_at == obj.published_at
            author_match = (rec.author or "").lower() == obj.author.lower()
            if title_match and date_match and author_match:
                matched_by.append("title+published_at+author")
                matched_files.append(rec.path)

        if matched_files:
            return DedupeResult(
                duplicate_status="possible",
                matched_by=matched_by,
                matched_files=matched_files,
                recommended_action="manual_review",
                notes="标题+发布时间+作者均匹配，可能是同一内容，建议人工确认。",
            )

    # 5. 无匹配 → 建议新建
    return DedupeResult(
        duplicate_status="none",
        matched_by=[],
        matched_files=[],
        recommended_action="create_new",
        notes="未发现重复记录，可安全新建。",
    )


def check_dedupe_against_fixture(
    obj: StandardSourceObject,
    fixture_dir: Path,
) -> DedupeResult:
    """对 fixture 目录做去重检查（用于测试 / dry-run 演示，不扫真实 vault）。"""
    records = scan_vault_records(fixture_dir)
    return check_dedupe(obj, records)


# ---------------------------------------------------------------------------
# 主题查重（只读，复用 retrieve 底座）
# ---------------------------------------------------------------------------

_TOPIC_LAYERS = {"published", "topic"}
_SUMMARY_FIELDS = ("summary", "description", "excerpt", "abstract")
_PATH_LAYER_PREFIXES = (
    ("分享/已发布/", "published"),
    ("复盘/", "published"),
    ("选题库/", "topic"),
    ("分享/草稿/", "topic"),
)


def check_topic_dedupe(
    topic: str,
    *,
    vault_path: str | Path,
    max_candidates: int = 10,
    max_files: int = 2000,
) -> TopicDedupeResult:
    """回答“这个主题之前发过没”，只查 published / topic 的标题与摘要候选。"""
    normalized_topic = topic.strip()
    if not normalized_topic:
        return TopicDedupeResult(topic=topic, published_before=False, warnings=["topic 为空。"])

    limit = max(1, max_candidates)
    retrieval = retrieve(
        normalized_topic,
        vault_path=vault_path,
        max_candidates=max(limit * 5, limit),
        max_files=max_files,
    )
    vault = Path(vault_path).expanduser().resolve()
    candidates: list[TopicDedupeCandidate] = []

    for retrieved in retrieval.candidates:
        layer = _topic_layer_for_candidate(retrieved)
        if layer not in _TOPIC_LAYERS:
            continue
        topic_candidate = _topic_candidate_from_retrieval(vault, retrieved, normalized_topic, layer)
        if not topic_candidate.matched_by:
            continue
        candidates.append(topic_candidate)
        if len(candidates) >= limit:
            break

    return TopicDedupeResult(
        topic=normalized_topic,
        published_before=any(candidate.layer == "published" for candidate in candidates),
        has_topic_candidate=any(candidate.layer == "topic" for candidate in candidates),
        candidates=candidates,
        warnings=retrieval.warnings,
    )


def _topic_candidate_from_retrieval(
    vault: Path,
    retrieved: RetrievalCandidate,
    topic: str,
    layer: str,
) -> TopicDedupeCandidate:
    path = vault / retrieved.path
    content = ""
    try:
        content = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        pass

    title = retrieved.title or _extract_frontmatter_field(content, "title") or ""
    matched_by: list[str] = []
    snippets: list[str] = []

    if _text_matches_topic(title, topic):
        matched_by.append("title")
        snippets.append(_crop_snippet(title))

    summary = _extract_summary(content)
    if summary and _text_matches_topic(summary, topic):
        matched_by.append("summary")
        snippets.append(_crop_snippet(summary))

    return TopicDedupeCandidate(
        path=retrieved.path,
        layer=layer,
        title=title,
        matched_by=_dedupe_keep_order(matched_by),
        snippets=_dedupe_keep_order(snippets),
    )


def _topic_layer_for_candidate(retrieved: RetrievalCandidate) -> str:
    layer = retrieved.obsidian_layer.strip()
    if layer:
        return layer
    rel = retrieved.path.replace("\\", "/")
    for prefix, inferred_layer in _PATH_LAYER_PREFIXES:
        if rel.startswith(prefix):
            return inferred_layer
    return ""


def _extract_summary(content: str) -> str:
    for field_name in _SUMMARY_FIELDS:
        value = _extract_frontmatter_field(content, field_name)
        if value:
            return value
    for line in content.splitlines():
        stripped = line.strip()
        if re.match(r"^(摘要|summary|description|excerpt)\s*[:：]", stripped, re.IGNORECASE):
            return stripped
    return ""


def _text_matches_topic(text: str, topic: str) -> bool:
    haystack = text.lower()
    return any(term in haystack for term in _topic_terms(topic))


def _topic_terms(topic: str) -> list[str]:
    parts = [topic]
    parts.extend(re.findall(r"[\w.-]{2,}", topic, flags=re.UNICODE))
    result: list[str] = []
    for part in parts:
        normalized = part.strip().lower()
        if normalized and normalized not in result:
            result.append(normalized)
    return result


def _crop_snippet(text: str, limit: int = 120) -> str:
    one_line = " ".join(text.strip().split())
    if len(one_line) <= limit:
        return one_line
    return one_line[: limit - 1] + "…"


def _dedupe_keep_order(values: list[str]) -> list[str]:
    result: list[str] = []
    for value in values:
        if value and value not in result:
            result.append(value)
    return result
