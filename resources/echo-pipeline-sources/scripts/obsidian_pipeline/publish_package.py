"""publish_package.py — 步骤 15 发布包生成流。

复用步骤 11 与步骤 12：
- `generate_content_draft()` 生成统一图文卡片短文案
- `render_content_card()` 生成 / 登记配图结果（当前默认 preflight / dry-run）

本模块只做到形成发布包：
- 输出一份小红书 / 微信小绿书共用的短文案
- 保留配图状态、卡片列表或降级原因
- 保留 source_materials 引用链
- 可受控写入 Echo 仓库内或系统临时目录的发布包目录

不做：
- 不自动发布
- 不调飞书 API / 知发 / 蚁小二
- 不写 PersonalWiki published / compiled 正文
- 不引入 SQLite / 向量库 / RAG / API key
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from scripts.obsidian_pipeline.card_render import (
    CardRenderContent,
    render_content_card,
)
from scripts.obsidian_pipeline.content_draft import (
    ContentSourceMaterial,
    generate_content_draft,
)


_CHANNELS = ["xiaohongshu", "wechat_xiaolushu"]
_SCHEMA_VERSION = "1.0.0"
_PACKAGE_TYPE = "echo_publish_package"


@dataclass
class PublishPackageShortCopy:
    """发布包内的一份统一短文案。"""

    title: str
    body: str
    tags: list[str]

    def to_dict(self) -> dict:
        return {
            "title": self.title,
            "body": self.body,
            "tags": list(self.tags),
        }


@dataclass
class PublishPackageCardRender:
    """发布包里的配图状态。"""

    status: str
    card_images: list[str]
    degraded_reason: str = ""
    content_preserved: bool = True
    requested_formats: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "status": self.status,
            "card_images": list(self.card_images),
            "degraded_reason": self.degraded_reason,
            "content_preserved": self.content_preserved,
            "requested_formats": list(self.requested_formats),
        }


@dataclass
class PublishPackageManifest:
    """发布包 manifest 元信息。"""

    generated_at: str
    package_id: str
    schema_version: str = _SCHEMA_VERSION
    package_type: str = _PACKAGE_TYPE
    dry_run: bool = True

    def to_dict(self) -> dict:
        return {
            "schema_version": self.schema_version,
            "package_type": self.package_type,
            "package_id": self.package_id,
            "generated_at": self.generated_at,
            "dry_run": self.dry_run,
        }


@dataclass
class PublishPackageResult:
    """步骤 15 的发布包结果。"""

    query: str
    channels: list[str]
    short_copy: PublishPackageShortCopy
    card_render: PublishPackageCardRender
    source_materials: list[ContentSourceMaterial]
    manifest: PublishPackageManifest
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "query": self.query,
            "channels": list(self.channels),
            "short_copy": self.short_copy.to_dict(),
            "card_render": self.card_render.to_dict(),
            "source_materials": [item.to_dict() for item in self.source_materials],
            "manifest": self.manifest.to_dict(),
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        tags = " ".join(f"#{tag}" for tag in self.short_copy.tags)
        lines = [
            "## 发布包预览",
            "",
            f"- **主题**: {self.query}",
            f"- **渠道**: {', '.join(self.channels)}",
            f"- **包 ID**: {self.manifest.package_id}",
            f"- **生成时间**: {self.manifest.generated_at}",
            "",
            "### 短文案",
            f"- **标题**: {self.short_copy.title or '（空）'}",
            "",
            self.short_copy.body or "（空）",
            "",
            f"- **标签**: {tags or '（未生成标签）'}",
            "",
            "### 配图",
            f"- **状态**: {self.card_render.status}",
        ]
        if self.card_render.card_images:
            lines.append("- **卡片图**:")
            lines.extend(f"  - {image}" for image in self.card_render.card_images)
        else:
            lines.append("- **卡片图**: （暂无）")
        if self.card_render.degraded_reason:
            lines.append(f"- **degraded 原因**: {self.card_render.degraded_reason}")
        if self.card_render.requested_formats:
            lines.append(
                f"- **请求规格**: {', '.join(self.card_render.requested_formats)}"
            )

        lines += ["", "### 来源材料"]
        if not self.source_materials:
            lines.append("未召回到来源材料。")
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
            "> 本结果到发布包为止，不自动发布，不写 published，不调飞书 API。",
        ]
        return "\n".join(lines)


@dataclass
class PublishPackageQualityResult:
    """发布包进入落盘前的质量门结果。"""

    allowed: bool
    issues: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "allowed": self.allowed,
            "issues": list(self.issues),
            "warnings": list(self.warnings),
        }


def generate_publish_package(
    query: str,
    *,
    vault_path: str | Path,
    max_sources: int = 3,
    max_candidates: int = 20,
) -> PublishPackageResult:
    """生成步骤 15 的发布包预览。"""

    draft = generate_content_draft(
        query,
        vault_path=vault_path,
        max_sources=max_sources,
        max_candidates=max_candidates,
    )
    content = CardRenderContent(
        query=draft.query,
        title=draft.title,
        body=draft.body,
        tags=list(draft.tags),
        channels=list(_CHANNELS),
    )
    card_result = render_content_card(content)

    generated_at = datetime.now(timezone.utc).isoformat()
    manifest = PublishPackageManifest(
        generated_at=generated_at,
        package_id=_build_package_id(draft.query or query, generated_at),
        dry_run=True,
    )
    warnings = list(draft.warnings)
    if card_result.status == "degraded" and card_result.missing_reason:
        warnings.append(f"配图降级：{card_result.missing_reason}")

    return PublishPackageResult(
        query=draft.query or query.strip(),
        channels=list(_CHANNELS),
        short_copy=PublishPackageShortCopy(
            title=draft.title,
            body=draft.body,
            tags=list(draft.tags),
        ),
        card_render=PublishPackageCardRender(
            status=card_result.status,
            card_images=list(card_result.card_images),
            degraded_reason=card_result.missing_reason if card_result.status == "degraded" else "",
            content_preserved=card_result.content_preserved,
            requested_formats=list(card_result.requested_formats),
        ),
        source_materials=list(draft.source_materials),
        manifest=manifest,
        warnings=warnings,
    )


def validate_publish_package(result: PublishPackageResult) -> PublishPackageQualityResult:
    """校验发布包是否允许进入落盘产物。"""

    issues: list[str] = []
    warnings: list[str] = []
    if not result.short_copy.title.strip():
        issues.append("短文案标题不能为空。")
    if not result.short_copy.body.strip():
        issues.append("短文案正文不能为空。")
    if "公众号长文" in result.short_copy.title or "公众号长文" in result.short_copy.body:
        issues.append("发布包只允许图文卡片口径，不能进入公众号长文。")
    if not result.short_copy.tags:
        warnings.append("短文案未生成标签，建议补齐后再发布。")
    if result.channels != _CHANNELS:
        issues.append("发布包渠道必须固定为 xiaohongshu + wechat_xiaolushu。")
    if not result.source_materials:
        issues.append("发布包必须包含至少 1 条可回指来源材料。")
    if result.card_render.status not in {"ok", "degraded"}:
        issues.append("配图状态必须为 ok 或 degraded。")
    if not result.card_render.content_preserved:
        issues.append("配图降级时必须保留文案内容。")
    if result.card_render.status == "degraded" and not result.card_render.degraded_reason:
        warnings.append("配图降级但缺少 degraded_reason，建议补充原因。")
    return PublishPackageQualityResult(
        allowed=not issues,
        issues=issues,
        warnings=warnings,
    )


def write_publish_package(result: PublishPackageResult, out_dir: str | Path) -> Path:
    """把发布包写成目录，包含 `manifest.json` 与 `README.md`。"""

    quality = validate_publish_package(result)
    if not quality.allowed:
        raise ValueError("发布包质量门未通过：" + "；".join(quality.issues))

    target = Path(out_dir).expanduser().resolve()
    if target.exists():
        raise FileExistsError(f"目标目录已存在，apply 不覆盖：{target}")

    target.parent.mkdir(parents=True, exist_ok=True)
    target.mkdir(parents=False, exist_ok=False)

    payload = result.to_dict()
    payload["manifest"]["dry_run"] = False
    payload["quality_gate"] = quality.to_dict()
    manifest_json = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    markdown = result.to_markdown() + "\n\n" + _quality_markdown(quality)

    (target / "manifest.json").write_text(manifest_json, encoding="utf-8")
    (target / "README.md").write_text(markdown + "\n", encoding="utf-8")
    return target


def _quality_markdown(quality: PublishPackageQualityResult) -> str:
    lines = [
        "### 发布包质量门",
        f"- **允许进入发布包**: {'是' if quality.allowed else '否'}",
    ]
    if quality.issues:
        lines += ["- **阻断项**:", *[f"  - {issue}" for issue in quality.issues]]
    if quality.warnings:
        lines += ["- **提示**:", *[f"  - {warning}" for warning in quality.warnings]]
    return "\n".join(lines)


def _build_package_id(query: str, generated_at: str) -> str:
    timestamp = generated_at.replace(":", "").replace("-", "")
    slug = re.sub(r"[^\w\u4e00-\u9fff-]+", "-", query.strip().lower()).strip("-")
    if not slug:
        slug = "publish-package"
    return f"{timestamp}-{slug}"
