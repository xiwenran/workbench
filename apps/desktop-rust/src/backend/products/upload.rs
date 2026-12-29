#[cfg(feature = "desktop")]
use super::{
    ambient, directory_current, ensure_dir, metadata, product_scope, project_directory,
    read_limited, source_parent, Backend,
};
#[cfg(not(feature = "desktop"))]
use super::{ambient, directory_current, ensure_dir, metadata, read_limited};
use crate::{
    backend::publishing::{account_slot, private_new_file, read_settings_root},
    file_identity::{identify, Identity},
};
use cap_std::fs::Dir;
use md5::Md5;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(feature = "desktop")]
use std::sync::atomic::Ordering;
use std::{
    collections::HashSet,
    fs::File,
    io::{ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};
use url::Url;

pub(crate) mod cli;
#[cfg(feature = "desktop")]
mod directory;
#[cfg(feature = "desktop")]
mod draft;
mod wire;
#[cfg(feature = "desktop")]
pub(super) use directory::{action as directory_action, read_account as directory_account};
#[cfg(feature = "desktop")]
#[allow(unused_imports)]
pub(super) use directory::list as directory_batches;
#[cfg(all(test, feature = "desktop"))]
pub(in crate::backend) use directory::{seed_directory_fixture, DirectoryFixture};
#[cfg(feature = "desktop")]
pub(in crate::backend) use draft::Board;
#[cfg(feature = "desktop")]
pub(super) use draft::{approve, list as drafts};
use wire::Payload;

const CHUNK: u64 = 4 * 1024 * 1024;
const FILE_LIMIT: u64 = 4 * 1024 * 1024 * 1024;
const FILE_API: &str = "https://pan.baidu.com/rest/2.0/xpan/file";
const ACCOUNT_API: &str = "https://pan.baidu.com/rest/2.0/xpan/nas";
const LOCATE_API: &str = "https://d.pcs.baidu.com/rest/2.0/pcs/file";
const LOOKUP_PAGE: usize = 1000;

type UploadError = String;
fn fail() -> UploadError {
    "百度网盘上传请求未通过核验，请检查配置或回查结果".into()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    project_id: String,
    source_path: String,
    remote_directory: String,
    expected_account_id: String,
    confirmed: bool,
    mode: Option<String>,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Preparing,
    Submitting,
    Unknown,
    Uploaded,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    key: String,
    status: Status,
    remote_path: String,
    size: u64,
    md5: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fs_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_id: Option<String>,
}

impl Receipt {
    fn can_retry_missing(&self, key: &str, account: &str) -> bool {
        self.key == key
            && self.account_id.as_deref() == Some(account)
            && self.status != Status::Uploaded
            && self.fs_id.is_none()
    }
}

#[cfg(feature = "desktop")]
pub(super) fn account(backend: &Backend, project: &str) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let app = &backend.engine.app_data;
    let token = credential(app)?;
    let guard = || current(backend, project, &cwd, &root, &token);
    let drive = Drive {
        token: &token,
        wire: |url: &Url, body: Payload<'_>| wire::send(app, url, body),
        current: guard,
    };
    let id = drive.account()?;
    current(backend, project, &cwd, &root, &token)?;
    Ok(json!({"projectId":project,"accountId":id}))
}

#[cfg(feature = "desktop")]
pub(super) fn upload(backend: &Backend, input: Input) -> Result<Value, String> {
    if !input.confirmed
        || input.mode.as_deref().is_some_and(|mode| mode != "single")
        || !valid_id(&input.expected_account_id)
    {
        return Err("须确认原网盘账号、项目文件和单文件目标目录".into());
    }
    let (cwd, root) = project_directory(backend, &input.project_id)?;
    let directory = valid_remote(&input.remote_directory)?;
    let (parent, name, source_path) = source_parent(&cwd, &root, &input.source_path)?;
    if !valid_name(&name) {
        return Err("项目文件名不适用于网盘".into());
    }
    let remote = format!("{directory}/{name}");
    let _lease = claim(backend, &remote)?;
    let source = Source::open(parent, name, source_path)?;
    execute(
        backend,
        &input.project_id,
        &cwd,
        &root,
        &source,
        &remote,
        &input.expected_account_id,
    )
}

#[cfg(feature = "desktop")]
fn execute(
    backend: &Backend,
    project: &str,
    cwd: &Path,
    root: &Dir,
    source: &Source,
    remote: &str,
    expected: &str,
) -> Result<Value, String> {
    let app = &backend.engine.app_data;
    let token = credential(app)?;
    let guard = || current(backend, project, cwd, root, &token);
    guard()?;
    let store = Store::open(app, remote)?;
    let current = || {
        guard()?;
        store.current()?;
        source.check()
    };
    let drive = Drive {
        token: &token,
        wire: |url: &Url, body: Payload<'_>| wire::send(app, url, body),
        current,
    };
    if drive.account()? != expected {
        return Err("上传凭据的网盘账号已变化，请重新核对".into());
    }
    let receipt = transfer(&drive, &store, source, project, remote, expected, false)?;
    (drive.current)()?;
    serde_json::to_value(receipt).map_err(|_| "上传回执无法显示".into())
}

fn credential(app: &Path) -> Result<String, String> {
    let (_, vault) = read_settings_root(app)?;
    let vault = vault
        .map_err(|_| "上传凭据目录无法核对")?
        .ok_or("请先配置独立的百度网盘上传凭据")?;
    account_slot(&vault, "productBaiduAccessToken")
        .map_err(|_| "上传凭据无法核对")?
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 8192
                && !value
                    .chars()
                    .any(|ch| ch.is_whitespace() || ch.is_control())
        })
        .ok_or_else(|| "请先配置独立的百度网盘上传凭据".into())
}

#[cfg(feature = "desktop")]
fn current(
    backend: &Backend,
    project: &str,
    cwd: &Path,
    root: &Dir,
    token: &str,
) -> Result<(), String> {
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，上传已停止".into());
    }
    product_scope(backend, project, cwd, root)?;
    if credential(&backend.engine.app_data)? != token {
        return Err("原网盘上传授权已变化".into());
    }
    Ok(())
}

fn paths_overlap(first: &str, second: &str) -> bool {
    first == second
        || first == "/"
        || second == "/"
        || first
            .strip_prefix(second)
            .is_some_and(|tail| tail.starts_with('/'))
        || second
            .strip_prefix(first)
            .is_some_and(|tail| tail.starts_with('/'))
}

#[cfg(feature = "desktop")]
fn claim(backend: &Backend, path: &str) -> Result<Lease, String> {
    claim_named(backend, path, None)
}

#[cfg(feature = "desktop")]
fn claim_named(backend: &Backend, path: &str, batch: Option<String>) -> Result<Lease, String> {
    let mut targets = backend
        .product_upload_targets
        .lock()
        .map_err(|_| "商品上传状态暂不可读取")?;
    if targets.keys().any(|target| paths_overlap(target, path)) {
        return Err("原网盘目标正在上传，请等待当前请求".into());
    }
    targets.insert(path.into(), batch);
    Ok(Lease {
        targets: backend.product_upload_targets.clone(),
        path: path.into(),
    })
}
#[cfg(feature = "desktop")]
struct Lease {
    targets: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, Option<String>>>>,
    path: String,
}
#[cfg(feature = "desktop")]
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut active) = self.targets.lock() {
            active.remove(&self.path);
        }
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|ch| ch.is_control() || "\\:*?\"<>|".contains(ch))
}
fn valid_remote(path: &str) -> Result<&str, String> {
    let path = path.trim().trim_end_matches('/');
    let valid = path.len() <= 4096
        && path
            .strip_prefix("/apps/")
            .is_some_and(|parts| parts.split('/').all(valid_name));
    if valid {
        Ok(path)
    } else {
        Err("请选择 /apps/应用名/ 下的完整目标目录".into())
    }
}
fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 25
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.bytes().any(|b| b != b'0')
}
fn id(value: &Value) -> Option<String> {
    value
        .as_u64()
        .filter(|id| *id > 0)
        .map(|id| id.to_string())
        .or_else(|| {
            value
                .as_str()
                .filter(|value| valid_id(value))
                .map(str::to_owned)
        })
}
fn number(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
}
fn hash(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

struct Source {
    parent: Dir,
    name: String,
    path: PathBuf,
    file: File,
    identity: Identity,
    modified: SystemTime,
    size: u64,
    blocks: Vec<String>,
    md5: String,
    allow_empty: bool,
}
impl Source {
    fn open(parent: Dir, name: String, path: PathBuf) -> Result<Self, String> {
        Self::open_for(parent, name, path, false)
    }
    fn open_for(parent: Dir, name: String, path: PathBuf, directory: bool) -> Result<Self, String> {
        let open = if directory {
            super::metadata_between(&parent, &name, 0, u64::MAX)
        } else {
            metadata(&parent, &name, FILE_LIMIT)
        };
        let mut file = open?;
        let stat = file.metadata().map_err(|_| "项目文件状态无法读取")?;
        let identity = identify(&file).map_err(|_| "项目文件身份无法核对")?;
        let size = stat.len();
        let modified = stat.modified().map_err(|_| "项目文件时间无法读取")?;
        let mut full = Md5::new();
        let mut blocks = Vec::new();
        if size == 0 {
            blocks.push(format!("{:x}", Md5::digest([])));
        }
        let mut chunk = vec![0u8; CHUNK.min(size) as usize];
        for start in (0..size).step_by(CHUNK as usize) {
            let bytes = &mut chunk[..CHUNK.min(size - start) as usize];
            file.read_exact(bytes)
                .map_err(|_| "源文件已变化，请重新选择")?;
            full.update(&*bytes);
            blocks.push(format!("{:x}", Md5::digest(bytes)));
        }
        let source = Self {
            parent,
            name,
            path,
            file,
            identity,
            modified,
            size,
            blocks,
            md5: format!("{:x}", full.finalize()),
            allow_empty: directory,
        };
        source.check()?;
        Ok(source)
    }
    fn check(&self) -> Result<(), String> {
        let file = if self.allow_empty {
            super::metadata_between(&self.parent, &self.name, 0, u64::MAX)?
        } else {
            metadata(&self.parent, &self.name, FILE_LIMIT)?
        };
        let unchanged = |file: &File| {
            identify(file).is_ok_and(|id| id == self.identity)
                && file.metadata().is_ok_and(|metadata| {
                    metadata.len() == self.size && metadata.modified().ok() == Some(self.modified)
                })
        };
        if !unchanged(&self.file)
            || !unchanged(&file)
            || !crate::file_identity::open_read_only(&self.path).is_ok_and(|file| unchanged(&file))
        {
            return Err("源文件已变化，请重新选择".into());
        }
        Ok(())
    }
    fn block(&self, index: usize) -> Result<Vec<u8>, String> {
        self.check()?;
        let size = CHUNK.min(self.size - index as u64 * CHUNK);
        let mut output = vec![0; size as usize];
        let mut file = &self.file;
        file.seek(SeekFrom::Start(index as u64 * CHUNK))
            .and_then(|_| file.read_exact(&mut output))
            .map_err(|_| "源文件已变化，请重新选择")?;
        if format!("{:x}", Md5::digest(&output)) != self.blocks[index] {
            return Err("源文件分片已变化".into());
        }
        Ok(output)
    }
}

struct Store {
    path: PathBuf,
    folder: Dir,
    entry: String,
}
impl Store {
    fn open(app: &Path, remote: &str) -> Result<Self, String> {
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let product = ensure_dir(&root, "product-workspace")?;
        let folder = ensure_dir(&product, "uploads")?;
        let store = Self {
            path: app.join("product-workspace/uploads"),
            folder,
            entry: format!("target-{:x}.json", Sha256::digest(remote)),
        };
        store.current()?;
        Ok(store)
    }
    fn current(&self) -> Result<(), String> {
        directory_current(&self.path, &self.folder)
    }
    fn read(&self, name: &str) -> Result<Option<Receipt>, String> {
        match self.folder.symlink_metadata(name) {
            Ok(_) => (),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("原上传回执无法读取".into()),
        }
        let receipt: Receipt = serde_json::from_slice(&read_limited(&self.folder, name, 16384)?)
            .map_err(|_| "原上传回执损坏")?;
        if !hash(&receipt.key, 64)
            || !hash(&receipt.md5, 32)
            || receipt
                .fs_id
                .as_deref()
                .is_some_and(|value| !valid_id(value))
            || receipt
                .account_id
                .as_deref()
                .is_some_and(|value| !valid_id(value))
            || (receipt.status == Status::Uploaded && receipt.fs_id.is_none())
        {
            return Err("原上传回执无法核对".into());
        }
        Ok(Some(receipt))
    }
    fn load(&self, remote: &str) -> Result<Option<Receipt>, String> {
        if let Some(receipt) = self.read(&self.entry)? {
            if receipt.remote_path != remote {
                return Err("原上传回执的目标不一致".into());
            }
            return Ok(Some(receipt));
        }
        let mut found = None;
        for entry in self.folder.entries().map_err(|_| "旧上传回执无法读取")? {
            let entry = entry.map_err(|_| "旧上传回执无法读取")?;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|name| {
                name.strip_suffix(".json")
                    .is_some_and(|name| hash(name, 64))
            }) else {
                continue;
            };
            if let Some(receipt) = self
                .read(name)?
                .filter(|receipt| receipt.remote_path == remote)
            {
                if found.is_some() {
                    return Err("同一网盘目标有多份旧回执，请先核对".into());
                }
                found = Some(receipt);
            }
        }
        Ok(found)
    }
    fn save(&self, receipt: &Receipt) -> Result<(), String> {
        self.current()?;
        let data = serde_json::to_vec(receipt).map_err(|_| "上传回执无法保存")?;
        let mut temp = tempfile::Builder::new()
            .prefix(".upload-")
            .make_in(&self.path, private_new_file)
            .map_err(|_| "上传回执私有文件无法创建")?;
        temp.write_all(&data)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| "上传回执无法保存")?;
        let temp = temp.into_temp_path();
        self.current()?;
        let name = temp.file_name().ok_or("上传回执暂存文件路径无效")?;
        self.folder
            .rename(name, &self.folder, &self.entry)
            .map_err(|_| "上传回执无法保存")?;
        #[cfg(unix)]
        self.folder
            .try_clone()
            .and_then(|dir| dir.into_std_file().sync_all())
            .map_err(|_| "上传回执目录无法同步")?;
        Ok(())
    }
}

struct Drive<'a, F, G> {
    token: &'a str,
    wire: F,
    current: G,
}
impl<F, G> Drive<'_, F, G>
where
    F: Fn(&Url, Payload<'_>) -> Result<Value, String>,
    G: Fn() -> Result<(), String>,
{
    fn call(
        &self,
        base: &str,
        params: &[(&str, &str)],
        body: Payload<'_>,
    ) -> Result<Value, String> {
        (self.current)()?;
        let mut url = Url::parse(base).map_err(|_| fail())?;
        url.query_pairs_mut()
            .extend_pairs(params.iter().copied())
            .append_pair("access_token", self.token);
        let result = (self.wire)(&url, body)?;
        (self.current)()?;
        Ok(result)
    }
    fn account(&self) -> Result<String, String> {
        id(&self.call(ACCOUNT_API, &[("method", "uinfo")], Payload::Empty)?["uk"])
            .ok_or("上传凭据未返回可确认的网盘账号".into())
    }
    fn lookup(&self, remote: &str) -> Result<Option<Value>, String> {
        let parent = remote.rsplit_once('/').ok_or_else(fail)?.0;
        let parent = if parent.is_empty() { "/" } else { parent };
        let mut pages = HashSet::new();
        for start in (0..1_000_000).step_by(LOOKUP_PAGE) {
            let raw = self.call(
                FILE_API,
                &[
                    ("method", "list"),
                    ("dir", parent),
                    ("start", &start.to_string()),
                    ("limit", "1000"),
                ],
                Payload::Empty,
            )?;
            let rows = raw["list"]
                .as_array()
                .filter(|rows| rows.len() <= LOOKUP_PAGE)
                .ok_or("上传目录回查结果无效")?;
            let mut matches = rows.iter().filter(|row| row["path"] == remote);
            if let Some(first) = matches.next() {
                if matches.next().is_some() {
                    return Err("网盘目标文件结果不唯一".into());
                }
                return Ok(Some(first.clone()));
            }
            if rows.len() < LOOKUP_PAGE {
                return Ok(None);
            }
            let signature = format!("{:x}", Sha256::digest(raw["list"].to_string()));
            if !pages.insert(signature) {
                return Err("网盘目标目录分页未前进".into());
            }
        }
        Err("网盘目标目录尚未读完".into())
    }
}

fn upload_key(project: &str, source: &Path, remote: &str, md5: &str) -> String {
    format!("{:x}", Sha256::digest(json!([project, source, remote, md5]).to_string()))
}

fn transfer<F, G>(
    drive: &Drive<'_, F, G>,
    store: &Store,
    source: &Source,
    project: &str,
    remote: &str,
    account: &str,
    retry_missing: bool,
) -> Result<Receipt, String>
where
    F: Fn(&Url, Payload<'_>) -> Result<Value, String>,
    G: Fn() -> Result<(), String>,
{
    let key = upload_key(project, &source.path, remote, &source.md5);
    if let Some(mut previous) = store.load(remote)? {
        if previous
            .account_id
            .as_deref()
            .is_some_and(|id| id != account)
        {
            return Err("原上传回执属于其他网盘账号".into());
        }
        if previous.status != Status::Preparing {
            let found = drive.lookup(remote)?;
            if let Some(fs_id) = found
                .as_ref()
                .and_then(|row| verified_remote(row, &previous))
            {
                previous.fs_id = Some(fs_id);
                previous.status = Status::Uploaded;
                previous.account_id = Some(account.into());
                store.save(&previous)?;
                if previous.key != key {
                    return Err("目标已有上传文件，请使用新的目录或文件名".into());
                }
                return Ok(previous);
            }
            if previous.status == Status::Uploaded {
                return Err("原上传回执与网盘目标不一致，请先核对".into());
            }
            if !retry_missing || found.is_some() || !previous.can_retry_missing(&key, account) {
                previous.status = Status::Unknown;
                store.save(&previous)?;
                return Ok(previous);
            }
        } else if retry_missing && !previous.can_retry_missing(&key, account) {
            return Err("原上传回执与本次文件不一致，请核对原清单".into());
        }
    }
    if drive.lookup(remote)?.is_some() {
        return Err("网盘目标已有同名文件，请使用新的目录或文件名".into());
    }
    let mut receipt = Receipt {
        key,
        status: Status::Submitting,
        remote_path: remote.into(),
        size: source.size,
        md5: source.md5.clone(),
        fs_id: None,
        account_id: Some(account.into()),
    };
    let mut fields = vec![
        ("path".into(), remote.into()),
        ("size".into(), source.size.to_string()),
        ("isdir".into(), "0".into()),
        ("rtype".into(), "0".into()),
        ("block_list".into(), json!(source.blocks).to_string()),
    ];
    fields.push(("autoinit".into(), "1".into()));
    source.check()?;
    store.save(&receipt)?;
    let pre = match drive.call(FILE_API, &[("method", "precreate")], Payload::Form(&fields)) {
        Ok(reply) => reply,
        Err(_) => return unresolved(store, receipt),
    };
    if pre["return_type"] == 2 {
        return finish(drive, store, receipt, id(&pre["fs_id"]));
    }
    let upload = pre["uploadid"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control));
    if pre.get("return_type").is_some_and(|kind| kind != 1)
        || upload.is_none()
        || id(&pre["fs_id"]).is_some()
    {
        return unresolved(store, receipt);
    }
    receipt.status = Status::Preparing;
    store.save(&receipt)?;
    let upload = upload.ok_or_else(fail)?;
    let chunks = pre["block_list"]
        .as_array()
        .ok_or("网盘未返回有效的分片列表")?;
    let mut unique = HashSet::new();
    let mut indexes = Vec::new();
    for value in chunks {
        let index = number(value)
            .and_then(|i| usize::try_from(i).ok())
            .filter(|index| *index < source.blocks.len() && unique.insert(*index))
            .ok_or("网盘返回了无效或重复的分片编号")?;
        indexes.push(index);
    }
    if !indexes.is_empty() {
        let locations = drive.call(
            LOCATE_API,
            &[
                ("method", "locateupload"),
                ("appid", "250528"),
                ("path", remote),
                ("uploadid", upload),
                ("upload_version", "2.0"),
            ],
            Payload::Empty,
        )?;
        let endpoint = locations["servers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["server"].as_str().and_then(chunk_endpoint))
            .next()
            .ok_or("网盘分片地址未通过核对")?;
        for index in indexes {
            let bytes = source.block(index)?;
            let reply = drive.call(
                &endpoint,
                &[
                    ("method", "upload"),
                    ("type", "tmpfile"),
                    ("path", remote),
                    ("uploadid", upload),
                    ("partseq", &index.to_string()),
                ],
                Payload::Block(&bytes),
            )?;
            if reply["md5"]
                .as_str()
                .is_none_or(|md5| !md5.eq_ignore_ascii_case(&source.blocks[index]))
            {
                return Err("网盘返回的分片校验值不一致".into());
            }
        }
    }
    source.check()?;
    if drive.account()? != account {
        return Err("提交前网盘账号已变化".into());
    }
    fields.pop();
    fields.push(("uploadid".into(), upload.into()));
    receipt.status = Status::Submitting;
    store.save(&receipt)?;
    match drive.call(FILE_API, &[("method", "create")], Payload::Form(&fields)) {
        Ok(reply) if reply["path"] == remote && number(&reply["size"]) == Some(source.size) => {
            finish(drive, store, receipt, id(&reply["fs_id"]))
        }
        _ => unresolved(store, receipt),
    }
}

fn chunk_endpoint(raw: &str) -> Option<String> {
    let mut url = Url::parse(raw).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || !url.host_str().is_some_and(|host| {
            host.strip_suffix(".pcs.baidu.com").is_some_and(|label| {
                !label.is_empty()
                    && label.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
                    })
            })
        })
    {
        return None;
    }
    url.set_path("/rest/2.0/pcs/superfile2");
    Some(url.to_string())
}

fn verified_remote(row: &Value, receipt: &Receipt) -> Option<String> {
    if row["path"] != receipt.remote_path
        || number(&row["size"]) != Some(receipt.size)
        || row["md5"]
            .as_str()
            .is_none_or(|md5| !md5.eq_ignore_ascii_case(&receipt.md5))
        || number(&row["isdir"]).is_some_and(|flag| flag != 0)
    {
        return None;
    }
    let actual = id(&row["fs_id"]).or_else(|| id(&row["fsid"]))?;
    if receipt
        .fs_id
        .as_ref()
        .is_some_and(|expected| expected != &actual)
    {
        return None;
    }
    Some(actual)
}

fn finish<F, G>(
    drive: &Drive<'_, F, G>,
    store: &Store,
    mut receipt: Receipt,
    reported: Option<String>,
) -> Result<Receipt, String>
where
    F: Fn(&Url, Payload<'_>) -> Result<Value, String>,
    G: Fn() -> Result<(), String>,
{
    receipt.fs_id = reported;
    receipt.status = Status::Unknown;
    if let Ok(Some(row)) = drive.lookup(&receipt.remote_path) {
        if let Some(actual) = verified_remote(&row, &receipt) {
            receipt.fs_id = Some(actual);
            receipt.status = Status::Uploaded;
        }
    }
    store.save(&receipt)?;
    Ok(receipt)
}
fn unresolved(store: &Store, mut receipt: Receipt) -> Result<Receipt, String> {
    receipt.status = Status::Unknown;
    store.save(&receipt)?;
    Ok(receipt)
}

#[cfg(test)]
#[test]
fn product_upload_rechecks_unknown_create_and_never_resends_it() {
    use std::{
        cell::{Cell, RefCell},
        fs,
    };
    let fixture = tempfile::tempdir().unwrap();
    let app = dunce::canonicalize(fixture.path()).unwrap();
    let bytes = vec![7; CHUNK as usize + 5];
    fs::write(app.join("课件.bin"), &bytes).unwrap();
    let source = Source::open(
        ambient(&app).unwrap(),
        "课件.bin".into(),
        app.join("课件.bin"),
    )
    .unwrap();
    let path = "/apps/测试应用/资料/课件.bin";
    let store = Store::open(&app, path).unwrap();
    let found = Cell::new(false);
    let requests = RefCell::new(Vec::new());
    let drive = Drive {
        token: "synthetic-private-upload",
        current: || Ok(()),
        wire: |url: &Url, body: Payload<'_>| {
            let method = url
                .query_pairs()
                .find(|(key, _)| key == "method")
                .unwrap()
                .1;
            assert_eq!(
                url.query_pairs()
                    .find(|(key, _)| key == "access_token")
                    .unwrap()
                    .1,
                "synthetic-private-upload"
            );
            requests.borrow_mut().push(method.to_string());
            match method.as_ref() {
                "list" => Ok(
                    json!({"list":if found.get() {json!([{"path":path,"size":source.size,"md5":source.md5,"fs_id":123,"isdir":0}])} else {json!([])}}),
                ),
                "precreate" => {
                    assert!(store
                        .load(path)?
                        .is_some_and(|receipt| receipt.status == Status::Submitting));
                    assert!(
                        matches!(body,Payload::Form(fields) if fields.contains(&("rtype".into(),"0".into())))
                    );
                    Ok(json!({"return_type":1,"uploadid":"fixture","block_list":[0,1]}))
                }
                "locateupload" => Ok(json!({"servers":[{"server":"https://c3.pcs.baidu.com"}]})),
                "upload" => {
                    assert_eq!(url.host_str(), Some("c3.pcs.baidu.com"));
                    let Payload::Block(bytes) = body else {
                        panic!("expected block")
                    };
                    Ok(json!({"md5":format!("{:x}",Md5::digest(bytes))}))
                }
                "uinfo" => Ok(json!({"uk":1234})),
                "create" => Err(fail()),
                _ => panic!("unexpected method"),
            }
        },
    };
    assert_eq!(drive.account().unwrap(), "1234");
    let first = transfer(&drive, &store, &source, "project", path, "1234", false).unwrap();
    assert!(first.status == Status::Unknown);
    assert_eq!(
        requests
            .borrow()
            .iter()
            .filter(|name| *name == "upload")
            .count(),
        2
    );
    assert_eq!(
        requests
            .borrow()
            .iter()
            .filter(|name| *name == "create")
            .count(),
        1
    );
    let before = requests.borrow().len();
    assert!(
        transfer(&drive, &store, &source, "project", path, "1234", false)
            .unwrap()
            .status
            == Status::Unknown
    );
    found.set(true);
    let recovered = transfer(&drive, &store, &source, "project", path, "1234", false).unwrap();
    assert!(recovered.status == Status::Uploaded);
    assert_eq!(recovered.fs_id.as_deref(), Some("123"));
    assert_eq!(&requests.borrow()[before..], ["list", "list"]);
    assert!(chunk_endpoint("https://ads.baidu.com/").is_none());
    assert!(chunk_endpoint("https://c3.pcs.baidu.com/").is_some());
    assert!(!fs::read_to_string(store.path.join(&store.entry))
        .unwrap()
        .contains("synthetic-private-upload"));
}
