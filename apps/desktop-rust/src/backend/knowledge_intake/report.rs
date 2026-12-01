use super::{exact, field, text, RESULT_LIMIT};
use serde_json::Value;
use std::collections::HashSet;

const TYPES: &[&str] = &[
    "webpage",
    "wechat_article",
    "xhs_product",
    "pdf",
    "docx",
    "pptx",
    "github",
    "feishu_doc",
    "video_transcript",
    "ai_session",
    "manual",
    "unknown",
];
const INTENTS: &[&str] = &[
    "external_source",
    "ai_session",
    "project_fact",
    "content_draft",
    "published",
    "one_off",
    "unknown",
];
const DESTINATIONS: &[&str] = &["obsidian", "feishu", "both", "none", "manual_review"];
const LAYERS: &[&str] = &["raw", "note", "compiled", "topic", "published", "none"];
const RAW_LEVELS: &[&str] = &["raw-lite", "raw-full", "none"];
const FEISHU: &[&str] = &["none", "suggest_intake", "intake_ready"];
const DEDUPE: &[&str] = &["not_checked", "none_in_selected", "possible", "duplicate"];

pub(super) fn format_contract() -> String {
    format!(
        r#"只返回一个合法 JSON 对象。不要添加代码围栏或附加说明。runId 与 inputSha256 逐字复用冻结数据。
严格遵守以下结构：
{{"runId":"","inputSha256":"","sourceType":"","title":"","summary":"","judgment":{{"intent_type":"","primary_destination":"","obsidian_layer":"","raw_level":"","feishu_action":"","needs_user_confirmation":true,"should_reject_or_ask":false,"decision_basis":""}},"targetDirectory":"","draftMarkdown":"","dedupe":{{"status":"","referencePaths":[],"reason":""}},"associations":[{{"referencePath":"","reason":""}}],"feishuSuggestion":"","nextSteps":[]}}
sourceType 只允许 {}。intent_type 只允许 {}。primary_destination 只允许 {}。obsidian_layer 只允许 {}。raw_level 只允许 {}。feishu_action 只允许 {}。dedupe.status 只允许 {}。
去重与关联只使用已选择的真实参考页路径。未选择参考时，去重状态必须为 not_checked，并明确该范围。未明确勾选飞书建议时，feishu_action 为 none、feishuSuggestion 为空，且不建议飞书去向。层级 compiled/published 不建议飞书，topic 最多 suggest_intake。信息不足用 manual_review，单次用途用 none，这两种不提供目录或草稿。适合保留则给出实际项目草稿、知识库相对候选目录和依据。外部资料用于选题、汇编或已发布内容时选择 raw-full，草稿内逐字保留冻结正文。"#,
        TYPES.join("、"),
        INTENTS.join("、"),
        DESTINATIONS.join("、"),
        LAYERS.join("、"),
        RAW_LEVELS.join("、"),
        FEISHU.join("、"),
        DEDUPE.join("、")
    )
}

pub(super) fn parse(raw: &str, run: &Value) -> Result<Value, String> {
    if raw.len() > RESULT_LIMIT {
        return Err("AI 报告超过 256 KiB，未截断或保存".into());
    }
    let value: Value =
        serde_json::from_str(raw).map_err(|_| "AI 最终回复不是完整 JSON，请在原会话重新生成")?;
    validate(&value, run)?;
    Ok(value)
}

pub(super) fn validate(report: &Value, run: &Value) -> Result<(), String> {
    if !exact(
        report,
        &[
            "runId",
            "inputSha256",
            "sourceType",
            "title",
            "summary",
            "judgment",
            "targetDirectory",
            "draftMarkdown",
            "dedupe",
            "associations",
            "feishuSuggestion",
            "nextSteps",
        ],
    ) || report["runId"] != run["id"]
        || report["inputSha256"] != run["inputSha256"]
    {
        return Err("AI 报告字段或冻结资料归属不匹配".into());
    }
    check_choice(report, "sourceType", TYPES)?;
    bounded(report, "title", 200)?;
    bounded(report, "summary", 4000)?;
    let judgment = &report["judgment"];
    if !exact(
        judgment,
        &[
            "intent_type",
            "primary_destination",
            "obsidian_layer",
            "raw_level",
            "feishu_action",
            "needs_user_confirmation",
            "should_reject_or_ask",
            "decision_basis",
        ],
    ) || !judgment["needs_user_confirmation"].is_boolean()
        || !judgment["should_reject_or_ask"].is_boolean()
    {
        return Err("AI 判定字段无效".into());
    }
    bounded(judgment, "decision_basis", 1000)?;
    let intent = check_choice(judgment, "intent_type", INTENTS)?;
    let destination = check_choice(judgment, "primary_destination", DESTINATIONS)?;
    let layer = check_choice(judgment, "obsidian_layer", LAYERS)?;
    let raw_level = check_choice(judgment, "raw_level", RAW_LEVELS)?;
    let action = check_choice(judgment, "feishu_action", FEISHU)?;
    let suggestion = text(report, "feishuSuggestion")?;
    if run["requestFeishuSuggestion"] != true
        && (action != "none" || !suggestion.is_empty() || matches!(destination, "feishu" | "both"))
    {
        return Err("未选择飞书建议，AI 报告越过本次整理要求".into());
    }
    if (action == "none" && !suggestion.is_empty())
        || (matches!(layer, "compiled" | "published") && action != "none")
        || (layer == "topic" && action == "intake_ready")
    {
        return Err("AI 判定层级与飞书建议不一致".into());
    }
    references(report, run)?;
    if !report["nextSteps"].as_array().is_some_and(|steps| {
        steps.len() <= 10
            && steps.iter().all(|step| {
                step.as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 1000)
            })
    }) {
        return Err("下一步说明无效".into());
    }

    let draft = text(report, "draftMarkdown")?;
    let directory = text(report, "targetDirectory")?;
    let ask = judgment["should_reject_or_ask"] == true;
    let no_draft = ask || matches!(destination, "none" | "manual_review") || intent == "one_off";
    if (ask && destination != "manual_review")
        || (intent == "one_off" && destination != "none")
        || (no_draft && (!draft.is_empty() || !directory.is_empty()))
        || (!no_draft && draft.trim().is_empty())
    {
        return Err("信息不足或不保存结论与草稿不一致".into());
    }
    if directory.starts_with('/')
        || directory.contains('\\')
        || directory.split('/').any(|part| matches!(part, "." | ".."))
        || directory.chars().any(char::is_control)
    {
        return Err("建议目录需为知识库相对位置".into());
    }
    if !run["sourceUrl"].is_null()
        && matches!(layer, "topic" | "compiled" | "published")
        && raw_level != "raw-full"
    {
        return Err("外部资料用于创作或沉淀需保留完整正文".into());
    }
    if !no_draft && raw_level == "raw-full" && !draft.contains(text(run, "sourceText")?) {
        return Err("完整资料草稿未保留冻结原正文".into());
    }
    Ok(())
}

fn references(report: &Value, run: &Value) -> Result<(), String> {
    let allowed: HashSet<&str> = run["referencePaths"]
        .as_array()
        .ok_or("冻结参考页无效")?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let dedupe = &report["dedupe"];
    if !exact(dedupe, &["status", "referencePaths", "reason"]) {
        return Err("去重结论字段无效".into());
    }
    let status = check_choice(dedupe, "status", DEDUPE)?;
    bounded(dedupe, "reason", 1000)?;
    let mut seen = HashSet::new();
    let paths = dedupe["referencePaths"]
        .as_array()
        .ok_or("去重参考列表无效")?;
    if (allowed.is_empty() && status != "not_checked")
        || (matches!(status, "possible" | "duplicate") && paths.is_empty())
        || !paths.iter().all(|value| {
            value
                .as_str()
                .is_some_and(|path| allowed.contains(path) && seen.insert(path))
        })
    {
        return Err("去重结论须依据本次所选参考".into());
    }
    let mut seen = HashSet::new();
    for item in report["associations"].as_array().ok_or("关联建议无效")? {
        let path = field(item, "referencePath")?;
        if !exact(item, &["referencePath", "reason"])
            || !allowed.contains(path)
            || !seen.insert(path)
        {
            return Err("关联只能使用本次所选参考".into());
        }
        bounded(item, "reason", 1000)?;
    }
    Ok(())
}

fn check_choice<'a>(value: &'a Value, key: &str, choices: &[&str]) -> Result<&'a str, String> {
    let item = field(value, key)?;
    if !choices.contains(&item) {
        return Err(format!("AI 报告字段 {key} 不在允许范围"));
    }
    Ok(item)
}

fn bounded<'a>(value: &'a Value, key: &str, max: usize) -> Result<&'a str, String> {
    let item = field(value, key)?;
    if item.trim().is_empty() || item.encode_utf16().count() > max {
        return Err(format!("AI 报告字段 {key} 为空或过长"));
    }
    Ok(item)
}
