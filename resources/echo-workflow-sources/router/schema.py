"""StandardSourceObject schema — Wave 1.

Design notes
------------
- fetch_state  : tracks *how far* the content was retrieved/converted.
- raw_level    : tracks *how much* raw content is stored.
These two are deliberately separate; never mix them.

intent_type is always injected by the entry layer (user session / caller).
The router consumes it but NEVER self-infers it from content alone.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, Optional

SCHEMA_VERSION = "1.0.0"

# ---------------------------------------------------------------------------
# Enumerations (all as Literal types so validators can use them directly)
# ---------------------------------------------------------------------------

FetchState = Literal[
    "raw-link",          # only the URL / locator is known, no content fetched
    "fetched-html",      # raw HTML retrieved but not further cleaned
    "fetched-text",      # plain text extracted from HTML
    "converted-markdown",# converted to Markdown (from PDF/DOCX/HTML etc.)
    "manual-note",       # human-authored note, no automated fetch
    "fetch-failed",      # attempted fetch, got an error
    "conversion-failed", # fetched but conversion step failed
]

RawLevel = Literal[
    "raw-lite",  # only link + metadata stored
    "raw-full",  # full content stored (markdown or attachment)
    "none",      # no raw storage (summary / idea only)
]

IntentType = Literal[
    "external_source",  # external web/doc content to capture
    "ai_session",       # insights from an AI conversation
    "project_fact",     # project changelog / pitfall
    "publish_record",   # recording a published piece
    "one_off",          # one-time task, do not archive
]

SourceType = Literal[
    "webpage",
    "wechat_article",   # 公众号
    "xhs_product",      # 小红书商品/案例
    "pdf",
    "docx",
    "pptx",
    "github",
    "feishu_doc",
    "video_transcript",
    "ai_session",
    "manual",
    "unknown",
]

FETCH_STATE_VALUES: frozenset[str] = frozenset(
    ["raw-link", "fetched-html", "fetched-text", "converted-markdown",
     "manual-note", "fetch-failed", "conversion-failed"]
)
RAW_LEVEL_VALUES: frozenset[str] = frozenset(["raw-lite", "raw-full", "none"])
INTENT_TYPE_VALUES: frozenset[str] = frozenset(
    ["external_source", "ai_session", "project_fact", "publish_record", "one_off"]
)
SOURCE_TYPE_VALUES: frozenset[str] = frozenset(
    ["webpage", "wechat_article", "xhs_product", "pdf", "docx", "pptx", "github",
     "feishu_doc", "video_transcript", "ai_session", "manual", "unknown"]
)

# ---------------------------------------------------------------------------
# Router output enumerations
# ---------------------------------------------------------------------------

ObsidianLayer = Literal["raw", "note", "compiled", "topic", "published"]
AssetShape = Literal[
    "raw_note",
    "note",
    "product_research",
    "idea",
    "operation_learning",
    "operation_work",
    "cognition_experience",
    "decision",
    "engineering_project",
    "content_product",
    "topic",
    "draft",
    "published",
]
Destination = Literal["obsidian", "feishu", "both", "none", "manual_review"]
FeishuAction = Literal["none", "suggest_intake", "intake_ready"]

OBSIDIAN_LAYER_VALUES: frozenset[str] = frozenset(
    ["raw", "note", "compiled", "topic", "published"]
)
ASSET_SHAPE_VALUES: frozenset[str] = frozenset(
    ["raw_note", "note", "product_research", "idea", "operation_learning", "operation_work",
     "cognition_experience", "decision", "engineering_project",
     "content_product", "topic", "draft", "published"]
)
FEISHU_ACTION_VALUES: frozenset[str] = frozenset(
    ["none", "suggest_intake", "intake_ready"]
)

# ---------------------------------------------------------------------------
# Dataclasses
# ---------------------------------------------------------------------------

@dataclass
class StandardSourceObject:
    """Canonical input object for the router and downstream pipeline."""

    schema_version: str = SCHEMA_VERSION

    # -- intent & classification (entry-layer injected) --
    intent_type: Optional[str] = None   # IntentType; None triggers rejection
    source_type: str = "unknown"        # SourceType

    # -- locators --
    source_locator: str = ""            # URL, file path, session ID, etc.
    canonical_url: Optional[str] = None
    original_attachment: Optional[str] = None  # local path to source file

    # -- fetch/conversion state (INDEPENDENT of raw_level) --
    fetch_state: str = "raw-link"       # FetchState
    raw_level: str = "raw-lite"         # RawLevel — storage tier, not state

    # -- metadata --
    title: Optional[str] = None
    author: Optional[str] = None
    published_at: Optional[str] = None  # ISO 8601 date string
    captured_at: Optional[str] = None   # ISO 8601 datetime string
    language: str = "zh"

    # -- content --
    content_markdown: Optional[str] = None
    content_excerpt: Optional[str] = None   # ≤300 chars for display
    content_hash: Optional[str] = None      # SHA-256 of content_markdown
    source_fingerprint: Optional[str] = None  # non-URL identity token

    # -- routing hints (human-provided context) --
    value_hypothesis: Optional[str] = None  # why this might be worth keeping
    user_instruction: Optional[str] = None  # verbatim user request

    def validate(self) -> list[str]:
        """Return a list of validation error strings (empty = valid)."""
        errors: list[str] = []
        if self.fetch_state not in FETCH_STATE_VALUES:
            errors.append(
                f"fetch_state={self.fetch_state!r} is not a valid FetchState. "
                f"Valid values: {sorted(FETCH_STATE_VALUES)}"
            )
        if self.raw_level not in RAW_LEVEL_VALUES:
            errors.append(
                f"raw_level={self.raw_level!r} is not a valid RawLevel. "
                f"Valid values: {sorted(RAW_LEVEL_VALUES)}"
            )
        if self.source_type not in SOURCE_TYPE_VALUES:
            errors.append(
                f"source_type={self.source_type!r} is not a valid SourceType."
            )
        if self.intent_type is not None and self.intent_type not in INTENT_TYPE_VALUES:
            errors.append(
                f"intent_type={self.intent_type!r} is not a valid IntentType. "
                f"Valid values: {sorted(INTENT_TYPE_VALUES)}"
            )
        return errors

    def to_dict(self) -> dict:
        from dataclasses import asdict
        return asdict(self)


@dataclass
class RouterOutput:
    """Judgment returned by the router for a given StandardSourceObject."""

    # -- core routing decision --
    destination: str = "manual_review"      # Destination
    obsidian_layer: str = "note"            # ObsidianLayer
    asset_shape: str = "note"              # AssetShape
    candidate_target: str = ""             # vault-relative path or known dir name

    # -- feishu handoff (suggestion only, NEVER triggers real API) --
    feishu_action: str = "none"            # FeishuAction

    # -- control flags --
    should_reject_or_ask: bool = False
    reason: str = ""
    confidence: float = 0.8               # 0.0–1.0

    def validate(self) -> list[str]:
        """Return a list of validation error strings."""
        errors: list[str] = []
        if self.obsidian_layer not in OBSIDIAN_LAYER_VALUES:
            errors.append(
                f"obsidian_layer={self.obsidian_layer!r} not in "
                f"{sorted(OBSIDIAN_LAYER_VALUES)}"
            )
        if self.asset_shape not in ASSET_SHAPE_VALUES:
            errors.append(
                f"asset_shape={self.asset_shape!r} not in "
                f"{sorted(ASSET_SHAPE_VALUES)}"
            )
        if self.feishu_action not in FEISHU_ACTION_VALUES:
            errors.append(
                f"feishu_action={self.feishu_action!r} not in "
                f"{sorted(FEISHU_ACTION_VALUES)}"
            )
        return errors

    def to_dict(self) -> dict:
        from dataclasses import asdict
        return asdict(self)
