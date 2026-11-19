use super::{backup, ensure_directory, music};
use crate::{
    backend::products::{ambient, child, directory_current, metadata, read_limited},
    file_identity::{identify, Identity},
};
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest as _;
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, ErrorKind},
    path::Path,
    time::UNIX_EPOCH,
};
use uuid::{Uuid, Version};

const DAY: u64 = 86_400_000;
const ENTRY_CAP: u64 = 512 * 1024 * 1024;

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
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _lock = backup::archive_lock(&anchor)?;
    backup::ensure_ready(&anchor)?;
    let (stats, entries) = scan(root, days, live)?;
    let id = Uuid::new_v4().to_string();
    let public = json!({"planId":id,"days":days,"expiresAt":now()+300_000,"stats":stats,
        "entries":entries.iter().map(|entry|json!({"id":entry.id,"bytes":entry.bytes})).collect::<Vec<_>>()});
    let directory = ensure_directory(root, "cache-plans-rust")?;
    let record = json!({"engine":"rust-v1","public":public,"entries":entries,"consumed":false});
    super::write_new(
        &directory.join(format!("{id}.json")),
        record.to_string().as_bytes(),
    )?;
    Ok(public)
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
            && !crate::conversations::recovery::process_exited(pid)
        {
            active.insert(id.to_owned());
        }
    }
    Ok(active)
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
    let identity = identify(&file).map_err(|_| "预览身份无法读回")?;
    let first = file.metadata().map_err(|_| "预览头无法读取")?;
    let sha256 = music::hash_copy(&file, io::sink()).map_err(|_| "预览摘要无法读取")?;
    let current = metadata(dir, name, limit)?;
    let next = current.metadata().map_err(|_| "预览大小无法核对")?;
    let modified = first.modified().map_err(|_| "预览修改时间无效")?;
    if identify(&current).ok().as_ref() != Some(&identity)
        || first.len() != next.len()
        || Some(modified) != next.modified().ok()
    {
        return Err("预览在读取时发生变化".into());
    }
    let modified_ns = modified
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|time| u64::try_from(time.as_nanos()).ok())
        .ok_or("预览修改时间无效")?;
    Ok(Record {
        identity,
        bytes: first.len(),
        modified_ns,
        sha256,
    })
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
fn rongjing_cache_preview_only_plans_expired_owned_entries_without_active_leases() {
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
        cache.join(expired).is_dir() && cache.join(active).is_dir() && cache.join(unknown).is_dir()
    );
}
