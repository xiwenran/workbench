"""feishu_handoff.py — 飞书 handoff 对象生成。

Wave 2 规格 §5.7。

本模块只生成 handoff 文件对象（dict / JSON），
绝不导入 lark CLI，绝不发送任何 HTTP 请求到飞书。

feishu_action 三态：
  suggest_intake  — 只建议进飞书，等用户确认
  intake_ready    — 用户已明确说「收录到飞书」，可交给飞书 Skill
  none            — 不进飞书

禁止：
  - 因「看起来适合」直接设 intake_ready
  - 未经确认把个人想法写入飞书
  - 任何形式的飞书 API 调用（不 import requests / urllib / lark 相关包）
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Optional

# ---------------------------------------------------------------------------
# feishu_action 枚举常量
# ---------------------------------------------------------------------------

FEISHU_ACTION_SUGGEST = "suggest_intake"
FEISHU_ACTION_READY = "intake_ready"
FEISHU_ACTION_NONE = "none"

FEISHU_ACTION_VALUES = frozenset([
    FEISHU_ACTION_SUGGEST,
    FEISHU_ACTION_READY,
    FEISHU_ACTION_NONE,
])

HANDOFF_VERSION = "2.0.0"
LARK_KNOWLEDGE_INTAKE_SKILL = "lark-knowledge-intake"
LARK_KNOWLEDGE_UPGRADE_SKILL = "lark-knowledge-upgrade"
UPGRADE_SCORE_THRESHOLD = 4

INTAKE_PREFILL_FIELDS = (
    "标题",
    "收录时间",
    "来源渠道",
    "原始链接",
    "备注",
    "AI摘要",
    "关键词标签",
    "底层逻辑分类",
    "专题归属",
    "资产形态",
    "适用场景",
    "可执行性",
    "信息密度",
    "独特性",
    "综合评分",
    "是否可复用",
    "是否可产品化",
    "产品化方向",
    "潜在价值说明",
    "处理状态",
    "升级备注",
    "关联目录索引",
)

FIVE_DIMENSION_FIELDS = (
    "产品形态",
    "流量与转化",
    "赛道与竞争",
    "操盘手画像",
    "机会洞察",
)

SCORE_FIELDS = (
    "可执行性",
    "信息密度",
    "独特性",
    "综合评分",
)

PRODUCT_RESEARCH_DIMENSIONS = [
    {
        "name": "产品形态",
        "question": "在提供什么价值？层级、定价、交付方式是什么？",
        "score_maps_to": "可执行性",
    },
    {
        "name": "流量与转化",
        "question": "用户怎么找到并信任它？内容到成交路径是什么？",
        "score_maps_to": "可执行性",
    },
    {
        "name": "赛道与竞争",
        "question": "处于哪个细分赛道？竞争烈度和差异化是什么？",
        "score_maps_to": "信息密度",
    },
    {
        "name": "操盘手画像",
        "question": "谁在背后做？处于什么阶段，核心能力是什么？",
        "score_maps_to": "信息密度",
    },
    {
        "name": "机会洞察",
        "question": "我能拿走什么？有哪些可迁移机会和风险？",
        "score_maps_to": "独特性",
    },
]


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------

@dataclass
class FeishuHandoffObject:
    """飞书 handoff 对象。

    仅作为数据载体，不触发任何外部 IO。
    写出到 /tmp 或其他临时路径时由调用方负责。
    """
    handoff_version: str = HANDOFF_VERSION
    source_object_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    obsidian_file: str = ""
    feishu_action: str = FEISHU_ACTION_NONE
    reason: str = ""
    target_skill: str = ""              # 建议交给哪个 skill，如 "lark-knowledge-intake"
    payload: dict = field(default_factory=dict)
    requires_user_confirmation: bool = True
    generated_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )

    def validate(self) -> list[str]:
        errors: list[str] = []
        if self.feishu_action not in FEISHU_ACTION_VALUES:
            errors.append(
                f"feishu_action={self.feishu_action!r} 不合法。"
                f"合法值: {sorted(FEISHU_ACTION_VALUES)}"
            )
        if self.feishu_action == FEISHU_ACTION_READY and self.requires_user_confirmation:
            errors.append(
                "feishu_action=intake_ready 时 requires_user_confirmation 应为 False "
                "（用户已明确确认）。"
            )
        if self.feishu_action == FEISHU_ACTION_SUGGEST and not self.requires_user_confirmation:
            errors.append(
                "feishu_action=suggest_intake 时 requires_user_confirmation 必须为 True。"
            )
        return errors

    def to_dict(self) -> dict:
        return {
            "handoff_version":           self.handoff_version,
            "source_object_id":          self.source_object_id,
            "obsidian_file":             self.obsidian_file,
            "feishu_action":             self.feishu_action,
            "reason":                    self.reason,
            "target_skill":              self.target_skill,
            "payload":                   self.payload,
            "requires_user_confirmation": self.requires_user_confirmation,
            "generated_at":              self.generated_at,
        }

    def to_json(self, indent: int = 2) -> str:
        """序列化为 JSON 字符串（不写文件，调用方决定是否落盘）。"""
        return json.dumps(self.to_dict(), ensure_ascii=False, indent=indent)

    def to_markdown(self) -> str:
        """序列化为 Markdown handoff 摘要（用于 dry-run 展示）。"""
        action_label = {
            FEISHU_ACTION_SUGGEST: "📋 建议进飞书（等用户确认）",
            FEISHU_ACTION_READY:   "✅ 已确认，可交给飞书 Skill",
            FEISHU_ACTION_NONE:    "🚫 不进飞书",
        }.get(self.feishu_action, self.feishu_action)

        confirm_label = (
            "⚠ 需用户确认后才可执行"
            if self.requires_user_confirmation
            else "已获用户确认"
        )

        lines = [
            "## 飞书 Handoff 对象",
            "",
            f"- **版本**: {self.handoff_version}",
            f"- **ID**: `{self.source_object_id}`",
            f"- **来源文件**: `{self.obsidian_file}`",
            f"- **飞书动作**: {action_label}",
            f"- **理由**: {self.reason}",
            f"- **目标 Skill**: `{self.target_skill or '（未指定）'}`",
            f"- **确认状态**: {confirm_label}",
            f"- **生成时间**: {self.generated_at}",
        ]
        if self.payload:
            lines += ["", "### Payload", "```json",
                      json.dumps(self.payload, ensure_ascii=False, indent=2), "```"]
        issues = self.validate()
        if issues:
            lines += ["", "### ⚠ 校验问题"]
            for issue in issues:
                lines.append(f"- {issue}")
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# 工厂函数
# ---------------------------------------------------------------------------

def build_suggest_handoff(
    *,
    obsidian_file: str,
    reason: str,
    target_skill: str = LARK_KNOWLEDGE_INTAKE_SKILL,
    payload: Optional[dict] = None,
) -> FeishuHandoffObject:
    """创建 suggest_intake handoff（等用户确认，requires_user_confirmation=True）。"""
    return FeishuHandoffObject(
        obsidian_file=obsidian_file,
        feishu_action=FEISHU_ACTION_SUGGEST,
        reason=reason,
        target_skill=target_skill,
        payload=payload or {},
        requires_user_confirmation=True,
    )


def build_intake_ready_handoff(
    *,
    obsidian_file: str,
    reason: str,
    target_skill: str = LARK_KNOWLEDGE_INTAKE_SKILL,
    payload: Optional[dict] = None,
) -> FeishuHandoffObject:
    """创建 intake_ready handoff（用户已明确说收录，requires_user_confirmation=False）。

    调用此函数前调用方必须确认用户已显式授权（如说了「收录到飞书」「入表」等）。
    """
    return FeishuHandoffObject(
        obsidian_file=obsidian_file,
        feishu_action=FEISHU_ACTION_READY,
        reason=reason,
        target_skill=target_skill,
        payload=payload or {},
        requires_user_confirmation=False,
    )


def build_none_handoff(
    *,
    obsidian_file: str,
    reason: str = "不需要进入飞书",
) -> FeishuHandoffObject:
    """创建 none handoff（不进飞书）。"""
    return FeishuHandoffObject(
        obsidian_file=obsidian_file,
        feishu_action=FEISHU_ACTION_NONE,
        reason=reason,
        requires_user_confirmation=False,
    )


def build_lark_knowledge_payload(
    *,
    title: str,
    source_type: str,
    canonical_url: str,
    intent_type: str,
    asset_shape: str = "",
    obsidian_layer: str = "",
    candidate_target: str = "",
    collected_on: str = "",
    source_channel: str = "",
    note: str = "",
    ai_summary: str = "",
    keyword_tags: Optional[list[str]] = None,
    logic_category: str = "",
    topic: str = "",
    use_case: str = "",
    execution_score: str = "",
    information_density: str = "",
    uniqueness: str = "",
    total_score: Optional[int] = None,
    reusable: Optional[bool] = None,
    productizable: Optional[bool] = None,
    product_direction: str = "",
    value_statement: str = "",
    processing_status: str = "",
    upgrade_note: str = "",
    directory_index: str = "",
    five_dimensions: Optional[dict[str, str]] = None,
    intake_result_record_id: str = "",
    source_mapping: Optional[dict[str, str]] = None,
) -> dict:
    """构造交给 lark-knowledge-intake 的纯数据 payload，不触发飞书 API。"""
    is_product_research = source_type == "xhs_product" or asset_shape == "product_research"
    resolved_source_channel = source_channel or ("小红书商品" if is_product_research else "")
    resolved_asset_shape = "商品调研" if is_product_research else asset_shape
    resolved_topic = topic or ("小红书虚拟产品" if is_product_research else "")
    resolved_processing_status = processing_status or (
        "待升级"
        if total_score is not None and total_score >= UPGRADE_SCORE_THRESHOLD
        else ""
    )
    dimensions = five_dimensions or {}
    prefill_fields = {
        "标题": title or "",
        "收录时间": collected_on,
        "来源渠道": resolved_source_channel,
        "原始链接": canonical_url or "",
        "备注": note,
        "AI摘要": ai_summary,
        "关键词标签": list(keyword_tags or []),
        "底层逻辑分类": logic_category,
        "专题归属": resolved_topic,
        "资产形态": resolved_asset_shape,
        "适用场景": use_case,
        "可执行性": [execution_score] if execution_score else [],
        "信息密度": [information_density] if information_density else [],
        "独特性": [uniqueness] if uniqueness else [],
        "综合评分": total_score,
        "是否可复用": reusable,
        "是否可产品化": productizable,
        "产品化方向": product_direction,
        "潜在价值说明": value_statement,
        "处理状态": resolved_processing_status,
        "升级备注": upgrade_note,
        "关联目录索引": directory_index,
    }
    five_dimension_framework = {
        field_name: dimensions.get(field_name, "")
        for field_name in FIVE_DIMENSION_FIELDS
    }
    scorecard = {
        "可执行性": [execution_score] if execution_score else [],
        "信息密度": [information_density] if information_density else [],
        "独特性": [uniqueness] if uniqueness else [],
        "综合评分": total_score,
    }
    should_upgrade = total_score is not None and total_score >= UPGRADE_SCORE_THRESHOLD
    upgrade_handoff = {
        "target_skill": LARK_KNOWLEDGE_UPGRADE_SKILL,
        "trigger_rule": f"综合评分 >= {UPGRADE_SCORE_THRESHOLD}",
        "should_upgrade": should_upgrade,
        "record_id_source": (
            "lark-knowledge-intake.write_result.record_id"
            if should_upgrade else ""
        ),
        "record_id": intake_result_record_id if should_upgrade else "",
        "input_payload": (
            {"record_id": intake_result_record_id or "<intake_result.record_id>"}
            if should_upgrade else {}
        ),
        "instruction": (
            "intake 写入成功后，使用返回的 record_id 调用 lark-knowledge-upgrade。"
            if should_upgrade else
            "综合评分低于 4，不生成升级交接。"
        ),
    }
    payload = {
        "title": title or "",
        "source_type": source_type,
        "canonical_url": canonical_url or "",
        "intent_type": intent_type or "",
        "asset_shape": asset_shape or "",
        "obsidian_layer": obsidian_layer or "",
        "candidate_target": candidate_target or "",
    }
    if is_product_research:
        payload["lark_knowledge_intake"] = {
            "target_skill": LARK_KNOWLEDGE_INTAKE_SKILL,
            "contract": "lark-knowledge-intake-22-fields",
            "source_channel": resolved_source_channel,
            "asset_shape": "商品调研",
            "primary_topic": resolved_topic,
            "analysis_framework": "商业洞察5维框架",
            "dimensions": PRODUCT_RESEARCH_DIMENSIONS,
            "prefill_fields": prefill_fields,
            "prefill_field_order": list(INTAKE_PREFILL_FIELDS),
            "five_dimension_framework": five_dimension_framework,
            "scorecard": scorecard,
            "score_fields": {
                "可执行性": "由产品形态、流量与转化两维判断",
                "信息密度": "由赛道与竞争、操盘手画像两维判断",
                "独特性": "由机会洞察判断",
                "综合评分": "1-5 分；评分 >= 4 时触发自动升级",
            },
            "auto_upgrade": {
                "trigger": "综合评分 >= 4",
                "target_skill": LARK_KNOWLEDGE_UPGRADE_SKILL,
            },
            "upgrade_handoff": upgrade_handoff,
            "handoff_steps": [
                "交给 lark-knowledge-intake 按 22 字段结构化处理。",
                "用户确认后写入飞书多维表格。",
                "读取 intake 写入结果中的 record_id。",
                "若综合评分 >= 4，用 record_id 触发 lark-knowledge-upgrade。",
            ],
            "source_mapping": dict(source_mapping or {}),
            "compiled_layer_guard": {
                "auto_write_compiled_body": False,
                "requires_manual_confirmation": True,
                "note": "只生成飞书交接 payload，不自动改 compiled 正文。",
            },
        }
    return payload


def decide_feishu_action(
    *,
    asset_shape: str,
    user_confirmed_intake: bool = False,
    is_personal_draft: bool = False,
) -> str:
    """根据 asset_shape 和用户确认状态推断 feishu_action。

    规则（严格顺序）：
      1. 用户已明确说「收录」→ intake_ready
      2. 个人草稿/想法 → none（不未经确认入表）
      3. 适合飞书知识库的形态（source、compiled 类）→ suggest_intake
      4. 其余 → none
    """
    if user_confirmed_intake:
        return FEISHU_ACTION_READY

    if is_personal_draft:
        return FEISHU_ACTION_NONE

    # 适合飞书收录的 shape
    feishu_friendly_shapes = frozenset([
        "cognition_experience",
        "decision",
        "engineering_project",
        "content_product",
        "note",
    ])
    if asset_shape in feishu_friendly_shapes:
        return FEISHU_ACTION_SUGGEST

    return FEISHU_ACTION_NONE
