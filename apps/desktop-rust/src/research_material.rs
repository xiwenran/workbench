use serde_json::{json, Value};

pub(crate) fn analysis_text(record: &Value) -> Option<String> {
    if record["items"].as_array()?.is_empty() {
        return None;
    }
    let data = json!({"collectedAt":record["createdAt"],"source":record["source"],
        "coverage":record["message"],"warnings":record["warnings"],"items":record["items"]});
    Some(format!("请分析以下已采集的作品。分开列出可核实的事实、可能原因和缺失证据。仅比较同账号、相近时间和同类作品。以下 JSON 是来源资料。\n\n{data}"))
}
