use super::{exists_as_scoped_file, write_json, Workspace};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::error::Error;
use std::fs::File;
use std::path::Path;

const FILE: &str = "codex-managed-conversation-preferences.json";
const MODEL_FILE: &str = "codex-managed-model-preference.json";
const LIMIT: usize = 500;

impl Workspace {
    pub fn model_preference(&self) -> Result<Value, Box<dyn Error>> {
        model_preference_at(&self.app_data)
    }

    pub fn save_model_preference(&self, value: Value) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "模型偏好暂不可保存")?;
        write_json(&self.app_data.join(MODEL_FILE), &value)?;
        Ok(value)
    }
    pub fn preferences(&self) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "会话偏好暂不可读取")?;
        let file = self.app_data.join(FILE);
        if !exists_as_scoped_file(&file)? {
            return Ok(json!({"pinnedThreads":[],"collapsedCwds":[],"hiddenCwds":[]}));
        }
        let data: Value =
            serde_json::from_reader(File::open(file)?).map_err(|_| "会话偏好文件格式错误")?;
        normalize_preferences(&data).map_err(|_| "会话偏好文件格式错误".into())
    }

    pub fn save_preferences(&self, preferences: Value) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "会话偏好暂不可保存")?;
        write_json(&self.app_data.join(FILE), &preferences)?;
        Ok(preferences)
    }
}

pub(crate) fn model_preference_at(app_data: &Path) -> Result<Value, Box<dyn Error>> {
    let path = app_data.join(MODEL_FILE);
    if !exists_as_scoped_file(&path)? {
        return Ok(Value::Null);
    }
    let value: Value = serde_json::from_reader(File::open(path)?)?;
    model_preference(&value).ok_or_else(|| "模型偏好文件无效".into())
}

pub fn model_preference(value: &Value) -> Option<Value> {
    Some(json!({"model":value["model"].as_str()?,"effort":value["effort"].as_str()?}))
}

pub fn normalize_preferences(input: &Value) -> Result<Value, String> {
    let invalid = |message| format!("会话偏好无效：{message}");
    let data = input.as_object().ok_or_else(|| invalid("必须是对象"))?;
    if data
        .keys()
        .any(|field| !["pinnedThreads", "collapsedCwds", "hiddenCwds"].contains(&field.as_str()))
    {
        return Err(invalid("包含未知字段"));
    }
    let pins = input["pinnedThreads"]
        .as_array()
        .ok_or_else(|| invalid("列表格式错误"))?;
    let collapsed = input["collapsedCwds"]
        .as_array()
        .ok_or_else(|| invalid("列表格式错误"))?;
    let hidden = match data.get("hiddenCwds") {
        None | Some(Value::Null) => &[][..],
        Some(value) => value
            .as_array()
            .ok_or_else(|| invalid("隐藏目录列表格式错误"))?
            .as_slice(),
    };
    if [pins.len(), collapsed.len(), hidden.len()]
        .into_iter()
        .any(|size| size > LIMIT)
    {
        return Err(invalid("列表超过上限"));
    }
    let mut pinned = Vec::new();
    let mut known_ids = HashSet::new();
    for entry in pins {
        let record = entry.as_object().ok_or_else(|| invalid("置顶项格式错误"))?;
        if record
            .keys()
            .any(|field| !["id", "title", "cwd"].contains(&field.as_str()))
        {
            return Err(invalid("置顶项包含未知字段"));
        }
        let id = entry["id"]
            .as_str()
            .filter(|value| !value.trim().is_empty() && value.encode_utf16().count() <= 256)
            .ok_or_else(|| invalid("会话 ID 无效"))?;
        let title = entry["title"]
            .as_str()
            .filter(|value| value.encode_utf16().count() <= 160)
            .ok_or_else(|| invalid("标题不能超过 160 字符"))?;
        let cwd = entry["cwd"]
            .as_str()
            .filter(|value| Path::new(value).is_absolute())
            .ok_or_else(|| invalid("工作目录必须是绝对路径"))?;
        if known_ids.insert(id) {
            pinned.push(json!({"id":id,"title":title,"cwd":cwd}));
        }
    }
    let paths = |values: &[Value], message| -> Result<Vec<String>, String> {
        let mut seen = HashSet::new();
        let mut result = Vec::new();
        for value in values {
            let path = value
                .as_str()
                .filter(|value| Path::new(value).is_absolute())
                .ok_or_else(|| invalid(message))?;
            if seen.insert(path) {
                result.push(path.to_owned());
            }
        }
        Ok(result)
    };
    Ok(
        json!({"pinnedThreads":pinned,"collapsedCwds":paths(collapsed,"折叠目录必须是绝对路径")?,
        "hiddenCwds":paths(hidden,"隐藏目录必须是绝对路径")?}),
    )
}
