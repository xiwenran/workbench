use super::{
    body_json, freeze, now, plan_file, platform, respond, verify_scope, Cancel, Phase, Plan, Store,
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
    io::{BufReader, Read, Seek, Write},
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

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Captured {
    file: String,
    original_name: String,
    sha256: String,
    bytes: u64,
    mime: String,
    cover: bool,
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
                    || image.bytes > 20 * 1024 * 1024
            })
        {
            return Err("图文发布需使用 1–18 张不超过 20 MiB 的 PNG、JPEG 或 WebP 图片".into());
        }
        Ok(row)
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
        if self
            .set
            .strip_prefix("assets-")
            .is_none_or(|id| !is_thread_id(id))
            || self.rows.len() != plan.rows.len()
        {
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
                if !file.file.starts_with("record-")
                    || !file
                        .file
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.'))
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
                if mime.starts_with("video/") {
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
                    probe.as_ref().ok_or("视频解析资源不可用")?.check(&path)?;
                }
                files.push(Captured {
                    file: name,
                    original_name: attachment.name.clone(),
                    sha256: digest,
                    bytes,
                    mime: mime.into(),
                    cover: attachment.cover,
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
    let _lock = store.lock()?;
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
