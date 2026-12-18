use super::{
    dir_identity, invalid, open_child, read_registry, read_scoped_bytes, registry,
    save_native_source, write_record_checked, Backend, Body, Identity, ProjectAnchor, Source,
    SourceRoot, RECORD_LIMIT,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Request, Response, StatusCode};
use icu_normalizer::ComposingNormalizer;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::{self, ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
};
use uuid::Uuid;

#[path = "source_upload_recycle.rs"]
mod recycle;
pub(in crate::backend::publishing) use recycle::{recover_copy_locations, sweep_upload_copies};

pub(in crate::backend) const MAX_FILE_BYTES: usize = 20 * 1024 * 1024;
pub(in crate::backend) const MAX_VIDEO_BYTES: usize = 512 * 1024 * 1024;
pub(super) const IMPORTS: &str = "zhifa-imports";
const MAX_FILES: usize = 10_000;

pub(in crate::backend) fn max_file_bytes(path: &str) -> usize {
    if super::tree::media_type(path).is_some_and(|mime| mime.starts_with("video/")) {
        MAX_VIDEO_BYTES
    } else {
        MAX_FILE_BYTES
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    path: String,
    bytes: usize,
    sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    project_id: String,
    upload_id: String,
    source_id: String,
    label: String,
    directory: Identity,
    files: Vec<Receipt>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    released_notes: Vec<String>,
}

struct OpenUpload {
    runtime: Dir,
    runtime_id: Identity,
    root: SourceRoot,
    sealed: bool,
    state: Upload,
    before: Vec<u8>,
}

fn record_name(upload: &str) -> String {
    format!("upload-native-{upload}.json")
}

fn location(upload: &str) -> PathBuf {
    Path::new(IMPORTS).join(upload)
}

fn pending_name(upload: &str) -> String {
    format!(".uploading-{upload}")
}

fn valid_label(label: &str) -> bool {
    !label.trim().is_empty()
        && label.encode_utf16().count() <= 200
        && !label.chars().any(char::is_control)
}

fn path_key(path: &str) -> String {
    ComposingNormalizer::new_nfkc()
        .normalize(path)
        .to_lowercase()
}

fn valid_path(path: &str) -> bool {
    path.encode_utf16().count() <= 1500
        && path.split('/').count() <= 128
        && super::tree::media_type(path).is_some()
        && path.split('/').all(|part| {
            let base = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            !part.is_empty()
                && part.encode_utf16().count() <= 255
                && !part.starts_with('.')
                && !part.ends_with(['.', ' '])
                && !part.contains(['\\', '<', '>', ':', '"', '|', '?', '*'])
                && !part.chars().any(char::is_control)
                && !matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                && !base
                    .strip_prefix("COM")
                    .or_else(|| base.strip_prefix("LPT"))
                    .is_some_and(|number| {
                        matches!(
                            number,
                            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                        )
                    })
        })
}

fn check_runtime(owner: &ProjectAnchor, identity: &Identity) -> Result<(), String> {
    if crate::file_identity::export_directory_is_current(
        &owner.path().join(".zhifa/runtime"),
        identity,
    ) {
        Ok(())
    } else {
        Err("素材上传记录目录已变化".into())
    }
}

pub(super) fn begin(
    owner: &ProjectAnchor,
    project: &str,
    label: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if !valid_label(label) {
        return Err("素材名称须为 1 至 200 字符".into());
    }
    guard()?;
    let runtime = registry(owner, true)?.ok_or("上传记录目录不可建立")?;
    let runtime_id = dir_identity(&runtime)?;
    let project_dir = owner.open_directory()?;
    let imports = open_child(&project_dir, IMPORTS, true)?.ok_or("素材上传根目录不可建立")?;
    let id = Uuid::new_v4().to_string();
    let pending = pending_name(&id);
    imports
        .create_dir(&pending)
        .map_err(|_| "无法建立独立素材上传会话")?;
    let upload_dir = open_child(&imports, &pending, false)?.ok_or("素材上传目录已变化")?;
    let root = SourceRoot::open(owner.path().join(location(&pending)))?;
    if dir_identity(&upload_dir)? != root.identity {
        return Err("素材上传目录归属无法核对".into());
    }
    let state = Upload {
        project_id: project.into(),
        upload_id: id,
        source_id: Uuid::new_v4().to_string(),
        label: label.into(),
        directory: root.identity.clone(),
        files: Vec::new(),
        released_notes: Vec::new(),
    };
    save(&runtime, &state, None, || {
        guard()?;
        root.current()?;
        check_runtime(owner, &runtime_id)
    })?;
    guard()?;
    Ok(json!({"uploadId":state.upload_id,"sourceId":state.source_id}))
}

fn save(
    dir: &Dir,
    state: &Upload,
    before: Option<&[u8]>,
    guard: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|_| "素材上传记录无法编码")?;
    if bytes.len() as u64 > RECORD_LIMIT {
        return Err("素材上传记录超过上限，请拆分批次".into());
    }
    write_record_checked(dir, &record_name(&state.upload_id), &bytes, before, || {
        guard().map_err(io::Error::other)
    })
    .map_err(|err| format!("素材上传记录未确认保存：{err}"))
}

impl OpenUpload {
    fn load(owner: &ProjectAnchor, project: &str, id: &str) -> Result<Self, String> {
        if !crate::conversations::is_thread_id(id) {
            return Err("上传会话编号无效".into());
        }
        let runtime = registry(owner, false)?.ok_or("素材上传会话不存在")?;
        let runtime_id = dir_identity(&runtime)?;
        let before = read_scoped_bytes(&runtime, &record_name(id), RECORD_LIMIT)
            .map_err(|_| "上传会话记录无法读取")?
            .ok_or("素材上传会话不存在")?;
        let state: Upload = serde_json::from_slice(&before).map_err(|_| "素材上传会话格式无效")?;
        let mut names = HashSet::new();
        if state.project_id != project
            || state.upload_id != id
            || !crate::conversations::is_thread_id(&state.source_id)
            || !valid_label(&state.label)
            || state.files.len() > MAX_FILES
            || state.released_notes.len() > state.files.len()
            || state
                .released_notes
                .iter()
                .any(|note| !valid_path(&format!("{note}/reclaim.png")))
            || state.files.iter().any(|file| {
                !valid_path(&file.path)
                    || !names.insert(path_key(&file.path))
                    || !(1..=max_file_bytes(&file.path)).contains(&file.bytes)
                    || file.sha256.len() != 64
                    || !file.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        {
            return Err("素材上传会话归属或记录不符".into());
        }
        let owner_dir = owner.open_directory()?;
        let imports = open_child(&owner_dir, IMPORTS, false)?.ok_or("素材上传目录不可读取")?;
        let pending = pending_name(id);
        let pending_dir = open_child(&imports, &pending, false)?;
        let final_dir = open_child(&imports, id, false)?;
        let (name, directory, sealed) = match (pending_dir, final_dir) {
            (Some(directory), None) => (pending.as_str(), directory, false),
            (None, Some(directory)) => (id, directory, true),
            _ => return Err("素材上传目录归属无法核对".into()),
        };
        let root = SourceRoot::open(owner.path().join(location(name)))?;
        if dir_identity(&directory)? != root.identity {
            return Err("素材上传目录已变化".into());
        }
        let opened = Self {
            runtime,
            runtime_id,
            root,
            sealed,
            state,
            before,
        };
        opened.current(owner)?;
        Ok(opened)
    }

    fn current(&self, owner: &ProjectAnchor) -> Result<(), String> {
        if self.state.directory.device != self.root.identity.device
            || self.state.directory.inode != self.root.identity.inode
        {
            return Err("素材上传目录已变化".into());
        }
        self.root.current()?;
        check_runtime(owner, &self.runtime_id)
    }

    fn source(&self) -> Source {
        Source {
            source_id: self.state.source_id.clone(),
            label: self.state.label.clone(),
            relative_path: location(&self.state.upload_id)
                .to_string_lossy()
                .into_owned(),
            absolute_path: None,
        }
    }

    fn seal(
        &mut self,
        owner: &ProjectAnchor,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        if self.sealed {
            return Ok(());
        }
        guard()?;
        self.current(owner)?;
        let root = owner.open_directory()?;
        let imports = open_child(&root, IMPORTS, false)?.ok_or("素材上传目录不可读取")?;
        let expected = dir_identity(&imports)?;
        ensure_directory(&owner.path().join(IMPORTS), &expected)?;
        move_checked(
            &imports,
            &imports,
            &pending_name(&self.state.upload_id),
            &self.state.upload_id,
            &self.root.identity,
        )?;
        self.root = SourceRoot::open(owner.path().join(location(&self.state.upload_id)))?;
        self.sealed = true;
        guard()?;
        self.current(owner)
    }
}

fn ensure_directory(path: &Path, identity: &Identity) -> Result<(), String> {
    if crate::file_identity::export_directory_is_current(path, identity) {
        Ok(())
    } else {
        Err("素材目标子目录已移位，操作已停止".into())
    }
}

fn target(
    root: &Dir,
    relative: &str,
    create_at: Option<&Path>,
) -> Result<Option<(Dir, String)>, String> {
    let (parents, leaf) = relative.rsplit_once('/').unwrap_or(("", relative));
    let mut directory = root.try_clone().map_err(|_| "素材上传目录不可读取")?;
    let mut anchored = create_at.map(Path::to_path_buf);
    for name in parents.split('/').filter(|name| !name.is_empty()) {
        if let Some(path) = &mut anchored {
            ensure_directory(path, &dir_identity(&directory)?)?;
            path.push(name);
        }
        let Some(branch) = open_child(&directory, name, create_at.is_some())? else {
            return Ok(None);
        };
        directory = branch;
    }
    Ok(Some((directory, leaf.into())))
}

fn verified(root: &Dir, receipt: &Receipt) -> Result<bool, String> {
    let Some((directory, leaf)) = target(root, &receipt.path, None)? else {
        return Ok(false);
    };
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = match directory.open_with(&leaf, &options) {
        Ok(file) => file.into_std(),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("同名素材不可安全读取".into()),
    };
    let metadata = file.metadata().map_err(|_| "同名素材不可读取")?;
    let identity = crate::file_identity::identify(&file).map_err(|_| "同名素材不可核对")?;
    if !metadata.is_file() || metadata.len() != receipt.bytes as u64 || identity.links != 1 {
        return Err("同名素材与本次上传不一致".into());
    }
    let mut hash = Sha256::new();
    let actual = io::copy(&mut (&file).take(receipt.bytes as u64 + 1), &mut hash)
        .map_err(|_| "素材内容无法核对")?;
    if actual != receipt.bytes as u64 || format!("{:x}", hash.finalize()) != receipt.sha256 {
        return Err("同名素材与本次上传不一致".into());
    }
    Ok(true)
}

fn open_name(dir: &Dir, name: &str) -> io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use cap_std::fs::OpenOptionsExt;
        options
            .custom_flags(0x0200_0000)
            .access_mode(0x8000_0000 | 0x0001_0000);
    }
    dir.open_with(name, &options).map(|file| file.into_std())
}

pub(in crate::backend::publishing) fn move_checked(
    from: &Dir,
    to: &Dir,
    old: &str,
    new: &str,
    expected: &Identity,
) -> Result<(), String> {
    let open = open_name(from, old).map_err(|_| "素材文件归属无法核对")?;
    if crate::file_identity::identify(&open).ok().as_ref() != Some(expected) {
        return Err("素材文件已被替换，原路径已保留".into());
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use crate::file_identity::rename_relative_noclobber_to;
        rename_relative_noclobber_to(from, to, old.as_ref(), new.as_ref())
            .map_err(|_| "素材无法无覆盖提交")?;
        if open_name(to, new)
            .and_then(|file| crate::file_identity::identify(&file))
            .ok()
            .as_ref()
            != Some(expected)
        {
            rename_relative_noclobber_to(to, from, new.as_ref(), old.as_ref())
                .map_err(|_| "素材身份变化，保留本地现场待核对")?;
            return Err("素材文件移位时已变化".into());
        }
    }
    #[cfg(windows)]
    crate::file_identity::rename_open_noclobber(&open, to, new.as_ref())
        .map_err(|_| "素材无法无覆盖提交")?;
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn retire_file(dir: &Dir, staging: &Dir, name: &str, expected: &Identity) -> Result<(), String> {
    use cap_fs_ext::DirExt;
    use cap_std::fs::{DirBuilder, DirBuilderExt};
    let retired = format!(".upload-reclaim-{}", Uuid::new_v4().simple());
    staging
        .create_dir_with(&retired, DirBuilder::new().mode(0o700))
        .map_err(|_| "素材暂存回收目录不可建立")?;
    let private = staging
        .open_dir_nofollow(&retired)
        .map_err(|_| "素材暂存回收目录不可读取")?;
    move_checked(dir, &private, name, "file", expected)?;
    if open_name(&private, "file")
        .and_then(|file| crate::file_identity::identify(&file))
        .ok()
        .as_ref()
        != Some(expected)
    {
        return Err("素材暂存身份无法核对，已保留现场".into());
    }
    private
        .remove_file("file")
        .and_then(|_| private.remove_open_dir())
        .map_err(|_| "素材暂存清理未确认".into())
}

#[cfg(windows)]
fn retire_file(dir: &Dir, _: &Dir, name: &str, expected: &Identity) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let file = open_name(dir, name).map_err(|_| "素材暂存归属无法核对")?;
    if crate::file_identity::identify(&file).ok().as_ref() != Some(expected) {
        return Err("素材暂存已被替换，原文件已保留".into());
    }
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    let removed = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if removed == 0 {
        return Err("素材暂存清理未确认".into());
    }
    Ok(())
}

fn copy_file(
    root: &SourceRoot,
    staging: &Dir,
    receipt: &Receipt,
    bytes: &[u8],
    guard: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    guard()?;
    let (directory, leaf) =
        target(&root.dir, &receipt.path, Some(&root.path))?.ok_or("素材上传子目录不可读取")?;
    let parent = root
        .path
        .join(Path::new(&receipt.path).parent().ok_or("素材路径无效")?);
    let parent_id = dir_identity(&directory)?;
    let current = || {
        guard()?;
        ensure_directory(&parent, &parent_id)
    };
    current()?;
    let temp = format!(".upload-part-{}", Uuid::new_v4().simple());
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
    let mut file = directory
        .open_with(&temp, &options)
        .map_err(|_| "素材暂存不可建立")?
        .into_std();
    let identity = crate::file_identity::identify(&file).map_err(|_| "素材暂存身份无法核对")?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    let mut committed = false;
    let result = (|| {
        written.map_err(|_| "素材暂存未保存")?;
        current()?;
        move_checked(&directory, &directory, &temp, &leaf, &identity)?;
        committed = true;
        current()
    })();
    if let Err(error) = result {
        let name = if committed { &leaf } else { &temp };
        retire_file(&directory, staging, name, &identity)
            .map_err(|cleanup| format!("{error}。{cleanup}"))?;
        return Err(error);
    }
    Ok(())
}

fn upload_file(
    owner: &ProjectAnchor,
    project: &str,
    id: &str,
    relative: &str,
    bytes: &[u8],
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let limit = max_file_bytes(relative);
    if !valid_path(relative) || !(1..=limit).contains(&bytes.len()) {
        return Err(if limit > MAX_FILE_BYTES {
            "素材路径无效，单视频须为 1 字节至 512 MiB".into()
        } else {
            "素材路径无效，单图片须为 1 字节至 20 MiB".into()
        });
    }
    let mut upload = OpenUpload::load(owner, project, id)?;
    if upload.sealed {
        return Err("素材已进入完成登记，请使用原会话编号核对".into());
    }
    let source = upload.source();
    if read_registry(Some(&upload.runtime))?.all().any(|entry| {
        entry.source_id == source.source_id || entry.relative_path == source.relative_path
    }) {
        return Err("素材已完成登记，请使用原来源编号".into());
    }
    let receipt = Receipt {
        path: relative.into(),
        bytes: bytes.len(),
        sha256: format!("{:x}", Sha256::digest(bytes)),
    };
    let key = path_key(relative);
    let position = upload
        .state
        .files
        .iter()
        .position(|file| path_key(&file.path) == key);
    let already = if let Some(index) = position {
        let previous = &upload.state.files[index];
        if previous.path != receipt.path
            || previous.bytes != receipt.bytes
            || previous.sha256 != receipt.sha256
        {
            return Err("同名素材与原上传不同，请另开会话".into());
        }
        verified(&upload.root.dir, previous)?
    } else {
        if upload.state.files.len() >= MAX_FILES {
            return Err("素材文件超过本次上传上限".into());
        }
        if let Some(last) = upload.state.files.last() {
            if !verified(&upload.root.dir, last)? {
                return Err("上次素材未完整保存，请用原路径和原文件重试".into());
            }
        }
        if verified(&upload.root.dir, &receipt)? {
            return Err("同名素材已有文件但缺少上传凭据".into());
        }
        upload.state.files.push(receipt.clone());
        save(&upload.runtime, &upload.state, Some(&upload.before), || {
            guard()?;
            upload.current(owner)
        })?;
        false
    };
    if !already {
        copy_file(&upload.root, &upload.runtime, &receipt, bytes, || {
            guard()?;
            upload.current(owner)
        })?;
        if !verified(&upload.root.dir, &receipt)? {
            return Err("素材提交结果未确认，请用同一个会话核对".into());
        }
    }
    guard()?;
    upload.current(owner)?;
    let total: u64 = upload
        .state
        .files
        .iter()
        .map(|file| file.bytes as u64)
        .sum();
    Ok(json!({"uploaded":true,"bytes":receipt.bytes,"totalBytes":total}))
}

fn list_files(
    dir: &Dir,
    prefix: &str,
    depth: usize,
    found: &mut HashSet<String>,
) -> Result<(), String> {
    if depth > 128 {
        return Err("素材子目录嵌套过深".into());
    }
    for entry in dir.entries().map_err(|_| "素材上传目录无法核对")? {
        let entry = entry.map_err(|_| "素材上传目录无法核对")?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "素材上传文件名无效")?;
        if name.starts_with('.') {
            continue;
        }
        let path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let kind = entry.file_type().map_err(|_| "素材上传文件无法核对")?;
        if kind.is_dir() {
            let child = open_child(dir, &name, false)?.ok_or("素材上传子目录已变化")?;
            list_files(&child, &path, depth + 1, found)?;
        } else if !kind.is_file()
            || !valid_path(&path)
            || found.len() >= MAX_FILES
            || !found.insert(path)
        {
            return Err("上传目录包含未核对的文件".into());
        }
    }
    Ok(())
}

pub(super) fn complete(
    owner: &ProjectAnchor,
    project: &str,
    id: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let mut upload = OpenUpload::load(owner, project, id)?;
    let source = upload.source();
    let mut records = read_registry(Some(&upload.runtime))?;
    if let Some(existing) = records.all().find(|entry| {
        entry.source_id == source.source_id || entry.relative_path == source.relative_path
    }) {
        if existing != &source {
            return Err("已有来源编号与原上传会话不符".into());
        }
        guard()?;
        verify_batch(&upload, guard)?;
        return serde_json::to_value(existing).map_err(|_| "素材来源无法返回".into());
    }
    if upload.state.files.is_empty() {
        return Err("请先上传素材文件".into());
    }
    validate_files(&upload)?;
    upload.seal(owner, guard)?;
    save_native_source(&upload.runtime, &mut records, &source, || {
        guard()?;
        upload.current(owner)?;
        verify_batch(&upload, guard)?;
        if read_scoped_bytes(&upload.runtime, &record_name(id), RECORD_LIMIT)
            .map_err(|_| "上传记录无法核对")?
            .as_deref()
            != Some(upload.before.as_slice())
        {
            return Err("上传记录已变化，请重新确认".into());
        }
        Ok(())
    })?;
    guard()?;
    serde_json::to_value(source).map_err(|_| "素材来源无法返回".into())
}

fn validate_files(upload: &OpenUpload) -> Result<(), String> {
    let mut present = HashSet::new();
    list_files(&upload.root.dir, "", 0, &mut present)?;
    let expected = active_receipts(upload)?;
    if present.len() != expected.len() || expected.iter().any(|file| !present.contains(&file.path))
    {
        return Err("上传目录与本批回执不符".into());
    }
    Ok(())
}

fn verify_batch(
    upload: &OpenUpload,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    validate_files(upload)?;
    for file in active_receipts(upload)? {
        guard()?;
        if !verified(&upload.root.dir, file)? {
            return Err("本批素材未完整保存，请核对原上传会话".into());
        }
    }
    Ok(())
}

fn absent_recycled_notes(upload: &OpenUpload) -> Result<HashSet<&str>, String> {
    let mut absent = HashSet::new();
    for note in &upload.state.released_notes {
        let found = if let Some((parent, leaf)) = target(&upload.root.dir, note, None)? {
            open_child(&parent, &leaf, false)?.is_some()
        } else {
            false
        };
        if !found {
            absent.insert(note.as_str());
        }
    }
    Ok(absent)
}

fn was_recycled(file: &Receipt, absent: &HashSet<&str>) -> bool {
    file.path
        .rsplit_once('/')
        .is_some_and(|(parent, _)| absent.contains(parent))
}

fn active_receipts(upload: &OpenUpload) -> Result<Vec<&Receipt>, String> {
    let absent = absent_recycled_notes(upload)?;
    Ok(upload
        .state
        .files
        .iter()
        .filter(|file| !was_recycled(file, &absent))
        .collect())
}

pub(super) fn scan_registered(
    owner: &ProjectAnchor,
    project: &str,
    source: &Source,
    root: &SourceRoot,
    label: &str,
    remaining: &mut usize,
) -> Result<Vec<super::Group>, String> {
    let relative = Path::new(&source.relative_path);
    let Ok(tail) = relative.strip_prefix(IMPORTS) else {
        return super::tree::scan(&root.dir, label, remaining);
    };
    let id = tail
        .to_str()
        .filter(|id| crate::conversations::is_thread_id(id))
        .ok_or("素材来源并非已完成上传")?;
    let upload = OpenUpload::load(owner, project, id)?;
    if !upload.sealed || upload.source() != *source || upload.root.identity != root.identity {
        return Err("素材来源与完成的上传会话不符".into());
    }
    let absent = absent_recycled_notes(&upload)?;
    let archived = upload
        .state
        .files
        .iter()
        .filter(|file| was_recycled(file, &absent))
        .map(|file| file.path.as_str())
        .collect::<Vec<_>>();
    let groups = super::tree::scan_with_layout(&root.dir, label, remaining, &archived)?;
    validate_files(&upload)?;
    let proofs = upload
        .state
        .files
        .iter()
        .map(|file| {
            (
                PathBuf::from(&file.path),
                (file.bytes, file.sha256.as_str()),
            )
        })
        .collect::<HashMap<_, _>>();
    if groups
        .iter()
        .flat_map(|group| &group.notes)
        .flat_map(|note| note.images.iter().chain(&note.videos))
        .any(|file| !file.declared_upload(&proofs))
    {
        return Err("扫描素材与原上传回执不一致".into());
    }
    upload.current(owner)?;
    Ok(groups)
}

pub(in crate::backend::publishing) fn recycle_import_copies(
    owner: &ProjectAnchor,
    project: &str,
    job: &str,
    entries: &[Value],
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    guard()?;
    let runtime = registry(owner, false)?;
    let records = read_registry(runtime.as_ref())?;
    let mut uploads = HashMap::new();
    let mut visited = HashSet::new();
    let mut candidates = Vec::new();
    let mut has_copies = false;
    for entry in entries {
        let source = records
            .native
            .iter()
            .find(|source| entry["input"]["sourceId"] == source.source_id);
        let Some((source, id)) = source.and_then(|source| {
            let id = Path::new(&source.relative_path)
                .strip_prefix(IMPORTS)
                .ok()?
                .to_str()?;
            (source.absolute_path.is_none() && crate::conversations::is_thread_id(id))
                .then_some((source, id))
        }) else {
            continue;
        };
        has_copies = true;
        if entry["input"]["channel"] == "bitbrowser"
            || entry["source"]["videos"]
                .as_array()
                .is_none_or(|files| !files.is_empty())
        {
            continue;
        }
        guard()?;
        let upload = match uploads.entry(id) {
            std::collections::hash_map::Entry::Occupied(upload) => upload.into_mut(),
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(OpenUpload::load(owner, project, id)?)
            }
        };
        if !upload.sealed
            || upload.source() != *source
            || entry["source"]["sourceId"] != source.source_id
            || serde_json::from_value::<Identity>(entry["source"]["identity"].clone())
                .ok()
                .as_ref()
                != Some(&upload.root.identity)
        {
            return Err("建档素材副本与原上传会话不符".into());
        }
        if let Some((relative, receipts, bytes, identity)) =
            complete_copy_note(upload, &entry["source"]["images"])?
        {
            if visited.insert((id, relative.clone())) {
                let item = json!({"uploadId":id,"sourceId":source.source_id,
                    "noteKey":entry["input"]["noteKey"],"relativePath":location(id).join(&relative),
                    "files":receipts.len(),"bytes":bytes});
                candidates.push(recycle::CopyNote {
                    upload_id: id,
                    relative,
                    identity,
                    receipts,
                    item,
                });
            }
        }
        upload.current(owner)?;
    }
    guard()?;
    if !has_copies {
        return Ok(json!({"state":"none","removed":[],"reason":"本批没有可回收的工作台上传副本"}));
    }
    if candidates.is_empty() {
        return Ok(
            json!({"state":"kept","removed":[],"reason":"没有整目录匹配已建档图文的上传副本，已保留"}),
        );
    }
    recycle::move_notes(owner, project, job, candidates, guard)
}

fn complete_copy_note(
    upload: &OpenUpload,
    images: &Value,
) -> Result<Option<(String, Vec<Receipt>, u64, Identity)>, String> {
    let Some(images) = images.as_array().filter(|images| !images.is_empty()) else {
        return Ok(None);
    };
    let mut chosen = HashMap::new();
    for proof in images {
        let Some(path) = proof["relativePath"].as_str() else {
            return Ok(None);
        };
        let path = path.replace(std::path::MAIN_SEPARATOR, "/");
        if !valid_path(&path) || chosen.insert(path, proof).is_some() {
            return Ok(None);
        }
    }
    let Some(first) = chosen.keys().next() else {
        return Ok(None);
    };
    let Some((parent, _)) = first.rsplit_once('/') else {
        return Ok(None);
    };
    if chosen.keys().any(|path| {
        !path
            .rsplit_once('/')
            .is_some_and(|(folder, _)| folder == parent)
    }) {
        return Ok(None);
    }
    let mut receipts = Vec::new();
    let mut bytes = 0;
    for file in upload.state.files.iter().filter(|file| {
        file.path
            .strip_prefix(parent)
            .is_some_and(|tail| tail.starts_with('/'))
    }) {
        let Some(proof) = chosen.get(&file.path) else {
            return Ok(None);
        };
        if proof["size"].as_u64() != Some(file.bytes as u64) || proof["digest"] != file.sha256 {
            return Err("建档图片摘要与上传回执不符".into());
        }
        if !verified(&upload.root.dir, file)? {
            return Ok(None);
        }
        receipts.push(file.clone());
        bytes += file.bytes as u64;
    }
    if receipts.len() != chosen.len() {
        return Ok(None);
    }
    let Some((directory, _)) = target(&upload.root.dir, first, None)? else {
        return Ok(None);
    };
    let mut present = 0;
    for entry in directory.entries().map_err(|_| "上传笔记副本不可读取")? {
        let entry = entry.map_err(|_| "上传笔记副本不可读取")?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Ok(None);
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_file())
            || !chosen.contains_key(&format!("{parent}/{name}"))
        {
            return Ok(None);
        }
        present += 1;
    }
    let identity = dir_identity(&directory)?;
    Ok((present == receipts.len()).then(|| (parent.to_owned(), receipts, bytes, identity)))
}

pub(in crate::backend) fn receive_file(
    backend: &Backend,
    project: &str,
    id: &str,
    relative: &str,
    bytes: &[u8],
) -> Result<Value, (StatusCode, String)> {
    let owner = ProjectAnchor::open(backend, project)?;
    let guard = || {
        if !backend.closing.load(Ordering::Acquire) && owner.current(backend, project) {
            Ok(())
        } else {
            Err("发布工作区已变化或正在关闭".to_owned())
        }
    };
    let _writer = backend
        .native_mutation
        .lock()
        .map_err(|_| invalid("素材上传暂不可保存"))?;
    guard().map_err(invalid)?;
    upload_file(&owner, project, id, relative, bytes, &guard).map_err(invalid)
}

pub(in crate::backend) async fn handle_file(
    backend: Arc<Backend>,
    request: Request<Incoming>,
) -> Response<Body> {
    let raw = request.uri().query().unwrap_or_default();
    if raw.len() > 8192 {
        return super::error(StatusCode::BAD_REQUEST, "素材上传参数过大");
    }
    let Ok(uri) = url::Url::parse(&format!("http://127.0.0.1/?{raw}")) else {
        return super::error(StatusCode::BAD_REQUEST, "素材上传参数无效");
    };
    let mut query = HashMap::new();
    for (key, value) in uri.query_pairs() {
        if !matches!(key.as_ref(), "projectId" | "uploadId" | "relativePath")
            || query.insert(key.into_owned(), value.into_owned()).is_some()
        {
            return super::error(StatusCode::BAD_REQUEST, "素材上传参数无效");
        }
    }
    let (Some(project), Some(id), Some(relative)) = (
        query
            .remove("projectId")
            .filter(|id| crate::conversations::is_thread_id(id)),
        query
            .remove("uploadId")
            .filter(|id| crate::conversations::is_thread_id(id)),
        query.remove("relativePath").filter(|path| valid_path(path)),
    ) else {
        return super::error(StatusCode::BAD_REQUEST, "素材上传路径或会话无效");
    };
    let Ok(_slot) = backend.source_uploads.try_acquire() else {
        return super::error(StatusCode::CONFLICT, "已有素材正在上传，请稍后重试");
    };
    let limit = max_file_bytes(&relative);
    let Ok(body) = Limited::new(request.into_body(), limit)
        .collect()
        .await
    else {
        return super::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            if limit > MAX_FILE_BYTES {
                "视频超过 512 MiB 或未完整收到"
            } else {
                "图片超过 20 MiB 或未完整收到"
            },
        );
    };
    let state = Arc::clone(&backend);
    match tokio::task::spawn_blocking(move || {
        receive_file(&state, &project, &id, &relative, &body.to_bytes())
    })
    .await
    {
        Ok(Ok(value)) => super::json_response(StatusCode::OK, value),
        Ok(Err((status, message))) => super::error(status, &message),
        Err(_) => super::error(StatusCode::INTERNAL_SERVER_ERROR, "素材上传结果未确认"),
    }
}

#[cfg(test)]
#[test]
fn publishing_source_upload_reuses_receipts_and_only_registers_verified_files() {
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let owner = ProjectAnchor::fixture(&root);
    let project = Uuid::new_v4().to_string();
    let ok = || Ok(());
    let start = begin(&owner, &project, "隔离素材", &ok).unwrap();
    let id = start["uploadId"].as_str().unwrap();
    let path = "主题/9/1/0.png";
    let sibling = "主题/9/2/0.png";
    let bytes = b"fixture-image";
    assert!(complete(&owner, &project, id, &ok).is_err());
    assert!(upload_file(&owner, &project, id, "../0.png", bytes, &ok).is_err());
    assert!(upload_file(&owner, "wrong-project", id, path, bytes, &ok).is_err());
    let reply = upload_file(&owner, &project, id, path, bytes, &ok).unwrap();
    assert_eq!(
        reply,
        json!({"uploaded":true,"bytes":bytes.len(),"totalBytes":bytes.len()})
    );
    assert_eq!(
        upload_file(&owner, &project, id, path, bytes, &ok).unwrap(),
        reply
    );
    assert!(upload_file(&owner, &project, id, path, b"changed", &ok).is_err());
    let ancestor = owner.open_directory().unwrap();
    assert!(super::tree::scan(&ancestor, "发布工作区", &mut 100)
        .unwrap()
        .is_empty());
    let copy = root.join(location(&pending_name(id))).join(path);
    fs::remove_file(&copy).unwrap();
    assert!(complete(&owner, &project, id, &ok).is_err());
    assert_eq!(
        upload_file(&owner, &project, id, path, bytes, &ok).unwrap(),
        reply
    );
    let other = root
        .join(location(&pending_name(id)))
        .join("unexpected.png");
    fs::write(&other, b"outside receipt").unwrap();
    assert!(complete(&owner, &project, id, &ok).is_err());
    fs::remove_file(&other).unwrap();
    upload_file(&owner, &project, id, sibling, bytes, &ok).unwrap();
    let mut interrupted = OpenUpload::load(&owner, &project, id).unwrap();
    interrupted.seal(&owner, &ok).unwrap();
    assert!(upload_file(&owner, &project, id, path, bytes, &ok).is_err());
    let committed = root.join(location(id)).join(path);
    let steps = std::cell::Cell::new(0);
    assert!(complete(&owner, &project, id, &|| {
        steps.set(steps.get() + 1);
        if steps.get() == 2 {
            fs::write(&committed, b"changed during registration").unwrap();
        }
        Ok(())
    })
    .is_err());
    assert!(read_registry(Some(&interrupted.runtime))
        .unwrap()
        .native
        .is_empty());
    fs::write(&committed, bytes).unwrap();
    let source = complete(&owner, &project, id, &ok).unwrap();
    assert_eq!(source["sourceId"], start["sourceId"]);
    assert_eq!(complete(&owner, &project, id, &ok).unwrap(), source);
    assert!(upload_file(&owner, &project, id, "主题/1/2.png", bytes, &ok).is_err());
    assert!(!copy.exists());
    assert_eq!(fs::read(&committed).unwrap(), bytes);
    let runtime = registry(&owner, false).unwrap().unwrap();
    let sources = read_registry(Some(&runtime)).unwrap();
    assert_eq!(sources.native.len(), 1);
    let held = super::open_source(&owner, &sources.native[0]).unwrap();
    let scan = || {
        scan_registered(
            &owner,
            &project,
            &sources.native[0],
            &held,
            "隔离素材",
            &mut 100,
        )
    };
    let groups = scan().unwrap();
    assert_eq!(groups[0].notes[0].images[0].name, "0.png");
    assert_eq!(groups[0].notes[1].key, "主题/9/2");
    let proof = json!({"input":{"sourceId":source["sourceId"],"noteKey":"fixture-note"},
        "source":{"sourceId":source["sourceId"],"identity":held.identity,"videos":[],
        "images":[groups[0].notes[0].images[0].import_proof()]}});
    let job = Uuid::new_v4().to_string();
    let dummy = root.join(location(id)).join("主题/9/1/unrelated.txt");
    fs::write(&dummy, b"not uploaded").unwrap();
    let untouched =
        recycle_import_copies(&owner, &project, &job, std::slice::from_ref(&proof), &ok).unwrap();
    assert_eq!(untouched["removed"], json!([]));
    assert_eq!(fs::read(&dummy).unwrap(), b"not uploaded");
    fs::remove_file(dummy).unwrap();
    fs::write(&committed, b"changed").unwrap();
    assert!(
        recycle_import_copies(&owner, &project, &job, std::slice::from_ref(&proof), &ok).is_err()
    );
    assert!(scan().is_err());
    fs::write(&committed, bytes).unwrap();
    let interrupted = recycle_import_copies(
        &owner,
        &project,
        &job,
        std::slice::from_ref(&proof),
        &|| {
            if committed.exists() {
                Ok(())
            } else {
                Err("模拟移位后工作区关闭".into())
            }
        },
    )
    .unwrap();
    assert_eq!(interrupted["state"], "kept");
    assert_eq!(fs::read(&committed).unwrap(), bytes);
    assert_eq!(complete(&owner, &project, id, &ok).unwrap(), source);
    let report = recycle_import_copies(&owner, &project, &job, &[proof], &ok).unwrap();
    assert_eq!(report["state"], "released");
    assert_eq!(report["removed"], json!([location(id).join("主题/9/1")]));
    assert_eq!(report["archived"][0]["bytes"], bytes.len());
    let archived = root.join(report["archived"][0]["archivePath"].as_str().unwrap());
    assert_eq!(fs::read(archived.join("0.png")).unwrap(), bytes);
    assert!(!committed.exists());
    assert_eq!(complete(&owner, &project, id, &ok).unwrap(), source);
    let remaining = scan().unwrap();
    assert_eq!(remaining[0].notes.len(), 1);
    assert_eq!(remaining[0].notes[0].key, "主题/9/2");
    let recovered = recover_copy_locations(&owner, &project, &job).unwrap();
    assert_eq!(recovered["archived"], report["archived"]);
    // After TTL (25 hours in future), media inside copy-recycle/note is physically unlinked while source.json receipt remains
    let future = std::time::SystemTime::now() + std::time::Duration::from_secs(25 * 3600);
    sweep_upload_copies(&owner, &project, future);
    assert!(!archived.exists());
    assert!(archived.parent().unwrap().join("source.json").is_file());
}

#[cfg(test)]
#[test]
fn publishing_source_upload_reuses_scope_for_nested_file_commit() {
    use std::{cell::Cell, fs};
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let root = path.join("upload");
    fs::create_dir(&root).unwrap();
    let root = SourceRoot::open(root).unwrap();
    let bytes = b"fixture";
    let receipt = Receipt {
        path: "主题/0.png".into(),
        bytes: bytes.len(),
        sha256: format!("{:x}", Sha256::digest(bytes)),
    };
    let attempted = Cell::new(0);
    let relocated = path.join("relocated");
    let staging = ProjectAnchor::fixture(&path).open_directory().unwrap();
    let result = copy_file(&root, &staging, &receipt, bytes, || {
        attempted.set(attempted.get() + 1);
        if attempted.get() == 3 {
            fs::rename(root.path.join("主题"), &relocated).unwrap();
        }
        Ok(())
    });
    assert!(result.is_err());
    assert!(relocated.is_dir());
    assert!(fs::read_dir(relocated).unwrap().next().is_none());
}

#[cfg(test)]
#[test]
fn publishing_source_upload_allows_512mib_for_video_and_keeps_20mib_for_images() {
    assert_eq!(max_file_bytes("主题/0.png"), MAX_FILE_BYTES);
    assert_eq!(max_file_bytes("主题/0.jpg"), MAX_FILE_BYTES);
    assert_eq!(max_file_bytes("主题/0.mp4"), MAX_VIDEO_BYTES);
    assert_eq!(max_file_bytes("主题/0.MOV"), MAX_VIDEO_BYTES);
}
