"""normalize.py — 非标准枚举值归一化层.

设计说明
--------
入口判定器的 `intent_type` / `obsidian_layer` 字段，在 LLM 返回或上游调用时
可能出现非标准枚举值（如 experience / changelog / one_off_task 等）。
归一化层把这些值映射到标准枚举；无法映射的进入 schema_error，不静默纠正。

本模块不调用任何外部 API，不引入 ARK_API_KEY 或网络依赖。

归一化映射来源：方案 §十七再补充 §5「发现的问题 / 示例归一化」
"""

from __future__ import annotations

from typing import Optional

# ---------------------------------------------------------------------------
# 判定器专用枚举（独立于 route.py / schema.py，属于上游入口层）
# ---------------------------------------------------------------------------

JUDGE_INTENT_TYPE_VALUES: frozenset[str] = frozenset([
    "external_source",
    "ai_session",
    "project_fact",
    "content_draft",
    "published",
    "one_off",
    "unknown",
])

JUDGE_PRIMARY_DESTINATION_VALUES: frozenset[str] = frozenset([
    "obsidian",
    "feishu",
    "both",
    "none",
    "manual_review",
])

JUDGE_OBSIDIAN_LAYER_VALUES: frozenset[str] = frozenset([
    "raw",
    "note",
    "compiled",
    "topic",
    "published",
    "none",
])

JUDGE_RAW_LEVEL_VALUES: frozenset[str] = frozenset([
    "raw-lite",
    "raw-full",
    "none",
])

JUDGE_FEISHU_ACTION_VALUES: frozenset[str] = frozenset([
    "none",
    "suggest_intake",
    "intake_ready",
])

# ---------------------------------------------------------------------------
# 归一化映射表（来自方案 §十七再补充 §5）
# ---------------------------------------------------------------------------

# intent_type 归一化：非标准值 -> 标准值
# 当有多个候选时，取语义更保守/更具体的方向
INTENT_TYPE_NORMALIZE: dict[str, str] = {
    # 豆包测试发现的非标准值
    "experience": "ai_session",          # 经验沉淀 -> AI会话洞察
    "changelog": "project_fact",         # 变更记录 -> 项目事实
    "one_off_task": "one_off",           # 一次性任务 -> one_off
    "publish_record": "published",       # 发布记录 -> published
    "evaluation": "external_source",     # 资料评估 -> 外部资料
    "experience_note": "ai_session",
    "session_insight": "ai_session",
    "project_insight": "project_fact",
    "pitfall": "project_fact",
    "content": "content_draft",
    "draft": "content_draft",
    "writing": "content_draft",
    "article_draft": "content_draft",
}

# obsidian_layer 归一化：非标准值 -> 标准值
OBSIDIAN_LAYER_NORMALIZE: dict[str, str] = {
    "experience": "compiled",            # 经验 -> compiled
    "knowledge": "compiled",
    "methodology": "compiled",
    "summary": "note",                   # 摘要 -> note（不是 compiled）
    "quick_note": "note",
    "idea": "note",                      # 想法 -> note 层
    "draft_layer": "topic",
    "content_draft": "topic",
    "selection": "topic",
}

# raw_level 归一化
RAW_LEVEL_NORMALIZE: dict[str, str] = {
    "raw-summary": "raw-lite",           # 方案 §十七再补充 示例归一化
    "raw_summary": "raw-lite",
    "lite": "raw-lite",
    "full": "raw-full",
    "raw_full": "raw-full",
    "raw_lite": "raw-lite",
}

# feishu_action 归一化
FEISHU_ACTION_NORMALIZE: dict[str, str] = {
    # 旧枚举兼容：旧代码用 "intake"，归一化到标准 "intake_ready"
    "intake": "intake_ready",
    "suggest": "suggest_intake",
    "write_feishu": "intake_ready",
    "sync_feishu": "intake_ready",
    # 其他可能出现的非标准值
    "upgrade": "suggest_intake",
    "manual_review": "none",
}


class NormalizeError(ValueError):
    """无法归一化到标准枚举时抛出。"""
    def __init__(self, field: str, value: str, valid_values: frozenset[str]):
        self.field = field
        self.value = value
        self.valid_values = valid_values
        super().__init__(
            f"schema_error: field={field!r}, value={value!r} 无法归一化。"
            f"标准枚举：{sorted(valid_values)}"
        )


def normalize_intent_type(value: str) -> str:
    """将非标准 intent_type 归一化到标准枚举。

    Returns:
        标准枚举字符串。
    Raises:
        NormalizeError: 如果无法归一化。
    """
    if value in JUDGE_INTENT_TYPE_VALUES:
        return value
    normalized = INTENT_TYPE_NORMALIZE.get(value)
    if normalized:
        return normalized
    raise NormalizeError("intent_type", value, JUDGE_INTENT_TYPE_VALUES)


def normalize_obsidian_layer(value: str) -> str:
    """将非标准 obsidian_layer 归一化。"""
    if value in JUDGE_OBSIDIAN_LAYER_VALUES:
        return value
    normalized = OBSIDIAN_LAYER_NORMALIZE.get(value)
    if normalized:
        return normalized
    raise NormalizeError("obsidian_layer", value, JUDGE_OBSIDIAN_LAYER_VALUES)


def normalize_raw_level(value: str) -> str:
    """将非标准 raw_level 归一化。"""
    if value in JUDGE_RAW_LEVEL_VALUES:
        return value
    normalized = RAW_LEVEL_NORMALIZE.get(value)
    if normalized:
        return normalized
    raise NormalizeError("raw_level", value, JUDGE_RAW_LEVEL_VALUES)


def normalize_feishu_action(value: str) -> str:
    """将非标准 feishu_action 归一化。"""
    if value in JUDGE_FEISHU_ACTION_VALUES:
        return value
    normalized = FEISHU_ACTION_NORMALIZE.get(value)
    if normalized:
        return normalized
    raise NormalizeError("feishu_action", value, JUDGE_FEISHU_ACTION_VALUES)


def normalize_judge_output(raw_output: dict) -> dict:
    """对判定器的原始输出 dict 做全字段归一化，返回合法 dict。

    如果任何字段无法归一化，在结果中写入 schema_error 并说明原因，
    不静默纠正，不抛出异常（由调用方决定如何处理）。

    Args:
        raw_output: 判定器原始输出 dict（可能含非标准枚举值）。

    Returns:
        归一化后的 dict，含可选 schema_errors 列表。
    """
    result = dict(raw_output)
    errors: list[str] = []

    # intent_type
    if "intent_type" in result and result["intent_type"] is not None:
        try:
            result["intent_type"] = normalize_intent_type(result["intent_type"])
        except NormalizeError as e:
            errors.append(str(e))

    # obsidian_layer
    if "obsidian_layer" in result and result["obsidian_layer"] != "none":
        try:
            result["obsidian_layer"] = normalize_obsidian_layer(result["obsidian_layer"])
        except NormalizeError as e:
            errors.append(str(e))

    # raw_level
    if "raw_level" in result:
        try:
            result["raw_level"] = normalize_raw_level(result["raw_level"])
        except NormalizeError as e:
            errors.append(str(e))

    # feishu_action
    if "feishu_action" in result:
        try:
            result["feishu_action"] = normalize_feishu_action(result["feishu_action"])
        except NormalizeError as e:
            errors.append(str(e))

    if errors:
        result["schema_errors"] = errors

    return result
