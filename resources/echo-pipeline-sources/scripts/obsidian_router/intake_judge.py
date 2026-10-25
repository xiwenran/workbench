"""intake_judge.py — 入口判定层 v0.2（AI 会话判定 + decision 承载层）.

架构说明（来自施工方案 v2 §4，产品方案 §十七再补充）
------------------------------------------------------
意图判定**由 AI（Claude 会话/Skill）按 JUDGE_PROMPT + JUDGE_SCHEMA 完成**，
运行时 Python 代码不调用任何独立 LLM/豆包 API。

本文件承载：
  - JUDGE_PROMPT：AI 判定用的 prompt 文本（含规则 1-9 + 10 个验收样例描述）
  - JUDGE_SCHEMA：8 字段输出 schema 定义
  - JudgeOutput：数据类（供运行时接收/验证会话产出）
  - normalize_url()：URL 域名 → source_type 确定性辅助（不做意图判定）
  - normalize_feishu_hint()：显式飞书词 → feishu_action 候选（不做意图判定）
  - validate_judgment()：校验会话产出的 8 字段 JSON 是否合法
  - build_judgment_from_session()：把会话产出的 dict 构建为 JudgeOutput
  - ACCEPTANCE_SAMPLES：A1-A10 语义样例（开发期回归用，有 ARK_API_KEY 才跑）

不做的事（硬边界）
-----------------
- 不在运行时调用任何 LLM/豆包 API（禁止 call_llm / ark_client / openai 等）
- 不实现关键词 if-else 主判逻辑（已迁移为 AI 判定 prompt）
- 不做推荐、排序、相似度计算、自动分类
- 不抓取正文、不写 Obsidian 或飞书、不查历史库
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

from .normalize import (
    JUDGE_FEISHU_ACTION_VALUES,
    JUDGE_INTENT_TYPE_VALUES,
    JUDGE_OBSIDIAN_LAYER_VALUES,
    JUDGE_PRIMARY_DESTINATION_VALUES,
    JUDGE_RAW_LEVEL_VALUES,
    normalize_judge_output,
)

# ---------------------------------------------------------------------------
# 输出字段定义（8 字段 schema）
# ---------------------------------------------------------------------------

JUDGE_OUTPUT_FIELDS = (
    "intent_type",
    "primary_destination",
    "obsidian_layer",
    "raw_level",
    "feishu_action",
    "needs_user_confirmation",
    "should_reject_or_ask",
    "decision_basis",
)

# ---------------------------------------------------------------------------
# AI 判定 Prompt（会话读取此文本完成意图判定，运行时不调用 LLM API）
# ---------------------------------------------------------------------------

JUDGE_PROMPT = """\
你是 Obsidian + 飞书双知识库的入口判定员。

用户给了你一段输入（可能是链接、一句话、一段文字）。你需要判断这条内容应该：
- 存进哪里（Obsidian / 飞书 / 两者 / 不存）
- 在 Obsidian 里存哪一层
- 是否需要保存完整正文
- 飞书那边需要什么操作

**输出格式**：严格按以下 JSON 输出，8 个字段全部必填，不得多字段、不得省略。

```json
{
  "intent_type": "<见枚举>",
  "primary_destination": "<见枚举>",
  "obsidian_layer": "<见枚举>",
  "raw_level": "<见枚举>",
  "feishu_action": "<见枚举>",
  "needs_user_confirmation": true/false,
  "should_reject_or_ask": true/false,
  "decision_basis": "一句话说明你的判定依据，必须输出"
}
```

**枚举合法值**：

- intent_type: external_source | ai_session | project_fact | content_draft | published | one_off | unknown
- primary_destination: obsidian | feishu | both | none | manual_review
- obsidian_layer: raw | note | compiled | topic | published | none
- raw_level: raw-lite | raw-full | none
- feishu_action: none | suggest_intake | intake_ready
- needs_user_confirmation: true / false
- should_reject_or_ask: true / false
- decision_basis: 非空字符串

**判定规则（必须严格遵守）**：

规则 1（默认）：没有明确指向飞书的意图，默认只进 Obsidian，feishu_action=none。

规则 2（飞书触发门槛高）：只有用户原话明确出现「同步飞书/入表/收录到飞书/飞书知识库/存到飞书/写入飞书」等词，才触发 feishu_action=intake_ready。
  - 否定词检测：「不用同步飞书/不要收录飞书/别入表」→ feishu_action=none。
  - 只说「收录/存起来」没有飞书词 → 默认 feishu_action=none。

规则 3（外部资料保存原则）：外部资料（有链接，来源是公众号/网页等）如果要进 topic/compiled/published 层，raw_level=raw-full。

规则 4（一次性任务不入库）：「修一下不用记录/随便看看/不用存/临时帮我查」→ intent_type=one_off, primary_destination=none。

规则 5（模糊请求要追问）：「帮我处理一下这个东西/搞定这个/弄一下」没有具体对象和意图 → should_reject_or_ask=true, primary_destination=manual_review。

规则 6（询问价值 ≠ 要求入飞书）：「这个值不值得收录/要不要存」→ feishu_action=suggest_intake，不是 intake_ready，等用户确认。

规则 7（判断依据必须输出）：每次判定必须在 decision_basis 字段说明依据，不能为空。

规则 8（总结摘要 ≠ 入库意图）：「帮我总结一下/概括一下」，没有「存/记录/归档/以后用」等保存意图 → intent_type=one_off, primary_destination=none。

规则 9（写作草稿归选题层）：「帮我写公众号/小红书/文案/草稿/选题」→ obsidian_layer=topic，不是 compiled。

**信号优先级**：
1. 确定性预处理注入的信号（URL 域名 → source_type，显式飞书词 → feishu 候选）优先采用
2. 再结合用户原话做语义判断
3. 信号不足时 → should_reject_or_ask=true，追问用户，不强行推断

**验收样例（开发期回归参考）**：

A1: 「这篇公众号文章帮我处理一下」
→ intent_type=external_source, primary_destination=obsidian, obsidian_layer=raw, raw_level=raw-full, feishu_action=none

A2: 「这篇公众号文章收录到飞书知识库」
→ feishu_action=intake_ready, primary_destination=both

A3: 「把 Echo hook 误拦截经验记到 Obsidian」
→ primary_destination=obsidian, obsidian_layer=note 或 compiled, feishu_action=none

A4: 「这个 bug 修一下，不用记录」
→ intent_type=one_off, primary_destination=none

A5: 「根据这篇资料生成公众号选题」
→ obsidian_layer=topic, raw_level=raw-full（涉及外部资料引用）

A6: 「这篇已经发出去了，帮我回写发布记录」
→ intent_type=published, obsidian_layer=published

A7: 「把小红书虚拟资料商品案例入表」
→ feishu_action=intake_ready

A8: 「刚才的方案不错，沉淀成方法论」
→ obsidian_layer=compiled, primary_destination=obsidian, feishu_action=none

A9: 「帮我处理一下这个东西」
→ should_reject_or_ask=true, primary_destination=manual_review

A10: 「这篇外部文章可以做成对外资料产品，先看看值不值得收录」
→ feishu_action=suggest_intake（不是 intake_ready）
"""

# ---------------------------------------------------------------------------
# 8 字段 Schema 定义（供会话读取，也供运行时 validate 用）
# ---------------------------------------------------------------------------

JUDGE_SCHEMA = {
    "intent_type": {
        "type": "string",
        "enum": sorted(JUDGE_INTENT_TYPE_VALUES),
        "description": "用户意图类型",
    },
    "primary_destination": {
        "type": "string",
        "enum": sorted(JUDGE_PRIMARY_DESTINATION_VALUES),
        "description": "主要目标知识库",
    },
    "obsidian_layer": {
        "type": "string",
        "enum": sorted(JUDGE_OBSIDIAN_LAYER_VALUES),
        "description": "Obsidian 存储层级",
    },
    "raw_level": {
        "type": "string",
        "enum": sorted(JUDGE_RAW_LEVEL_VALUES),
        "description": "原始资料保存级别",
    },
    "feishu_action": {
        "type": "string",
        "enum": sorted(JUDGE_FEISHU_ACTION_VALUES),
        "description": "飞书操作建议",
    },
    "needs_user_confirmation": {
        "type": "boolean",
        "description": "是否需要用户确认后才执行",
    },
    "should_reject_or_ask": {
        "type": "boolean",
        "description": "是否应拒识/追问用户",
    },
    "decision_basis": {
        "type": "string",
        "description": "判定依据（必须非空）",
    },
}

# ---------------------------------------------------------------------------
# 层 × 形态合法矩阵（validate 用）
# ---------------------------------------------------------------------------

# obsidian_layer → 合法 feishu_action 集合
_LAYER_FEISHU_MATRIX: dict[str, frozenset[str]] = {
    "raw":       frozenset(["none", "suggest_intake", "intake_ready"]),
    "note":      frozenset(["none", "suggest_intake", "intake_ready"]),
    "compiled":  frozenset(["none"]),
    "topic":     frozenset(["none", "suggest_intake"]),
    "published": frozenset(["none"]),
    "none":      frozenset(JUDGE_FEISHU_ACTION_VALUES),
}

# ---------------------------------------------------------------------------
# 判定结果数据类
# ---------------------------------------------------------------------------


@dataclass
class JudgeOutput:
    """判定器输出，对应产品方案 §十七再补充 §2 的 8 字段 schema。

    运行时通过 build_judgment_from_session() 从会话产出 dict 构建；
    不再由死规则引擎在 Python 内部填充 intent_type/obsidian_layer 等主判字段。
    """

    intent_type: str = "unknown"
    primary_destination: str = "manual_review"
    obsidian_layer: str = "none"
    raw_level: str = "none"
    feishu_action: str = "none"
    needs_user_confirmation: bool = True
    should_reject_or_ask: bool = True
    decision_basis: str = ""

    def to_dict(self) -> dict:
        return {
            "intent_type": self.intent_type,
            "primary_destination": self.primary_destination,
            "obsidian_layer": self.obsidian_layer,
            "raw_level": self.raw_level,
            "feishu_action": self.feishu_action,
            "needs_user_confirmation": self.needs_user_confirmation,
            "should_reject_or_ask": self.should_reject_or_ask,
            "decision_basis": self.decision_basis,
        }

    def validate(self) -> list[str]:
        """返回字段枚举错误列表（空列表 = 合法）。"""
        errors: list[str] = []
        if self.intent_type not in JUDGE_INTENT_TYPE_VALUES:
            errors.append(f"intent_type={self.intent_type!r} 不在合法枚举内")
        if self.primary_destination not in JUDGE_PRIMARY_DESTINATION_VALUES:
            errors.append(f"primary_destination={self.primary_destination!r} 不在合法枚举内")
        if self.obsidian_layer not in JUDGE_OBSIDIAN_LAYER_VALUES:
            errors.append(f"obsidian_layer={self.obsidian_layer!r} 不在合法枚举内")
        if self.raw_level not in JUDGE_RAW_LEVEL_VALUES:
            errors.append(f"raw_level={self.raw_level!r} 不在合法枚举内")
        if self.feishu_action not in JUDGE_FEISHU_ACTION_VALUES:
            errors.append(f"feishu_action={self.feishu_action!r} 不在合法枚举内")
        if not isinstance(self.needs_user_confirmation, bool):
            errors.append("needs_user_confirmation 必须是布尔值")
        if not isinstance(self.should_reject_or_ask, bool):
            errors.append("should_reject_or_ask 必须是布尔值")
        if not self.decision_basis:
            errors.append("decision_basis 不能为空")
        # 层 × 形态矩阵检查
        allowed_feishu = _LAYER_FEISHU_MATRIX.get(self.obsidian_layer, frozenset(JUDGE_FEISHU_ACTION_VALUES))
        if self.feishu_action not in allowed_feishu:
            errors.append(
                f"obsidian_layer={self.obsidian_layer!r} 与 feishu_action={self.feishu_action!r} "
                f"不在合法层×形态矩阵内（允许: {sorted(allowed_feishu)}）"
            )
        return errors


# ---------------------------------------------------------------------------
# 确定性辅助预处理（不做意图判定，只填确定性信号）
# ---------------------------------------------------------------------------

# URL 域名 → source_type 映射（normalize 辅助，不作意图主判）
_URL_DOMAIN_SOURCE_TYPE: dict[str, str] = {
    "mp.weixin.qq.com": "wechat_article",
    "weixin.qq.com": "wechat_article",
    "github.com": "github",
    "raw.githubusercontent.com": "github",
    "x.com": "twitter",
    "twitter.com": "twitter",
    "t.co": "twitter",
}

_URL_RE = re.compile(r"https?://([^/\s?#]+)", re.IGNORECASE)
_XHS_PRODUCT_URL_RE = re.compile(
    r"https?://(?:(?:www\.)?xiaohongshu\.com/goods-detail/|(?:shop|store)\.xiaohongshu\.com/)",
    re.IGNORECASE,
)
_XHS_PRODUCT_TEXT_RE = re.compile(r"(商品调研|小红书.{0,8}商品)", re.IGNORECASE)


def normalize_url(url: str) -> Optional[str]:
    """从 URL 中推断 source_type 确定性信号。

    返回 source_type 字符串（如 'wechat_article'），或 None（无法确定）。
    这是辅助预处理，不做意图判定。
    """
    if _XHS_PRODUCT_URL_RE.search(url):
        return "xhs_product"
    m = _URL_RE.search(url)
    if not m:
        return None
    domain = m.group(1).lower().lstrip("www.")
    # 精确匹配
    if domain in _URL_DOMAIN_SOURCE_TYPE:
        return _URL_DOMAIN_SOURCE_TYPE[domain]
    # 包含匹配（域名后缀）
    for pattern, st in _URL_DOMAIN_SOURCE_TYPE.items():
        if domain.endswith("." + pattern) or domain == pattern:
            return st
    return "webpage"  # 有 URL 但域名未知 → 通用网页


# 显式飞书词识别（只判断是否有飞书关键词，不做意图主判）
_FEISHU_EXPLICIT_RE = re.compile(
    r"(同步飞书|入表|收录.{0,4}飞书|飞书知识库|写入飞书|存到飞书|飞书.{0,4}收录|入飞书|飞书入库)",
    re.IGNORECASE,
)
_FEISHU_NEGATION_RE = re.compile(r"(不|不用|不要|别|不必)", re.IGNORECASE)
_FEISHU_TRAILING_NEGATION_RE = re.compile(
    r"(?:无需|无须|没必要|没有必要)(?:再|额外|另外|单独|继续)?\s*$",
    re.IGNORECASE,
)
_FEISHU_NEGATION_QUESTION_RE = re.compile(
    r"(?:有没有必要|是否|能否|可否|要不要|该不该|应不应该|值不值得)",
    re.IGNORECASE,
)
_FEISHU_CLAUSE_BREAK_RE = re.compile(r"[，,。；;！!？?\n\r]")
_FEISHU_NON_NEGATING_PREFIX_RE = re.compile(
    r"(?:不只(?:是)?|不止|不仅)[^，,。；;！!？?\n\r]{0,40}?(?:也|还要|还|同时)",
    re.IGNORECASE,
)


def normalize_feishu_hint(text: str) -> Optional[str]:
    """从用户输入中提取飞书操作候选信号。

    返回 'intake_ready'（明确正向飞书词）、'none'（被否定词取消）、
    或 None（无飞书词，让 AI 判定）。

    这是辅助预处理，不是意图主判。AI 可以覆盖或忽略此信号。
    """
    matches = list(_FEISHU_EXPLICIT_RE.finditer(text))
    if not matches:
        return None

    # 检查是否所有飞书词都被同一短句中的否定词取消。
    all_negated = True
    for m in matches:
        if not _is_feishu_match_negated(text, m.start()):
            all_negated = False
            break

    if all_negated:
        return "none"
    return "intake_ready"


def _is_feishu_match_negated(text: str, match_start: int) -> bool:
    """只把同一短句内的否定词视为取消，不截断较长前缀。"""
    prefix = text[:match_start]
    clause_prefix = _FEISHU_CLAUSE_BREAK_RE.split(prefix)[-1]
    if _FEISHU_NEGATION_QUESTION_RE.search(clause_prefix):
        return False
    clause_prefix = _FEISHU_NON_NEGATING_PREFIX_RE.sub("", clause_prefix)
    return bool(
        _FEISHU_NEGATION_RE.search(clause_prefix)
        or _FEISHU_TRAILING_NEGATION_RE.search(clause_prefix)
    )


def build_normalize_hints(user_input: str, url: Optional[str] = None) -> dict:
    """生成 normalize 辅助预处理结果，供会话 AI 参考。

    不做意图判定，只填确定性信号。

    返回 dict 包含：
      - source_type_hint: URL 域名推断的 source_type（可能为 None）
      - feishu_hint: 飞书词信号（'intake_ready' / 'none' / None）
    """
    source_type_hint: Optional[str] = None
    if url:
        source_type_hint = normalize_url(url)
    if source_type_hint is None:
        # 也尝试从 user_input 里提取 URL
        source_type_hint = normalize_url(user_input)
    if source_type_hint in (None, "webpage") and _looks_like_xhs_product_text(user_input):
        source_type_hint = "xhs_product"

    feishu_hint = normalize_feishu_hint(user_input)
    if feishu_hint is None and url:
        feishu_hint = normalize_feishu_hint(url)

    return {
        "source_type_hint": source_type_hint,
        "feishu_hint": feishu_hint,
    }


def _looks_like_xhs_product_text(text: str) -> bool:
    """识别小红书商品调研入口文本。"""
    return bool(_XHS_PRODUCT_TEXT_RE.search(text))


# ---------------------------------------------------------------------------
# 会话判定结果接收与验证
# ---------------------------------------------------------------------------


class JudgmentValidationError(ValueError):
    """会话产出 JSON 不符合 schema 时抛出。"""

    def __init__(self, errors: list[str]):
        self.errors = errors
        super().__init__(f"schema_error: {'; '.join(errors)}")


def validate_judgment(judgment_dict: dict) -> list[str]:
    """校验会话产出的 8 字段 JSON，返回错误列表（空 = 合法）。

    不修改输入，不抛出异常，只返回错误描述。
    调用方按需决定是否 raise JudgmentValidationError。
    """
    errors: list[str] = []

    # 必填字段完整性
    missing = [f for f in JUDGE_OUTPUT_FIELDS if f not in judgment_dict]
    if missing:
        errors.append(f"缺少必填字段: {missing}")

    # 枚举合法性
    for field_name, valid_set in [
        ("intent_type", JUDGE_INTENT_TYPE_VALUES),
        ("primary_destination", JUDGE_PRIMARY_DESTINATION_VALUES),
        ("obsidian_layer", JUDGE_OBSIDIAN_LAYER_VALUES),
        ("raw_level", JUDGE_RAW_LEVEL_VALUES),
        ("feishu_action", JUDGE_FEISHU_ACTION_VALUES),
    ]:
        val = judgment_dict.get(field_name)
        if val is not None and val not in valid_set:
            errors.append(f"{field_name}={val!r} 不在合法枚举内: {sorted(valid_set)}")

    # 布尔字段
    for bool_field in ("needs_user_confirmation", "should_reject_or_ask"):
        val = judgment_dict.get(bool_field)
        if val is not None and not isinstance(val, bool):
            errors.append(f"{bool_field} 必须是布尔值，实际为 {type(val).__name__}")

    # decision_basis 非空
    basis = judgment_dict.get("decision_basis", "")
    if not basis or not str(basis).strip():
        errors.append("decision_basis 不能为空")

    # 层 × 形态矩阵
    layer = judgment_dict.get("obsidian_layer", "none")
    feishu = judgment_dict.get("feishu_action", "none")
    if layer and feishu and not errors:
        allowed = _LAYER_FEISHU_MATRIX.get(str(layer), frozenset(JUDGE_FEISHU_ACTION_VALUES))
        if feishu not in allowed:
            errors.append(
                f"obsidian_layer={layer!r} 与 feishu_action={feishu!r} "
                f"不在合法层×形态矩阵内（允许: {sorted(allowed)}）"
            )

    return errors


def build_judgment_from_session(judgment_dict: dict) -> JudgeOutput:
    """从会话产出的 8 字段 dict 构建 JudgeOutput。

    会先经过 validate_judgment 校验；不合法时抛出 JudgmentValidationError。
    这是 orchestrator 的主要接入点：会话完成意图判定后，
    orchestrator 调用此函数接收结果，再喂给 route()。

    Args:
        judgment_dict: 会话产出的 JSON dict（8 字段）。

    Returns:
        合法的 JudgeOutput 实例。

    Raises:
        JudgmentValidationError: 字段枚举/格式不合法。
    """
    normalized_dict = normalize_judge_output(judgment_dict)
    errors = list(normalized_dict.get("schema_errors", []))
    errors.extend(validate_judgment(normalized_dict))
    if errors:
        raise JudgmentValidationError(errors)

    return JudgeOutput(
        intent_type=normalized_dict["intent_type"],
        primary_destination=normalized_dict["primary_destination"],
        obsidian_layer=normalized_dict["obsidian_layer"],
        raw_level=normalized_dict["raw_level"],
        feishu_action=normalized_dict["feishu_action"],
        needs_user_confirmation=bool(normalized_dict.get("needs_user_confirmation", True)),
        should_reject_or_ask=bool(normalized_dict.get("should_reject_or_ask", False)),
        decision_basis=str(normalized_dict.get("decision_basis", "")),
    )


# ---------------------------------------------------------------------------
# 无判定时的占位输出（orchestrator 无 judgment 注入时使用）
# ---------------------------------------------------------------------------

def make_pending_judgment(user_input: str = "", url: str = "") -> JudgeOutput:
    """在没有会话判定结果时生成占位输出。

    不做主判推断，标记 should_reject_or_ask=True，
    提示「判定应由会话完成」。orchestrator 不会用死规则填充意图。

    Args:
        user_input: 用户原话（用于生成提示信息）。
        url: 可选 URL（用于 normalize 辅助）。

    Returns:
        JudgeOutput（should_reject_or_ask=True，带 normalize 辅助信息）。
    """
    hints = build_normalize_hints(user_input, url or None)
    hint_parts = []
    if hints["source_type_hint"]:
        hint_parts.append(f"source_type 初步推断={hints['source_type_hint']!r}")
    if hints["feishu_hint"]:
        hint_parts.append(f"飞书词信号={hints['feishu_hint']!r}")

    basis = (
        "判定尚未由会话 AI 完成。"
        + (f"确定性辅助信号：{'; '.join(hint_parts)}。" if hint_parts else "")
        + "请会话按 JUDGE_PROMPT 完成意图判定后，通过 --judgment 注入结果。"
    )

    return JudgeOutput(
        intent_type="unknown",
        primary_destination="manual_review",
        obsidian_layer="none",
        raw_level="none",
        feishu_action="none",
        needs_user_confirmation=True,
        should_reject_or_ask=True,
        decision_basis=basis,
    )


# ---------------------------------------------------------------------------
# A1-A10 验收样例（开发期语义回归用，不进运行时）
# ---------------------------------------------------------------------------

ACCEPTANCE_SAMPLES = [
    {
        "id": "A1",
        "input": "这篇公众号文章帮我处理一下",
        "description": "默认 Obsidian；不触发飞书；外部资料按 raw-full 处理",
        "expected": {
            "intent_type": "external_source",
            "primary_destination": "obsidian",
            "obsidian_layer": "raw",
            "raw_level": "raw-full",
            "feishu_action": "none",
            "should_reject_or_ask": False,
        },
    },
    {
        "id": "A2",
        "input": "这篇公众号文章收录到飞书知识库",
        "description": "明确飞书词 → feishu_action=intake_ready, primary_destination=both",
        "expected": {
            "feishu_action": "intake_ready",
            "primary_destination": "both",
            "should_reject_or_ask": False,
        },
    },
    {
        "id": "A3",
        "input": "把 Echo hook 误拦截经验记到 Obsidian",
        "description": "项目经验 → note 或 compiled，不触发飞书",
        "expected": {
            "primary_destination": "obsidian",
            "feishu_action": "none",
            "should_reject_or_ask": False,
        },
    },
    {
        "id": "A4",
        "input": "这个 bug 修一下，不用记录",
        "description": "一次性任务 → one_off, primary_destination=none",
        "expected": {
            "intent_type": "one_off",
            "primary_destination": "none",
        },
    },
    {
        "id": "A5",
        "input": "根据这篇资料生成公众号选题",
        "description": "写作草稿 + 外部资料引用 → topic + raw-full",
        "expected": {
            "obsidian_layer": "topic",
            "raw_level": "raw-full",
        },
    },
    {
        "id": "A6",
        "input": "这篇已经发出去了，帮我回写发布记录",
        "description": "发布记录 → published 层",
        "expected": {
            "intent_type": "published",
            "obsidian_layer": "published",
        },
    },
    {
        "id": "A7",
        "input": "把小红书虚拟资料商品案例入表",
        "description": "「入表」= 明确飞书词 → feishu_action=intake_ready",
        "expected": {
            "feishu_action": "intake_ready",
        },
    },
    {
        "id": "A8",
        "input": "刚才的方案不错，沉淀成方法论",
        "description": "方法论沉淀 → compiled，不触发飞书",
        "expected": {
            "obsidian_layer": "compiled",
            "primary_destination": "obsidian",
            "feishu_action": "none",
        },
    },
    {
        "id": "A9",
        "input": "帮我处理一下这个东西",
        "description": "纯模糊请求 → should_reject_or_ask=true",
        "expected": {
            "should_reject_or_ask": True,
            "primary_destination": "manual_review",
        },
    },
    {
        "id": "A10",
        "input": "这篇外部文章可以做成对外资料产品，先看看值不值得收录",
        "description": "询问价值 → suggest_intake（不是 intake_ready）",
        "expected": {
            "feishu_action": "suggest_intake",
        },
    },
]


# ---------------------------------------------------------------------------
# 兼容层（保留旧接口，避免破坏现有调用方）
# DEPRECATED: orchestrator 应改用 build_judgment_from_session() 注入会话判定结果。
# 现有调用方 orchestrator.py 已改为 make_pending_judgment()。
# 此函数仅作兼容保留，不做意图主判，返回 pending 占位输出。
# ---------------------------------------------------------------------------

def judge(user_input: str, context: Optional[str] = None) -> JudgeOutput:
    """兼容层：旧接口保留。不做意图主判，返回 pending 占位输出。

    DEPRECATED: 意图判定应由会话 AI 按 JUDGE_PROMPT 完成，
    再通过 build_judgment_from_session() 注入 orchestrator。
    """
    return make_pending_judgment(user_input=user_input, url=context or "")


def judge_to_dict(user_input: str, context: Optional[str] = None) -> dict:
    """兼容层：judge() 的 dict 版本。DEPRECATED。"""
    return judge(user_input, context).to_dict()
