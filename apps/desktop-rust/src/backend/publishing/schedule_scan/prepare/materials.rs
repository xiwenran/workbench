use super::{
    body_json, freeze, now, plan_file, platform, respond, scheduler::discovery::is_automatic,
    submission::Submit, verify_scope, Cancel, Phase, Plan, Store,
};
use crate::{
    backend::{
        publishing::{
            feishu::{integration_state, MediaBatch, Platform, ProjectAnchor},
            schedule_scan::{project_row, Facts},
            yixiaoer::saved_authorization,
        },
        Backend, Body,
    },
    conversations::is_thread_id,
    file_identity::{identify, Identity},
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use hyper::{body::Incoming, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{BufReader, ErrorKind, Read, Seek, Write},
    path::Path,
    sync::{atomic::Ordering, Arc},
};
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Manifest {
    set: String,
    prepared_at: String,
    rows: Vec<MaterialRow>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct MaterialRow {
    platform: String,
    record_id: String,
    files: Vec<Captured>,
}

const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct VideoMeta {
    pub(super) duration_ms: u64,
    pub(super) width: u32,
    pub(super) height: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Captured {
    file: String,
    original_name: String,
    sha256: String,
    bytes: u64,
    mime: String,
    cover: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
}

impl Manifest {
    pub(super) fn count(&self) -> usize {
        self.rows.iter().map(|row| row.files.len()).sum()
    }

    fn picture_row(&self, platform: Platform, record_id: &str) -> Result<&MaterialRow, String> {
        let row = self
            .rows
            .iter()
            .find(|row| row.platform == platform.key() && row.record_id == record_id)
            .ok_or("准备清单缺少所选平台的图文素材")?;
        if !(1..=18).contains(&row.files.len())
            || row.files.iter().any(|image| {
                image.cover
                    || !matches!(
                        image.mime.as_str(),
                        "image/png" | "image/jpeg" | "image/webp"
                    )
                    || image.bytes > MAX_IMAGE_BYTES
            })
        {
            return Err("图文发布需使用 1–18 张不超过 20 MiB 的 PNG、JPEG 或 WebP 图片".into());
        }
        Ok(row)
    }

    fn video_row(
        &self,
        platform: Platform,
        record_id: &str,
    ) -> Result<(&Captured, Option<&Captured>), String> {
        let row = self
            .rows
            .iter()
            .find(|row| row.platform == platform.key() && row.record_id == record_id)
            .ok_or("准备清单缺少所选平台的视频素材")?;
        let mut videos = row.files.iter().filter(|file| !file.cover);
        let Some(video) = videos.next() else {
            return Err("视频发布缺少主视频文件".into());
        };
        if videos.next().is_some()
            || !matches!(video.mime.as_str(), "video/mp4" | "video/quicktime")
            || video.bytes == 0
            || video.bytes > MAX_VIDEO_BYTES
        {
            return Err("视频发布需使用 1 个不超过 512 MiB 的 MP4 或 MOV 视频".into());
        }
        let mut covers = row.files.iter().filter(|file| file.cover);
        let cover = covers.next();
        if covers.next().is_some()
            || cover.is_some_and(|image| {
                !matches!(
                    image.mime.as_str(),
                    "image/png" | "image/jpeg" | "image/webp"
                ) || image.bytes == 0
                    || image.bytes > MAX_IMAGE_BYTES
            })
        {
            return Err("视频封面需为不超过 20 MiB 的单张 PNG、JPEG 或 WebP 图片".into());
        }
        Ok((video, cover))
    }

    pub(super) fn video_summary(
        &self,
        platform: Platform,
        record_id: &str,
    ) -> Result<(u64, bool), String> {
        let (video, cover) = self.video_row(platform, record_id)?;
        Ok((video.bytes, cover.is_some()))
    }

    pub(super) fn visit_video<V, C>(
        &self,
        store: &Store<'_>,
        plan: &Plan,
        project_root: &Path,
        platform: Platform,
        record_id: &str,
        mut visit_video: impl FnMut(
            &str,
            u64,
            Option<VideoMeta>,
            &mut File,
            &Path,
        ) -> Result<V, String>,
        mut visit_cover: impl FnMut(&str, &[u8]) -> Result<C, String>,
    ) -> Result<(V, Option<C>), String> {
        use sha2::{Digest, Sha256};
        self.check_files(store, plan, false)?;
        let (video, cover) = self.video_row(platform, record_id)?;
        let dir = store
            .dir
            .open_dir_nofollow(&self.set)
            .map_err(|_| "准备素材目录已变化")?;
        check_hash(&dir, video)?;
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let mut source = dir
            .open_with(&video.file, &options)
            .map_err(|_| "准备视频无法读取")?
            .into_std();
        let stamp = identify(&source).map_err(|_| "准备视频无法核对")?;
        if stamp.links != 1
            || !source
                .metadata()
                .is_ok_and(|info| info.is_file() && info.len() == video.bytes)
        {
            return Err("准备视频已变化".into());
        }
        let meta = match (video.duration, video.width, video.height) {
            (Some(duration), Some(width), Some(height))
                if duration.is_finite() && duration > 0.0 && width > 0 && height > 0 =>
            {
                Some(VideoMeta {
                    duration_ms: (duration * 1000.0).round().max(1.0) as u64,
                    width,
                    height,
                })
            }
            _ => None,
        };
        let video_path = project_root
            .join(".publishing")
            .join(super::COLLECTION)
            .join(&self.set)
            .join(&video.file);
        let uploaded_video =
            visit_video(&video.mime, video.bytes, meta, &mut source, &video_path)?;
        let uploaded_cover = if let Some(image) = cover {
            let source = dir
                .open_with(&image.file, &options)
                .map_err(|_| "准备封面无法读取")?
                .into_std();
            let stamp = identify(&source).map_err(|_| "准备封面无法核对")?;
            if stamp.links != 1
                || !source
                    .metadata()
                    .is_ok_and(|info| info.is_file() && info.len() == image.bytes)
            {
                return Err("准备封面已变化".into());
            }
            let mut bytes = Vec::with_capacity(image.bytes as usize);
            source
                .take(image.bytes + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "准备封面无法读取")?;
            if bytes.len() as u64 != image.bytes
                || format!("{:x}", Sha256::digest(&bytes)) != image.sha256
            {
                return Err("准备封面内容已变化".into());
            }
            Some(visit_cover(&image.mime, &bytes)?)
        } else {
            None
        };
        Ok((uploaded_video, uploaded_cover))
    }

    pub(super) fn picture_count(
        &self,
        platform: Platform,
        record_id: &str,
    ) -> Result<usize, String> {
        Ok(self.picture_row(platform, record_id)?.files.len())
    }

    pub(super) fn visit_images<T>(
        &self,
        store: &Store<'_>,
        plan: &Plan,
        platform: Platform,
        record_id: &str,
        mut visit: impl FnMut(&str, &[u8]) -> Result<T, String>,
    ) -> Result<Vec<T>, String> {
        use sha2::{Digest, Sha256};
        self.check_files(store, plan, false)?;
        let row = self.picture_row(platform, record_id)?;
        let dir = store
            .dir
            .open_dir_nofollow(&self.set)
            .map_err(|_| "准备素材目录已变化")?;
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        row.files
            .iter()
            .map(|image| {
                let source = dir
                    .open_with(&image.file, &options)
                    .map_err(|_| "准备图片无法读取")?
                    .into_std();
                let stamp = identify(&source).map_err(|_| "准备图片无法核对")?;
                if stamp.links != 1
                    || !source
                        .metadata()
                        .is_ok_and(|info| info.is_file() && info.len() == image.bytes)
                {
                    return Err("准备图片已变化".into());
                }
                // Submit the checked bytes instead of reopening a mutable pathname in the uploader.
                let mut bytes = Vec::with_capacity(image.bytes as usize);
                source
                    .take(image.bytes + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "准备图片无法读取")?;
                if bytes.len() as u64 != image.bytes
                    || format!("{:x}", Sha256::digest(&bytes)) != image.sha256
                {
                    return Err("准备图片内容已变化".into());
                }
                visit(&image.mime, &bytes)
            })
            .collect()
    }

    pub(super) fn check_files(
        &self,
        store: &Store<'_>,
        plan: &Plan,
        digest: bool,
    ) -> Result<(), String> {
        if !valid_asset_set(&self.set) || self.rows.len() != plan.rows.len() {
            return Err("准备素材回执格式无效".into());
        }
        let dir = store
            .dir
            .open_dir_nofollow(&self.set)
            .map_err(|_| "准备素材目录已变化")?;
        let mut records = std::collections::HashSet::new();
        let mut files = std::collections::HashSet::new();
        for row in &self.rows {
            if !records.insert((row.platform.as_str(), row.record_id.as_str()))
                || !plan.rows.iter().any(|entry| {
                    entry.key.platform == row.platform && entry.key.record_id == row.record_id
                })
                || !row.files.iter().any(|file| !file.cover)
            {
                return Err("准备素材归属无法核对".into());
            }
            for file in &row.files {
                if !valid_asset_file(&file.file)
                    || !files.insert(file.file.as_str())
                    || file.bytes == 0
                    || !super::hex_digest(&file.sha256)
                {
                    return Err("准备素材回执格式无效".into());
                }
                let stats = dir
                    .symlink_metadata(&file.file)
                    .map_err(|_| "准备素材文件不可读取")?;
                if !stats.is_file() || stats.len() != file.bytes {
                    return Err("准备素材文件已变化，请重新核对任务".into());
                }
                if digest {
                    check_hash(&dir, file)?;
                }
            }
        }
        Ok(())
    }
}

fn valid_asset_set(name: &str) -> bool {
    name.strip_prefix("assets-").is_some_and(is_thread_id)
}

fn valid_asset_file(name: &str) -> bool {
    name.starts_with("record-") && name.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.')
    })
}

pub(super) fn sweep_terminal_preparations(
    project: &Dir,
    project_id: &str,
    protected_plan_ids: &std::collections::HashSet<String>,
    completed_plan_ids: &std::collections::HashSet<String>,
    now_epoch_sec: i64,
    guard: impl Fn() -> Result<(), String>,
) -> Result<usize, String> {
    sweep_old_feishu_materials(project, now_epoch_sec);
    let Some(store) = Store::open(project, false)? else {
        return Ok(0);
    };
    let Ok(_lock) = store.lock() else {
        return Ok(0);
    };
    guard()?;
    store.current()?;
    let plans = super::read_files(&store.dir, project_id)?;
    let mut referenced_sets = std::collections::HashSet::<String>::new();
    let mut latest_active_by_scope = std::collections::HashMap::<String, (i64, String)>::new();
    for p in &plans {
        if let Some(m) = &p.materials {
            referenced_sets.insert(m.set.clone());
        }
        if p.phase != Phase::Cancelled {
            let ts = parse_rfc3339_sec(&p.created_at).unwrap_or(0);
            for r in &p.rows {
                let entry = latest_active_by_scope
                    .entry(r.scope_hash.clone())
                    .or_insert_with(|| (ts, p.id.clone()));
                if (ts, &p.id) > (entry.0, &entry.1) {
                    *entry = (ts, p.id.clone());
                }
            }
        }
    }

    let mut cleaned_count = 0usize;
    for mut plan in plans {
        if protected_plan_ids.contains(&plan.id) {
            continue;
        }
        let Some(set_name) = plan.materials.as_ref().map(|m| m.set.clone()) else {
            continue;
        };
        if !valid_asset_set(&set_name) {
            continue;
        }
        let dir_exists = store
            .dir
            .symlink_metadata(&set_name)
            .is_ok_and(|m| m.is_dir());
        if plan.materials_cleaned && !dir_exists {
            continue;
        }

        let cancelled_expired = plan.phase == Phase::Cancelled
            && plan
                .cancelled_at
                .as_deref()
                .or(Some(plan.created_at.as_str()))
                .and_then(parse_rfc3339_sec)
                .is_some_and(|ts| now_epoch_sec.saturating_sub(ts) >= 86_400);

        let superseded_auto = is_automatic(&plan)
            && plan.phase != Phase::Cancelled
            && !plan.rows.is_empty()
            && plan.rows.iter().all(|r| {
                latest_active_by_scope
                    .get(&r.scope_hash)
                    .is_some_and(|(_, newest_id)| newest_id != &plan.id)
            });

        let past_due_terminal = !plan.rows.is_empty()
            && plan.rows.iter().all(|r| {
                parse_rfc3339_sec(&r.publish_time)
                    .is_some_and(|pt| now_epoch_sec.saturating_sub(pt) >= 7 * 86_400)
            });

        let eligible = plan.materials_cleaned
            || completed_plan_ids.contains(&plan.id)
            || cancelled_expired
            || superseded_auto
            || past_due_terminal;
        if !eligible {
            continue;
        }

        if plan
            .materials
            .as_ref()
            .is_none_or(|m| m.rows.iter().any(|e| e.files.iter().any(|a| !valid_asset_file(&a.file))))
        {
            continue;
        }

        if !plan.materials_cleaned {
            plan.materials_cleaned = true;
            if store.write(&plan, true, &guard).is_err() {
                continue;
            }
        }
        if dir_exists {
            if let Some(manifest) = plan.materials.as_ref() {
                if purge_manifest_set(&store, manifest, &guard).is_ok() {
                    cleaned_count += 1;
                }
            }
        }
    }

    cleaned_count += sweep_orphan_asset_sets(&store, &referenced_sets, now_epoch_sec);
    Ok(cleaned_count)
}

fn parse_rfc3339_sec(raw: &str) -> Option<i64> {
    time::OffsetDateTime::parse(raw.trim(), &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|dt| dt.unix_timestamp())
}

fn purge_manifest_set(
    store: &Store<'_>,
    manifest: &Manifest,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let dir = match store.dir.open_dir_nofollow(&manifest.set) {
        Ok(dir) => dir,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("待清理素材目录不可读取".into()),
    };
    let original = dir
        .try_clone()
        .and_then(|d| identify(&d.into_std_file()))
        .map_err(|_| "待清理素材目录无法核对")?;
    guard()?;
    store.current()?;
    let mut retained = false;
    for row in &manifest.rows {
        for asset in &row.files {
            match dir.symlink_metadata(&asset.file) {
                Ok(info) if info.is_file() && check_hash(&dir, asset).is_ok() => {
                    if let Err(err) = dir.remove_file(&asset.file) {
                        retained |= err.kind() != ErrorKind::NotFound;
                    }
                }
                Err(err) if err.kind() == ErrorKind::NotFound => (),
                _ => retained = true,
            }
        }
    }
    let reopened = store
        .dir
        .open_dir_nofollow(&manifest.set)
        .map_err(|_| "待清理素材目录已变化")?;
    let current = reopened
        .try_clone()
        .and_then(|d| identify(&d.into_std_file()))
        .map_err(|_| "待清理素材目录无法核对")?;
    if current.device != original.device || current.inode != original.inode {
        return Err("待清理素材目录已变化".into());
    }
    drop(reopened);
    drop(dir);
    match store.dir.remove_dir(&manifest.set) {
        Ok(()) => (),
        Err(err) if matches!(err.kind(), ErrorKind::DirectoryNotEmpty | ErrorKind::NotFound) => (),
        Err(_) => retained = true,
    }
    if retained {
        return Err("部分登记素材已变化或无法清理".into());
    }
    Ok(())
}

fn sweep_orphan_asset_sets(
    store: &Store<'_>,
    referenced_sets: &std::collections::HashSet<String>,
    now_epoch_sec: i64,
) -> usize {
    let Ok(entries) = store.dir.entries() else {
        return 0;
    };
    let cutoff = std::time::UNIX_EPOCH
        + std::time::Duration::from_secs(now_epoch_sec.saturating_sub(86_400).max(0) as u64);
    let mut removed = 0usize;
    for item in entries {
        let Ok(entry) = item else { continue };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        if !valid_asset_set(name) || referenced_sets.contains(name) {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let Ok(meta) = store.dir.symlink_metadata(name) else { continue };
        let Ok(mtime) = meta.modified().map(|t| t.into_std()) else { continue };
        if mtime >= cutoff {
            continue;
        }
        let Ok(sub) = store.dir.open_dir_nofollow(name) else { continue };
        let Ok(sub_entries) = sub.entries() else { continue };
        let mut names_to_del = Vec::new();
        let mut safe = true;
        for sub_item in sub_entries {
            let Ok(se) = sub_item else { safe = false; break };
            let sf = se.file_name();
            let Some(sn) = sf.to_str() else { safe = false; break };
            let Ok(sft) = se.file_type() else { safe = false; break };
            if sft.is_symlink() || !sft.is_file() || !(valid_asset_file(sn) || sn.ends_with(".part")) {
                safe = false;
                break;
            }
            let mut opts = OpenOptions::new();
            opts.read(true).follow(FollowSymlinks::No);
            #[cfg(unix)]
            {
                use cap_std::fs::OpenOptionsExt;
                opts.custom_flags(libc::O_NONBLOCK);
            }
            let Ok(f) = sub.open_with(sn, &opts) else { safe = false; break };
            if identify(&f.into_std()).map_or(true, |id| id.links != 1) {
                safe = false;
                break;
            }
            names_to_del.push(sn.to_owned());
        }
        if !safe {
            continue;
        }
        let mut all_del = true;
        for sn in names_to_del {
            if let Err(err) = sub.remove_file(&sn) {
                if err.kind() != ErrorKind::NotFound {
                    all_del = false;
                }
            }
        }
        drop(sub);
        if all_del && store.dir.remove_dir(name).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn collect_protected_feishu_material_records(publishing: &Dir) -> Option<std::collections::HashSet<String>> {
    let mut protected = std::collections::HashSet::new();
    match publishing.symlink_metadata("workspace.json") {
        Ok(meta) => {
            if !meta.is_file() || meta.len() > 16 * 1024 * 1024 {
                return None;
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => return Some(protected),
        Err(_) => return None,
    }
    let mut opts = OpenOptions::new();
    opts.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = publishing.open_with("workspace.json", &opts).ok()?.into_std();
    let mut raw = String::new();
    if std::io::Read::read_to_string(&mut (&mut file).take(16 * 1024 * 1024 + 1), &mut raw).is_err()
        || raw.len() > 16 * 1024 * 1024
    {
        return None;
    }
    let doc: Value = serde_json::from_str(&raw).ok()?;
    let tasks = doc.get("tasks")?.as_array()?;
    for task in tasks {
        if task.get("status").and_then(Value::as_str) == Some("published") {
            continue;
        }
        for ptr in ["/recordId", "/feishu/recordId", "/record/recordId"] {
            if let Some(rid) = task.pointer(ptr).and_then(Value::as_str) {
                if super::valid_record_id(rid) {
                    protected.insert(rid.to_owned());
                }
            }
        }
        let serialized = task.to_string();
        for marker in ["feishu-materials/", "feishu-materials\\\\"] {
            let mut rest = serialized.as_str();
            while let Some(idx) = rest.find(marker) {
                rest = &rest[idx + marker.len()..];
                let end = rest
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
                    .unwrap_or(rest.len());
                let candidate = &rest[..end];
                if super::valid_record_id(candidate) {
                    protected.insert(candidate.to_owned());
                }
            }
        }
    }
    Some(protected)
}

fn sweep_old_feishu_materials(project: &Dir, now_epoch_sec: i64) {
    let Ok(publishing) = project.open_dir_nofollow(".publishing") else { return };
    let Some(protected_records) = collect_protected_feishu_material_records(&publishing) else {
        // workspace.json 存在但无法安全解析时保守跳过清理（Fail-Closed）
        return;
    };
    let Ok(fm_dir) = publishing.open_dir_nofollow("feishu-materials") else { return };
    let Ok(entries) = fm_dir.entries() else { return };
    let cutoff = std::time::UNIX_EPOCH
        + std::time::Duration::from_secs(now_epoch_sec.saturating_sub(7 * 86_400).max(0) as u64);
    for item in entries {
        let Ok(entry) = item else { continue };
        let fname = entry.file_name();
        let Some(name) = fname.to_str() else { continue };
        if name.starts_with('.') || !super::valid_record_id(name) || protected_records.contains(name) {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let Ok(meta) = fm_dir.symlink_metadata(name) else { continue };
        if meta.modified().map_or(true, |m| m.into_std() >= cutoff) {
            continue;
        }
        let Ok(sub) = fm_dir.open_dir_nofollow(name) else { continue };
        let Ok(sub_entries) = sub.entries() else { continue };
        let mut files = Vec::new();
        let mut safe = true;
        for se_res in sub_entries {
            let Ok(se) = se_res else { safe = false; break };
            let sf = se.file_name();
            let Some(sn) = sf.to_str() else { safe = false; break };
            let Ok(sft) = se.file_type() else { safe = false; break };
            if sft.is_symlink() || !sft.is_file() {
                safe = false;
                break;
            }
            if sub.symlink_metadata(sn).and_then(|m| m.modified()).map_or(true, |m| m.into_std() >= cutoff) {
                safe = false;
                break;
            }
            let mut opts = OpenOptions::new();
            opts.read(true).follow(FollowSymlinks::No);
            #[cfg(unix)]
            {
                use cap_std::fs::OpenOptionsExt;
                opts.custom_flags(libc::O_NONBLOCK);
            }
            let Ok(f) = sub.open_with(sn, &opts) else { safe = false; break };
            if identify(&f.into_std()).map_or(true, |id| id.links != 1) {
                safe = false;
                break;
            }
            files.push(sn.to_owned());
        }
        if !safe {
            continue;
        }
        let mut all_del = true;
        for sn in files {
            if sub.remove_file(&sn).is_err() {
                all_del = false;
            }
        }
        drop(sub);
        if all_del {
            let _ = fm_dir.remove_dir(name);
        }
    }
}

pub(super) fn clean_published_materials(
    project: &Dir,
    approval: &Submit,
    guard: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !matches!(approval.platform.as_str(), "xiaohongshu" | "douyin") {
        return Ok(());
    }
    let store = Store::open(project, false)?.ok_or("准备任务不存在")?;
    let _lock = store.lock_plan(&approval.id)?;
    let mut plan = plan_file(&store.dir, &approval.project_id, &approval.id)?
        .ok_or("准备任务不存在")?;
    let [row] = plan.rows.as_slice() else {
        return Ok(());
    };
    if plan.phase != Phase::MaterialsReady
        || plan.materials_cleaned
        || row.key.platform != approval.platform
        || row.key.record_id != approval.record_id
        || row.channel != "蚁小二"
        || !is_automatic(&plan)
    {
        return Ok(());
    }

    let manifest = plan.materials.as_ref().ok_or("素材文件回执缺失")?;
    let [entry] = manifest.rows.as_slice() else {
        return Err("待清理素材归属无法核对".into());
    };
    if entry.platform != row.key.platform
        || entry.record_id != row.key.record_id
        || !valid_asset_set(&manifest.set)
        || entry.files.iter().any(|asset| !valid_asset_file(&asset.file))
    {
        return Err("待清理素材归属无法核对".into());
    }
    plan.materials_cleaned = true;
    store.write(&plan, true, &guard)?;

    let dir = match store.dir.open_dir_nofollow(&manifest.set) {
        Ok(dir) => dir,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("待清理素材目录不可读取".into()),
    };
    let identity = |dir: &Dir| {
        dir.try_clone()
            .and_then(|dir| identify(&dir.into_std_file()))
            .map_err(|_| "待清理素材目录无法核对")
    };
    let original = identity(&dir)?;
    guard()?;
    store.current()?;
    let mut retained = false;
    for asset in &entry.files {
        match dir.symlink_metadata(&asset.file) {
            Ok(info) if info.is_file() && check_hash(&dir, asset).is_ok() => {
                if let Err(error) = dir.remove_file(&asset.file) {
                    retained |= error.kind() != ErrorKind::NotFound;
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            _ => retained = true,
        }
    }
    let reopened = store.dir.open_dir_nofollow(&manifest.set)
        .map_err(|_| "待清理素材目录已变化")?;
    let current = identity(&reopened)?;
    if current.device != original.device || current.inode != original.inode {
        return Err("待清理素材目录已变化".into());
    }
    // Release directory handles before removing the empty directory on Windows.
    drop(reopened);
    drop(dir);
    match store.dir.remove_dir(&manifest.set) {
        Ok(()) => (),
        Err(error) if matches!(error.kind(), ErrorKind::DirectoryNotEmpty | ErrorKind::NotFound) => (),
        Err(_) => retained = true,
    }
    if retained {
        return Err("部分登记素材已变化或无法清理".into());
    }
    Ok(())
}

fn check_hash(dir: &Dir, caption: &Captured) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut open = dir
        .open_with(&caption.file, &options)
        .map_err(|_| "准备素材无法读取")?
        .into_std();
    let stamp = identify(&open).map_err(|_| "准备素材无法核对")?;
    let before = open.metadata().map_err(|_| "准备素材无法核对")?;
    if !before.is_file() || before.len() != caption.bytes || stamp.links != 1 {
        return Err("准备素材已变化，请重新核对任务".into());
    }
    let mut hash = Sha256::new();
    let mut source = (&mut open).take(caption.bytes.saturating_add(1));
    let mut buffer = vec![0; 128 * 1024];
    let mut bytes = 0u64;
    loop {
        let count = source
            .read(&mut buffer)
            .map_err(|_| "准备素材摘要无法读取")?;
        if count == 0 {
            break;
        }
        bytes += count as u64;
        hash.update(&buffer[..count]);
    }
    let current = dir
        .open_with(&caption.file, &options)
        .map_err(|_| "准备素材已变化")?
        .into_std();
    let after = current.metadata().map_err(|_| "准备素材已变化")?;
    if identify(&current).ok().as_ref() != Some(&stamp)
        || after.len() != before.len()
        || after.modified().ok() != before.modified().ok()
        || bytes != caption.bytes
        || format!("{:x}", hash.finalize()) != caption.sha256
    {
        return Err("准备素材摘要已变化，请重新核对任务".into());
    }
    Ok(())
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let request = match body_json::<Cancel>(body).await {
        Ok(input) => input,
        Err(reply) => return reply,
    };
    respond("准备素材未完成", move || {
        prepare(&backend, request, &|| Ok(()))
    })
    .await
}

pub(in crate::backend::publishing) fn conversation_download(
    backend: &Backend,
    project: &str,
    id: &str,
    alive: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    prepare(
        backend,
        Cancel {
            project_id: project.into(),
            id: id.into(),
        },
        alive,
    )
}

fn prepare(
    backend: &Backend,
    request: Cancel,
    alive: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    alive()?;
    if !is_thread_id(&request.project_id) || !is_thread_id(&request.id) {
        return Err("准备任务编号无效".into());
    }
    let anchor = ProjectAnchor::open(backend, &request.project_id).map_err(|(_, error)| error)?;
    let project = anchor.open_directory()?;
    let store = Store::open(&project, false)?.ok_or("准备任务不存在")?;
    let _lease = store.lock_named(&format!(".materials-{}.lock", request.id))?;
    let mut plan =
        plan_file(&store.dir, &request.project_id, &request.id)?.ok_or("准备任务不存在")?;
    verify_scope(backend, &anchor, &request.project_id)?;
    match plan.phase {
        Phase::Cancelled => return Err("准备任务已取消".into()),
        Phase::MaterialsReady if plan.materials_cleaned => {
            return Err("本轮已发布并清理素材，请按飞书最新记录重新准备".into());
        }
        Phase::MaterialsReady => {
            plan.materials
                .as_ref()
                .ok_or("素材文件回执缺失，请核对准备任务")?
                .check_files(&store, &plan, true)?;
            return Ok(plan.view());
        }
        Phase::AwaitingMaterials => (),
    }
    let original = serde_json::to_value(&plan).map_err(|_| "准备任务无法核对")?;
    let (authorization, revision, mappings) = saved_authorization(&project)?;
    let generation = integration_state(backend)?.generation();
    let network = || {
        alive()?;
        if backend.closing.load(Ordering::Acquire)
            || integration_state(backend)?.generation() != generation
        {
            return Err("发布连接已变化，素材准备已停止".into());
        }
        Ok(())
    };
    let current = || -> Result<(), String> {
        verify_scope(backend, &anchor, &request.project_id)?;
        store.current()?;
        network()?;
        if saved_authorization(&project)?.1 != revision {
            return Err("账号授权已变化，请核对准备清单".into());
        }
        let observed =
            plan_file(&store.dir, &request.project_id, &request.id)?.ok_or("准备任务已变化")?;
        if serde_json::to_value(observed).map_err(|_| "准备任务无法核对")? != original {
            return Err("准备任务已变化，请刷新核对".into());
        }
        Ok(())
    };

    let mut batches = Vec::new();
    for selected in ["xiaohongshu", "douyin"] {
        let ids = plan
            .rows
            .iter()
            .filter(|row| row.key.platform == selected)
            .map(|row| row.key.record_id.clone())
            .collect::<Vec<_>>();
        if !ids.is_empty() {
            current()?;
            batches.push(MediaBatch::open(backend, platform(selected)?, &ids)?);
        }
    }
    let validate = |batches: &[MediaBatch]| -> Result<(), String> {
        let facts = Facts::open(&backend.engine.app_data, &project, &request.project_id)?;
        for batch in batches {
            for remote in &batch.source.records {
                let id = remote["recordId"].as_str().ok_or("飞书回读缺少记录编号")?;
                let old = plan
                    .rows
                    .iter()
                    .find(|row| {
                        row.key.platform == batch.source.platform.key() && row.key.record_id == id
                    })
                    .ok_or("飞书回读超出准备范围")?;
                if old.key.platform == "xiaohongshu"
                    && old.channel == "蚁小二"
                    && remote["xiaohongshuStatus"] != "待发布"
                {
                    return Err("飞书记录已不再待发布".into());
                }
                let old_snapshot = json!({
                    "scopeHash":old.scope_hash,
                    "recordFingerprint":old.fingerprint,
                    "coreFingerprint":old.core_fingerprint,
                    "serverModifiedTime":old.server_modified_time,
                });
                let scope = batch.source.scope_hash(id)?;
                let gate = facts.record(&batch.source, id, remote);
                let current = project_row(
                    batch.source.platform,
                    remote,
                    &authorization,
                    &mappings,
                    gate,
                    OffsetDateTime::now_utc(),
                );
                let verified = freeze(
                    old.key.clone(),
                    &old_snapshot,
                    remote,
                    &current,
                    &mappings,
                    scope,
                )?;
                if verified.account_id != old.account_id || verified.channel != old.channel {
                    return Err("发布账号或渠道已变化，请重新核对排期".into());
                }
            }
        }
        Ok(())
    };
    current()?;
    validate(&batches)?;

    let mut stage = Stage::open(&store.dir)?;
    let mut captured = Vec::new();
    let mut probe = None;
    for batch in &mut batches {
        let records = batch
            .source
            .records
            .iter()
            .filter_map(|row| row["recordId"].as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        for id in records {
            let assets = batch.assets.remove(&id).ok_or("飞书附件清单缺失")?;
            let mut files = Vec::new();
            for (index, attachment) in assets.iter().enumerate() {
                current()?;
                let name = format!("record-{:03}-{:03}", captured.len() + 1, index + 1);
                let temporary = format!("{name}.part");
                let mut target = stage.create_file(&temporary)?;
                let (bytes, digest) = batch.download(attachment, &mut target, &network)?;
                let (extension, mime) = inspect(&mut target, attachment.cover)?;
                let name = format!("{name}.{extension}");
                target
                    .flush()
                    .and_then(|_| target.sync_all())
                    .map_err(|_| "无法保存准备素材")?;
                drop(target);
                stage.publish_file(&temporary, &name)?;
                let video_info = if mime.starts_with("video/") {
                    current()?;
                    if !stage.current() {
                        return Err("准备素材目录已变化".into());
                    }
                    if probe.is_none() {
                        probe = Some(crate::media::video::PublicationVideoProbe::load(
                            backend.engine.runtime.resources(),
                        )?);
                    }
                    let path = anchor
                        .path()
                        .join(".publishing")
                        .join(super::COLLECTION)
                        .join(&stage.name)
                        .join(&name);
                    Some(probe.as_ref().ok_or("视频解析资源不可用")?.check(&path)?)
                } else {
                    None
                };
                files.push(Captured {
                    file: name,
                    original_name: attachment.name.clone(),
                    sha256: digest,
                    bytes,
                    mime: mime.into(),
                    cover: attachment.cover,
                    duration: video_info.map(|info| info.duration),
                    width: video_info.map(|info| info.width),
                    height: video_info.map(|info| info.height),
                });
            }
            captured.push(MaterialRow {
                platform: batch.source.platform.key().into(),
                record_id: id,
                files,
            });
        }
    }
    if captured.len() != plan.rows.len() {
        return Err("部分记录的素材尚未准备完成".into());
    }
    let manifest = Manifest {
        set: stage.name.clone(),
        prepared_at: now()?,
        rows: captured,
    };
    manifest.check_files(&store, &plan, true)?;
    for batch in &mut batches {
        current()?;
        batch.refresh_records()?;
    }
    let _lock = store.lock_plan(&plan.id)?;
    current()?;
    validate(&batches)?;
    plan.phase = Phase::MaterialsReady;
    plan.materials = Some(manifest);
    let committed = || {
        current()?;
        if !stage.current() {
            return Err("素材目录已变化，请重新准备素材".into());
        }
        plan.materials
            .as_ref()
            .ok_or("素材文件回执缺失")?
            .check_files(&store, &plan, false)
    };
    store.write(&plan, true, committed)?;
    stage.saved = true;
    Ok(plan.view())
}

fn inspect(file: &mut File, cover: bool) -> Result<(&'static str, &'static str), String> {
    use image::{ImageFormat, ImageReader};
    file.rewind().map_err(|_| "素材文件无法读取")?;
    let reader = ImageReader::new(BufReader::new(&mut *file))
        .with_guessed_format()
        .map_err(|_| "素材文件识别失败")?;
    if let Some(format) = reader.format() {
        let (extension, kind) = match format {
            ImageFormat::Png => ("png", "image/png"),
            ImageFormat::Jpeg => ("jpg", "image/jpeg"),
            ImageFormat::WebP => ("webp", "image/webp"),
            ImageFormat::Bmp => ("bmp", "image/bmp"),
            ImageFormat::Tiff => ("tif", "image/tiff"),
            _ => return Err("图片附件格式不支持".into()),
        };
        let (w, h) = reader.into_dimensions().map_err(|_| "附件图片尺寸无效")?;
        crate::media::check_image_size(w, h)?;
        file.rewind().map_err(|_| "附件图片无法读取")?;
        ImageReader::with_format(BufReader::new(file), format)
            .decode()
            .map_err(|_| "附件图片无法解码")?;
        return Ok((extension, kind));
    }
    if cover {
        return Err("视频封面须为可读取的图片".into());
    }
    file.rewind().map_err(|_| "视频附件无法读取")?;
    let mut sample = [0u8; 16];
    file.read_exact(&mut sample)
        .map_err(|_| "视频附件格式无效")?;
    match &sample[4..8] {
        b"ftyp" if &sample[8..12] == b"qt  " => Ok(("mov", "video/quicktime")),
        b"ftyp" => Ok(("mp4", "video/mp4")),
        b"moov" | b"mdat" => Ok(("mov", "video/quicktime")),
        _ => Err("附件视频格式不支持".into()),
    }
}

struct Stage<'a> {
    parent: &'a Dir,
    name: String,
    dir: Dir,
    identity: Identity,
    owned: Vec<(String, Identity)>,
    saved: bool,
}

impl<'a> Stage<'a> {
    fn open(parent: &'a Dir) -> Result<Self, String> {
        let name = format!("assets-{}", Uuid::new_v4());
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        {
            use cap_std::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        #[cfg(not(unix))]
        let _ = &mut builder;
        parent
            .create_dir_with(&name, &builder)
            .map_err(|_| "无法建立准备素材目录")?;
        let dir = parent
            .open_dir_nofollow(&name)
            .map_err(|_| "准备素材目录已变化")?;
        let identity = identify(
            &dir.try_clone()
                .map_err(|_| "准备素材目录无法核对")?
                .into_std_file(),
        )
        .map_err(|_| "准备素材目录无法核对")?;
        Ok(Self {
            parent,
            name,
            dir,
            identity,
            owned: Vec::new(),
            saved: false,
        })
    }

    fn current(&self) -> bool {
        self.parent
            .open_dir_nofollow(&self.name)
            .and_then(|dir| identify(&dir.into_std_file()))
            .is_ok_and(|id| id.device == self.identity.device && id.inode == self.identity.inode)
    }

    fn create_file(&mut self, name: &str) -> Result<File, String> {
        if !self.current() {
            return Err("准备素材目录已变化".into());
        }
        let mut flags = OpenOptions::new();
        flags
            .read(true)
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            flags.mode(0o600);
        }
        let file = self
            .dir
            .open_with(name, &flags)
            .map_err(|_| "无法创建附件暂存文件")?
            .into_std();
        let id = identify(&file).map_err(|_| "附件暂存文件无法核对")?;
        self.owned.push((name.to_owned(), id));
        Ok(file)
    }

    fn publish_file(&mut self, from: &str, to: &str) -> Result<(), String> {
        let index = self
            .owned
            .iter()
            .position(|(name, _)| name == from)
            .ok_or("附件暂存文件未登记")?;
        let id = self.owned[index].1.clone();
        if !self.current() || !self.matches(from, &id) {
            return Err("附件暂存文件已变化".into());
        }
        self.dir
            .hard_link(from, &self.dir, to)
            .map_err(|_| "无法保存附件文件")?;
        self.owned.push((to.to_owned(), id));
        self.dir
            .remove_file(from)
            .map_err(|_| "附件暂存文件待清理")?;
        self.owned.remove(index);
        Ok(())
    }

    fn matches(&self, name: &str, expected: &Identity) -> bool {
        if Path::new(name).file_name().and_then(|value| value.to_str()) != Some(name) {
            return false;
        }
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        self.dir
            .open_with(name, &options)
            .and_then(|file| identify(&file.into_std()))
            .is_ok_and(|id| id.device == expected.device && id.inode == expected.inode)
    }
}

impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if self.saved || !self.current() {
            return;
        }
        for (name, identity) in &self.owned {
            if self.current() && self.matches(name, identity) {
                let _ = self.dir.remove_file(name);
            }
        }
        if self.current() {
            let _ = self.parent.remove_dir(&self.name);
        }
    }
}

#[cfg(test)]
fn cleanup_fixture(store: &Store<'_>, automatic: bool, rows: usize) -> (Submit, String) {
    use super::{scheduler::discovery::preparation_id, Key};
    use sha2::{Digest, Sha256};

    let project = Uuid::new_v4().to_string();
    let first = Key { platform: "xiaohongshu".into(), record_id: "rec-1".into() };
    let scope = "a".repeat(64);
    let fingerprint = "b".repeat(64);
    let id = if automatic {
        preparation_id(&project, &first, &scope, &fingerprint, None)
    } else {
        Uuid::new_v4().to_string()
    };
    let set = format!("assets-{}", Uuid::new_v4());
    store.dir.create_dir(&set).unwrap();
    let dir = store.dir.open_dir_nofollow(&set).unwrap();
    let mut plan_rows = Vec::new();
    let mut material_rows = Vec::new();
    for index in 1..=rows {
        let record = format!("rec-{index}");
        let file = format!("record-{index:03}-001.png");
        dir.write(&file, b"asset").unwrap();
        plan_rows.push(json!({
            "key":{"platform":"xiaohongshu","recordId":record},"title":"样例","account":"图片号",
            "accountId":"example","channel":"蚁小二","publishTime":"2026-12-09T12:00:00Z",
            "scopeHash":scope,"fingerprint":fingerprint,
        }));
        material_rows.push(json!({"platform":"xiaohongshu","recordId":record,"files":[{
            "file":file,"originalName":"sample.png","sha256":format!("{:x}", Sha256::digest(b"asset")),"bytes":5,
            "mime":"image/png","cover":false
        }]}));
    }
    let plan: Plan = serde_json::from_value(json!({
        "version":1,"id":id,"projectId":project,"scanId":Uuid::new_v4().to_string(),
        "createdAt":"2026-12-09T11:00:00Z","phase":"materials_ready","cancelledAt":null,
        "materials":{"set":set,"preparedAt":"2026-12-09T11:30:00Z","rows":material_rows},
        "rows":plan_rows,
    })).unwrap();
    store.write(&plan, false, || Ok(())).unwrap();
    (Submit {
        project_id: project,
        id,
        record_id: first.record_id,
        platform: first.platform,
        dispatch_fingerprint: Some("d".repeat(64)),
        confirmed: Some(true),
        approved_music: None,
    }, set)
}

#[cfg(test)]
#[test]
fn published_materials_cleanup_keeps_manifest_and_leaves_untracked_or_manual_materials() {
    use std::cell::Cell;
    for (automatic, rows, keep_extra) in [
        (true, 1, false),
        (true, 1, true),
        (false, 1, false),
        (true, 2, false),
    ] {
        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let project = Dir::open_ambient_dir(root, cap_std::ambient_authority()).unwrap();
        let store = Store::open(&project, true).unwrap().unwrap();
        let (approval, set) = cleanup_fixture(&store, automatic, rows);
        let tracked = format!("{set}/record-001-001.png");
        let extra = format!("{set}/record-untracked.png");
        if keep_extra {
            store.dir.write(&extra, b"untracked").unwrap();
        }
        let read = || plan_file(&store.dir, &approval.project_id, &approval.id).unwrap().unwrap();
        let before = read();
        assert_eq!(before.list_view(Some(&store))["phase"], "materials_ready");
        assert!(serde_json::to_value(&before).unwrap().get("materialsCleaned").is_none());
        let flag_before_removal = Cell::new(false);
        clean_published_materials(&project, &approval, || {
            if read().materials_cleaned {
                assert!(store.dir.is_file(&tracked));
                flag_before_removal.set(true);
            }
            Ok(())
        }).unwrap();
        let after = read();
        let cleaned = automatic && rows == 1;
        assert_eq!(after.materials_cleaned, cleaned);
        assert_eq!(flag_before_removal.get(), cleaned);
        assert_eq!(store.dir.is_file(&tracked), !cleaned);
        assert_eq!(store.dir.is_dir(&set), keep_extra || !cleaned);
        assert_eq!(serde_json::to_value(&before.materials).unwrap(),
            serde_json::to_value(&after.materials).unwrap());
        assert_eq!(after.list_view(Some(&store))["phase"], "materials_ready");
        if keep_extra {
            assert_eq!(store.dir.read(&extra).unwrap(), b"untracked");
        }
        clean_published_materials(&project, &approval, || Ok(())).unwrap();
    }
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let project = Dir::open_ambient_dir(root, cap_std::ambient_authority()).unwrap();
    let store = Store::open(&project, true).unwrap().unwrap();
    let (mut douyin_approval, douyin_set) = cleanup_fixture(&store, true, 1);
    let mut douyin_plan = plan_file(&store.dir, &douyin_approval.project_id, &douyin_approval.id)
        .unwrap()
        .unwrap();
    douyin_approval.platform = "douyin".into();
    let douyin_key = super::Key {
        platform: "douyin".into(),
        record_id: douyin_approval.record_id.clone(),
    };
    let douyin_id = super::scheduler::discovery::preparation_id(
        &douyin_approval.project_id,
        &douyin_key,
        &douyin_plan.rows[0].scope_hash,
        &douyin_plan.rows[0].fingerprint,
        None,
    );
    douyin_approval.id = douyin_id.clone();
    douyin_plan.id = douyin_id;
    douyin_plan.rows[0].key.platform = "douyin".into();
    douyin_plan.materials.as_mut().unwrap().rows[0].platform = "douyin".into();
    store.write(&douyin_plan, false, || Ok(())).unwrap();
    clean_published_materials(&project, &douyin_approval, || Ok(())).unwrap();
    assert!(!store.dir.is_dir(&douyin_set));
    assert!(plan_file(&store.dir, &douyin_approval.project_id, &douyin_approval.id)
        .unwrap()
        .unwrap()
        .materials_cleaned);
}

#[cfg(all(test, unix))]
#[test]
fn published_materials_cleanup_never_follows_a_tracked_symlink() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let project = Dir::open_ambient_dir(&root, cap_std::ambient_authority()).unwrap();
    let store = Store::open(&project, true).unwrap().unwrap();
    let (approval, set) = cleanup_fixture(&store, true, 1);
    let tracked = root.join(".publishing").join(super::COLLECTION).join(&set).join("record-001-001.png");
    let target = root.join("keep.png");
    std::fs::write(&target, b"asset").unwrap();
    std::fs::remove_file(&tracked).unwrap();
    std::os::unix::fs::symlink(&target, &tracked).unwrap();
    assert!(clean_published_materials(&project, &approval, || Ok(())).is_err());
    assert!(std::fs::symlink_metadata(tracked).unwrap().is_symlink());
    assert_eq!(std::fs::read(target).unwrap(), b"asset");
    assert!(plan_file(&store.dir, &approval.project_id, &approval.id)
        .unwrap().unwrap().materials_cleaned);
}

#[cfg(test)]
#[test]
fn published_materials_cleanup_keeps_same_size_replacement() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let project = Dir::open_ambient_dir(root, cap_std::ambient_authority()).unwrap();
    let store = Store::open(&project, true).unwrap().unwrap();
    let (approval, set) = cleanup_fixture(&store, true, 1);
    let dir = store.dir.open_dir_nofollow(&set).unwrap();
    dir.rename("record-001-001.png", &dir, "original.png")
        .unwrap();
    dir.write("record-001-001.png", b"other").unwrap();

    assert!(clean_published_materials(&project, &approval, || Ok(())).is_err());
    assert_eq!(dir.read("record-001-001.png").unwrap(), b"other");
    assert_eq!(dir.read("original.png").unwrap(), b"asset");
}

#[cfg(test)]
#[test]
fn published_materials_cleanup_validates_manifest_before_marking_the_plan() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let project = Dir::open_ambient_dir(root, cap_std::ambient_authority()).unwrap();
    let store = Store::open(&project, true).unwrap().unwrap();
    let (approval, set) = cleanup_fixture(&store, true, 1);
    let read = || {
        plan_file(&store.dir, &approval.project_id, &approval.id)
            .unwrap()
            .unwrap()
    };

    for corrupt in ["record", "set", "file"] {
        let mut plan = read();
        let manifest = plan.materials.as_mut().unwrap();
        manifest.set.clone_from(&set);
        manifest.rows[0].record_id.clone_from(&approval.record_id);
        manifest.rows[0].files[0].file = "record-001-001.png".into();
        match corrupt {
            "record" => manifest.rows[0].record_id = "other".into(),
            "set" => manifest.set = "other".into(),
            _ => manifest.rows[0].files[0].file = "../other".into(),
        }
        store.write(&plan, true, || Ok(())).unwrap();
        assert!(clean_published_materials(&project, &approval, || Ok(())).is_err());
        assert!(!read().materials_cleaned);
        assert_eq!(
            store.dir.read(format!("{set}/record-001-001.png")).unwrap(),
            b"asset"
        );
    }
}

#[cfg(test)]
#[test]
fn publishing_materials_stages_valid_png_and_preserves_untracked_file_on_failure() {
    use image::{DynamicImage, ImageFormat, Rgb, RgbImage};
    use sha2::{Digest, Sha256};
    let temporary = tempfile::tempdir().unwrap();
    let dir = Dir::open_ambient_dir(temporary.path(), cap_std::ambient_authority()).unwrap();
    let mut stage = Stage::open(&dir).unwrap();
    let folder = temporary.path().join(&stage.name);
    let mut image = stage.create_file("record-001-001.part").unwrap();
    DynamicImage::ImageRgb8(RgbImage::from_pixel(2, 2, Rgb([27, 95, 133])))
        .write_to(&mut image, ImageFormat::Png)
        .unwrap();
    assert_eq!(inspect(&mut image, false).unwrap(), ("png", "image/png"));
    drop(image);
    stage
        .publish_file("record-001-001.part", "record-001-001.png")
        .unwrap();
    assert!(folder.join("record-001-001.png").is_file());
    let contents = std::fs::read(folder.join("record-001-001.png")).unwrap();
    let reference = Captured {
        file: "record-001-001.png".into(),
        original_name: "封面.png".into(),
        sha256: format!("{:x}", Sha256::digest(&contents)),
        bytes: contents.len() as u64,
        mime: "image/png".into(),
        cover: false,
        duration: None,
        width: None,
        height: None,
    };
    check_hash(&stage.dir, &reference).unwrap();
    let mut tampered = contents;
    tampered[0] ^= 1;
    std::fs::write(folder.join("record-001-001.png"), tampered).unwrap();
    assert!(check_hash(&stage.dir, &reference).is_err());
    std::fs::write(folder.join("untracked.txt"), b"kept").unwrap();
    drop(stage);
    assert!(!folder.join("record-001-001.png").exists());
    assert_eq!(
        std::fs::read(folder.join("untracked.txt")).unwrap(),
        b"kept"
    );
}

#[cfg(test)]
#[test]
fn video_manifest_validation_enforces_size_mime_and_optional_cover() {
    let captured = |file: &str, mime: &str, bytes: u64, cover: bool| Captured {
        file: file.into(),
        original_name: file.into(),
        sha256: "a".repeat(64),
        bytes,
        mime: mime.into(),
        cover,
        duration: (!cover).then_some(18.5),
        width: (!cover).then_some(1080),
        height: (!cover).then_some(1440),
    };
    let manifest_with = |files: Vec<Captured>| Manifest {
        set: "assets-1".into(),
        prepared_at: "2026-12-11T08:00:00Z".into(),
        rows: vec![MaterialRow {
            platform: "xiaohongshu".into(),
            record_id: "rec-video".into(),
            files,
        }],
    };
    let no_cover = manifest_with(vec![captured(
        "record-001-001.mp4",
        "video/mp4",
        80 * 1024 * 1024,
        false,
    )]);
    assert_eq!(
        no_cover
            .video_summary(Platform::Xiaohongshu, "rec-video")
            .unwrap(),
        (80 * 1024 * 1024, false)
    );
    let with_cover = manifest_with(vec![
        captured("record-001-001.mov", "video/quicktime", MAX_VIDEO_BYTES, false),
        captured("record-001-002.jpg", "image/jpeg", 1024 * 1024, true),
    ]);
    assert_eq!(
        with_cover
            .video_summary(Platform::Xiaohongshu, "rec-video")
            .unwrap(),
        (MAX_VIDEO_BYTES, true)
    );
    let oversized = manifest_with(vec![captured(
        "record-001-001.mp4",
        "video/mp4",
        MAX_VIDEO_BYTES + 1,
        false,
    )]);
    assert!(oversized
        .video_summary(Platform::Xiaohongshu, "rec-video")
        .is_err());
    let two_videos = manifest_with(vec![
        captured("record-001-001.mp4", "video/mp4", 1024, false),
        captured("record-001-002.mp4", "video/mp4", 1024, false),
    ]);
    assert!(two_videos
        .video_summary(Platform::Xiaohongshu, "rec-video")
        .is_err());
    let bad_cover = manifest_with(vec![
        captured("record-001-001.mp4", "video/mp4", 1024, false),
        captured("record-001-002.png", "image/png", MAX_IMAGE_BYTES + 1, true),
    ]);
    assert!(bad_cover
        .video_summary(Platform::Xiaohongshu, "rec-video")
        .is_err());
}

#[cfg(test)]
#[test]
fn sweep_terminal_preparations_cleans_cancelled_completed_tombstoned_and_protects_review_or_active() {
    use super::{scheduler::discovery::preparation_id, Key};
    use sha2::{Digest, Sha256};
    use std::collections::HashSet;

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let project = Dir::open_ambient_dir(&root, cap_std::ambient_authority()).unwrap();
    let store = Store::open(&project, true).unwrap().unwrap();
    let project_id = Uuid::new_v4().to_string();

    let make_plan = |rec_suffix: &str, automatic: bool, rows: usize, phase: &str, cancelled_at: Option<&str>, pub_time: &str, tombstoned: bool| -> (String, String) {
        let first = Key { platform: "xiaohongshu".into(), record_id: format!("rec-{rec_suffix}-1") };
        let scope = "a".repeat(64);
        let fingerprint = "b".repeat(64);
        let id = if automatic {
            preparation_id(&project_id, &first, &scope, &fingerprint, None)
        } else {
            Uuid::new_v4().to_string()
        };
        let set = format!("assets-{}", Uuid::new_v4());
        store.dir.create_dir(&set).unwrap();
        let dir = store.dir.open_dir_nofollow(&set).unwrap();
        let mut plan_rows = Vec::new();
        let mut mat_rows = Vec::new();
        for idx in 1..=rows {
            let rec = format!("rec-{rec_suffix}-{idx}");
            let file = format!("record-{idx:03}-001.png");
            dir.write(&file, b"asset").unwrap();
            plan_rows.push(json!({
                "key":{"platform":"xiaohongshu","recordId":rec},"title":"样例","account":"图片号",
                "accountId":"example","channel":"蚁小二","publishTime":pub_time,
                "scopeHash":scope,"fingerprint":fingerprint,
            }));
            mat_rows.push(json!({"platform":"xiaohongshu","recordId":rec,"files":[{
                "file":file,"originalName":"sample.png","sha256":format!("{:x}", Sha256::digest(b"asset")),"bytes":5,
                "mime":"image/png","cover":false
            }]}));
        }
        let mut plan: Plan = serde_json::from_value(json!({
            "version":1,"id":id,"projectId":project_id,"scanId":Uuid::new_v4().to_string(),
            "createdAt":"2026-12-09T11:00:00Z","phase":phase,"cancelledAt":cancelled_at,
            "materials":{"set":set,"preparedAt":"2026-12-09T11:30:00Z","rows":mat_rows},
            "rows":plan_rows,
        })).unwrap();
        plan.materials_cleaned = tombstoned;
        store.write(&plan, false, || Ok(())).unwrap();
        (id, set)
    };

    // 1. Multi-row manual plan in completed_plan_ids -> cleaned
    let (completed_id, completed_set) = make_plan("comp", false, 2, "materials_ready", None, "2026-12-18T10:00:00Z", false);
    // 2. Cancelled plan > 24h -> cleaned
    let (cancelled_id, cancelled_set) = make_plan("canc", false, 1, "cancelled", Some("2026-12-01T00:00:00Z"), "2026-12-20T10:00:00Z", false);
    // 3. Plan in Review / Active queue -> MUST BE PROTECTED even if publishTime is old
    let (protected_id, protected_set) = make_plan("prot", true, 1, "materials_ready", None, "2026-11-01T00:00:00Z", false);
    // 4. Tombstoned plan whose dir was previously left behind -> retried & cleaned
    let (_tomb_id, tomb_set) = make_plan("tomb", true, 1, "materials_ready", None, "2026-12-18T10:00:00Z", true);
    // 5. Future awaiting plan not in completed/cancelled -> PROTECTED
    let (future_id, future_set) = make_plan("fut", false, 1, "materials_ready", None, "2026-12-25T10:00:00Z", false);

    let protected = HashSet::from([protected_id.clone()]);
    let completed = HashSet::from([completed_id.clone()]);
    let now_sec = parse_rfc3339_sec("2026-12-18T12:00:00Z").unwrap();

    let cleaned = sweep_terminal_preparations(
        &project,
        &project_id,
        &protected,
        &completed,
        now_sec,
        || Ok(()),
    )
    .unwrap();
    assert_eq!(cleaned, 3);
    assert!(!store.dir.is_dir(&completed_set));
    assert!(!store.dir.is_dir(&cancelled_set));
    assert!(!store.dir.is_dir(&tomb_set));
    assert!(store.dir.is_dir(&protected_set));
    assert!(store.dir.is_dir(&future_set));
    assert!(plan_file(&store.dir, &project_id, &completed_id).unwrap().unwrap().materials_cleaned);
    assert!(plan_file(&store.dir, &project_id, &cancelled_id).unwrap().unwrap().materials_cleaned);
    assert!(!plan_file(&store.dir, &project_id, &protected_id).unwrap().unwrap().materials_cleaned);
    assert!(!plan_file(&store.dir, &project_id, &future_id).unwrap().unwrap().materials_cleaned);

    // 6. Verify feishu-materials protects records referenced by non-published tasks in workspace.json
    let pub_dir = root.join(".publishing");
    let fm_queued = pub_dir.join("feishu-materials/recQueued123");
    let fm_published = pub_dir.join("feishu-materials/recPublished456");
    std::fs::create_dir_all(&fm_queued).unwrap();
    std::fs::create_dir_all(&fm_published).unwrap();
    let f_q = fm_queued.join("1.png");
    let f_p = fm_published.join("1.png");
    std::fs::write(&f_q, b"q").unwrap();
    std::fs::write(&f_p, b"p").unwrap();
    let old_time = std::time::UNIX_EPOCH + std::time::Duration::from_secs((now_sec - 40 * 86_400) as u64);
    for target in [&f_q, &f_p] {
        std::fs::File::options().write(true).open(target).unwrap().set_times(std::fs::FileTimes::new().set_modified(old_time)).unwrap();
    }
    std::fs::File::options().read(true).open(&fm_queued).unwrap().set_times(std::fs::FileTimes::new().set_modified(old_time)).ok();
    std::fs::File::options().read(true).open(&fm_published).unwrap().set_times(std::fs::FileTimes::new().set_modified(old_time)).ok();
    std::fs::write(
        pub_dir.join("workspace.json"),
        json!({
            "tasks": [
                {"status": "queued", "images": ["/abs/.publishing/feishu-materials/recQueued123/1.png"]},
                {"status": "published", "images": ["/abs/.publishing/feishu-materials/recPublished456/1.png"]}
            ]
        }).to_string(),
    ).unwrap();
    sweep_old_feishu_materials(&project, now_sec);
    assert!(f_q.is_file(), "non-published task material in workspace.json must be preserved");
    assert!(!fm_published.exists(), "published-only old feishu-materials cache should be cleaned");
}
