"""usage_artifacts.py — 取用流产出物生成与落盘。

闸门 4.3 范围：
- 配图结果、证据案例、教程课程大纲、发布包统一生成；
- 写入 Echo artifacts/tmp 或系统临时目录下的新目录；
- 不写 PersonalWiki published/compiled 正文，不自动发布，不调飞书 API。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from scripts.obsidian_pipeline.card_render import CardRenderContent, CardRenderResult, render_content_card
from scripts.obsidian_pipeline.course_outline import CourseOutlineResult, generate_course_outline
from scripts.obsidian_pipeline.evidence_cases import EvidenceCaseResult, find_evidence_cases
from scripts.obsidian_pipeline.publish_package import (
    PublishPackageResult,
    generate_publish_package,
    write_publish_package,
)


_ARTIFACT_TYPE = "echo_usage_artifacts"
_SCHEMA_VERSION = "1.0.0"


@dataclass
class UsageArtifactsResult:
    """取用流产出物集合。"""

    query: str
    generated_at: str
    card_render: CardRenderResult
    evidence_cases: EvidenceCaseResult
    course_outline: CourseOutlineResult
    publish_package: PublishPackageResult
    warnings: list[str] = field(default_factory=list)

    def to_manifest_dict(self, files: list[str] | None = None) -> dict:
        return {
            "schema_version": _SCHEMA_VERSION,
            "artifact_type": _ARTIFACT_TYPE,
            "query": self.query,
            "generated_at": self.generated_at,
            "files": list(files or []),
            "warnings": list(self.warnings),
        }


def generate_usage_artifacts(
    query: str,
    *,
    vault_path: str | Path,
    max_cases: int = 5,
    max_course_items: int = 4,
    max_sources: int = 3,
    max_candidates: int = 30,
) -> UsageArtifactsResult:
    """生成配图、案例、教程和发布包四类产出物。"""

    normalized_query = query.strip()
    if not normalized_query:
        raise ValueError("query 不能为空。")

    publish_package = generate_publish_package(
        normalized_query,
        vault_path=vault_path,
        max_sources=max_sources,
        max_candidates=max_candidates,
    )
    card_render = render_content_card(
        CardRenderContent(
            query=normalized_query,
            title=publish_package.short_copy.title,
            body=publish_package.short_copy.body,
            tags=list(publish_package.short_copy.tags),
            channels=list(publish_package.channels),
        )
    )
    evidence_cases = find_evidence_cases(
        normalized_query,
        vault_path=vault_path,
        max_cases=max_cases,
        max_candidates=max_candidates,
    )
    course_outline = generate_course_outline(
        normalized_query,
        vault_path=vault_path,
        max_items=max_course_items,
        max_candidates=max_candidates,
    )
    warnings = []
    for warning in [
        *publish_package.warnings,
        *evidence_cases.warnings,
        *course_outline.warnings,
    ]:
        if warning not in warnings:
            warnings.append(warning)
    if card_render.status == "degraded" and card_render.missing_reason:
        warning = f"配图降级：{card_render.missing_reason}"
        if warning not in warnings:
            warnings.append(warning)

    return UsageArtifactsResult(
        query=normalized_query,
        generated_at=datetime.now(timezone.utc).isoformat(),
        card_render=card_render,
        evidence_cases=evidence_cases,
        course_outline=course_outline,
        publish_package=publish_package,
        warnings=warnings,
    )


def write_usage_artifacts(result: UsageArtifactsResult, out_dir: str | Path) -> Path:
    """把 4.3 产出物写入新目录。"""

    target = Path(out_dir).expanduser().resolve()
    if target.exists():
        raise FileExistsError(f"目标目录已存在，apply 不覆盖：{target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.mkdir(parents=False, exist_ok=False)

    written: list[str] = []
    _write_json(target / "card-render.json", result.card_render.to_dict())
    written.append("card-render.json")

    _write_json(target / "evidence-cases.json", result.evidence_cases.to_dict())
    (target / "evidence-cases.md").write_text(
        result.evidence_cases.to_markdown() + "\n",
        encoding="utf-8",
    )
    written.extend(["evidence-cases.json", "evidence-cases.md"])

    _write_json(target / "course-outline.json", result.course_outline.to_dict())
    (target / "course-outline.md").write_text(
        result.course_outline.to_markdown() + "\n",
        encoding="utf-8",
    )
    written.extend(["course-outline.json", "course-outline.md"])

    package_dir = write_publish_package(result.publish_package, target / "publish-package")
    written.extend([
        f"{package_dir.name}/manifest.json",
        f"{package_dir.name}/README.md",
    ])

    _write_json(target / "manifest.json", result.to_manifest_dict(files=written))
    return target


def _write_json(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
