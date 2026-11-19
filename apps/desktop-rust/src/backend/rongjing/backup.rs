use super::{
    collage::library, ensure_directory, inspect, music, templates, unchanged, Template, MAX_INPUT,
};
use crate::backend::products::{ambient, child, directory_current, metadata, read_limited};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use image::ImageFormat;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{self, Cursor, Seek, Write},
    path::Path,
};
use uuid::Uuid;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

pub(super) const FORMAT: &str = "tuyan-rongjing-backup";
pub(super) const MAX_ZIP: u64 = 512 * 1024 * 1024;
pub(super) const MAX_EXPANDED: usize = 1024 * 1024 * 1024;
pub(super) const COLLAGE: &[&str] = &[
    "name",
    "layout",
    "rows",
    "cols",
    "gap",
    "padding",
    "backgroundColor",
    "cellAspectRatio",
    "outputWidth",
    "outputHeight",
    "outputCount",
];

pub(super) fn export(root: &Path, preferences: &Value) -> Result<Value, String> {
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _lock = archive_lock(&anchor)?;
    ensure_ready(&anchor)?;
    let (screens, unreadable) = templates(root)?;
    if !unreadable.is_empty() {
        return Err("有融景模板无法读取，备份已停止".into());
    }
    let collages = library::list(root)?;
    let backup_dir = ensure_directory(root, "backups")?;
    let destination = ambient(&backup_dir)?;
    let id = Uuid::new_v4().to_string();
    let mut temporary = tempfile::Builder::new()
        .prefix(".backup-")
        .tempfile_in(&backup_dir)
        .map_err(|_| "无法暂存融景备份")?;
    let (index, counts) = write_archive(
        temporary.as_file_mut(),
        root,
        &screens,
        &collages,
        preferences,
    )?;
    let file = temporary.as_file_mut();
    file.sync_all().map_err(|_| "备份归档无法落盘")?;
    let bytes = file.metadata().map_err(|_| "备份体积无法读取")?.len();
    if bytes > MAX_ZIP {
        return Err("备份 ZIP 超过 512 MiB".into());
    }
    verify_archive(file, &index)?;
    file.rewind().map_err(|_| "备份归档无法读取")?;
    let sha = music::hash_copy(&mut *file, io::sink()).map_err(|_| "备份摘要无法计算")?;
    let origin = identity(file)?;
    let directory = directory_identity(&destination)?;
    directory_current(&backup_dir, &destination)?;
    let receipts = ensure_directory(root, "backup-receipts")?;
    let record = json!({"id":id,"file":origin,"directory":directory,"bytes":bytes,"sha256":sha});
    super::write_new(
        &receipts.join(format!("{id}.json")),
        &serde_json::to_vec(&record).map_err(|_| "无法登记融景备份")?,
    )?;
    temporary
        .persist_noclobber(backup_dir.join(format!("{id}.zip")))
        .map_err(|_| "融景备份无法登记")?;
    Ok(
        json!({"backupId":id,"downloadUrl":format!("/api/rongjing/backups/{id}/content"),
        "bytes":bytes,"sha256":sha,"counts":counts,"preferences":preferences}),
    )
}

fn identity(file: &File) -> Result<Value, String> {
    let id = crate::file_identity::identify(file).map_err(|_| "备份文件身份无法核对")?;
    Ok(json!({"device":id.device,"inode":id.inode}))
}

fn directory_identity(directory: &Dir) -> Result<Value, String> {
    let file = directory
        .try_clone()
        .map_err(|_| "备份目录身份无法核对")?
        .into_std_file();
    identity(&file)
}

pub(super) fn open_download(root: &Path, id: &str) -> Result<File, String> {
    if !Uuid::parse_str(id).is_ok_and(|key| key.to_string() == id) {
        return Err("备份编号无效".into());
    }
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let receipts = child(&anchor, "backup-receipts")?.ok_or("备份尚无可核对的导出记录")?;
    directory_current(&root.join("backup-receipts"), &receipts)?;
    let record: Value =
        serde_json::from_slice(&read_limited(&receipts, &format!("{id}.json"), 4096)?)
            .map_err(|_| "备份导出记录损坏")?;
    let dir = child(&anchor, "backups")?.ok_or("原备份目录已变化")?;
    let expected = root.join("backups");
    directory_current(&expected, &dir)?;
    if record["id"] != id || record["directory"] != directory_identity(&dir)? {
        return Err("原备份目录已变化".into());
    }
    let mut file = metadata(&dir, &format!("{id}.zip"), MAX_ZIP)?;
    if record["file"] != identity(&file)?
        || record["bytes"] != file.metadata().map_err(|_| "备份文件无法核对")?.len()
    {
        return Err("原备份文件已变化".into());
    }
    let sha = music::hash_copy(&mut file, io::sink()).map_err(|_| "备份文件无法回读")?;
    if record["sha256"] != sha {
        return Err("备份文件与导出摘要不一致".into());
    }
    file.rewind().map_err(|_| "备份文件无法定位")?;
    Ok(file)
}

pub(super) fn archive_lock(root: &Dir) -> Result<File, String> {
    let file = root
        .open_with(
            ".tuyan-data.lock",
            OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .follow(FollowSymlinks::No),
        )
        .map_err(|_| "融景数据锁暂不可用")?
        .into_std();
    if !file.metadata().is_ok_and(|info| info.is_file())
        || !crate::file_identity::identify(&file).is_ok_and(|identity| identity.links == 1)
    {
        return Err("融景数据锁格式无效".into());
    }
    file.try_lock()
        .map_err(|_| "融景数据正在使用，请稍后重试")?;
    Ok(file)
}

pub(super) fn ensure_ready(root: &Dir) -> Result<(), String> {
    let Some(journals) = child(root, "restore-transactions")? else {
        return Ok(());
    };
    for entry in journals.entries().map_err(|_| "恢复状态无法读取")? {
        let name = entry.map_err(|_| "恢复状态无法读取")?.file_name();
        let Some(name) = name.to_str().filter(|name| Uuid::parse_str(name).is_ok()) else {
            continue;
        };
        let Some(directory) = child(&journals, name)? else {
            continue;
        };
        if let Err(error) = directory.symlink_metadata("journal.json") {
            if error.kind() == io::ErrorKind::NotFound {
                continue;
            }
            return Err("恢复状态无法读取".into());
        }
        let journal: Value =
            serde_json::from_slice(&read_limited(&directory, "journal.json", 1024 * 1024)?)
                .map_err(|_| "恢复记录损坏")?;
        if !matches!(journal["status"].as_str(), Some("restored" | "rolled_back")) {
            return Err("存在未结束的恢复事务，请先检查恢复状态".into());
        }
    }
    Ok(())
}

#[derive(Default)]
struct Index {
    entries: BTreeMap<String, Value>,
    folded: HashSet<String>,
    bytes: usize,
}

impl Index {
    fn append(
        &mut self,
        writer: &mut ZipWriter<&mut File>,
        name: String,
        bytes: &[u8],
    ) -> Result<(), String> {
        if self.entries.len() >= 1999 || self.bytes.saturating_add(bytes.len()) > MAX_EXPANDED {
            return Err("融景备份条目或展开体积超过限制".into());
        }
        let folded = icu_casemap::CaseMapper::new()
            .fold_string(&name)
            .into_owned();
        if !self.folded.insert(folded) {
            return Err("融景备份含有跨平台同名的模板".into());
        }
        archive_entry(writer, &name, bytes)?;
        self.bytes += bytes.len();
        self.entries.insert(
            name,
            json!({"sha256":format!("{:x}",Sha256::digest(bytes)),"bytes":bytes.len()}),
        );
        Ok(())
    }
}

fn archive_entry(
    writer: &mut ZipWriter<&mut File>,
    name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    writer
        .start_file(
            name,
            SimpleFileOptions::default()
                .compression_method(CompressionMethod::Deflated)
                .unix_permissions(0o600),
        )
        .map_err(|_| "无法写入归档条目")?;
    writer
        .write_all(bytes)
        .map_err(|_| "无法写入融景归档".into())
}

fn write_archive(
    file: &mut File,
    root: &Path,
    screens: &[Template],
    collages: &[Value],
    preferences: &Value,
) -> Result<(Index, Value), String> {
    let mut index = Index::default();
    let mut writer = ZipWriter::new(file);
    let mut backgrounds = BTreeMap::new();
    for item in screens {
        library::valid_name(&item.key)?;
        let name = item.info["name"].as_str().ok_or("原模板名称无效")?;
        let category = item.info["category"].as_str().ok_or("原模板分类无效")?;
        library::valid_name(name)?;
        library::valid_name(category)?;
        let preset = item.info["render_preset"].as_str().unwrap_or("clear");
        if !matches!(preset, "clear" | "paper" | "photo") {
            return Err("原模板渲染方式不兼容旧备份".into());
        }
        let (width, height) = item.output.unwrap_or((0, 0));
        if width > 10_000 || height > 10_000 {
            return Err("模板输出尺寸超出旧版备份范围".into());
        }
        let reference = match backgrounds.entry(item.digest) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let raw = unchanged(
                    &root.join("backgrounds"),
                    &item.background,
                    MAX_INPUT,
                    &item.digest,
                )?;
                let (bytes, ext) = portable_image(raw)?;
                let reference = format!("backgrounds/{:x}.{ext}", Sha256::digest(&bytes));
                if !index.entries.contains_key(&reference) {
                    index.append(&mut writer, reference.clone(), &bytes)?;
                }
                entry.insert(reference)
            }
        };
        let points = crate::media::order_points(item.points)?;
        let model = json!({"name":name,"category":category,"screen_points":points,
            "output_width":width,"output_height":height,"template_type":item.info["template_type"],
            "render_preset":preset,"background_ref":reference});
        validate_v1_template(&model, item.size)?;
        let bytes = serde_json::to_vec(&model).map_err(|_| "模板无法归档")?;
        index.append(&mut writer, format!("templates/{}.json", item.key), &bytes)?;
    }
    for item in collages {
        let name = item["name"].as_str().ok_or("拼图模板缺少名称")?;
        library::valid_name(name)?;
        let mut clean = serde_json::Map::new();
        for &key in COLLAGE {
            let value = item
                .get(key)
                .cloned()
                .or_else(|| (key == "outputCount").then(|| json!(0)))
                .ok_or("拼图模板缺少备份字段")?;
            clean.insert(key.into(), value);
        }
        index.append(
            &mut writer,
            format!("collages/{name}.json"),
            &serde_json::to_vec(&clean).map_err(|_| "拼图模板无法归档")?,
        )?;
    }
    let backgrounds = index
        .entries
        .keys()
        .filter(|key| key.starts_with("backgrounds/"))
        .count();
    let counts =
        json!({"templates":screens.len(),"backgrounds":backgrounds,"collages":collages.len()});
    let manifest = serde_json::to_vec(
        &json!({"format":FORMAT,"version":1,"preferences":preferences,"files":index.entries}),
    )
    .map_err(|_| "融景备份清单无效")?;
    if manifest.len() > 1024 * 1024 || index.bytes + manifest.len() > MAX_EXPANDED {
        return Err("融景备份清单超过范围".into());
    }
    archive_entry(&mut writer, "manifest.json", &manifest)?;
    writer.finish().map_err(|_| "融景备份无法完成")?;
    Ok((index, counts))
}

pub(super) fn validate_v1_template(input: &Value, (w, h): (u32, u32)) -> Result<(), String> {
    let fields = [
        "name",
        "category",
        "screen_points",
        "output_width",
        "output_height",
        "template_type",
        "render_preset",
        "background_ref",
    ];
    if !input.as_object().is_some_and(|record| {
        record.len() == fields.len() && fields.iter().all(|key| record.contains_key(*key))
    }) {
        return Err("备份模板含未知或缺失字段".into());
    }
    for key in ["name", "category"] {
        library::valid_name(input[key].as_str().ok_or("备份模板名称或分类无效")?)?;
    }
    if !matches!(
        input["template_type"].as_str(),
        Some("screen" | "document_paper")
    ) || !matches!(
        input["render_preset"].as_str(),
        Some("clear" | "paper" | "photo")
    ) {
        return Err("备份模板类型或渲染方式无效".into());
    }
    let width = input["output_width"]
        .as_u64()
        .ok_or("备份模板输出尺寸无效")?;
    let height = input["output_height"]
        .as_u64()
        .ok_or("备份模板输出尺寸无效")?;
    if (width, height) != (0, 0)
        && (!(1..=10000).contains(&width)
            || !(1..=10000).contains(&height)
            || width * height > 40_000_000)
    {
        return Err("备份模板输出尺寸超出范围".into());
    }
    let points: crate::media::Quad =
        serde_json::from_value(input["screen_points"].clone()).map_err(|_| "备份模板四角无效")?;
    if points.iter().any(|[x, y]| {
        !x.is_finite()
            || !y.is_finite()
            || *x < 0.0
            || *x >= f64::from(w)
            || *y < 0.0
            || *y >= f64::from(h)
    }) {
        return Err("备份模板四角超出背景".into());
    }
    let [[lx, ly], [rx, ry], [bx, by], [dx, dy]] = points;
    if !(lx < rx && dx < bx && ly < dy && ry < by) {
        return Err("备份模板四角须按左上、右上、右下、左下排列".into());
    }
    let mut twice_area = 0.0;
    for index in 0..4 {
        let (a, b, c) = (
            points[index],
            points[(index + 1) % 4],
            points[(index + 2) % 4],
        );
        let cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
        if cross <= 1e-6 || (b[0] - a[0]).hypot(b[1] - a[1]) < 1.0 {
            return Err("备份模板四角须形成有效的顺时针区域".into());
        }
        twice_area += a[0] * b[1] - a[1] * b[0];
    }
    if twice_area < 2.0 {
        return Err("备份模板的承载区域过小".into());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn rongjing_backup_archives_only_v1_records_and_referenced_backgrounds() {
    let store = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(store.path()).unwrap();
    for child in ["templates", "backgrounds", "collages"] {
        std::fs::create_dir(root.join(child)).unwrap();
    }
    let bg = root.join("backgrounds/screen.png");
    image::RgbImage::from_pixel(100, 80, image::Rgb([35, 50, 90]))
        .save(&bg)
        .unwrap();
    std::fs::write(
        root.join("backgrounds/unreferenced.png"),
        "not part of the archive",
    )
    .unwrap();
    for name in ["A", "B"] {
        let points = if name == "A" {
            json!([[10, 10], [90, 10], [90, 70], [10, 70]])
        } else {
            json!([[10, 10], [10, 70], [90, 70], [90, 10]])
        };
        let item = json!({"name":name,"category":"教室","template_type":"screen","background_path":bg,
            "screen_points":points,"output_width":0,"output_height":0,
            "render_preset":"clear","localOnly":"local-template-sentinel"});
        std::fs::write(
            root.join(format!("templates/{name}.json")),
            item.to_string(),
        )
        .unwrap();
    }
    let collage = json!({"name":"拼图","layout":"grid","rows":2,"cols":1,"gap":4,"padding":0,
        "backgroundColor":"#fff","cellAspectRatio":0,"outputWidth":1200,"outputHeight":1600,
        "outputCount":1,"localOnly":"local-collage-sentinel"});
    std::fs::write(root.join("collages/拼图.json"), collage.to_string()).unwrap();
    let prefs = json!({"cache":{"autoCleanup":false,"retentionDays":30},"ai":{"model":"fixture"}});
    let created = export(&root, &prefs).unwrap();
    assert_eq!(
        created["counts"],
        json!({"templates":2,"backgrounds":1,"collages":1})
    );
    let path = root.join(format!(
        "backups/{}.zip",
        created["backupId"].as_str().unwrap()
    ));
    let mut archive = ZipArchive::new(File::open(&path).unwrap()).unwrap();
    let read = |archive: &mut ZipArchive<File>, name: &str| -> Value {
        serde_json::from_reader(archive.by_name(name).unwrap()).unwrap()
    };
    let manifest = read(&mut archive, "manifest.json");
    assert_eq!(manifest["format"], FORMAT);
    assert_eq!(manifest["preferences"], prefs);
    let a = read(&mut archive, "templates/A.json");
    let b = read(&mut archive, "templates/B.json");
    assert_eq!(a["background_ref"], b["background_ref"]);
    assert_eq!(a["screen_points"], b["screen_points"]);
    assert!(a.get("localOnly").is_none() && a.get("background_path").is_none());
    assert!(read(&mut archive, "collages/拼图.json")
        .get("localOnly")
        .is_none());
    assert_eq!(archive.len(), 5);
    assert!(archive.by_name("backgrounds/unreferenced.png").is_err());
    let id = created["backupId"].as_str().unwrap();
    assert!(open_download(&root, id).is_ok());
    drop(archive);
    std::fs::rename(root.join("backups"), root.join("moved-backups")).unwrap();
    std::fs::create_dir(root.join("backups")).unwrap();
    std::fs::copy(root.join(format!("moved-backups/{id}.zip")), &path).unwrap();
    assert!(open_download(&root, id).is_err());
}

fn portable_image(raw: Vec<u8>) -> Result<(Vec<u8>, &'static str), String> {
    let (format, _) = inspect(&raw)?;
    let image =
        image::load_from_memory_with_format(&raw, format).map_err(|_| "背景图未能完整读取")?;
    match format {
        ImageFormat::Png => Ok((raw, "png")),
        ImageFormat::Jpeg => Ok((raw, "jpg")),
        _ => {
            let mut output = Cursor::new(Vec::new());
            image
                .write_to(&mut output, ImageFormat::Png)
                .map_err(|_| "背景无法转换为旧版备份格式")?;
            if output.get_ref().len() > MAX_INPUT {
                return Err("转换后的背景超过旧版备份的 20 MiB 上限".into());
            }
            Ok((output.into_inner(), "png"))
        }
    }
}

fn verify_archive(file: &mut File, index: &Index) -> Result<(), String> {
    let mut archive = ZipArchive::new(file).map_err(|_| "备份 ZIP 无法回读")?;
    if archive.len() != index.entries.len() + 1 {
        return Err("归档条目与清单不一致".into());
    }
    for (entry, metadata) in &index.entries {
        let item = archive.by_name(entry).map_err(|_| "归档条目不存在")?;
        if metadata["bytes"] != item.size() {
            return Err("归档条目尺寸核对失败".into());
        }
        let sha = music::hash_copy(item, io::sink()).map_err(|_| "归档条目回读失败")?;
        if metadata["sha256"] != sha {
            return Err("归档条目摘要核对失败".into());
        }
    }
    Ok(())
}
