"""validate.py — layer × shape matrix enforcement.

The matrix below is the *only* authoritative source of legal combinations.
Any (obsidian_layer, asset_shape) pair not in LAYER_SHAPE_MATRIX is illegal
and must be returned as a schema_error — not silently coerced.

manual_review is NOT a valid asset_shape for matrix validation.
It is only valid as a router output flag (should_reject_or_ask=True).
"""

from __future__ import annotations

from typing import Optional

# ---------------------------------------------------------------------------
# Canonical layer × shape matrix
# ---------------------------------------------------------------------------
# Format: { obsidian_layer: frozenset of legal asset_shapes }

LAYER_SHAPE_MATRIX: dict[str, frozenset[str]] = {
    "raw":      frozenset(["raw_note"]),
    "note":     frozenset(["note", "product_research", "idea", "operation_learning", "operation_work"]),
    "compiled": frozenset(["cognition_experience", "decision",
                           "engineering_project", "content_product"]),
    "topic":    frozenset(["topic", "draft"]),
    "published": frozenset(["published"]),
}

# Candidate target directories mapped from (layer, shape)
# Points to existing Obsidian vault directories or known-to-be-built entries.
CANDIDATE_TARGET_MAP: dict[tuple[str, str], str] = {
    ("raw",      "raw_note"):             "来源资料/",
    ("note",     "note"):                 "资料页/",
    ("note",     "product_research"):     "来源资料/小红书商品/",
    ("note",     "idea"):                 "想法库/",
    ("note",     "operation_learning"):   "操作/学习/",
    ("note",     "operation_work"):       "操作/工作/",
    ("compiled", "cognition_experience"): "认知/经验性/",
    ("compiled", "decision"):             "决策/",
    ("compiled", "engineering_project"):  "方案/工程项目/",
    ("compiled", "content_product"):      "方案/内容产品/",
    ("topic",    "topic"):                "选题库/",
    ("topic",    "draft"):                "分享/草稿/",
    ("published","published"):            "分享/已发布/",
}


class SchemaError(Exception):
    """Raised when an illegal layer × shape combination is detected."""


def validate_layer_shape(obsidian_layer: str, asset_shape: str) -> Optional[str]:
    """Validate (obsidian_layer, asset_shape) against the matrix.

    Returns:
        candidate_target str on success.
    Raises:
        SchemaError: if the combination is illegal.
    """
    if obsidian_layer not in LAYER_SHAPE_MATRIX:
        raise SchemaError(
            f"Unknown obsidian_layer={obsidian_layer!r}. "
            f"Valid layers: {sorted(LAYER_SHAPE_MATRIX)}"
        )
    legal_shapes = LAYER_SHAPE_MATRIX[obsidian_layer]
    if asset_shape not in legal_shapes:
        raise SchemaError(
            f"Illegal combination: obsidian_layer={obsidian_layer!r} + "
            f"asset_shape={asset_shape!r}. "
            f"Legal shapes for '{obsidian_layer}': {sorted(legal_shapes)}"
        )
    return CANDIDATE_TARGET_MAP.get((obsidian_layer, asset_shape), "")


def all_legal_combinations() -> list[tuple[str, str]]:
    """Return all (layer, shape) pairs that are legal per the matrix."""
    result: list[tuple[str, str]] = []
    for layer, shapes in LAYER_SHAPE_MATRIX.items():
        for shape in sorted(shapes):
            result.append((layer, shape))
    return result


def all_illegal_combinations_sample() -> list[tuple[str, str]]:
    """Return a sample of (layer, shape) pairs that are illegal.

    Used in tests to verify that the validator correctly rejects these.
    """
    return [
        ("raw",      "note"),              # note is not valid for raw layer
        ("raw",      "published"),
        ("note",     "raw_note"),          # raw_note is only for raw layer
        ("note",     "cognition_experience"),
        ("compiled", "raw_note"),
        ("compiled", "idea"),
        ("compiled", "topic"),
        ("compiled", "draft"),
        ("topic",    "raw_note"),
        ("topic",    "cognition_experience"),
        ("published","topic"),
        ("published","draft"),
        ("published","note"),
    ]
