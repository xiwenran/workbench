use super::{
    account_slot, ambient, claim_named, directory_current, ensure_dir, fail, hash, id, identify,
    number, paths_overlap, private_new_file, product_scope, project_directory, read_limited,
    read_settings_root, transfer, valid_id, valid_name, wire, Backend, Drive, Payload, Source,
    Status as UploadStatus, Store as SingleStore, FILE_API,
};
use super::draft::DirectoryDraft;
use crate::backend::products::tool::AuthorizedChatFile;
use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Number, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::Write,
    path::{Component, Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::UNIX_EPOCH,
};
use tauri::Url;
use uuid::Uuid;

const MAX_RECORD: u64 = 8 * 1024 * 1024;
const MAX_DEPTH: usize = 64;

#[derive(Deserialize)]
#[serde(
    tag = "phase",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(in crate::backend::products) enum Input<'a> {
    Plan {
        project_id: String,
        source_path: String,
        remote_directory: String,
        account_id: String,
        approved_source_root: Option<String>,
        confirmed: Option<bool>,
    },
    Status {
        project_id: String,
        batch_id: String,
    },
    Run {
        project_id: String,
        batch_id: String,
        manifest_sha256: String,
        confirmed: bool,
    },
    Recover {
        project_id: String,
        batch_id: String,
        manifest_sha256: String,
    },
    #[serde(skip_deserializing)]
    ChatFile(AuthorizedChatFile<'a>),
}

impl<'a> From<AuthorizedChatFile<'a>> for Input<'a> {
    fn from(upload: AuthorizedChatFile<'a>) -> Self {
        Self::ChatFile(upload)
    }
}

#[cfg(test)]
#[test]
fn directory_ui_cannot_submit_a_chat_upload() {
    assert!(serde_json::from_value::<Input<'_>>(json!({
        "phase":"chatFile","projectId":"project","sourcePath":"测试.txt",
        "remoteDirectory":"/我的资源","accountId":"12345","confirmed":true
    })).is_err());
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    relative: String,
    directory: bool,
    size: u64,
    dev: u64,
    ino: u64,
    mtime_ms: Number,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    md5: Option<String>,
}
impl Entry {
    fn from_handle(
        relative: &str,
        file: &std::fs::File,
        md5: Option<String>,
    ) -> Result<Self, String> {
        let metadata = file.metadata().map_err(|_| "目录资料文件状态不可读")?;
        let identity = identify(file).map_err(|_| "目录资料文件身份不可读")?;
        let mtime = metadata.modified().map_err(|_| "目录资料修改时间不可读")?;
        let elapsed = mtime
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "目录资料修改时间无效")?;
        let whole = elapsed.as_millis();
        let mtime_ms = if elapsed.subsec_nanos() % 1_000_000 == 0 {
            Number::from(u64::try_from(whole).map_err(|_| "目录资料时间无效")?)
        } else {
            Number::from_f64(elapsed.as_secs_f64() * 1000.0).ok_or("目录资料时间无效")?
        };
        Ok(Self {
            relative: relative.into(),
            directory: metadata.is_dir(),
            size: if metadata.is_dir() { 0 } else { metadata.len() },
            dev: identity.device,
            ino: identity.inode,
            mtime_ms,
            md5,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum BatchStatus {
    Planned,
    Running,
    NeedsReconcile,
    Complete,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ItemStatus {
    Attempted,
    Unknown,
    Verified,
    Conflict,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    status: ItemStatus,
    path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fs_id: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    id: String,
    project_id: String,
    source: PathBuf,
    remote: String,
    account_id: String,
    entries: Vec<Entry>,
    manifest_sha256: String,
    status: BatchStatus,
    results: BTreeMap<String, Item>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    registration: Option<PathBuf>,
}
impl Batch {
    fn digest(&self) -> Result<String, String> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Manifest<'a> {
            project_id: &'a str,
            source: &'a Path,
            remote: &'a str,
            account_id: &'a str,
            entries: &'a [Entry],
        }
        let bytes = serde_json::to_vec(&Manifest {
            project_id: &self.project_id,
            source: &self.source,
            remote: &self.remote,
            account_id: &self.account_id,
            entries: &self.entries,
        })
        .map_err(|_| "目录清单无法读取")?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }

    fn view(&self, status: BatchStatus, error: Option<&Value>) -> Value {
        let files = self.entries.iter().filter(|entry| !entry.directory).count();
        json!({"batchId":self.id,"status":status,"manifestSha256":self.manifest_sha256,"accountId":self.account_id,
            "projectId":self.project_id,"sourcePath":self.source,"remoteDirectory":self.remote,
            "fileCount":files,"directoryCount":self.entries.len()-files,
            "totalBytes":self.entries.iter().fold(0u64,|sum,entry|sum.saturating_add(entry.size)),
            "results":self.results,"error":error.or(self.error.as_ref())})
    }

    fn current_view(&self, active: bool) -> Value {
        if self.status == BatchStatus::Running && !active {
            return self.view(BatchStatus::NeedsReconcile, Some(&json!({
                "code":"PREVIOUS_PROCESS_RESULT_UNKNOWN","message":"上一进程的上传结果待回查。"
            })));
        }
        let mut view = self.view(self.status, None);
        view["active"] = active.into();
        view
    }
    #[cfg(test)]
    fn verified(&self, key: &str) -> bool {
        self.results
            .get(key)
            .is_some_and(|row| row.status == ItemStatus::Verified)
    }
    fn target(&self, key: &str) -> String {
        if key.is_empty() {
            self.remote.clone()
        } else {
            format!("{}/{key}", self.remote.trim_end_matches('/'))
        }
    }
}

struct Journal {
    folder: Dir,
    path: PathBuf,
}
impl Journal {
    fn open(app: &Path) -> Result<Self, String> {
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let product = ensure_dir(&root, "product-workspace")?;
        let folder = ensure_dir(&product, "directory-uploads")?;
        let journal = Self {
            folder,
            path: app.join("product-workspace/directory-uploads"),
        };
        journal.current()?;
        Ok(journal)
    }
    fn current(&self) -> Result<(), String> {
        directory_current(&self.path, &self.folder)
    }

    fn load(&self, key: &str) -> Result<Batch, String> {
        if !hash(key, 32) {
            return Err("上传批次编号无效".into());
        }
        self.current()?;
        let batch: Batch = serde_json::from_slice(&read_limited(
            &self.folder,
            &format!("{key}.json"),
            MAX_RECORD,
        )?)
        .map_err(|_| "目录上传批次无法读取")?;
        if batch.id != key
            || remote_path(&batch.remote)? != batch.remote
            || !valid_id(&batch.account_id)
            || batch
                .entries
                .first()
                .is_none_or(|entry| !entry.directory || !entry.relative.is_empty())
            || batch.entries.iter().any(|entry| {
                !entry.relative.is_empty() && !entry.relative.split('/').all(protected_name)
            })
            || batch.digest()? != batch.manifest_sha256
            || batch.results.iter().any(|(relative, item)| {
                !batch
                    .entries
                    .iter()
                    .any(|entry| entry.relative == *relative)
                    || item.path != batch.target(relative)
                    || item.fs_id.as_deref().is_some_and(|id| !valid_id(id))
            })
        {
            return Err("原目录上传清单无法核对".into());
        }
        Ok(batch)
    }

    fn save(&self, batch: &Batch) -> Result<(), String> {
        self.current()?;
        let data = serde_json::to_vec(batch).map_err(|_| "目录上传记录不可保存")?;
        if data.len() as u64 > MAX_RECORD {
            return Err("原目录清单超出可保存的记录范围".into());
        }
        let mut temp = tempfile::Builder::new()
            .prefix(".directory-upload-")
            .make_in(&self.path, private_new_file)
            .map_err(|_| "目录上传记录不可建立")?;
        temp.write_all(&data)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| "目录上传记录不可保存")?;
        let temp = temp.into_temp_path();
        self.current()?;
        self.folder
            .rename(
                temp.file_name().ok_or("目录上传记录无效")?,
                &self.folder,
                format!("{}.json", batch.id),
            )
            .map_err(|_| "目录上传记录不可保存")?;
        #[cfg(unix)]
        self.folder
            .try_clone()
            .and_then(|dir| dir.into_std_file().sync_all())
            .map_err(|_| "目录上传记录无法同步")?;
        Ok(())
    }

    fn check_overlaps(&self, remote: &str, account: &str, exclude: Option<&str>) -> Result<(), String> {
        for key in self.keys()? {
            if Some(key.as_str()) == exclude {
                continue;
            }
            let old = self.load(&key)?;
            if old.account_id == account
                && paths_overlap(&old.remote, remote)
                && matches!(
                    old.status,
                    BatchStatus::Running | BatchStatus::NeedsReconcile
                )
            {
                return Err("重叠目录存在原上传断点，请先回查原批次".into());
            }
        }
        Ok(())
    }

    fn keys(&self) -> Result<Vec<String>, String> {
        let mut keys = Vec::new();
        for entry in self.folder.entries().map_err(|_| "目录上传回执不可读取")? {
            let name = entry.map_err(|_| "目录上传回执不可读取")?.file_name();
            if let Some(key) = name.to_str().and_then(|name| name.strip_suffix(".json")).filter(|key| hash(key, 32)) {
                keys.push(key.to_owned());
            }
        }
        keys.sort_unstable();
        Ok(keys)
    }

    fn recent_keys(&self) -> Result<Vec<String>, String> {
        let mut keys = self.keys()?.into_iter().map(|key| {
            let modified = self.folder.symlink_metadata(format!("{key}.json"))
                .and_then(|metadata| metadata.modified())
                .map_err(|_| "目录上传回执更新时间不可读取")?.into_std();
            Ok((modified, key))
        }).collect::<Result<Vec<_>, String>>()?;
        keys.sort_unstable_by(|left, right| right.cmp(left));
        Ok(keys.into_iter().map(|(_, key)| key).collect())
    }

    fn matching_batch(&self, planned: &Batch) -> Result<Option<Batch>, String> {
        let mut found = None;
        for key in self.keys()? {
            let batch = self.load(&key)?;
            if batch.manifest_sha256 != planned.manifest_sha256
                || batch.registration != planned.registration
            {
                continue;
            }
            if found.as_ref().is_none_or(|previous: &Batch| {
                (batch.status != BatchStatus::Planned, batch.results.len(), &batch.id)
                    > (previous.status != BatchStatus::Planned, previous.results.len(), &previous.id)
            }) {
                found = Some(batch);
            }
        }
        Ok(found)
    }
}

fn remote_path(raw: &str) -> Result<&str, String> {
    let result = raw.trim();
    if result == "/"
        || (result.len() <= 4096
            && result
                .strip_prefix('/')
                .is_some_and(|value| value.split('/').all(valid_name)))
    {
        Ok(result)
    } else {
        Err("网盘目标须为完整目录路径".into())
    }
}

fn protected_name(part: &str) -> bool {
    let lower = part.to_ascii_lowercase();
    valid_name(part)
        && !matches!(lower.as_str(), ".git" | ".ssh" | ".aws")
        && !lower.starts_with(".env")
        && !lower.contains("credentials")
        && !lower.contains("secrets")
        && !lower.ends_with(".key")
        && !lower.ends_with(".pem")
}
fn source_dir(cwd: &Path, raw: &str, explicit: Option<&str>) -> Result<(PathBuf, Dir), String> {
    if raw.trim().is_empty() {
        return Err("请选择源资料目录".into());
    }
    let path = Path::new(raw);
    let requested = if path.is_absolute() {
        path.to_owned()
    } else {
        cwd.join(path)
    };
    if requested.components().any(|part| match part {
        Component::Normal(name) => name.to_str().is_none_or(|name| !protected_name(name)),
        Component::ParentDir | Component::CurDir => true,
        _ => false,
    }) {
        return Err("源目录包含异常或受保护路径".into());
    }
    if !requested.starts_with(cwd) && explicit.map(Path::new) != Some(requested.as_path()) {
        return Err("项目外资料须明确批准同一个绝对源目录".into());
    }
    let canonical = dunce::canonicalize(&requested).map_err(|_| "商品源目录不可读取")?;
    if canonical != requested {
        return Err("请选择真实资料目录，路径不可经过链接".into());
    }
    let root = ambient(&canonical)?;
    directory_current(&canonical, &root)?;
    Ok((canonical, root))
}

fn scan(
    source: &Path,
    root: &Dir,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Vec<Entry>, String> {
    fn visit(
        path: &Path,
        root: &Dir,
        relative: &str,
        depth: usize,
        entries: &mut Vec<Entry>,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        guard()?;
        if depth > MAX_DEPTH {
            return Err("源目录层数超出可核对范围".into());
        }
        directory_current(path, root)?;
        let handle = root
            .try_clone()
            .map_err(|_| "源目录无法核对")?
            .into_std_file();
        let snapshot = Entry::from_handle(relative, &handle, None)?;
        entries.push(snapshot.clone());
        let mut names = Vec::new();
        for item in root.entries().map_err(|_| "源目录无法读取")? {
            let name = item.map_err(|_| "源目录无法读取")?.file_name();
            let name = name.into_string().map_err(|_| "资料文件名称格式无效")?;
            if !protected_name(&name) {
                return Err("源清单包含受保护路径，未建立上传清单".into());
            }
            names.push(name);
        }
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        for name in names {
            let full = path.join(&name);
            let key = if relative.is_empty() {
                name.clone()
            } else {
                format!("{relative}/{name}")
            };
            let meta = root
                .symlink_metadata(&name)
                .map_err(|_| "源资料目录发生变化")?;
            if meta.is_dir() {
                let folder = root
                    .open_dir_nofollow(&name)
                    .map_err(|_| "源目录不能经过链接")?;
                visit(&full, &folder, &key, depth + 1, entries, guard)?;
            } else if meta.is_file() {
                let item = Source::open_for(
                    root.try_clone().map_err(|_| "源目录不可读取")?,
                    name,
                    full,
                    true,
                )?;
                entries.push(Entry::from_handle(
                    &key,
                    &item.file,
                    Some(item.md5.clone()),
                )?);
                guard()?;
            } else {
                return Err("源清单包含链接或特殊文件".into());
            }
        }
        if Entry::from_handle(relative, &handle, None)? != snapshot {
            return Err("源目录在扫描时发生变化".into());
        }
        Ok(())
    }
    let mut entries = Vec::new();
    visit(source, root, "", 0, &mut entries, guard)?;
    Ok(entries)
}

fn token(backend: &Backend) -> Result<String, String> {
    #[cfg(test)]
    if backend.directory_upload_fixture.lock().map_err(|_| "隔离网盘不可用")?.is_some() {
        return Ok("isolated-directory-fixture".into());
    }
    let (_, vault) = read_settings_root(&backend.engine.app_data)?;
    let vault = vault
        .map_err(|_| "原目录上传授权目录不可核对")?
        .ok_or("请配置百度网盘资料授权")?;
    account_slot(&vault, "productMcpToken")?
        .filter(|key| {
            !key.is_empty()
                && key.len() <= 8192
                && !key.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        })
        .ok_or_else(|| "请配置百度网盘资料授权".into())
}
fn still_current(
    app: &Backend,
    cwd: &Path,
    root: &Dir,
    project: &str,
    key: &str,
) -> Result<(), String> {
    if app.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，保留原目录上传记录".into());
    }
    product_scope(app, project, cwd, root)?;
    if token(app)? != key {
        return Err("目录上传授权已变化".into());
    }
    Ok(())
}

fn directory_wire(backend: &Backend, url: &Url, body: Payload<'_>) -> Result<Value, String> {
    #[cfg(test)]
    if let Some(fixture) = backend.directory_upload_fixture.lock().map_err(|_| "隔离网盘不可用")?.as_mut() {
        return fixture.call(url, body);
    }
    wire::send(&backend.engine.app_data, url, body)
}

pub(in crate::backend::products) fn read_account(
    backend: &Backend,
    project: &str,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let credential = token(backend)?;
    let drive = Drive {
        token: &credential,
        wire: |url: &Url, body: Payload<'_>| directory_wire(backend, url, body),
        current: || still_current(backend, &cwd, &root, project, &credential),
    };
    Ok(json!({"projectId":project,"accountId":drive.account()?}))
}

pub(in crate::backend::products) fn action(
    backend: &Arc<Backend>,
    input: Input<'_>,
) -> Result<Value, String> {
    match input {
        Input::Plan {
            project_id,
            source_path,
            remote_directory,
            account_id,
            approved_source_root,
            confirmed,
        } => {
            let (cwd, root) = project_directory(backend, &project_id)?;
            let explicit = (confirmed == Some(true))
                .then_some(approved_source_root.as_deref())
                .flatten();
            let (location, folder) = source_dir(&cwd, &source_path, explicit)?;
            let remote = remote_path(&remote_directory)?.to_owned();
            if !valid_id(&account_id)
                || read_account(backend, &project_id)?["accountId"] != account_id
            {
                return Err("目标账号与原网盘授权不一致".into());
            }
            let scope = || product_scope(backend, &project_id, &cwd, &root);
            let entries = scan(&location, &folder, &scope)?;
            scope()?;
            let mut batch = Batch {
                id: Uuid::new_v4().simple().to_string(),
                project_id,
                source: location,
                remote,
                account_id,
                entries,
                manifest_sha256: String::new(),
                status: BatchStatus::Planned,
                results: BTreeMap::new(),
                error: None,
                registration: Some(cwd),
            };
            batch.manifest_sha256 = batch.digest()?;
            let journal = Journal::open(&backend.engine.app_data)?;
            if let Some(existing) = journal.matching_batch(&batch)? {
                return Ok(existing.view(existing.status, None));
            }
            journal.save(&batch)?;
            Ok(batch.view(batch.status, None))
        }
        Input::Status {
            project_id,
            batch_id,
        } => {
            let (cwd, _) = project_directory(backend, &project_id)?;
            let journal = Journal::open(&backend.engine.app_data)?;
            let batch = load_checked(&journal, &project_id, &cwd, &batch_id)?;
            let active = backend
                .product_upload_targets
                .lock()
                .map_err(|_| "目录上传状态不可读取")?
                .get(&batch.remote)
                .and_then(Option::as_deref)
                == Some(batch.id.as_str());
            Ok(batch.current_view(active))
        }
        Input::Run {
            project_id,
            batch_id,
            manifest_sha256,
            confirmed,
        } => {
            if !confirmed {
                return Err("请确认原账号、源目录和目标路径后执行".into());
            }
            run(backend, &project_id, &batch_id, &manifest_sha256, false, None)
        }
        Input::Recover {
            project_id,
            batch_id,
            manifest_sha256,
        } => run(backend, &project_id, &batch_id, &manifest_sha256, true, None),
        Input::ChatFile(upload) => upload_chat_file(backend, upload),
    }
}

pub(in crate::backend::products) fn list(
    backend: &Backend, project: &str, source: Option<&str>, remote: Option<&str>, account: Option<&str>,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let journal = Journal::open(&backend.engine.app_data)?;
    let source = source.filter(|value| !value.is_empty()).map(|value| cwd.join(value));
    let remote = remote.map(remote_path).transpose()?;
    if account.is_some_and(|value| !valid_id(value)) {
        return Err("网盘账号编号无效".into());
    }
    let targets = backend.product_upload_targets.lock().map_err(|_| "目录上传状态不可读取")?.clone();
    let mut items = Vec::new();
    let mut total = 0;
    for key in journal.recent_keys()? {
        let batch = journal.load(&key)?;
        if batch.project_id != project || batch.registration.as_deref().is_some_and(|saved| saved != cwd) {
            continue;
        }
        if batch.status == BatchStatus::Complete
            || source.as_ref().is_some_and(|path| path != &batch.source)
            || remote.is_some_and(|value| value != batch.remote)
            || account.is_some_and(|value| value != batch.account_id)
        {
            continue;
        }
        total += 1;
        if items.len() < 20 {
            let active = targets.get(&batch.remote).and_then(Option::as_deref) == Some(batch.id.as_str());
            let mut view = batch.current_view(active);
            view.as_object_mut().expect("batch view").remove("results");
            items.push(view);
        }
    }
    product_scope(backend, project, &cwd, &root)?;
    Ok(json!({"batches":items,"total":total}))
}

pub(in crate::backend::products) fn active_batches(
    backend: &Backend, project: &str,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let journal = Journal::open(&backend.engine.app_data)?;
    let targets = backend.product_upload_targets.lock().map_err(|_| "目录上传状态不可读取")?.clone();
    let mut items = Vec::new();
    for key in journal.recent_keys()? {
        let Ok(batch) = journal.load(&key) else { continue };
        if batch.project_id != project || batch.registration.as_deref().is_some_and(|saved| saved != cwd) {
            continue;
        }
        if !matches!(batch.status, BatchStatus::Running | BatchStatus::NeedsReconcile) {
            continue;
        }
        let active = targets.get(&batch.remote).and_then(Option::as_deref) == Some(batch.id.as_str());
        items.push(batch.current_view(active));
        if items.len() >= 5 {
            break;
        }
    }
    product_scope(backend, project, &cwd, &root)?;
    Ok(json!({ "batches": items }))
}

pub(in crate::backend::products) fn remember_preview(
    backend: &Backend, thread: &str, turn: &str, project: &str, batch: &Value,
) -> Result<(), String> {
    if batch["status"] == "planned" && batch["active"] != true {
        backend.product_upload_drafts.remember_directory(thread, turn, project,
            batch["batchId"].as_str().ok_or("目录清单编号无效")?,
            batch["manifestSha256"].as_str().ok_or("目录清单摘要无效")?)?;
    }
    Ok(())
}

pub(in crate::backend::products) fn chat_preview(
    backend: &Arc<Backend>, thread: &str, turn: &str,
) -> Result<Value, String> {
    let Some(preview) = backend.product_upload_drafts.directory(thread, turn)? else {
        return Ok(Value::Null);
    };
    if !preview.accepted && !latest_completed(backend, thread, turn)? {
        return Ok(Value::Null);
    }
    preview_status(backend, preview)
}

fn preview_status(backend: &Arc<Backend>, preview: DirectoryDraft) -> Result<Value, String> {
    let mut view = action(backend, Input::Status { project_id: preview.project, batch_id: preview.batch })?;
    view["confirmationAccepted"] = preview.accepted.into();
    Ok(view)
}

fn latest_completed(backend: &Backend, thread: &str, turn: &str) -> Result<bool, String> {
    let server = backend.engine.server()?;
    let latest = crate::conversations::sending::latest_turn(&server, thread)?;
    Ok(latest["id"] == turn && latest["status"] == "completed" && server.owned_turn(thread).is_none())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::products) struct PreviewConfirmation {
    batch_id: String,
    manifest_sha256: String,
    confirmed: bool,
}

pub(in crate::backend::products) fn confirm_preview(
    backend: &Arc<Backend>, thread: &str, turn: &str, input: PreviewConfirmation,
) -> Result<Value, String> {
    let original = backend.product_upload_drafts.directory(thread, turn)?
        .filter(|preview| input.confirmed && preview.batch == input.batch_id && preview.manifest == input.manifest_sha256)
        .ok_or("原会话的上传确认已失效")?;
    if !latest_completed(backend, thread, turn)? {
        return Err("会话已进入新的回合，请重新核对上传清单".into());
    }
    if original.accepted {
        return preview_status(backend, original);
    }
    run(backend, &original.project, &original.batch, &original.manifest, false, Some(&original))
}

pub(in crate::backend::products) fn dismiss_preview(
    backend: &Backend, thread: &str, turn: &str,
) -> Result<Value, String> {
    backend.product_upload_drafts.dismiss_directory(thread, turn)?;
    Ok(Value::Null)
}

fn upload_chat_file(backend: &Backend, upload: AuthorizedChatFile<'_>) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, upload.project_id)?;
    let requested = cwd.join(upload.source_path);
    let file_name = requested.file_name()
        .and_then(|name| name.to_str().filter(|name| protected_name(name)))
        .ok_or("源文件名无效或受保护")?;
    let parent = requested.parent().and_then(Path::to_str).ok_or("源文件路径无效")?;
    let directory = remote_path(upload.remote_directory)?;
    if !valid_id(upload.account_id) {
        return Err("请指定有效的网盘账号".into());
    }
    let target = format!("{}/{file_name}", directory.trim_end_matches('/'));
    let _lease = claim_named(backend, &target, None)?;
    let app = &backend.engine.app_data;
    let journal = Journal::open(app)?;
    journal.check_overlaps(&target, upload.account_id, None)?;
    let credential = token(backend)?;
    let (source_path, source_directory) = source_dir(&cwd, parent, None)?;
    let source = Source::open(source_directory, file_name.into(), source_path.join(file_name))?;
    let store = SingleStore::open(app, &target)?;
    let drive = Drive {
        token: &credential,
        wire: |url: &Url, body: Payload<'_>| directory_wire(backend, url, body),
        current: || {
            (upload.guard)()?;
            still_current(backend, &cwd, &root, upload.project_id, &credential)?;
            journal.current()?;
            store.current()?;
            source.check()
        },
    };
    if drive.account()? != upload.account_id {
        return Err("网盘账号已变化，原上传指令失效".into());
    }
    let receipt = transfer(&drive, &store, &source, upload.project_id, &target, upload.account_id)?;
    serde_json::to_value(receipt).map_err(|_| "上传回执无法显示".into())
}

fn load_checked(journal: &Journal, project: &str, cwd: &Path, key: &str) -> Result<Batch, String> {
    let batch = journal.load(key)?;
    if batch.project_id != project
        || batch
            .registration
            .as_deref()
            .is_some_and(|root| root != cwd)
    {
        return Err("原目录上传批次属于其他商品工作区".into());
    }
    Ok(batch)
}

fn run(
    backend: &Arc<Backend>,
    project: &str,
    key: &str,
    expected: &str,
    read_only: bool,
    preview: Option<&DirectoryDraft>,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let app = &backend.engine.app_data;
    let journal = Journal::open(app)?;
    let original = load_checked(&journal, project, &cwd, key)?;
    let lease = claim_named(backend, &original.remote, Some(key.into()))?;
    let mut batch = load_checked(&journal, project, &cwd, key)?;
    if batch.manifest_sha256 != expected {
        return Err("请确认原目录上传清单".into());
    }
    if batch.status == BatchStatus::Complete && !read_only {
        return Ok(batch.view(batch.status, None));
    }
    if !read_only && batch.status != BatchStatus::Planned {
        return Err("已有执行断点，请先只读回查".into());
    }
    journal.check_overlaps(&batch.remote, &batch.account_id, Some(&batch.id))?;
    let token = token(backend)?;
    let guard = || {
        still_current(backend, &cwd, &root, project, &token)?;
        journal.current()
    };
    let drive = Drive {
        token: &token,
        wire: |url: &Url, body: Payload<'_>| directory_wire(backend, url, body),
        current: guard,
    };
    if drive.account()? != batch.account_id {
        return Err("原目录上传账号已变化".into());
    }
    let local = if read_only {
        None
    } else {
        let source = batch.source.to_str().ok_or("原源目录无效")?;
        let (path, folder) = source_dir(&cwd, source, batch.registration.as_ref().map(|_| source))?;
        if scan(&path, &folder, &guard)? != batch.entries {
            return Err("源目录内容或文件身份已变化，原清单失效".into());
        }
        Some((path, folder))
    };
    guard()?;
    batch.error = None;
    if !read_only {
        batch.status = BatchStatus::Running;
        if let Some(preview) = preview {
            let _session = backend.native_mutation.lock().map_err(|_| "会话操作暂不可用")?;
            if !latest_completed(backend, &preview.thread, &preview.turn)? {
                return Err("会话已进入新的回合，请重新核对上传清单".into());
            }
            backend.product_upload_drafts.accept_directory(preview, &|| journal.save(&batch))?;
        } else {
            journal.save(&batch)?;
        }
    }
    let mut initial = batch.view(batch.status, None);
    initial["active"] = true.into();
    let backend = Arc::clone(backend);
    let project = project.to_owned();
    std::thread::Builder::new()
        .name("workbench-directory-upload".into())
        .spawn(move || {
            let _lease = lease;
            let app = &backend.engine.app_data;
            let drive = Drive {
                token: &token,
                wire: |url: &Url, body: Payload<'_>| directory_wire(&backend, url, body),
                current: || {
                    still_current(&backend, &cwd, &root, &project, &token)?;
                    journal.current()
                },
            };
            let source = local
                .as_ref()
                .map(|(path, folder)| (path.as_path(), folder));
            if let Err(error) = process(app, &drive, &journal, source, &mut batch) {
                batch.status = BatchStatus::NeedsReconcile;
                batch.error = Some(json!({"code":"DIRECTORY_UPLOAD_UNCONFIRMED","message":error}));
                if journal.save(&batch).is_err() {
                    eprintln!("目录上传回执未能持久化，保留上一次批次状态");
                }
            }
        })
        .map_err(|_| "无法启动批次，请回查原状态")?;
    Ok(initial)
}

fn process<F, G>(
    app: &Path,
    drive: &Drive<'_, F, G>,
    journal: &Journal,
    local: Option<(&Path, &Dir)>,
    batch: &mut Batch,
) -> Result<(), String>
where
    F: Fn(&Url, Payload<'_>) -> Result<Value, String>,
    G: Fn() -> Result<(), String>,
{
    let mut pending_files = 0;
    for index in 0..batch.entries.len() {
        let entry = batch.entries[index].clone();
        if drive.account()? != batch.account_id {
            return Err("原目录上传账号已变化".into());
        }
        let target = batch.target(&entry.relative);
        if target == "/" && entry.directory {
            item(batch, &entry.relative, target, ItemStatus::Verified, None);
            journal.save(batch)?;
            continue;
        }
        let found = drive.lookup(&target)?;
        if let Some(found) = found {
            let prior = batch.results.get(&entry.relative);
            let receipt_id = if !entry.directory
                && prior.is_some_and(|row| row.status != ItemStatus::Conflict)
            {
                acknowledged_file(app, batch, &entry, &target)?
            } else {
                None
            };
            if let Some(id) = remote_identity(&found, &entry, &target, receipt_id.as_deref()) {
                if batch
                    .results
                    .get(&entry.relative)
                    .and_then(|row| row.fs_id.as_ref())
                    .is_some_and(|previous| previous != &id)
                {
                    return Err("原网盘对象编号有变化，请核对".into());
                }
                item(
                    batch,
                    &entry.relative,
                    target,
                    ItemStatus::Verified,
                    Some(id),
                );
                journal.save(batch)?;
                continue;
            }
            if let Some(prior) = prior {
                if observed_file(&found, &entry)
                    && matches!(prior.status, ItemStatus::Attempted | ItemStatus::Unknown)
                {
                    pending_files += 1;
                    continue;
                }
                if prior.status != ItemStatus::Conflict {
                    return Err("已找到原目标文件，但网盘信息不足或与原回执不一致，请核对原文件".into());
                }
            }
            item(batch, &entry.relative, target, ItemStatus::Conflict, None);
            return Err("目标有同名的其他对象，请核对原目录".into());
        }
        if let Some(result) = batch.results.get(&entry.relative) {
            if result.status != ItemStatus::Conflict {
                return Err("原目录提交结果待核对，保留原断点".into());
            }
            batch.results.remove(&entry.relative);
        }
        let Some((source, folder)) = local else {
            batch.status = BatchStatus::Planned;
            journal.save(batch)?;
            return Ok(());
        };
        let local = if entry.directory {
            None
        } else {
            let parts = entry.relative.split('/').collect::<Vec<_>>();
            let (name, parents) = parts.split_last().ok_or("目录文件名无效")?;
            let mut parent = folder.try_clone().map_err(|_| "原目录文件不可读取")?;
            for component in parents {
                parent = parent
                    .open_dir_nofollow(component)
                    .map_err(|_| "原源目录已变化")?;
            }
            let current =
                Source::open_for(parent, (*name).into(), source.join(&entry.relative), true)?;
            if Entry::from_handle(&entry.relative, &current.file, Some(current.md5.clone()))?
                != entry
            {
                return Err("源文件在执行前已发生变化".into());
            }
            Some(current)
        };
        item(
            batch,
            &entry.relative,
            target.clone(),
            ItemStatus::Attempted,
            None,
        );
        journal.save(batch)?;
        let original = if let Some(local) = local {
            let store = SingleStore::open(app, &target)?;
            let result = transfer(
                drive,
                &store,
                &local,
                &batch.project_id,
                &target,
                &batch.account_id,
            );
            result.ok().and_then(|receipt| {
                acknowledged_id(&receipt, batch, &entry, &target).map(str::to_owned)
            })
        } else {
            let fields = [
                ("path".into(), target.clone()),
                ("isdir".into(), "1".into()),
                ("size".into(), "0".into()),
                ("rtype".into(), "0".into()),
            ];
            drive
                .call(FILE_API, &[("method", "create")], Payload::Form(&fields))
                .ok()
                .as_ref()
                .filter(|row| row["path"] == target)
                .and_then(|row| id(&row["fs_id"]))
        };
        let found = drive.lookup(&target).ok().flatten();
        let verified = found.as_ref()
            .and_then(|current| remote_identity(current, &entry, &target, original.as_deref()))
            .filter(|actual| original.as_ref().is_none_or(|id| id == actual));
        if let Some(id) = verified {
            item(
                batch,
                &entry.relative,
                target,
                ItemStatus::Verified,
                Some(id),
            );
            journal.save(batch)?;
        } else {
            item(
                batch,
                &entry.relative,
                target,
                ItemStatus::Unknown,
                original,
            );
            if found.as_ref().is_some_and(|row| observed_file(row, &entry)) {
                journal.save(batch)?;
                pending_files += 1;
                continue;
            }
            return Err("目录上传步骤结果待核对，请回查同一批次".into());
        }
    }
    if pending_files > 0 {
        return Err(format!("有 {pending_files} 个网盘文件仍待核对内容，其余文件已核对"));
    }
    batch.status = BatchStatus::Complete;
    journal.save(batch)
}

fn observed_file(raw: &Value, entry: &Entry) -> bool {
    !entry.directory
        && (raw["isdir"].is_null() || number(&raw["isdir"]) == Some(0))
        && number(&raw["size"]) == Some(entry.size)
        && id(&raw["fs_id"]).or_else(|| id(&raw["fsid"])).is_some()
}

#[cfg(test)]
pub(in crate::backend) struct DirectoryFixture {
    existing: Value,
    missing: Value,
    uploaded: bool,
}

#[cfg(test)]
impl DirectoryFixture {
    fn call(&mut self, url: &Url, body: Payload<'_>) -> Result<Value, String> {
        let query: BTreeMap<_, _> = url.query_pairs().collect();
        match query.get("method").map(|value| value.as_ref()) {
            Some("uinfo") => Ok(json!({"uk":1234})),
            Some("list") if query["dir"] == "/apps/testing" =>
                Ok(json!({"list":[{"path":"/apps/testing/resume","isdir":1,"fs_id":1}]})),
            Some("list") if query["dir"] == "/apps/testing/resume" => {
                let mut rows = vec![self.existing.clone()];
                if self.uploaded { rows.push(self.missing.clone()); }
                Ok(json!({"list":rows}))
            }
            Some("precreate") if !self.uploaded && matches!(body, Payload::Form(fields)
                if fields.iter().any(|(key, value)| key == "path" && self.missing["path"] == *value)) => {
                self.uploaded = true;
                Ok(json!({"return_type":2,"fs_id":3}))
            }
            _ => Err("隔离网盘收到非预期操作".into()),
        }
    }
}

#[cfg(test)]
pub(in crate::backend) fn seed_directory_fixture(backend: &Backend, project: &str) -> Result<Value, String> {
    let (cwd, _) = project_directory(backend, project)?;
    let source = cwd.join("resume-fixture");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("existing.txt"), "saved").unwrap();
    std::fs::write(source.join("resume.txt"), "remaining").unwrap();
    let entries = scan(&source, &ambient(&source)?, &|| Ok(()))?;
    let mut batch = Batch {
        id: "a".repeat(32), project_id: project.into(), source: source.clone(), registration: Some(cwd),
        remote: "/apps/testing/resume".into(), account_id: "1234".into(),
        entries, manifest_sha256: String::new(), status: BatchStatus::NeedsReconcile,
        results: BTreeMap::new(), error: None,
    };
    let saved = |name: &str, fs_id: u32| {
        let entry = batch.entries.iter().find(|entry| entry.relative == name).unwrap();
        json!({"path":batch.target(name),"size":entry.size,"md5":entry.md5,"isdir":0,"fs_id":fs_id})
    };
    *backend.directory_upload_fixture.lock().unwrap() = Some(DirectoryFixture {
        existing: saved("existing.txt", 2), missing: saved("resume.txt", 3), uploaded: false,
    });
    let existing_path = batch.target("existing.txt");
    item(&mut batch, "existing.txt", existing_path, ItemStatus::Verified, Some("2".into()));
    batch.manifest_sha256 = batch.digest()?;
    Journal::open(&backend.engine.app_data)?.save(&batch)?;
    Ok(batch.view(batch.status, None))
}

fn item(batch: &mut Batch, key: &str, path: String, status: ItemStatus, fs_id: Option<String>) {
    batch.results.insert(
        key.into(),
        Item {
            status,
            path,
            fs_id,
        },
    );
}
fn acknowledged_file(app: &Path, batch: &Batch, entry: &Entry, target: &str) -> Result<Option<String>, String> {
    let store = SingleStore::open(app, target)?;
    Ok(store.load(target)?.as_ref()
        .and_then(|receipt| acknowledged_id(receipt, batch, entry, target))
        .map(str::to_owned))
}

fn acknowledged_id<'a>(receipt: &'a super::Receipt, batch: &Batch, entry: &Entry, target: &str) -> Option<&'a str> {
    let md5 = entry.md5.as_deref()?;
    let source = batch.source.join(&entry.relative);
    let key = format!("{:x}", Sha256::digest(json!([batch.project_id, source, target, md5]).to_string()));
    (matches!(receipt.status, UploadStatus::Uploaded | UploadStatus::Unknown)
        && receipt.key == key
        && receipt.account_id.as_deref() == Some(batch.account_id.as_str())
        && receipt.remote_path == target
        && receipt.size == entry.size
        && receipt.md5 == md5)
        .then_some(receipt.fs_id.as_deref())
        .flatten()
}

fn remote_identity(raw: &Value, entry: &Entry, target: &str, acknowledged_id: Option<&str>) -> Option<String> {
    if raw["path"] != target {
        return None;
    }
    let id = id(&raw["fs_id"]).or_else(|| id(&raw["fsid"]))?;
    let kind = number(&raw["isdir"]);
    if entry.directory {
        return (kind == Some(1)).then_some(id);
    }
    if number(&raw["size"]) != Some(entry.size)
        || (!raw["isdir"].is_null() && kind != Some(0))
    {
        return None;
    }
    let acknowledged = acknowledged_id == Some(id.as_str());
    match raw["md5"].as_str().filter(|md5| !md5.is_empty()) {
        Some(md5) if entry.md5.as_deref().is_some_and(|expected| md5.eq_ignore_ascii_case(expected))
            && (kind == Some(0) || acknowledged) => Some(id),
        None if raw["md5"].is_null() || raw["md5"] == "" => acknowledged.then_some(id),
        _ => None,
    }
}

#[cfg(test)]
#[test]
fn product_directory_manifest_keeps_fractional_timestamps() {
    let temp = tempfile::tempdir().unwrap();
    let app = dunce::canonicalize(temp.path()).unwrap();
    let mtime_ms = Number::from_f64(f64::from_bits(0x427a1f0ff32f8006)).unwrap();
    let mut batch = Batch {
        id: "a".repeat(32),
        project_id: "project".into(),
        source: app.join("source"),
        remote: "/apps/shop/资料".into(),
        account_id: "1234".into(),
        entries: vec![Entry {
            relative: String::new(),
            directory: true,
            size: 0,
            dev: 1,
            ino: 2,
            mtime_ms: mtime_ms.clone(),
            md5: None,
        }],
        manifest_sha256: String::new(),
        status: BatchStatus::Planned,
        results: BTreeMap::new(),
        error: None,
        registration: None,
    };
    batch.manifest_sha256 = batch.digest().unwrap();
    let journal = Journal::open(&app).unwrap();
    journal.save(&batch).unwrap();
    let original = journal.load(&batch.id).unwrap();
    assert_eq!(original.entries[0].mtime_ms, mtime_ms);
    assert_eq!(original.digest().unwrap(), batch.manifest_sha256);
}

#[cfg(test)]
#[test]
fn directory_lookup_prioritizes_recent_activity_before_the_limit() {
    let temp = tempfile::tempdir().unwrap();
    let app = dunce::canonicalize(temp.path()).unwrap();
    let journal = Journal::open(&app).unwrap();
    for index in 0..22 {
        let key = format!("{:032x}", index);
        let file = std::fs::File::create(journal.path.join(format!("{key}.json"))).unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(UNIX_EPOCH + std::time::Duration::from_secs(index + 1))).unwrap();
    }
    let keys = journal.recent_keys().unwrap();
    assert_eq!(keys[0], format!("{:032x}", 21));
    assert!(!keys[..20].contains(&"0".repeat(32)));
}

#[cfg(test)]
#[test]
fn product_directory_upload_recovers_unknown_without_remote_writes() {
    use std::{
        cell::{Cell, RefCell},
        fs,
    };
    let temp = tempfile::tempdir().unwrap();
    let app = dunce::canonicalize(temp.path()).unwrap();
    let source = app.join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("sample.txt"), "sample").unwrap();
    let folder = ambient(&source).unwrap();
    let entries = scan(&source, &folder, &|| Ok(())).unwrap();
    let md5 = entries[1].md5.clone();
    let mut batch = Batch {
        id: "a".repeat(32),
        project_id: "project".into(),
        source: source.clone(),
        remote: "/apps/shop/资料".into(),
        account_id: "1234".into(),
        entries,
        manifest_sha256: String::new(),
        status: BatchStatus::Running,
        results: BTreeMap::new(),
        error: None,
        registration: Some(source.clone()),
    };
    batch.manifest_sha256 = batch.digest().unwrap();
    let journal = Journal::open(&app).unwrap();
    journal.save(&batch).unwrap();
    assert_eq!(journal.load(&batch.id).unwrap().entries, batch.entries);
    let created = Cell::new(false);
    let file_present = Cell::new(false);
    let omit_md5 = Cell::new(false);
    let followup_present = Cell::new(false);
    let writes = RefCell::new(Vec::new());
    let drive = Drive {
        token: "isolated",
        current: || Ok(()),
        wire: |url: &Url, body: Payload<'_>| {
            let q = url.query_pairs().collect::<BTreeMap<_, _>>();
            match q["method"].as_ref() {
                "uinfo" => Ok(json!({"uk":1234})),
                "list" if q["dir"] == "/apps/shop" => Ok(json!({"list":if created.get(){
                json!([{"path":"/apps/shop/资料","isdir":1,"fs_id":1}])
            }else{json!([])}})),
                "list" => {
                    let mut rows = Vec::new();
                    if file_present.get() {
                        rows.push(json!({"path":"/apps/shop/资料/sample.txt","isdir":0,"size":6,
                            "md5":if omit_md5.get() {None} else {md5.as_deref()}, "fs_id":2}));
                    }
                    if followup_present.get() {
                        rows.push(json!({"path":"/apps/shop/资料/second.txt","isdir":0,"size":6,
                            "md5":md5,"fs_id":3}));
                    }
                    Ok(json!({"list":rows}))
                }
                "create" => {
                    assert!(
                        matches!(body,Payload::Form(fields) if fields.contains(&("isdir".into(),"1".into())))
                    );
                    writes.borrow_mut().push("mkdir");
                    created.set(true);
                    Ok(json!({"path":"/apps/shop/资料","fs_id":1}))
                }
                "precreate" => {
                    writes.borrow_mut().push("precreate");
                    if matches!(body, Payload::Form(fields) if fields.contains(&("path".into(), "/apps/shop/资料/second.txt".into()))) {
                        followup_present.set(true);
                        return Ok(json!({"return_type":2,"fs_id":3}));
                    }
                    Err(fail())
                }
                _ => panic!("unexpected request"),
            }
        },
    };
    assert!(process(&app, &drive, &journal, Some((&source, &folder)), &mut batch).is_err());
    assert_eq!(&*writes.borrow(), &["mkdir", "precreate"]);
    assert!(batch.verified(""));
    assert!(process(&app, &drive, &journal, None, &mut batch).is_err());
    fs::rename(source.join("sample.txt"), app.join("moved.txt")).unwrap();
    file_present.set(true);
    process(&app, &drive, &journal, None, &mut batch).unwrap();
    assert_eq!(batch.status, BatchStatus::Complete);
    assert!(batch.verified("sample.txt"));
    assert_eq!(&*writes.borrow(), &["mkdir", "precreate"]);
    file_present.set(false);
    item(
        &mut batch,
        "sample.txt",
        "/apps/shop/资料/sample.txt".into(),
        ItemStatus::Conflict,
        None,
    );
    batch.status = BatchStatus::NeedsReconcile;
    process(&app, &drive, &journal, None, &mut batch).unwrap();
    assert_eq!(batch.status, BatchStatus::Planned);
    assert!(!batch.results.contains_key("sample.txt"));
    assert_eq!(&*writes.borrow(), &["mkdir", "precreate"]);
    assert!(paths_overlap("/apps/shop", "/apps/shop/资料"));
    assert!(!paths_overlap("/apps/shop", "/apps/shop-east"));

    let target = batch.target("sample.txt");
    let entry = &batch.entries[1];
    let remote = json!({"path":target,"size":6,"fs_id":2});
    assert_eq!(remote_identity(&remote, entry, &target, None), None);
    assert_eq!(remote_identity(&remote, entry, &target, Some("3")), None);
    let mut conflicting = remote.clone();
    conflicting["md5"] = "different".into();
    assert_eq!(remote_identity(&conflicting, entry, &target, Some("2")), None);
    let receipt = super::Receipt {
        key: format!("{:x}", Sha256::digest(
            json!([batch.project_id, source.join("sample.txt"), target, md5]).to_string()
        )),
        status: UploadStatus::Unknown,
        remote_path: target.clone(),
        size: 6,
        md5: md5.clone().unwrap(),
        fs_id: Some("2".into()),
        account_id: Some("1234".into()),
    };
    let store = SingleStore::open(&app, &target).unwrap();
    store.save(&receipt).unwrap();
    let acknowledged = acknowledged_file(&app, &batch, entry, &target).unwrap();
    assert_eq!(remote_identity(&remote, entry, &target, acknowledged.as_deref()), Some("2".into()));
    let mut other_account = receipt;
    other_account.account_id = Some("5678".into());
    assert_eq!(acknowledged_id(&other_account, &batch, entry, &target), None);
    assert_eq!(journal.matching_batch(&batch).unwrap().unwrap().id, batch.id);
    file_present.set(true);
    omit_md5.set(true);
    item(&mut batch, "sample.txt", target, ItemStatus::Unknown, None);
    batch.status = BatchStatus::NeedsReconcile;
    process(&app, &drive, &journal, None, &mut batch).unwrap();
    assert_eq!(batch.status, BatchStatus::Complete);
    assert!(batch.verified("sample.txt"));
    assert_eq!(&*writes.borrow(), &["mkdir", "precreate"]);

    fs::rename(app.join("moved.txt"), source.join("sample.txt")).unwrap();
    fs::write(source.join("second.txt"), "sample").unwrap();
    batch.entries = scan(&source, &folder, &|| Ok(())).unwrap();
    batch.manifest_sha256 = batch.digest().unwrap();
    store.save(&other_account).unwrap();
    let target = batch.target("sample.txt");
    item(&mut batch, "sample.txt", target, ItemStatus::Unknown, None);
    batch.status = BatchStatus::NeedsReconcile;
    process(&app, &drive, &journal, None, &mut batch).unwrap();
    assert_eq!(batch.status, BatchStatus::Planned);
    assert_eq!(&*writes.borrow(), &["mkdir", "precreate"]);
    let error = process(&app, &drive, &journal, Some((&source, &folder)), &mut batch).unwrap_err();
    assert!(error.contains("1 个网盘文件仍待核对"));
    assert_eq!(batch.results["sample.txt"].status, ItemStatus::Unknown);
    assert!(batch.verified("second.txt"));
    assert_eq!(&*writes.borrow(), &["mkdir", "precreate", "precreate"]);
}
