use super::{exists_as_scoped_file, write_json, Workspace};
use serde_json::{json, Value};
use std::{error::Error, fs::File};

const FILE: &str = "codex-managed-conversation-client-state.json";

impl Workspace {
    pub fn patch_draft_text(
        &self,
        key: &str,
        previous: &str,
        draft: &str,
        attachments: Option<(&[Value], &[Value])>,
        execution: Option<(&Value, &Value)>,
    ) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "会话草稿暂不可保存")?;
        let mut state = self.drafts()?;
        let current = state[key]["draft"].as_str().unwrap_or_default();
        let saved_items = &state[key]["attachments"];
        let current_items = saved_items.as_array().map(Vec::as_slice).unwrap_or(&[]);
        let current_execution = crate::model_choice::stored(&state[key]["controls"]);
        if current == draft
            && attachments.is_none_or(|(_, next)| {
                saved_items.is_array() && current_items == next
                    || saved_items.is_null() && next.is_empty()
            })
            && execution.is_none_or(|(_, next)| &current_execution == next)
        {
            return Ok(json!({"saved":true}));
        }
        if current != previous
            || attachments.is_some_and(|(before, _)| {
                (!saved_items.is_array() && !saved_items.is_null()) || current_items != before
            })
            || execution.is_some_and(|(before, _)| {
                let controls = &state[key]["controls"];
                (!controls.is_object() && !controls.is_null()) || &current_execution != before
            })
        {
            return Ok(json!({"saved":false,"error":"此会话的草稿已在别处修改。当前输入仍保留。"}));
        }
        if state[key].is_null() {
            state[key] = json!({});
        }
        state[key]["draft"] = draft.into();
        if let Some((_, next)) = attachments {
            state[key]["attachments"] = json!(next);
        }
        if let Some((_, next)) = execution {
            if state[key]["controls"].is_null() {
                state[key]["controls"] = json!({});
            }
            state[key]["controls"]["model"] = next["model"].clone();
            state[key]["controls"]["effort"] = next["effort"].clone();
        }
        write_json(&self.app_data.join(FILE), &state)?;
        Ok(json!({"saved":true}))
    }
    pub fn drafts(&self) -> Result<Value, Box<dyn Error>> {
        let path = self.app_data.join(FILE);
        if !exists_as_scoped_file(&path)? {
            return Ok(json!({}));
        }
        let state: Value = serde_json::from_reader(File::open(path)?)?;
        let entries = state.as_object().ok_or("会话草稿文件格式错误")?;
        if entries.values().any(|entry| !entry["draft"].is_string()) {
            return Err("会话草稿条目格式错误".into());
        }
        Ok(state)
    }

    pub fn save_draft(&self, key: String, value: Value) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "会话草稿暂不可保存")?;
        let mut state = self.drafts()?;
        state[key] = value;
        write_json(&self.app_data.join(FILE), &state)?;
        Ok(json!({"saved":true}))
    }
}

pub fn draft_input(input: Value) -> Result<(String, Value), &'static str> {
    let key = input["key"]
        .as_str()
        .filter(|key| !key.is_empty() && key.encode_utf16().count() <= 4096)
        .ok_or("会话草稿或选择无效")?
        .to_owned();
    let value = &input["value"];
    if !value["draft"]
        .as_str()
        .is_some_and(|text| text.encode_utf16().count() <= 250_000)
    {
        return Err("会话草稿或选择无效");
    }
    if let Some(controls) = value.get("controls").filter(|value| !value.is_null()) {
        let fields = controls.as_object().ok_or("会话选择包含未知字段")?;
        let allowed = [
            "cli",
            "provider",
            "model",
            "effort",
            "mode",
            "permissionMode",
            "serviceTier",
            "permissions",
            "approvalMode",
            "desktopApprovalMode",
            "summary",
        ];
        if fields
            .keys()
            .any(|field| !allowed.contains(&field.as_str()))
        {
            return Err("会话选择包含未知字段");
        }
        if fields.get("provider").is_some_and(|value| {
            !matches!(
                value.as_str(),
                Some("codex" | "agy" | "grok" | "openai" | "deepseek" | "gemini")
            )
        }) {
            return Err("草稿中的 AI 服务无效。");
        }
        if fields.get("desktopApprovalMode").is_some_and(|value| {
            !matches!(value.as_str(), Some("request" | "auto" | "custom"))
        }) {
            return Err("草稿中的审批方式无效");
        }
    }
    Ok((key, value.clone()))
}
