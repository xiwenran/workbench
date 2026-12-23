use super::{index, is_thread_id};
use crate::backend::Engine;
use serde_json::{json, Value};

pub fn capabilities() -> Value {
    json!({
        "localCli": true,
        "cliProviders": ["codex", "agy", "grok"],
        "executionModes": ["plan", "auto"],
        "rename": true,
        "archive": true,
        "restore": true,
        "interrupt": true,
        "attachments": true,
    })
}

pub fn approval_requirements(_engine: &Engine) -> Result<Value, String> {
    Ok(json!({
        "requirements": {
            "executionModes": ["plan", "auto"]
        }
    }))
}

pub fn manage(engine: &Engine, id: &str, action: &str, input: Value) -> Result<Value, String> {
    if !is_thread_id(id) {
        return Err("会话编号无效".into());
    }
    match action {
        "rename" => {
            let name = input["name"]
                .as_str()
                .map(str::trim)
                .filter(|name| !name.is_empty() && name.chars().count() <= 120)
                .ok_or("会话名称须为 1 至 120 个非空字符")?
                .to_owned();
            let thread = index::update_thread_meta(&engine.app_data, id, |meta| {
                meta["name"] = json!(name);
            })?;
            Ok(json!({"ok": true, "thread": thread}))
        }
        "archive" => {
            let thread = index::update_thread_meta(&engine.app_data, id, |meta| {
                meta["archived"] = json!(true);
            })?;
            Ok(json!({"ok": true, "thread": thread}))
        }
        "restore" => {
            let thread = index::update_thread_meta(&engine.app_data, id, |meta| {
                meta["archived"] = json!(false);
            })?;
            Ok(json!({"ok": true, "thread": thread}))
        }
        _ => Err("不支持该会话操作".into()),
    }
}
