"""index_update.py — 索引页更新策略（默认 dry-run，确认后受控追加）。

Wave 2 规格 §5.4。

本模块先计算「将要追加什么」并返回字符串展示；
只有调用 apply_index_update_plan 且传入确认参数时，才会追加到已有索引页。

索引页映射：
  想法库/README.md        — 活跃想法、已升级选题、已归档想法
  选题库/README.md        — 候选选题、正在写、已发布
  分享/草稿/README.md     — 草稿状态、对应选题
  分享/已发布/README.md   — 平台、链接、发布时间、数据
  方案/内容产品/README.md — 产品方案、关联选题、发布记录
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Optional


# ---------------------------------------------------------------------------
# 索引目标常量
# ---------------------------------------------------------------------------

INDEX_PAGES: dict[str, str] = {
    "想法库":    "想法库/README.md",
    "选题库":    "选题库/README.md",
    "草稿":      "分享/草稿/README.md",
    "已发布":    "分享/已发布/README.md",
    "内容产品":  "方案/内容产品/README.md",
}

# asset_shape → 建议更新的索引页键列表
SHAPE_INDEX_TARGETS: dict[str, list[str]] = {
    "idea":             ["想法库"],
    "topic":            ["选题库"],
    "draft":            ["草稿", "选题库"],
    "published":        ["已发布"],
    "content_product":  ["内容产品", "已发布"],
}


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------

@dataclass
class IndexUpdateEntry:
    """单条索引追加建议。"""
    index_page: str          # 相对于 vault 根的路径，如 "想法库/README.md"
    section: str             # 追加到哪个区域标题（如 "## 活跃想法"）
    append_line: str         # 建议追加的 Markdown 行
    dry_run: bool = True     # 默认 dry-run；确认 apply 时会切到 False


@dataclass
class IndexUpdatePlan:
    """一次 dry-run 产生的完整索引更新计划。"""
    asset_shape: str
    title: str
    candidate_target: str
    entries: list[IndexUpdateEntry]

    def display(self) -> str:
        """返回给用户看的 dry-run 文本（中文）。"""
        if not self.entries:
            return f"[dry-run] {self.asset_shape!r} 不涉及索引页更新。"
        lines = [
            f"[dry-run] 将向以下索引页追加（asset_shape={self.asset_shape!r}，"
            f"标题={self.title!r}）：",
            "",
        ]
        for entry in self.entries:
            lines.append(f"  ▸ {entry.index_page}  →  {entry.section}")
            lines.append(f"      追加行: {entry.append_line}")
            lines.append("")
        lines.append("⚠ 以上为 dry-run 预览，尚未写入 PersonalWiki。")
        return "\n".join(lines)


class IndexWriteError(Exception):
    """索引页受控写入被拒绝。"""


@dataclass
class IndexWriteResult:
    """一次索引页受控写入结果。"""

    written_files: list[str]
    skipped_files: list[str]


# ---------------------------------------------------------------------------
# 核心函数
# ---------------------------------------------------------------------------

def build_index_update_plan(
    *,
    asset_shape: str,
    title: str,
    candidate_target: str,
    obsidian_file: Optional[str] = None,
    extra_meta: Optional[dict] = None,
    dry_run: bool = True,
) -> IndexUpdatePlan:
    """根据 asset_shape 计算索引追加建议（dry-run）。

    Args:
        asset_shape:      Wave 1 路由结果中的 asset_shape。
        title:            资产标题，用于生成追加行。
        candidate_target: 相对 vault 路径，如 "想法库/某想法.md"。
        obsidian_file:    完整 vault-relative 文件名（可选，用于 wikilink）。
        extra_meta:       附加元数据字典（平台、日期等），用于发布记录行。

    Returns:
        IndexUpdatePlan（默认 dry_run=True，不写磁盘）。
    """
    target_keys = SHAPE_INDEX_TARGETS.get(asset_shape, [])
    entries: list[IndexUpdateEntry] = []
    meta = extra_meta or {}

    # 生成 wikilink
    wikilink = f"[[{obsidian_file or candidate_target}|{title}]]"

    for key in target_keys:
        index_page = INDEX_PAGES[key]

        if key == "想法库":
            entries.append(IndexUpdateEntry(
                index_page=index_page,
                section="## 活跃想法",
                append_line=f"- {wikilink}",
                dry_run=dry_run,
            ))

        elif key == "选题库":
            status = meta.get("status", "候选")
            section = _topic_section(status)
            entries.append(IndexUpdateEntry(
                index_page=index_page,
                section=section,
                append_line=f"- {wikilink}",
                dry_run=dry_run,
            ))

        elif key == "草稿":
            topic_link = meta.get("topic_link", "")
            suffix = f"  → 选题: {topic_link}" if topic_link else ""
            entries.append(IndexUpdateEntry(
                index_page=index_page,
                section="## 草稿",
                append_line=f"- {wikilink}{suffix}",
                dry_run=dry_run,
            ))

        elif key == "已发布":
            platform = meta.get("platform", "")
            published_url = meta.get("published_url", "")
            published_at = meta.get("published_at", "")
            url_part = f" | [{platform}]({published_url})" if published_url else ""
            date_part = f" | {published_at}" if published_at else ""
            entries.append(IndexUpdateEntry(
                index_page=index_page,
                section="## 已发布",
                append_line=f"- {wikilink}{url_part}{date_part}",
                dry_run=dry_run,
            ))

        elif key == "内容产品":
            entries.append(IndexUpdateEntry(
                index_page=index_page,
                section="## 产品列表",
                append_line=f"- {wikilink}",
                dry_run=dry_run,
            ))

    return IndexUpdatePlan(
        asset_shape=asset_shape,
        title=title,
        candidate_target=candidate_target,
        entries=entries,
    )


def _topic_section(status: str) -> str:
    """将 status 映射到选题库 README 的区域标题。"""
    mapping = {
        "候选":  "## 候选选题",
        "写作中": "## 正在写",
        "已发布": "## 已发布",
    }
    return mapping.get(status, "## 候选选题")


def apply_index_update_plan(
    plan: IndexUpdatePlan,
    *,
    vault_path: str | Path,
    confirmed_by_user: bool,
) -> IndexWriteResult:
    """确认后把索引追加行写入已有 README。

    默认 dry-run；未确认硬拒。函数不扫描 vault，不创建新索引页，不覆盖整页。
    """

    if not confirmed_by_user:
        raise IndexWriteError("索引页更新必须确认后才可写。")
    vault = Path(vault_path).expanduser().resolve()
    written: list[str] = []
    skipped: list[str] = []
    for entry in plan.entries:
        entry.dry_run = False
        path = _resolve_index_page(vault, entry.index_page)
        line = entry.append_line
        if _append_once(path, section=entry.section, line=line):
            written.append(_vault_relative(vault, path))
        else:
            skipped.append(_vault_relative(vault, path))
    return IndexWriteResult(written_files=written, skipped_files=skipped)


def _resolve_index_page(vault: Path, index_page: str) -> Path:
    path = Path(index_page.strip())
    if path.is_absolute() or ".." in path.parts:
        raise IndexWriteError(f"索引页必须是 vault 相对路径：{index_page}")
    if path.suffix != ".md":
        raise IndexWriteError(f"索引页必须是 Markdown 文件：{index_page}")
    resolved = (vault / path).resolve()
    try:
        resolved.relative_to(vault)
    except ValueError:
        raise IndexWriteError(f"索引页越过 vault 边界：{index_page}")
    if not resolved.exists():
        raise IndexWriteError(f"索引页不存在，index_update 不创建新页：{index_page}")
    return resolved


def _append_once(path: Path, *, section: str, line: str) -> bool:
    content = path.read_text(encoding="utf-8")
    if _contains_exact_line_block(content, line):
        return False
    separator = "" if content.endswith("\n") else "\n"
    addition = f"{separator}\n{section}\n\n{line}\n"
    path.write_text(content + addition, encoding="utf-8")
    return True


def _contains_exact_line_block(content: str, block: str) -> bool:
    block_lines = block.splitlines()
    if not block_lines:
        return False
    content_lines = content.splitlines()
    width = len(block_lines)
    return any(
        content_lines[index:index + width] == block_lines
        for index in range(0, len(content_lines) - width + 1)
    )


def _vault_relative(vault: Path, path: Path) -> str:
    return path.resolve().relative_to(vault.resolve()).as_posix()
