use super::{exists_as_scoped_file, write_json, Workspace};
use crate::file_identity::{matches_directory, Identity};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::error::Error;
use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

const FILE: &str = "codex-managed-workspace-directories.json";
const LIMIT: usize = 500;

pub struct DirectoryInput {
    cwd: PathBuf,
    name: Option<String>,
}

impl DirectoryInput {
    pub fn parse(value: &Value, allow_name: bool) -> Result<Self, &'static str> {
        let fields = value.as_object().ok_or("目录登记必须是对象")?;
        if fields
            .keys()
            .any(|field| field != "cwd" && (!allow_name || field != "name"))
        {
            return Err("目录登记包含未知字段");
        }
        let cwd = value["cwd"]
            .as_str()
            .filter(|value| !value.contains('\0') && Path::new(value).is_absolute())
            .ok_or("工作目录必须是绝对路径")?;
        let name = fields
            .get("name")
            .map(|name| {
                name.as_str()
                    .map(str::trim)
                    .filter(|name| !name.is_empty() && name.encode_utf16().count() <= 160)
                    .map(str::to_owned)
                    .ok_or("目录名称应为 1 至 160 字符")
            })
            .transpose()?;
        let mut normalized = PathBuf::new();
        for part in Path::new(cwd).components() {
            if part == Component::ParentDir {
                normalized.pop();
            } else {
                normalized.push(part.as_os_str());
            }
        }
        Ok(Self {
            cwd: normalized,
            name,
        })
    }
}

pub enum DirectoryUpdateError {
    Invalid(String),
    Unavailable(Box<dyn Error>),
}

impl From<Box<dyn Error>> for DirectoryUpdateError {
    fn from(error: Box<dyn Error>) -> Self {
        Self::Unavailable(error)
    }
}

impl Workspace {
    #[allow(dead_code)]
    pub(crate) fn register_restored_directory(
        &self,
        input: DirectoryInput,
        expected: &Identity,
    ) -> Result<(), Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "目录登记暂不可保存")?;
        let mut entries = self.load_directories()?;
        if input.cwd.parent() != Some(self.projects_root.as_path())
            || !matches_directory(&input.cwd, expected)
            || entries.len() >= LIMIT
            || entries.iter().any(|entry| entry.cwd == input.cwd)
        {
            return Err("恢复目录已变化或已登记".into());
        }
        let path = input.cwd.clone();
        entries.push(input);
        write_json(&self.app_data.join(FILE), &directory_records(&entries))?;
        if !matches_directory(&path, expected) {
            return Err("恢复目录身份已变化".into());
        }
        Ok(())
    }

    fn load_directories(&self) -> Result<Vec<DirectoryInput>, Box<dyn Error>> {
        let file = self.app_data.join(FILE);
        if !exists_as_scoped_file(&file)? {
            return Ok(Vec::new());
        }
        let data: Vec<Value> =
            serde_json::from_reader(File::open(file)?).map_err(|_| "目录登记文件格式错误")?;
        if data.len() > LIMIT {
            return Err("目录登记文件格式错误".into());
        }
        let mut seen = HashSet::new();
        data.iter()
            .map(|entry| {
                let directory =
                    DirectoryInput::parse(entry, true).map_err(|_| "目录登记文件格式错误")?;
                if directory.name.is_none() || !seen.insert(directory.cwd.clone()) {
                    return Err("目录登记文件格式错误".into());
                }
                Ok(directory)
            })
            .collect()
    }

    pub fn directories(&self) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "目录登记暂不可读取")?;
        let directories = self.load_directories()?;
        self.directory_list(directories)
    }

    pub fn update_directory(
        &self,
        input: DirectoryInput,
        add: bool,
    ) -> Result<Value, DirectoryUpdateError> {
        self.update_directory_checked(input, add, None)
    }

    pub(crate) fn register_worktree_directory(
        &self,
        input: DirectoryInput,
        verify: &impl Fn() -> Result<(), String>,
    ) -> Result<Value, DirectoryUpdateError> {
        self.update_directory_checked(input, true, Some(verify))
    }

    fn update_directory_checked(
        &self,
        mut input: DirectoryInput,
        add: bool,
        verify: Option<&dyn Fn() -> Result<(), String>>,
    ) -> Result<Value, DirectoryUpdateError> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| DirectoryUpdateError::Unavailable("目录登记暂不可保存".into()))?;
        let mut directories = self.load_directories()?;
        let original = verify.map(|_| directory_records(&directories));
        if add {
            let (state, message) = directory_status(&input.cwd)?;
            if state != "available" {
                return Err(DirectoryUpdateError::Invalid(
                    message.unwrap_or("工作目录不可用").into(),
                ));
            }
            let resolved = dunce::canonicalize(&input.cwd)
                .map_err(|error| DirectoryUpdateError::Unavailable(error.into()))?;
            if verify.is_some() && resolved != input.cwd {
                return Err(DirectoryUpdateError::Invalid(
                    "工作树路径已变化，请重新选择".into(),
                ));
            }
            input.cwd = resolved;
            if let Some(existing) = directories.iter_mut().find(|entry| entry.cwd == input.cwd) {
                if input.name.is_some() {
                    existing.name = input.name;
                }
            } else {
                if directories.len() >= LIMIT {
                    return Err(DirectoryUpdateError::Invalid("目录登记列表超过上限".into()));
                }
                if input.name.is_none() {
                    input.name = Some(
                        input
                            .cwd
                            .file_name()
                            .unwrap_or(input.cwd.as_os_str())
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
                directories.push(input);
            }
        } else {
            directories.retain(|entry| entry.cwd != input.cwd);
        }
        let file = self.app_data.join(FILE);
        if let Some(verify) = verify {
            verify().map_err(DirectoryUpdateError::Invalid)?;
        }
        write_json(&file, &directory_records(&directories))?;
        if let (Some(verify), Some(original)) = (verify, original) {
            if let Err(error) = verify() {
                write_json(&file, &original).map_err(|_| {
                    DirectoryUpdateError::Unavailable(
                        "工作树在登记时变化，原目录登记未能自动恢复，请核对目录列表".into(),
                    )
                })?;
                return Err(DirectoryUpdateError::Invalid(error));
            }
        }
        Ok(self.directory_list(directories)?)
    }

    fn directory_list(&self, entries: Vec<DirectoryInput>) -> Result<Value, Box<dyn Error>> {
        let mut directories = Vec::with_capacity(entries.len());
        for entry in entries {
            let (status, message) = if self.restored_directory_current(&entry.cwd)? {
                directory_status(&entry.cwd)?
            } else {
                (
                    "unavailable",
                    Some("恢复未完成或目录身份已变化，请核对恢复回执"),
                )
            };
            let mut record = json!({"cwd":entry.cwd,"name":entry.name,"status":status});
            if let Some(message) = message {
                record["error"] = message.into();
            }
            directories.push(record);
        }
        Ok(json!({"directories":directories}))
    }

    fn restored_directory_current(&self, path: &Path) -> Result<bool, Box<dyn Error>> {
        if path.parent() != Some(self.projects_root.as_path()) {
            return Ok(true);
        }
        let Some(id) = path
            .file_name()
            .and_then(|leaf| leaf.to_str())
            .and_then(|leaf| leaf.strip_prefix("restored-"))
            .filter(|id| crate::conversations::is_thread_id(id))
        else {
            return Ok(true);
        };
        let root = Dir::open_ambient_dir(&self.app_data, ambient_authority())?;
        let folder = match root.open_dir_nofollow("project-backups") {
            Ok(folder) => folder,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.into()),
        };
        let Some(bytes) =
            super::read_scoped_bytes(&folder, &format!("{id}.receipt.json"), 64 * 1024)?
        else {
            return Ok(false);
        };
        let receipt: Value = serde_json::from_slice(&bytes)?;
        if receipt.get("restoreTarget").is_none() {
            return Ok(receipt["id"] == id
                && receipt["state"] == "restored"
                && receipt["restoredPath"].as_str().map(Path::new) == Some(path));
        }
        if receipt["id"] != id
            || receipt["state"] != "restored"
            || receipt["restoreTarget"].as_str().map(Path::new) != Some(path)
        {
            return Ok(false);
        }
        let identity: Identity = serde_json::from_value(receipt["restoreIdentity"].clone())?;
        Ok(matches_directory(path, &identity))
    }
}

fn directory_records(entries: &[DirectoryInput]) -> Value {
    Value::Array(
        entries
            .iter()
            .map(|entry| json!({"cwd":entry.cwd,"name":entry.name}))
            .collect(),
    )
}

fn directory_status(path: &Path) -> Result<(&'static str, Option<&'static str>), Box<dyn Error>> {
    let result = match fs::metadata(path) {
        Ok(metadata) if metadata.is_dir() => fs::read_dir(path).map(|_| ()),
        Ok(_) => return Ok(("unavailable", Some("该路径不是文件夹"))),
        Err(error) => Err(error),
    };
    match result {
        Ok(()) => Ok(("available", None)),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            Ok(("missing", Some("文件夹已不存在，请重新选择目录")))
        }
        Err(error) if error.kind() == ErrorKind::PermissionDenied => {
            Ok(("unavailable", Some("无法访问文件夹，请检查访问权限")))
        }
        Err(error) => Err(error.into()),
    }
}
