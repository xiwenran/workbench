"""report_render.py — 用户可读报告渲染层（T4）。

把 OrchestratorResult 渲染为普通用户能看懂的报告。

规格来源：产品方案 §二十二补充 第2节「用户可见输出示例」+ 第3节约束：
  ① 识别成什么资料
  ② 默认进 Obsidian 还是建议飞书（及为什么）
  ③ raw-lite / raw-full 判断 + 为什么需要这个证据等级
  ④ 抓取失败时提示「可粘贴正文继续」
  ⑤ 建议生成哪些草稿（raw/note/选题）
  ⑥ 去重结果
  ⑦ 往回织建议（只给清单不自动改）
  ⑧ 下一步
  + 末尾 radar 文字建议（不实现 radar_bridge 模块）
"""

from __future__ import annotations

import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from scripts.obsidian_pipeline.orchestrator import (
    OrchestratorResult,
    _resolve_effective_feishu_action,
)


# ---------------------------------------------------------------------------
# 人话映射表（隐藏技术字段名）
# ---------------------------------------------------------------------------

_SOURCE_TYPE_LABELS: dict[str, str] = {
    "wechat_article": "微信公众号文章",
    "github":         "GitHub 页面",
    "webpage":        "普通网页",
    "feishu_doc":     "飞书文档",
    "manual":         "手动粘贴的文字内容",
    "unknown":        "未知类型链接",
}

_INTENT_TYPE_LABELS: dict[str, str] = {
    "external_source": "外部资料（值得收录归档）",
    "ai_session":      "AI 会话洞察 / 经验沉淀",
    "project_fact":    "项目事实 / 踩坑记录",
    "content_draft":   "内容草稿 / 文案创作",
    "published":       "已发布内容",
    "one_off":         "一次性任务（不入库）",
    "unknown":         "意图不明，需要人工判断",
}

_OBSIDIAN_LAYER_LABELS: dict[str, str] = {
    "raw":      "原始资料层（raw）",
    "note":     "笔记层（note）",
    "compiled": "沉淀层（compiled）",
    "topic":    "选题 / 内容创作层（topic）",
    "published":"已发布层（published）",
    "none":     "不入 Obsidian",
}

_RAW_LEVEL_REASONS: dict[str, str] = {
    "raw-lite": (
        "保存链接+摘要就够了（raw-lite）——这类资料作为背景参考，"
        "不需要完整正文也能在知识库里找到来源。"
    ),
    "raw-full": (
        "需要完整正文留底（raw-full）——这类外部资料有较高引用价值，"
        "原站可能删除或变更，建议把全文保存下来。"
    ),
    "none": "不需要保存原始正文。",
}

_FETCH_STATE_LABELS: dict[str, str] = {
    "fetched-text": "已抓取正文",
    "raw-link":     "只有链接（未获取正文）",
    "fetch-failed": "抓取失败",
    "manual-note":  "手动粘贴正文",
}

_DEST_LABELS: dict[str, str] = {
    "obsidian":      "默认进 Obsidian（本地知识库）",
    "feishu":        "建议直接进飞书（知识库表格）",
    "both":          "同时进 Obsidian + 飞书",
    "none":          "不入库（一次性任务）",
    "manual_review": "需要人工确认去向",
}

_FEISHU_ACTION_LABELS: dict[str, str] = {
    "none":           None,   # 不显示
    "suggest_intake": "建议入飞书，等你确认",
    "intake":         "已明确要入飞书",
    "upgrade":        "建议升级现有飞书条目",
    "manual_review":  "飞书操作待人工判断",
}

_ROUTE_REASON_CN: dict[str, str] = {
    "one_off intent: no archiving required.":
        "一次性任务，无需入库。",
    "AI session insight → compiled/cognition_experience.":
        "AI 会话洞察，建议沉淀到认知经验层。",
    "Project fact (changelog/pitfall) → compiled/engineering_project.":
        "项目事实 / 踩坑记录，建议沉淀到工程项目层。",
    "Publish record → published/published.":
        "发布记录，归入已发布层。",
}

_ROUTE_REASON_PREFIX_CN: list[tuple[str, str]] = [
    (
        "External source (",
        None,  # 用 _translate_external_reason() 处理带变量的情形
    ),
    (
        "Unrecognised intent_type=",
        "意图识别有歧义，建议补充说明（如「帮我收录这篇文章到知识库」）。",
    ),
]


def _translate_route_reason(reason: str) -> str:
    """把路由层英文 reason 转成用户可读的中文。

    优先精确匹配；其次前缀匹配；最后保留原文（技术词汇过滤交给调用方）。
    """
    if not reason:
        return reason

    # 精确匹配
    if reason in _ROUTE_REASON_CN:
        return _ROUTE_REASON_CN[reason]

    # 处理含变量的外部资料原因
    if reason.startswith("External source ("):
        if "without strong value hypothesis" in reason:
            # 提取 source 类型
            src = reason.split("(")[1].split(")")[0] if "(" in reason else ""
            src_label = _SOURCE_TYPE_LABELS.get(src, src)
            return f"外部{src_label}，作为参考资料保存（原始链接层）。"
        elif "with value hypothesis" in reason:
            src = reason.split("(")[1].split(")")[0] if "(" in reason else ""
            src_label = _SOURCE_TYPE_LABELS.get(src, src)
            return f"外部{src_label}，且有明确收录价值，建议沉淀到认知经验层。"

    if reason.startswith("Unrecognised intent_type="):
        return "意图识别有歧义，建议补充说明（如「帮我收录这篇文章到知识库」）。"

    # 兜底：保留原文（调用方决定是否过滤）
    return reason


_DEDUPE_STATUS_LABELS: dict[str, str] = {
    "none":     "✅ 未发现重复",
    "possible": "🟡 可能有重复（建议人工核查）",
    "likely":   "🟠 较可能重复",
    "exact":    "🔴 确定重复，建议跳过新建",
}

_DEDUPE_ACTION_LABELS: dict[str, str] = {
    "create_new":         "新建文件",
    "append_to_existing": "追加到已有文件",
    "skip":               "跳过（已有完全相同记录）",
    "manual_review":      "人工核查",
}


# ---------------------------------------------------------------------------
# 主渲染函数
# ---------------------------------------------------------------------------

def render_report(result: OrchestratorResult, verbose: bool = False) -> str:
    """把 OrchestratorResult 渲染为普通用户可读的报告。

    参数
    ----
    result  : OrchestratorResult
    verbose : True 时额外展示草稿预览和技术摘要

    返回
    ----
    str — 纯文本报告（含 Markdown 格式）
    """
    lines: list[str] = []
    _h = lines.append

    _h("=" * 60)
    _h("  知识库入口分析报告（dry-run 预览）")
    _h("=" * 60)
    _h("")

    # ------------------------------------------------------------------
    # ① 识别结果
    # ------------------------------------------------------------------
    _h("## ① 这是什么资料")
    _h("")

    source_label = _SOURCE_TYPE_LABELS.get(
        result.detected_source_type, result.detected_source_type
    )
    _h(f"- **来源类型**：{source_label}")

    if result.detected_notes:
        _h(f"- **补充说明**：{result.detected_notes}")

    # 抓取状态
    so = result.source_object
    if so:
        fetch_label = _FETCH_STATE_LABELS.get(so.fetch_state or "", so.fetch_state or "未知")
        _h(f"- **内容状态**：{fetch_label}")
        if so.title:
            _h(f"- **标题**：{so.title}")

    # 意图判断
    judge_norm = result.judge_normalized
    if judge_norm:
        intent = judge_norm.get("intent_type", "unknown")
        intent_label = _INTENT_TYPE_LABELS.get(intent, intent)
        _h(f"- **资料类型判断**：{intent_label}")

        if judge_norm.get("decision_basis"):
            _h(f"- **判断依据**：{judge_norm['decision_basis']}")

    _h("")

    # ------------------------------------------------------------------
    # ④ 抓取失败提示（提前到这里，让用户知道可以继续）
    # ------------------------------------------------------------------
    if so and so.fetch_state in ("fetch-failed", "raw-link"):
        _h("## ⚠ 正文抓取提示")
        _h("")
        if result.fetch_fallback_reason:
            _h(result.fetch_fallback_reason)
        else:
            _h("未能自动获取正文，已降级为只保存链接。")

        _h("")
        _h("**如何继续**：你可以把文章正文复制出来，用下面的命令粘贴进来：")
        _h("```")
        _h(f'python3 -m scripts.obsidian_pipeline.cli intake \\')
        _h(f'  --input "{result.raw_input or "（你的链接）"}" \\')
        _h(f'  --manual-content "（在此粘贴正文）"')
        _h("```")
        _h("")
        _h("即使没有正文，以下分析仍基于链接信息继续运行。")
        _h("")

    # ------------------------------------------------------------------
    # ② 去哪里（Obsidian / 飞书 / 两者）
    # ------------------------------------------------------------------
    _h("## ② 建议去向")
    _h("")

    if judge_norm:
        dest = judge_norm.get("primary_destination", "obsidian")
        dest_label = _DEST_LABELS.get(dest, dest)
        _h(f"**{dest_label}**")
        _h("")

        # 飞书操作说明（区分三态，不对 suggest/manual_review 说"已交接"）
        feishu_action = _effective_feishu_action(result)
        if feishu_action in ("intake", "intake_ready"):
            _h("- **飞书**：已按你的要求生成收录飞书的交接建议（intake-ready）")
        elif feishu_action == "suggest_intake":
            _h("- **飞书**：这条资料**可考虑**收录飞书，待你确认后再走入表流程（当前未交接）")
        else:
            _h("- **飞书**：默认不进飞书")

        _h("")

    # 路由说明（过滤内部 schema 错误，只给用户看有意义的信息）
    if result.router_output:
        ro = result.router_output
        if ro.candidate_target:
            _h(f"- **Obsidian 落点**：`{ro.candidate_target}`")
        # 过滤 schema 错误信息（内部技术词汇，不暴露给用户）
        reason_is_schema_error = ro.reason and (
            "Unrecognised" in ro.reason
            or "schema" in ro.reason.lower()
            or "intent_type=" in ro.reason
        )
        if ro.reason and not reason_is_schema_error:
            _h(f"- **路由原因**：{_translate_route_reason(ro.reason)}")
        if ro.should_reject_or_ask:
            if reason_is_schema_error:
                _h("- ⚠ **建议**：意图识别有歧义，建议在 --intent 参数里说清楚你想做什么（例如「帮我收录这篇文章到知识库」）。")
            else:
                _h(f"- ⚠ **需要追问**：{ro.reason}")
        _h("")

    # ------------------------------------------------------------------
    # ③ raw-lite / raw-full 说明
    # ------------------------------------------------------------------
    if judge_norm and judge_norm.get("raw_level") not in (None, "none"):
        _h("## ③ 保存方式")
        _h("")
        raw_level = judge_norm.get("raw_level", "raw-lite")
        raw_reason = _RAW_LEVEL_REASONS.get(raw_level, "")
        _h(raw_reason)
        _h("")

    # ------------------------------------------------------------------
    # ⑤ 建议生成哪些草稿
    # ------------------------------------------------------------------
    _h("## ⑤ 建议草稿")
    _h("")

    if judge_norm:
        obsidian_layer = judge_norm.get("obsidian_layer", "none")
        layer_label = _OBSIDIAN_LAYER_LABELS.get(obsidian_layer, obsidian_layer)

        if obsidian_layer != "none":
            _h(f"建议生成 **{layer_label}** 草稿。")

            # 具体草稿说明
            if obsidian_layer == "raw":
                _h("内容：链接 + 标题 + 摘要，归入 `来源资料/` 目录。")
            elif obsidian_layer == "note":
                _h("内容：要点整理 + 个人理解，归入 `笔记/` 目录。")
            elif obsidian_layer == "compiled":
                _h("内容：方法论 / SOP 沉淀，归入 `认知/` 目录。")
            elif obsidian_layer == "topic":
                _h("内容：选题/草稿/文案，归入 `分享/` 目录。")
            elif obsidian_layer == "published":
                _h("内容：发布记录 + 引用链，归入 `分享/已发布/` 目录。")

            if result.draft_filename:
                _h(f"- **建议文件名**：`{result.draft_filename}`")
        else:
            _h("当前判定不需要生成 Obsidian 草稿。")

    _h("")

    # 草稿预览（verbose 时展示）
    if verbose and result.draft_markdown:
        _h("### 草稿预览（前 500 字）")
        _h("")
        _h("```markdown")
        _h(result.draft_markdown[:500])
        if len(result.draft_markdown) > 500:
            _h("...（已截断）")
        _h("```")
        _h("")

    # ------------------------------------------------------------------
    # ⑥ 去重结果
    # ------------------------------------------------------------------
    _h("## ⑥ 重复检查")
    _h("")

    if result.dedupe_result:
        dr = result.dedupe_result
        status_label = _DEDUPE_STATUS_LABELS.get(dr.duplicate_status, dr.duplicate_status)
        action_label = _DEDUPE_ACTION_LABELS.get(dr.recommended_action, dr.recommended_action)
        _h(f"- **结果**：{status_label}")
        _h(f"- **建议操作**：{action_label}")
        if dr.matched_files:
            _h(f"- **匹配文件**：")
            for f in dr.matched_files:
                _h(f"  - `{f}`")
        if dr.notes:
            _h(f"- **备注**：{dr.notes}")
    else:
        _h("去重检查未运行（未连接 vault）。")

    _h("")

    # ------------------------------------------------------------------
    # ⑦ 往回织建议
    # ------------------------------------------------------------------
    _h("## ⑦ 关联建议（往回织）")
    _h("")

    if result.weave_plan and result.weave_plan.suggestions:
        _h("以下是建议添加的关联链接（需你确认后手动操作，不自动改文件）：")
        _h("")
        for s in result.weave_plan.suggestions:
            tag = "可确认后写入" if s.auto_writable else "仅建议，需人工确认"
            _h(f"- **[{s.level.value}]** `{s.from_file}` → 添加关联 `{s.to_file}` （{tag}）")
            _h(f"  {s.description}")
    else:
        _h("暂无往回织建议（如需关联其他已有笔记，可手动在 Obsidian 里添加 wikilink）。")

    _h("")

    # ------------------------------------------------------------------
    # published 引用链（intent=published 时）
    # ------------------------------------------------------------------
    if result.published_record:
        _h("## 📤 发布引用链")
        _h("")
        pr = result.published_record
        _h(f"- **平台**：{pr.minimal.platform}")
        _h(f"- **标题**：{pr.minimal.title or '（未知）'}")
        if pr.chain.source_materials:
            _h(f"- **来源资料**：")
            for mat in pr.chain.source_materials:
                _h(f"  - {mat}")
        if pr.chain.manual_backfill_needed:
            _h("- ⚠ 引用链不完整，建议手动补全草稿/选题/来源链接。")
        _h("")

    # ------------------------------------------------------------------
    # ⑧ 下一步
    # ------------------------------------------------------------------
    _h("## ⑧ 下一步")
    _h("")

    next_steps = _build_next_steps(result)
    for step in next_steps:
        _h(f"- {step}")

    _h("")

    # ------------------------------------------------------------------
    # Radar 文字建议（不实现 radar_bridge 模块）
    # ------------------------------------------------------------------
    radar_hint = _radar_hint(result)
    if radar_hint:
        _h("---")
        _h("")
        _h(f"💡 **Radar 建议**：{radar_hint}")
        _h("")

    # ------------------------------------------------------------------
    # 异常/警告（如果有）
    # ------------------------------------------------------------------
    if result.step_errors or result.step_warnings:
        _h("---")
        _h("")
        _h("### 流程提示")
        for err in result.step_errors:
            _h(f"- ❌ {err}")
        for warn in result.step_warnings:
            _h(f"- ⚠ {warn}")
        _h("")

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 辅助函数
# ---------------------------------------------------------------------------

def _build_next_steps(result: OrchestratorResult) -> list[str]:
    """根据 orchestrator 结果生成「下一步」建议列表。"""
    steps: list[str] = []
    so = result.source_object
    judge_norm = result.judge_normalized

    # 抓取失败：提示粘贴正文
    if so and so.fetch_state in ("fetch-failed", "raw-link"):
        steps.append("（可选）复制文章正文，用 --manual-content 重跑以获取完整草稿")

    # 有草稿：提示查看或写入
    dest = judge_norm.get("primary_destination", "none") if judge_norm else "none"
    if dest in ("obsidian", "both") and result.draft_filename:
        steps.append(
            f"确认草稿内容后，手动写入 Obsidian：`{result.draft_filename}`"
        )

    # 飞书 handoff
    feishu_action = _effective_feishu_action(result)
    if feishu_action not in ("none", None):
        if feishu_action == "suggest_intake":
            steps.append("考虑是否把这条资料收录进飞书知识库（需你手动确认后操作）")
        elif feishu_action in ("intake", "intake_ready"):
            steps.append("用 lark-knowledge-intake 技能把这条资料写入飞书知识库")

    # 去重命中
    dr = result.dedupe_result
    if dr and dr.duplicate_status in ("possible", "likely", "exact"):
        steps.append(f"检查是否与已有文件重复：{', '.join(dr.matched_files)}")

    # 往回织
    wp = result.weave_plan
    if wp and wp.suggestions:
        l1_count = len([s for s in wp.suggestions if s.level.value == "L1"])
        if l1_count > 0:
            steps.append(f"在 Obsidian 里手动添加 {l1_count} 条关联链接（见「往回织」建议）")

    if not steps:
        steps.append("当前资料无需特殊处理，dry-run 报告仅供参考。")

    return steps


def _effective_feishu_action(result: OrchestratorResult) -> str:
    effective = getattr(result, "effective_feishu_action", "none")
    if effective not in (None, "", "none"):
        return effective
    return _resolve_effective_feishu_action(
        source_object=getattr(result, "source_object", None),
        router_output=getattr(result, "router_output", None),
        judge_normalized=getattr(result, "judge_normalized", {}) or {},
        has_session_judgment=getattr(result, "session_judgment", None) is not None,
    )


def _radar_hint(result: OrchestratorResult) -> str:
    """生成 radar 文字建议（不实现 radar_bridge 模块）。"""
    judge_norm = result.judge_normalized
    if not judge_norm:
        return ""

    intent = judge_norm.get("intent_type", "unknown")
    source = result.detected_source_type

    # 外部资料 + 成功抓取 → 适合 radar 后置
    so = result.source_object
    if intent == "external_source" and so and so.fetch_state == "fetched-text":
        return (
            "这篇资料已成功抓取且被识别为外部知识，"
            "适合接入 Wave 4 Radar 后置（让 Radar 自动监控同主题新文章）。"
            "如需配置，可告诉我「加入 radar 监控」。"
        )

    # 公众号文章 → radar 有价值
    if source == "wechat_article":
        return (
            "公众号文章是 Radar 的重要信源之一。"
            "如果这个号的内容对你持续有价值，"
            "可以把它加入 Radar 信源列表，让系统自动发现新文章。"
        )

    # 一次性任务 → 不适合 radar
    if intent == "one_off":
        return ""

    return ""
