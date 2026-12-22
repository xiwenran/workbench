use super::{exists_as_scoped_file, write_json, Workspace};
use crate::file_identity::Identity;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::error::Error;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

const FILE: &str = "codex-managed-conversation-preferences.json";
const MODEL_FILE: &str = "codex-managed-model-preference.json";
const RONGJING_DIRECTORIES: &str = "rongjing-directories.json";
const BATCH_OUTPUT_IDENTITY: &str = "batch-output-identity";
const LIMIT: usize = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RongjingOutputSlot {
    Batch,
    Office,
    Collage,
    AiBackground,
    Dewatermark,
    Video,
    BatchInput,
    OfficeInput,
}

impl RongjingOutputSlot {
    pub(crate) fn from_output_scope(scope: &str) -> Option<Self> {
        match scope {
            "batch-output" => Some(Self::Batch),
            "office-output" => Some(Self::Office),
            "collage-output" => Some(Self::Collage),
            "ai-output" => Some(Self::AiBackground),
            "dewatermark-output" => Some(Self::Dewatermark),
            "video-output" => Some(Self::Video),
            _ => None,
        }
    }

    pub(crate) fn all_output_slots() -> &'static [Self] {
        &[
            Self::Batch,
            Self::Office,
            Self::Collage,
            Self::AiBackground,
            Self::Dewatermark,
            Self::Video,
        ]
    }

    fn key(self) -> &'static str {
        match self {
            Self::Batch => "batch-output",
            Self::Office => "office-output",
            Self::Collage => "collage-output",
            Self::AiBackground => "ai-output",
            Self::Dewatermark => "dewatermark-output",
            Self::Video => "video-output",
            Self::BatchInput => "batch-input",
            Self::OfficeInput => "office-input",
        }
    }

    fn identity_key(self) -> Option<&'static str> {
        match self {
            Self::Batch => Some(BATCH_OUTPUT_IDENTITY),
            Self::Office => Some("office-output-identity"),
            Self::Collage => Some("collage-output-identity"),
            Self::AiBackground => Some("ai-output-identity"),
            Self::Dewatermark => Some("dewatermark-output-identity"),
            Self::Video => Some("video-output-identity"),
            Self::BatchInput | Self::OfficeInput => None,
        }
    }
}

impl Workspace {
    pub(crate) fn rongjing_output_directory(
        &self,
        slot: RongjingOutputSlot,
    ) -> Result<Option<PathBuf>, Box<dyn Error>> {
        let _guard = self.settings_guard.lock().map_err(|_| "导出目录暂不可读取")?;
        let values = read_rongjing_directories(&self.app_data.join(RONGJING_DIRECTORIES))?;
        Ok(values.get(slot.key()).and_then(Value::as_str)
            .filter(|value| valid_rongjing_directory(value))
            .map(PathBuf::from))
    }

    pub(crate) fn remember_rongjing_output_directory(
        &self,
        slot: RongjingOutputSlot,
        directory: &Path,
    ) -> Result<(), Box<dyn Error>> {
        self.save_rongjing_output_directory(slot, directory, None)
    }

    pub(crate) fn authorized_rongjing_output(
        &self,
        slot: RongjingOutputSlot,
    ) -> Result<Option<(PathBuf, Identity)>, Box<dyn Error>> {
        let Some(identity_key) = slot.identity_key() else {
            return Ok(None);
        };
        let _guard = self.settings_guard.lock().map_err(|_| "导出目录暂不可读取")?;
        let values = read_rongjing_directories(&self.app_data.join(RONGJING_DIRECTORIES))?;
        let Some(identity) = values.get(identity_key) else { return Ok(None); };
        let path = values.get(slot.key()).and_then(Value::as_str)
            .filter(|value| valid_rongjing_directory(value)).ok_or("登记的导出目录无效")?;
        let identity = serde_json::from_value(identity.clone()).map_err(|_| "导出目录身份记录无效")?;
        Ok(Some((PathBuf::from(path), identity)))
    }

    pub(crate) fn authorize_rongjing_output(
        &self,
        slot: RongjingOutputSlot,
        directory: &Path,
        identity: &Identity,
    ) -> Result<(), Box<dyn Error>> {
        self.save_rongjing_output_directory(slot, directory, Some(identity))
    }

    #[cfg(test)]
    pub(crate) fn authorized_rongjing_batch_output(&self) -> Result<Option<(PathBuf, Identity)>, Box<dyn Error>> {
        self.authorized_rongjing_output(RongjingOutputSlot::Batch)
    }

    #[cfg(test)]
    pub(crate) fn authorize_rongjing_batch_output(&self, directory: &Path, identity: &Identity) -> Result<(), Box<dyn Error>> {
        self.authorize_rongjing_output(RongjingOutputSlot::Batch, directory, identity)
    }

    fn save_rongjing_output_directory(
        &self, slot: RongjingOutputSlot, directory: &Path, identity: Option<&Identity>,
    ) -> Result<(), Box<dyn Error>> {
        let value = directory.to_str().filter(|value| valid_rongjing_directory(value))
            .ok_or("所选目录路径无效")?;
        let _guard = self.settings_guard.lock().map_err(|_| "导出目录暂不可保存")?;
        let path = self.app_data.join(RONGJING_DIRECTORIES);
        let mut values = read_rongjing_directories(&path)?;
        values.insert(slot.key().into(), value.into());
        if let Some(identity_key) = slot.identity_key() {
            if let Some(identity) = identity {
                values.insert(identity_key.into(), serde_json::to_value(identity)?);
            } else {
                values.remove(identity_key);
            }
        }
        write_json(&path, &Value::Object(values))
    }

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

fn valid_rongjing_directory(value: &str) -> bool {
    value.len() <= 4096 && !value.contains('\0') && Path::new(value).is_absolute()
}

fn read_rongjing_directories(path: &Path) -> Result<serde_json::Map<String, Value>, Box<dyn Error>> {
    if !exists_as_scoped_file(path)? {
        return Ok(serde_json::Map::new());
    }
    const MAX_BYTES: u64 = 65_536;
    let mut bytes = Vec::new();
    crate::file_identity::open_read_only(path)?.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("导出目录记录过大".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "导出目录记录格式错误".into())
}

#[test]
fn rongjing_output_memory_reads_electron_paths_and_preserves_other_slots() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let input = root.join("课件");
    let batch = root.join("图文");
    let office = root.join("页图");
    let file = root.join(RONGJING_DIRECTORIES);
    write_json(&file, &json!({"office-input": input, "batch-output": batch})).unwrap();
    let workspace = Workspace::new(root.clone(), root.join("projects"));
    assert_eq!(workspace.rongjing_output_directory(RongjingOutputSlot::Batch).unwrap(), Some(batch.clone()));
    workspace.remember_rongjing_output_directory(RongjingOutputSlot::Office, &office).unwrap();
    let reopened = Workspace::new(root.clone(), root.join("projects"));
    assert_eq!(reopened.rongjing_output_directory(RongjingOutputSlot::Office).unwrap(), Some(office));
    assert_eq!(reopened.rongjing_output_directory(RongjingOutputSlot::Batch).unwrap(), Some(batch));
    assert_eq!(read_rongjing_directories(&file).unwrap()["office-input"], json!(input));
    assert!(reopened.remember_rongjing_output_directory(RongjingOutputSlot::Office, Path::new("relative")).is_err());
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
