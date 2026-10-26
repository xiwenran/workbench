from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Any

from fm_compat import load_post
from nx_compat import nx

WIKILINK_RE = re.compile(r"\[\[([^\]]+)\]\]")


@dataclass(slots=True)
class Page:
    path: Path
    rel_path: str
    stem_path: str
    title: str
    frontmatter: dict[str, Any]
    body: str
    raw_text: str
    wikilinks: list[str]

    @property
    def parent_dir(self) -> str:
        parent = Path(self.rel_path).parent.as_posix()
        return "" if parent == "." else parent

    @property
    def top_level_dir(self) -> str:
        parts = Path(self.rel_path).parts
        return parts[0] if len(parts) > 1 else ""

    @property
    def page_type(self) -> str:
        value = self.frontmatter.get("type")
        return str(value).strip() if value is not None else ""


def normalize_link_target(raw_target: str) -> str:
    target = raw_target.strip()
    target = target.split("|", 1)[0].strip()
    target = target.split("#", 1)[0].strip()
    if target.endswith(".md"):
        target = target[:-3]
    return target


def extract_wikilinks(text: str) -> list[str]:
    return [match.group(1).strip() for match in WIKILINK_RE.finditer(text)]


def _iter_markdown_files(vault: Path) -> list[Path]:
    files: list[Path] = []
    for path in vault.rglob("*.md"):
        rel = path.relative_to(vault)
        parts = rel.parts
        if any(part.startswith(".") for part in parts):
            continue
        if parts and parts[0] == "_lint-reports":
            continue
        if parts and parts[0] == "_templates":
            continue
        files.append(path)
    return sorted(files)


def load_pages(vault: Path) -> dict[str, Page]:
    pages: dict[str, Page] = {}
    for path in _iter_markdown_files(vault):
        raw_text = path.read_text(encoding="utf-8", errors="ignore")
        post = load_post(raw_text)
        rel_path = path.relative_to(vault).as_posix()
        stem_path = path.relative_to(vault).with_suffix("").as_posix()
        title = str(post.metadata.get("title") or path.stem)
        pages[rel_path] = Page(
            path=path,
            rel_path=rel_path,
            stem_path=stem_path,
            title=title,
            frontmatter=dict(post.metadata),
            body=post.content,
            raw_text=raw_text,
            wikilinks=extract_wikilinks(post.content),
        )
    return pages


def _build_lookup(pages: dict[str, Page]) -> dict[str, list[str]]:
    lookup: dict[str, list[str]] = {}
    for rel_path, page in pages.items():
        candidates = {
            page.stem_path,
            Path(page.stem_path).name,
            rel_path,
            page.title,
        }
        for candidate in candidates:
            key = candidate.strip().replace("\\", "/")
            lookup.setdefault(key, []).append(rel_path)
    return lookup


def resolve_wikilink(source: Page, raw_target: str, lookup: dict[str, list[str]]) -> str | None:
    target = normalize_link_target(raw_target)
    if not target:
        return None

    normalized = target.replace("\\", "/")
    candidates: list[str] = []
    if normalized.startswith("../") or "/" in normalized:
        parent = Path(source.stem_path).parent
        relative = parent.joinpath(normalized).as_posix()
        while "/./" in relative:
            relative = relative.replace("/./", "/")
        candidates.extend([relative, Path(relative).name])
    candidates.extend([normalized, Path(normalized).name])

    for candidate in candidates:
        matches = lookup.get(candidate, [])
        if len(matches) == 1:
            return matches[0]
        if matches:
            exact = [match for match in matches if Path(match).with_suffix("").as_posix() == candidate]
            if len(exact) == 1:
                return exact[0]
    return None


def build_graph(vault: Path) -> tuple[nx.DiGraph, dict[str, Page]]:
    pages = load_pages(vault)
    graph = nx.DiGraph()
    for rel_path, page in pages.items():
        graph.add_node(rel_path, page=page)

    lookup = _build_lookup(pages)
    for rel_path, page in pages.items():
        for link in page.wikilinks:
            target = resolve_wikilink(page, link, lookup)
            if not target or target == rel_path or target not in pages:
                continue
            graph.add_edge(rel_path, target, raw=link)
    return graph, pages
