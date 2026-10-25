"""route.py — deterministic router (pure judgment, no API, no file writes).

Design contract
---------------
- Input:  StandardSourceObject
- Output: RouterOutput
- No network calls, no file I/O, no API keys required.
- intent_type is NEVER self-inferred. If absent → should_reject_or_ask=True.
- feishu_action is a suggestion flag only — never triggers real Feishu API.

Routing logic (priority order)
-------------------------------
1. Missing intent_type           → reject / ask
2. intent_type = one_off         → destination=none, no archiving
3. intent_type = ai_session      → compiled layer, cognition_experience
4. intent_type = project_fact    → compiled layer, engineering_project
5. intent_type = publish_record  → published layer, published
6. intent_type = external_source → raw layer by default; escalates to
                                    compiled if value_hypothesis hints at it
   source_type adjustments:
     - wechat_article, webpage, pdf, docx, pptx, github, feishu_doc,
       video_transcript → external_source handling
     - xhs_product → note/product_research
     - feishu_doc also gets feishu_action=suggest_intake
"""

from __future__ import annotations

import re

from .intake_judge import normalize_feishu_hint
from .schema import RouterOutput, StandardSourceObject
from .validate import SchemaError, validate_layer_shape


def route(obj: StandardSourceObject) -> RouterOutput:
    """Compute routing judgment for a StandardSourceObject.

    Always returns a RouterOutput. Never raises; errors are embedded in
    should_reject_or_ask + reason.
    """
    # -- Guard: intent_type must be provided by entry layer --
    if not obj.intent_type:
        return RouterOutput(
            destination="manual_review",
            obsidian_layer="note",
            asset_shape="note",
            candidate_target="",
            feishu_action="none",
            should_reject_or_ask=True,
            reason=(
                "intent_type is missing. "
                "The entry layer must inject intent_type before routing. "
                "Cannot self-infer from content alone."
            ),
            confidence=0.0,
        )

    # -- one_off: no archiving --
    if obj.intent_type == "one_off":
        return RouterOutput(
            destination="none",
            obsidian_layer="note",
            asset_shape="note",
            candidate_target="",
            feishu_action="none",
            should_reject_or_ask=False,
            reason="one_off intent: no archiving required.",
            confidence=1.0,
        )

    # -- ai_session: note layer --
    if obj.intent_type == "ai_session":
        layer = "compiled"
        shape = "cognition_experience"
        target = _safe_target(layer, shape)
        return RouterOutput(
            destination="obsidian",
            obsidian_layer=layer,
            asset_shape=shape,
            candidate_target=target,
            feishu_action="none",
            should_reject_or_ask=False,
            reason="AI session insight → compiled/cognition_experience.",
            confidence=0.85,
        )

    # -- project_fact: compiled/engineering_project --
    if obj.intent_type == "project_fact":
        layer = "compiled"
        shape = "engineering_project"
        target = _safe_target(layer, shape)
        return RouterOutput(
            destination="obsidian",
            obsidian_layer=layer,
            asset_shape=shape,
            candidate_target=target,
            feishu_action="none",
            should_reject_or_ask=False,
            reason="Project fact (changelog/pitfall) → compiled/engineering_project.",
            confidence=0.9,
        )

    # -- publish_record: published/published --
    if obj.intent_type == "publish_record":
        layer = "published"
        shape = "published"
        target = _safe_target(layer, shape)
        return RouterOutput(
            destination="obsidian",
            obsidian_layer=layer,
            asset_shape=shape,
            candidate_target=target,
            feishu_action="none",
            should_reject_or_ask=False,
            reason="Publish record → published/published.",
            confidence=0.95,
        )

    # -- external_source: routing varies by source_type and value_hypothesis --
    if obj.intent_type == "external_source":
        return _route_external(obj)

    # Fallback for unknown intent_type values (should not happen if schema is valid)
    return RouterOutput(
        destination="manual_review",
        obsidian_layer="note",
        asset_shape="note",
        candidate_target="",
        feishu_action="none",
        should_reject_or_ask=True,
        reason=f"Unrecognised intent_type={obj.intent_type!r}. Please check schema.",
        confidence=0.0,
    )


def _route_external(obj: StandardSourceObject) -> RouterOutput:
    """Sub-router for intent_type=external_source."""
    source = obj.source_type or "unknown"

    if source == "xhs_product":
        layer = "note"
        shape = "product_research"
        target = _safe_target(layer, shape)
        feishu_action = _resolve_explicit_feishu_action(obj.user_instruction or "")
        wants_feishu = feishu_action == "intake_ready"
        return RouterOutput(
            destination="both" if wants_feishu else "obsidian",
            obsidian_layer=layer,
            asset_shape=shape,
            candidate_target=target,
            feishu_action=feishu_action,
            should_reject_or_ask=False,
            reason=(
                "XHS product/case research → note/product_research"
                + (
                    " + Feishu intake-ready."
                    if feishu_action == "intake_ready"
                    else " + Feishu intake suggested; waiting for confirmation."
                    if feishu_action == "suggest_intake"
                    else "."
                )
            ),
            confidence=0.85,
        )

    # Feishu doc → suggest_intake as a hint (no real API call)
    feishu_hint: str = "none"
    if source == "feishu_doc":
        feishu_hint = "suggest_intake"

    # Value hypothesis drives escalation from raw → compiled
    high_value = bool(
        obj.value_hypothesis and len(obj.value_hypothesis.strip()) > 10
    )

    if high_value:
        # Escalate to compiled layer if user has a clear value hypothesis
        layer = "compiled"
        shape = "cognition_experience"
        reason = (
            f"External source ({source}) with value hypothesis → "
            "compiled/cognition_experience."
        )
        confidence = 0.75
    else:
        # Default: raw layer — just capture the link/content
        layer = "raw"
        shape = "raw_note"
        reason = (
            f"External source ({source}) without strong value hypothesis → "
            "raw/raw_note (safe default)."
        )
        confidence = 0.8

    target = _safe_target(layer, shape)

    return RouterOutput(
        destination="obsidian",
        obsidian_layer=layer,
        asset_shape=shape,
        candidate_target=target,
        feishu_action=feishu_hint,
        should_reject_or_ask=False,
        reason=reason,
        confidence=confidence,
    )


def _safe_target(layer: str, shape: str) -> str:
    """Return candidate_target, falling back to '' on unexpected schema error."""
    try:
        return validate_layer_shape(layer, shape) or ""
    except SchemaError:
        return ""


_FEISHU_ACTION_RE = re.compile(
    r"(同步飞书|入表|收录.{0,4}飞书|飞书知识库|写入飞书|存到飞书|飞书.{0,4}收录|入飞书|飞书入库)",
    re.IGNORECASE,
)
_FEISHU_QUESTION_PREFIX_RE = re.compile(
    r"(是否|能否|可否|要不要|有没有必要|值不值得|该不该|应不应该)",
    re.IGNORECASE,
)
_FEISHU_DIRECT_QUESTION_PREFIX_RE = re.compile(r"(?:有没有|有没有必要)\s*$", re.IGNORECASE)
_CLAUSE_BREAK_CHARS = "，,。；;！!？?\n\r"


def _resolve_explicit_feishu_action(text: str) -> str:
    """显式飞书词在疑问语气里只给 suggest_intake，不直接视为已确认。"""
    hint = normalize_feishu_hint(text or "")
    if hint != "intake_ready":
        return "none"
    if _is_question_like_feishu_intake(text or ""):
        return "suggest_intake"
    return "intake_ready"


def _is_question_like_feishu_intake(text: str) -> bool:
    for match in _FEISHU_ACTION_RE.finditer(text):
        clause, clause_end = _extract_clause(text, match.start(), match.end())
        clause_prefix_start = match.start()
        while clause_prefix_start > 0 and text[clause_prefix_start - 1] not in _CLAUSE_BREAK_CHARS:
            clause_prefix_start -= 1
        clause_prefix = text[clause_prefix_start:match.start()]
        if _FEISHU_DIRECT_QUESTION_PREFIX_RE.search(clause_prefix):
            return True
        if _FEISHU_QUESTION_PREFIX_RE.search(clause):
            return True
        if clause.strip().endswith(("吗", "么")):
            return True
        if clause_end in {"?", "？"}:
            return True
    return False


def _extract_clause(text: str, start: int, end: int) -> tuple[str, str]:
    clause_start = start
    while clause_start > 0 and text[clause_start - 1] not in _CLAUSE_BREAK_CHARS:
        clause_start -= 1
    clause_end = end
    while clause_end < len(text) and text[clause_end] not in _CLAUSE_BREAK_CHARS:
        clause_end += 1
    end_char = text[clause_end] if clause_end < len(text) else ""
    return text[clause_start:clause_end], end_char
