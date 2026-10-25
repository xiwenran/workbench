"""published_chain.py — published 引用链规则。

Wave 2 规格 §5.5。

published 分两层：
  Layer 0（Wave 0）：最小记录 — 标题、平台、链接、发布时间、数据。
  Layer 1（Wave 2）：引用链 — 回指草稿、选题、想法、来源资料。

关键约束：
  - 没有原草稿时允许留空，但标 manual_backfill_needed: true。
  - 不因引用链缺失阻止最小发布记录。
  - 不反向修改历史发布数据，除非用户确认。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

import yaml


_PUBLISH_PACKAGE_TYPE = "echo_publish_package"
_SOURCE_LAYER_LABELS = {
    "raw": "raw",
    "note": "note",
    "compiled": "compiled",
    "published": "published",
    "topic": "topic",
}


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------

@dataclass
class PublishedMinimal:
    """Wave 0 最小发布记录（不被引用链缺失阻断）。"""
    title: str
    platform: str
    published_url: str
    published_at: str          # ISO 8601 日期
    campaign_id: str = ""
    performance: dict = field(default_factory=dict)  # 阅读量/点赞/转发等原始数据

    def validate(self) -> list[str]:
        errors: list[str] = []
        if not self.title:
            errors.append("title 不能为空")
        if not self.platform:
            errors.append("platform 不能为空")
        if not self.published_at:
            errors.append("published_at 不能为空")
        # published_url 允许为空（某些平台发布后无公开链接）
        # campaign_id 可在发布复盘时补齐，结构字段必须保留但不阻断最小记录。
        return errors

    def to_frontmatter_dict(self) -> dict:
        return {
            "title": self.title,
            "platform": self.platform,
            "url": self.published_url,
            "published_url": self.published_url,
            "published_at": self.published_at,
            "campaign_id": self.campaign_id,
            "performance": self.performance,
        }


@dataclass
class PublishedChain:
    """Wave 2 引用链层，叠加在 PublishedMinimal 之上。

    所有回指字段均为 wikilink 字符串，如 "[[分享/草稿/某草稿]]"。
    缺失时留 None，同时设 manual_backfill_needed=True。
    """
    original_draft: Optional[str] = None    # 对应草稿 wikilink
    source_topic: Optional[str] = None      # 对应选题 wikilink
    source_idea: Optional[str] = None       # 对应想法 wikilink
    source_materials: list[str] = field(default_factory=list)  # 来源资料 wikilinks
    manual_backfill_needed: bool = False    # True = 引用链待人工补全

    def validate(self) -> list[str]:
        """返回警告（不阻断最小记录）。"""
        warnings: list[str] = []
        if self.manual_backfill_needed:
            warnings.append(
                "manual_backfill_needed=True：引用链不完整，建议人工补全 "
                "original_draft / source_topic / source_idea 中的缺失字段。"
            )
        return warnings

    def to_frontmatter_dict(self) -> dict:
        return {
            "original_draft":          self.original_draft,
            "source_topic":            self.source_topic,
            "source_idea":             self.source_idea,
            "source_materials":        self.source_materials,
            "manual_backfill_needed":  self.manual_backfill_needed,
        }


@dataclass
class PublishedReview:
    """发布后复盘字段，承载下一轮迭代线索。"""
    what_worked: str = ""
    what_failed: str = ""
    next_iteration: str = ""

    def validate(self) -> list[str]:
        warnings: list[str] = []
        if not (self.what_worked or self.what_failed or self.next_iteration):
            warnings.append(
                "review 为空：建议补充 what_worked / what_failed / next_iteration。"
            )
        return warnings

    def to_frontmatter_dict(self) -> dict:
        return {
            "review": {
                "what_worked": self.what_worked,
                "what_failed": self.what_failed,
                "next_iteration": self.next_iteration,
            }
        }


@dataclass
class PublishedRecord:
    """完整发布记录 = Wave 0 最小记录 + Wave 2 引用链（可选）。

    构造时若引用链字段都缺失，自动将 chain.manual_backfill_needed 设为 True。
    """
    minimal: PublishedMinimal
    chain: PublishedChain = field(default_factory=PublishedChain)
    review: PublishedReview = field(default_factory=PublishedReview)
    notes: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        # 若引用链完全为空，标 manual_backfill_needed
        chain = self.chain
        has_any_chain = any([
            chain.original_draft,
            chain.source_topic,
            chain.source_idea,
            chain.source_materials,
        ])
        if not has_any_chain:
            chain.manual_backfill_needed = True

    def validate(self) -> list[str]:
        """合并最小记录验证错误 + 引用链警告。"""
        errors = self.minimal.validate()
        warnings = self.chain.validate()
        review_warnings = self.review.validate()
        return errors + warnings + review_warnings

    def to_frontmatter_dict(self) -> dict:
        """合并两层字段为单个字典，用于 YAML frontmatter 生成。"""
        d: dict = {}
        d.update(self.minimal.to_frontmatter_dict())
        d.update(self.chain.to_frontmatter_dict())
        d.update(self.review.to_frontmatter_dict())
        if self.notes:
            d["notes"] = list(self.notes)
        return d

    def to_yaml_block(self) -> str:
        """生成 YAML frontmatter 字符串（用于 dry-run 展示）。

        pyyaml 是仓库硬依赖（多个模块直接 import yaml；见 install.sh）。
        不再保留自实现 repr() 降级——降级对嵌套 dict 会产出非法 YAML，
        且原 import 在 try 外，ImportError 根本进不了 except，是死代码。
        """
        return yaml.dump(
            self.to_frontmatter_dict(),
            allow_unicode=True,
            sort_keys=False,
            default_flow_style=False,
        ).strip()

    def blocking_issues(self) -> list[str]:
        """只返回阻止写入的最小记录错误。"""
        return self.minimal.validate()

    def advisory_issues(self) -> list[str]:
        """返回不会阻断写入的提示信息。"""
        issues = []
        issues.extend(self.chain.validate())
        issues.extend(self.review.validate())
        for note in self.notes:
            issues.append(f"note: {note}")
        return issues

    def to_markdown_document(self) -> str:
        """生成 published 记录 Markdown 文件内容。"""
        info_lines = [
            f"- 平台：{self.minimal.platform or '待补'}",
            f"- 标题：{self.minimal.title or '待补'}",
            f"- 链接：{self.minimal.published_url or '待补'}",
            f"- 发布时间：{self.minimal.published_at or '待补'}",
            f"- campaign_id：{self.minimal.campaign_id or '待补'}",
        ]
        if self.minimal.performance:
            info_lines.append(f"- performance：{self.minimal.performance}")

        lines = [
            "---",
            self.to_yaml_block(),
            "---",
            "",
            f"# {self.minimal.title or '发布记录'}",
            "",
            "## 发布信息",
            *info_lines,
            "",
            "## source_materials",
        ]
        if self.chain.source_materials:
            lines.extend(f"- {item}" for item in self.chain.source_materials)
        else:
            lines.append("- （待补来源材料）")

        lines += [
            "",
            "## review",
            f"- what_worked：{self.review.what_worked or '待补'}",
            f"- what_failed：{self.review.what_failed or '待补'}",
            f"- next_iteration：{self.review.next_iteration or '待补'}",
        ]

        if self.notes:
            lines += [
                "",
                "## notes",
                *[f"- {item}" for item in self.notes],
            ]

        return "\n".join(lines)

    def display_dry_run(self) -> str:
        """给用户看的 dry-run 展示（不写磁盘）。"""
        issues = self.blocking_issues() + self.advisory_issues()
        lines = [
            f"[dry-run] published 记录（{self.minimal.platform}：{self.minimal.title}）",
            "",
            "--- YAML frontmatter 预览 ---",
            self.to_yaml_block(),
            "",
        ]
        if issues:
            lines.append("⚠ 注意事项：")
            for issue in issues:
                lines.append(f"  - {issue}")
        else:
            lines.append("✓ 最小记录完整，引用链完整。")
        lines.append("")
        lines.append("⚠ 以上为 dry-run 预览，尚未写入 PersonalWiki。")
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# 工厂函数
# ---------------------------------------------------------------------------

def build_published_record(
    *,
    title: str,
    platform: str,
    published_url: str = "",
    published_at: str,
    campaign_id: str = "",
    performance: Optional[dict] = None,
    original_draft: Optional[str] = None,
    source_topic: Optional[str] = None,
    source_idea: Optional[str] = None,
    source_materials: Optional[list[str]] = None,
    review_what_worked: str = "",
    review_what_failed: str = "",
    review_next_iteration: str = "",
    notes: Optional[list[str]] = None,
) -> PublishedRecord:
    """便捷构造 PublishedRecord。"""
    minimal = PublishedMinimal(
        title=title,
        platform=platform,
        published_url=published_url,
        published_at=published_at,
        campaign_id=campaign_id,
        performance=performance or {},
    )
    chain = PublishedChain(
        original_draft=original_draft,
        source_topic=source_topic,
        source_idea=source_idea,
        source_materials=_clean_source_material_strings(source_materials or []),
    )
    review = PublishedReview(
        what_worked=review_what_worked,
        what_failed=review_what_failed,
        next_iteration=review_next_iteration,
    )
    return PublishedRecord(
        minimal=minimal,
        chain=chain,
        review=review,
        notes=list(notes or []),
    )


def build_published_record_from_package(
    package: str | Path | dict[str, Any],
    *,
    platform: str = "",
    title: str = "",
    published_url: str = "",
    published_at: str = "",
    campaign_id: str = "",
    review_what_worked: str = "",
    review_what_failed: str = "",
    review_next_iteration: str = "",
) -> PublishedRecord:
    """从步骤 15 的发布包 manifest / 目录构造发布回写记录。"""
    payload = load_publish_package_payload(package)
    manifest = payload.get("manifest") or {}
    short_copy = payload.get("short_copy") or {}
    card_render = payload.get("card_render") or {}
    warnings = payload.get("warnings") or []

    notes: list[str] = []
    degraded_reason = str(card_render.get("degraded_reason") or "").strip()
    if str(card_render.get("status") or "").strip().lower() == "degraded" and degraded_reason:
        notes.append(f"配图降级：{degraded_reason}")
    for warning in warnings:
        text = str(warning or "").strip()
        if text and text not in notes:
            notes.append(text)

    resolved_title = title or str(short_copy.get("title") or payload.get("query") or "").strip()
    resolved_platform = _resolve_platform(platform, payload)
    resolved_url = published_url.strip()
    resolved_published_at = published_at.strip()
    resolved_campaign_id = (
        campaign_id.strip()
        or str(manifest.get("package_id") or "").strip()
    )
    source_materials = _normalize_source_materials(payload.get("source_materials"))

    return build_published_record(
        title=resolved_title,
        platform=resolved_platform,
        published_url=resolved_url,
        published_at=resolved_published_at,
        campaign_id=resolved_campaign_id,
        source_materials=source_materials,
        review_what_worked=review_what_worked,
        review_what_failed=review_what_failed,
        review_next_iteration=review_next_iteration,
        notes=notes,
    )


def load_publish_package_payload(package: str | Path | dict[str, Any]) -> dict[str, Any]:
    """读取步骤 15 的发布包目录 / manifest.json。"""
    if isinstance(package, dict):
        payload = package
    else:
        package_path = Path(package).expanduser().resolve()
        manifest_path = package_path / "manifest.json" if package_path.is_dir() else package_path
        if manifest_path.name != "manifest.json":
            raise ValueError(f"发布包路径必须是目录或 manifest.json：{manifest_path}")
        if not manifest_path.exists():
            raise FileNotFoundError(f"发布包 manifest 不存在：{manifest_path}")
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))

    if not isinstance(payload, dict):
        raise ValueError("发布包 manifest 必须是 JSON object。")
    manifest = payload.get("manifest") or {}
    package_type = str(manifest.get("package_type") or "").strip()
    if package_type and package_type != _PUBLISH_PACKAGE_TYPE:
        raise ValueError(
            f"发布包 package_type 不匹配：期望 {_PUBLISH_PACKAGE_TYPE}，实际 {package_type}"
        )
    return payload


def write_published_record(record: PublishedRecord, out_path: str | Path) -> Path:
    """把发布回写记录写为新的 Markdown 文件。"""
    target = Path(out_path).expanduser().resolve()
    if target.exists():
        raise FileExistsError(f"目标文件已存在，apply 不覆盖：{target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(record.to_markdown_document() + "\n", encoding="utf-8")
    return target


def build_published_guard_evidence(record: PublishedRecord) -> list[dict[str, str]]:
    """为 published 写入质量门构造最小证据列表。"""
    evidence: list[dict[str, str]] = []
    quote_seed = (
        record.review.what_worked
        or record.review.what_failed
        or record.review.next_iteration
        or record.minimal.title
        or "发布回写记录"
    ).strip()
    for item in record.chain.source_materials:
        source_path = ""
        source_url = ""
        text = str(item or "").strip()
        if not text:
            continue
        if ": " in text:
            _, candidate = text.split(": ", 1)
        else:
            candidate = text
        candidate = candidate.strip().strip('"')
        if candidate.startswith(("http://", "https://")):
            source_url = candidate
        else:
            source_path = candidate
        evidence.append(
            {
                "source_path": source_path,
                "source_url": source_url,
                "quote": quote_seed[:500],
            }
        )
    if not evidence and record.minimal.published_url:
        evidence.append(
            {
                "source_path": "",
                "source_url": record.minimal.published_url,
                "quote": quote_seed[:500],
            }
        )
    return evidence


def _resolve_platform(platform: str, payload: dict[str, Any]) -> str:
    explicit = platform.strip()
    if explicit:
        return explicit
    channels = payload.get("channels")
    if isinstance(channels, list) and len(channels) == 1:
        return str(channels[0] or "").strip()
    return ""


def _normalize_source_materials(source_materials: Any) -> list[str]:
    normalized: list[str] = []
    for item in source_materials or []:
        formatted = _format_source_material(item)
        if formatted and formatted not in normalized:
            normalized.append(formatted)
    return normalized


def _clean_source_material_strings(source_materials: list[str]) -> list[str]:
    normalized: list[str] = []
    for item in source_materials:
        text = str(item or "").strip()
        if text and text not in normalized:
            normalized.append(text)
    return normalized


def _format_source_material(item: Any) -> str:
    if isinstance(item, str):
        text = item.strip()
        return text
    if not isinstance(item, dict):
        return ""

    layer = str(item.get("obsidian_layer") or "").strip().lower()
    label = _SOURCE_LAYER_LABELS.get(layer, layer or "source")
    path = str(item.get("path") or "").strip()
    canonical_url = str(item.get("canonical_url") or "").strip()
    title = str(item.get("title") or "").strip()
    value = path or canonical_url or title
    if not value:
        return ""
    return f"{label}: {value}" if label else value
