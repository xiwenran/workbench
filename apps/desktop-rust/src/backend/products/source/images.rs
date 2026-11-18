use super::super::{
    child, directory_current, ensure_dir, metadata, read_limited, write_new, ImageKind,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{BufReader, Read, Seek},
    path::Path,
};
use uuid::Uuid;

const MANIFEST: &str = "图片清单.json";
const MANIFEST_LIMIT: u64 = 2 * 1024 * 1024;

pub(super) struct Image<'a> {
    pub(super) record: &'a str,
    pub(super) field: &'static str,
    pub(super) index: usize,
    ordinal: usize,
    name: &'a str,
    size: u64,
}

impl Image<'_> {
    fn leaf(&self, extension: &str) -> String {
        format!("{:03}.{extension}", self.ordinal)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Manifest {
    source: Value,
    pub(super) files: Vec<Receipt>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Receipt {
    record_id: String,
    group: String,
    filename: String,
    original_name: String,
    kind: ImageKind,
    bytes: u64,
    sha256: String,
}

fn planned(summary: &Value) -> Result<Vec<Image<'_>>, String> {
    let mut result = Vec::new();
    let product = summary["productRecordId"]
        .as_str()
        .ok_or("飞书商品记录无法核对")?;
    let mains = summary["mainImages"].as_array().ok_or("飞书主图无法核对")?;
    let details = summary["detailImages"]
        .as_array()
        .ok_or("飞书详情图无法核对")?;
    let skus = summary["skus"].as_array().ok_or("飞书规格无法核对")?;
    fn plan<'a>(
        record: &'a str,
        field: &'static str,
        index: usize,
        ordinal: usize,
        asset: &'a Value,
    ) -> Result<Image<'a>, String> {
        Ok(Image {
            record,
            field,
            index,
            ordinal,
            name: asset["name"].as_str().ok_or("飞书图片名称无法核对")?,
            size: asset["bytes"]
                .as_u64()
                .filter(|size| *size > 0)
                .ok_or("飞书图片大小无法核对")?,
        })
    }
    for (field, list) in [("主图", mains), ("详情图", details)] {
        for (index, image) in list.iter().enumerate() {
            result.push(plan(product, field, index, index + 1, image)?);
        }
    }
    for (index, sku) in skus.iter().enumerate() {
        let record = sku["recordId"].as_str().ok_or("飞书规格记录无法核对")?;
        if let Some(image) = sku["images"].get(0) {
            result.push(plan(record, "规格图", 0, index + 1, image)?);
        }
    }
    if result.is_empty() {
        return Err("飞书商品尚无可下载的图片".into());
    }
    Ok(result)
}

pub(super) fn store(
    project: &Path,
    root: &Dir,
    summary: &Value,
    guard: &impl Fn() -> Result<(), String>,
    mut transfer: impl FnMut(
        &Image<'_>,
        &mut File,
        &dyn Fn() -> Result<(), String>,
    ) -> Result<(u64, String), String>,
) -> Result<Value, String> {
    let revision = summary["sourceRevision"]
        .as_str()
        .filter(|rev| {
            rev.len() == 64
                && rev
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or("飞书资料版本无法核对")?;
    let images = planned(summary)?;
    let basepath = project.join("商品").join("飞书资料");
    let final_path = basepath.join(revision);
    let directory = final_path.to_str().ok_or("商品图片目录无法显示")?;
    guard()?;
    let base = ensure_dir(&ensure_dir(root, "商品")?, "飞书资料")?;
    let current = || {
        guard()?;
        directory_current(&basepath, &base)
    };
    current()?;
    let result = |reused| json!({"sourceRevision":revision,"directory":directory,"fileCount":images.len(),"reused":reused});
    if let Some(existing) = child(&base, revision)? {
        verify(&existing, summary, &images, &current)?;
        directory_current(&final_path, &existing)?;
        return Ok(result(true));
    }

    let pending_name = format!(".download-{}", Uuid::new_v4());
    base.create_dir(&pending_name)
        .map_err(|_| "无法建立飞书图片临时目录")?;
    let pending = child(&base, &pending_name)?.ok_or("飞书图片临时目录已变化")?;
    let pending_path = basepath.join(&pending_name);
    let save_guard = || {
        current()?;
        directory_current(&pending_path, &pending)
    };
    let saved = (|| -> Result<Value, String> {
        let mut files = Vec::with_capacity(images.len());
        for image in &images {
            save_guard()?;
            let group = ensure_dir(&pending, image.field)?;
            let group_path = pending_path.join(image.field);
            let file_guard = || {
                save_guard()?;
                directory_current(&group_path, &group)
            };
            file_guard()?;
            let temp = image.leaf("download");
            let mut options = OpenOptions::new();
            options
                .read(true)
                .write(true)
                .create_new(true)
                .follow(FollowSymlinks::No);
            let mut file = group
                .open_with(&temp, &options)
                .map_err(|_| "无法创建飞书图片临时文件")?
                .into_std();
            let (bytes, sha256) = transfer(image, &mut file, &file_guard)?;
            if bytes != image.size || !file.metadata().is_ok_and(|meta| meta.len() == bytes) {
                return Err("飞书图片大小与原记录不符".into());
            }
            let kind = image_kind(&mut file)?;
            let filename = image.leaf(kind.extension());
            file.sync_all().map_err(|_| "飞书图片无法保存")?;
            drop(file);
            file_guard()?;
            group
                .rename(&temp, &group, &filename)
                .map_err(|_| "飞书图片无法整理")?;
            files.push(Receipt {
                record_id: image.record.into(),
                group: image.field.into(),
                filename,
                original_name: image.name.into(),
                kind,
                bytes,
                sha256,
            });
        }
        let manifest = Manifest {
            source: summary.clone(),
            files,
        };
        let json = serde_json::to_vec_pretty(&manifest).map_err(|_| "飞书图片清单无法生成")?;
        if json.len() as u64 > MANIFEST_LIMIT {
            return Err("飞书图片清单超过可保存大小".into());
        }
        write_new(&pending, MANIFEST, &json)?;
        save_guard()?;
        if child(&base, revision)?.is_some() {
            return Err("另一批次已完成同一份飞书资料，请重新读取下载结果".into());
        }
        base.rename(&pending_name, &base, revision)
            .map_err(|_| "飞书商品图片无法保存到工作区")?;
        Ok(result(false))
    })();
    if saved.is_err() && directory_current(&pending_path, &pending).is_ok() {
        pending
            .remove_open_dir_all()
            .map_err(|_| "图片下载未完成，临时目录待清理")?;
    }
    saved
}

fn image_kind(file: &mut File) -> Result<ImageKind, String> {
    file.rewind().map_err(|_| "飞书图片无法读取")?;
    let reader = image::ImageReader::new(BufReader::new(file))
        .with_guessed_format()
        .map_err(|_| "飞书图片格式无法核对")?;
    let kind = match reader.format() {
        Some(image::ImageFormat::Png) => ImageKind::Png,
        Some(image::ImageFormat::Jpeg) => ImageKind::Jpg,
        Some(image::ImageFormat::WebP) => ImageKind::Webp,
        _ => return Err("飞书商品图片须为 PNG、JPEG 或 WebP".into()),
    };
    reader
        .into_dimensions()
        .map_err(|_| "飞书图片尺寸无法读取")?;
    Ok(kind)
}

pub(super) fn verified(
    project: &Path,
    root: &Dir,
    summary: &Value,
    current: &impl Fn() -> Result<(), String>,
) -> Result<Manifest, String> {
    let revision = summary["sourceRevision"]
        .as_str()
        .filter(|revision| {
            revision.len() == 64
                && revision
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or("商品图片版本无效")?;
    let missing = "请先下载本次核对的飞书商品图片";
    let products = child(root, "商品")?.ok_or(missing)?;
    let library = child(&products, "飞书资料")?.ok_or(missing)?;
    let directory = child(&library, revision)?.ok_or(missing)?;
    let path = project.join("商品").join("飞书资料").join(revision);
    let guard = || {
        current()?;
        directory_current(&path, &directory)
    };
    guard()?;
    verify(&directory, summary, &planned(summary)?, &guard)
}

pub(super) fn stage_upload(
    project: &Path,
    root: &Dir,
    summary: &Value,
    manifest: &Manifest,
    app: &Path,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(tempfile::TempDir, Value), String> {
    use std::io::Write;
    if manifest
        .files
        .iter()
        .any(|file| file.bytes > 50 * 1024 * 1024)
    {
        return Err("准备清单中有超过 50 MiB 的千帆图片".into());
    }
    let revision = summary["sourceRevision"]
        .as_str()
        .ok_or("商品图片版本缺失")?;
    let missing = "本次已核对的图片目录不可读";
    let goods = child(root, "商品")?.ok_or(missing)?;
    let library = child(&goods, "飞书资料")?.ok_or(missing)?;
    let batch = child(&library, revision)?.ok_or(missing)?;
    let batch_path = project.join("商品").join("飞书资料").join(revision);
    let directory = tempfile::Builder::new()
        .prefix(".qianfan-upload-")
        .tempdir_in(app)
        .map_err(|_| "无法准备千帆图片临时目录")?;
    let skus = summary["skus"].as_array().ok_or("商品图片规格无法核对")?;
    let mut groups = vec![
        json!({"kind":"main","name":"","files":[]}),
        json!({"kind":"detail","name":"","files":[]}),
    ];
    for sku in skus {
        groups.push(json!({"kind":"sku","name":sku["name"],"files":[]}));
    }
    let expected = planned(summary)?;
    if expected.len() != manifest.files.len() {
        return Err("商品图片清单长度已变化".into());
    }
    for (index, (row, image)) in manifest.files.iter().zip(expected).enumerate() {
        guard()?;
        directory_current(&batch_path, &batch)?;
        let group = child(&batch, image.field)?.ok_or(missing)?;
        let group_path = batch_path.join(image.field);
        directory_current(&group_path, &group)?;
        let name = image.leaf(row.kind.extension());
        let original = metadata(&group, &name, image.size)?;
        let filename = format!("tuyan-{:03}.{}", index + 1, row.kind.extension());
        let path = directory.path().join(filename);
        let mut target = crate::backend::publishing::private_new_file(&path)
            .map_err(|_| "无法创建本次千帆图片副本")?;
        let mut source = original.take(image.size + 1);
        let mut total = 0;
        let mut digest = Sha256::new();
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = source
                .read(&mut buffer)
                .map_err(|_| "无法读取本次商品图片")?;
            if read == 0 {
                break;
            }
            total += read as u64;
            if total > image.size {
                return Err("商品图片在准备传输时变化".into());
            }
            digest.update(&buffer[..read]);
            target
                .write_all(&buffer[..read])
                .map_err(|_| "无法暂存本次商品图片")?;
        }
        if total != image.size || format!("{:x}", digest.finalize()) != row.sha256 {
            return Err("商品图片与本次准备清单不一致".into());
        }
        target.flush().map_err(|_| "无法暂存本次商品图片")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            target
                .set_permissions(std::fs::Permissions::from_mode(0o400))
                .map_err(|_| "无法锁定本次图片传输副本")?;
        }
        let group_index = match image.field {
            "主图" => 0,
            "详情图" => 1,
            _ => {
                2 + skus
                    .iter()
                    .position(|sku| sku["recordId"] == image.record)
                    .ok_or("规格图片归属已变化")?
            }
        };
        let path = path.to_str().ok_or("本次图片传输路径无法显示")?;
        groups[group_index]["files"]
            .as_array_mut()
            .ok_or("图片分组无效")?
            .push(json!({"path":path,"bytes":total,"sha256":row.sha256}));
    }
    guard()?;
    Ok((directory, json!(groups)))
}

fn verify(
    dir: &Dir,
    summary: &Value,
    images: &[Image<'_>],
    current: &impl Fn() -> Result<(), String>,
) -> Result<Manifest, String> {
    let manifest: Manifest = serde_json::from_slice(&read_limited(dir, MANIFEST, MANIFEST_LIMIT)?)
        .map_err(|_| "已下载的飞书图片清单无法核对")?;
    if manifest.source != *summary || manifest.files.len() != images.len() {
        return Err("已下载的飞书图片与本次资料不符".into());
    }
    for (row, image) in manifest.files.iter().zip(images) {
        current()?;
        if row.record_id != image.record
            || row.group != image.field
            || row.original_name != image.name
            || row.filename != image.leaf(row.kind.extension())
            || row.bytes != image.size
        {
            return Err("已下载的飞书图片与本次资料不符".into());
        }
        let group = child(dir, image.field)?.ok_or("已下载的飞书图片分组不存在")?;
        let file = metadata(&group, &row.filename, image.size)?;
        let mut digest = Sha256::new();
        let bytes = std::io::copy(&mut file.take(image.size + 1), &mut digest)
            .map_err(|_| "已下载的飞书图片无法核对")?;
        if bytes != row.bytes || format!("{:x}", digest.finalize()) != row.sha256 {
            return Err("已下载的飞书图片已变化".into());
        }
    }
    current()?;
    Ok(manifest)
}

#[cfg(test)]
#[test]
fn product_source_images_commit_complete_batch_and_reuse_original_files() {
    use std::{
        cell::Cell,
        io::{Cursor, Write},
    };

    let temporary = tempfile::tempdir().unwrap();
    let project = dunce::canonicalize(temporary.path()).unwrap();
    let root = super::super::ambient(&project).unwrap();
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(2, 3)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let bytes = png.into_inner();
    let revision = "a".repeat(64);
    let asset = json!({"name":"封面.png","bytes":bytes.len()});
    let summary = json!({"sourceRevision":revision,"productRecordId":"recProduct",
        "mainImages":[asset.clone()],"detailImages":[asset.clone()],
        "skus":[{"recordId":"recFirst","name":"第一课","images":[asset]}]});
    let count = Cell::new(0);
    let write_image = |_: &Image<'_>, out: &mut File, current: &dyn Fn() -> Result<(), String>| {
        current()?;
        count.set(count.get() + 1);
        out.write_all(&bytes).map_err(|error| error.to_string())?;
        Ok((bytes.len() as u64, format!("{:x}", Sha256::digest(&bytes))))
    };
    let original = store(&project, &root, &summary, &|| Ok(()), write_image).unwrap();
    assert_eq!(original["fileCount"], 3);
    assert_eq!(original["reused"], false);
    let manifest = verified(&project, &root, &summary, &|| Ok(())).unwrap();
    let (staging, groups) =
        stage_upload(&project, &root, &summary, &manifest, &project, &|| Ok(())).unwrap();
    let staged = Path::new(groups[2]["files"][0]["path"].as_str().unwrap());
    assert!(staged.starts_with(staging.path()));
    assert_eq!(groups[2]["name"], "第一课");
    assert_eq!(std::fs::read(staged).unwrap(), bytes);
    drop(staging);
    assert!(!staged.exists());
    let destination = Path::new(original["directory"].as_str().unwrap());
    assert_eq!(
        std::fs::read(destination.join("规格图/001.png")).unwrap(),
        bytes
    );
    assert_eq!(
        store(&project, &root, &summary, &|| Ok(()), write_image).unwrap()["reused"],
        true
    );
    assert_eq!(count.get(), 3);
    std::fs::write(destination.join("主图/001.png"), b"x").unwrap();
    assert!(store(&project, &root, &summary, &|| Ok(()), write_image).is_err());
    let mut failed = summary;
    failed["sourceRevision"] = json!("b".repeat(64));
    assert!(store(&project, &root, &failed, &|| Ok(()), |_, _, _| Err(
        "fixture failure".into()
    ))
    .is_err());
    assert_eq!(
        std::fs::read_dir(destination.parent().unwrap())
            .unwrap()
            .count(),
        1
    );
}
