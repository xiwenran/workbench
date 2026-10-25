"""orchestrator.py — 端到端 dry-run orchestrator（T3）。

流程（全程 dry-run，默认不写文件）：
  detect → fetch → assemble StandardSourceObject
  → 接收会话判定结果（--judgment JSON，由 AI 会话按 JUDGE_PROMPT 完成）
  → normalize → route（落点）
  → draft（草稿预览）
  → dedupe（去重）
  → weave（往回织建议）
  → published（引用链，intent=published 时触发）
  → handoff（飞书分叉建议）

架构说明（施工方案 v2 §4）：
  意图判定由 AI（Claude 会话/Skill）按 intake_judge.JUDGE_PROMPT 完成，
  通过 judgment 参数注入此 orchestrator；运行时不内嵌独立 LLM/豆包 API。
  无 judgment 注入时：用 make_pending_judgment() 占位，标记 should_reject_or_ask=True，
  不用死规则推断意图。

产品方案锚点：§二十二补充 第3节「对施工方案的约束」
"""

from __future__ import annotations

import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from scripts.obsidian_pipeline.channel_detect import detect_channel
from scripts.obsidian_pipeline.fetchers import fetch, FetchBackend, FetchResult
from scripts.obsidian_router.intake_judge import (
    JudgeOutput,
    JudgmentValidationError,
    build_judgment_from_session,
    make_pending_judgment,
)
from scripts.obsidian_router.normalize import normalize_judge_output
from scripts.obsidian_router.route import route
from scripts.obsidian_router.schema import StandardSourceObject, RouterOutput
from scripts.obsidian_pipeline.markdown_templates import generate_draft, suggest_filename
from scripts.obsidian_pipeline.dedupe import check_dedupe, scan_vault_records, DedupeResult
from scripts.obsidian_relations.weave import suggest_weave, WeavePlan
from scripts.obsidian_relations.published_chain import (
    PublishedRecord,
    PublishedMinimal,
    PublishedChain,
    PublishedReview,
)
from scripts.obsidian_relations.feishu_handoff import (
    build_suggest_handoff,
    build_intake_ready_handoff,
    build_lark_knowledge_payload,
    FeishuHandoffObject,
)


# ---------------------------------------------------------------------------
# 结果数据结构
# ---------------------------------------------------------------------------

@dataclass
class OrchestratorResult:
    """orchestrator 端到端 dry-run 的完整结果。

    每个步骤的产物都在此保存，供 report_render.py 渲染用户可读报告。
    """
    # 输入
    raw_input: str = ""                  # 用户输入（URL 或文本）
    intent_hint: str = ""                # 用户 --intent 注入
    session_judgment: Optional[dict] = None  # 会话 AI 判定结果 JSON（8 字段）

    # Step 1: detect
    detected_source_type: str = "unknown"
    detected_is_url: bool = False
    detected_notes: str = ""

    # Step 2: fetch
    fetch_result: Optional[FetchResult] = None
    fetch_fallback_reason: str = ""      # 降级原因（人话版）

    # Step 3: source object（fetch 完成后的标准化对象）
    source_object: Optional[StandardSourceObject] = None

    # Step 4: intake_judge
    judge_output: Optional[JudgeOutput] = None
    judge_normalized: dict = field(default_factory=dict)

    # Step 5: route
    router_output: Optional[RouterOutput] = None

    # Step 6: draft
    draft_markdown: str = ""
    draft_filename: str = ""

    # Step 7: dedupe
    dedupe_result: Optional[DedupeResult] = None

    # Step 8: weave
    weave_plan: Optional[WeavePlan] = None

    # Step 9: published chain（intent=published 时）
    published_record: Optional[PublishedRecord] = None

    # Step 10: handoff
    handoff_object: Optional[FeishuHandoffObject] = None
    effective_feishu_action: str = "none"

    # 流程诊断
    step_errors: list[str] = field(default_factory=list)
    step_warnings: list[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# 核心 orchestrator
# ---------------------------------------------------------------------------


def _extract_embedded_manual_note(
    raw_input: str,
    extracted_url: Optional[str],
) -> Optional[str]:
    """提取句子 + URL 场景里 URL 之外的人工摘录内容。"""
    if not raw_input or not raw_input.strip():
        return None
    if not extracted_url:
        return raw_input.strip()
    manual_text = raw_input.replace(extracted_url, " ", 1)
    manual_text = " ".join(manual_text.split()).strip()
    return manual_text or None


def run_orchestrator(
    raw_input: str,
    *,
    intent_hint: str = "",
    manual_content: Optional[str] = None,
    vault_path: Optional[Path] = None,
    backend: Optional[FetchBackend] = None,
    judgment: Optional[dict] = None,
) -> OrchestratorResult:
    """运行端到端 dry-run orchestrator。

    参数
    ----
    raw_input     : URL 或文本（用户输入）
    intent_hint   : 用户通过 --intent 注入的意图描述
    manual_content: 用户手动粘贴的正文（公众号等抓不到时使用）
    vault_path    : Obsidian vault 路径（用于去重；None 则用空 vault）
    backend       : FetchBackend 依赖注入（测试用；None 则用 RealBackend）
    judgment      : 会话 AI 产出的 8 字段判定 JSON。
                    由 Claude 会话按 intake_judge.JUDGE_PROMPT 完成意图判定后注入。
                    None 时：用 make_pending_judgment() 占位，标记 should_reject_or_ask=True，
                    不用死规则推断意图。

    返回
    ----
    OrchestratorResult（全程 dry-run，不写文件）
    """
    result = OrchestratorResult(
        raw_input=raw_input,
        intent_hint=intent_hint,
        session_judgment=judgment,
    )

    # ------------------------------------------------------------------
    # Step 1: 渠道识别
    # ------------------------------------------------------------------
    try:
        detect_result = detect_channel(raw_input)
        result.detected_source_type = detect_result.source_type
        result.detected_is_url = detect_result.is_url
        result.detected_notes = detect_result.notes
    except Exception as exc:
        result.step_errors.append(f"Step 1 渠道识别失败: {exc}")
        result.detected_source_type = "unknown"

    # ------------------------------------------------------------------
    # Step 2: 抓取（失败不中断，降级继续）
    # ------------------------------------------------------------------
    # 抓取用提取出的 URL（句子中嵌入的 URL）或纯 URL 输入；
    # intake_judge（Step 3）仍用完整原话 raw_input，保留意图信号。
    if result.detected_is_url:
        if detect_result.extracted_url:
            # 句子+URL 场景：用从句子里提取的 URL 做抓取
            url_for_fetch = detect_result.extracted_url
        else:
            # 纯 URL 输入
            url_for_fetch = raw_input
    else:
        url_for_fetch = ""
    fetch_manual_content = manual_content
    if (
        not (fetch_manual_content and fetch_manual_content.strip())
        and result.detected_source_type == "xhs_product"
        and raw_input.strip()
    ):
        if detect_result.extracted_url:
            fetch_manual_content = _extract_embedded_manual_note(
                raw_input,
                detect_result.extracted_url,
            )
        elif not url_for_fetch:
            fetch_manual_content = _extract_embedded_manual_note(raw_input, None)
    try:
        fetch_res = fetch(
            url=url_for_fetch,
            source_type=result.detected_source_type,
            intent_type=intent_hint or None,
            backend=backend,
            manual_content=fetch_manual_content,
        )
        result.fetch_result = fetch_res
        so = fetch_res.source_object

        # 记录降级原因（人话版）
        if so.fetch_state == "fetch-failed":
            if result.detected_source_type == "wechat_article":
                result.fetch_fallback_reason = (
                    "公众号文章需要微信登录才能访问，无法自动抓取正文。"
                    "如果你有这篇文章的正文，可以用 --manual-content 粘贴进来继续。"
                )
            else:
                result.fetch_fallback_reason = (
                    "网络抓取失败（可能需要登录或页面为动态渲染）。"
                    "可以用 --manual-content 粘贴正文后重试。"
                )
        elif so.fetch_state == "raw-link":
            result.fetch_fallback_reason = "只保留了链接，未能获取正文内容。"

        result.source_object = so

    except Exception as exc:
        result.step_errors.append(f"Step 2 抓取层异常: {exc}")
        # 构造最小降级对象（保证后续步骤不崩溃）
        from datetime import datetime, timezone
        result.source_object = StandardSourceObject(
            intent_type=intent_hint or None,
            source_type=result.detected_source_type,
            source_locator=url_for_fetch,
            canonical_url=url_for_fetch or None,
            fetch_state="fetch-failed",
            raw_level="raw-lite",
            captured_at=datetime.now(timezone.utc).isoformat(),
        )

    so = result.source_object  # 后续步骤用

    # ------------------------------------------------------------------
    # Step 3: 接收会话判定结果（来自 AI 会话按 JUDGE_PROMPT 完成的意图判定）
    #
    # 架构口径（施工方案 v2 §4）：
    #   意图判定由 Claude 会话/Skill 在运行时之外完成，通过 judgment 参数注入。
    #   运行时不调用独立 LLM API，不用关键词规则推断意图。
    # ------------------------------------------------------------------
    try:
        if judgment is not None:
            # 有会话判定结果：validate 后接收
            judge_out = build_judgment_from_session(judgment)
            result.step_warnings.append(
                "Step 3 使用会话 AI 判定结果（来自 --judgment 注入）"
            ) if False else None  # 仅在 debug 时输出
        else:
            # 无会话判定结果：占位，标记 should_reject_or_ask=True
            judge_out = make_pending_judgment(
                user_input=intent_hint or raw_input,
                url=url_for_fetch or "",
            )
            result.step_warnings.append(
                "Step 3 未收到会话判定结果（--judgment 未注入）。"
                "意图判定应由会话 AI 按 JUDGE_PROMPT 完成后注入，当前流程以 pending 状态继续。"
            )

        # 用 normalize 归一化枚举值
        raw_judge_dict = judge_out.to_dict()
        normalized = normalize_judge_output(raw_judge_dict)
        result.judge_output = judge_out
        result.judge_normalized = normalized

        # 把判定器的 intent_type 注入 source_object；会话判定优先于 fetch 层占位。
        if normalized.get("intent_type"):
            so.intent_type = _source_intent_for_route(normalized["intent_type"])
        # raw_level 是入口判定的证据等级，fetch 层默认只能给 raw-lite。
        # 注入后要同步到 source_object，草稿模板才能按 raw-full 保存边界输出。
        if normalized.get("raw_level") in {"raw-lite", "raw-full", "none"}:
            so.raw_level = normalized["raw_level"]
        if not so.user_instruction:
            instruction_parts = [
                part.strip()
                for part in (raw_input, intent_hint)
                if part and part.strip()
            ]
            so.user_instruction = "\n".join(instruction_parts) or None

    except JudgmentValidationError as exc:
        result.step_errors.append(
            f"Step 3 会话判定结果 schema 校验失败: {exc}。"
            "请检查会话产出的 JSON 是否符合 8 字段 schema。"
        )
        result.judge_normalized = {}
    except Exception as exc:
        result.step_errors.append(f"Step 3 判定层异常: {exc}")
        result.judge_normalized = {}

    # ------------------------------------------------------------------
    # Step 4: route（落点判定）
    # ------------------------------------------------------------------
    try:
        router_out = route(so)
        result.router_output = router_out
    except Exception as exc:
        result.step_errors.append(f"Step 4 route 异常: {exc}")

    # ------------------------------------------------------------------
    # Step 5: draft（草稿预览）
    # ------------------------------------------------------------------
    if result.router_output is not None:
        try:
            result.draft_markdown = generate_draft(so, result.router_output)
            result.draft_filename = suggest_filename(so, result.router_output)
        except Exception as exc:
            result.step_warnings.append(f"Step 5 draft 生成失败: {exc}")
            result.draft_markdown = ""
            result.draft_filename = ""

    # ------------------------------------------------------------------
    # Step 6: dedupe（去重检查）
    # ------------------------------------------------------------------
    try:
        if vault_path and vault_path.exists():
            vault_records = scan_vault_records(vault_path)
        else:
            vault_records = []
        result.dedupe_result = check_dedupe(so, vault_records)
    except Exception as exc:
        result.step_warnings.append(f"Step 6 dedupe 异常: {exc}")

    # ------------------------------------------------------------------
    # Step 7: weave（往回织建议）
    # ------------------------------------------------------------------
    try:
        # 从 router_output 推断 asset_shape
        asset_shape = _infer_asset_shape(
            result.judge_normalized,
            result.router_output,
        )
        obsidian_file = result.draft_filename or (so.title or "未命名")
        result.weave_plan = suggest_weave(
            asset_shape=asset_shape,
            obsidian_file=obsidian_file,
            vault_path=vault_path,
        )
    except Exception as exc:
        result.step_warnings.append(f"Step 7 weave 异常: {exc}")

    # ------------------------------------------------------------------
    # Step 8: published 引用链（intent=published/publish_record 时触发）
    # ------------------------------------------------------------------
    intent_type = (result.judge_normalized.get("intent_type") or
                   so.intent_type or "")
    if intent_type in {"published", "publish_record"}:
        try:
            minimal = PublishedMinimal(
                title=so.title or "",
                platform=_infer_platform(result.detected_source_type),
                published_url=so.canonical_url or "",
                published_at=so.published_at or so.captured_at or "",
                campaign_id=(result.judge_normalized.get("campaign_id") or ""),
            )
            chain = PublishedChain(
                source_materials=[so.canonical_url] if so.canonical_url else [],
            )
            review = PublishedReview(
                what_worked=(result.judge_normalized.get("review_what_worked") or ""),
                what_failed=(result.judge_normalized.get("review_what_failed") or ""),
                next_iteration=(result.judge_normalized.get("review_next_iteration") or ""),
            )
            result.published_record = PublishedRecord(
                minimal=minimal,
                chain=chain,
                review=review,
            )
        except Exception as exc:
            result.step_warnings.append(f"Step 8 published 引用链异常: {exc}")

    # ------------------------------------------------------------------
    # Step 9: feishu handoff 建议
    # 产品方案口径（§十一、§二十二.5）：
    #   intake        → intake_ready handoff（用户已明确说收录，执行就绪态）
    #   suggest_intake → suggest handoff（只建议，等用户确认，未真正交接）
    #   manual_review / none / None → 不生成 handoff
    # ------------------------------------------------------------------
    result.effective_feishu_action = _resolve_effective_feishu_action(
        source_object=so,
        router_output=result.router_output,
        judge_normalized=result.judge_normalized,
        has_session_judgment=judgment is not None,
    )
    effective_feishu = result.effective_feishu_action

    if effective_feishu == "intake_ready":
        try:
            reason = ""
            if result.router_output:
                reason = result.router_output.reason or ""
            payload = _build_lark_handoff_payload(so, result.router_output, intent_type)
            result.handoff_object = build_intake_ready_handoff(
                obsidian_file=result.draft_filename or "",
                reason=reason,
                target_skill="lark-knowledge-intake",
                payload=payload,
            )
        except Exception as exc:
            result.step_warnings.append(f"Step 9 handoff 生成异常: {exc}")

    elif effective_feishu == "suggest_intake":
        try:
            reason = ""
            if result.router_output:
                reason = result.router_output.reason or ""
            payload = _build_lark_handoff_payload(so, result.router_output, intent_type)
            result.handoff_object = build_suggest_handoff(
                obsidian_file=result.draft_filename or "",
                reason=reason,
                target_skill="lark-knowledge-intake",
                payload=payload,
            )
        except Exception as exc:
            result.step_warnings.append(f"Step 9 handoff 生成异常: {exc}")

    # manual_review / none / None → 不生成 handoff（result.handoff_object 保持 None）

    return result


# ---------------------------------------------------------------------------
# 辅助函数
# ---------------------------------------------------------------------------

def _build_lark_handoff_payload(
    source_object: StandardSourceObject,
    router_output,
    intent_type: str,
) -> dict:
    return build_lark_knowledge_payload(
        title=source_object.title or "",
        source_type=source_object.source_type,
        canonical_url=source_object.canonical_url or "",
        intent_type=intent_type,
        asset_shape=getattr(router_output, "asset_shape", "") if router_output else "",
        obsidian_layer=getattr(router_output, "obsidian_layer", "") if router_output else "",
        candidate_target=getattr(router_output, "candidate_target", "") if router_output else "",
    )


def _resolve_effective_feishu_action(
    *,
    source_object: Optional[StandardSourceObject],
    router_output: Optional[RouterOutput],
    judge_normalized: dict,
    has_session_judgment: bool = True,
) -> str:
    judge_feishu = (
        judge_normalized.get("feishu_action", "none")
        if judge_normalized else "none"
    )
    router_feishu = (
        router_output.feishu_action
        if router_output and router_output.feishu_action
        else "none"
    )
    if source_object and source_object.source_type == "xhs_product":
        return router_feishu or "none"
    if has_session_judgment and judge_feishu not in (None, ""):
        return judge_feishu
    if router_feishu not in (None, "", "none"):
        return router_feishu
    if judge_feishu not in (None, ""):
        return judge_feishu
    return "none"


def _infer_asset_shape(judge_norm: dict, router_out: Optional[RouterOutput]) -> str:
    """从判定结果推断 weave 用的 asset_shape。"""
    if router_out and getattr(router_out, "asset_shape", None):
        return router_out.asset_shape
    obsidian_layer = judge_norm.get("obsidian_layer", "none")
    layer_map = {
        "raw":      "raw",
        "note":     "note",
        "compiled": "compiled",
        "topic":    "topic",
        "published":"published",
    }
    return layer_map.get(obsidian_layer, "raw")


def _infer_platform(source_type: str) -> str:
    """从 source_type 推断发布平台名称。"""
    return {
        "wechat_article": "微信公众号",
        "github":         "GitHub",
        "webpage":        "网页",
        "feishu_doc":     "飞书文档",
    }.get(source_type, "未知平台")


def _source_intent_for_route(intent_type: str) -> str:
    """把判定层 intent 映射到底层 StandardSourceObject/route 枚举。"""
    if intent_type == "published":
        return "publish_record"
    return intent_type
