from __future__ import annotations

from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from graph import Page


def _coerce_date(value: Any) -> date | None:
    if value is None:
        return None
    if isinstance(value, date):
        return value
    if isinstance(value, datetime):
        return value.date()
    try:
        return datetime.strptime(str(value), "%Y-%m-%d").date()
    except ValueError:
        return None


def _is_title_only(page: Page) -> bool:
    body = page.body.strip()
    if not body:
        return False
    lines = [line.strip() for line in body.splitlines() if line.strip()]
    if len(lines) != 1:
        return False
    return lines[0].startswith("#")


def analyze_health(pages: dict[str, Page], today: date | None = None) -> list[dict[str, str]]:
    today = today or date.today()
    stale_threshold = today - timedelta(days=365)
    issues: list[dict[str, str]] = []

    for rel_path, page in sorted(pages.items()):
        raw = page.raw_text.strip()
        if not raw:
            issues.append({"path": rel_path, "type": "空文件", "detail": "文件没有任何内容，建议补充最少的主题说明。"})
            continue

        if _is_title_only(page):
            issues.append({"path": rel_path, "type": "仅有标题", "detail": "正文只有标题，建议补充背景、结论或下一步。"})

        meta_date = page.frontmatter.get("date")
        parsed_date = _coerce_date(meta_date)
        if meta_date is None:
            issues.append({"path": rel_path, "type": "缺少 date 字段", "detail": "frontmatter 未声明 `date`。"})
        elif parsed_date is None:
            issues.append({"path": rel_path, "type": "date 格式异常", "detail": "建议使用 `YYYY-MM-DD`。"})

        meta_type = page.frontmatter.get("type")
        if meta_type is None:
            issues.append({"path": rel_path, "type": "缺少 type 字段", "detail": "frontmatter 未声明 `type`。"})
        elif not str(meta_type).strip():
            issues.append({"path": rel_path, "type": "type 格式异常", "detail": "`type` 为空，建议补全分类。"})

        has_todo = "TODO" in page.raw_text or "- [ ]" in page.raw_text
        modified = datetime.fromtimestamp(page.path.stat().st_mtime).date()
        if has_todo and modified < stale_threshold:
            issues.append(
                {
                    "path": rel_path,
                    "type": "TODO 长期未更新",
                    "detail": f"包含待办标记，且最近修改早于 {stale_threshold.isoformat()}。",
                }
            )

    return issues
