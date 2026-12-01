use super::{exists_as_scoped_file, write_json, Workspace};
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
        directory_list(directories)
    }

    pub fn update_directory(
        &self,
        mut input: DirectoryInput,
        add: bool,
    ) -> Result<Value, DirectoryUpdateError> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| DirectoryUpdateError::Unavailable("目录登记暂不可保存".into()))?;
        let mut directories = self.load_directories()?;
        if add {
            let (state, message) = directory_status(&input.cwd)?;
            if state != "available" {
                return Err(DirectoryUpdateError::Invalid(
                    message.unwrap_or("工作目录不可用").into(),
                ));
            }
            input.cwd = dunce::canonicalize(&input.cwd)
                .map_err(|error| DirectoryUpdateError::Unavailable(error.into()))?;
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
        let saved: Vec<_> = directories
            .iter()
            .map(|entry| json!({"cwd":entry.cwd,"name":entry.name}))
            .collect();
        write_json(&self.app_data.join(FILE), &json!(saved))?;
        Ok(directory_list(directories)?)
    }
}

fn directory_list(entries: Vec<DirectoryInput>) -> Result<Value, Box<dyn Error>> {
    let mut directories = Vec::with_capacity(entries.len());
    for entry in entries {
        let (status, message) = directory_status(&entry.cwd)?;
        let mut record = json!({"cwd":entry.cwd,"name":entry.name,"status":status});
        if let Some(message) = message {
            record["error"] = message.into();
        }
        directories.push(record);
    }
    Ok(json!({"directories":directories}))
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
