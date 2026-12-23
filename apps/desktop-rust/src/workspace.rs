use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::error::Error;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

mod business;
mod directories;
#[cfg(feature = "desktop")]
mod drafts;
#[cfg(feature = "desktop")]
pub(crate) mod history;
#[cfg(feature = "desktop")]
pub(crate) use history::writes::{existing as read_scoped_bytes, write_record_checked, write_record_checked_with_limit};
#[cfg(not(feature = "desktop"))]
mod record_write {
    use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
    use cap_std::fs::{Dir, OpenOptions};
    use std::io::{self, Read, Write};
    use std::path::Path;

    const MAX_RECORD_BYTES: u64 = 16 * 1024 * 1024;

    pub(crate) fn read_scoped_bytes(
        dir: &Dir,
        name: &str,
        limit: u64,
    ) -> io::Result<Option<Vec<u8>>> {
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        let file = match dir.open_with(Path::new(name), &options) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        file.take(limit.saturating_add(1)).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > limit {
            return Err(io::Error::other("记录文件超出大小限制"));
        }
        Ok(Some(bytes))
    }

    pub(crate) fn write_record_checked(
        dir: &Dir,
        name: &str,
        bytes: &[u8],
        previous: Option<&[u8]>,
        current: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        write_record_checked_with_limit(dir, name, bytes, previous, MAX_RECORD_BYTES, current)
    }

    pub(crate) fn write_record_checked_with_limit(
        dir: &Dir,
        name: &str,
        bytes: &[u8],
        previous: Option<&[u8]>,
        limit: u64,
        current: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let temporary = format!(".record-{}.tmp", uuid::Uuid::new_v4());
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| {
            let mut file = dir.open_with(&temporary, &options)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            if read_scoped_bytes(dir, name, limit)?.as_deref() != previous {
                return Err(io::Error::other("记录已变化，请重新读取"));
            }
            current()?;
            if previous.is_none() {
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                {
                    return crate::file_identity::rename_relative_noclobber_to(
                        dir,
                        dir,
                        temporary.as_ref(),
                        name.as_ref(),
                    );
                }
            }
            dir.rename(&temporary, dir, name)
        })();
        if result.is_err() {
            let _ = dir.remove_file(&temporary);
        }
        result
    }
}
#[cfg(not(feature = "desktop"))]
pub(crate) use record_write::{read_scoped_bytes, write_record_checked};
mod preferences;
mod projects;
mod publishing_schedule;
#[cfg(feature = "desktop")]
pub(crate) mod research;
#[cfg(feature = "desktop")]
mod skill_registrations;
pub(crate) use publishing_schedule::PublishingSchedule;
#[cfg(feature = "desktop")]
pub(crate) use projects::now as timestamp;
#[cfg(feature = "desktop")]
pub(crate) use skill_registrations::{RegistrationChange, RegistrationError};
#[cfg(feature = "desktop")]
pub use directories::{DirectoryInput, DirectoryUpdateError};
#[cfg(feature = "desktop")]
pub use drafts::draft_input;
#[cfg(feature = "desktop")]
pub use preferences::normalize_preferences;
#[cfg(feature = "desktop")]
pub(crate) use preferences::RongjingOutputSlot;

const PERSISTENCE_FILE: &str = "settings.json";
const DATABASE: &str = "content-workbench.sqlite";
const SIDEBAR: &[&str] = &[
    "content-creation",
    "video",
    "rongjing",
    "zhifa",
    "mobile-douyin",
    "products",
    "research",
    "knowledge",
    "history",
    "skills",
];

pub struct Workspace {
    app_data: PathBuf,
    projects_root: PathBuf,
    settings_guard: Mutex<()>,
}

impl Workspace {
    pub fn new(app_data: PathBuf, projects_root: PathBuf) -> Self {
        Self {
            app_data,
            projects_root,
            settings_guard: Mutex::new(()),
        }
    }

    pub(crate) fn project_storage_root(&self) -> &Path {
        &self.projects_root
    }

    pub fn bootstrap(&self) -> Result<Value, Box<dyn Error>> {
        self.bootstrap_with_resources(None)
    }

    pub fn bootstrap_with_resources(&self, resources: Option<&Path>) -> Result<Value, Box<dyn Error>> {
        let settings = self.load_settings()?;
        let projects = self.projects()?;
        let mut output = json!({
            "settings":public_settings(&settings),
            "managedCodex":true,
            "localCliAvailable":true,
            "environment":environment(resources),
            "projects":projects,
            "groups":self.groups()?,
            "tasks":[],
            "extensions":[],
        });
        match self.business(&projects) {
            Ok(workspaces) => output["businessWorkspaces"] = workspaces,
            Err(error) => output["businessWorkspaceError"] = error.to_string().into(),
        }
        Ok(output)
    }

    #[allow(dead_code)]
    pub(crate) fn skill_directory(&self) -> Result<PathBuf, Box<dyn Error>> {
        let settings = self.load_settings()?;
        Ok(settings["projectRoot"]
            .as_str()
            .filter(|path| Path::new(path).is_absolute())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.projects_root.clone()))
    }

    pub fn public_settings_view(&self) -> Result<Value, Box<dyn Error>> {
        let settings = self.load_settings()?;
        Ok(public_settings(&settings))
    }

    pub fn save_settings(&self, input: &Value) -> Result<Value, Box<dyn Error>> {
        let Some(patch) = input.as_object() else {
            return Err("工作台设置格式无效".into());
        };
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台设置暂不可写")?;
        let mut settings = self.load_settings()?;
        if let Some(target) = settings.as_object_mut() {
            for (key, value) in patch {
                target.insert(key.clone(), value.clone());
            }
        }
        let state = crate::profile::safe_subdir(&self.app_data, "state")?;
        write_json(&state.join(PERSISTENCE_FILE), &settings)?;
        Ok(public_settings(&settings))
    }

    pub fn sidebar(&self, input: &Value) -> Result<Value, Box<dyn Error>> {
        let module = input["module"]
            .as_str()
            .filter(|module| SIDEBAR.contains(module))
            .ok_or("侧栏导航设置无效。")?;
        let visible = input["visible"].as_bool().ok_or("侧栏导航设置无效。")?;
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台设置暂不可写")?;
        let mut settings = self.load_settings()?;
        let mut hidden = hidden_modules(&settings);
        if visible {
            hidden.retain(|value| value != module);
        } else if !hidden.iter().any(|value| value == module) {
            hidden.push(module.to_owned());
        }
        settings["hiddenSidebarModules"] = json!(hidden);
        let state = crate::profile::safe_subdir(&self.app_data, "state")?;
        write_json(&state.join(PERSISTENCE_FILE), &settings)?;
        Ok(json!({"hiddenSidebarModules":hidden}))
    }

    pub fn valid_sidebar_input(input: &Value) -> bool {
        input["module"]
            .as_str()
            .is_some_and(|module| SIDEBAR.contains(&module))
            && input["visible"].is_boolean()
    }

    pub(crate) fn save_publishing_feishu_fields(&self, fields: &Value) -> Result<(), Box<dyn Error>> {
        let _guard = self.settings_guard.lock().map_err(|_| "工作台设置暂不可写")?;
        let mut settings = self.load_settings()?;
        let mut section = &mut settings;
        for key in ["integrations", "zhifa", "feishu"] {
            let map = section.as_object_mut().ok_or("工作台设置格式无效")?;
            section = map.entry(key).or_insert_with(|| json!({}));
        }
        let feishu = section.as_object_mut().ok_or("飞书设置格式无效")?;
        for key in ["appId", "tableId", "wikiUrl"] {
            feishu.insert(key.into(), fields[key].clone());
        }
        let tables = feishu.entry("tables").or_insert_with(|| json!({}))
            .as_object_mut().ok_or("飞书分表设置格式无效")?;
        for platform in ["xiaohongshu", "douyin"] {
            let table = tables.entry(platform).or_insert_with(|| json!({}))
                .as_object_mut().ok_or("飞书分表设置格式无效")?;
            table.insert("tableId".into(), fields["tables"][platform]["tableId"].clone());
        }
        let state = crate::profile::safe_subdir(&self.app_data, "state")?;
        write_json(&state.join(PERSISTENCE_FILE), &settings)
    }

    pub(crate) fn save_publishing_yixiaoer_fields(&self, team: &str, client: &str) -> Result<(), Box<dyn Error>> {
        let _guard = self.settings_guard.lock().map_err(|_| "工作台设置暂不可写")?;
        let mut settings = self.load_settings()?;
        let mut section = &mut settings;
        for key in ["integrations", "zhifa", "yixiaoer"] {
            let map = section.as_object_mut().ok_or("工作台设置格式无效")?;
            section = map.entry(key).or_insert_with(|| json!({}));
        }
        let fields = section.as_object_mut().ok_or("蚁小二设置格式无效")?;
        fields.insert("teamId".into(), team.into());
        fields.insert("clientId".into(), client.into());
        let state = crate::profile::safe_subdir(&self.app_data, "state")?;
        write_json(&state.join(PERSISTENCE_FILE), &settings)
    }

    pub(crate) fn update_product_fields(
        &self,
        update: impl FnOnce(&Value) -> Result<Value, String>,
    ) -> Result<(), Box<dyn Error>> {
        let _guard = self.settings_guard.lock().map_err(|_| "工作台设置暂不可写")?;
        let mut settings = self.load_settings()?;
        let map = settings.as_object_mut().ok_or("工作台设置格式无效")?;
        let integrations = map.entry("integrations").or_insert_with(|| json!({}))
            .as_object_mut().ok_or("工作台连接设置格式无效")?;
        let current = integrations.get("products").cloned().unwrap_or_else(|| json!({}));
        integrations.insert("products".into(), update(&current)?);
        let state = crate::profile::safe_subdir(&self.app_data, "state")?;
        write_json(&state.join(PERSISTENCE_FILE), &settings)
    }

    pub(crate) fn rongjing_backup_preferences(&self) -> Result<Value, Box<dyn Error>> {
        let _guard=self.settings_guard.lock().map_err(|_|"融景备份设置暂不可读")?;
        backup_preferences(&self.load_settings()?)
    }

    pub(crate) fn rongjing_cache_preferences(&self) -> Result<Value, String> {
        cache_preferences(&self.load_rongjing_cache()?)
    }

    pub(crate) fn rongjing_automatic_cache_days(&self) -> Result<Option<u64>, String> {
        let cache = self.load_rongjing_cache()?;
        if cache["autoCleanup"] == true && cache.get("retentionDays").is_none() {
            return Err("请先保存自动清理的保留天数。".into());
        }
        let preferences = cache_preferences(&cache)?;
        Ok(preferences["retentionDays"].as_u64().filter(|_| preferences["autoCleanup"] == true))
    }

    fn load_rongjing_cache(&self) -> Result<Value, String> {
        let _guard = self.settings_guard.lock().map_err(|_| "融景缓存设置暂不可读")?;
        let settings = self.load_settings().map_err(|error| error.to_string())?;
        Ok(settings["integrations"]["rongjing"]["cache"].clone())
    }

    pub(crate) fn save_rongjing_cache_preferences(&self, input: &Value) -> Result<Value, String> {
        let cache = cache_preferences(input)?;
        if cache != *input {
            return Err("融景缓存选项无效".into());
        }
        let _guard = self.settings_guard.lock().map_err(|_| "融景缓存设置暂不可写")?;
        let mut settings = self.load_settings().map_err(|error| error.to_string())?;
        set_rongjing_fields(&mut settings, "cache", &cache)?;
        let state = crate::profile::safe_subdir(&self.app_data, "state").map_err(|error| error.to_string())?;
        write_json(&state.join(PERSISTENCE_FILE), &settings).map_err(|error| error.to_string())?;
        Ok(cache)
    }

    pub(crate) fn apply_rongjing_backup_preferences(&self,before:&Value,after:&Value)->Result<(),String>{
        let _guard=self.settings_guard.lock().map_err(|_|"融景备份设置暂不可写")?;
        let mut settings=self.load_settings().map_err(|error|error.to_string())?;
        if backup_preferences(&settings).map_err(|error|error.to_string())?!=*before{
            return Err("融景偏好已变化，请重新预览恢复".into());
        }
        let allowed=backup_preferences(&json!({"integrations":{"rongjing":after}})).map_err(|error|error.to_string())?;
        if allowed!=*after{return Err("恢复偏好字段无效".into());}
        if before==after{return Ok(());}
        for (section,fields) in [("cache",&allowed["cache"]),("ai",&allowed["ai"])]{
            set_rongjing_fields(&mut settings, section, fields)?;
        }
        let state=crate::profile::safe_subdir(&self.app_data,"state").map_err(|error|error.to_string())?;
        write_json(&state.join(PERSISTENCE_FILE),&settings).map_err(|error|error.to_string())
    }

    fn load_settings(&self) -> Result<Value, Box<dyn Error>> {
        let path = self.app_data.join("state").join(PERSISTENCE_FILE);
        if exists_as_scoped_file(&path)? {
            let value: Value = serde_json::from_slice(&fs::read(path)?)?;
            if !value.is_object() {
                return Err("工作台设置格式无效".into());
            }
            return Ok(value);
        }
        Ok(
            json!({"workspaceName":"西里的工作台","projectRoot":"","providers":[],
            "imageProviders":[{"id":"image-provider-codex","kind":"codex-cli","label":"Codex 本机订阅","model":""}],
            "defaultImageProviderId":"image-provider-codex","extensions":[]}),
        )
    }

    fn database(&self) -> Result<Option<Connection>, Box<dyn Error>> {
        let path = self.app_data.join("state").join(DATABASE);
        if !exists_as_scoped_file(&path)? {
            return Ok(None);
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            exists_as_scoped_file(
                &self
                    .app_data
                    .join("state")
                    .join(format!("{DATABASE}{suffix}")),
            )?;
        }
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(std::time::Duration::from_secs(4))?;
        Ok(Some(db))
    }

    pub(crate) fn projects(&self) -> Result<Vec<Value>, Box<dyn Error>> {
        let Some(db) = self.database()? else {
            return Ok(Vec::new());
        };
        let has_group = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('projects') WHERE name='group_id')",
            [],
            |row| row.get::<_, bool>(0),
        )?;
        let group = if has_group { "group_id" } else { "NULL" };
        let mut statement = db.prepare(&format!("SELECT id, name, path, status, primary_language, {group}, created_at, updated_at, last_opened_at FROM projects ORDER BY updated_at DESC"))?;
        let rows = statement.query_map([], |row| {
            let path: String = row.get(2)?;
            let status: String = if Path::new(&path).is_dir() { row.get(3)? } else { "missing".to_owned() };
            Ok(json!({"id":row.get::<_, String>(0)?,"name":row.get::<_, String>(1)?,"path":path,"status":status,
                "primaryLanguage":row.get::<_, String>(4)?,"groupId":row.get::<_, Option<String>>(5)?,"createdAt":row.get::<_, String>(6)?,
                "updatedAt":row.get::<_, String>(7)?,"lastOpenedAt":row.get::<_, String>(8)?}))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn groups(&self) -> Result<Vec<Value>, Box<dyn Error>> {
        let Some(db) = self.database()? else {
            return Ok(Vec::new());
        };
        let has_groups = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_groups')", [], |row| row.get::<_, bool>(0))?;
        if !has_groups {
            return Ok(Vec::new());
        }
        let mut statement = db.prepare(
            "SELECT id, name, sort_order, created_at FROM project_groups ORDER BY sort_order ASC",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(json!({"id":row.get::<_, String>(0)?,"name":row.get::<_, String>(1)?,"sortOrder":row.get::<_, i64>(2)?,"createdAt":row.get::<_, String>(3)?}))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }
}

fn backup_preferences(settings:&Value)->Result<Value,Box<dyn Error>>{
    let value=&settings["integrations"]["rongjing"];
    let cache=cache_preferences(&value["cache"])?;
    let model=value["ai"].get("model").map_or(Some("gpt-image-2"),Value::as_str)
        .filter(|model|!model.trim().is_empty()&&model.chars().count()<=200).ok_or("融景背景模型设置无效")?;
    Ok(json!({"cache":cache,"ai":{"model":model}}))
}

fn cache_preferences(cache: &Value) -> Result<Value, String> {
    if cache.is_null()
        || cache
            .as_object()
            .is_some_and(|obj| !obj.contains_key("autoCleanup") && !obj.contains_key("retentionDays"))
    {
        return Ok(json!({"autoCleanup": true, "retentionDays": 7}));
    }
    let auto = cache.get("autoCleanup").map_or(Some(false), Value::as_bool)
        .ok_or("融景缓存选项无效")?;
    let configured_days = cache.get("retentionDays");
    let days = configured_days.map_or(Some(30), Value::as_u64)
        .filter(|days| (1..=365).contains(days)).ok_or("融景缓存保留天数无效")?;
    Ok(json!({"autoCleanup":auto && configured_days.is_some(),"retentionDays":days}))
}

fn set_rongjing_fields(settings: &mut Value, section: &str, fields: &Value) -> Result<(), String> {
    let mut target = settings;
    for key in ["integrations", "rongjing", section] {
        target = target.as_object_mut().ok_or("融景偏好分组格式无效")?
            .entry(key).or_insert_with(|| json!({}));
    }
    target.as_object_mut().ok_or("融景偏好分组格式无效")?
        .extend(fields.as_object().ok_or("融景偏好字段无效")?.clone());
    Ok(())
}

#[cfg(test)]
#[test]
fn rongjing_backup_preferences_only_project_the_v1_fields(){
    let input=json!({"integrations":{"rongjing":{"cache":{"autoCleanup":true,"retentionDays":12,"localOnly":"fixture"},
        "ai":{"model":"fixture-model","connectionOnly":"fixture-private"}}},"unrelated":"another-scope"});
    assert_eq!(backup_preferences(&input).unwrap(),
        json!({"cache":{"autoCleanup":true,"retentionDays":12},"ai":{"model":"fixture-model"}}));
}

fn hidden_modules(settings: &Value) -> Vec<String> {
    let mut unique = Vec::new();
    for module in settings["hiddenSidebarModules"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if SIDEBAR.contains(&module) && !unique.iter().any(|value| value == module) {
            unique.push(module.to_owned());
        }
    }
    unique
}

fn public_settings(settings: &Value) -> Value {
    let name = settings["workspaceName"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let mut result = json!({"workspaceName":name.unwrap_or("西里的工作台"),
        "projectRoot":settings["projectRoot"].as_str().unwrap_or(""),
        "providers":[{"id":"provider-codex","kind":"codex-cli","label":"内置 Codex"}],
        "imageProviders":[{"id":"image-provider-codex","kind":"codex-cli","label":"内置 Codex 出图"}],
        "defaultImageProviderId":"image-provider-codex","extensions":settings["extensions"].as_array().cloned().unwrap_or_default(),
    });
    if settings["hiddenSidebarModules"].is_array() {
        result["hiddenSidebarModules"] = json!(hidden_modules(settings));
    }
    for key in ["skillsRepoUrl", "visualPresetPrefs", "autoPublish"] {
        if let Some(value) = settings.get(key) {
            result[key] = value.clone();
        }
    }
    result
}

fn environment(resources: Option<&Path>) -> Value {
    let chrome = if cfg!(target_os = "macos") {
        [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "",
        ]
    } else {
        [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ]
    }
    .into_iter()
    .find(|path| !path.is_empty() && Path::new(path).is_file());
    let chrome = chrome.map_or_else(
        || json!({"installed":false}),
        |path| json!({"installed":true,"path":path}),
    );
    let bundled_node_rel = if cfg!(target_os = "windows") {
        "bundled-node/bin/node.exe"
    } else {
        "bundled-node/bin/node"
    };
    let node_path = resources
        .map(|root| root.join(bundled_node_rel))
        .filter(|path| path.is_file());
    let node = node_path.map_or_else(
        || json!({"installed":false}),
        |path| json!({"installed":true,"path":path.to_string_lossy()}),
    );
    json!({"tools":{"bun":{"installed":false},"node":node,"chrome":chrome},
        "providers":{"readyCount":0,"totalCount":1,"items":[{"id":"provider-codex","kind":"codex-cli","hasCredential":false}]},
        "imageProviders":{"readyCount":0,"totalCount":1,"items":[{"id":"image-provider-codex","kind":"codex-cli","hasCredential":false}]},
        "overall":{"readyForOnboarding":false}})
}

fn exists_as_scoped_file(path: &Path) -> Result<bool, Box<dyn Error>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && dunce::canonicalize(path)? == path => Ok(true),
        Ok(_) => Err("工作台状态文件指向其他位置".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn write_json(path: &Path, value: &Value) -> Result<(), Box<dyn Error>> {
    let parent = path.parent().ok_or("工作台状态目录缺失")?;
    exists_as_scoped_file(path)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(&mut file, value)?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_reads_pre_group_index_without_modifying_its_schema() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        fs::create_dir(&state).unwrap();
        let db_path = state.join(DATABASE);
        let store = Connection::open(&db_path).unwrap();
        store
            .execute_batch(
                "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, status TEXT,
            primary_language TEXT, created_at TEXT, updated_at TEXT, last_opened_at TEXT);",
            )
            .unwrap();
        store.execute("INSERT INTO projects VALUES (?, ?, ?, 'draft', 'zh', '2026-01-01', '2026-01-01', '2026-01-01')",
            ["existing", "课堂样本", directory.path().join("missing").to_str().unwrap()]).unwrap();
        let original = fs::read(&db_path).unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let workspace = Workspace::new(root.clone(), root.join("projects"));
        let bootstrap = workspace.bootstrap().unwrap();
        assert_eq!(bootstrap["projects"][0]["id"], "existing");
        assert_eq!(bootstrap["projects"][0]["status"], "missing");
        assert_eq!(bootstrap["projects"][0]["groupId"], Value::Null);
        assert_eq!(bootstrap["groups"], json!([]));
        assert_eq!(fs::read(&db_path).unwrap(), original);
    }

    #[test]
    fn sidebar_round_trips_old_settings_and_preserves_other_values() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        fs::create_dir(&state).unwrap();
        let old = json!({"workspaceName":"旧工作区","futureSetting":{"revision":1},"hiddenSidebarModules":["skills","skills"]});
        fs::write(state.join(PERSISTENCE_FILE), old.to_string()).unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let workspace = Workspace::new(root.clone(), root.join("projects"));
        let output = workspace
            .sidebar(&json!({"module":"video","visible":false}))
            .unwrap();
        assert_eq!(output, json!({"hiddenSidebarModules":["skills","video"]}));
        assert_eq!(
            workspace.load_settings().unwrap()["futureSetting"],
            old["futureSetting"]
        );
        let output = workspace
            .sidebar(&json!({"module":"skills","visible":true}))
            .unwrap();
        assert_eq!(output, json!({"hiddenSidebarModules":["video"]}));
    }
}
