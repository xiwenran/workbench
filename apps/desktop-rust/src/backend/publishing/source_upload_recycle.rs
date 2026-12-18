use super::{
    dir_identity, ensure_directory, move_checked, open_child, read_scoped_bytes, registry, save,
    target, verified, write_record_checked, Dir, Identity, OpenUpload, Path, ProjectAnchor,
    Receipt, Uuid, Value, RECORD_LIMIT,
};
use cap_std::fs::DirBuilder;
use serde_json::json;

const COLLECTION: &str = "copy-recycle";

pub(super) struct CopyNote<'a> {
    pub(super) upload_id: &'a str,
    pub(super) relative: String,
    pub(super) identity: Identity,
    pub(super) receipts: Vec<Receipt>,
    pub(super) item: Value,
}

pub(super) fn move_notes(
    owner: &ProjectAnchor,
    project: &str,
    job: &str,
    candidates: Vec<CopyNote<'_>>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let mut archived = Vec::new();
    let mut errors = Vec::new();
    for mut note in candidates {
        match move_note(owner, project, job, &note, guard) {
            Ok(path) => {
                note.item["archivePath"] = json!(path);
                archived.push(note.item);
            }
            Err(message) => errors.push(format!(
                "{}：{message}",
                note.item["relativePath"].as_str().unwrap_or_default()
            )),
        }
    }
    let state = if errors.is_empty() {
        "released"
    } else if archived.is_empty() {
        "kept"
    } else {
        "partial"
    };
    let removed: Vec<_> = archived
        .iter()
        .map(|entry| &entry["relativePath"])
        .collect();
    Ok(json!({"state":state,"removed":removed,"archived":archived,"errors":errors}))
}

fn move_note(
    owner: &ProjectAnchor,
    project: &str,
    job: &str,
    note: &CopyNote<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<std::path::PathBuf, String> {
    guard()?;
    let mut upload = OpenUpload::load(owner, project, note.upload_id)?;
    if !upload.sealed || upload.state.source_id != note.item["sourceId"] {
        return Err("复制件不属于已登记的上传会话".into());
    }
    let registered = upload.state.files.iter().filter(|file| {
        file.path
            .strip_prefix(&note.relative)
            .is_some_and(|tail| tail.starts_with('/'))
    });
    if !registered.eq(&note.receipts) {
        return Err("原上传回执已变化，已保留副本".into());
    }
    let (parent, leaf) =
        target(&upload.root.dir, &note.relative, None)?.ok_or("原上传笔记副本不存在")?;
    let folder = open_child(&parent, &leaf, false)?.ok_or("原上传笔记副本不存在")?;
    let parent_id = dir_identity(&parent)?;
    let original_parent = upload
        .root
        .path
        .join(Path::new(&note.relative).parent().ok_or("副本路径无效")?);
    let original = original_parent.join(&leaf);
    if !crate::conversations::is_thread_id(job) {
        return Err("建档任务编号无效".into());
    }
    let collection =
        open_child(&upload.runtime, COLLECTION, true)?.ok_or("工作台副本回收区不可建立")?;
    let archive = open_child(&collection, job, true)?.ok_or("原任务副本回收区不可建立")?;
    let archive_id = dir_identity(&archive)?;
    let archive_root = owner
        .path()
        .join(".zhifa/runtime")
        .join(COLLECTION)
        .join(job);
    let slot = Uuid::new_v4().to_string();
    let archive_path = archive_root.join(&slot);

    let current = || {
        guard()?;
        upload.current(owner)?;
        ensure_directory(&original_parent, &parent_id)?;
        ensure_directory(&original, &note.identity)?;
        ensure_directory(&archive_root, &archive_id)
    };
    current()?;
    verify_note(&folder, note)?;
    // Mark the exact receipt first. A crash before the move leaves every existing file active.
    if !upload.state.released_notes.contains(&note.relative) {
        upload.state.released_notes.push(note.relative.clone());
        save(&upload.runtime, &upload.state, Some(&upload.before), || {
            guard()?;
            upload.current(owner)?;
            ensure_directory(&original, &note.identity)
        })?;
    }

    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    archive
        .create_dir_with(&slot, &builder)
        .map_err(|_| "副本回收位置不可建立")?;
    let bucket = open_child(&archive, &slot, false)?.ok_or("副本回收位置已变化")?;
    let bucket_id = dir_identity(&bucket)?;
    let ready = || {
        guard()?;
        upload.current(owner)?;
        ensure_directory(&original_parent, &parent_id)?;
        ensure_directory(&original, &note.identity)?;
        ensure_directory(&archive_path, &bucket_id)
    };
    ready()?;
    let receipt = serde_json::to_vec_pretty(&json!({"projectId":project,"jobId":job,"source":note.item,"directory":note.identity,"files":note.receipts}))
        .map_err(|_| "副本恢复记录无法生成")?;
    write_record_checked(&bucket, "source.json", &receipt, None, || {
        ready().map_err(std::io::Error::other)
    })
    .map_err(|_| "副本恢复记录未保存，已保留原目录")?;
    ready()?;
    move_checked(&parent, &bucket, &leaf, "note", &note.identity)?;
    let archived = archive_path.join("note");
    let verify_move = || {
        guard()?;
        upload.current(owner)?;
        ensure_directory(&original_parent, &parent_id)?;
        ensure_directory(&archive_path, &bucket_id)?;
        ensure_directory(&archived, &note.identity)?;
        let moved = open_child(&bucket, "note", false)?.ok_or("副本回收位置已变化")?;
        verify_note(&moved, note)
    };
    if let Err(error) = verify_move() {
        if ensure_directory(&original_parent, &parent_id).is_err()
            || move_checked(&bucket, &parent, "note", &leaf, &note.identity).is_err()
        {
            return Err(format!(
                "{error}。副本原地恢复未确认，请核对工作台回收区 {slot}"
            ));
        }
        return Err(error);
    }
    Ok(Path::new(".zhifa/runtime")
        .join(COLLECTION)
        .join(job)
        .join(slot)
        .join("note"))
}

pub(in crate::backend::publishing) fn recover_copy_locations(
    owner: &ProjectAnchor,
    project: &str,
    job: &str,
) -> Result<Value, String> {
    if !crate::conversations::is_thread_id(job) {
        return Err("建档任务编号无效".into());
    }
    let missing =
        || json!({"state":"kept","removed":[],"reason":"副本回收中断，未找到已移动的副本"});
    let Some(runtime) = registry(owner, false)? else {
        return Ok(missing());
    };
    let Some(collection) = open_child(&runtime, COLLECTION, false)? else {
        return Ok(missing());
    };
    let Some(archive) = open_child(&collection, job, false)? else {
        return Ok(missing());
    };
    let base = Path::new(".zhifa/runtime").join(COLLECTION).join(job);
    let mut archived = Vec::new();
    for entry in archive.entries().map_err(|_| "任务副本回收区不可读取")? {
        let entry = entry.map_err(|_| "任务副本回收区不可读取")?;
        let slot = entry.file_name();
        let Some(slot) = slot
            .to_str()
            .filter(|id| crate::conversations::is_thread_id(id))
        else {
            continue;
        };
        let bucket = open_child(&archive, slot, false)?.ok_or("任务副本回收区已变化")?;
        let Some(folder) = open_child(&bucket, "note", false)? else {
            continue;
        };
        let bytes = read_scoped_bytes(&bucket, "source.json", RECORD_LIMIT)
            .map_err(|_| "副本恢复记录不可读取")?
            .ok_or("副本恢复记录缺失")?;
        let receipt: Value = serde_json::from_slice(&bytes).map_err(|_| "副本恢复记录格式不符")?;
        let identity = serde_json::from_value::<Identity>(receipt["directory"].clone())
            .map_err(|_| "副本恢复目录身份无效")?;
        let path = base.join(slot).join("note");
        if receipt["projectId"] != project
            || receipt["jobId"] != job
            || dir_identity(&folder)? != identity
            || !receipt["source"].is_object()
        {
            return Err("副本回收目录与原任务不符".into());
        }
        ensure_directory(&owner.path().join(&path), &identity)?;
        let mut source = receipt["source"].clone();
        source["archivePath"] = json!(path);
        archived.push(source);
    }
    if archived.is_empty() {
        return Ok(missing());
    }
    let removed: Vec<_> = archived
        .iter()
        .map(|entry| &entry["relativePath"])
        .collect();
    Ok(
        json!({"state":"partial","removed":removed,"archived":archived,"reason":"回收过程已中断，可按路径查找已移动的副本"}),
    )
}

fn verify_note(folder: &Dir, note: &CopyNote<'_>) -> Result<(), String> {
    let changed = || "副本图片内容或目录成员已变化，已保留".to_owned();
    if dir_identity(folder)? != note.identity {
        return Err(changed());
    }
    let expected = note
        .receipts
        .iter()
        .filter_map(|receipt| {
            let (parent, name) = receipt.path.rsplit_once('/')?;
            (parent == note.relative).then_some((name, receipt))
        })
        .collect::<std::collections::HashMap<_, _>>();
    if expected.len() as u64 != note.item["files"].as_u64().unwrap_or_default() {
        return Err(changed());
    }
    let mut current = 0;
    for item in folder.entries().map_err(|_| changed())? {
        let item = item.map_err(|_| changed())?;
        let name = item.file_name().into_string().map_err(|_| changed())?;
        let receipt = expected.get(name.as_str()).ok_or_else(changed)?;
        let file = Receipt {
            path: name,
            bytes: receipt.bytes,
            sha256: receipt.sha256.clone(),
        };
        if !verified(folder, &file)? {
            return Err(changed());
        }
        current += 1;
    }
    if current != expected.len() {
        return Err(changed());
    }
    Ok(())
}

pub(in crate::backend::publishing) fn sweep_upload_copies(
    owner: &ProjectAnchor,
    project: &str,
    now_sys: std::time::SystemTime,
) {
    let ttl_hours = std::env::var("WORKBENCH_COPY_RECYCLE_TTL_HOURS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(|h| h.min(720))
        .unwrap_or(24);
    sweep_copy_recycle_buckets(owner, project, ttl_hours, now_sys);
    sweep_stale_uploading_and_empty_imports(owner, project, now_sys);
}

fn sweep_copy_recycle_buckets(
    owner: &ProjectAnchor,
    project: &str,
    ttl_hours: u64,
    now_sys: std::time::SystemTime,
) {
    let Some(cutoff) = now_sys.checked_sub(std::time::Duration::from_secs(ttl_hours * 3600)) else {
        return;
    };
    let Ok(Some(runtime)) = registry(owner, false) else { return };
    let Ok(Some(collection)) = open_child(&runtime, COLLECTION, false) else { return };
    let Ok(jobs) = collection.entries() else { return };
    for job_entry in jobs {
        let Ok(je) = job_entry else { continue };
        let jf = je.file_name();
        let Some(job_id) = jf.to_str().filter(|id| crate::conversations::is_thread_id(id)) else {
            continue;
        };
        let Ok(Some(archive)) = open_child(&collection, job_id, false) else { continue };
        let Ok(slots) = archive.entries() else { continue };
        for slot_entry in slots {
            let Ok(se) = slot_entry else { continue };
            let sf = se.file_name();
            let Some(slot) = sf.to_str().filter(|id| crate::conversations::is_thread_id(id)) else {
                continue;
            };
            let Ok(Some(bucket)) = open_child(&archive, slot, false) else { continue };
            let Ok(meta) = bucket.symlink_metadata("source.json") else { continue };
            if ttl_hours > 0 && meta.modified().map_or(true, |m| m.into_std() >= cutoff) {
                continue;
            }
            let Ok(Some(note_dir)) = open_child(&bucket, "note", false) else { continue };
            let Ok(Some(bytes)) = read_scoped_bytes(&bucket, "source.json", RECORD_LIMIT) else {
                continue;
            };
            let Ok(receipt) = serde_json::from_slice::<Value>(&bytes) else { continue };
            if receipt["projectId"] != project {
                continue;
            }
            let Ok(expected_id) = serde_json::from_value::<Identity>(receipt["directory"].clone()) else {
                continue;
            };
            if dir_identity(&note_dir).ok().as_ref() != Some(&expected_id) {
                continue;
            }
            let Ok(files) = serde_json::from_value::<Vec<Receipt>>(receipt["files"].clone()) else {
                continue;
            };
            let expected_by_leaf: std::collections::HashMap<&str, &Receipt> = files
                .iter()
                .filter_map(|r| r.path.rsplit_once('/').map(|(_, leaf)| (leaf, r)))
                .collect();
            let Ok(entries) = note_dir.entries() else { continue };
            let mut to_remove = Vec::new();
            let mut all_verified = true;
            for item in entries {
                let Ok(it) = item else { all_verified = false; break };
                let Ok(name) = it.file_name().into_string() else { all_verified = false; break };
                let Some(exp) = expected_by_leaf.get(name.as_str()) else {
                    all_verified = false;
                    break;
                };
                let check = Receipt {
                    path: name.clone(),
                    bytes: exp.bytes,
                    sha256: exp.sha256.clone(),
                };
                if !verified(&note_dir, &check).unwrap_or(false) {
                    all_verified = false;
                    break;
                }
                to_remove.push(name);
            }
            if !all_verified {
                continue;
            }
            let mut removed_all = true;
            for name in to_remove {
                if note_dir.remove_file(&name).is_err() {
                    removed_all = false;
                }
            }
            drop(note_dir);
            if removed_all {
                let _ = bucket.remove_dir("note");
            }
        }
    }
}

fn sweep_stale_uploading_and_empty_imports(
    owner: &ProjectAnchor,
    project: &str,
    now_sys: std::time::SystemTime,
) {
    let Some(cutoff) = now_sys.checked_sub(std::time::Duration::from_secs(24 * 3600)) else {
        return;
    };
    let Ok(project_dir) = owner.open_directory() else { return };
    let Ok(Some(imports)) = open_child(&project_dir, super::IMPORTS, false) else { return };
    let Ok(entries) = imports.entries() else { return };
    for item in entries {
        let Ok(entry) = item else { continue };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        if let Some(uid) = name.strip_prefix(".uploading-") {
            if !crate::conversations::is_thread_id(uid) {
                continue;
            }
            let Ok(meta) = imports.symlink_metadata(name) else { continue };
            if meta.modified().map_or(true, |m| m.into_std() >= cutoff) {
                continue;
            }
            if let Ok(Some(sub)) = open_child(&imports, name, false) {
                if purge_stale_tree(&sub, cutoff) {
                    drop(sub);
                    let _ = imports.remove_dir(name);
                }
            }
        } else if crate::conversations::is_thread_id(name) {
            if let Ok(upload) = OpenUpload::load(owner, project, name) {
                if upload.sealed
                    && !upload.state.files.is_empty()
                    && upload.state.files.iter().all(|f| {
                        upload.state.released_notes.iter().any(|rel| {
                            f.path.strip_prefix(rel).is_some_and(|t| t.starts_with('/'))
                        })
                    })
                {
                    if let Ok(Some(sub)) = open_child(&imports, name, false) {
                        let empty = prune_only_empty_dirs(&sub);
                        drop(sub);
                        if empty {
                            let _ = imports.remove_dir(name);
                        }
                    }
                }
            }
        }
    }
}

fn purge_stale_tree(dir: &Dir, cutoff: std::time::SystemTime) -> bool {
    let Ok(entries) = dir.entries() else { return false };
    let mut ok = true;
    for item in entries {
        let Ok(entry) = item else { return false };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { return false };
        let Ok(ft) = entry.file_type() else { return false };
        if ft.is_symlink() {
            return false;
        }
        if ft.is_dir() {
            let Ok(Some(sub)) = open_child(dir, name, false) else { return false };
            let sub_ok = purge_stale_tree(&sub, cutoff);
            drop(sub);
            if !sub_ok || dir.remove_dir(name).is_err() {
                ok = false;
            }
        } else if ft.is_file() {
            let Ok(meta) = dir.symlink_metadata(name) else { return false };
            if meta.modified().map_or(true, |m| m.into_std() >= cutoff) {
                return false;
            }
            if dir.remove_file(name).is_err() {
                ok = false;
            }
        } else {
            return false;
        }
    }
    ok
}

fn prune_only_empty_dirs(dir: &Dir) -> bool {
    let Ok(entries) = dir.entries() else { return false };
    let mut all_empty = true;
    for item in entries {
        let Ok(entry) = item else { return false };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { return false };
        let Ok(ft) = entry.file_type() else { return false };
        if ft.is_symlink() || !ft.is_dir() {
            return false;
        }
        let Ok(Some(sub)) = open_child(dir, name, false) else { return false };
        let child_empty = prune_only_empty_dirs(&sub);
        drop(sub);
        if !child_empty || dir.remove_dir(name).is_err() {
            all_empty = false;
        }
    }
    all_empty
}
