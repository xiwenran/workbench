use super::*;
use http_body_util::BodyDataStream;
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use multer::{Constraints, Multipart, SizeLimit};
use tempfile::{NamedTempFile, TempPath};
use tokio::io::AsyncWriteExt;

const MIB: u64 = 1024 * 1024;
const FORM_FIELDS: &[&str] = &[
    "file",
    "projectId",
    "revision",
    "kind",
    "reference",
    "music",
];
const FORMAT: Failure = (StatusCode::BAD_REQUEST, "素材格式或大小不支持");
const INVALID_FORM: Failure = (StatusCode::BAD_REQUEST, "上传素材的表单无效");
const TOO_LARGE: Failure = (StatusCode::PAYLOAD_TOO_LARGE, "视频素材超过大小限制");

pub(in crate::backend::videos) async fn upload(
    backend: Arc<Backend>,
    id: String,
    request: Request<Incoming>,
) -> Response<Body> {
    let boundary = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| multer::parse_boundary(value).ok())
        .filter(|value| !value.is_empty() && value.len() <= 70);
    let Some(boundary) = boundary else {
        return error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "请选择图片或音频文件上传",
        );
    };
    let input = match read_upload(request.into_body(), boundary).await {
        Ok(input) => input,
        Err((status, message)) => return error(status, message),
    };
    match tokio::task::spawn_blocking(move || store(&backend, &id, input)).await {
        Ok(Ok(value)) => json_response(StatusCode::CREATED, value),
        Ok(Err((status, message))) => error(status, message),
        Err(_) => error(WRITE_FAILED.0, WRITE_FAILED.1),
    }
}

struct Upload {
    project: String,
    revision: u64,
    raw: TempPath,
    kind: Kind,
    extension: String,
    bytes: u64,
    sha256: String,
    reference: bool,
    music: bool,
}

enum Kind {
    Image(ImageFormat),
    Audio(&'static str),
}

async fn read_upload(body: Incoming, boundary: String) -> Result<Upload, Failure> {
    let constraints = Constraints::new()
        .allowed_fields(FORM_FIELDS.iter().copied().collect::<Vec<_>>())
        .size_limit(
            SizeLimit::new()
                .whole_stream(102 * MIB)
                .per_field(256)
                .for_field("file", 100 * MIB),
        );
    let mut parts = Multipart::with_constraints(BodyDataStream::new(body), boundary, constraints);
    let mut fields = std::collections::HashMap::<String, String>::new();
    let mut uploaded = None;
    while let Some(mut field) = parts.next_field().await.map_err(multipart_error)? {
        let name = field.name().ok_or(INVALID_FORM)?.to_owned();
        if name == "file" {
            if uploaded.is_some() {
                return Err(INVALID_FORM);
            }
            let filename = field.file_name().ok_or(INVALID_FORM)?;
            let extension = Path::new(filename)
                .extension()
                .and_then(|extension| extension.to_str())
                .ok_or(FORMAT)?
                .to_ascii_lowercase();
            let (file, path) = NamedTempFile::new().map_err(|_| WRITE_FAILED)?.into_parts();
            let mut sink = tokio::fs::File::from_std(file);
            let mut bytes: u64 = 0;
            let mut digest = Sha256::new();
            while let Some(chunk) = field.chunk().await.map_err(multipart_error)? {
                bytes += chunk.len() as u64;
                digest.update(&chunk);
                sink.write_all(&chunk).await.map_err(|_| WRITE_FAILED)?;
            }
            sink.flush().await.map_err(|_| WRITE_FAILED)?;
            sink.sync_all().await.map_err(|_| WRITE_FAILED)?;
            uploaded = Some((path, extension, bytes, format!("{:x}", digest.finalize())));
        } else {
            let bytes = field.bytes().await.map_err(multipart_error)?;
            let value = std::str::from_utf8(&bytes)
                .map_err(|_| INVALID_FORM)?
                .to_owned();
            if fields.insert(name, value).is_some() {
                return Err(INVALID_FORM);
            }
        }
    }
    let (raw, extension, bytes, sha256) = uploaded.ok_or(INVALID_FORM)?;
    let project = fields
        .remove("projectId")
        .filter(|id| is_thread_id(id))
        .ok_or(INVALID_FORM)?;
    let revision = revision(fields.get("revision").and_then(|number| {
        if !number.starts_with('0') && number.bytes().all(|byte| byte.is_ascii_digit()) {
            number.parse().ok()
        } else {
            None
        }
    }))?;
    let reference = match fields.get("reference").map(String::as_str) {
        None | Some("false") => false,
        Some("true") => true,
        _ => return Err(INVALID_FORM),
    };
    let music = match fields.get("music").map(String::as_str) {
        None => false,
        Some("true") => true,
        _ => return Err(INVALID_FORM),
    };
    let kind = match (fields.get("kind").map(String::as_str), extension.as_str()) {
        (Some("image"), "png") => Kind::Image(ImageFormat::Png),
        (Some("image"), "jpg" | "jpeg") => Kind::Image(ImageFormat::Jpeg),
        (Some("image"), "webp") => Kind::Image(ImageFormat::WebP),
        (Some("audio"), "wav") => Kind::Audio("wav"),
        (Some("audio"), "mp3") => Kind::Audio("mp3"),
        (Some("audio"), "m4a") => Kind::Audio("mov"),
        (Some("audio"), "aac") => Kind::Audio("aac"),
        (Some("audio"), "ogg") => Kind::Audio("ogg"),
        _ => return Err(FORMAT),
    };
    if bytes == 0 || (matches!(kind, Kind::Image(_)) && bytes > 20 * MIB) {
        return Err(FORMAT);
    }
    if music && (reference || !matches!(kind, Kind::Audio(_))) {
        return Err(INVALID_FORM);
    }
    Ok(Upload {
        project,
        revision,
        raw,
        kind,
        extension,
        bytes,
        sha256,
        reference,
        music,
    })
}

fn multipart_error(error: multer::Error) -> Failure {
    match error {
        multer::Error::FieldSizeExceeded { .. } | multer::Error::StreamSizeExceeded { .. } => {
            TOO_LARGE
        }
        _ => INVALID_FORM,
    }
}

fn store(backend: &Backend, id: &str, input: Upload) -> Result<Value, Failure> {
    // Check the workspace before starting any image or audio decoder.
    writable_project(backend, &input.project)?;
    let duration = match input.kind {
        Kind::Image(format) => {
            verify_image(&input.raw, format)?;
            None
        }
        Kind::Audio(format) => {
            use crate::media::video::{validate_audio_asset, AudioAssetError};
            let duration =
                validate_audio_asset(backend.engine.runtime.resources(), &input.raw, format)
                    .map_err(|error| match error {
                        AudioAssetError::Runtime => {
                            (StatusCode::SERVICE_UNAVAILABLE, "音频检查组件暂不可用")
                        }
                        AudioAssetError::Content => {
                            (StatusCode::BAD_REQUEST, "音频无法完整解码或时长超出范围")
                        }
                    })?;
            Some(duration)
        }
    };
    mutate(
        backend,
        &input.project,
        id,
        input.revision,
        |saved, root| {
            if input.music && !matches!(saved["template"].as_str(), Some("handdraw" | "material")) {
                return Err((StatusCode::BAD_REQUEST, "当前视频模板不支持配乐"));
            }
            if let Some(duration) = duration.filter(|_| !input.music && !input.reference) {
                verify_timing(saved, duration)?;
            }
            let asset_id = Uuid::new_v4().to_string();
            let relative = format!("assets/{asset_id}.{}", input.extension);
            let kind = if duration.is_some() { "audio" } else { "image" };
            let asset = json!({"id":asset_id,"kind":kind,"path":relative,"sha256":input.sha256,"bytes":input.bytes,
            "createdAt":crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?});
            saved["assets"].as_array_mut().ok_or(INVALID)?.push(asset);
            if input.music {
                saved["music"] = json!({"assetId":asset_id,"gain":0.16});
            } else if kind == "audio" && !input.reference {
                saved["audioAssetId"] = json!(asset_id);
                saved
                    .as_object_mut()
                    .ok_or(INVALID)?
                    .remove("audioScriptSha256");
            } else if kind == "image" && input.reference {
                saved["referenceAssetIds"]
                    .as_array_mut()
                    .ok_or(INVALID)?
                    .push(json!(asset_id));
            }
            Staged::prepare(root, &relative, input.raw, input.bytes).map(Some)
        },
    )
}

fn verify_image(path: &Path, format: ImageFormat) -> Result<(), Failure> {
    let invalid = (StatusCode::BAD_REQUEST, "图片无法完整解码或尺寸超出范围");
    let file = File::open(path).map_err(|_| WRITE_FAILED)?;
    let mut reader = ImageReader::with_format(io::BufReader::new(file), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(40000);
    limits.max_image_height = Some(40000);
    limits.max_alloc = Some(320 * MIB);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(|_| invalid)?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > 40_000_000 || decoder.total_bytes() > 320 * MIB {
        return Err(invalid);
    }
    image::DynamicImage::from_decoder(decoder)
        .map(|_| ())
        .map_err(|_| invalid)
}

pub(super) fn verify_timing(saved: &Value, duration: f64) -> Result<(), Failure> {
    for (list, field) in [
        ("drawingActions", "sceneEnd"),
        ("drawingLabels", "end"),
        ("drawingOverlays", "end"),
    ] {
        if let Some(items) = saved.get(list) {
            if items.as_array().ok_or(INVALID)?.iter().any(|entry| {
                !entry[field]
                    .as_f64()
                    .is_some_and(|end| (0.0..=duration).contains(&end))
            }) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "旁白时长未覆盖已保存的手绘场景或标注",
                ));
            }
        }
    }
    Ok(())
}

pub(super) struct Staged {
    file: TempPath,
    destination: PathBuf,
    parent_identity: Identity,
}

impl Staged {
    fn prepare(root: &Path, relative: &str, raw: TempPath, bytes: u64) -> Result<Self, Failure> {
        let dir = root.join("assets");
        match fs::create_dir(&dir) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(WRITE_FAILED),
        }
        let parent_identity = directory_identity(&dir)?;
        let mut source = open_read_only(&raw).map_err(|_| WRITE_FAILED)?;
        let file = if identify(&source).map_err(|_| WRITE_FAILED)?.device == parent_identity.device
        {
            raw
        } else {
            let mut file = NamedTempFile::new_in(&dir).map_err(|_| WRITE_FAILED)?;
            if io::copy(&mut source, &mut file).map_err(|_| WRITE_FAILED)? != bytes {
                return Err(WRITE_FAILED);
            }
            file.as_file().sync_all().map_err(|_| WRITE_FAILED)?;
            file.into_temp_path()
        };
        Ok(Self {
            file,
            destination: root.join(relative),
            parent_identity,
        })
    }

    pub(super) fn publish(self) -> Result<Published, Failure> {
        let parent = self.destination.parent().ok_or(WRITE_FAILED)?;
        if !same_directory(parent, &self.parent_identity)? {
            return Err(NOT_WRITABLE);
        }
        let identity = open_read_only(&self.file)
            .and_then(|file| identify(&file))
            .map_err(|_| WRITE_FAILED)?;
        self.file
            .persist_noclobber(&self.destination)
            .map_err(|_| WRITE_FAILED)?;
        Ok(Published {
            path: self.destination,
            identity,
        })
    }
}

pub(super) struct Published {
    path: PathBuf,
    identity: Identity,
}

impl Published {
    pub(super) fn rollback(self) {
        let matches = open_read_only(&self.path)
            .and_then(|file| identify(&file))
            .is_ok_and(|identity| identity == self.identity);
        if matches && fs::remove_file(&self.path).is_err() {
            eprintln!("本次视频素材未能回收");
        }
    }
}
