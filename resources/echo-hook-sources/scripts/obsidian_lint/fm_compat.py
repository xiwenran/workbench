from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class Post:
    metadata: dict[str, Any]
    content: str


def _parse_scalar(value: str) -> Any:
    text = value.strip()
    if not text:
        return ""
    if text.startswith(("'", '"')) and text.endswith(("'", '"')) and len(text) >= 2:
        return text[1:-1]
    if text.startswith("[") and text.endswith("]"):
        inner = text[1:-1].strip()
        if not inner:
            return []
        return [item.strip().strip("'\"") for item in inner.split(",")]
    lowered = text.lower()
    if lowered in {"true", "false"}:
        return lowered == "true"
    return text


def _parse_yaml_block(block: str) -> dict[str, Any]:
    metadata: dict[str, Any] = {}
    current_key: str | None = None
    for raw_line in block.splitlines():
        line = raw_line.rstrip()
        if not line.strip():
            continue
        if line.lstrip().startswith("- ") and current_key:
            metadata.setdefault(current_key, [])
            metadata[current_key].append(_parse_scalar(line.lstrip()[2:]))
            continue
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        current_key = key.strip()
        stripped = value.strip()
        if stripped:
            metadata[current_key] = _parse_scalar(stripped)
        else:
            metadata[current_key] = []
    return metadata


def load_post(raw_text: str) -> Post:
    if raw_text.startswith("---\n") or raw_text.startswith("---\r\n"):
        lines = raw_text.splitlines()
        end_index = None
        for index in range(1, len(lines)):
            if lines[index].strip() == "---":
                end_index = index
                break
        if end_index is not None:
            meta_text = "\n".join(lines[1:end_index])
            body = "\n".join(lines[end_index + 1 :]).lstrip("\n")
            return Post(metadata=_parse_yaml_block(meta_text), content=body)
    return Post(metadata={}, content=raw_text)
