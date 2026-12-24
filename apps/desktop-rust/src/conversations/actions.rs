use super::{index, is_thread_id};
use crate::backend::Engine;
use serde_json::{json, Value};

pub fn capabilities() -> Value {
    json!({
        "localCli": true,
        "cliProviders": ["codex", "agy", "grok"],
        "rename": true,
        "archive": true,
        "restore": true,
        "delete": true,
        "interrupt": true,
        "attachments": true,
        "actions": [
            {
                "id": "rename",
                "group": "会话",
                "label": "重命名",
                "method": "thread/name/set",
                "thread": true,
                "fields": [{"key": "name", "label": "会话名称", "required": true}]
            },
            {
                "id": "archive",
                "group": "会话",
                "label": "归档会话",
                "method": "thread/archive",
                "thread": true,
                "idle": true,
                "confirm": "归档当前会话，之后可从设置页的归档记录中恢复。"
            },
            {
                "id": "restore",
                "group": "会话",
                "label": "恢复归档",
                "method": "thread/unarchive",
                "thread": true
            },
            {
                "id": "delete",
                "group": "会话",
                "label": "移入废纸篓并删除",
                "method": "thread/delete",
                "thread": true,
                "idle": true
            }
        ]
    })
}

pub fn approval_requirements(_engine: &Engine) -> Result<Value, String> {
    Ok(json!({
        "requirements": {
            "nativeCliPermissions": true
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
        "delete" => {
            if engine.is_turn_active(id) {
                return Err("当前会话正在运行中，请先停止后再删除".into());
            }
            index::trash_thread(&engine.app_data, id)?;
            Ok(json!({"ok": true, "deleted": id}))
        }
        _ => Err("不支持该会话操作".into()),
    }
}
