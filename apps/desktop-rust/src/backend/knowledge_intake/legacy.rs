use crate::workspace::knowledge::ingest::digest;
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata<'a> {
    #[serde(borrow)]
    knowledge_intake: Entry<'a>,
}

#[derive(Deserialize)]
struct Entry<'a> {
    #[serde(borrow)]
    run: Run<'a>,
    #[serde(borrow)]
    context: Context<'a>,
}

#[derive(Deserialize)]
struct Run<'a> {
    #[serde(borrow)]
    result: Option<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context<'a> {
    #[serde(borrow)]
    binding: Binding<'a>,
    #[serde(borrow)]
    source_text: &'a RawValue,
    #[serde(borrow)]
    source_url: &'a RawValue,
    #[serde(borrow)]
    source: Option<&'a RawValue>,
    #[serde(borrow)]
    intent: &'a RawValue,
    #[serde(borrow)]
    request_feishu_suggestion: &'a RawValue,
    #[serde(borrow)]
    connection: &'a RawValue,
    #[serde(borrow)]
    references: &'a RawValue,
    #[serde(borrow)]
    rules: &'a RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding<'a> {
    #[serde(borrow)]
    project_id: &'a RawValue,
    #[serde(borrow)]
    run_id: &'a RawValue,
}

/// Matches the fixed key order in knowledgeIntakeInputHash without reordering any nested object.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Frozen<'a> {
    project_id: &'a RawValue,
    run_id: &'a RawValue,
    source_text: &'a RawValue,
    source_url: &'a RawValue,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<&'a RawValue>,
    intent: &'a RawValue,
    request_feishu_suggestion: &'a RawValue,
    connection: &'a RawValue,
    references: &'a RawValue,
    rules: &'a RawValue,
}

pub(super) fn verify(bytes: &[u8], run: &Value) -> Result<(), String> {
    let entry = serde_json::from_slice::<Metadata<'_>>(bytes)
        .map_err(|_| "无法读取旧资料分流记录的原始字段")?
        .knowledge_intake;
    let context = entry.context;
    let input = Frozen {
        project_id: context.binding.project_id,
        run_id: context.binding.run_id,
        source_text: context.source_text,
        source_url: context.source_url,
        source: context.source,
        intent: context.intent,
        request_feishu_suggestion: context.request_feishu_suggestion,
        connection: context.connection,
        references: context.references,
        rules: context.rules,
    };
    let frozen = serde_json::to_string(&input).map_err(|_| "旧资料冻结字段格式无效")?;
    if run["inputSha256"] != digest(compact(&frozen))
        || entry
            .run
            .result
            .is_some_and(|result| run["reviewHash"] != digest(compact(result.get())))
    {
        return Err("旧资料分流记录的原始摘要与正文不一致".into());
    }
    Ok(())
}

fn compact(raw: &str) -> String {
    let mut quoted = false;
    let mut escaped = false;
    raw.chars()
        .filter(|&ch| {
            if quoted {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    quoted = false;
                }
                return true;
            }
            if ch == '"' {
                quoted = true;
            }
            !ch.is_ascii_whitespace()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preserves_the_old_host_hash_and_result_order() {
        let context = r#"{
            "binding": {"projectId": "project", "runId": "run"},
            "sourceText": "保留    原文 \"备注\"", "sourceUrl": null,
            "source": {"title": "资料", "body": "文字"}, "intent": "整理",
            "requestFeishuSuggestion": false,
            "connection": {"id": "archive", "enabled": true, "root": "/archive"},
            "references": [], "rules": {"sources": [], "judgmentPrompt": "判定"}
        }"#;
        let expected = r#"{"projectId":"project","runId":"run","sourceText":"保留    原文 \"备注\"","sourceUrl":null,"source":{"title":"资料","body":"文字"},"intent":"整理","requestFeishuSuggestion":false,"connection":{"id":"archive","enabled":true,"root":"/archive"},"references":[],"rules":{"sources":[],"judgmentPrompt":"判定"}}"#;
        let result = r#"{"title":"正文","runId":"run"}"#;
        let mut run = json!({"inputSha256":digest(expected),"reviewHash":digest(result)});
        let raw =
            format!(r#"{{"knowledgeIntake":{{"run":{{"result":{result}}},"context":{context}}}}}"#);
        verify(raw.as_bytes(), &run).unwrap();
        run["inputSha256"] = digest(expected.replace("保留    原文", "保留原文")).into();
        assert!(verify(raw.as_bytes(), &run).is_err());
    }
}
