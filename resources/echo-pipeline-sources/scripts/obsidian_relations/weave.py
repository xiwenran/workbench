"""weave.py — 往回织 L1 / L2 / L3 分层建议。

Wave 2 规格 §5.6。

三级分层：
  L1  同一资产链条内直接关联（topic→draft→published）
      → 可自动补 link（仅处理显式已知关联）
  L2  同主题跨目录关联（content_product→topic→source）
      → 只建议，必须人工确认
  L3  判断变更 / 跨认知层抽象关联
      → 列受影响页、建议改段、理由和风险；用户确认后才可受控追加

本模块可只读扫描 vault 生成 L2/L3 建议，不触发飞书 API。
写入函数只处理显式传入的已知关联，不自动改 PersonalWiki。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
import re
from typing import Optional


# ---------------------------------------------------------------------------
# 枚举
# ---------------------------------------------------------------------------

class WeaveLevel(Enum):
    L1 = "L1"   # 直接链条，dry-run 后可确认
    L2 = "L2"   # 同主题跨目录，只建议
    L3 = "L3"   # 跨项目/跨认知层，用户确认后才可写 compiled


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------

@dataclass
class WeaveSuggestion:
    """一条往回织建议。"""
    level: WeaveLevel
    from_file: str           # 源文件（vault-relative）
    to_file: str             # 目标文件（vault-relative）
    relation_key: str        # related 中的键，如 "drafts" / "topics"
    description: str         # 人类可读说明
    auto_writable: bool      # True 仅 L1；L2/L3 始终为 False

    def display(self) -> str:
        tag = "[可 dry-run 确认写入]" if self.auto_writable else "[需人工确认，不自动写]"
        return (
            f"{self.level.value} {tag}\n"
            f"  {self.from_file}\n"
            f"  → related.{self.relation_key}: [[{self.to_file}]]\n"
            f"  说明: {self.description}"
        )


@dataclass
class WeavePlan:
    """一次 weave 产生的完整建议列表。"""
    suggestions: list[WeaveSuggestion]

    def display(self) -> str:
        if not self.suggestions:
            return "[dry-run] 未发现需要往回织的关联。"
        lines = [
            "[dry-run] 往回织建议（L1 可确认后写入；L2/L3 仅建议）：",
            "",
        ]
        for s in self.suggestions:
            lines.append(s.display())
            lines.append("")
        lines.append("⚠ 以上为 dry-run 预览，尚未写入 PersonalWiki。")
        return "\n".join(lines)

    def l1_only(self) -> "WeavePlan":
        """返回只含 L1 建议的子计划。"""
        return WeavePlan([s for s in self.suggestions if s.level == WeaveLevel.L1])

    def by_level(self, level: WeaveLevel) -> list[WeaveSuggestion]:
        return [s for s in self.suggestions if s.level == level]


class WeaveWriteError(Exception):
    """往回织受控写入被拒绝。"""


@dataclass
class WeaveWriteResult:
    """一次受控写入的结果。"""

    written_files: list[str] = field(default_factory=list)
    skipped_files: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class CompiledUpdateCandidate:
    """已知 compiled 目标及原因。"""
    target_file: str
    reason: str


@dataclass
class CompiledUpdateSuggestion:
    """compiled 层正文更新建议。

    只表达“建议更新哪几页 + 为什么”，绝不自动改正文。
    """

    source_file: str
    target_file: str
    reason: str
    auto_writable: bool = field(default=False, init=False)

    def display(self) -> str:
        return (
            f"建议更新页: {self.target_file}\n"
            f"  原因: {self.reason}\n"
            "  状态: 不自动写，需人工确认，compiled 正文零改动"
        )


@dataclass(frozen=True)
class L3CompiledUpdateCandidate:
    """L3 判断变更候选：只描述建议，不自动写。"""

    target_file: str
    suggested_section: str
    reason: str
    risk: str


@dataclass(frozen=True)
class CompiledUpdateWrite:
    """确认后可追加到 compiled 正文的 L3 受控更新。"""

    source_file: str
    target_file: str
    suggested_section: str
    reason: str
    risk: str
    auto_writable: bool = field(default=False, init=False)

    def display(self) -> str:
        return (
            f"受影响页: {self.target_file}\n"
            f"  建议改段: {self.suggested_section}\n"
            f"  理由: {self.reason}\n"
            f"  风险: {self.risk}\n"
            "  状态: L3，必须用户确认后才可写 compiled 正文"
        )


@dataclass
class CompiledSuggestionPlan:
    """一次 compiled 建议清单。"""

    source_file: str
    suggestions: list[CompiledUpdateSuggestion]

    def display(self) -> str:
        if not self.suggestions:
            return "[dry-run] 未发现 compiled 建议；不自动写，需人工确认，compiled 正文零改动。"
        lines = [
            "[dry-run] compiled 建议清单（不自动写 / 需人工确认 / compiled 正文零改动）",
            f"来源文件: {self.source_file}",
            "",
        ]
        for index, suggestion in enumerate(self.suggestions, start=1):
            lines.append(f"{index}. {suggestion.display()}")
            lines.append("")
        return "\n".join(lines).rstrip()


@dataclass
class L3CompiledUpdatePlan:
    """L3 compiled 更新建议清单。"""

    source_file: str
    suggestions: list[CompiledUpdateWrite]

    def display(self) -> str:
        if not self.suggestions:
            return "[dry-run] 未发现 L3 判断变更；不写 compiled 正文。"
        lines = [
            "[dry-run] L3 判断变更建议（必须用户确认后才可写 compiled 正文）",
            f"来源文件: {self.source_file}",
            "",
        ]
        for index, suggestion in enumerate(self.suggestions, start=1):
            lines.append(f"{index}. {suggestion.display()}")
            lines.append("")
        return "\n".join(lines).rstrip()


# ---------------------------------------------------------------------------
# 核心推理函数
# ---------------------------------------------------------------------------

def suggest_weave(
    *,
    asset_shape: str,
    obsidian_file: str,
    vault_path: Optional[str | Path] = None,
    related_topics: Optional[list[str]] = None,
    related_drafts: Optional[list[str]] = None,
    related_published: Optional[list[str]] = None,
    related_sources: Optional[list[str]] = None,
    related_projects: Optional[list[str]] = None,
    related_decisions: Optional[list[str]] = None,
    compiled_update_candidates: Optional[list[CompiledUpdateCandidate]] = None,
) -> WeavePlan:
    """根据资产形态和已知关联，生成往回织建议。

    只推断，不写入。L1 只来自显式传入的已知关联；vault 扫描结果只生成 L2/L3。
    """
    suggestions: list[WeaveSuggestion] = []

    # ---- L1 直接链条 --------------------------------------------------------
    # draft → published（draft 能看到对应 published，反之亦然）
    if asset_shape == "draft" and related_published:
        for pub in related_published:
            suggestions.append(WeaveSuggestion(
                level=WeaveLevel.L1,
                from_file=pub.strip("[[]]"),
                to_file=obsidian_file,
                relation_key="drafts",
                description=f"published 记录回指对应草稿 {obsidian_file}",
                auto_writable=True,
            ))

    # topic → draft（选题能看到从它产生的草稿）
    if asset_shape == "draft" and related_topics:
        for topic in related_topics:
            suggestions.append(WeaveSuggestion(
                level=WeaveLevel.L1,
                from_file=topic.strip("[[]]"),
                to_file=obsidian_file,
                relation_key="drafts",
                description=f"选题 {topic} 回指从它产生的草稿 {obsidian_file}",
                auto_writable=True,
            ))

    # idea → topic（想法能看到从它升级的选题）
    if asset_shape == "topic" and related_projects:
        # related_projects 在 idea 中常用于指向 parent idea（复用 projects 键）
        pass  # idea→topic 方向由 idea 节点的 related.topics 承载，不从 topic 侧推断

    # published → draft（发布记录回指草稿）
    if asset_shape == "published" and related_drafts:
        for draft in related_drafts:
            suggestions.append(WeaveSuggestion(
                level=WeaveLevel.L1,
                from_file=obsidian_file,
                to_file=draft.strip("[[]]"),
                relation_key="drafts",
                description=f"published 记录回指原草稿 {draft}",
                auto_writable=True,
            ))

    # ---- L2 同主题跨目录 ----------------------------------------------------
    # content_product → topic（产品方案关联对应选题）
    if asset_shape == "content_product" and related_topics:
        for topic in related_topics:
            suggestions.append(WeaveSuggestion(
                level=WeaveLevel.L2,
                from_file=topic.strip("[[]]"),
                to_file=obsidian_file,
                relation_key="projects",
                description=f"选题 {topic} 关联到内容产品方案 {obsidian_file}（跨目录，建议人工确认）",
                auto_writable=False,
            ))

    # source → 任何引用它的资产（source 自身被多处引用，不自动反向织）
    if related_sources:
        for source in related_sources:
            suggestions.append(WeaveSuggestion(
                level=WeaveLevel.L2,
                from_file=source.strip("[[]]"),
                to_file=obsidian_file,
                relation_key="topics",  # 泛化：从 source 角度看哪些资产用了它
                description=f"来源 {source} 被 {obsidian_file} 引用（建议人工在 source 侧补 related）",
                auto_writable=False,
            ))

    # ---- L3 跨项目/跨认知层 -------------------------------------------------
    # engineering_project → cognition_experience（工程经验提炼到认知层）
    if asset_shape == "engineering_project" and related_decisions:
        for decision in related_decisions:
            suggestions.append(WeaveSuggestion(
                level=WeaveLevel.L3,
                from_file=obsidian_file,
                to_file=decision.strip("[[]]"),
                relation_key="decisions",
                description=(
                    f"工程项目 {obsidian_file} 关联到 {decision}，"
                    "可考虑提炼跨项目认知经验（L3，绝不自动写）"
                ),
                auto_writable=False,
            ))

    suggestions.extend(_scan_vault_suggestions(vault_path=vault_path, obsidian_file=obsidian_file))

    compiled_plan = suggest_compiled_updates(
        obsidian_file=obsidian_file,
        compiled_update_candidates=compiled_update_candidates,
    )
    for compiled_suggestion in compiled_plan.suggestions:
        suggestions.append(WeaveSuggestion(
            level=WeaveLevel.L2,
            from_file=compiled_suggestion.source_file,
            to_file=compiled_suggestion.target_file,
            relation_key="compiled_update_candidates",
            description=(
                f"建议更新页 {compiled_suggestion.target_file}："
                f"{compiled_suggestion.reason}；不自动写 compiled 正文，需人工确认。"
            ),
            auto_writable=False,
        ))

    return WeavePlan(suggestions=suggestions)


def suggest_compiled_updates(
    *,
    obsidian_file: str,
    compiled_update_candidates: Optional[list[CompiledUpdateCandidate]] = None,
) -> CompiledSuggestionPlan:
    """根据已知关联生成 compiled 建议清单。

    输入只依赖当前文件与显式传入的目标/原因，不扫描 vault，不改正文。
    """

    suggestions = [
        CompiledUpdateSuggestion(
            source_file=obsidian_file,
            target_file=candidate.target_file,
            reason=candidate.reason,
        )
        for candidate in (compiled_update_candidates or [])
    ]
    return CompiledSuggestionPlan(source_file=obsidian_file, suggestions=suggestions)


def suggest_l3_compiled_updates(
    *,
    source_file: str,
    candidates: Optional[list[L3CompiledUpdateCandidate]] = None,
    daily_limit: int = 3,
) -> L3CompiledUpdatePlan:
    """根据已知关联生成 L3 判断变更建议。

    不扫描 vault，不写 compiled。每日 L3 阈值默认 3 条。
    """

    safe_candidates = candidates or []
    if len(safe_candidates) > daily_limit:
        raise WeaveWriteError(f"L3 每日最多 {daily_limit} 条；当前 {len(safe_candidates)} 条。")
    suggestions = [
        CompiledUpdateWrite(
            source_file=source_file,
            target_file=candidate.target_file,
            suggested_section=candidate.suggested_section,
            reason=candidate.reason,
            risk=candidate.risk,
        )
        for candidate in safe_candidates
    ]
    return L3CompiledUpdatePlan(source_file=source_file, suggestions=suggestions)


def apply_l1_weave(plan: WeavePlan, *, vault_path: str | Path) -> WeaveWriteResult:
    """把 L1 直接关联追加到已有页面。

    L1 是唯一自动写层；L2/L3 一律跳过。函数只处理显式传入的已知关联，
    不扫描 vault，不创建新页面，不覆盖原文。
    """

    vault = Path(vault_path).expanduser().resolve()
    result = WeaveWriteResult()
    for suggestion in plan.suggestions:
        if suggestion.level != WeaveLevel.L1 or not suggestion.auto_writable:
            result.warnings.append(f"跳过非 L1 自动写建议：{suggestion.from_file}")
            continue
        target_path = _resolve_vault_markdown(vault, suggestion.from_file, must_exist=True)
        line = (
            f"- related.{suggestion.relation_key}: [[{suggestion.to_file}]]"
            f"（{suggestion.description}）"
        )
        if _append_once(target_path, section="## 往回织 L1 关联", line=line):
            result.written_files.append(_vault_relative(vault, target_path))
        else:
            result.skipped_files.append(_vault_relative(vault, target_path))
    return result


def apply_l3_compiled_update(
    suggestion: CompiledUpdateWrite,
    *,
    vault_path: str | Path,
    confirmed_by_user: bool,
) -> WeaveWriteResult:
    """确认后向 compiled 页追加 L3 建议段。

    这是 compiled 正文写入的唯一受控入口：未确认硬拒；确认后也只追加
    “来源 / 建议改段 / 理由 / 风险”段落，不做自动改写。
    """

    if not confirmed_by_user:
        raise WeaveWriteError("L3 compiled 更新必须用户确认后才可写。")
    vault = Path(vault_path).expanduser().resolve()
    target_path = _resolve_vault_markdown(vault, suggestion.target_file, must_exist=True)
    rel = _vault_relative(vault, target_path)
    if not _is_compiled_target(rel):
        raise WeaveWriteError(f"L3 只能写 compiled 目录：{rel}")

    line = (
        f"- 来源: [[{suggestion.source_file}]]\n"
        f"  建议改段: {suggestion.suggested_section}\n"
        f"  理由: {suggestion.reason}\n"
        f"  风险: {suggestion.risk}"
    )
    result = WeaveWriteResult()
    if _append_once(target_path, section="## 往回织 L3 更新", line=line):
        result.written_files.append(rel)
    else:
        result.skipped_files.append(rel)
    return result


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def weave_level_policy() -> dict[str, str]:
    """返回三级策略说明字典（用于文档生成）。"""
    return {
        WeaveLevel.L1.value: "同一资产链条内直接关联。dry-run 后可确认写入。",
        WeaveLevel.L2.value: "同主题跨目录关联。只建议，必须人工确认，不自动写入。",
        WeaveLevel.L3.value: "跨项目 / 跨认知层抽象关联。不自动写，必须用户确认后才可写 compiled。",
    }


def _scan_vault_suggestions(
    *,
    vault_path: Optional[str | Path],
    obsidian_file: str,
) -> list[WeaveSuggestion]:
    if vault_path is None:
        return []
    vault = Path(vault_path).expanduser().resolve()
    target_rel = _normalize_vault_link_target(obsidian_file)
    target_names = _vault_link_aliases(target_rel)
    if not target_rel:
        return []

    suggestions: list[WeaveSuggestion] = []
    seen: set[tuple[WeaveLevel, str, str]] = set()
    for path in vault.rglob("*.md"):
        if not path.is_file():
            continue
        relative = _vault_relative(vault, path)
        if _normalize_vault_link_target(relative) == target_rel:
            continue
        content = path.read_text(encoding="utf-8")
        if not _markdown_references_target(content, target_names):
            continue

        level = WeaveLevel.L3 if _is_compiled_target(relative) else WeaveLevel.L2
        relation_key = "compiled_backlinks" if level == WeaveLevel.L3 else "backlinks"
        description = (
            f"{relative} 在 Markdown 中引用了 {obsidian_file}；"
            "仅生成建议，不自动写入。"
        )
        key = (level, relative, relation_key)
        if key in seen:
            continue
        seen.add(key)
        suggestions.append(WeaveSuggestion(
            level=level,
            from_file=relative,
            to_file=obsidian_file,
            relation_key=relation_key,
            description=description,
            auto_writable=False,
        ))
    return suggestions


def _markdown_references_target(content: str, target_names: set[str]) -> bool:
    for match in re.finditer(r"\[\[([^\]]+)\]\]", content):
        raw_target = match.group(1)
        normalized = _normalize_vault_link_target(raw_target)
        if normalized in target_names:
            return True
    return False


def _normalize_vault_link_target(raw_target: str) -> str:
    target = raw_target.strip()
    if not target:
        return ""
    target = target.split("|", 1)[0].split("#", 1)[0].strip()
    if not target:
        return ""
    path = Path(target)
    if path.suffix != ".md":
        path = path.with_suffix(".md")
    return path.as_posix()


def _vault_link_aliases(target_rel: str) -> set[str]:
    path = Path(target_rel)
    aliases = {target_rel}
    aliases.add(path.name)
    aliases.add(path.stem)
    return {alias for alias in aliases if alias}


def _resolve_vault_markdown(vault: Path, relative_file: str, *, must_exist: bool) -> Path:
    raw = relative_file.strip()
    if not raw:
        raise WeaveWriteError("目标文件为空。")
    path = Path(raw)
    if path.is_absolute() or ".." in path.parts:
        raise WeaveWriteError(f"目标文件必须是 vault 相对路径：{relative_file}")
    if path.suffix != ".md":
        path = path.with_suffix(".md")
    resolved = (vault / path).resolve()
    try:
        resolved.relative_to(vault)
    except ValueError:
        raise WeaveWriteError(f"目标文件越过 vault 边界：{relative_file}")
    if must_exist and not resolved.exists():
        raise WeaveWriteError(f"目标文件不存在，往回织不创建新页：{relative_file}")
    return resolved


def _vault_relative(vault: Path, path: Path) -> str:
    return path.resolve().relative_to(vault.resolve()).as_posix()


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


def _is_compiled_target(relative_file: str) -> bool:
    parts = Path(relative_file).parts
    return (
        parts[:2] in {
            ("认知", "经验性"),
            ("认知", "哲科性"),
            ("方案", "工程项目"),
            ("方案", "内容产品"),
        }
        or (parts and parts[0] == "规范")
    )
