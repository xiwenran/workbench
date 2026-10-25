"""card_render.py — 步骤 12 配图流（guizang）预检与软降级。

输入步骤 11 的统一图文卡片文案（Markdown 或结构化字段），输出：
- status: ok / degraded
- card_images: 当前默认 dry-run，不实际渲染图片
- missing_reason: 依赖缺失或未登记时给出原因
- content_preserved: 永远保留文案，不因配图失败中断创作流

本模块只做 guizang preflight，不做：
- 不自动发布
- 不调用外部 API
- 不引入 API key / SQLite / 向量库 / RAG
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence


_REPO_ROOT = Path(__file__).resolve().parents[2]
_SKILL_NAME = "guizang-social-card-skill"
_CHANNELS = ["xiaohongshu", "wechat_xiaolushu"]
_REQUESTED_FORMATS = ["xhs_3_4", "square_1_1"]
_DEFAULT_INSTALL_SCRIPT = _REPO_ROOT / "scripts" / "install.sh"
_DEFAULT_PROJECT_REGISTRY = _REPO_ROOT / "config" / "project-registry.yml"


@dataclass
class CardRenderContent:
    """步骤 12 所需的统一卡片文案。"""

    title: str
    body: str
    tags: list[str]
    channels: list[str] = field(default_factory=lambda: list(_CHANNELS))
    query: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "title": self.title,
            "body": self.body,
            "tags": list(self.tags),
            "channels": list(self.channels),
            "query": self.query,
        }


@dataclass
class CardRenderResult:
    """步骤 12 的 dry-run / 软降级结果。"""

    status: str
    card_images: list[str]
    missing_reason: str
    content_preserved: bool
    content: CardRenderContent
    requested_formats: list[str] = field(default_factory=lambda: list(_REQUESTED_FORMATS))
    channels: list[str] = field(default_factory=lambda: list(_CHANNELS))
    dry_run: bool = True
    skill_registered: bool = False
    skill_installed: bool = False
    node_available: bool = False
    playwright_available: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "card_images": list(self.card_images),
            "missing_reason": self.missing_reason,
            "content_preserved": self.content_preserved,
            "content": self.content.to_dict(),
            "requested_formats": list(self.requested_formats),
            "channels": list(self.channels),
            "dry_run": self.dry_run,
            "skill_registered": self.skill_registered,
            "skill_installed": self.skill_installed,
            "node_available": self.node_available,
            "playwright_available": self.playwright_available,
        }


@dataclass
class _EnvironmentProbe:
    skill_registered: bool
    skill_installed: bool
    skill_path: Path | None
    node_available: bool
    node_binary: str
    playwright_available: bool


def load_card_render_content(source: CardRenderContent | Mapping[str, Any] | str | Path) -> CardRenderContent:
    """从步骤 11 Markdown/JSON/结构化对象加载卡片文案。"""

    if isinstance(source, CardRenderContent):
        return source
    if isinstance(source, Mapping):
        return _content_from_mapping(source)

    path = Path(source).expanduser()
    text = path.read_text(encoding="utf-8")
    if path.suffix.lower() == ".json":
        return _content_from_mapping(json.loads(text))
    return _content_from_markdown(text)


def render_content_card(
    content: CardRenderContent | Mapping[str, Any] | str | Path,
    *,
    install_script_path: str | Path | None = None,
    registry_path: str | Path | None = None,
    skill_search_paths: Sequence[str | Path] | None = None,
    which: Callable[[str], str | None] = shutil.which,
    run: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> CardRenderResult:
    """执行 guizang preflight，缺依赖时返回 degraded，不中断创作流。"""

    loaded_content = load_card_render_content(content)
    env = inspect_guizang_environment(
        install_script_path=install_script_path,
        registry_path=registry_path,
        skill_search_paths=skill_search_paths,
        which=which,
        run=run,
    )
    missing_reason = _build_missing_reason(env)
    return CardRenderResult(
        status="ok" if not missing_reason else "degraded",
        card_images=[],
        missing_reason=missing_reason,
        content_preserved=True,
        content=loaded_content,
        channels=list(_CHANNELS),
        requested_formats=list(_REQUESTED_FORMATS),
        dry_run=True,
        skill_registered=env.skill_registered,
        skill_installed=env.skill_installed,
        node_available=env.node_available,
        playwright_available=env.playwright_available,
    )


def inspect_guizang_environment(
    *,
    install_script_path: str | Path | None = None,
    registry_path: str | Path | None = None,
    skill_search_paths: Sequence[str | Path] | None = None,
    which: Callable[[str], str | None] = shutil.which,
    run: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> _EnvironmentProbe:
    """检查 guizang 是否已登记/安装，以及 Node.js / Playwright 是否可用。"""

    install_path = Path(install_script_path).expanduser() if install_script_path else _DEFAULT_INSTALL_SCRIPT
    registry = Path(registry_path).expanduser() if registry_path else _DEFAULT_PROJECT_REGISTRY
    skill_paths = [
        Path(candidate).expanduser()
        for candidate in (
            skill_search_paths
            or [
                Path.home() / ".codex" / "skills" / _SKILL_NAME,
                Path.home() / ".claude" / "skills" / _SKILL_NAME,
                Path.home() / _SKILL_NAME,
            ]
        )
    ]

    registered_in_echo = any(
        _SKILL_NAME in _safe_read_text(path)
        for path in (install_path, registry)
    )
    installed_path = next((path for path in skill_paths if path.exists()), None)
    skill_registered = registered_in_echo or installed_path is not None
    skill_installed = installed_path is not None

    node_binary = which("node") or which("nodejs") or ""
    node_available = bool(node_binary)
    playwright_available = False
    if skill_registered and skill_installed and node_available:
        playwright_available = _probe_playwright(
            node_binary=node_binary,
            run=run,
            probe_roots=[installed_path, _REPO_ROOT],
        )

    return _EnvironmentProbe(
        skill_registered=skill_registered,
        skill_installed=skill_installed,
        skill_path=installed_path,
        node_available=node_available,
        node_binary=node_binary,
        playwright_available=playwright_available,
    )


def _content_from_mapping(data: Mapping[str, Any]) -> CardRenderContent:
    title = str(data.get("title", "")).strip()
    body = str(data.get("body", "")).strip()
    tags = [
        str(item).strip().lstrip("#")
        for item in (data.get("tags") or [])
        if str(item).strip()
    ]
    channels = [
        str(item).strip()
        for item in (data.get("channels") or _CHANNELS)
        if str(item).strip()
    ] or list(_CHANNELS)
    return CardRenderContent(
        title=title,
        body=body,
        tags=tags,
        channels=channels,
        query=str(data.get("query", "")).strip(),
    )


def _content_from_markdown(text: str) -> CardRenderContent:
    query_match = re.search(r"(?m)^\- \*\*主题\*\*:\s*(?P<query>.+?)\s*$", text)
    channels_match = re.search(r"(?m)^\- \*\*渠道\*\*:\s*(?P<channels>.+?)\s*$", text)
    title = _extract_section(text, "标题")
    body = _extract_section(text, "正文")
    tags_block = _extract_section(text, "标签")
    tags = [item.lstrip("#") for item in re.findall(r"#([^\s#]+)", tags_block)]
    channels = [
        item.strip()
        for item in (channels_match.group("channels").split(",") if channels_match else _CHANNELS)
        if item.strip()
    ] or list(_CHANNELS)
    return CardRenderContent(
        title=title.strip(),
        body=body.strip(),
        tags=tags,
        channels=channels,
        query=(query_match.group("query").strip() if query_match else ""),
    )


def _extract_section(text: str, heading: str) -> str:
    pattern = re.compile(
        rf"(?ms)^###\s+{re.escape(heading)}\s*\n(?P<body>.*?)(?=^###\s+\S|\Z)"
    )
    match = pattern.search(text)
    if not match:
        raise ValueError(f"缺少 {heading} 段落，无法继续 card-render。")
    return match.group("body").strip()


def _probe_playwright(
    *,
    node_binary: str,
    run: Callable[..., subprocess.CompletedProcess[str]],
    probe_roots: Sequence[Path | None],
) -> bool:
    for root in probe_roots:
        if root is None:
            continue
        try:
            proc = run(
                [node_binary, "-e", "require.resolve('playwright')"],
                cwd=str(root),
                capture_output=True,
                text=True,
                timeout=5,
            )
        except Exception:
            continue
        if getattr(proc, "returncode", 1) == 0:
            return True
    return False


def _build_missing_reason(env: _EnvironmentProbe) -> str:
    if not env.skill_registered:
        return (
            f"{_SKILL_NAME} 未登记到 Echo 安装流程，且本机 skill 路径未发现；"
            "请 clone 对应仓库后重跑 `bash scripts/install.sh`。"
        )
    if not env.skill_installed:
        return (
            f"{_SKILL_NAME} 已登记，但本机未安装；"
            "请 clone 对应仓库后重跑 `bash scripts/install.sh`。"
        )
    if not env.node_available:
        return "Node.js 不可用；guizang 依赖 Node.js 运行环境。"
    if not env.playwright_available:
        return "Playwright 环境不可用；请先在 guizang skill 目录完成依赖安装。"
    return ""


def _safe_read_text(path: Path) -> str:
    try:
        if path.exists():
            return path.read_text(encoding="utf-8")
    except OSError:
        return ""
    return ""
