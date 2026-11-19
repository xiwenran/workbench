use super::{
    backup::{self, COLLAGE, FORMAT, MAX_EXPANDED, MAX_ZIP},
    collage::library,
    ensure_directory, inspect, music, templates,
};
use crate::backend::products::{ambient, child, directory_current, metadata};
use image::ImageFormat;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{self, ErrorKind, Read, Seek, SeekFrom},
    path::Path,
};
use tempfile::NamedTempFile;
use uuid::Uuid;
use zip::ZipArchive;

mod transaction;
pub(super) use transaction::{commit,pending,recover};
pub(super) use transaction::move_noclobber;

const MAX_METADATA: usize = 1024 * 1024;

pub(super) fn register(root: &Path, source: NamedTempFile) -> Result<Value, String> {
    let folder = root.join("restore-uploads");
    let anchor = ambient(&folder)?;
    directory_current(&folder, &anchor)?;
    let mut file = source.reopen().map_err(|_| "无法核对已上传的备份")?;
    let bytes = file.metadata().map_err(|_| "无法读取备份体积")?.len();
    bound_zip(&mut file, bytes)?;
    file.rewind().map_err(|_| "无法定位已上传的备份")?;
    let hash = music::hash_copy(file, io::sink()).map_err(|_| "无法核对上传备份的摘要")?;
    let id = Uuid::new_v4().to_string();
    directory_current(&folder, &anchor)?;
    source
        .persist_noclobber(folder.join(format!("{id}.zip")))
        .map_err(|_| "无法登记上传备份")?;
    Ok(json!({"archiveId":id,"bytes":bytes,"sha256":hash}))
}

fn bound_zip(file: &mut File, size: u64) -> Result<usize, String> {
    if !(22..=MAX_ZIP).contains(&size) {
        return Err("备份 ZIP 大小无效".into());
    }
    let length = size.min(65_557) as usize;
    let mut tail = vec![0; length];
    file.seek(SeekFrom::End(-(length as i64)))
        .and_then(|_| file.read_exact(&mut tail))
        .map_err(|_| "备份 ZIP 无法读取")?;
    let end = (0..=length - 22)
        .rev()
        .find(|&offset| {
            tail[offset..offset + 4] == [0x50, 0x4b, 0x05, 0x06]
                && offset + 22 + u16::from_le_bytes([tail[offset + 20], tail[offset + 21]]) as usize
                    == length
        })
        .ok_or("备份 ZIP 缺少有效目录")?;
    let double = |offset| u16::from_le_bytes([tail[end + offset], tail[end + offset + 1]]);
    let count = double(10);
    if double(4) != 0 || double(6) != 0 || double(8) != count || !(1..=2000).contains(&count) {
        return Err("备份 ZIP 条目数或分卷格式无效".into());
    }
    // A v1 backup never needs a ZIP64 directory. Reject its locator before library allocation.
    if end >= 20 && tail[end - 20..end - 16] == [0x50, 0x4b, 0x06, 0x07] {
        return Err("备份 ZIP 的目录格式不符合 v1".into());
    }
    Ok(count as usize)
}

struct Models {
    templates: BTreeMap<String, Value>,
    collages: BTreeMap<String, Value>,
    preferences: Value,
    manifest: Value,
}

fn fold(name: &str) -> String {
    icu_casemap::CaseMapper::new()
        .fold_string(name)
        .into_owned()
}

fn exact(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|fields| {
        fields.len() == keys.len() && keys.iter().all(|key| fields.contains_key(*key))
    })
}

fn digest(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn approved_entry(name: &str) -> bool {
    if name == "manifest.json" {
        return true;
    }
    let Some((folder, file)) = name.split_once('/') else {
        return false;
    };
    let Some((stem, ext)) = file.rsplit_once('.') else {
        return false;
    };
    if file.contains(['/', '\\', '\0']) {
        return false;
    }
    match folder {
        "backgrounds" => digest(stem) && matches!(ext, "png" | "jpg"),
        "templates" | "collages" => ext == "json" && library::valid_name(stem).is_ok(),
        _ => false,
    }
}

fn preferences(value: &Value) -> Result<Value, String> {
    let cache = &value["cache"];
    let ai = &value["ai"];
    if !exact(value, &["cache", "ai"])
        || !exact(cache, &["autoCleanup", "retentionDays"])
        || !exact(ai, &["model"])
        || !cache["autoCleanup"].is_boolean()
        || !cache["retentionDays"]
            .as_u64()
            .is_some_and(|n| (1..=365).contains(&n))
        || !ai["model"]
            .as_str()
            .is_some_and(|model| !model.trim().is_empty() && model.chars().count() <= 200)
    {
        return Err("备份偏好字段或取值无效".into());
    }
    Ok(value.clone())
}

fn load_archive(file: &mut File, size: u64) -> Result<Models, String> {
    let entries = bound_zip(file, size)?;
    let mut zip = ZipArchive::new(file).map_err(|_| "备份 ZIP 无法读取")?;
    if zip.len() != entries {
        return Err("备份 ZIP 条目重复或目录数量不一致".into());
    }
    let mut names = BTreeMap::new();
    let mut folded = HashSet::new();
    let mut total = 0u64;
    for index in 0..zip.len() {
        let entry = zip.by_index(index).map_err(|_| "备份 ZIP 条目无法读取")?;
        let name = std::str::from_utf8(entry.name_raw()).map_err(|_| "备份文件名称编码无效")?;
        let limit = if name.ends_with(".json") {
            MAX_METADATA
        } else {
            super::MAX_INPUT
        };
        if !approved_entry(name)
            || entry.is_dir()
            || entry.is_symlink()
            || entry.encrypted()
            || entry.size() == 0
            || entry.size() > limit as u64
            || !folded.insert(fold(name))
        {
            return Err("备份含越界、重复或不支持的条目".into());
        }
        total = total.saturating_add(entry.size());
        names.insert(name.to_owned(), entry.size());
    }
    if total > MAX_EXPANDED as u64 {
        return Err("备份展开体积超过限制".into());
    }
    let manifest_size = names
        .remove("manifest.json")
        .ok_or("备份缺少 manifest.json")?;
    let manifest: Value =
        serde_json::from_slice(&read_entry(&mut zip, "manifest.json", manifest_size)?)
            .map_err(|_| "备份清单无法读取")?;
    if !exact(&manifest, &["format", "version", "preferences", "files"])
        || manifest["format"] != FORMAT
        || manifest["version"] != 1
    {
        return Err("备份不是兼容的融景 v1 格式".into());
    }
    let preferences = preferences(&manifest["preferences"])?;
    let files = manifest["files"]
        .as_object()
        .filter(|files| files.len() == names.len())
        .ok_or("清单与备份文件集合不一致")?;
    for (name, record) in files {
        if !exact(record, &["bytes", "sha256"])
            || record["bytes"].as_u64() != names.get(name).copied()
            || !record["sha256"].as_str().is_some_and(digest)
        {
            return Err("归档清单的大小或摘要无效".into());
        }
    }
    let mut backgrounds = BTreeMap::new();
    for (name, record) in files
        .iter()
        .filter(|(name, _)| name.starts_with("backgrounds/"))
    {
        let bytes = verified_entry(&mut zip, name, record)?;
        let (format, size) = inspect(&bytes)?;
        let extension = match format {
            ImageFormat::Png => "png",
            ImageFormat::Jpeg => "jpg",
            _ => return Err("备份背景格式无效".into()),
        };
        if name
            != &format!(
                "backgrounds/{}.{extension}",
                record["sha256"].as_str().unwrap_or_default()
            )
        {
            return Err("备份背景与内容编号不符".into());
        }
        image::load_from_memory_with_format(&bytes, format).map_err(|_| "备份背景图损坏")?;
        backgrounds.insert(name.as_str(), size);
    }
    let mut templates = BTreeMap::new();
    let mut collages = BTreeMap::new();
    let mut referenced = HashSet::new();
    for (name, record) in files
        .iter()
        .filter(|(name, _)| !name.starts_with("backgrounds/"))
    {
        let (folder, file) = name.split_once('/').ok_or("备份条目路径无效")?;
        let key = file.strip_suffix(".json").ok_or("备份条目格式无效")?;
        let model: Value = serde_json::from_slice(&verified_entry(&mut zip, name, record)?)
            .map_err(|_| "备份模板内容无法读取")?;
        if folder == "templates" {
            let reference = model["background_ref"].as_str().ok_or("模板缺少背景引用")?;
            let size = backgrounds
                .get(reference)
                .copied()
                .ok_or("模板引用归档外背景")?;
            backup::validate_v1_template(&model, size)?;
            referenced.insert(reference.to_owned());
            templates.insert(key.to_owned(), model);
        } else {
            if !exact(&model, COLLAGE) {
                return Err("备份拼图模板包含未知或缺失字段".into());
            }
            library::validate_layout(&model)?;
            let name = model["name"].as_str().ok_or("备份拼图模板名称无效")?;
            library::valid_name(name)?;
            collages.insert(key.to_owned(), model);
        }
    }
    if referenced.len() != backgrounds.len() {
        return Err("备份包含未被模板引用的背景".into());
    }
    Ok(Models {
        templates,
        collages,
        preferences,
        manifest: manifest["files"].clone(),
    })
}

fn read_entry<R: Read + Seek>(
    zip: &mut ZipArchive<R>,
    name: &str,
    size: u64,
) -> Result<Vec<u8>, String> {
    let entry = zip.by_name(name).map_err(|_| "归档缺少清单中的文件")?;
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(size as usize)
        .map_err(|_| "备份条目占用过大")?;
    entry
        .take(size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "归档条目 CRC 或内容无法读取")?;
    if bytes.len() as u64 != size {
        return Err("归档条目长度与清单不符".into());
    }
    Ok(bytes)
}

fn verified_entry<R: Read + Seek>(
    zip: &mut ZipArchive<R>,
    name: &str,
    record: &Value,
) -> Result<Vec<u8>, String> {
    let bytes = read_entry(
        zip,
        name,
        record["bytes"].as_u64().ok_or("清单记录缺少字节数")?,
    )?;
    if record["sha256"] != format!("{:x}", Sha256::digest(&bytes)) {
        return Err("归档条目摘要与清单不符".into());
    }
    Ok(bytes)
}

pub(super) fn preview(root: &Path, before: &Value, input: &Value) -> Result<Value, String> {
    let id = input["archiveId"]
        .as_str()
        .filter(|id| Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == *id))
        .ok_or("请选择已上传的备份")?;
    let mode = input["mode"]
        .as_str()
        .filter(|mode| matches!(*mode, "merge" | "replace"))
        .ok_or("恢复模式无效")?;
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _lock = backup::archive_lock(&anchor)?;
    backup::ensure_ready(&anchor)?;
    let prepared = prepare(root, &anchor, before, id, mode)?;
    let plan = Uuid::new_v4().to_string();
    let mut preview = prepared.summary;
    preview["planId"] = json!(plan);
    preview["expiresAt"] = json!(now_ms() + 600_000);
    let dir = ensure_directory(root, "restore-plans")?;
    let record = json!({"public":preview,"archiveId":id,"engine":"rust-v1","consumed":false});
    super::write_new(
        &dir.join(format!("{plan}.json")),
        record.to_string().as_bytes(),
    )?;
    Ok(preview)
}

fn now_ms() -> u64 {
    time::OffsetDateTime::now_utc().unix_timestamp().max(0) as u64 * 1000
}

struct Prepared {
    archive: File,
    incoming: Models,
    summary: Value,
    screens: Vec<String>,
    collages: Vec<String>,
    managed: HashSet<String>,
}

fn prepare(
    root: &Path,
    anchor: &cap_std::fs::Dir,
    before: &Value,
    id: &str,
    mode: &str,
) -> Result<Prepared, String> {
    if !Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
        || !matches!(mode, "merge" | "replace")
    {
        return Err("恢复预览身份无效".into());
    }
    let uploads = child(&anchor, "restore-uploads")?.ok_or("未找到已上传的备份")?;
    directory_current(&root.join("restore-uploads"), &uploads)?;
    let mut file = metadata(&uploads, &format!("{id}.zip"), MAX_ZIP)?;
    let initial = file.metadata().map_err(|_| "无法核对上传备份")?;
    let archive_sha =
        music::hash_copy(&mut file, io::sink()).map_err(|_| "无法计算上传备份摘要")?;
    let incoming = load_archive(&mut file, initial.len())?;
    let after = file.metadata().map_err(|_| "无法核对上传备份")?;
    if initial.len() != after.len() || initial.modified().ok() != after.modified().ok() {
        return Err("上传的备份在读取期间发生变化".into());
    }
    let (screens, unreadable) = templates(root)?;
    if !unreadable.is_empty() {
        return Err("有本机模板无法读取，恢复预览已停止".into());
    }
    let local_collages = library::list_records(root)?
        .into_iter()
        .collect::<BTreeMap<_, _>>();
    let screen_keys = screens
        .iter()
        .map(|template| (template.key.clone(), template.info.clone()))
        .collect::<BTreeMap<_, _>>();
    let mut changes = Changes::default();
    let wanted = changes.compare("templates", &screen_keys, &incoming.templates, mode);
    let wanted_collages = changes.compare("collages", &local_collages, &incoming.collages, mode);
    let mut managed = HashSet::new();
    for item in &screens {
        managed.insert(format!("templates/{}.json", item.key));
        let name = item
            .background
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("本机背景名称无效")?;
        managed.insert(format!("backgrounds/{name}"));
    }
    managed.extend(
        local_collages
            .keys()
            .map(|key| format!("collages/{key}.json")),
    );
    let mut target_backgrounds = BTreeMap::new();
    let backgrounds = child(&anchor, "backgrounds")?;
    for key in &wanted {
        let reference = incoming.templates[key]["background_ref"]
            .as_str()
            .ok_or("备份模板背景失效")?;
        let name = reference
            .strip_prefix("backgrounds/")
            .ok_or("备份背景路径无效")?;
        if target_backgrounds.contains_key(name) {
            continue;
        }
        let state = if let Some(dir) = &backgrounds {
            directory_current(&root.join("backgrounds"), dir)?;
            match dir.symlink_metadata(name) {
                Err(error) if error.kind() == ErrorKind::NotFound => None,
                Err(_) => return Err("本机背景无法核对".into()),
                Ok(_) => Some(
                    music::hash_copy(metadata(dir, name, super::MAX_INPUT as u64)?, io::sink())
                        .map_err(|_| "本机背景无法核对")?,
                ),
            }
        } else {
            None
        };
        if state.as_deref().is_some_and(|hash| !name.starts_with(hash))
            && !(mode == "replace"
                && screens
                    .iter()
                    .any(|item| item.background == root.join(reference)))
        {
            return Err("恢复目标与本机背景冲突".into());
        }
        target_backgrounds.insert(name.to_owned(), state);
    }
    let raw = managed
        .iter()
        .map(|name| {
            let record =
                transaction::fingerprint(root, name)?.ok_or("原融景文件已变化，请重新预览")?;
            Ok((name, record))
        })
        .collect::<Result<BTreeMap<_, _>, String>>()?;
    let target = json!({"screens":screens.iter().map(|item|(&item.key,item.revision())).collect::<BTreeMap<_,_>>(),
        "collages":local_collages,"backgroundTargets":target_backgrounds,"managedBytes":raw,"preferences":before});
    let target_sha = format!("{:x}", Sha256::digest(target.to_string()));
    let summary = json!({"archiveSha256":archive_sha,"targetSha256":target_sha,
        "mode":mode,"changes":changes.value(),
        "preferences":{"before":before,"after":incoming.preferences},
        "warnings":["恢复前请退出其他工作台版本。"]});
    Ok(Prepared {
        archive: file,
        incoming,
        summary,
        screens: wanted,
        collages: wanted_collages,
        managed,
    })
}

#[derive(Default)]
struct Changes {
    added: Vec<String>,
    skipped: Vec<String>,
    replaced: Vec<String>,
    removed: Vec<String>,
}

impl Changes {
    fn compare(
        &mut self,
        group: &str,
        local: &BTreeMap<String, Value>,
        archive: &BTreeMap<String, Value>,
        mode: &str,
    ) -> Vec<String> {
        let local_keys: HashSet<_> = local.keys().map(|key| fold(key)).collect();
        let identities: HashSet<_> = local
            .values()
            .map(|value| {
                (
                    fold(value["category"].as_str().unwrap_or_default()),
                    fold(value["name"].as_str().unwrap_or_default()),
                )
            })
            .collect();
        let archive_keys: HashSet<_> = archive.keys().map(|key| fold(key)).collect();
        let mut selected = Vec::new();
        for (key, value) in archive {
            let exists = local_keys.contains(&fold(key));
            let identity = (
                fold(value["category"].as_str().unwrap_or_default()),
                fold(value["name"].as_str().unwrap_or_default()),
            );
            let path = format!("{group}/{key}");
            if mode == "merge" && (exists || identities.contains(&identity)) {
                self.skipped.push(path);
            } else {
                if exists {
                    self.replaced.push(path);
                } else {
                    self.added.push(path);
                }
                selected.push(key.clone());
            }
        }
        if mode == "replace" {
            self.removed.extend(
                local
                    .keys()
                    .filter(|key| !archive_keys.contains(&fold(key)))
                    .map(|key| format!("{group}/{key}")),
            );
        }
        selected
    }
    fn value(self) -> Value {
        json!({"added":self.added,"skipped":self.skipped,"replaced":self.replaced,"removed":self.removed})
    }
}

#[cfg(test)]
#[test]
fn rongjing_restore_preview_reads_v1_and_distinguishes_merge_from_replace() {
    use std::io::Write;
    let store = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(store.path()).unwrap();
    let incoming = ensure_directory(&base, "incoming").unwrap();
    let local = ensure_directory(&base, "local").unwrap();
    let a = ensure_directory(&incoming, "collages").unwrap();
    let b = ensure_directory(&local, "collages").unwrap();
    let collage = |name| {
        json!({"name":name,"layout":"grid","rows":2,"cols":1,"gap":4,"padding":0,
        "backgroundColor":"#fff","cellAspectRatio":0,"outputWidth":1200,"outputHeight":1600,"outputCount":1})
    };
    for (dir, names) in [(&a, ["A", "C"]), (&b, ["A", "B"])] {
        for name in names {
            std::fs::write(dir.join(format!("{name}.json")), collage(name).to_string()).unwrap();
        }
    }
    let before = json!({"cache":{"autoCleanup":false,"retentionDays":30},"ai":{"model":"local"}});
    let after = json!({"cache":{"autoCleanup":true,"retentionDays":12},"ai":{"model":"archive"}});
    let saved = backup::export(&incoming, &after).unwrap();
    let bytes = std::fs::read(incoming.join(format!(
        "backups/{}.zip",
        saved["backupId"].as_str().unwrap()
    )))
    .unwrap();
    let uploads = ensure_directory(&local, "restore-uploads").unwrap();
    let mut file = NamedTempFile::new_in(&uploads).unwrap();
    file.write_all(&bytes).unwrap();
    let uploaded = register(&local, file).unwrap();
    let id = &uploaded["archiveId"];
    let merge = preview(&local, &before, &json!({"archiveId":id,"mode":"merge"})).unwrap();
    assert_eq!(merge["changes"]["added"], json!(["collages/C"]));
    assert_eq!(merge["changes"]["skipped"], json!(["collages/A"]));
    let replace = preview(&local, &before, &json!({"archiveId":id,"mode":"replace"})).unwrap();
    assert_eq!(replace["changes"]["replaced"], json!(["collages/A"]));
    assert_eq!(replace["changes"]["removed"], json!(["collages/B"]));
    assert_eq!(replace["preferences"]["after"], after);
    assert_eq!(replace["archiveSha256"], uploaded["sha256"]);
    assert!(b.join("B.json").is_file());
    assert!(!b.join("C.json").exists());
    assert!(!approved_entry("templates/../name.json"));

    let mut file = NamedTempFile::new_in(&uploads).unwrap();
    let name = "collages/legacy-filename.json";
    let model = collage("A").to_string();
    let mut writer = zip::ZipWriter::new(file.as_file_mut());
    let options = zip::write::SimpleFileOptions::default();
    writer.start_file(name, options).unwrap();
    writer.write_all(model.as_bytes()).unwrap();
    writer.start_file("manifest.json", options).unwrap();
    let manifest = json!({"format":FORMAT,"version":1,"preferences":after,
        "files":{(name):{"bytes":model.len(),"sha256":format!("{:x}",Sha256::digest(model.as_bytes()))}}});
    writer.write_all(manifest.to_string().as_bytes()).unwrap();
    writer.finish().unwrap();
    let id = register(&local, file).unwrap()["archiveId"].clone();
    let alias = preview(&local, &before, &json!({"archiveId":id,"mode":"replace"})).unwrap();
    assert_eq!(
        alias["changes"]["added"],
        json!(["collages/legacy-filename"])
    );
    assert_eq!(
        alias["changes"]["removed"],
        json!(["collages/A", "collages/B"])
    );
}
