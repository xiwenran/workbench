use super::{backup, ensure_directory, music, restore::move_noclobber};
use cap_fs_ext::DirExt;
use crate::{
    backend::products::{ambient, child, directory_current, metadata, read_limited},
    file_identity::{identify, Identity},
};
use cap_std::fs::{Dir, DirBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest as _;
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{self, ErrorKind, Read},
    path::Path,
    time::UNIX_EPOCH,
};
use uuid::{Uuid, Version};

const DAY: u64 = 86_400_000;
const ENTRY_CAP: u64 = 512 * 1024 * 1024;
const PLAN_CAP: u64 = 16 * 1024 * 1024;
const PLAN_DIR: &str = "cache-plans-rust";

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Stats {
    total_count: usize,
    total_bytes: u64,
    expired_count: usize,
    expired_bytes: u64,
    active_count: usize,
    rejected_count: usize,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct Record {
    identity: Identity,
    bytes: u64,
    modified_ns: u64,
    sha256: String,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct Entry {
    id: String,
    created_at: u64,
    bytes: u64,
    directory: Identity,
    files: BTreeMap<String, Record>,
}

pub(super) fn days(value: &Value) -> Result<u64, String> {
    value
        .as_u64()
        .filter(|value| (1..=365).contains(value))
        .ok_or_else(|| "预览缓存保留天数须为 1 至 365".into())
}

pub(super) fn stats(root: &Path, days: u64, live: (usize, u64)) -> Result<Value, String> {
    let (stats, _) = scan(root, days, live)?;
    serde_json::to_value(stats).map_err(|_| "预览缓存统计无法编码".into())
}

pub(super) fn preview(root: &Path, days: u64, live: (usize, u64)) -> Result<Value, String> {
    prepare(root, days, live, true)
}

pub(in crate::backend) fn spawn_startup_sweep(backend: std::sync::Arc<crate::backend::Backend>) {
    let weak = std::sync::Arc::downgrade(&backend);
    let _ = std::thread::Builder::new()
        .name("rongjing-cache-sweep".into())
        .spawn(move || {
            for _ in 0..30 {
                std::thread::sleep(std::time::Duration::from_secs(1));
                let Some(app) = weak.upgrade() else { return };
                if app.closing.load(std::sync::atomic::Ordering::Acquire) {
                    return;
                }
            }
            let Some(app) = weak.upgrade() else { return };
            if app.closing.load(std::sync::atomic::Ordering::Acquire) {
                return;
            }
            sweep_startup_scratch(&app);
        });
}

pub(crate) fn sweep_startup_scratch(backend: &crate::backend::Backend) {
    use std::sync::atomic::Ordering;
    if backend.closing.load(Ordering::Acquire) {
        return;
    }
    let rongjing_data = backend.engine.app_data.join("rongjing");
    if let Ok(_guard) = backend.rongjing.registration.try_lock() {
        let _ = automatic(&rongjing_data, &backend.workspace);
    }
    let Ok(Some(days)) = backend.workspace.rongjing_automatic_cache_days() else {
        return;
    };
    if backend
        .rongjing
        .jobs
        .lock()
        .map_or(true, |jobs| !jobs.is_empty())
    {
        return;
    }
    let now_sys = std::time::SystemTime::now();
    if let Ok(Some(id)) = backend.workspace.registered_business_id("rongjing") {
        if let Ok(Some((proj, expected_id))) =
            backend.workspace.registered_business_with_identity("rongjing", &id)
        {
            if let Some(p) = proj["path"].as_str().map(Path::new) {
                sweep_rongjing_visuals_scratch(p, expected_id, days, now_sys);
            }
        }
    }
    if let Ok(Some(id)) = backend.workspace.registered_business_id("products") {
        if let Ok(Some((proj, expected_id))) =
            backend.workspace.registered_business_with_identity("products", &id)
        {
            if let Some(p) = proj["path"].as_str().map(Path::new) {
                let shop_days = days.min(3).max(1);
                sweep_workspace_containers(p, expected_id, &["tmp"], shop_days, None, &HashSet::new(), now_sys);
                sweep_workspace_root_prefixed(p, expected_id, "runs-term-", shop_days, now_sys);
            }
        }
    }
}

fn collect_undelivered_visual_batches(proj_dir: &Dir) -> Option<HashSet<String>> {
    let mut protected = HashSet::new();
    let rongjing_meta = match proj_dir.open_dir_nofollow(".rongjing") {
        Ok(d) => d,
        Err(err) if err.kind() == ErrorKind::NotFound => return Some(protected),
        Err(_) => return None,
    };
    let history = match rongjing_meta.open_dir_nofollow("job-history") {
        Ok(d) => d,
        Err(err) if err.kind() == ErrorKind::NotFound => return Some(protected),
        Err(_) => return None,
    };
    let entries = history.entries().ok()?;
    for item in entries {
        let entry = item.ok()?;
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        if !name.ends_with(".json") {
            continue;
        }
        if entry.file_type().map_or(true, |ft| ft.is_symlink() || !ft.is_file()) {
            return None;
        }
        let bytes = read_limited(&history, name, PLAN_CAP).ok()?;
        let row: Value = serde_json::from_slice(&bytes).ok()?;
        let externally_delivered = row["status"] == "completed"
            && row["outputDirectory"].as_str().is_some_and(|s| !s.is_empty());
        if externally_delivered {
            continue;
        }
        if let Some(results) = row["results"].as_array() {
            for res in results {
                for field in ["imagePath", "projectImagePath"] {
                    if let Some(rel) = res.get(field).and_then(Value::as_str) {
                        let norm = rel.replace('\\', "/");
                        if let Some(rest) = norm.strip_prefix("visuals/") {
                            let top = rest.split('/').next().unwrap_or("");
                            if !top.is_empty() {
                                protected.insert(top.to_owned());
                            }
                        }
                    }
                }
            }
        }
    }
    Some(protected)
}

fn sweep_rongjing_visuals_scratch(
    project_path: &Path,
    expected_project_id: (u64, u64),
    days: u64,
    now_sys: std::time::SystemTime,
) {
    let Ok(proj_dir) = ambient(project_path) else { return };
    let Ok(proj_file) = proj_dir.try_clone().map(|d| d.into_std_file()) else { return };
    let Ok(actual_id) = identify(&proj_file) else { return };
    if (actual_id.device, actual_id.inode) != expected_project_id
        || directory_current(project_path, &proj_dir).is_err()
    {
        return;
    }
    let Some(protected_batches) = collect_undelivered_visual_batches(&proj_dir) else {
        // job-history 读取异常时保守停止（Fail-Closed），绝不误删未交付的项目内唯一成品
        return;
    };
    sweep_workspace_containers(
        project_path,
        expected_project_id,
        &["visuals"],
        days,
        None,
        &protected_batches,
        now_sys,
    );
}

fn sweep_workspace_containers(
    project_path: &Path,
    expected_project_id: (u64, u64),
    containers: &[&str],
    days: u64,
    prefix_filter: Option<&str>,
    protected_names: &HashSet<String>,
    now_sys: std::time::SystemTime,
) {
    let Ok(proj_dir) = ambient(project_path) else { return };
    let Ok(proj_file) = proj_dir.try_clone().map(|d| d.into_std_file()) else { return };
    let Ok(actual_id) = identify(&proj_file) else { return };
    if (actual_id.device, actual_id.inode) != expected_project_id
        || directory_current(project_path, &proj_dir).is_err()
    {
        return;
    }
    let max_age = std::time::Duration::from_secs(days.saturating_mul(86_400));
    for &cname in containers {
        let Ok(Some(container)) = child(&proj_dir, cname) else { continue };
        let container_path = project_path.join(cname);
        if directory_current(&container_path, &container).is_err() {
            continue;
        }
        sweep_children_in_dir(&container, max_age, prefix_filter, protected_names, now_sys);
    }
}

fn sweep_workspace_root_prefixed(
    project_path: &Path,
    expected_project_id: (u64, u64),
    prefix: &str,
    days: u64,
    now_sys: std::time::SystemTime,
) {
    let Ok(proj_dir) = ambient(project_path) else { return };
    let Ok(proj_file) = proj_dir.try_clone().map(|d| d.into_std_file()) else { return };
    let Ok(actual_id) = identify(&proj_file) else { return };
    if (actual_id.device, actual_id.inode) != expected_project_id
        || directory_current(project_path, &proj_dir).is_err()
    {
        return;
    }
    let max_age = std::time::Duration::from_secs(days.saturating_mul(86_400));
    sweep_children_in_dir(&proj_dir, max_age, Some(prefix), &HashSet::new(), now_sys);
}

fn allowed_scratch_file(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    if low == ".ds_store" {
        return true;
    }
    if low.starts_with('.') {
        return false;
    }
    [
        ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".mp4", ".mov", ".json", ".txt", ".md",
        ".html", ".log", ".csv",
    ]
    .iter()
    .any(|ext| low.ends_with(ext))
}

fn inspect_expired_subtree(
    dir: &Dir,
    cutoff: std::time::SystemTime,
    visited: &mut usize,
) -> bool {
    const NODE_CAP: usize = 10_000;
    let Ok(entries) = dir.entries() else { return false };
    for item in entries {
        *visited += 1;
        if *visited > NODE_CAP {
            return false;
        }
        let Ok(entry) = item else { return false };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { return false };
        let Ok(ft) = entry.file_type() else { return false };
        if ft.is_symlink() {
            return false;
        }
        let Ok(meta) = dir.symlink_metadata(name) else { return false };
        let Ok(mtime) = meta.modified().map(|t| t.into_std()) else { return false };
        if ft.is_dir() {
            if name.starts_with('.') {
                return false;
            }
            let Ok(sub) = dir.open_dir_nofollow(name) else { return false };
            if !inspect_expired_subtree(&sub, cutoff, visited) {
                return false;
            }
        } else if ft.is_file() {
            if !allowed_scratch_file(name) {
                return false;
            }
            if mtime >= cutoff {
                return false;
            }
            if metadata_single_link_file(dir, name).is_err() { return false; }
        } else {
            return false;
        }
    }
    true
}

fn metadata_single_link_file(dir: &Dir, name: &str) -> Result<(), ()> {
    use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
    let mut opts = cap_std::fs::OpenOptions::new();
    opts.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK);
    }
    let file = dir.open_with(name, &opts).map_err(|_| ())?.into_std();
    let id = identify(&file).map_err(|_| ())?;
    if id.links != 1 {
        return Err(());
    }
    Ok(())
}

fn remove_verified_subtree(dir: &Dir, cutoff: std::time::SystemTime) -> bool {
    let Ok(entries) = dir.entries() else { return false };
    let mut ok = true;
    for item in entries {
        let Ok(entry) = item else { ok = false; continue };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { ok = false; continue };
        let Ok(ft) = entry.file_type() else { ok = false; continue };
        if ft.is_symlink() {
            ok = false;
            continue;
        }
        if ft.is_dir() {
            let Ok(sub) = dir.open_dir_nofollow(name) else { ok = false; continue };
            let child_ok = remove_verified_subtree(&sub, cutoff);
            drop(sub);
            if child_ok {
                if dir.remove_dir(name).is_err() {
                    ok = false;
                }
            } else {
                ok = false;
            }
        } else if ft.is_file() {
            let Ok(meta) = dir.symlink_metadata(name) else { ok = false; continue };
            let Ok(mtime) = meta.modified().map(|t| t.into_std()) else { ok = false; continue };
            if allowed_scratch_file(name) && mtime < cutoff && metadata_single_link_file(dir, name).is_ok() {
                if dir.remove_file(name).is_err() {
                    ok = false;
                }
            } else {
                ok = false;
            }
        } else {
            ok = false;
        }
    }
    ok
}

fn sweep_children_in_dir(
    container: &Dir,
    max_age: std::time::Duration,
    prefix_filter: Option<&str>,
    protected_names: &HashSet<String>,
    now_sys: std::time::SystemTime,
) {
    let Some(cutoff) = now_sys.checked_sub(max_age) else { return };
    let Ok(entries) = container.entries() else { return };
    for item in entries {
        let Ok(entry) = item else { continue };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        if name.starts_with('.')
            || name == "project.json"
            || name == "商品"
            || name == "店铺窗口.json"
            || protected_names.contains(name)
        {
            continue;
        }
        if let Some(prefix) = prefix_filter {
            if !name.starts_with(prefix) {
                continue;
            }
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let Ok(meta) = container.symlink_metadata(name) else { continue };
        let Ok(dir_mtime) = meta.modified().map(|t| t.into_std()) else { continue };
        if dir_mtime >= cutoff {
            continue;
        }
        let Ok(sub) = container.open_dir_nofollow(name) else { continue };
        let mut visited = 0usize;
        let expired = inspect_expired_subtree(&sub, cutoff, &mut visited);
        if expired && visited > 0 {
            let cleaned = remove_verified_subtree(&sub, cutoff);
            drop(sub);
            if cleaned {
                let _ = container.remove_dir(name);
            }
        } else if expired && visited == 0 {
            drop(sub);
            let _ = container.remove_dir(name);
        }
    }
}

pub(super) fn automatic(
    root: &Path,
    workspace: &crate::workspace::Workspace,
) -> Result<Option<String>, String> {
    let Some(days) = workspace.rongjing_automatic_cache_days()? else {
        return Ok(None);
    };
    if std::fs::symlink_metadata(root.join("derived-previews"))
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        return Ok(None);
    }
    let plan = prepare(root, days, (0, 0), false)?;
    let mut retained = plan["stats"]["rejectedCount"].as_u64().unwrap_or(0);
    if let Some(id) = plan["planId"].as_str() {
        let receipt = commit(root, &json!({"planId":id,"confirm":true}))?;
        retained += receipt["errors"]
            .as_array()
            .map_or(0, |errors| errors.len() as u64);
    }
    Ok((retained > 0).then(|| "部分旧预览缓存已保留，可在「预览缓存」中核对。".to_owned()))
}

fn prepare(root: &Path, days: u64, live: (usize, u64), save_empty: bool) -> Result<Value, String> {
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _lock = backup::archive_lock(&anchor)?;
    backup::ensure_ready(&anchor)?;
    let (stats, entries) = scan(root, days, live)?;
    if !save_empty && entries.is_empty() {
        return Ok(json!({"stats":stats}));
    }
    let id = Uuid::new_v4().to_string();
    let public = json!({"planId":id,"days":days,"expiresAt":now()+300_000,"stats":stats,
        "entries":entries.iter().map(|entry|json!({"id":entry.id,"bytes":entry.bytes})).collect::<Vec<_>>()});
    let directory = ensure_directory(root, PLAN_DIR)?;
    let record = json!({"engine":"rust-v1","public":public,"entries":entries,"consumed":false});
    let bytes = record.to_string();
    if bytes.len() as u64 > PLAN_CAP {
        return Err("清理预览条目过多，请增加保留天数后重试".into());
    }
    super::write_new(&directory.join(format!("{id}.json")), bytes.as_bytes())?;
    Ok(public)
}

pub(super) fn commit(root: &Path, input: &Value) -> Result<Value, String> {
    if input["confirm"] != true {
        return Err("请确认清理预览中的缓存".into());
    }
    let id = input["planId"]
        .as_str()
        .filter(|id| valid_id(id))
        .ok_or("清理预览编号无效")?;
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _lock = backup::archive_lock(&anchor)?;
    backup::ensure_ready(&anchor)?;
    let plans = child(&anchor, PLAN_DIR)?.ok_or("请重新生成清理预览")?;
    let plan_path = root.join(PLAN_DIR);
    directory_current(&plan_path, &plans)?;
    let mut record: Value =
        serde_json::from_slice(&read_limited(&plans, &format!("{id}.json"), PLAN_CAP)?)
            .map_err(|_| "清理计划无法读取")?;
    let public = &record["public"];
    let checked_at = now();
    if record["engine"] != "rust-v1"
        || record["consumed"] != false
        || public["planId"] != id
        || public["expiresAt"]
            .as_u64()
            .is_none_or(|expires| expires <= checked_at)
    {
        return Err("清理计划无效或已过期，请重新预览".into());
    }
    let cutoff = checked_at.saturating_sub(days(&public["days"])? * DAY);
    let total = public["stats"]["totalCount"]
        .as_u64()
        .ok_or("清理统计无效")?;
    let rejected = public["stats"]["rejectedCount"]
        .as_u64()
        .ok_or("清理统计无效")?;
    let displayed = public["entries"].clone();
    let entries: Vec<Entry> =
        serde_json::from_value(record["entries"].take()).map_err(|_| "清理计划条目无效")?;
    let mut ids = HashSet::new();
    if entries.is_empty()
        || entries.iter().any(|entry| {
            !valid_id(&entry.id) || entry.created_at >= cutoff || !ids.insert(&entry.id)
        })
        || displayed
            != json!(entries
                .iter()
                .map(|e| json!({"id":e.id,"bytes":e.bytes}))
                .collect::<Vec<_>>())
    {
        return Err("清理计划条目无效，请重新预览".into());
    }
    let caches = child(&anchor, "derived-previews")?.ok_or("预览缓存目录已变化，请重新预览")?;
    let cache_path = root.join("derived-previews");
    directory_current(&cache_path, &caches)?;
    active_records(root, &anchor, checked_at)?;

    // A private destination also records single use before the first move.
    create_private(&plans, id).map_err(|error| match error.kind() {
        ErrorKind::AlreadyExists => "清理计划已使用，请重新预览",
        _ => "无法登记缓存清理，请重试",
    })?;
    let staging = child(&plans, id)?.ok_or("清理暂存目录已变化")?;
    let staging_path = plan_path.join(id);
    let mut removed_count = 0u64;
    let mut removed_bytes = 0u64;
    let mut errors = Vec::new();
    for expected in entries {
        let result = (|| -> Result<(), String> {
            if entry(&cache_path, &caches, &expected.id, now())
                .ok()
                .as_ref()
                != Some(&expected)
                || active_records(root, &anchor, now())?.contains(&expected.id)
            {
                return Err("已变化或正在使用，已保留".into());
            }
            let source = child(&caches, &expected.id)?.ok_or("预览目录已变化")?;
            directory_current(&cache_path.join(&expected.id), &source)?;
            directory_current(&staging_path, &staging)?;
            apply_entry(
                source,
                &staging,
                &staging_path,
                &expected,
                &mut removed_bytes,
            )
        })();
        match result {
            Ok(()) => removed_count += 1,
            Err(error) => errors.push(format!("{} 清理未完成。{error}", expected.id)),
        }
    }
    Ok(
        json!({"removedCount":removed_count,"removedBytes":removed_bytes,
        "retainedCount":total.saturating_add(rejected).saturating_sub(removed_count),"errors":errors}),
    )
}

fn create_private(parent: &Dir, name: &str) -> io::Result<()> {
    let builder = DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use cap_std::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    parent.create_dir_with(name, &builder)
}

fn apply_entry(
    source: Dir,
    staging: &Dir,
    path: &Path,
    expected: &Entry,
    removed_bytes: &mut u64,
) -> Result<(), String> {
    let identity = identify(
        &source
            .try_clone()
            .map_err(|_| "预览身份无法读取")?
            .into_std_file(),
    )
    .map_err(|_| "预览身份无法读取")?;
    if identity != expected.directory {
        return Err("原预览目录身份已变化".into());
    }
    let slot = format!("{}-{}", expected.id, Uuid::new_v4().simple());
    create_private(staging, &slot).map_err(|_| "预览暂存无法建立")?;
    let target = child(staging, &slot)?.ok_or("预览暂存已变化")?;
    let mut claimed = Vec::new();
    let result = (|| -> Result<(), String> {
        let mut verified = Vec::new();
        let names = expected
            .files
            .keys()
            .map(String::as_str)
            .filter(|name| *name != "manifest.json")
            .chain(std::iter::once("manifest.json"));
        for name in names {
            move_noclobber(&source, &target, name).map_err(|_| "预览文件暂存失败")?;
            claimed.push(name);
            let record = &expected.files[name];
            let file = open_claimed(&target, name)?;
            if capture_open(&file, ENTRY_CAP)? != *record {
                return Err("暂存的预览与清单不符".into());
            }
            verified.push((name, file, record));
        }
        if source
            .entries()
            .map_err(|_| "预览目录无法复核")?
            .next()
            .is_some()
        {
            return Err("出现清单外的文件，已保留".into());
        }
        directory_current(&path.join(&slot), &target)?;
        for (name, file, record) in verified {
            remove_claimed(&target, name, file, record)?;
            claimed.retain(|pending| *pending != name);
            *removed_bytes = removed_bytes.saturating_add(record.bytes);
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut recovered = true;
        for name in claimed {
            if move_noclobber(&target, &source, name).is_err() {
                recovered = false;
            }
        }
        if !recovered {
            let plan = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            return Err(format!("{error}。剩余文件保留于 {PLAN_DIR}/{plan}/{slot}"));
        }
        let _ = target.remove_open_dir();
        return Err(error);
    }
    let _ = target.remove_open_dir();
    source
        .remove_open_dir()
        .map_err(|_| "预览文件已清理，原目录仍保留".into())
}

#[cfg(not(windows))]
fn open_claimed(dir: &Dir, name: &str) -> Result<File, String> {
    metadata(dir, name, ENTRY_CAP)
}

#[cfg(windows)]
fn open_claimed(dir: &Dir, name: &str) -> Result<File, String> {
    use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
    use cap_std::fs::{OpenOptions, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
    const DELETE_ACCESS: u32 = 0x0001_0000;
    const GENERIC_READ_ACCESS: u32 = 0x8000_0000;
    let mut options = OpenOptions::new();
    options
        .read(true)
        .follow(FollowSymlinks::No)
        .access_mode(GENERIC_READ_ACCESS | DELETE_ACCESS)
        .share_mode(FILE_SHARE_READ);
    dir.open_with(name, &options)
        .map(|file| file.into_std())
        .map_err(|_| "暂存预览无法独占写入与移动权限".into())
}

#[cfg(not(windows))]
fn remove_claimed(dir: &Dir, name: &str, file: File, record: &Record) -> Result<(), String> {
    let current = metadata(dir, name, ENTRY_CAP)?;
    if stamp(&current)? != (record.identity.clone(), record.bytes, record.modified_ns)
        || identify(&file).map_err(|_| "预览身份无法读取")? != record.identity
    {
        return Err("暂存的预览身份已变化".into());
    }
    dir.remove_file(name).map_err(|_| "预览文件未能清理".into())
}

#[cfg(windows)]
fn remove_claimed(_: &Dir, _: &str, file: File, _: &Record) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if result == 0 {
        return Err("预览文件未能清理".into());
    }
    Ok(())
}

fn scan(
    root: &Path,
    days: u64,
    (live_count, live_bytes): (usize, u64),
) -> Result<(Stats, Vec<Entry>), String> {
    let mut stats = Stats {
        total_count: live_count,
        total_bytes: live_bytes,
        active_count: live_count,
        ..Stats::default()
    };
    if std::fs::symlink_metadata(root).is_err_and(|error| error.kind() == ErrorKind::NotFound) {
        return Ok((stats, Vec::new()));
    }
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let now = now();
    let active = active_records(root, &anchor, now)?;
    let Some(caches) = child(&anchor, "derived-previews")? else {
        return Ok((stats, Vec::new()));
    };
    let path = root.join("derived-previews");
    directory_current(&path, &caches)?;
    let mut expired = Vec::new();
    let cutoff = now.saturating_sub(days * DAY);
    for next in caches.entries().map_err(|_| "缓存目录无法读取")? {
        let name = next.map_err(|_| "缓存目录无法读取")?.file_name();
        let candidate = name
            .to_str()
            .and_then(|id| entry(&path, &caches, id, now).ok());
        let Some(entry) = candidate else {
            stats.rejected_count += 1;
            continue;
        };
        stats.total_count += 1;
        stats.total_bytes = stats.total_bytes.saturating_add(entry.bytes);
        if active.contains(&entry.id) {
            stats.active_count += 1;
        } else if entry.created_at < cutoff {
            stats.expired_count += 1;
            stats.expired_bytes = stats.expired_bytes.saturating_add(entry.bytes);
            expired.push(entry);
        }
    }
    expired.sort_by(|a, b| a.id.cmp(&b.id));
    Ok((stats, expired))
}

fn active_records(root: &Path, anchor: &Dir, now: u64) -> Result<HashSet<String>, String> {
    let mut active = HashSet::new();
    let Some(activities) = child(anchor, "activities")? else {
        return Ok(active);
    };
    directory_current(&root.join("activities"), &activities)?;
    for next in activities.entries().map_err(|_| "缓存占用记录无法读取")? {
        let name = next.map_err(|_| "缓存占用记录无法读取")?.file_name();
        let Some((file, id)) = name
            .to_str()
            .and_then(|file| file.strip_suffix(".json").map(|id| (file, id)))
        else {
            continue;
        };
        let value: Value = serde_json::from_slice(&read_limited(&activities, file, 4096)?)
            .map_err(|_| "预览占用记录格式无效")?;
        let pid = value["pid"]
            .as_u64()
            .filter(|pid| (1..=i32::MAX as u64).contains(pid))
            .ok_or("预览占用进程无效")? as u32;
        let expiration = value["expiresAt"].as_u64().ok_or("预览占用期限无效")?;
        if !valid_id(id)
            || value["id"] != id
            || !matches!(
                value["kind"].as_str(),
                Some("task" | "preview-generation" | "preview-playback")
            )
            || !matches!(value["state"].as_str(), Some("active" | "finished"))
        {
            return Err("预览占用记录无效，请先检查数据目录".into());
        }
        if value["state"] == "active"
            && expiration > now
            && !process_exited(pid)
        {
            active.insert(id.to_owned());
        }
    }
    Ok(active)
}

fn process_exited(pid: u32) -> bool {
    if pid == 0 {
        return true;
    }
    #[cfg(unix)]
    {
        let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if result == 0 {
            return false;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return true;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            ok == 0 || code != STILL_ACTIVE as u32
        }
    }
}

fn entry(parent: &Path, caches: &Dir, id: &str, now: u64) -> Result<Entry, String> {
    if !valid_id(id) {
        return Err("预览缓存标识无效".into());
    }
    let directory = child(caches, id)?.ok_or("预览目录不存在")?;
    let location = parent.join(id);
    directory_current(&location, &directory)?;
    let identity = identify(
        &directory
            .try_clone()
            .map_err(|_| "无法核对预览目录")?
            .into_std_file(),
    )
    .map_err(|_| "无法核对预览目录")?;
    let raw = read_limited(&directory, "manifest.json", 16_384)?;
    let manifest: Value = serde_json::from_slice(&raw).map_err(|_| "预览清单格式无效")?;
    let created = manifest["createdAt"]
        .as_u64()
        .filter(|value| *value <= now)
        .ok_or("预览日期无效")?;
    if manifest["kind"] != "tuyan-rongjing-preview" || manifest["id"] != id {
        return Err("预览归属无效".into());
    }
    let records = manifest_files(&manifest)?;
    let mut expected: HashSet<_> = records.iter().map(|(name, _, _)| *name).collect();
    expected.insert("manifest.json");
    let mut actual = HashSet::new();
    for file in directory.entries().map_err(|_| "预览文件无法读取")? {
        let name = file.map_err(|_| "预览文件无法读取")?.file_name();
        actual.insert(name.into_string().map_err(|_| "预览文件名称无效")?);
    }
    if actual.len() != expected.len() || actual.iter().any(|name| !expected.contains(name.as_str()))
    {
        return Err("预览目录有未知内容".into());
    }
    let mut files = BTreeMap::new();
    let actual_manifest = capture(&directory, "manifest.json", 16_384)?;
    if actual_manifest.sha256 != format!("{:x}", sha2::Sha256::digest(raw)) {
        return Err("预览清单在读取时发生变化".into());
    }
    files.insert("manifest.json".to_owned(), actual_manifest);
    for (name, sha, bytes) in records {
        let record = capture(&directory, name, ENTRY_CAP)?;
        if record.sha256 != sha || bytes.is_some_and(|bytes| bytes != record.bytes) {
            return Err("预览内容与清单不符".into());
        }
        files.insert(name.to_owned(), record);
    }
    directory_current(&location, &directory)?;
    let bytes = files.values().map(|record| record.bytes).sum();
    Ok(Entry {
        id: id.into(),
        created_at: created,
        bytes,
        directory: identity,
        files,
    })
}

fn manifest_files(manifest: &Value) -> Result<Vec<(&str, &str, Option<u64>)>, String> {
    match manifest.get("version") {
        None if exact(manifest, &["kind", "id", "createdAt", "sha256"]) => {
            let sha = manifest["sha256"]
                .as_str()
                .filter(|value| digest(value))
                .ok_or("旧预览摘要无效")?;
            Ok(vec![("preview.png", sha, None)])
        }
        Some(version)
            if *version == 2
                && exact(
                    manifest,
                    &["kind", "version", "type", "id", "createdAt", "files"],
                ) =>
        {
            let names: &[&str] = match manifest["type"].as_str() {
                Some("dewatermark") => &["original.png", "preview.png"],
                Some("page-video") => &["preview.mp4"],
                _ => return Err("预览格式无效".into()),
            };
            let files = manifest["files"]
                .as_array()
                .filter(|files| files.len() == names.len())
                .ok_or("预览文件集合无效")?;
            let mut checked = HashSet::new();
            files
                .iter()
                .map(|file| {
                    if !exact(file, &["name", "sha256", "bytes"]) {
                        return Err("预览文件字段无效".into());
                    }
                    let name = file["name"]
                        .as_str()
                        .filter(|name| names.contains(name) && checked.insert(*name))
                        .ok_or("预览文件名无效")?;
                    let sha = file["sha256"]
                        .as_str()
                        .filter(|sha| digest(sha))
                        .ok_or("预览文件摘要无效")?;
                    let bytes = file["bytes"].as_u64().ok_or("预览文件大小无效")?;
                    Ok((name, sha, Some(bytes)))
                })
                .collect()
        }
        _ => Err("预览清单版本无效".into()),
    }
}

fn capture(dir: &Dir, name: &str, limit: u64) -> Result<Record, String> {
    let file = metadata(dir, name, limit)?;
    let record = capture_open(&file, limit)?;
    let current = metadata(dir, name, limit)?;
    if stamp(&current)? != (record.identity.clone(), record.bytes, record.modified_ns) {
        return Err("预览在读取时发生变化".into());
    }
    Ok(record)
}

fn capture_open(file: &File, limit: u64) -> Result<Record, String> {
    let (identity, bytes, modified_ns) = stamp(file)?;
    if !(1..=limit).contains(&bytes) {
        return Err("预览大小超出范围".into());
    }
    let sha256 =
        music::hash_copy(file.take(limit + 1), io::sink()).map_err(|_| "预览摘要无法读取")?;
    if stamp(file)? != (identity.clone(), bytes, modified_ns) {
        return Err("预览在读取时发生变化".into());
    }
    Ok(Record {
        identity,
        bytes,
        modified_ns,
        sha256,
    })
}

fn stamp(file: &File) -> Result<(Identity, u64, u64), String> {
    let identity = identify(file).map_err(|_| "预览身份无法读回")?;
    let metadata = file.metadata().map_err(|_| "预览头无法读取")?;
    if !metadata.is_file() || identity.links != 1 {
        return Err("预览文件身份无效".into());
    }
    let modified_ns = metadata
        .modified()
        .map_err(|_| "预览修改时间无效")?
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|time| u64::try_from(time.as_nanos()).ok())
        .ok_or("预览修改时间无效")?;
    Ok((identity, metadata.len(), modified_ns))
}

fn exact(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|fields| {
        fields.len() == keys.len() && keys.iter().all(|key| fields.contains_key(*key))
    })
}
fn valid_id(input: &str) -> bool {
    Uuid::parse_str(input).is_ok_and(|uuid| {
        uuid.get_version() == Some(Version::Random)
            && uuid.get_variant() == uuid::Variant::RFC4122
            && uuid.to_string() == input
    })
}
fn digest(input: &str) -> bool {
    input.len() == 64
        && input
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn now() -> u64 {
    time::OffsetDateTime::now_utc().unix_timestamp().max(0) as u64 * 1000
}

#[cfg(test)]
#[test]
fn rongjing_cache_preview_and_commit_only_clean_confirmed_unchanged_previews() {
    let store = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(store.path()).unwrap();
    let cache = ensure_directory(&root, "derived-previews").unwrap();
    let old = now() - 35 * DAY;
    let add = |extra: bool| {
        let id = Uuid::new_v4().to_string();
        let entry = ensure_directory(&cache, &id).unwrap();
        let file = entry.join("preview.png");
        image::RgbImage::from_pixel(2, 2, image::Rgb([15, 30, 40]))
            .save(&file)
            .unwrap();
        let sha = format!("{:x}", sha2::Sha256::digest(std::fs::read(&file).unwrap()));
        let value = json!({"kind":"tuyan-rongjing-preview","id":id,"createdAt":old,"sha256":sha});
        std::fs::write(entry.join("manifest.json"), value.to_string()).unwrap();
        if extra {
            std::fs::write(entry.join("unmanaged.txt"), "fixture").unwrap();
        }
        id
    };
    let expired = add(false);
    let active = add(false);
    let unknown = add(true);
    let activities = ensure_directory(&root, "activities").unwrap();
    std::fs::write(activities.join(format!("{active}.json")),json!({
        "id":active,"pid":std::process::id(),"kind":"preview-playback","state":"active","expiresAt":now()+20_000
    }).to_string()).unwrap();
    let confirmed = preview(&root, 30, (2, 500)).unwrap();
    assert_eq!(confirmed["stats"]["totalCount"], 4);
    assert_eq!(confirmed["stats"]["expiredCount"], 1);
    assert_eq!(confirmed["stats"]["activeCount"], 3);
    assert_eq!(confirmed["stats"]["rejectedCount"], 1);
    assert_eq!(confirmed["entries"][0]["id"], expired);
    assert!(
        cache.join(&expired).is_dir()
            && cache.join(&active).is_dir()
            && cache.join(&unknown).is_dir()
    );
    let changed = add(false);
    let late_playback = add(false);
    let planned = preview(&root, 30, (2, 500)).unwrap();
    assert_eq!(planned["stats"]["expiredCount"], 3);
    let late_cache = add(false);
    let changed_file = cache.join(&changed).join("preview.png");
    let caches = ambient(&cache).unwrap();
    let frozen = entry(&cache, &caches, &changed, now()).unwrap();
    std::fs::write(&changed_file, b"changed after preview").unwrap();
    let staging = ensure_directory(&root, "fixture-staging").unwrap();
    let mut removed = 0;
    assert!(apply_entry(
        child(&caches, &changed).unwrap().unwrap(),
        &ambient(&staging).unwrap(),
        &staging,
        &frozen,
        &mut removed,
    )
    .is_err());
    assert_eq!(removed, 0);
    assert_eq!(
        std::fs::read(&changed_file).unwrap(),
        b"changed after preview"
    );
    assert_eq!(std::fs::read_dir(staging).unwrap().count(), 0);
    std::fs::write(
        activities.join(format!("{late_playback}.json")),
        json!({
            "id":late_playback,"pid":std::process::id(),"kind":"preview-playback",
            "state":"active","expiresAt":now()+20_000
        })
        .to_string(),
    )
    .unwrap();
    let mut input = json!({"planId":planned["planId"],"confirm":false});
    assert!(commit(&root, &input).is_err());
    assert!(cache.join(&expired).is_dir());
    input["confirm"] = true.into();
    let receipt = commit(&root, &input).unwrap();
    assert_eq!(receipt["removedCount"], 1);
    assert_eq!(receipt["removedBytes"], confirmed["stats"]["expiredBytes"]);
    assert_eq!(receipt["errors"].as_array().unwrap().len(), 2);
    assert!(!cache.join(expired).exists());
    assert_eq!(
        std::fs::read(changed_file).unwrap(),
        b"changed after preview"
    );
    for id in [&active, &unknown, &late_playback, &late_cache] {
        assert!(cache.join(id).is_dir());
    }
    assert!(commit(&root, &input).unwrap_err().contains("已使用"));

    let workspace = crate::workspace::Workspace::new(root.clone(), root.join("projects"));
    assert_eq!(
        workspace.rongjing_cache_preferences().unwrap(),
        json!({"autoCleanup":true,"retentionDays":7})
    );
    let state = ensure_directory(&root, "state")
        .unwrap()
        .join("settings.json");
    let explicit_off = json!({"integrations":{"rongjing":{"cache":{"autoCleanup":false,"retentionDays":30}}}});
    std::fs::write(&state, explicit_off.to_string()).unwrap();
    assert_eq!(
        workspace.rongjing_cache_preferences().unwrap(),
        json!({"autoCleanup":false,"retentionDays":30})
    );
    assert!(automatic(&root, &workspace).unwrap().is_none());
    assert!(cache.join(&late_cache).is_dir());
    let missing_days = json!({"integrations":{"rongjing":{"cache":{"autoCleanup":true}}}});
    std::fs::write(&state, missing_days.to_string()).unwrap();
    assert_eq!(
        workspace.rongjing_cache_preferences().unwrap()["autoCleanup"],
        false
    );
    assert!(automatic(&root, &workspace).is_err());
    assert!(cache.join(&late_cache).is_dir());
    let previous = json!({"integrations":{"rongjing":{
        "cache":{"autoCleanup":true,"retentionDays":60,"unrelated":"keep"},
        "ai":{"model":"fixture"}}
    }});
    std::fs::write(&state, previous.to_string()).unwrap();
    assert_eq!(
        workspace.rongjing_cache_preferences().unwrap(),
        json!({"autoCleanup":true,"retentionDays":60})
    );
    automatic(&root, &workspace).unwrap();
    assert!(cache.join(&late_cache).is_dir());
    let policy = json!({"autoCleanup":true,"retentionDays":30});
    assert_eq!(
        workspace.save_rongjing_cache_preferences(&policy).unwrap(),
        policy
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(state).unwrap()).unwrap();
    assert_eq!(
        saved["integrations"]["rongjing"]["ai"],
        previous["integrations"]["rongjing"]["ai"]
    );
    assert_eq!(
        saved["integrations"]["rongjing"]["cache"]["unrelated"],
        "keep"
    );
    assert!(automatic(&root, &workspace).unwrap().is_some());
    assert!(!cache.join(late_cache).exists());
    for id in [active, unknown, late_playback] {
        assert!(cache.join(id).is_dir());
    }

    // Verify managed business scratch sweep cleans expired batches in visuals/exports/tmp/runs-term-* while protecting project.json & 商品/
    let proj_dir = root.join("biz_rongjing");
    std::fs::create_dir_all(proj_dir.join("visuals/old-delivered-batch")).unwrap();
    std::fs::create_dir_all(proj_dir.join("visuals/old-undelivered-gui-batch")).unwrap();
    std::fs::create_dir_all(proj_dir.join("visuals/fresh-batch")).unwrap();
    std::fs::create_dir_all(proj_dir.join("exports/user-export")).unwrap();
    std::fs::create_dir_all(proj_dir.join(".rongjing/job-history")).unwrap();
    std::fs::write(proj_dir.join("project.json"), "{}").unwrap();
    let old_img = proj_dir.join("visuals/old-delivered-batch/1.jpg");
    let old_gui_img = proj_dir.join("visuals/old-undelivered-gui-batch/1.jpg");
    let old_export = proj_dir.join("exports/user-export/1.jpg");
    std::fs::write(&old_img, b"jpeg").unwrap();
    std::fs::write(&old_gui_img, b"gui-only").unwrap();
    std::fs::write(&old_export, b"exported").unwrap();
    std::fs::write(proj_dir.join("visuals/fresh-batch/1.jpg"), b"fresh").unwrap();
    std::fs::write(
        proj_dir.join(".rongjing/job-history/11111111-1111-4111-8111-111111111111.json"),
        json!({
            "status": "completed",
            "outputDirectory": "/tmp/external-out",
            "results": [{"projectImagePath": "visuals/old-delivered-batch/1.jpg", "imagePath": "1.jpg"}]
        }).to_string(),
    ).unwrap();
    std::fs::write(
        proj_dir.join(".rongjing/job-history/22222222-2222-4222-8222-222222222222.json"),
        json!({
            "status": "completed",
            "outputDirectory": null,
            "results": [{"imagePath": "visuals/old-undelivered-gui-batch/1.jpg"}]
        }).to_string(),
    ).unwrap();
    let ten_days_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(10 * 86_400);
    for f in [&old_img, &old_gui_img, &old_export] {
        File::options().write(true).open(f).unwrap().set_times(std::fs::FileTimes::new().set_modified(ten_days_ago)).unwrap();
    }
    for d in [
        proj_dir.join("visuals/old-delivered-batch"),
        proj_dir.join("visuals/old-undelivered-gui-batch"),
        proj_dir.join("exports/user-export"),
    ] {
        File::options().read(true).open(d).unwrap().set_times(std::fs::FileTimes::new().set_modified(ten_days_ago)).ok();
    }
    let pid = identify(&File::open(&proj_dir).unwrap()).unwrap();
    let future_now = std::time::SystemTime::now() + std::time::Duration::from_secs(11 * 86_400);
    File::options().write(true).open(proj_dir.join("visuals/fresh-batch/1.jpg")).unwrap().set_times(std::fs::FileTimes::new().set_modified(future_now)).unwrap();
    sweep_rongjing_visuals_scratch(&proj_dir, (pid.device, pid.inode), 7, future_now);
    assert!(!proj_dir.join("visuals/old-delivered-batch").exists(), "externally delivered redundant visuals copy should be cleaned");
    assert!(old_gui_img.is_file(), "undelivered GUI job-history visuals must be protected");
    assert!(old_export.is_file(), "exports directory must not be silently auto-deleted");
    assert!(proj_dir.join("visuals/fresh-batch/1.jpg").is_file());
    assert!(proj_dir.join("visuals").is_dir());
    assert!(proj_dir.join("project.json").is_file());
}
