use super::{backup, fold, now_ms, prepare, verified_entry, Prepared, MAX_METADATA};
use crate::backend::products::{
    ambient, child, directory_current, ensure_dir, metadata, read_limited, write_new,
};
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, ErrorKind},
    path::Path,
};
use uuid::Uuid;
use zip::ZipArchive;

const GROUPS: [&str; 3] = ["templates", "backgrounds", "collages"];
const JOURNAL_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Fingerprint {
    bytes: u64,
    sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    name: String,
    checksum: Fingerprint,
}

#[derive(Default, Serialize, Deserialize)]
struct Change {
    before: Option<Record>,
    after: Option<Record>,
}

pub(in crate::backend::rongjing) fn pending(root: &Path) -> Result<Value, String> {
    if std::fs::symlink_metadata(root).is_err_and(|error| error.kind() == ErrorKind::NotFound) {
        return Ok(json!({"restores":[]}));
    }
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let Some(transactions) = child(&anchor, "restore-transactions")? else {
        return Ok(json!({"restores":[]}));
    };
    directory_current(&root.join("restore-transactions"), &transactions)?;
    let mut output = Vec::new();
    for entry in transactions.entries().map_err(|_| "恢复状态无法读取")? {
        let name = entry.map_err(|_| "恢复状态无法读取")?.file_name();
        let Some(id) = name.to_str().filter(|id| valid_id(id)) else {
            continue;
        };
        let Some(directory) = child(&transactions, id)? else {
            continue;
        };
        let path = root.join("restore-transactions").join(id);
        directory_current(&path, &directory)?;
        if directory
            .symlink_metadata("journal.json")
            .is_err_and(|error| error.kind() == ErrorKind::NotFound)
        {
            continue;
        }
        let journal = read_journal(&directory, id)?;
        if terminal(&journal) {
            continue;
        }
        let supported = journal["engine"] == "rust-v1"
            && matches!(
                journal["status"].as_str(),
                Some("applying" | "preferences" | "rolling_back" | "recovery_required")
            );
        output.push(json!({"transactionId":id,"status":journal["status"],"canRollback":supported}));
    }
    output.sort_by(|left, right| {
        left["transactionId"]
            .as_str()
            .cmp(&right["transactionId"].as_str())
    });
    Ok(json!({"restores":output}))
}

pub(in crate::backend::rongjing) fn recover(
    root: &Path,
    current: &Value,
    input: &Value,
    preferences: impl FnOnce(&Value, &Value) -> Result<(), String>,
) -> Result<Value, String> {
    if input["confirm"] != true || input["otherInstancesClosed"] != true {
        return Err("请确认恢复编号，并退出其他工作台版本".into());
    }
    let id = input["transactionId"]
        .as_str()
        .filter(|id| valid_id(id))
        .ok_or("请选择未完成的恢复")?;
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _lock = backup::archive_lock(&anchor)?;
    let transactions = child(&anchor, "restore-transactions")?.ok_or("恢复记录不存在")?;
    directory_current(&root.join("restore-transactions"), &transactions)?;
    let transaction = child(&transactions, id)?.ok_or("恢复记录不存在")?;
    let path = root.join("restore-transactions").join(id);
    directory_current(&path, &transaction)?;
    let mut journal = read_journal(&transaction, id)?;
    if journal["engine"] != "rust-v1" {
        return Err("请在原工作台版本处理这份恢复记录".into());
    }
    if journal["status"] == "restored" {
        return Err("此恢复已完成，请用备份重新选择要恢复的资料".into());
    }
    if journal["status"] == "rolled_back" {
        return Ok(json!({"transactionId":id,"status":"rolled_back","counts":journal["counts"]}));
    }
    if !matches!(
        journal["status"].as_str(),
        Some("applying" | "preferences" | "rolling_back" | "recovery_required")
    ) {
        return Err("恢复记录状态无效".into());
    }
    let before = super::preferences(&journal["preferences"]["before"])?;
    let after = super::preferences(&journal["preferences"]["after"])?;
    if *current != before && *current != after {
        return Err("融景偏好已被修改，保留现场供核对".into());
    }
    let changes = changes_from(&journal)?;
    for role in ["before", "aborted"] {
        let directory = child(&transaction, role)?.ok_or("恢复副本目录缺失")?;
        directory_current(&path.join(role), &directory)?;
    }
    let record = path.join("journal.json");
    journal["status"] = json!("rolling_back");
    persist(&record, &journal)?;
    let result = (|| -> Result<(), String> {
        rollback(root, &path.join("before"), &path.join("aborted"), &changes)?;
        verify_rolled_back(root, &changes)?;
        let inventory = counts(root)?;
        preferences(current, &before)?;
        journal["counts"] = inventory;
        Ok(())
    })();
    let status = if result.is_ok() {
        "rolled_back"
    } else {
        "recovery_required"
    };
    journal["status"] = json!(status);
    let status = if persist(&record, &journal).is_ok() {
        status
    } else {
        "recovery_required"
    };
    let mut result = json!({"transactionId":id,"status":status,"counts":journal["counts"]});
    if status == "recovery_required" {
        result["recoveryId"] = json!(id);
        result["error"] = json!("回滚尚未完成，原件和恢复记录仍保留在本机");
    }
    Ok(result)
}

fn valid_id(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}

fn read_journal(dir: &Dir, id: &str) -> Result<Value, String> {
    let bytes = read_limited(dir, "journal.json", JOURNAL_LIMIT as u64)?;
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| "恢复记录格式无效")?;
    if data["id"] != id || !data["status"].is_string() {
        return Err("恢复记录身份无效".into());
    }
    Ok(data)
}

fn terminal(journal: &Value) -> bool {
    matches!(journal["status"].as_str(), Some("restored" | "rolled_back"))
}

fn changes_from(journal: &Value) -> Result<Vec<Change>, String> {
    let changes: Vec<Change> =
        serde_json::from_value(journal["moves"].clone()).map_err(|_| "恢复移交记录无效")?;
    let mut names = HashSet::new();
    for change in &changes {
        let record = change
            .before
            .as_ref()
            .or(change.after.as_ref())
            .ok_or("恢复记录缺少文件")?;
        let key = fold(&record.name);
        if !names.insert(key.clone()) {
            return Err("恢复记录存在同名文件".into());
        }
        for record in [change.before.as_ref(), change.after.as_ref()]
            .into_iter()
            .flatten()
        {
            let (group, leaf) = relative(&record.name)?;
            let extension = leaf
                .rsplit_once('.')
                .map(|(_, extension)| extension.to_ascii_lowercase())
                .ok_or("恢复文件类型无效")?;
            let allowed = if group == "backgrounds" {
                matches!(
                    extension.as_str(),
                    "png" | "jpg" | "jpeg" | "webp" | "bmp" | "tif" | "tiff"
                )
            } else {
                extension == "json"
            };
            if !allowed
                || fold(&record.name) != key
                || record.checksum.bytes == 0
                || record.checksum.bytes > limit(group)
                || !super::digest(&record.checksum.sha256)
            {
                return Err("恢复文件归属或摘要无效".into());
            }
        }
    }
    Ok(changes)
}

pub(in crate::backend::rongjing) fn commit(
    root: &Path,
    before: &Value,
    input: &Value,
    preferences: impl FnOnce(&Value, &Value) -> Result<(), String>,
) -> Result<Value, String> {
    if input["confirm"] != true || input["otherInstancesClosed"] != true {
        return Err("请确认预览中的变更，并退出其他工作台版本".into());
    }
    let plan = input["planId"]
        .as_str()
        .filter(|value| Uuid::parse_str(value).is_ok_and(|id| id.to_string() == *value))
        .ok_or("请先预览要恢复的备份")?;
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _lock = backup::archive_lock(&anchor)?;
    backup::ensure_ready(&anchor)?;
    let plans = child(&anchor, "restore-plans")?.ok_or("恢复计划不存在")?;
    let plan_name = format!("{plan}.json");
    let plans_path = root.join("restore-plans");
    directory_current(&plans_path, &plans)?;
    let mut saved: Value =
        serde_json::from_slice(&read_limited(&plans, &plan_name, JOURNAL_LIMIT as u64)?)
            .map_err(|_| "恢复计划无法读取")?;
    let public = &saved["public"];
    if saved["engine"] != "rust-v1"
        || saved["consumed"] != false
        || public["planId"] != plan
        || public["expiresAt"]
            .as_u64()
            .is_none_or(|expiry| expiry <= now_ms())
    {
        return Err("恢复计划已过期或已使用，请重新预览".into());
    }
    let archive = saved["archiveId"].as_str().ok_or("恢复计划缺少归档编号")?;
    let mode = public["mode"].as_str().ok_or("恢复模式无效")?;
    let mut staged = prepare(root, &anchor, before, archive, mode)?;
    verify_summary(public, &staged.summary)?;

    let id = Uuid::new_v4().to_string();
    let transactions = ensure_dir(&anchor, "restore-transactions")?;
    let transaction_root = root.join("restore-transactions");
    directory_current(&transaction_root, &transactions)?;
    let working = tempfile::Builder::new()
        .prefix(".restore-")
        .tempdir_in(&transaction_root)
        .map_err(|_| "无法创建恢复暂存目录")?;
    let transaction = ambient(working.path())?;
    directory_current(working.path(), &transaction)?;
    for role in ["staged", "before", "aborted"] {
        ensure_dir(&transaction, role)?;
    }
    let pending = working.path().join("staged");
    let desired = stage(root, &pending, &mut staged)?;
    let changes = inventory(root, &pending, &desired, &staged.managed, mode)?;
    let current = prepare(root, &anchor, before, archive, mode)?;
    verify_summary(public, &current.summary)?;
    let after = staged.incoming.preferences;
    let original_counts = counts(root)?;
    let mut journal = json!({"id":id,"engine":"rust-v1","status":"applying","planId":plan,
        "moves":changes,"preferences":{"before":before,"after":after},"counts":original_counts});
    persist(&working.path().join("journal.json"), &journal)?;
    directory_current(&transaction_root, &transactions)?;
    transactions
        .rename(
            working.path().file_name().ok_or("恢复暂存目录无效")?,
            &transactions,
            &id,
        )
        .map_err(|_| "无法登记恢复事务")?;
    let _ = working.keep();
    sync(&transactions)?;
    let location = transaction_root.join(&id);
    directory_current(&location, &transaction)?;
    let record = location.join("journal.json");
    let pending = location.join("staged");
    let recovery = location.join("before");
    let aborted = location.join("aborted");
    let result = (|| -> Result<(), String> {
        saved["consumed"] = json!(true);
        persist(&plans_path.join(&plan_name), &saved)?;
        for change in &changes {
            if let Some(old) = &change.before {
                relocate(root, &recovery, old)?;
            }
        }
        for change in &changes {
            if let Some(new) = &change.after {
                relocate(&pending, root, new)?;
            }
        }
        journal["status"] = json!("preferences");
        journal["counts"] = counts(root)?;
        persist(&record, &journal)?;
        preferences(before, &after)?;
        Ok(())
    })();
    let error = result.err();
    let status = if error.is_some() {
        if rollback(root, &recovery, &aborted, &changes)
            .and_then(|_| verify_rolled_back(root, &changes))
            .is_ok()
        {
            "rolled_back"
        } else {
            "recovery_required"
        }
    } else {
        "restored"
    };
    journal["status"] = json!(status);
    if status == "rolled_back" {
        journal["counts"] = original_counts;
    }
    let status = if persist(&record, &journal).is_ok() {
        status
    } else {
        "recovery_required"
    };
    let mut response = json!({"transactionId":id,"status":status,"counts":journal["counts"]});
    if status == "recovery_required" {
        response["recoveryId"] = json!(id);
        response["error"] = json!("恢复尚未结束，已保留原件和恢复记录");
    } else if let Some(error) = error {
        response["error"] = json!(error);
    }
    Ok(response)
}

fn counts(root: &Path) -> Result<Value, String> {
    let (templates, unreadable) = super::templates(root)?;
    if !unreadable.is_empty() {
        return Err("恢复后有模板无法读取".into());
    }
    let collages = super::library::list_records(root)?;
    let backgrounds: std::collections::HashSet<_> = templates
        .iter()
        .map(|template| &template.background)
        .collect();
    Ok(
        json!({"templates":templates.len(),"backgrounds":backgrounds.len(),"collages":collages.len()}),
    )
}

fn verify_summary(plan: &Value, current: &Value) -> Result<(), String> {
    for key in [
        "archiveSha256",
        "targetSha256",
        "mode",
        "changes",
        "preferences",
    ] {
        if current[key] != plan[key] {
            return Err("备份或本机数据已变化，请重新预览".into());
        }
    }
    Ok(())
}

fn stage(root: &Path, pending: &Path, prepared: &mut Prepared) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    let mut zip = ZipArchive::new(&mut prepared.archive).map_err(|_| "备份归档无法重新读取")?;
    let mut staged_backgrounds = BTreeMap::new();
    for key in &prepared.screens {
        let mut model = prepared.incoming.templates[key].clone();
        let reference = model["background_ref"]
            .as_str()
            .ok_or("备份模板缺少背景引用")?
            .to_owned();
        if !staged_backgrounds.contains_key(&reference) {
            let entry = &prepared.incoming.manifest[&reference];
            let bytes = verified_entry(&mut zip, &reference, entry)?;
            let (_, size) = super::inspect(&bytes)?;
            let path = root.join(&reference);
            staged_backgrounds.insert(
                reference.clone(),
                json!({"path":path,"width":size.0,"height":size.1,"sha256":entry["sha256"]}),
            );
            stage_file(pending, &reference, &bytes)?;
            names.push(reference.clone());
        }
        model
            .as_object_mut()
            .ok_or("备份模板格式无效")?
            .remove("background_ref");
        model["background_path"] = json!(root.join(&reference));
        model["background"] = staged_backgrounds[&reference].clone();
        let name = format!("templates/{key}.json");
        stage_file(
            pending,
            &name,
            &serde_json::to_vec(&model).map_err(|_| "恢复模板格式无效")?,
        )?;
        names.push(name);
    }
    for key in &prepared.collages {
        let name = format!("collages/{key}.json");
        let bytes = serde_json::to_vec(&prepared.incoming.collages[key])
            .map_err(|_| "恢复拼图模板格式无效")?;
        stage_file(pending, &name, &bytes)?;
        names.push(name);
    }
    Ok(names)
}

fn stage_file(root: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    let (group, leaf) = relative(name)?;
    let dir = group_dir(root, group, true)?.ok_or("恢复暂存目录无法创建")?;
    write_new(&dir, leaf, bytes)?;
    sync(&dir)
}

fn inventory(
    root: &Path,
    pending: &Path,
    desired: &[String],
    managed: &std::collections::HashSet<String>,
    mode: &str,
) -> Result<Vec<Change>, String> {
    let mut changes: BTreeMap<String, Change> = BTreeMap::new();
    if mode == "replace" {
        for name in managed {
            let checksum = fingerprint(root, name)?.ok_or("原模板在恢复前已变化")?;
            if changes
                .insert(
                    fold(name),
                    Change {
                        before: Some(Record {
                            name: name.clone(),
                            checksum,
                        }),
                        after: None,
                    },
                )
                .is_some()
            {
                return Err("本机存在跨平台同名的融景文件".into());
            }
        }
    }
    for name in desired {
        let pending = fingerprint(pending, name)?.ok_or("恢复暂存文件缺失")?;
        let change = changes.entry(fold(name)).or_default();
        if let Some(live) = fingerprint(root, name)? {
            match &change.before {
                None if live == pending => continue,
                None => return Err("恢复将覆盖未受管文件，已停止".into()),
                Some(old) if old.name != *name && !same_file(root, &old.name, name)? => {
                    return Err("恢复目标含跨平台同名文件".into())
                }
                _ => {}
            }
        }
        if change
            .after
            .replace(Record {
                name: name.clone(),
                checksum: pending,
            })
            .is_some()
        {
            return Err("恢复目标文件重复".into());
        }
    }
    Ok(changes
        .into_values()
        .filter(|entry| match (&entry.before, &entry.after) {
            (Some(before), Some(after)) => {
                before.name != after.name || before.checksum != after.checksum
            }
            (None, None) => false,
            _ => true,
        })
        .collect())
}

fn same_file(root: &Path, a: &str, b: &str) -> Result<bool, String> {
    let (group, first) = relative(a)?;
    let (other, second) = relative(b)?;
    if group != other {
        return Ok(false);
    }
    let dir = group_dir(root, group, false)?.ok_or("原模板目录不存在")?;
    let identity = |name| -> Result<crate::file_identity::Identity, String> {
        crate::file_identity::identify(&metadata(&dir, name, limit(group))?)
            .map_err(|_| "无法核对原模板身份".into())
    };
    Ok(identity(first)? == identity(second)?)
}

fn rollback(root: &Path, saved: &Path, aborted: &Path, changes: &[Change]) -> Result<(), String> {
    for change in changes.iter().rev() {
        let saved_old = change
            .before
            .as_ref()
            .map(|old| fingerprint(saved, &old.name))
            .transpose()?
            .flatten();
        if let Some(old) = &change.before {
            if saved_old.is_none() {
                if fingerprint(root, &old.name)?.as_ref() == Some(&old.checksum) {
                    continue;
                }
                return Err("原件恢复副本无法核对".into());
            }
            if saved_old.as_ref() != Some(&old.checksum) {
                return Err("原件恢复副本已变化".into());
            }
        }
        if let Some(new) = &change.after {
            if fingerprint(root, &new.name)?.is_some() {
                relocate(root, aborted, new)?;
            }
        }
        if let Some(old) = &change.before {
            relocate(saved, root, old)?;
        }
    }
    Ok(())
}

fn verify_rolled_back(root: &Path, changes: &[Change]) -> Result<(), String> {
    for change in changes {
        if let Some(old) = &change.before {
            if fingerprint(root, &old.name)?.as_ref() != Some(&old.checksum) {
                return Err("原件回读不符，保留恢复现场".into());
            }
        }
        if let Some(new) = &change.after {
            let original = change
                .before
                .as_ref()
                .is_some_and(|old| old.name == new.name);
            if !original && fingerprint(root, &new.name)?.is_some() {
                if let Some(old) = &change.before {
                    if fold(&old.name) == fold(&new.name) && same_file(root, &old.name, &new.name)?
                    {
                        continue;
                    }
                }
                return Err("恢复目标仍有额外文件，请核对现场".into());
            }
        }
    }
    Ok(())
}

fn relocate(from: &Path, to: &Path, item: &Record) -> Result<(), String> {
    let (group, leaf) = relative(&item.name)?;
    let source = group_dir(from, group, false)?.ok_or("原文件目录缺失")?;
    let target = group_dir(to, group, true)?.ok_or("恢复目标目录无法创建")?;
    if record_in(&source, group, leaf)?.as_ref() != Some(&item.checksum) {
        return Err("受管文件已变化，保留恢复现场".into());
    }
    match target.symlink_metadata(leaf) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Ok(_) => return Err("恢复目标已被占用".into()),
        Err(_) => return Err("无法核对恢复目标".into()),
    }
    directory_current(&from.join(group), &source)?;
    directory_current(&to.join(group), &target)?;
    move_noclobber(&source, &target, leaf).map_err(|_| "受管文件无法移入恢复目录")?;
    if record_in(&target, group, leaf)?.as_ref() != Some(&item.checksum) {
        return Err("移动后的文件与恢复记录不符".into());
    }
    sync(&source)?;
    sync(&target)
}

#[cfg(target_os = "macos")]
pub(in crate::backend::rongjing) fn move_noclobber(
    source: &Dir,
    target: &Dir,
    leaf: &str,
) -> io::Result<()> {
    use std::{ffi::CString, os::fd::AsRawFd};
    let name = CString::new(leaf)?;
    // RENAME_EXCL guarantees a coincident destination is preserved.
    let code = unsafe {
        libc::renameatx_np(
            source.as_raw_fd(),
            name.as_ptr(),
            target.as_raw_fd(),
            name.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
pub(in crate::backend::rongjing) fn move_noclobber(
    source: &Dir,
    target: &Dir,
    leaf: &str,
) -> io::Result<()> {
    use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
    use cap_std::fs::{OpenOptions, OpenOptionsExt};
    use std::{ffi::c_void, os::windows::io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{FileRenameInfo, SetFileInformationByHandle};

    // The leading union uses zero for ReplaceIfExists. RootDirectory is the anchored destination.
    #[repr(C)]
    struct RenameInfo {
        flags: u32,
        root: *mut c_void,
        byte_length: u32,
        filename: [u16; 260],
    }
    const DELETE_ACCESS: u32 = 0x0001_0000;
    const GENERIC_READ_ACCESS: u32 = 0x8000_0000;
    let mut options = OpenOptions::new();
    options
        .read(true)
        .follow(FollowSymlinks::No)
        .access_mode(DELETE_ACCESS | GENERIC_READ_ACCESS);
    let file = source.open_with(leaf, &options)?.into_std();
    let target = target.try_clone()?.into_std_file();
    let name: Vec<_> = leaf.encode_utf16().collect();
    if name.len() >= 260 {
        return Err(io::Error::other("恢复文件名称过长"));
    }
    let mut rename = RenameInfo {
        flags: 0,
        root: target.as_raw_handle(),
        byte_length: (name.len() * 2) as u32,
        filename: [0; 260],
    };
    rename.filename[..name.len()].copy_from_slice(&name);
    let code = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfo,
            (&rename as *const RenameInfo).cast(),
            std::mem::size_of::<RenameInfo>() as u32,
        )
    };
    if code != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub(in crate::backend::rongjing) fn move_noclobber(_: &Dir, _: &Dir, _: &str) -> io::Result<()> {
    Err(io::Error::new(
        ErrorKind::Unsupported,
        "当前平台不支持恢复文件原子移动",
    ))
}

pub(super) fn fingerprint(root: &Path, name: &str) -> Result<Option<Fingerprint>, String> {
    let (group, leaf) = relative(name)?;
    let Some(dir) = group_dir(root, group, false)? else {
        return Ok(None);
    };
    record_in(&dir, group, leaf)
}

fn record_in(dir: &Dir, group: &str, leaf: &str) -> Result<Option<Fingerprint>, String> {
    match dir.symlink_metadata(leaf) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(_) => {}
        Err(_) => return Err("受管文件无法核对".into()),
    }
    let file = metadata(dir, leaf, limit(group))?;
    let first = file.metadata().map_err(|_| "受管文件无法读取")?;
    let sha256 = super::music::hash_copy(&file, io::sink()).map_err(|_| "受管文件摘要无法读取")?;
    let after = file.metadata().map_err(|_| "受管文件无法核对")?;
    if first.len() != after.len() || first.modified().ok() != after.modified().ok() {
        return Err("受管文件在读取期间发生变化".into());
    }
    Ok(Some(Fingerprint {
        bytes: first.len(),
        sha256,
    }))
}

fn relative(name: &str) -> Result<(&str, &str), String> {
    let (group, leaf) = name.split_once('/').ok_or("受管文件路径无效")?;
    if !GROUPS.contains(&group)
        || leaf.is_empty()
        || matches!(leaf, "." | "..")
        || leaf.contains(['/', '\\', ':', '\0'])
    {
        return Err("受管文件路径越界".into());
    }
    Ok((group, leaf))
}

fn group_dir(root: &Path, group: &str, create: bool) -> Result<Option<Dir>, String> {
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let dir = if create {
        let dir = ensure_dir(&anchor, group)?;
        sync(&anchor)?;
        Some(dir)
    } else {
        child(&anchor, group)?
    };
    if let Some(dir) = &dir {
        directory_current(&root.join(group), dir)?;
    }
    Ok(dir)
}

fn limit(group: &str) -> u64 {
    if group == "backgrounds" {
        super::super::MAX_PREVIEW as u64
    } else {
        MAX_METADATA as u64
    }
}

fn persist(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "恢复日志无法编码")?;
    if bytes.len() > JOURNAL_LIMIT {
        return Err("恢复记录超过安全范围".into());
    }
    crate::workspace::write_json(path, value).map_err(|_| "恢复日志无法落盘")?;
    sync(&ambient(path.parent().ok_or("恢复日志位置无效")?)?)
}

#[cfg(unix)]
fn sync(dir: &Dir) -> Result<(), String> {
    dir.try_clone()
        .and_then(|dir| dir.into_std_file().sync_all())
        .map_err(|_| "恢复目录无法落盘".into())
}

#[cfg(not(unix))]
fn sync(_dir: &Dir) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
#[test]
fn rongjing_restore_transaction_uses_the_plan_and_rolls_back_a_failed_preference_write() {
    use super::{super::ensure_directory, preview, register};
    use std::io::Write;
    let store = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(store.path()).unwrap();
    let incoming = ensure_directory(&base, "incoming").unwrap();
    let local = ensure_directory(&base, "local").unwrap();
    let archive_collages = ensure_directory(&incoming, "collages").unwrap();
    let current_collages = ensure_directory(&local, "collages").unwrap();
    let collage = |name| {
        json!({"name":name,"layout":"grid","rows":2,"cols":1,"gap":4,"padding":0,
        "backgroundColor":"#fff","cellAspectRatio":0,"outputWidth":1200,"outputHeight":1600,"outputCount":1})
    };
    std::fs::write(
        archive_collages.join("archive-key.json"),
        collage("显示名称").to_string(),
    )
    .unwrap();
    let original = collage("原记录").to_string();
    std::fs::write(current_collages.join("原记录.json"), &original).unwrap();
    let before = json!({"cache":{"autoCleanup":false,"retentionDays":30},"ai":{"model":"local"}});
    let after = json!({"cache":{"autoCleanup":true,"retentionDays":12},"ai":{"model":"archive"}});
    let saved = backup::export(&incoming, &after).unwrap();
    let bytes = std::fs::read(incoming.join(format!(
        "backups/{}.zip",
        saved["backupId"].as_str().unwrap()
    )))
    .unwrap();
    let mut file =
        tempfile::NamedTempFile::new_in(ensure_directory(&local, "restore-uploads").unwrap())
            .unwrap();
    file.write_all(&bytes).unwrap();
    let uploaded = register(&local, file).unwrap();
    let plan = || {
        preview(
            &local,
            &before,
            &json!({"archiveId":uploaded["archiveId"],"mode":"replace"}),
        )
        .unwrap()
    };
    let confirmed =
        |plan: &Value| json!({"planId":plan["planId"],"confirm":true,"otherInstancesClosed":true});
    let stale = plan();
    let old_path = current_collages.join("原记录.json");
    std::fs::write(&old_path, format!("{original} ")).unwrap();
    assert!(commit(&local, &before, &confirmed(&stale), |_, _| Ok(())).is_err());
    assert_eq!(
        std::fs::read_to_string(&old_path).unwrap(),
        format!("{original} ")
    );
    std::fs::write(&old_path, &original).unwrap();
    let previewed = plan();
    let result = commit(&local, &before, &confirmed(&previewed), |_, _| {
        Err("测试：偏好暂不可写".into())
    })
    .unwrap();
    assert_eq!(result["status"], "rolled_back");
    assert_eq!(
        std::fs::read_to_string(current_collages.join("原记录.json")).unwrap(),
        original
    );
    assert!(!current_collages.join("archive-key.json").exists());
    assert!(commit(&local, &before, &confirmed(&previewed), |_, _| Ok(())).is_err());

    let next = plan();
    let result = commit(
        &local,
        &before,
        &confirmed(&next),
        |actual_before, actual_after| {
            assert_eq!(actual_before, &before);
            assert_eq!(actual_after, &after);
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(result["status"], "restored");
    assert_eq!(super::library::list(&local).unwrap()[0]["name"], "显示名称");
    assert_eq!(
        super::library::list(&local).unwrap()[0]["key"],
        "archive-key"
    );
    assert!(!current_collages.join("原记录.json").exists());
    let id = result["transactionId"].as_str().unwrap();
    assert_eq!(
        std::fs::read_to_string(local.join(format!(
            "restore-transactions/{id}/before/collages/原记录.json"
        )))
        .unwrap(),
        original
    );
    // A crash after writing preferences leaves the journal nonterminal while new files are live.
    let journal_path = local.join(format!("restore-transactions/{id}/journal.json"));
    let mut journal: Value =
        serde_json::from_slice(&std::fs::read(&journal_path).unwrap()).unwrap();
    journal["status"] = json!("preferences");
    persist(&journal_path, &journal).unwrap();
    assert_eq!(pending(&local).unwrap()["restores"][0]["transactionId"], id);
    let input = json!({"transactionId":id,"confirm":true,"otherInstancesClosed":true});
    assert!(recover(
        &local,
        &after,
        &json!({"transactionId":id,"confirm":false}),
        |_, _| Ok(())
    )
    .is_err());
    let changed = json!({"cache":{"autoCleanup":true,"retentionDays":12},"ai":{"model":"changed"}});
    assert!(recover(&local, &changed, &input, |_, _| Ok(())).is_err());
    assert!(current_collages.join("archive-key.json").is_file());
    let actual = recover(&local, &after, &input, |current, target| {
        assert_eq!(current, &after);
        assert_eq!(target, &before);
        Ok(())
    })
    .unwrap();
    assert_eq!(actual["status"], "rolled_back");
    assert_eq!(
        std::fs::read_to_string(current_collages.join("原记录.json")).unwrap(),
        original
    );
    assert!(!current_collages.join("archive-key.json").exists());
    assert_eq!(pending(&local).unwrap()["restores"], json!([]));
    assert_eq!(
        recover(&local, &before, &input, |_, _| Err("不应再次写入".into())).unwrap()["status"],
        "rolled_back"
    );
    let source = ensure_directory(&base, "move-from").unwrap();
    let target = ensure_directory(&base, "move-to").unwrap();
    std::fs::write(source.join("chosen.json"), "original").unwrap();
    std::fs::write(target.join("chosen.json"), "occupied").unwrap();
    assert!(move_noclobber(
        &ambient(&source).unwrap(),
        &ambient(&target).unwrap(),
        "chosen.json"
    )
    .is_err());
    assert_eq!(
        std::fs::read_to_string(source.join("chosen.json")).unwrap(),
        "original"
    );
    assert_eq!(
        std::fs::read_to_string(target.join("chosen.json")).unwrap(),
        "occupied"
    );
}
