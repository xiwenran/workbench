"""publish_status_suggestion.py — published 层发布状态回写建议。

闸门 4.4 范围：
- 从发布包构造 published 层回写建议；
- 明确 requires_user_confirmation=True；
- 只写建议产物，不自动写 PersonalWiki 分享/已发布/ 或 复盘/ 正文。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from scripts.obsidian_relations.published_chain import (
    PublishedRecord,
    build_published_record_from_package,
)


_ARTIFACT_TYPE = "echo_publish_status_suggestion"
_SCHEMA_VERSION = "1.0.0"


@dataclass
class PublishStatusSuggestion:
    """published 层回写建议。"""

    record: PublishedRecord
    package_ref: str = ""
    proposed_paths: list[str] = field(default_factory=list)
    requires_user_confirmation: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": _SCHEMA_VERSION,
            "artifact_type": _ARTIFACT_TYPE,
            "package_ref": self.package_ref,
            "target_layer": "published",
            "requires_user_confirmation": self.requires_user_confirmation,
            "proposed_paths": list(self.proposed_paths),
            "blocking_issues": self.record.blocking_issues(),
            "advisory_issues": self.record.advisory_issues(),
            "published_record_frontmatter": self.record.to_frontmatter_dict(),
            "next_step": (
                "用户确认后再执行 publish-backfill --apply 写入 published 层；"
                "本建议不会自动改正文。"
            ),
        }

    def to_markdown(self) -> str:
        lines = [
            "## published 回写建议",
            "",
            f"- **来源发布包**: `{self.package_ref or '（未指定）'}`",
            "- **目标层**: `published`",
            f"- **需要用户确认**: {'是' if self.requires_user_confirmation else '否'}",
            "- **自动改正文**: 否",
            "",
            "### 建议写入位置",
        ]
        lines.extend(f"- `{path}`" for path in self.proposed_paths)
        lines += ["", "### 最小记录检查"]
        blocking = self.record.blocking_issues()
        if blocking:
            lines.extend(f"- 阻断：{issue}" for issue in blocking)
        else:
            lines.append("- 最小记录字段完整。")
        advisory = self.record.advisory_issues()
        if advisory:
            lines += ["", "### 提示", *[f"- {issue}" for issue in advisory]]
        lines += [
            "",
            "### published 记录预览",
            "",
            self.record.to_markdown_document(),
            "",
            "> 本文件只是回写建议。用户确认后，才可执行 `publish-backfill --apply` 写入 published 层。",
        ]
        return "\n".join(lines)


def build_publish_status_suggestion(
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
) -> PublishStatusSuggestion:
    """构造 published 层回写建议，不写 PersonalWiki。"""

    record = build_published_record_from_package(
        package,
        platform=platform,
        title=title,
        published_url=published_url,
        published_at=published_at,
        campaign_id=campaign_id,
        review_what_worked=review_what_worked,
        review_what_failed=review_what_failed,
        review_next_iteration=review_next_iteration,
    )
    package_ref = _package_ref(package)
    proposed_paths = _proposed_paths(record)
    return PublishStatusSuggestion(
        record=record,
        package_ref=package_ref,
        proposed_paths=proposed_paths,
        requires_user_confirmation=True,
    )


def write_publish_status_suggestion(
    suggestion: PublishStatusSuggestion,
    out_dir: str | Path,
) -> Path:
    """把回写建议写入新目录，不写 published 正文。"""

    target = Path(out_dir).expanduser().resolve()
    if target.exists():
        raise FileExistsError(f"目标目录已存在，apply 不覆盖：{target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.mkdir(parents=False, exist_ok=False)
    (target / "publish-status-suggestion.json").write_text(
        json.dumps(suggestion.to_dict(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (target / "publish-status-suggestion.md").write_text(
        suggestion.to_markdown() + "\n",
        encoding="utf-8",
    )
    return target


def _package_ref(package: str | Path | dict[str, Any]) -> str:
    if isinstance(package, dict):
        manifest = package.get("manifest") or {}
        return str(manifest.get("package_id") or "inline-package")
    return str(Path(package).expanduser().resolve())


def _proposed_paths(record: PublishedRecord) -> list[str]:
    slug = _slugify(record.minimal.title or record.minimal.campaign_id or "发布记录")
    return [
        f"分享/已发布/{slug}.md",
        f"复盘/{slug}-复盘.md",
    ]


def _slugify(text: str) -> str:
    cleaned = re.sub(r"[\\/:*?\"<>|#\[\]]+", "-", text.strip())
    cleaned = re.sub(r"\s+", "-", cleaned).strip(".- ")
    return (cleaned or "published-record")[:60]
