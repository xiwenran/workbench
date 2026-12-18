use super::projects::{now, PROJECT_DIRECTORIES};
use super::Workspace;
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::error::Error;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

const NAMES: &[(&str, &str)] = &[
    ("research", "选题采集"),
    ("feedback", "运营反馈"),
    ("video", "视频制作"),
    ("rongjing", "融景"),
    ("products", "商品管理"),
    ("mobile", "手机操作"),
    ("publishing", "发布管理"),
    ("knowledge", "知识库"),
    ("creation", "内容创作"),
];

impl Workspace {
    pub(crate) fn conversation_business(&self, cwd: &Path, project_id: Option<&str>) -> Result<Option<(&'static str, String)>, Box<dyn Error>> {
        let Some(raw) = read_json(&self.app_data.join("business-workspaces.json"))? else {
            return Ok(None);
        };
        for &(key, _) in NAMES.iter().filter(|(key, _)| !matches!(*key, "mobile" | "video")) {
            let row = &raw["bindings"][key]["project"];
            let Some(id) = row["id"].as_str().filter(|id| project_id.is_none_or(|expected| expected == *id)) else { continue; };
            if row["path"].as_str().map(Path::new) != Some(cwd) { continue; }
            let Some(verified) = self.registered_business(key, id)? else { return Err("业务工作区登记已变化".into()); };
            if verified["status"] == "missing" || verified["path"] != json!(cwd) {
                return Err("业务工作区目录不可用".into());
            }
            return Ok(Some((key, id.to_owned())));
        }
        Ok(None)
    }

    pub(crate) fn registered_business_paths(&self) -> Result<Vec<PathBuf>, Box<dyn Error>> {
        let Some(raw) = read_json(&self.app_data.join("business-workspaces.json"))? else {
            return Ok(Vec::new());
        };
        let (result, _, _) = validate(raw, None)?;
        Ok(result.as_object().ok_or("业务资料登记格式有误")?.values()
            .filter(|row| row["status"] != "missing")
            .filter_map(|row| row["path"].as_str().map(PathBuf::from))
            .collect())
    }

    pub(crate) fn registered_feedback_id(&self) -> Result<Option<String>, Box<dyn Error>> {
        self.registered_business_id("feedback")
    }

    pub(crate) fn registered_business_id(&self, key: &str) -> Result<Option<String>, Box<dyn Error>> {
        let Some(raw) = read_json(&self.app_data.join("business-workspaces.json"))? else {
            return Ok(None);
        };
        raw["bindings"][key]["project"]["id"].as_str()
            .filter(|id|crate::conversations::is_thread_id(id)).map(|id|Some(id.to_owned()))
            .ok_or_else(|| "工作区登记无效".into())
    }

    pub(super) fn bind_created_feedback_directory(&self, id: &str, inode: u64) -> Result<(), Box<dyn Error>> {
        let manifest = self.app_data.join("business-workspaces.json");
        let mut raw = read_json(&manifest)?.ok_or("运营反馈保存位置未登记")?;
        let binding = &mut raw["bindings"]["feedback"];
        if binding["project"]["id"] != id || !binding["feedbackInode"].is_null() {
            return Err("运营反馈登记已变化".into());
        }
        binding["feedbackInode"] = json!(format!("{inode:016x}"));
        super::write_json(&manifest, &raw)
    }

    pub(super) fn feedback_directory_inode(&self, id: &str) -> Result<Option<u64>, Box<dyn Error>> {
        let raw = read_json(&self.app_data.join("business-workspaces.json"))?
            .ok_or("运营反馈保存位置未登记")?;
        let binding = &raw["bindings"]["feedback"];
        if binding["project"]["id"] != id {
            return Err("运营反馈保存位置已变化".into());
        }
        match binding.get("feedbackInode") {
            None | Some(Value::Null) => Ok(None),
            Some(value) => value.as_str().filter(|value| value.len() == 16)
                .and_then(|value| u64::from_str_radix(value, 16).ok())
                .map(Some).ok_or_else(|| "运营反馈目录登记无效".into()),
        }
    }

    pub(crate) fn registered_rongjing(&self, id: &str) -> Result<Option<Value>, Box<dyn Error>> {
        self.registered_business("rongjing", id)
    }

    pub(crate) fn registered_business(
        &self,
        key: &str,
        id: &str,
    ) -> Result<Option<Value>, Box<dyn Error>> {
        Ok(self.registered_business_with_identity(key, id)?.map(|(project, _)| project))
    }

    pub(crate) fn registered_business_with_identity(
        &self,
        key: &str,
        id: &str,
    ) -> Result<Option<(Value, (u64, u64))>, Box<dyn Error>> {
        let Some(raw) = read_json(&self.app_data.join("business-workspaces.json"))? else {
            return Ok(None);
        };
        if raw["bindings"][key]["project"]["id"] != id {
            return Ok(None);
        }
        let (workspaces, _, identity) = validate(raw, Some(key))?;
        Ok(Some((workspaces[key].clone(), identity.ok_or("未找到业务资料目录身份")?)))
    }

    pub(super) fn business(&self, projects: &[Value]) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "业务资料映射暂不可读取")?;
        let manifest = self.app_data.join("business-workspaces.json");
        if let Some(raw) = read_json(&manifest)? {
            let (result, refreshed, _) = validate(raw, None)?;
            if let Some(updated) = refreshed {
                super::write_json(&manifest, &updated)?;
            }
            return Ok(result);
        }
        self.initialize_business(&manifest, projects)
    }

    fn initialize_business(
        &self,
        manifest: &Path,
        projects: &[Value],
    ) -> Result<Value, Box<dyn Error>> {
        let temporary = self.app_data.join("business-workspaces.json.initializing");
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut writer = match options.open(&temporary) {
            Ok(writer) => writer,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                if !fs::symlink_metadata(&temporary)?.is_file()
                    || dunce::canonicalize(&temporary)? != temporary
                {
                    return Err("业务资料初始化标识无效".into());
                }
                for _ in 0..100 {
                    if let Some(raw) = read_json(manifest)? {
                        return validate(raw, None).map(|(workspaces, _, _)| workspaces);
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                return Err(
                    format!("业务资料正在初始化或上次中断：{}", temporary.display()).into(),
                );
            }
            Err(error) => return Err(error.into()),
        };
        let raw = if let Some(raw) = read_json(manifest)? {
            raw
        } else {
            let feedback = feedback_project(projects)?;
            fs::create_dir_all(&self.projects_root)?;
            let root = dunce::canonicalize(&self.projects_root)?;
            let business_root = crate::profile::safe_subdir(&root, "业务资料")?;
            let mut bindings = Map::new();
            for &(key, name) in NAMES {
                let binding = if let Some(project) = feedback.filter(|_| key == "feedback") {
                    binding(project, "feedback-existing")?
                } else {
                    let directory = business_root.join(name);
                    let now = now()?;
                    let project = json!({"id":uuid::Uuid::new_v4().to_string(),"name":name,"path":directory,"status":"active",
                        "primaryLanguage":"zh-CN","createdAt":now,"updatedAt":now,"lastOpenedAt":now});
                    fs::create_dir(&directory)?;
                    for dir in PROJECT_DIRECTORIES {
                        fs::create_dir(directory.join(dir))?;
                    }
                    super::write_json(&directory.join("project.json"), &project)?;
                    binding(&project, "created")?
                };
                bindings.insert(key.to_owned(), binding);
            }
            json!({"version":1,"projectsRoot":root,"bindings":bindings})
        };
        let (workspaces, updated, _) = validate(raw.clone(), None)?;
        serde_json::to_writer_pretty(&mut writer, &updated.unwrap_or(raw))?;
        writer.flush()?;
        writer.sync_all()?;
        drop(writer);
        fs::rename(temporary, manifest)?;
        Ok(workspaces)
    }
}

fn validate(mut raw: Value, selected: Option<&str>) -> Result<(Value, Option<Value>, Option<(u64, u64)>), Box<dyn Error>> {
    let root = raw["projectsRoot"]
        .as_str()
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .ok_or("业务资料保存位置无效")?;
    if raw["version"] != 1
        || raw["bindings"]
            .as_object()
            .is_none_or(|bindings| bindings.len() != NAMES.len())
    {
        return Err("业务资料映射格式无效".into());
    }
    let mut result = Map::new();
    let mut ids = HashSet::new();
    let mut changed = false;
    let mut selected_identity = None;
    for &(key, name) in NAMES {
        let old = &raw["bindings"][key];
        let project = &old["project"];
        let origin = old["origin"]
            .as_str()
            .filter(|origin| {
                *origin == "created" || (*origin == "feedback-existing" && key == "feedback")
            })
            .ok_or_else(|| format!("业务资料映射身份无效：{key}"))?;
        let id = validate_project(project)?;
        if !ids.insert(id.to_owned()) {
            return Err(format!("业务资料项目重复：{key}").into());
        }
        if origin == "created" && project_path(project)? != root.join("业务资料").join(name) {
            return Err(format!("业务资料目录与模块不一致：{key}").into());
        }
        let actual = binding(project, origin)?;
        if actual["realPath"] != old["realPath"]
            || actual["inode"].as_f64() != old["inode"].as_f64()
            || (origin == "created" && actual["realPath"] != project["path"])
        {
            return Err(format!("业务资料目录身份已变化：{key}").into());
        }
        result.insert(key.into(), project.clone());
        if selected == Some(key) {
            let device = actual["device"].as_u64().ok_or("业务资料设备编号无效")?;
            let inode = actual["inode"].as_u64().ok_or("业务资料文件编号无效")?;
            selected_identity = Some((device, inode));
        }
        let device_changed = actual["device"].as_f64() != old["device"].as_f64();
        let feedback_inode = if selected.is_none() && key == "feedback" && old.get("feedbackInode").is_none() {
            // Adopt the legacy directory once under its already registered project.
            Some(register_feedback_inode(project_path(project)?, &actual)?)
        } else {
            None
        };
        if let Some(inode) = feedback_inode {
            raw["bindings"][key]["feedbackInode"] = json!(inode.map(|inode| format!("{inode:016x}")));
            changed = true;
        }
        if device_changed {
            raw["bindings"][key]["device"] = actual["device"].clone();
            changed = true;
        }
    }
    Ok((Value::Object(result), changed.then_some(raw), selected_identity))
}

fn register_feedback_inode(path: &Path, root: &Value) -> Result<Option<u64>, Box<dyn Error>> {
    use crate::file_identity::{export_directory_is_current as current_directory, identify};

    let real = dunce::canonicalize(path)?;
    let path = real.as_path();
    let opened = Dir::open_ambient_dir(path, ambient_authority())?;
    let identity = identify(&opened.try_clone()?.into_std_file())?;
    if root["device"].as_u64() != Some(identity.device) || root["inode"].as_u64() != Some(identity.inode) {
        return Err("运营反馈项目在登记时发生变化".into());
    }
    let dir = match opened.open_dir_nofollow("operations-feedback") {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let feedback = identify(&dir.into_std_file())?;
    if feedback.device != identity.device || !current_directory(path, &identity)
        || !current_directory(&path.join("operations-feedback"), &feedback)
    {
        return Err("运营反馈目录在登记时发生变化".into());
    }
    Ok(Some(feedback.inode))
}

fn binding(project: &Value, origin: &str) -> Result<Value, Box<dyn Error>> {
    let id = validate_project(project)?;
    let directory = project_path(project)?;
    let identity = fs::symlink_metadata(directory)?;
    if !identity.is_dir() {
        return Err("业务资料目录包含异常链接或路径不存在".into());
    }
    let real = dunce::canonicalize(directory)?;
    let metadata = read_json(&real.join("project.json"))?.ok_or("业务目录缺少 project.json")?;
    if validate_project(&metadata)? != id || project_path(&metadata)? != directory {
        return Err(format!("业务目录身份不一致：{}", directory.display()).into());
    }
    let file = crate::file_identity::open_read_only(&real)?;
    let identity = crate::file_identity::identify(&file)?;
    Ok(
        json!({"project":project,"origin":origin,"realPath":real,"device":identity.device,"inode":identity.inode}),
    )
}

fn validate_project(project: &Value) -> Result<&str, Box<dyn Error>> {
    let id = project["id"].as_str().ok_or("业务资料项目编号无效")?;
    let parsed = uuid::Uuid::parse_str(id)?;
    if parsed.get_variant() != uuid::Variant::RFC4122
        || !(1..=8).contains(&parsed.get_version_num())
        || !id.eq_ignore_ascii_case(&parsed.hyphenated().to_string())
    {
        return Err("业务资料项目编号无效".into());
    }
    project_path(project)?;
    if !matches!(
        project["status"].as_str(),
        Some("draft" | "active" | "missing")
    ) || ["name", "primaryLanguage"]
        .iter()
        .any(|key| project[*key].as_str().is_none_or(str::is_empty))
        || ["createdAt", "updatedAt", "lastOpenedAt"]
            .iter()
            .any(|key| {
                !project[*key].as_str().is_some_and(|value| {
                    time::OffsetDateTime::parse(
                        value,
                        &time::format_description::well_known::Rfc3339,
                    )
                    .is_ok()
                })
            })
    {
        return Err("业务资料项目元数据无效".into());
    }
    Ok(id)
}

fn project_path(project: &Value) -> Result<&Path, Box<dyn Error>> {
    project["path"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "业务资料项目路径无效".into())
}

fn read_json(path: &Path) -> Result<Option<Value>, Box<dyn Error>> {
    if !super::exists_as_scoped_file(path)? {
        return Ok(None);
    }
    Ok(Some(serde_json::from_reader(File::open(path)?)?))
}

fn feedback_project(projects: &[Value]) -> Result<Option<&Value>, Box<dyn Error>> {
    let mut found = None;
    for project in projects {
        let path = project_path(project)?;
        let owner = match fs::symlink_metadata(path) {
            Ok(metadata) if metadata.is_dir() => dunce::canonicalize(path)?,
            Ok(_) => return Err("已有项目的目录身份无效".into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        let file = owner.join("operations-feedback/state.json");
        let Some(state) = read_json(&file)? else {
            continue;
        };
        let arrays: Vec<_> = ["accounts", "publications", "snapshots", "imports"]
            .iter()
            .map(|key| state[*key].as_array().ok_or("运营反馈记录格式无效"))
            .collect::<Result<_, _>>()?;
        let plans = match state.get("collectionPlans") {
            Some(value) => value
                .as_array()
                .ok_or("运营反馈定期采集计划格式无效")?
                .as_slice(),
            None => &[],
        };
        let accounts = arrays[0];
        let publications = arrays[1];
        let includes_account =
            |id: &Value| id.is_string() && accounts.iter().any(|account| account["id"] == *id);
        if state["version"] != 1
            || accounts.iter().any(|account| {
                !account["id"].is_string()
                    || !matches!(account["platform"].as_str(), Some("xhs" | "douyin" | "x"))
            })
            || publications
                .iter()
                .any(|entry| !includes_account(&entry["accountId"]))
            || arrays[2].iter().any(|entry| {
                entry["metrics"].is_null()
                    || !publications
                        .iter()
                        .any(|publication| publication["id"] == entry["publicationId"])
            })
            || plans.iter().any(|entry| {
                !includes_account(&entry["accountId"])
                    || !entry["enabled"].is_boolean()
                    || !matches!(entry["intervalHours"].as_u64(), Some(6 | 12 | 24))
                    || !entry["mapping"].is_object()
                    || entry.get("nextRunAt").is_none_or(|value| {
                        !value.is_null()
                            && !value.as_str().is_some_and(|value| {
                                time::OffsetDateTime::parse(
                                    value,
                                    &time::format_description::well_known::Rfc3339,
                                )
                                .is_ok()
                            })
                    })
            })
        {
            return Err(format!("运营反馈记录归属损坏：{}", file.display()).into());
        }
        if arrays.iter().all(|entries| entries.is_empty()) && plans.is_empty() {
            continue;
        }
        validate_project(project)?;
        if found.replace(project).is_some() {
            return Err("多个项目存在运营反馈，需先确认归属".into());
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_stable_business_bindings_and_reuses_the_existing_feedback_project() {
        let directory = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let app_data = crate::profile::safe_subdir(&root, "appData").unwrap();
        let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
        let workspace = Workspace::new(app_data.clone(), projects.clone());
        let existing = workspace
            .create_project(&json!({"name":"旧反馈目录"}))
            .unwrap();
        let project = &existing["project"];
        let directory = project_path(project).unwrap().join("operations-feedback");
        fs::create_dir(&directory).unwrap();
        let feedback = json!({"version":1,"accounts":[{"id":"fixture-account","platform":"xhs"}],
            "publications":[],"snapshots":[],"imports":[]});
        super::super::write_json(&directory.join("state.json"), &feedback).unwrap();
        let state = workspace.bootstrap().unwrap();
        let business = &state["businessWorkspaces"];
        assert_eq!(business.as_object().unwrap().len(), NAMES.len());
        assert_eq!(business["feedback"]["id"], project["id"]);
        assert!(!projects.join("业务资料/运营反馈").exists());
        let restarted = Workspace::new(app_data.clone(), projects);
        assert_eq!(
            restarted.bootstrap().unwrap()["businessWorkspaces"],
            *business
        );
        let raw = read_json(&app_data.join("business-workspaces.json"))
            .unwrap()
            .unwrap();
        assert_eq!(raw["bindings"]["feedback"]["origin"], "feedback-existing");
        assert!(raw["bindings"]["rongjing"]["inode"].as_u64().is_some());
    }
}
