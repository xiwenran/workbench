use super::index;
use crate::backend::Engine;
use serde_json::{json, Value};

pub(crate) const MCP_ELICITATION: &str = "mcpServer/elicitation/request";

pub(crate) fn verification_url(params: &Value) -> Option<tauri::Url> {
    if params["mode"] != "url"
        || !params["elicitationId"].as_str().is_some_and(|id| {
            !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control)
        })
    {
        return None;
    }
    let raw = params["url"].as_str()?;
    if raw.len() > 8192
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
        || raw.contains('\\')
    {
        return None;
    }
    let url = tauri::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    let development = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    if !(url.scheme() == "https" || url.scheme() == "http" && development)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url)
}

pub(crate) fn verification_host(url: &tauri::Url) -> String {
    match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
        None => url.host_str().unwrap_or_default().to_owned(),
    }
}

pub fn respond(engine: &Engine, thread: &str, request: &str, input: Value) -> Result<(), String> {
    let object = input.as_object().ok_or("审批请求格式无效")?;
    let nonce = input["connectionNonce"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or("审批连接已失效，请重新查看请求")?;
    let alternatives = ["action", "answers", "permissions", "decision"];
    let mut selected = alternatives
        .into_iter()
        .filter(|key| object.contains_key(*key));
    let choice = selected.next().ok_or("审批决定不能为空")?;
    if selected.next().is_some()
        || object.keys().any(|key| {
            key != "connectionNonce"
                && key != choice
                && !(choice == "action" && key == "content")
                && !(choice == "permissions" && key == "scope")
        })
    {
        return Err("审批请求包含冲突或未知字段".into());
    }

    require_approval_scope(engine, thread, choice == "answers")?;

    let result = match choice {
        "action" if input["action"] == "accept" => {
            json!({"action":input["action"],"content":input["content"]})
        }
        "action" => json!({"action":input["action"]}),
        "answers" => json!({"answers":input["answers"]}),
        "permissions" => {
            json!({"permissions":input["permissions"],"scope":object.get("scope").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!("turn"))})
        }
        _ => json!({"decision":input["decision"]}),
    };
    // Approval replies belong to the existing connection. Reconnecting cannot recover a request.
    let connection = engine
        .connection
        .lock()
        .map_err(|_| "内置引擎连接状态无效")?
        .clone()
        .ok_or("审批连接已失效，请重新查看请求")?;
    connection.respond_approval(&engine.app_data, thread, request, nonce, result)
}

pub(crate) fn require_approval_scope(
    engine: &Engine,
    thread: &str,
    text_only: bool,
) -> Result<(), String> {
    if let Some(link) = index::links(engine)?.get(thread) {
        if !link["collaboration"].is_null() {
            return Err("独立协作问题使用统一答复入口".into());
        }
        let controller = &link["controllerContinuation"];
        if !controller.is_null() && controller["state"] != "active" {
            return Err("接续主控不能在当前状态答复审批".into());
        }
        if !text_only
            && (!controller.is_null()
                || ["chatAnalysis", "hostTask", "preparation"]
                    .iter()
                    .any(|key| !link[*key].is_null()))
        {
            return Err("此会话只接受文本答案，不能通过审批提升权限".into());
        }
    }
    Ok(())
}
