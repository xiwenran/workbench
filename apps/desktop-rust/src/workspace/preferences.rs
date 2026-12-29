use super::{exists_as_scoped_file, write_json, Workspace};
use crate::file_identity::Identity;
use serde_json::Value;
use std::error::Error;
use std::io::Read;
use std::path::{Path, PathBuf};

const RONGJING_DIRECTORIES: &str = "rongjing-directories.json";
const BATCH_OUTPUT_IDENTITY: &str = "batch-output-identity";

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
    #[allow(dead_code)]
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

#[cfg(test)]
#[test]
fn rongjing_output_memory_reads_electron_paths_and_preserves_other_slots() {
    use serde_json::json;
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
