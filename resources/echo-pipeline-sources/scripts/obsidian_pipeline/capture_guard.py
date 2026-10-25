"""Capture quality gate for note-and-above Obsidian writes.

This module only evaluates a candidate and returns parameters for the existing
obsidian-capture plan/draft confirmation flow. It does not write files, call
Feishu, publish, or judge factual correctness.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


FULL_GUARD_LAYERS = frozenset({"note", "compiled", "topic", "published"})


@dataclass(frozen=True, slots=True)
class EvidenceRef:
    source_path: str = ""
    quote: str = ""
    source_url: str = ""


@dataclass(frozen=True, slots=True)
class CaptureGuardResult:
    allowed: bool
    full_guard_exempt: bool
    guard_level: str
    reasons: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    diversion: str = ""
    diversion_target: str = ""
    capture_flow: dict[str, Any] = field(default_factory=dict)
    external_actions: list[str] = field(default_factory=list)


def _coerce_evidence(item: EvidenceRef | dict[str, Any]) -> EvidenceRef:
    if isinstance(item, EvidenceRef):
        return item
    if not isinstance(item, dict):
        return EvidenceRef()
    source_path = item.get("source_path") or ""
    quote = item.get("quote") or ""
    source_url = item.get("source_url") or ""
    return EvidenceRef(
        source_path=str(source_path),
        quote=str(quote),
        source_url=str(source_url),
    )


def _valid_evidence_items(evidence: list[EvidenceRef | dict[str, Any]]) -> list[EvidenceRef]:
    refs = [_coerce_evidence(item) for item in evidence]
    return [
        ref
        for ref in refs
        if ref.quote.strip() and (ref.source_path.strip() or ref.source_url.strip())
    ]


def _capture_flow(
    *,
    record_type: str,
    title: str,
    text: str,
    route: str,
    route_code: str,
) -> dict[str, Any]:
    return {
        "flow": "obsidian-capture plan/draft",
        "capture_type": record_type,
        "record_type": record_type,
        "title": title,
        "text": text,
        "route": route,
        "route_code": route_code,
        "plan_command": {
            "command": "plan",
            "args": {
                "--type": record_type,
                "--title": title,
                "--text": text,
            },
        },
        "draft": {
            "command": "draft",
            "plan_json_required": True,
            "text": text,
        },
        "requires_user_confirmation": True,
        "direct_write": False,
    }


def _diversion_for_occurrence(occurrence_count: int) -> tuple[str, str, str]:
    if occurrence_count >= 3:
        return "methodology-update", "认知/经验性", "method"
    return "project-update", "项目 changelog", "project"


def evaluate_capture_candidate(
    *,
    layer: str | None,
    route: str,
    title: str,
    text: str,
    evidence: list[EvidenceRef | dict[str, Any]],
    occurrence_count: int,
    route_code: str = "",
) -> CaptureGuardResult:
    """Evaluate whether a candidate may enter the capture confirmation flow."""

    normalized_layer = (layer or "").strip().lower()
    safe_occurrence_count = occurrence_count if isinstance(occurrence_count, int) else 0
    safe_occurrence_count = max(0, safe_occurrence_count)
    diversion, diversion_target, record_type = _diversion_for_occurrence(safe_occurrence_count)
    capture_flow = _capture_flow(
        record_type=record_type,
        title=title,
        text=text,
        route=route,
        route_code=route_code,
    )

    # raw 层是收件箱"快进"层，产品设计上故意豁免完整质量门（产品方案 §八 + §二十二 raw 收件箱定位）。
    # 质量门的拦截目标是沉淀层（note 及以上层），不是 raw 临时层。
    # 这里的豁免是产品设计意图，不是漏拦——raw 层"快进慢出"，内容在升层时才过完整质量门。
    # 参考：docs/obsidian-dual-knowledge/development-plan.md 步骤 2 "raw 层边界"说明
    if normalized_layer == "raw":
        if not title.strip() and not text.strip():
            return CaptureGuardResult(
                allowed=False,
                full_guard_exempt=True,
                guard_level="raw-lite",
                reasons=["raw-lite 轻校验要求标题或正文至少一个非空。"],
                diversion=diversion,
                diversion_target=diversion_target,
                capture_flow=capture_flow,
            )
        return CaptureGuardResult(
            allowed=True,
            full_guard_exempt=True,
            guard_level="raw-lite",
            warnings=["raw-lite 临时层可豁免完整质量门，仅返回轻校验状态。"],
            diversion=diversion,
            diversion_target=diversion_target,
            capture_flow=capture_flow,
        )

    if normalized_layer not in FULL_GUARD_LAYERS:
        return CaptureGuardResult(
            allowed=False,
            full_guard_exempt=False,
            guard_level="full",
            reasons=[f"不支持的候选层级：{layer or '空'}"],
            diversion=diversion,
            diversion_target=diversion_target,
            capture_flow=capture_flow,
        )

    valid_evidence = _valid_evidence_items(evidence)
    if safe_occurrence_count >= 3 and len(valid_evidence) < 3:
        return CaptureGuardResult(
            allowed=False,
            full_guard_exempt=False,
            guard_level="full",
            reasons=["反复问题沉淀为经验库前，需要至少 3 条有效证据。"],
            diversion=diversion,
            diversion_target=diversion_target,
            capture_flow=capture_flow,
        )
    if not valid_evidence:
        return CaptureGuardResult(
            allowed=False,
            full_guard_exempt=False,
            guard_level="full",
            reasons=["缺少证据：note 及以上层必须提供来源路径或 URL，并附证据片段。"],
            diversion=diversion,
            diversion_target=diversion_target,
            capture_flow=capture_flow,
        )

    return CaptureGuardResult(
        allowed=True,
        full_guard_exempt=False,
        guard_level="full",
        diversion=diversion,
        diversion_target=diversion_target,
        capture_flow=capture_flow,
    )
