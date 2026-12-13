use super::{
    super::attempt::{submit_observed, BrowserOrigin, Snapshot},
    feishu, plan_file, saved_authorization, valid_record_id, verify_scope, Facts, Key, Phase,
    Platform, ProjectAnchor, Store,
};
use crate::backend::{
    publishing::bitbrowser::{self, Declaration, ImageIdentity, Picture, Preview, SubmitOutcome},
    Backend,
};
use image::{
    codecs::{png::PngDecoder, webp::WebPDecoder},
    DynamicImage, ImageDecoder, ImageFormat, ImageReader,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::OpenOptions,
    io::{Cursor, Write},
    path::Path,
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

#[derive(Clone)]
pub(in crate::backend::publishing) struct BrowserApproval {
    project: String,
    plan: String,
    record: String,
    fingerprint: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::publishing) struct PublicationReview {
    rights_confirmed: bool,
    facts_confirmed: bool,
    platform_rules_confirmed: bool,
}

impl PublicationReview {
    pub(in crate::backend::publishing) fn complete(self) -> bool {
        self.rights_confirmed && self.facts_confirmed && self.platform_rules_confirmed
    }
}

#[derive(Clone, Copy)]
enum Operation<'a> {
    Preview,
    Fill(&'a str, Declaration),
    Inspect,
    Submit(&'a str),
}

pub(in crate::backend::publishing) fn browser_preview_offer(
    backend: &Backend,
    project: &str,
    plan: &str,
    record: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(Value, BrowserApproval), String> {
    let (view, fingerprint) = prepare(backend, project, plan, record, Operation::Preview, guard)?;
    Ok((
        view,
        BrowserApproval {
            project: project.into(),
            plan: plan.into(),
            record: record.into(),
            fingerprint,
        },
    ))
}

pub(in crate::backend::publishing) fn browser_preview_confirmed(
    backend: &Backend,
    approval: BrowserApproval,
    declaration: Declaration,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    prepare(
        backend,
        &approval.project,
        &approval.plan,
        &approval.record,
        Operation::Fill(&approval.fingerprint, declaration),
        guard,
    )
    .map(|(result, _)| result)
}

pub(in crate::backend::publishing) fn browser_submit_offer(
    backend: &Backend,
    project: &str,
    plan: &str,
    record: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(Value, BrowserApproval), String> {
    let (view, fingerprint) = prepare(backend, project, plan, record, Operation::Inspect, guard)?;
    Ok((
        view,
        BrowserApproval {
            project: project.into(),
            plan: plan.into(),
            record: record.into(),
            fingerprint,
        },
    ))
}

pub(in crate::backend::publishing) fn browser_submit_confirmed(
    backend: &Backend,
    approval: BrowserApproval,
    review: PublicationReview,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if !review.complete() {
        return Err("请先确认原图文的授权、事实和平台规则".into());
    }
    prepare(
        backend,
        &approval.project,
        &approval.plan,
        &approval.record,
        Operation::Submit(&approval.fingerprint),
        guard,
    )
    .map(|(view, _)| view)
}

fn prepare(
    backend: &Backend,
    project_id: &str,
    plan_id: &str,
    record: &str,
    operation: Operation<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(Value, String), String> {
    if backend.production {
        return Err("比特浏览器发布已停用".into());
    }
    guard()?;
    if !super::is_thread_id(project_id) || !super::is_thread_id(plan_id) || !valid_record_id(record)
    {
        return Err("确认的原比特图文编号无效".into());
    }
    let anchor = ProjectAnchor::open(backend, project_id).map_err(|(_, error)| error)?;
    let project = anchor.open_directory()?;
    let store = Store::open(&project, false)?.ok_or("找不到比特图文准备清单")?;
    let lock = matches!(operation, Operation::Fill(..) | Operation::Submit(..))
        .then(|| store.lock_named(&format!(".bit-preview-{plan_id}.lock")))
        .transpose()?;
    let plan = plan_file(&store.dir, project_id, plan_id)?.ok_or("找不到比特图文准备清单")?;
    let key = Key {
        platform: "xiaohongshu".into(),
        record_id: record.into(),
    };
    let row = plan
        .rows
        .iter()
        .find(|row| row.key == key && row.channel == "比特浏览器")
        .ok_or("原准备清单没有此比特图文任务")?;
    if plan.phase != Phase::MaterialsReady {
        return Err("原比特图文素材还未准备好".into());
    }
    let manifest = plan.materials.as_ref().ok_or("缺少比特图文的素材回执")?;
    let count = manifest.picture_count(Platform::Xiaohongshu, record)?;
    let (authorization, revision, mappings) = saved_authorization(&project)?;
    if !authorization["xiaohongshu"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item == &row.account))
        || mappings["xiaohongshu"][&row.account] != row.account_id
    {
        return Err("原比特账号授权已变化".into());
    }
    let (scope, generation) = feishu::current_scope_hash(backend, Platform::Xiaohongshu, record)?;
    if scope != row.scope_hash {
        return Err("比特图文的原飞书数据表已变化".into());
    }
    let (binding, connection_revision) =
        bitbrowser::bindings_for_preview(backend, &anchor, project_id, &row.account)?;
    let original = serde_json::to_value(&plan).map_err(|_| "比特图文准备清单无法核对")?;
    let current = || -> Result<(), String> {
        guard()?;
        verify_scope(backend, &anchor, project_id)?;
        store.current()?;
        if feishu::current_scope_hash(backend, Platform::Xiaohongshu, record)?
            != (scope.clone(), generation)
            || saved_authorization(&project)?.1 != revision
            || bitbrowser::bindings_for_preview(backend, &anchor, project_id, &row.account)?
                != (binding.clone(), connection_revision)
        {
            return Err("比特原账号、连接或飞书数据表已变化".into());
        }
        let latest = plan_file(&store.dir, project_id, plan_id)?.ok_or("比特图文清单已变化")?;
        if serde_json::to_value(latest).map_err(|_| "比特图文准备清单无法核对")? != original
        {
            return Err("比特图文准备清单已变化，请重新确认".into());
        }
        Ok(())
    };

    current()?;
    let remote = feishu::MediaBatch::open(backend, Platform::Xiaohongshu, &[record.into()])?;
    let record_view = super::submission::ready_record(&remote.source, row)?;
    let facts = Facts::open(&backend.engine.app_data, &project, project_id)?;
    if facts.record(&remote.source, record, record_view)?.is_some() {
        return Err("原记录已有发布事实，请先核对原任务".into());
    }
    let title = record_view["title"]
        .as_str()
        .filter(|title| {
            !title.trim().is_empty()
                && !title.contains(['\r', '\n'])
                && title.encode_utf16().count() <= 20
        })
        .ok_or("比特图文标题须为单行非空文字，最长 20 个 UTF-16 单位")?;
    let description = record_view["description"]
        .as_str()
        .filter(|body| !body.trim().is_empty() && body.encode_utf16().count() <= 1000)
        .ok_or("比特图文正文须为非空文字，最长 1000 个 UTF-16 单位")?;
    let body = content_with_topics(description, &record_view["tags"])?;
    let encoded = serde_json::to_vec(&(&original, record, &binding, connection_revision))
        .map_err(|_| "比特图文预览摘要无法核对")?;
    let mut fingerprint = format!("{:x}", Sha256::digest(encoded));
    manifest.check_files(&store, &plan, false)?;
    if let Operation::Fill(expected, declaration) = operation {
        if expected != fingerprint {
            return Err("本次比特原任务已变化，请重新生成预览".into());
        }
        let stage = tempfile::Builder::new()
            .prefix(".bit-preview-")
            .tempdir_in(&backend.engine.app_data)
            .map_err(|_| "比特图文暂存目录无法创建")?;
        let mut index = 0;
        let pictures = manifest.visit_images(
            &store,
            &plan,
            Platform::Xiaohongshu,
            record,
            |mime, bytes| {
                current()?;
                index += 1;
                snapshot_picture(stage.path(), index, mime, bytes)
            },
        )?;
        let verified = bitbrowser::browser_preview(
            backend,
            Preview {
                project: project_id,
                scope: &scope,
                binding: &binding,
                revision: connection_revision,
                title,
                body: &body,
                pictures: &pictures,
                declaration,
                sources: stage,
            },
            &current,
        )?;
        drop(lock);
        return Ok((verified, fingerprint));
    }
    if matches!(operation, Operation::Inspect | Operation::Submit(..)) {
        let timely =
            OffsetDateTime::parse(&row.publish_time, &Rfc3339).map_err(|_| "原比特发布时间无效")?;
        if timely > OffsetDateTime::now_utc() {
            return Err("尚未到原排期时间，请到期后确认发布".into());
        }
        let publication_host = || -> Result<(), String> {
            current()?;
            let (settings, _) = feishu::read_settings_root(&backend.engine.app_data)?;
            if settings["integrations"]["zhifa"]["schedule"]["isMasterPublisher"] != true {
                return Err("当前设备尚未启用发布主机".into());
            }
            Ok(())
        };
        publication_host()?;
        let prepared =
            bitbrowser::prepared_preview(backend, &scope, &binding, connection_revision)?;
        if prepared.declaration == Declaration::Commercial
            && !["广告", "商业合作", "推广"]
                .iter()
                .any(|phrase| body.contains(phrase))
        {
            return Err("商业推广图文需要在正文中明确说明商业性质".into());
        }
        if [
            "全网第一",
            "百分之百有效",
            "保证收益",
            "稳赚",
            "包过",
            "永久不封",
            "绝不封号",
            "绝不被检测",
        ]
        .iter()
        .any(|phrase| title.contains(phrase) || body.contains(phrase))
        {
            return Err("图文含绝对化承诺，请先核对原文".into());
        }
        let verified =
            serde_json::to_vec(&(&fingerprint, &prepared)).map_err(|_| "原比特预览无法核对")?;
        fingerprint = format!("{:x}", Sha256::digest(verified));
        if let Operation::Submit(expected) = operation {
            if expected != fingerprint {
                return Err("原比特预览或发布任务已变化，请重新确认发布".into());
            }
            let account_id = binding["accountId"].as_str().ok_or("原比特账号编号缺失")?;
            let account_lease = crate::backend::publishing::account_safety::AccountLease::for_backend(
                backend,
                "xiaohongshu",
                account_id,
            )?;
            let account_current = || {
                publication_host()?;
                account_lease.ensure_allowed()
            };
            account_current()?;
            let browser_origin = BrowserOrigin::for_binding(plan_id, &binding)?;
            let hash = remote.legacy_content_hash(record, title, description)?;
            let _prevent_cancel = store.lock_plan(plan_id)?;
            let receipt = submit_observed(
                &backend.engine.app_data,
                &project,
                project_id,
                &remote.source,
                record,
                Snapshot {
                    status: "待发布",
                    publish_time_ms: (timely.unix_timestamp_nanos() / 1_000_000) as i64,
                    account_id,
                    account_name: &row.account,
                    content_hash: &hash,
                    observed_version: record_view["serverModifiedTime"].as_i64(),
                    preparation_id: Some(plan_id),
                },
                Some(&browser_origin),
                &account_current,
                || Ok(()),
                || {
                    account_current()?;
                    let latest =
                        feishu::MediaBatch::open(backend, Platform::Xiaohongshu, &[record.into()])?;
                    super::submission::ready_record(&latest.source, row)?;
                    Ok(())
                },
                || match bitbrowser::publish_prepared(
                    backend,
                    project_id,
                    &prepared,
                    title,
                    &body,
                    &account_current,
                ) {
                    SubmitOutcome::Accepted(id) => Ok(Some(id)),
                    SubmitOutcome::Unknown => Ok(None),
                    SubmitOutcome::NotAttempted(error) => Err(error),
                },
            )?;
            return Ok((
                json!({"status":"browser_submitted","receipt":receipt}),
                fingerprint,
            ));
        }
        return Ok((
            json!({"platform":"xiaohongshu","operation":"browser_submit","recordId":record,
            "title":title,"description":body,"imageCount":count,"account":row.account,
            "publishTime":row.publish_time,"declarationLabel":prepared.declaration.label()}),
            fingerprint,
        ));
    }
    current()?;
    Ok((
        json!({"platform":"xiaohongshu","operation":"browser_preview","recordId":record,"title":title,
        "description":body,"imageCount":count,"account":row.account,"publishTime":row.publish_time}),
        fingerprint,
    ))
}

fn content_with_topics(description: &str, tags: &Value) -> Result<String, String> {
    let mut known = bitbrowser::topic_names(description)?;
    let tags = tags.as_array().ok_or("原比特图文的标签无法读取")?;
    let mut body = description.to_owned();
    for tag in tags {
        let tag = tag
            .as_str()
            .map(str::trim)
            .ok_or("原比特图文的标签无法读取")?;
        let name = tag.strip_prefix('#').unwrap_or(tag);
        if name.is_empty()
            || !name
                .chars()
                .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-'))
        {
            return Err("原图文含无法绑定的标签，请核对飞书标签后重试".into());
        }
        if !known.contains(&name) {
            body.push_str("\n#");
            body.push_str(name);
            known.push(name);
        }
    }
    if body.encode_utf16().count() > 1000 {
        return Err("加入原标签后正文超过 1000 个 UTF-16 单位".into());
    }
    Ok(body)
}

fn snapshot_picture(
    root: &Path,
    index: usize,
    mime: &str,
    bytes: &[u8],
) -> Result<Picture, String> {
    let source = Cursor::new(bytes);
    let (format, extension) = match mime {
        "image/png" => {
            if PngDecoder::new(source)
                .and_then(|decoder| decoder.is_apng())
                .unwrap_or(true)
            {
                return Err("不能为动态或无效 PNG 建立可核对预览".into());
            }
            (ImageFormat::Png, "png")
        }
        "image/webp" => {
            if WebPDecoder::new(source)
                .map(|decoder| decoder.has_animation())
                .unwrap_or(true)
            {
                return Err("不能为动态或无效 WebP 建立可核对预览".into());
            }
            (ImageFormat::WebP, "webp")
        }
        "image/jpeg" if single_jpeg(bytes) == Some(true) => (ImageFormat::Jpeg, "jpg"),
        _ => return Err("仅支持可核对的静态 PNG、JPEG 或 WebP 图片".into()),
    };
    let mut decoder = ImageReader::with_format(Cursor::new(bytes), format)
        .into_decoder()
        .map_err(|_| "比特原图无法解码")?;
    let (width, height) = decoder.dimensions();
    crate::media::check_image_size(width, height)?;
    if width > 16_384 || height > 16_384 || u64::from(width) * u64::from(height) > 16_000_000 {
        return Err("比特原图超过可核对的像素限额".into());
    }
    let orientation = decoder.orientation().map_err(|_| "比特原图方向无法核对")?;
    let mut decoded = DynamicImage::from_decoder(decoder).map_err(|_| "比特原图无法完整解码")?;
    decoded.apply_orientation(orientation);
    let pixels = decoded.into_rgba8();
    let actual = ImageIdentity {
        width: pixels.width(),
        height: pixels.height(),
        sha256: format!("{:x}", Sha256::digest(bytes)),
        pixels: format!("{:x}", Sha256::digest(pixels.as_raw())),
    };
    let path = root.join(format!("{index}.{extension}"));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|_| "比特原图暂存文件无法创建")?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "比特原图暂存失败")?;
    Ok(Picture { path, actual })
}

fn single_jpeg(bytes: &[u8]) -> Option<bool> {
    if !bytes.starts_with(&[0xff, 0xd8]) {
        return None;
    }
    let mut cursor = 2;
    let mut framed = false;
    let mut scanned = false;
    while bytes.get(cursor) == Some(&0xff) {
        while bytes.get(cursor) == Some(&0xff) {
            cursor += 1;
        }
        let marker = *bytes.get(cursor)?;
        cursor += 1;
        if marker == 0xd9 {
            return Some(framed && scanned && cursor == bytes.len());
        }
        if matches!(marker, 0x00 | 0x01 | 0xd0..=0xd8) {
            return None;
        }
        let size = u16::from_be_bytes(bytes.get(cursor..cursor + 2)?.try_into().ok()?) as usize;
        let data = bytes.get(cursor..cursor + size)?;
        if size < 2 || (marker == 0xe2 && data.windows(4).any(|part| part == b"MPF\0")) {
            return None;
        }
        match marker {
            0xc0..=0xc2 if !framed && size >= 8 => framed = true,
            0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => return None,
            _ => (),
        }
        cursor += size;
        if marker == 0xda {
            if !framed {
                return None;
            }
            scanned = true;
            loop {
                cursor += bytes.get(cursor..)?.iter().position(|byte| *byte == 0xff)?;
                let mut follow = cursor + 1;
                while bytes.get(follow) == Some(&0xff) {
                    follow += 1;
                }
                if !matches!(*bytes.get(follow)?, 0 | 0xd0..=0xd7) {
                    break;
                }
                cursor = follow + 1;
            }
        }
    }
    None
}

#[cfg(test)]
#[test]
fn bitbrowser_preview_snapshots_only_a_single_verified_picture() {
    let root = tempfile::tempdir().unwrap();
    let image = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        2,
        2,
        image::Rgba([12, 24, 36, 255]),
    ));
    let mut encoded = Cursor::new(Vec::new());
    image.write_to(&mut encoded, ImageFormat::Png).unwrap();
    let actual = snapshot_picture(root.path(), 1, "image/png", encoded.get_ref()).unwrap();
    assert_eq!((actual.actual.width, actual.actual.height), (2, 2));
    assert_eq!(std::fs::read(actual.path).unwrap(), *encoded.get_ref());

    let mut jpg = Cursor::new(Vec::new());
    image.write_to(&mut jpg, ImageFormat::Jpeg).unwrap();
    assert_eq!(single_jpeg(jpg.get_ref()), Some(true));
    let mut doubled = jpg.get_ref().clone();
    doubled.extend(jpg.get_ref());
    assert_ne!(single_jpeg(&doubled), Some(true));
    assert!(snapshot_picture(root.path(), 2, "image/jpeg", &doubled).is_err());
}

#[cfg(test)]
#[test]
fn bitbrowser_preview_preserves_feishu_tags_and_inline_punctuation() {
    let body =
        content_with_topics("原正文 #课件，欢迎", &json!(["课件", "#语文", "教学"])).unwrap();
    assert_eq!(body, "原正文 #课件，欢迎\n#语文\n#教学");
    assert_eq!(
        bitbrowser::topic_names(&body).unwrap(),
        ["课件", "语文", "教学"]
    );
}
