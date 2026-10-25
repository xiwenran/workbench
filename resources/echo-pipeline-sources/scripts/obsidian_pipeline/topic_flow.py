"""topic_flow.py — Obsidian 选题库读取与状态流转。

闸门 4.1 范围：
- 从 PersonalWiki/选题库 读取既有选题；
- 在用户确认后只更新选题 frontmatter 的 status；
- 不写 compiled 正文、不发布、不调飞书 API。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path


TOPIC_STATUSES = ("candidate", "selected", "drafting", "published", "archived")
_TOPIC_DIR = Path("选题库")
_SKIP_DIRS = {".git", ".obsidian", "_templates"}


@dataclass
class TopicItem:
    """选题库中的一条选题。"""

    path: str
    title: str
    status: str
    tags: list[str] = field(default_factory=list)
    summary: str = ""

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "title": self.title,
            "status": self.status,
            "tags": list(self.tags),
            "summary": self.summary,
        }


@dataclass
class TopicFlowResult:
    """选题库读取结果。"""

    vault_path: str
    topics: list[TopicItem] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "vault_path": self.vault_path,
            "topics": [item.to_dict() for item in self.topics],
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        lines = [
            "## 选题库读取结果",
            "",
            f"- **vault**: `{self.vault_path}`",
            f"- **选题数量**: {len(self.topics)}",
            "",
        ]
        if not self.topics:
            lines.append("未找到匹配选题。")
        else:
            for index, item in enumerate(self.topics, start=1):
                tags = ", ".join(item.tags) if item.tags else "-"
                lines.append(f"{index}. **{item.title or item.path}**")
                lines.append(f"   - 文件：`{item.path}`")
                lines.append(f"   - 状态：`{item.status}`")
                lines.append(f"   - 标签：{tags}")
                if item.summary:
                    lines.append(f"   - 摘要：{item.summary}")
        if self.warnings:
            lines += ["", "提示：", *[f"- {warning}" for warning in self.warnings]]
        return "\n".join(lines)


@dataclass
class TopicTransitionResult:
    """选题状态流转结果。"""

    path: str
    old_status: str
    new_status: str
    applied: bool
    written_path: str = ""
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "old_status": self.old_status,
            "new_status": self.new_status,
            "applied": self.applied,
            "written_path": self.written_path,
            "warnings": list(self.warnings),
        }

    def to_markdown(self) -> str:
        lines = [
            "## 选题状态流转",
            "",
            f"- **文件**: `{self.path}`",
            f"- **原状态**: `{self.old_status}`",
            f"- **新状态**: `{self.new_status}`",
            f"- **已写入**: {'是' if self.applied else '否'}",
        ]
        if self.written_path:
            lines.append(f"- **写入路径**: `{self.written_path}`")
        if self.warnings:
            lines += ["", "提示：", *[f"- {warning}" for warning in self.warnings]]
        return "\n".join(lines)


def list_topic_items(
    *,
    vault_path: str | Path,
    statuses: list[str] | tuple[str, ...] | None = None,
    max_items: int = 20,
) -> TopicFlowResult:
    """读取 Obsidian 选题库。"""

    vault = Path(vault_path).expanduser().resolve()
    warnings: list[str] = []
    if not vault.exists():
        return TopicFlowResult(str(vault), warnings=[f"vault 不存在：{vault}"])

    wanted = _normalize_status_filter(statuses)
    topic_dir = vault / _TOPIC_DIR
    if not topic_dir.exists():
        return TopicFlowResult(str(vault), warnings=[f"选题库不存在：{topic_dir}"])

    topics: list[TopicItem] = []
    for path in sorted(topic_dir.rglob("*.md")):
        rel = path.relative_to(vault)
        if any(part in _SKIP_DIRS for part in rel.parts):
            continue
        try:
            content = path.read_text(encoding="utf-8", errors="ignore")
        except OSError as exc:
            warnings.append(f"读取失败：{rel.as_posix()} ({exc})")
            continue
        frontmatter, body = _split_frontmatter(content)
        status = _normalize_status(_as_str(frontmatter.get("status")) or "candidate")
        if wanted and status not in wanted:
            continue
        topics.append(
            TopicItem(
                path=rel.as_posix(),
                title=_as_str(frontmatter.get("title")) or path.stem,
                status=status,
                tags=_as_list(frontmatter.get("tags")),
                summary=_first_content_line(body),
            )
        )

    topics.sort(key=lambda item: (_status_rank(item.status), item.path))
    return TopicFlowResult(str(vault), topics=topics[: max(1, max_items)], warnings=warnings)


def transition_topic_status(
    *,
    vault_path: str | Path,
    topic_path: str | Path,
    new_status: str,
    apply: bool = False,
) -> TopicTransitionResult:
    """在确认后更新选题状态。

    apply=False 时只返回将要发生的流转，不写文件。
    apply=True 时真实写入 topic 文件 frontmatter，且只允许选题库下的 Markdown 文件。
    """

    vault = Path(vault_path).expanduser().resolve()
    target = _resolve_topic_path(vault, topic_path)
    normalized_new = _normalize_status(new_status)
    content = target.read_text(encoding="utf-8", errors="ignore")
    frontmatter, body = _split_frontmatter(content)
    old_status = _normalize_status(_as_str(frontmatter.get("status")) or "candidate")
    result = TopicTransitionResult(
        path=target.relative_to(vault).as_posix(),
        old_status=old_status,
        new_status=normalized_new,
        applied=False,
    )
    if old_status == normalized_new:
        result.warnings.append("状态未变化。")
        return result
    if not apply:
        result.warnings.append("dry-run：未写入文件；确认后传 apply=True。")
        return result

    frontmatter["status"] = normalized_new
    frontmatter["updated_at"] = datetime.now(timezone.utc).isoformat()
    updated = _join_frontmatter(frontmatter, body)
    target.write_text(updated, encoding="utf-8")
    result.applied = True
    result.written_path = str(target)
    return result


def _normalize_status_filter(
    statuses: list[str] | tuple[str, ...] | None,
) -> set[str]:
    if not statuses:
        return set()
    return {_normalize_status(item) for item in statuses if str(item).strip()}


def _normalize_status(status: str) -> str:
    normalized = status.strip().lower().replace(" ", "_")
    if normalized not in TOPIC_STATUSES:
        raise ValueError(
            f"选题状态不合法：{status!r}。合法值：{', '.join(TOPIC_STATUSES)}"
        )
    return normalized


def _resolve_topic_path(vault: Path, topic_path: str | Path) -> Path:
    candidate = Path(topic_path).expanduser()
    if not candidate.is_absolute():
        candidate = vault / candidate
    resolved = candidate.resolve()
    try:
        rel = resolved.relative_to(vault)
    except ValueError as exc:
        raise ValueError("选题状态流转只允许操作当前 vault 内文件。") from exc
    if rel.parts[:1] != (_TOPIC_DIR.as_posix(),) and rel.parts[:1] != (str(_TOPIC_DIR),):
        raise ValueError("选题状态流转只允许操作 选题库/ 下的文件。")
    if resolved.suffix != ".md":
        raise ValueError("选题状态流转只允许操作 Markdown 文件。")
    if not resolved.exists():
        raise FileNotFoundError(f"选题文件不存在：{resolved}")
    if any(part in _SKIP_DIRS for part in rel.parts):
        raise ValueError("选题状态流转拒绝 .git/.obsidian/_templates 路径。")
    return resolved


def _split_frontmatter(content: str) -> tuple[dict[str, str | list[str]], str]:
    if not content.startswith("---\n"):
        return {}, content
    end = content.find("\n---", 4)
    if end == -1:
        return {}, content
    block = content[4:end].splitlines()
    body = content[end + 4 :].lstrip("\n")
    parsed: dict[str, str | list[str]] = {}
    current_key = ""
    for line in block:
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("- ") and current_key:
            existing = parsed.setdefault(current_key, [])
            if isinstance(existing, list):
                existing.append(_clean_scalar(stripped[2:]))
            continue
        if ":" not in stripped:
            continue
        key, value = stripped.split(":", 1)
        current_key = key.strip()
        parsed[current_key] = _parse_value(value.strip())
    return parsed, body


def _join_frontmatter(frontmatter: dict[str, str | list[str]], body: str) -> str:
    lines = ["---"]
    for key, value in frontmatter.items():
        if isinstance(value, list):
            if not value:
                lines.append(f"{key}: []")
            else:
                lines.append(f"{key}: [{', '.join(value)}]")
        else:
            lines.append(f"{key}: {value}")
    lines += ["---", ""]
    if body:
        lines.append(body.rstrip())
        lines.append("")
    return "\n".join(lines)


def _parse_value(value: str) -> str | list[str]:
    if not value:
        return ""
    if value.startswith("[") and value.endswith("]"):
        inner = value[1:-1].strip()
        if not inner:
            return []
        return [_clean_scalar(item) for item in inner.split(",")]
    return _clean_scalar(value)


def _clean_scalar(value: str) -> str:
    return value.strip().strip("\"'")


def _as_str(value: object) -> str:
    return value if isinstance(value, str) else ""


def _as_list(value: object) -> list[str]:
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def _first_content_line(body: str) -> str:
    for line in body.splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("#"):
            return stripped[:120]
    return ""


def _status_rank(status: str) -> int:
    order = {
        "selected": 0,
        "drafting": 1,
        "candidate": 2,
        "published": 3,
        "archived": 4,
    }
    return order.get(status, 99)
