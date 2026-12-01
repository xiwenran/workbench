use super::index;
use crate::backend::Engine;
use serde_json::{json, Value};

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

    if let Some(link) = index::links(engine)?.get(thread) {
        if !link["collaboration"].is_null() {
            return Err("独立协作问题使用统一答复入口".into());
        }
        let controller = &link["controllerContinuation"];
        if !controller.is_null() && controller["state"] != "active" {
            return Err("接续主控不能在当前状态答复审批".into());
        }
        if choice != "answers"
            && (!controller.is_null()
                || ["chatAnalysis", "hostTask", "preparation"]
                    .iter()
                    .any(|key| !link[*key].is_null()))
        {
            return Err("此会话只接受文本答案，不能通过审批提升权限".into());
        }
    }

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
