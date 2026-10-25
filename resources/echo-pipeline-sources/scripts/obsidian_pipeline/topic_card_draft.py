"""topic_card_draft.py — 从选题库进入图文卡片创作流。

闸门 4.2 范围：
- 从 Obsidian 选题库读取 selected/drafting 选题；
- 复用 content_draft 生成统一图文卡片短文案；
- 确认后只写入 分享/草稿/，并把选题状态流转为 drafting；
- 不做公众号长文，不发布，不写 compiled 正文。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

from scripts.obsidian_pipeline.content_draft import ContentDraftResult, generate_content_draft
from scripts.obsidian_pipeline.topic_flow import (
    TopicItem,
    list_topic_items,
    transition_topic_status,
)


_DEFAULT_SOURCE_STATUSES = ("selected", "drafting")
_DRAFT_DIR = Path("分享") / "草稿"


@dataclass
class TopicCardDraftResult:
    """从选题到图文卡片草稿的一次编排结果。"""

    topic: TopicItem
    draft: ContentDraftResult
    applied: bool = False
    written_path: str = ""
    topic_status_after: str = ""
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "topic": self.topic.to_dict(),
            "draft": self.draft.to_dict(),
            "applied": self.applied,
            "written_path": self.written_path,
            "topic_status_after": self.topic_status_after,
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        lines = [
            "## 选题图文卡片草稿",
            "",
            f"- **选题文件**: `{self.topic.path}`",
            f"- **选题状态**: `{self.topic.status}`",
            f"- **已写入草稿**: {'是' if self.applied else '否'}",
        ]
        if self.written_path:
            lines.append(f"- **草稿路径**: `{self.written_path}`")
        if self.topic_status_after:
            lines.append(f"- **选题新状态**: `{self.topic_status_after}`")
        lines += ["", self.draft.to_markdown()]
        if self.warnings:
            lines += ["", "### 编排提示", *[f"- {warning}" for warning in self.warnings]]
        return "\n".join(lines)


def generate_topic_card_draft(
    *,
    vault_path: str | Path,
    topic_path: str | Path | None = None,
    out_path: str | Path | None = None,
    apply: bool = False,
    max_sources: int = 3,
    max_candidates: int = 20,
) -> TopicCardDraftResult:
    """从选题库选题生成图文卡片短草稿。"""

    vault = Path(vault_path).expanduser().resolve()
    topic = _load_topic(vault, topic_path)
    draft = generate_content_draft(
        topic.title,
        vault_path=vault,
        max_sources=max_sources,
        max_candidates=max_candidates,
    )
    warnings = list(draft.warnings)
    if "公众号长文" in draft.to_markdown():
        raise ValueError("图文卡片创作流不得生成公众号长文口径。")

    result = TopicCardDraftResult(topic=topic, draft=draft, warnings=warnings)
    if not apply:
        result.warnings.append("dry-run：未写入分享/草稿，也未改变选题状态。")
        return result

    target = _resolve_draft_out_path(vault, topic, out_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("x", encoding="utf-8") as handle:
        handle.write(_render_draft_file(result))
    status = transition_topic_status(
        vault_path=vault,
        topic_path=topic.path,
        new_status="drafting",
        apply=True,
    )
    result.applied = True
    result.written_path = str(target)
    result.topic_status_after = status.new_status
    return result


def _load_topic(vault: Path, topic_path: str | Path | None) -> TopicItem:
    topics = list_topic_items(
        vault_path=vault,
        statuses=[],
        max_items=500,
    ).topics
    if topic_path:
        wanted = Path(topic_path).as_posix()
        for item in topics:
            if item.path == wanted:
                return _assert_usable_topic(item)
        raise FileNotFoundError(f"选题不存在：{wanted}")

    for item in topics:
        if item.status in _DEFAULT_SOURCE_STATUSES:
            return item
    raise FileNotFoundError("没有可进入创作流的 selected/drafting 选题。")


def _assert_usable_topic(item: TopicItem) -> TopicItem:
    if item.status not in _DEFAULT_SOURCE_STATUSES:
        raise ValueError(
            f"选题状态为 {item.status!r}，不能进入创作流；请先流转为 selected。"
        )
    return item


def _resolve_draft_out_path(
    vault: Path,
    topic: TopicItem,
    out_path: str | Path | None,
) -> Path:
    if out_path:
        candidate = Path(out_path).expanduser()
        if not candidate.is_absolute():
            candidate = vault / candidate
    else:
        candidate = vault / _DRAFT_DIR / f"{_slugify(topic.title or Path(topic.path).stem)}.md"
    resolved = candidate.resolve()
    try:
        rel = resolved.relative_to(vault)
    except ValueError as exc:
        raise ValueError("图文卡片草稿只能写入当前 vault。") from exc
    if rel.parent != _DRAFT_DIR:
        raise ValueError("图文卡片草稿只能写入 分享/草稿/ 下的直接 Markdown 文件。")
    if resolved.suffix != ".md":
        raise ValueError("图文卡片草稿输出必须是 .md 文件。")
    if resolved.exists():
        raise FileExistsError(f"图文卡片草稿已存在，不覆盖：{resolved}")
    return resolved


def _render_draft_file(result: TopicCardDraftResult) -> str:
    return "\n".join([
        "---",
        f"title: {result.draft.title}",
        "obsidian_layer: topic",
        "asset_shape: draft",
        "status: drafting",
        f"source_topic: {result.topic.path}",
        "channels: [xiaohongshu, wechat_xiaolushu]",
        "---",
        "",
        result.draft.to_markdown(),
        "",
    ])


def _slugify(text: str) -> str:
    cleaned = re.sub(r"[\\/:*?\"<>|#\[\]]+", "-", text.strip())
    cleaned = re.sub(r"\s+", "-", cleaned).strip(".- ")
    return (cleaned or "topic-card-draft")[:60]
