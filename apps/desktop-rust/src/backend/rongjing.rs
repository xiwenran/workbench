use super::{document_export::StopToken, error, json_response, response, Backend, Body};
use crate::{
    conversations::is_thread_id,
    file_identity::{identify, open_read_only},
    media::{self, Fit, Quad, Surface},
};
use base64::Engine as _;
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use http_body_util::{BodyExt, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header, Method, Request, Response, StatusCode,
};
use image::{ImageFormat, ImageReader};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    fs,
    io::{self, BufReader, Cursor, ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tempfile::{NamedTempFile, TempDir};
use uuid::Uuid;

mod collage;
mod clean;
mod page_video;
mod music;
pub(super) use music::import_file as register_audio_asset;
pub(super) use music::verify_tracks as verify_music_tracks;
mod office;
pub(super) use office::register as register_office_asset;
mod video_embed;
pub(super) use video_embed::register as register_video_asset;
mod backup;
mod restore;
mod cache;
pub(in crate::backend) use cache::spawn_startup_sweep;

const MAX_INPUT: usize = 20 * 1024 * 1024;
const MAX_PREVIEW: usize = 160 * 1024 * 1024;
const MAX_TEMPLATE_PREVIEWS: usize = 8;
const PREVIEW_LEASE_MS: u64 = 90_000;
const MAX_TEMPLATE_RECORD: usize = 256 * 1024;

#[derive(Default)]
pub(super) struct State {
    sources: Mutex<Option<TempDir>>,
    office_assets: Mutex<HashMap<String, office::Asset>>,
    jobs: Mutex<HashMap<String, Arc<RunningJob>>>,
    renderer: Mutex<()>,
    registration: Mutex<()>,
    previews: Mutex<PreviewFiles>,
}

#[derive(Default)]
struct PreviewFiles {
    samples: VecDeque<PreviewFile>,
    results: VecDeque<PreviewFile>,
}

impl PreviewFiles {
    fn media_job(&mut self, project: &str, id: &str) -> Result<&mut PreviewJob, String> {
        self.results
            .iter_mut()
            .find(|entry| entry.id == id)
            .and_then(|entry| entry.job.as_mut())
            .filter(|job| job.project == project)
            .ok_or_else(|| "预览已过期或不属于当前项目，请重新生成".into())
    }
}

struct PreviewFile {
    id: String,
    file: fs::File,
    size: usize,
    original: Option<(fs::File, usize)>,
    job: Option<PreviewJob>,
}

struct PreviewJob {
    project: String,
    kind: PreviewKind,
    expires_at: u64,
}

impl PreviewJob {
    fn set_playing(&mut self, playing: bool) -> u64 {
        let now = preview_now();
        self.expires_at = if playing { now + PREVIEW_LEASE_MS } else { now };
        self.expires_at
    }
}

fn preview_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

enum PreviewKind {
    Clean(u32,u32),
    PageVideo(Option<String>, &'static str),
}

pub(super) enum CleanPreviewAccess {
    Status,
    Image { original: bool, limit: usize },
    Release,
}

pub(super) fn access_clean_preview(
    backend: &Backend, project: &str, id: &str, action: CleanPreviewAccess,
) -> Result<(Value, Option<Vec<u8>>), String> {
    project_root(backend, project)?;
    let mut previews = backend.rongjing.previews.lock().map_err(|_| "预览暂不可用")?;
    let files = &mut previews.results;
    let index = files.iter().position(|entry| entry.id == id && entry.job.as_ref().is_some_and(|job| {
        job.project == project && matches!(job.kind, PreviewKind::Clean(..))
    })).ok_or("图片预览已释放、过期或不属于当前项目")?;
    let entry = &files[index];
    let mut record = preview_record(id, entry.job.as_ref().ok_or("图片预览状态不可读取")?);
    match action {
        CleanPreviewAccess::Status => Ok((record, None)),
        CleanPreviewAccess::Release => {
            let removed = files.remove(index).ok_or("图片预览已变化")?;
            drop(removed);
            record["released"] = json!(true);
            Ok((record, None))
        }
        CleanPreviewAccess::Image { original, limit } => {
            let size = if original { entry.original.as_ref().map(|(_, size)| *size).ok_or("此预览没有原图版本")? } else { entry.size };
            if size > limit { return Err("预览图片超过命令行返回上限".into()); }
            let image = preview_variant(files, id, original)?.ok_or("图片预览已变化")?;
            Ok((record, Some(image)))
        }
    }
}

fn keep_preview(
    files: &mut VecDeque<PreviewFile>,
    file: fs::File,
    budget: usize,
) -> Result<String, String> {
    keep_preview_assets(files, file, None, None, budget)
}

fn keep_preview_assets(
    files: &mut VecDeque<PreviewFile>,
    file: fs::File,
    original: Option<fs::File>,
    job:Option<PreviewJob>,
    budget: usize,
) -> Result<String,String> {
    let size_of = |file:&fs::File| file.metadata().map_err(|_|"无法核对预览文件").map(|meta|meta.len());
    let size = size_of(&file)?;
    let original_size = original.as_ref().map(size_of).transpose()?.unwrap_or_default();
    if size == 0 || size.saturating_add(original_size) > budget as u64 || (original.is_some() && original_size==0) {
        return Err("预览文件大小无效".into());
    }
    let size = size as usize;
    let total_size = |entry: &PreviewFile| entry.size + entry.original.as_ref().map_or(0, |(_, size)| *size);
    let mut bytes_needed = (files.iter().map(total_size).sum::<usize>() + size + original_size as usize)
        .saturating_sub(budget);
    let mut slots_needed = (files.len() + 1).saturating_sub(MAX_TEMPLATE_PREVIEWS);
    let now = preview_now();
    let mut evict = Vec::new();
    for (index, entry) in files.iter().enumerate() {
        if bytes_needed == 0 && slots_needed == 0 {
            break;
        }
        if entry.job.as_ref().is_some_and(|job| job.expires_at > now) {
            continue;
        }
        evict.push(index);
        bytes_needed = bytes_needed.saturating_sub(total_size(entry));
        slots_needed = slots_needed.saturating_sub(1);
    }
    if bytes_needed > 0 || slots_needed > 0 {
        return Err("预览缓存正在使用，请关闭其他预览后重试".into());
    }
    for index in evict.into_iter().rev() {
        files.remove(index);
    }
    let id = Uuid::new_v4().to_string();
    files.push_back(PreviewFile { id: id.clone(),file,size,
        original:original.map(|file|(file,original_size as usize)),job });
    Ok(id)
}

fn preview_bytes(files: &mut VecDeque<PreviewFile>, id: &str) -> Result<Option<Vec<u8>>, String> {
    preview_variant(files,id,false)
}

fn preview_variant(files:&mut VecDeque<PreviewFile>,id:&str,original:bool)->Result<Option<Vec<u8>>,String>{
    let Some(index) = files.iter().position(|file| file.id == id) else { return Ok(None) };
    if original && files[index].original.is_none() {return Err("此预览没有原图版本".into());}
    let mut entry = files.remove(index).ok_or("无法获取预览文件")?;
    let (file, size) = if original {
        let (file,size)=entry.original.as_mut().ok_or("此预览没有原图版本")?;
        (file,*size)
    } else {(&mut entry.file,entry.size)};
    let read = (|| {
        file.rewind()?;
        let mut bytes = Vec::with_capacity(size);
        file.take(size as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() != size {
            return Err(io::Error::other("预览文件长度有变化"));
        }
        Ok(bytes)
    })();
    files.push_back(entry);
    read.map(Some).map_err(|_| "预览文件不可读取".into())
}

fn preview_record(id:&str,job:&PreviewJob)->Value {
    let mut output=json!({"previewId":id,"projectId":job.project,"status":"completed","expiresAt":job.expires_at,
        "progress":{"done":1,"total":1},"previewUrl":format!("/api/rongjing/previews/{id}")});
    match &job.kind {
        PreviewKind::Clean(width,height)=>{
            output["kind"]=json!("dewatermark");
            output["width"]=json!(width); output["height"]=json!(height);
            output["sourcePreviewUrl"]=json!(format!("/api/rongjing/previews/{id}?variant=original"));
        }
        PreviewKind::PageVideo(music, effect)=>{
            output["kind"]=json!("page-video");
            output["music"]=json!(music);
            output["pageTurnBackend"]=json!(effect);
        }
    }
    output
}

pub(super) fn remove_project(
    backend: &Backend,
    project: &str,
) -> Result<Value, (StatusCode, String)> {
    let lock_error = || (StatusCode::SERVICE_UNAVAILABLE, "项目任务状态不可用".into());
    let _guard = backend
        .rongjing
        .registration
        .lock()
        .map_err(|_| lock_error())?;
    let jobs = backend.rongjing.jobs.lock().map_err(|_| lock_error())?;
    for job in jobs.values().filter(|job| job.project == project) {
        if job.row.lock().map_err(|_| lock_error())?["status"] == "running" {
            return Err((
                StatusCode::CONFLICT,
                "请先完成或停止当前项目的融景任务".into(),
            ));
        }
    }
    backend
        .workspace
        .remove_project(project)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

struct RunningJob {
    project: String,
    row: Mutex<Value>,
    cancelled: AtomicBool,
    document_stop: Option<Arc<super::document_export::StopToken>>,
    delivery: Mutex<Option<ExportTarget>>,
    template_keys: Vec<String>,
}

pub(super) enum Action {
    Templates,
    ProjectTemplates(String),
    Background(String),
    UploadBackground,
    UploadProjectBackground(String),
    UploadedBackground(String),
    DetectTemplate,
    UploadPreviewSample,
    CreatePreview,
    CollagePreview(String),
    StartMediaPreview(String),
    ReadMediaPreview(String,String),
    LeaseMediaPreview(String, String),
    CancelMediaPreview(String, String),
    Music,
    MusicTrack(String),
    UploadMusic(String),
    UploadAsset(String),
    UseResultAsBackground(String, String, usize),
    ExportBackup,
    BackupContent(String),
    UploadRestoreArchive,
    PreviewRestore,
    CommitRestore,
    PendingRestores,
    RollbackRestore,
    CacheStats(u64),
    CachePreferences,
    SaveCachePreferences,
    CachePreview,
    CommitCacheCleanup,
    OfficeBackends,
    CollageTemplates,
    SaveCollageTemplate(String),
    TrashCollageTemplate(String),
    CollageTexts,
    SaveCollageTexts,
    ReadPreview(String),
    CreateTemplate,
    CreateProjectTemplate(String),
    ReadTemplate(String),
    UpdateTemplate(String),
    TrashTemplate(String),
    Upload(String),
    Source(String, String),
    SourceThumbnail(String, String),
    Start(String),
    ComposeArtifact(String, Arc<StopToken>),
    History(String),
    Job(String, String),
    Cancel(String, String),
    Result(String, String, usize),
}

pub(super) fn route(method: &Method, path: &str) -> Option<Action> {
    let route: Vec<_> = path.strip_prefix("/api/")?.split('/').collect();
    match (method, route.as_slice()) {
        (&Method::GET, ["rongjing", "templates"]) => Some(Action::Templates),
        (&Method::POST, ["rongjing", "templates"]) => Some(Action::CreateTemplate),
        (&Method::GET, ["rongjing", "templates", key]) => Some(Action::ReadTemplate(
            percent_decode_str(key).decode_utf8().ok()?.into_owned(),
        )),
        (&Method::PUT, ["rongjing", "templates", key]) => Some(Action::UpdateTemplate(
            percent_decode_str(key).decode_utf8().ok()?.into_owned(),
        )),
        (&Method::POST, ["rongjing", "templates", key, "trash"]) => Some(Action::TrashTemplate(
            percent_decode_str(key).decode_utf8().ok()?.into_owned(),
        )),
        (&Method::POST, ["rongjing", "backgrounds"]) => Some(Action::UploadBackground),
        (&Method::POST, ["rongjing", "detect"]) => Some(Action::DetectTemplate),
        (&Method::POST, ["rongjing", "preview-sources"]) => Some(Action::UploadPreviewSample),
        (&Method::POST, ["rongjing", "previews"]) => Some(Action::CreatePreview),
        (&Method::GET, ["rongjing", "collage-templates"]) => Some(Action::CollageTemplates),
        (&Method::GET, ["rongjing", "common-texts"]) => Some(Action::CollageTexts),
        (&Method::GET, ["rongjing", "music"]) => Some(Action::Music),
        (&Method::GET, ["rongjing", "office-backends"]) => Some(Action::OfficeBackends),
        (&Method::GET, ["rongjing", "music", id, "content"]) => Some(Action::MusicTrack((*id).into())),
        (&Method::POST, ["rongjing", "backups"]) => Some(Action::ExportBackup),
        (&Method::GET, ["rongjing", "backups", id, "content"]) if is_thread_id(id) => Some(Action::BackupContent((*id).into())),
        (&Method::POST, ["rongjing", "restore-uploads"]) => Some(Action::UploadRestoreArchive),
        (&Method::POST, ["rongjing", "restores", "preview"]) => Some(Action::PreviewRestore),
        (&Method::POST, ["rongjing", "restores", "commit"]) => Some(Action::CommitRestore),
        (&Method::GET, ["rongjing", "restores", "pending"]) => Some(Action::PendingRestores),
        (&Method::POST, ["rongjing", "restores", "rollback"]) => Some(Action::RollbackRestore),
        (&Method::GET, ["rongjing", "cache"]) => Some(Action::CacheStats(30)),
        (&Method::GET, ["rongjing", "cache", "preferences"]) => Some(Action::CachePreferences),
        (&Method::POST, ["rongjing", "cache", "preferences"]) => Some(Action::SaveCachePreferences),
        (&Method::POST, ["rongjing", "cache", "preview"]) => Some(Action::CachePreview),
        (&Method::POST, ["rongjing", "cache", "commit"]) => Some(Action::CommitCacheCleanup),
        (&Method::PUT, ["rongjing", "common-texts"]) => Some(Action::SaveCollageTexts),
        (&Method::PUT, ["rongjing", "collage-templates", name]) => Some(Action::SaveCollageTemplate(
            percent_decode_str(name).decode_utf8().ok()?.into_owned(),
        )),
        (&Method::POST, ["rongjing", "collage-templates", name, "trash"]) => Some(Action::TrashCollageTemplate(
            percent_decode_str(name).decode_utf8().ok()?.into_owned(),
        )),
        (&Method::GET, ["rongjing", "previews", id]) if is_thread_id(id) => {
            Some(Action::ReadPreview((*id).into()))
        }
        (&Method::GET, ["rongjing", "backgrounds", id]) => {
            Some(Action::UploadedBackground((*id).into()))
        }
        (&Method::GET, ["rongjing", "templates", key, "background"]) => Some(Action::Background(
            percent_decode_str(key).decode_utf8().ok()?.into_owned(),
        )),
        (_, ["projects", project, "rongjing", rest @ ..]) if is_thread_id(project) => {
            let project = (*project).to_owned();
            match (method, rest) {
                (&Method::GET, ["templates"]) => Some(Action::ProjectTemplates(project)),
                (&Method::POST, ["templates"]) => Some(Action::CreateProjectTemplate(project)),
                (&Method::POST, ["backgrounds"]) => Some(Action::UploadProjectBackground(project)),
                (&Method::POST, ["sources"]) => Some(Action::Upload(project)),
                (&Method::POST, ["music"]) => Some(Action::UploadMusic(project)),
                (&Method::POST, ["assets"]) => Some(Action::UploadAsset(project)),
                (&Method::GET, ["sources", source]) => {
                    Some(Action::Source(project, (*source).into()))
                }
                (&Method::GET, ["sources", source, "thumbnail"]) => {
                    Some(Action::SourceThumbnail(project, (*source).into()))
                }
                (&Method::POST, ["jobs" | "operations"]) => Some(Action::Start(project)),
                (&Method::POST, ["compose"]) => Some(Action::ComposeArtifact(project, Arc::default())),
                (&Method::POST, ["collage-preview"]) => Some(Action::CollagePreview(project)),
                (&Method::POST, ["preview-jobs"]) => Some(Action::StartMediaPreview(project)),
                (&Method::GET, ["preview-jobs", id]) if is_thread_id(id) => Some(Action::ReadMediaPreview(project, (*id).into())),
                (&Method::POST, ["preview-jobs", id, "lease"]) if is_thread_id(id) => {
                    Some(Action::LeaseMediaPreview(project, (*id).into()))
                }
                (&Method::POST, ["preview-jobs", id, "cancel"]) if is_thread_id(id) => {
                    Some(Action::CancelMediaPreview(project, (*id).into()))
                }
                (&Method::GET, ["jobs"]) => Some(Action::History(project)),
                (&Method::GET, ["jobs", job]) if is_thread_id(job) => {
                    Some(Action::Job(project, (*job).into()))
                }
                (&Method::POST, ["jobs", job, "cancel"]) if is_thread_id(job) => {
                    Some(Action::Cancel(project, (*job).into()))
                }
                (&Method::GET, ["jobs", job, "results", index]) if is_thread_id(job) => {
                    Some(Action::Result(project, (*job).into(), index.parse().ok()?))
                }
                (&Method::POST, ["jobs", job, "results", index, "background"])
                    if is_thread_id(job) =>
                {
                    Some(Action::UseResultAsBackground(
                        project,
                        (*job).into(),
                        index.parse().ok()?,
                    ))
                }
                _ => None,
            }
        }
        _ => None,
    }
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    mut action: Action,
    request: Request<Incoming>,
) -> Response<Body> {
    if let Action::CacheStats(days)=&mut action {
        if let Some(value)=request.uri().query().and_then(|query|url::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
            .and_then(|url|url.query_pairs().find(|(key,_)|key=="days").map(|(_,value)|value.into_owned())){
            match cache::days(&value.parse::<u64>().ok().map_or(Value::Null,|value|json!(value))){
                Ok(value)=>*days=value,
                Err(message)=>return error(StatusCode::BAD_REQUEST,&message),
            }
        }
    }
    if let Action::UploadMusic(project)=action {
        return upload_music(backend,project,request).await;
    }
    if let Action::UploadAsset(project)=action {
        return upload_asset(backend,project,request).await;
    }
    if matches!(&action,Action::UploadRestoreArchive) {
        return upload_restore_archive(backend,request).await;
    }
    let mut original = false;
    let preview_range = if matches!(&action, Action::ReadPreview(_) | Action::Result(_,_,_) | Action::MusicTrack(_) | Action::BackupContent(_)) {
        if let Some(query) = request.uri().query() {
            let variant = url::Url::parse(&format!("http://127.0.0.1/?{query}"))
                .ok().and_then(|url| url.query_pairs().find(|(key, _)| key == "variant")
                    .map(|(_, value)| value.into_owned()));
            match variant.as_deref() {
                None | Some("processed") => (),
                Some("original") => original = true,
                Some(_) => return error(StatusCode::BAD_REQUEST, "预览版本无效"),
            }
        }
        let ranges = request.headers().get_all(header::RANGE);
        let mut ranges = ranges.iter();
        ranges.next().map(|value| {
            if ranges.next().is_some() { String::new() }
            else { value.to_str().unwrap_or_default().to_owned() }
        })
    } else {
        None
    };
    let is_binary = request
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(';').next() == Some("application/octet-stream"));
    let mut body = Bytes::new();
    if let Some(limit) = match action {
        Action::Upload(_) | Action::UploadBackground | Action::UploadPreviewSample if is_binary => Some(MAX_INPUT),
        Action::Upload(_) | Action::UploadBackground | Action::UploadPreviewSample | Action::UploadProjectBackground(_) => Some(28_000_256),
        Action::CreateTemplate | Action::UpdateTemplate(_) | Action::TrashTemplate(_) | Action::DetectTemplate | Action::CreatePreview
            | Action::SaveCollageTemplate(_) | Action::TrashCollageTemplate(_) | Action::StartMediaPreview(_)
            | Action::PreviewRestore | Action::CommitRestore | Action::RollbackRestore | Action::SaveCachePreferences
            | Action::CachePreview | Action::CommitCacheCleanup | Action::ComposeArtifact(..)
            | Action::CreateProjectTemplate(_) => Some(16 * 1024),
        Action::SaveCollageTexts => Some(32 * 1024),
        Action::LeaseMediaPreview(..) => Some(1024),
        Action::Start(_) | Action::CollagePreview(_) => Some(2 * 1024 * 1024),
        _ => None,
    } {
        let Ok(read) = Limited::new(request.into_body(), limit).collect().await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "上传图片或任务参数过大");
        };
        body = read.to_bytes();
    }
    struct StopOnDisconnect(Arc<StopToken>);
    impl Drop for StopOnDisconnect {
        fn drop(&mut self) {
            self.0.request_stop();
        }
    }
    let _stop = match &action {
        Action::ComposeArtifact(_, stop) => Some(StopOnDisconnect(Arc::clone(stop))),
        _ => None,
    };
    match tokio::task::spawn_blocking(move || {
        execute(&backend, action, body, is_binary, preview_range.as_deref(), original)
    }).await {
        Ok(Ok(result)) => result,
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "图片处理失败"),
    }
}

async fn upload_music(backend:Arc<Backend>,project:String,request:Request<Incoming>)->Response<Body>{
    let recognized=request.headers().get(header::CONTENT_TYPE).and_then(|value|value.to_str().ok())
        .is_some_and(|value|value=="application/octet-stream");
    let name=request.headers().get("x-rongjing-filename").and_then(|value|value.to_str().ok())
        .and_then(|value|percent_decode_str(value).decode_utf8().ok()).map(|value|value.into_owned());
    let Some(name)=name.filter(|_|recognized) else{
        return error(StatusCode::BAD_REQUEST,"请选择要导入的音乐或视频文件");
    };
    let selected=match project_root(&backend,&project){Ok(path)=>path,Err(message)=>return error(StatusCode::BAD_REQUEST,&message)};
    let temp=match tempfile::NamedTempFile::new(){Ok(file)=>file,Err(_)=>return error(StatusCode::INTERNAL_SERVER_ERROR,"音乐暂存失败")};
    if let Err((status,message))=read_media_upload(request.into_body(),&temp,music::MAX_UPLOAD as usize).await{return error(status,message);}
    match tokio::task::spawn_blocking(move || {
        music::import(&backend,&backend.engine.app_data,&project,&selected,&name,temp.path())
    }).await {
        Ok(Ok(list))=>json_response(StatusCode::CREATED,list),
        Ok(Err(message))=>error(StatusCode::BAD_REQUEST,&message),
        Err(_)=>error(StatusCode::INTERNAL_SERVER_ERROR,"音乐导入失败"),
    }
}

async fn upload_asset(backend:Arc<Backend>,project:String,request:Request<Incoming>)->Response<Body>{
    let parsed=request.uri().query().and_then(|query|url::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
        .and_then(|query| {
            let kind=query.query_pairs().find(|(key,_)|key=="kind").map(|(_,value)|value.into_owned())?;
            let name=query.query_pairs().find(|(key,_)|key=="name").map(|(_,value)|value.into_owned())?;
            if !matches!(kind.as_str(),"video"|"office"){return None;}
            Some((kind,name))
        });
    let Some((kind,name))=parsed else{return error(StatusCode::BAD_REQUEST,"请选择要导入的视频或办公资料");};
    let selected=match project_root(&backend,&project){Ok(path)=>path,Err(message)=>return error(StatusCode::BAD_REQUEST,&message)};
    let dir=match source_directory(&backend,&project){Ok(path)=>path,Err(message)=>return error(StatusCode::BAD_REQUEST,&message)};
    let temp=match tempfile::NamedTempFile::new_in(&dir){Ok(file)=>file,Err(_)=>return error(StatusCode::INTERNAL_SERVER_ERROR,"素材暂存失败")};
    let bytes=match read_media_upload(request.into_body(),&temp,music::MAX_UPLOAD as usize).await {
        Ok(bytes)=>bytes,Err((status,message))=>return error(status,message),
    };
    let outcome = tokio::task::spawn_blocking(move || match kind.as_str() {
        "video" => video_embed::upload(&backend,&project,&selected,&dir,&name,temp,bytes),
        "office" => office::upload(&backend,&project,&selected,&name,temp,bytes),
        _ => Err("不支持的素材类型".into()),
    }).await;
    match outcome {
        Ok(Ok(asset))=>json_response(StatusCode::CREATED,asset),
        Ok(Err(message))=>error(StatusCode::BAD_REQUEST,&message),
        Err(_)=>error(StatusCode::INTERNAL_SERVER_ERROR,"素材导入失败"),
    }
}

async fn upload_restore_archive(backend:Arc<Backend>,request:Request<Incoming>)->Response<Body>{
    let recognized=request.headers().get(header::CONTENT_TYPE).and_then(|value|value.to_str().ok())
        .is_some_and(|value|matches!(value,"application/zip"|"application/octet-stream"));
    if !recognized{return error(StatusCode::BAD_REQUEST,"请选择备份 ZIP");}
    let root=match ensure_directory(&backend.engine.app_data,"rongjing"){
        Ok(root)=>root,Err(message)=>return error(StatusCode::BAD_REQUEST,&message),
    };
    let folder=match ensure_directory(&root,"restore-uploads"){
        Ok(root)=>root,Err(message)=>return error(StatusCode::BAD_REQUEST,&message),
    };
    let temporary=match tempfile::NamedTempFile::new_in(folder){
        Ok(file)=>file,Err(_)=>return error(StatusCode::INTERNAL_SERVER_ERROR,"备份暂存失败"),
    };
    if let Err((status,message))=read_media_upload(request.into_body(),&temporary,backup::MAX_ZIP as usize).await{
        return error(status,message);
    }
    match tokio::task::spawn_blocking(move || restore::register(&root,temporary)).await {
        Ok(Ok(upload))=>json_response(StatusCode::CREATED,upload),
        Ok(Err(message))=>error(StatusCode::BAD_REQUEST,&message),
        Err(_)=>error(StatusCode::INTERNAL_SERVER_ERROR,"备份上传失败"),
    }
}

async fn read_media_upload(body:Incoming,temp:&tempfile::NamedTempFile,limit:usize)->Result<u64,(StatusCode,&'static str)>{
    use tokio::io::AsyncWriteExt as _;
    let unavailable=(StatusCode::INTERNAL_SERVER_ERROR,"媒体暂存失败");
    let file=temp.reopen().map_err(|_|unavailable)?;
    let mut file=tokio::fs::File::from_std(file);
    let mut body=Limited::new(body,limit);
    let mut bytes=0u64;
    while let Some(frame)=body.frame().await {
        let frame=frame.map_err(|_|(StatusCode::PAYLOAD_TOO_LARGE,"文件超过大小限制或上传中断"))?;
        if let Ok(data)=frame.into_data(){
            file.write_all(&data).await.map_err(|_|unavailable)?;
            bytes+=data.len() as u64;
        }
    }
    if bytes==0 {return Err((StatusCode::BAD_REQUEST,"媒体文件为空"));}
    file.flush().await.map_err(|_|unavailable)?;
    Ok(bytes)
}

pub(super) fn execute(
    backend: &Arc<Backend>,
    action: Action,
    body: Bytes,
    binary: bool,
    preview_range: Option<&str>,
    original: bool,
) -> Result<Response<Body>, String> {
    let root = backend.engine.app_data.join("rongjing");
    let result = match action {
        Action::Templates | Action::ProjectTemplates(_) => {
            if let Action::ProjectTemplates(project) = &action {
                project_root(backend, project)?;
            }
            let (templates, unreadable) = templates(&root)?;
            json!({"available":true,"capabilities":{"templates":true,"createTemplate":true,"editTemplate":true,"deleteTemplate":true,"autoDetect":true,"templatePreview":true,"imageImport":true,"imageBatch":true,"office":true,"collage":true,"collageBackground":true,"collageTemplates":true,"dewatermark":true,"dewatermarkPreview":true,"aiBackground":true,"video":true,"pageVideo":true,"pageVideoPreview":true,"bgm":true,"diversify":true,"resolution":true,"templateOutputSize":true,"realism":true},
                "templates":templates.iter().map(Template::dto).collect::<Vec<_>>(),"unreadableKeys":unreadable})
        }
        Action::Background(key) => {
            return image_response(template(&root, &key)?.background, &root.join("backgrounds"))
        }
        Action::Music => {
            let music_root=ensure_directory(&backend.engine.app_data,"rongjing")?;
            music::list(&music_root)?
        }
        Action::MusicTrack(id) => {
            let music_root=ensure_directory(&backend.engine.app_data,"rongjing")?;
            let track=music::read(&music_root,&id)?;
            let (root,name)=track.location();
            return super::media_stream::scoped_media(root,name,track.mime,preview_range);
        }
        Action::ExportBackup => {
            let _guard=backend.rongjing.registration.lock().map_err(|_|"融景模板当前不可用")?;
            let root=ensure_directory(&backend.engine.app_data,"rongjing")?;
            let preferences=backend.workspace.rongjing_backup_preferences().map_err(|error|error.to_string())?;
            return Ok(json_response(StatusCode::CREATED,backup::export(&root,&preferences)?));
        }
        Action::BackupContent(id) => {
            let file=backup::open_download(&root,&id)?;
            let mut content=super::media_stream::open_media(file,"application/zip",preview_range)?;
            let disposition=format!("attachment; filename=\"tuyan-rongjing-{id}.zip\"").parse()
                .map_err(|_|"备份归档编号无效")?;
            content.headers_mut().insert(header::CONTENT_DISPOSITION,disposition);
            return Ok(content);
        }
        Action::PreviewRestore => {
            let input:Value=serde_json::from_slice(&body).map_err(|_|"恢复预览参数无效")?;
            let _guard=backend.rongjing.registration.lock().map_err(|_|"融景模板当前不可用")?;
            let before=backend.workspace.rongjing_backup_preferences().map_err(|error|error.to_string())?;
            restore::preview(&root,&before,&input)?
        }
        Action::PendingRestores => restore::pending(&root)?,
        Action::OfficeBackends => json!({"backends":super::document_export::office_backends()?}),
        Action::CacheStats(days) => cache::stats(&root,days,live_preview_sizes(backend)?)?,
        Action::CachePreferences => backend.workspace.rongjing_cache_preferences()?,
        Action::SaveCachePreferences => {
            let input = serde_json::from_slice(&body).map_err(|_| "融景缓存选项无效")?;
            let _guard = backend.rongjing.registration.lock().map_err(|_| "融景数据当前不可用")?;
            backend.workspace.save_rongjing_cache_preferences(&input)?
        }
        Action::CachePreview => {
            let input:Value=serde_json::from_slice(&body).map_err(|_|"清理预览参数无效")?;
            let days=cache::days(&input["days"])?;
            let _guard=backend.rongjing.registration.lock().map_err(|_|"融景数据当前不可用")?;
            let root=ensure_directory(&backend.engine.app_data,"rongjing")?;
            cache::preview(&root,days,live_preview_sizes(backend)?)?
        }
        Action::CommitCacheCleanup => {
            let input:Value=serde_json::from_slice(&body).map_err(|_|"缓存清理参数无效")?;
            let _guard=backend.rongjing.registration.lock().map_err(|_|"融景数据当前不可用")?;
            cache::commit(&root,&input)?
        }
        Action::CommitRestore | Action::RollbackRestore => {
            let input:Value=serde_json::from_slice(&body).map_err(|_|"恢复确认参数无效")?;
            let _guard=backend.rongjing.registration.lock().map_err(|_|"融景模板当前不可用")?;
            let _renderer=backend.rongjing.renderer.try_lock().map_err(|_|"请先等待融景任务或预览结束")?;
            {
                let jobs=backend.rongjing.jobs.lock().map_err(|_|"融景任务状态不可读")?;
                for job in jobs.values(){
                    if job.row.lock().map_err(|_|"融景任务状态不可读")?["status"]=="running"{
                        return Err("请先等待融景任务结束".into());
                    }
                }
            }
            if backend.closing.load(Ordering::Acquire){return Err("工作台正在关闭".into());}
            let before=backend.workspace.rongjing_backup_preferences().map_err(|error|error.to_string())?;
            let apply=|before:&Value,after:&Value|backend.workspace.apply_rongjing_backup_preferences(before,after);
            if matches!(action,Action::RollbackRestore){
                restore::recover(&root,&before,&input,apply)?
            } else {
                restore::commit(&root,&before,&input,apply)?
            }
        }
        Action::UploadRestoreArchive => return Err("请选择备份 ZIP".into()),
        Action::UploadMusic(_) => return Err("请选择要导入的音乐文件".into()),
        Action::UploadAsset(_) => return Err("请选择要导入的视频或办公资料".into()),
        Action::UploadBackground => {
            let bytes = if binary {
                body.to_vec()
            } else {
                decode_upload(&body)?
            };
            if bytes.len() > MAX_INPUT {
                return Err("请选择 20 MB 以内的背景图".into());
            }
            let (format, (width, height)) = inspect(&bytes)?;
            decode(&bytes)?;
            let scoped = ensure_directory(&backend.engine.app_data, "rongjing")?;
            let directory = ensure_directory(&scoped, "backgrounds")?;
            let id = format!("{}.{}", Uuid::new_v4(), extension(format)?);
            write_new(&directory.join(&id), &bytes)?;
            return Ok(json_response(
                StatusCode::CREATED,
                json!({"backgroundId":id,"width":width,"height":height,
                "previewUrl":format!("/api/rongjing/backgrounds/{id}")}),
            ));
        }
        Action::UploadProjectBackground(project) => {
            let scope = ProjectMedia::open(backend, &project)?;
            let bytes = decode_upload(&body)?;
            if bytes.len() > MAX_INPUT {
                return Err("请选择 20 MB 以内的背景图".into());
            }
            let (format, (width, height)) = inspect(&bytes)?;
            if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg) {
                return Err("背景只支持 20 MB 以内的 PNG 或 JPEG 图片".into());
            }
            decode(&bytes)?;
            let id = format!("{}.{}", Uuid::new_v4(), extension(format)?);
            let relative = Path::new(".rongjing/backgrounds").join(&id);
            scope.write(&relative, &bytes, || Ok(()))?;
            json!({"backgroundId":id,"width":width,"height":height})
        }
        Action::UploadedBackground(id) => {
            let (path, directory) = uploaded_background(&root, &id)?;
            return image_response(path, &directory);
        }
        Action::DetectTemplate => {
            let input: Value = serde_json::from_slice(&body).map_err(|_| "识别参数无效")?;
            let _renderer = backend
                .rongjing
                .renderer
                .lock()
                .map_err(|_| "图片处理暂不可用")?;
            detect_template(&root, &input)?
        }
        Action::UploadPreviewSample => {
            let decoded;
            let bytes = if binary {
                &body[..]
            } else {
                decoded = decode_upload(&body)?;
                decoded.as_slice()
            };
            if bytes.len() > MAX_INPUT {
                return Err("请选择 20 MB 以内的试样图".into());
            }
            inspect(bytes)?;
            let mut file = tempfile::tempfile().map_err(|_| "无法暂存试样图")?;
            file.write_all(bytes).map_err(|_| "无法暂存试样图")?;
            let mut previews = backend.rongjing.previews.lock().map_err(|_| "预览暂不可用")?;
            let id = keep_preview(&mut previews.samples, file, 2 * MAX_INPUT)?;
            return Ok(json_response(StatusCode::CREATED, json!({"backgroundId": id})));
        }
        Action::CreatePreview => {
            let input: Value = serde_json::from_slice(&body).map_err(|_| "预览参数无效")?;
            let file = render_selected_template_preview(backend, &root, &input)?;
            let id = register_template_preview(backend, file)?;
            let mut result = json!({"previewId": id, "previewUrl": format!("/api/rongjing/previews/{id}")});
            let cleanup = backend.rongjing.registration.lock().map_err(|_| "融景数据当前不可用".to_owned())
                .and_then(|_guard| cache::automatic(&root, &backend.workspace));
            match cleanup {
                Ok(Some(notice)) => result["cacheNotice"] = notice.into(),
                Err(message) => result["cacheNotice"] = format!("预览已生成。自动清理未完成，{message}").into(),
                Ok(None) => (),
            }
            result
        }
        Action::ReadPreview(id) => {
            let mut previews = backend.rongjing.previews.lock().map_err(|_| "预览暂不可用")?;
            let movie=previews.results.iter().find(|entry|entry.id==id).and_then(|entry|entry.job.as_ref())
                .is_some_and(|job|matches!(job.kind,PreviewKind::PageVideo(_, _)));
            let mime=if !original&&movie{"video/mp4"}else{"image/png"};
            return Ok(match preview_variant(&mut previews.results, &id, original)? {
                Some(bytes) => media_preview_response(bytes, mime, preview_range),
                None => error(StatusCode::NOT_FOUND, "预览已过期，请重新生成"),
            });
        }
        Action::StartMediaPreview(project) => {
            let input:Value=serde_json::from_slice(&body).map_err(|_|"预览参数无效")?;
            let project_root=project_root(backend,&project)?;
            let _renderer=backend.rongjing.renderer.lock().map_err(|_|"图片处理暂不可用")?;
            let (result,original,kind)=match input["kind"].as_str(){
                Some("dewatermark")=>{
                    let (result,original,(w,h))=clean::preview(backend,&project,&project_root,&input)?;
                    (result,Some(original),PreviewKind::Clean(w,h))
                }
                Some("page-video")=>{
                    let (result,music,effect)=page_video::preview(backend,&root,&project,&project_root,&input)?;
                    (result,None,PreviewKind::PageVideo(music,effect))
                }
                _=>return Err("请选择有效的预览类型".into())
            };
            let mut previews=backend.rongjing.previews.lock().map_err(|_|"预览暂不可用")?;
            let job = PreviewJob { project, kind, expires_at: preview_now() + PREVIEW_LEASE_MS };
            let id=keep_preview_assets(&mut previews.results,result,original,Some(job),MAX_PREVIEW)?;
            let job=previews.results.back().and_then(|entry|entry.job.as_ref()).ok_or("预览未登记")?;
            return Ok(json_response(StatusCode::CREATED,preview_record(&id,job)));
        }
        Action::ReadMediaPreview(ref project, ref id)
        | Action::LeaseMediaPreview(ref project, ref id)
        | Action::CancelMediaPreview(ref project, ref id) => {
            project_root(backend, project)?;
            let mut previews = backend.rongjing.previews.lock().map_err(|_| "预览暂不可用")?;
            let job = previews.media_job(project, id)?;
            match action {
                Action::LeaseMediaPreview(..) => {
                    let input: Value = serde_json::from_slice(&body).map_err(|_| "预览占用状态无效")?;
                    let playing = input["playing"].as_bool().ok_or("预览占用状态无效")?;
                    json!({ "expiresAt": job.set_playing(playing) })
                }
                Action::CancelMediaPreview(..) => {
                    job.set_playing(false);
                    preview_record(id, job)
                }
                _ => preview_record(id, job),
            }
        }
        Action::CollagePreview(project) => {
            let input: Value = serde_json::from_slice(&body).map_err(|_| "拼图预览参数无效")?;
            let index = input.get("previewPage").map_or(Some(0), Value::as_u64)
                .filter(|index| *index < 200).ok_or("拼图预览页码无效")? as usize;
            let project_root = project_root(backend, &project)?;
            let _renderer = backend.rongjing.renderer.lock().map_err(|_| "图片处理暂不可用")?;
            let job = collage::Job::load(backend, &root, &project, &project_root, &input, ImageFormat::Png, Some(index))?;
            let (file, index, total) = job.preview()?;
            let mut previews = backend.rongjing.previews.lock().map_err(|_| "预览暂不可用")?;
            let id = keep_preview(&mut previews.results, file, MAX_PREVIEW)?;
            json!({"previewId": id, "projectId": project, "pageIndex":index, "totalPages":total})
        }
        Action::CollageTemplates => {
            let _guard = backend.rongjing.registration.lock().map_err(|_| "拼图模板当前不可用")?;
            let root = ensure_directory(&backend.engine.app_data, "rongjing")?;
            json!({"templates":collage::library::list(&root)?})
        }
        Action::CollageTexts | Action::SaveCollageTexts => {
            let _guard = backend.rongjing.registration.lock().map_err(|_| "常用文字当前不可用")?;
            let root = ensure_directory(&backend.engine.app_data, "rongjing")?;
            let texts = if matches!(action, Action::SaveCollageTexts) {
                let input: Value = serde_json::from_slice(&body).map_err(|_| "常用文字参数无效")?;
                collage::library::save_texts(&root, &input["texts"])?
            } else {
                collage::library::texts(&root)?
            };
            json!({"texts":texts})
        }
        Action::SaveCollageTemplate(ref name) | Action::TrashCollageTemplate(ref name) => {
            let input: Value = serde_json::from_slice(&body).map_err(|_| "拼图模板参数无效")?;
            let _guard = backend.rongjing.registration.lock().map_err(|_| "拼图模板当前不可用")?;
            let root = ensure_directory(&backend.engine.app_data, "rongjing")?;
            if matches!(action, Action::SaveCollageTemplate(_)) {
                collage::library::save(&root, name, &input["template"])?;
            } else {
                collage::library::trash(&root, name, &input)?;
            }
            json!({"ok":true})
        }
        Action::ReadTemplate(key) => json!({"template":template(&root, &key)?.dto()}),
        Action::TrashTemplate(key) => {
            let input = serde_json::from_slice(&body).map_err(|_| "模板移除参数无效")?;
            trash_template(&backend.rongjing, &root, &key, &input)?;
            json!({"ok":true})
        }
        Action::CreateTemplate | Action::UpdateTemplate(_) => {
            let edit = match &action {
                Action::UpdateTemplate(key) => Some(key.as_str()),
                _ => None,
            };
            let input: Value = serde_json::from_slice(&body).map_err(|_| "模板参数无效")?;
            return Ok(json_response(
                if edit.is_some() {
                    StatusCode::OK
                } else {
                    StatusCode::CREATED
                },
                json!({"template":save_template(backend, &root, &input, edit, None)?.dto()}),
            ));
        }
        Action::CreateProjectTemplate(project) => {
            let input: Value = serde_json::from_slice(&body).map_err(|_| "模板参数无效")?;
            let name = input["name"].as_str().filter(|name| name.trim().encode_utf16().count() <= 80)
                .ok_or("模板名称无效")?;
            let scope = ProjectMedia::open(backend, &project)?;
            let input = json!({"name":name,"category":"工作台","templateType":input["templateType"],
                "backgroundId":input["backgroundId"],"points":input["points"]});
            json!({"template":save_template(backend, &root, &input, None, Some(&scope))?.dto()})
        }
        Action::Upload(project) => {
            project_root(backend, &project)?;
            let bytes = if binary {
                body.to_vec()
            } else {
                decode_upload(&body)?
            };
            if bytes.len() > MAX_INPUT {
                return Err("请选择 20 MB 以内的图片".into());
            }
            let (format, size) = inspect(&bytes)?;
            decode(&bytes)?;
            let id = format!("{}.{}", Uuid::new_v4(), extension(format)?);
            let directory = source_directory(backend, &project)?;
            write_new(&directory.join(&id), &bytes)?;
            return Ok(json_response(
                StatusCode::CREATED,
                json!({"sourceId":id,"width":size.0,"height":size.1,
                "previewUrl":format!("/api/projects/{project}/rongjing/sources/{id}")}),
            ));
        }
        Action::Source(project, source) => {
            let project_root = project_root(backend, &project)?;
            let (file, directory) = source_path(backend, &project, &project_root, &source)?;
            return image_response(file, &directory);
        }
        Action::SourceThumbnail(project, source) => {
            let project_root = project_root(backend, &project)?;
            let (file, directory) = source_path(backend, &project, &project_root, &source)?;
            let _renderer = backend.rongjing.renderer.lock().map_err(|_| "图片处理暂不可用")?;
            let bytes = read_file(&directory, &file, MAX_INPUT)?;
            let image = image::DynamicImage::ImageRgb8(decode(&bytes)?).thumbnail(160, 160);
            let mut encoded = Cursor::new(Vec::new());
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, 82)
                .encode_image(&image).map_err(|_| "无法生成图片缩略图")?;
            let mut result = response(StatusCode::OK, "image/jpeg", encoded.into_inner());
            result.headers_mut().insert(header::CACHE_CONTROL, hyper::header::HeaderValue::from_static("private, max-age=300"));
            return Ok(result);
        }
        Action::Start(project) => {
            let input: Value = serde_json::from_slice(&body).map_err(|_| "任务参数无效")?;
            return Ok(json_response(
                StatusCode::CREATED,
                start(backend, &root, &project, &input, None)?,
            ));
        }
        Action::ComposeArtifact(project, stop) => {
            let input = serde_json::from_slice(&body).map_err(|_| "合成参数无效")?;
            compose_artifact(backend, &root, &project, &input, &stop)?
        }
        Action::History(project) => history(backend, &project_root(backend, &project)?, &project)?,
        Action::Job(project, id) => job(backend, &project_root(backend, &project)?, &project, &id)?,
        Action::Cancel(project, id) => {
            project_root(backend, &project)?;
            let live = active(backend, &project, &id)?.ok_or("任务不在当前运行中")?;
            live.cancelled.store(true, Ordering::Release);
            if let Some(stop) = &live.document_stop { stop.request_stop(); }
            snapshot(&live)?
        }
        Action::Result(project, id, index) => {
            let root = project_root(backend, &project)?;
            let record = job(backend, &root, &project, &id)?;
            if !record["outputDirectory"].is_null() {
                return Err("请在成品保存目录查看文件".into());
            }
            let result=&record["results"][index];
            let name = result["imagePath"]
                .as_str()
                .ok_or("成品不存在")?;
            let file=relative_path(&root,name)?;
            let visuals=root.join("visuals");
            if result["kind"]=="video" && file.extension().and_then(|ext|ext.to_str()).is_some_and(|ext|ext.eq_ignore_ascii_case("mp4")) {
                let path=file.strip_prefix(&visuals).map_err(|_|"翻页视频不属于当前成品目录")?;
                return super::media_stream::scoped_mp4(&visuals,&path.to_string_lossy().replace('\\',"/"),preview_range);
            }
            return image_response(file, &visuals);
        }
        Action::UseResultAsBackground(project, id, index) => {
            let root_dir = project_root(backend, &project)?;
            let record = job(backend, &root_dir, &project, &id)?;
            let result = record["results"].get(index).ok_or("成品不存在")?;
            let name = result["imagePath"].as_str().ok_or("成品不存在")?;
            let bytes = if let Some(out_dir) = record["outputDirectory"].as_str() {
                let target = ExportTarget::open(Path::new(out_dir))
                    .map_err(|_| "成品保存目录已变化或不可读取")?;
                if let Some(expected_id) = record.get("outputIdentity") {
                    let expected: crate::file_identity::Identity =
                        serde_json::from_value(expected_id.clone())
                            .map_err(|_| "成品保存目录身份记录无效")?;
                    if target.identity != expected {
                        return Err("成品保存目录已变化，请重新生成".into());
                    }
                }
                let file = relative_path(&target.path, name)?;
                read_file(&target.path, &file, MAX_INPUT)?
            } else {
                let file = relative_path(&root_dir, name)?;
                let visuals = root_dir.join("visuals");
                read_file(&visuals, &file, MAX_INPUT)?
            };
            let (format, (width, height)) = inspect(&bytes)?;
            decode(&bytes)?;
            let scoped = ensure_directory(&backend.engine.app_data, "rongjing")?;
            let directory = ensure_directory(&scoped, "backgrounds")?;
            let bg_id = format!("{}.{}", Uuid::new_v4(), extension(format)?);
            write_new(&directory.join(&bg_id), &bytes)?;
            return Ok(json_response(
                StatusCode::CREATED,
                json!({
                    "backgroundId": bg_id,
                    "width": width,
                    "height": height,
                    "previewUrl": format!("/api/rongjing/backgrounds/{bg_id}")
                }),
            ));
        }
    };
    Ok(json_response(StatusCode::OK, result))
}

fn live_preview_sizes(backend:&Backend)->Result<(usize,u64),String>{
    let state=backend.rongjing.previews.lock().map_err(|_|"当前预览缓存无法读取")?;
    let bytes=state.samples.iter().chain(state.results.iter()).map(|entry|{
        entry.size as u64+entry.original.as_ref().map_or(0,|(_,size)|*size as u64)
    }).sum();
    Ok((state.samples.len()+state.results.len(),bytes))
}

struct Template {
    key: String,
    info: Value,
    background: PathBuf,
    digest: [u8; 32],
    size: (u32, u32),
    output: Option<(u32, u32)>,
    points: Quad,
}

impl Template {
    fn revision(&self) -> String {
        let mut hash = Sha256::new();
        hash.update(self.info.to_string());
        hash.update(self.digest);
        format!("{:x}", hash.finalize())
    }

    fn dto(&self) -> Value {
        let (w, h) = self.output.unwrap_or((0, 0));
        json!({"key":self.key,"name":self.info["name"],"category":self.info["category"],"templateType":self.info["template_type"],
            "points":self.points,"width":self.size.0,"height":self.size.1,"outputWidth":w,"outputHeight":h,"revision":self.revision(),
            "backgroundUrl":format!("/api/rongjing/templates/{}/background",utf8_percent_encode(&self.key, NON_ALPHANUMERIC))})
    }
}

fn templates(root: &Path) -> Result<(Vec<Template>, Vec<String>), String> {
    let directory = root.join("templates");
    let mut output = Vec::new();
    let mut unreadable = Vec::new();
    for key in json_keys(&directory)? {
        match template(root, &key) {
            Ok(value) => output.push(value),
            Err(_) => unreadable.push(key),
        }
    }
    Ok((output, unreadable))
}

fn template_filename(key: &str) -> Result<String, String> {
    if key.is_empty() || key.contains(['/', '\\', '\0', ':']) || matches!(key, "." | "..") {
        return Err("模板标识无效".into());
    }
    Ok(format!("{key}.json"))
}

fn template(root: &Path, key: &str) -> Result<Template, String> {
    let name = template_filename(key)?;
    let directory = root.join("templates");
    let info: Value = serde_json::from_slice(&read_file(
        &directory,
        &directory.join(name),
        MAX_TEMPLATE_RECORD,
    )?)
    .map_err(|_| "模板记录损坏")?;
    template_from_info(root, key, info)
}

fn template_from_info(root: &Path, key: &str, info: Value) -> Result<Template, String> {
    if !["name", "category"].iter().all(|field| {
        info[*field]
            .as_str()
            .is_some_and(|value| !value.trim().is_empty())
    }) || !matches!(
        info["template_type"].as_str(),
        Some("screen" | "document_paper")
    ) {
        return Err("模板记录损坏".into());
    }
    let saved_background = info["background_path"].as_str().ok_or("模板没有背景图")?;
    let mut background = PathBuf::from(saved_background);
    let background_root = root.join("backgrounds");
    let moved = background.parent() != Some(background_root.as_path());
    if moved {
        let name = saved_background
            .rsplit(['/', '\\'])
            .next()
            .filter(|name| {
                !name.is_empty() && !matches!(*name, "." | "..") && !name.contains([':', '\0'])
            })
            .ok_or("模板背景位置无效")?;
        background = background_root.join(name);
    }
    let bytes = read_file(&background_root, &background, MAX_PREVIEW)?;
    let digest = Sha256::digest(&bytes);
    if moved && info["background"]["sha256"] != format!("{digest:x}") {
        return Err("移动后的模板背景与原记录不符".into());
    }
    let (_, size) = inspect(&bytes)?;
    let points: Quad =
        serde_json::from_value(info["screen_points"].clone()).map_err(|_| "四角坐标无效")?;
    media::order_points(points)?;
    if points
        .iter()
        .any(|[x, y]| *x < 0.0 || *y < 0.0 || *x >= f64::from(size.0) || *y >= f64::from(size.1))
    {
        return Err("模板四角越过背景".into());
    }
    let dimension = |field: &str| -> Result<u32, String> {
        match info.get(field) {
            None => Ok(0),
            Some(value) => value
                .as_u64()
                .and_then(|size| u32::try_from(size).ok())
                .filter(|size| *size <= 10_000)
                .ok_or_else(|| "模板输出尺寸无效".into()),
        }
    };
    let output = match (dimension("output_width")?, dimension("output_height")?) {
        (0, 0) => None,
        (w, h) => {
            media::check_image_size(w, h)?;
            Some((w, h))
        }
    };
    Ok(Template {
        key: key.into(),
        info,
        background,
        digest: digest.into(),
        size,
        output,
        points,
    })
}

fn read_template_for_trash(dir: &Dir, name: &str, limit: u64) -> Result<(crate::file_identity::Identity, Vec<u8>), String> {
    use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
    use cap_std::fs::OpenOptions;
    use std::io::Read;

    let open_regular = || -> Result<std::fs::File, String> {
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = dir
            .open_with(name, &options)
            .map_err(|err| match err.kind() {
                ErrorKind::NotFound => "模板不存在或已被移除".to_owned(),
                ErrorKind::PermissionDenied => "模板文件无读取权限".to_owned(),
                _ => format!("模板文件无法读取：{err}"),
            })?
            .into_std();
        let meta = file.metadata().map_err(|_| "模板文件状态无法核对")?;
        let id = identify(&file).map_err(|_| "模板身份无法核对")?;
        if !meta.is_file() || id.links == 0 || !(1..=limit).contains(&meta.len()) {
            return Err("模板记录格式或大小无效".into());
        }
        Ok(file)
    };

    let file = open_regular()?;
    let initial = file.metadata().map_err(|_| "模板文件状态无法核对")?;
    let identity = identify(&file).map_err(|_| "模板身份无法核对")?;
    let mut bytes = Vec::with_capacity(initial.len() as usize);
    (&file)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| format!("模板文件读取失败：{err}"))?;
    let after = file.metadata().map_err(|_| "模板文件状态无法核对")?;
    let current = open_regular()?;
    if bytes.len() as u64 != initial.len()
        || after.len() != initial.len()
        || initial.modified().ok() != after.modified().ok()
        || identify(&current).ok().as_ref() != Some(&identity)
    {
        return Err("模板文件在读取时发生变化".into());
    }
    Ok((identity, bytes))
}

fn trash_template(state: &State, root: &Path, key: &str, input: &Value) -> Result<(), String> {
    use super::products::{ambient, child, directory_current, ensure_dir};

    if input["confirm"] != true || input["expectedKey"] != key {
        return Err("请确认要移除的单个模板".into());
    }
    let name = template_filename(key)?;
    let _registration = state
        .registration
        .lock()
        .map_err(|_| "模板登记暂不可用")?;
    let anchor = ambient(root)?;
    directory_current(root, &anchor)?;
    let _archive = backup::archive_lock(&anchor)?;
    backup::ensure_ready(&anchor)?;
    let source = child(&anchor, "templates")?.ok_or("模板不存在")?;
    let source_path = root.join("templates");
    directory_current(&source_path, &source)?;
    let limit = MAX_TEMPLATE_RECORD as u64;
    let record = |dir: &Dir| read_template_for_trash(dir, &name, limit);
    let expected = record(&source)?;
    if let Some(expected_revision) = input.get("expectedRevision") {
        let info: Value = serde_json::from_slice(&expected.1).map_err(|_| "模板记录损坏")?;
        let saved = template_from_info(root, key, info)?;
        if expected_revision != &saved.revision() {
            return Err("模板已更新，请重新打开后再移除".into());
        }
    }

    let jobs = state.jobs.lock().map_err(|_| "任务状态不可用")?;
    for task in jobs.values() {
        if task.row.lock().map_err(|_| "任务状态不可用")?["status"] != "running" {
            continue;
        }
        for selected in &task.template_keys {
            let same_file = || -> Option<_> {
                let name = template_filename(selected).ok()?;
                read_template_for_trash(&source, &name, limit).ok().map(|(id, _)| id)
            };
            if selected == key || same_file().as_ref() == Some(&expected.0) {
                return Err("模板正在用于导出，请等待任务结束后再移除".into());
            }
        }
    }
    drop(jobs);

    let bin = ensure_dir(&anchor, "trash")?;
    let slot = Uuid::new_v4().simple().to_string();
    bin.create_dir(&slot)
        .map_err(|_| "模板回收位置无法创建")?;
    let target = child(&bin, &slot)?.ok_or("模板回收位置已变化")?;
    directory_current(&source_path, &source)?;
    directory_current(&root.join("trash").join(&slot), &target)?;
    restore::move_noclobber(&source, &target, &name).map_err(|_| "模板未能移入回收区")?;
    if record(&target).is_ok_and(|current| current == expected) {
        return Ok(());
    }
    if restore::move_noclobber(&target, &source, &name).is_ok() {
        return Err("模板在移入时已变化，已放回原处".into());
    }
    Err(format!("模板在移入时已变化，记录位于回收区 {slot}"))
}

#[cfg(test)]
#[test]
fn rongjing_template_trash_moves_one_confirmed_record_and_preserves_background() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let directory = ensure_directory(&root, "templates").unwrap();
    let background = ensure_directory(&root, "backgrounds")
        .unwrap()
        .join("scene.png");
    image::RgbImage::from_pixel(64, 48, image::Rgb([20, 42, 65]))
        .save(&background)
        .unwrap();
    let original_image = fs::read(&background).unwrap();
    let key = "教室屏幕";
    let filename = format!("{key}.json");
    let file = directory.join(&filename);
    let original = json!({"name":key,"category":"教室","background_path":background,
        "template_type":"screen","screen_points":[[6,6],[54,6],[54,40],[6,40]]}).to_string();
    fs::write(&file, &original).unwrap();
    fs::write(directory.join("另一模板.json"), &original).unwrap();
    let path = format!(
        "/api/rongjing/templates/{}/trash",
        utf8_percent_encode(key, NON_ALPHANUMERIC)
    );
    assert!(
        matches!(route(&Method::POST, &path), Some(Action::TrashTemplate(value)) if value == key)
    );

    let state = State::default();
    let mut input = json!({"confirm":false,"expectedKey":key,"expectedRevision":"old"});
    assert!(trash_template(&state, &root, key, &input)
        .unwrap_err()
        .contains("请确认"));
    input["confirm"] = true.into();
    assert!(trash_template(&state, &root, key, &input)
        .unwrap_err()
        .contains("已更新"));
    input["expectedRevision"] = template(&root, key).unwrap().revision().into();
    let active = Arc::new(RunningJob {
        project: "fixture".into(),
        row: Mutex::new(json!({"status":"running"})),
        cancelled: AtomicBool::new(false),
        document_stop: None,
        delivery: Mutex::new(None),
        template_keys: vec![key.into()],
    });
    state
        .jobs
        .lock()
        .unwrap()
        .insert("fixture-job".into(), active.clone());
    assert!(trash_template(&state, &root, key, &input)
        .unwrap_err()
        .contains("正在用于导出"));
    assert_eq!(fs::read_to_string(&file).unwrap(), original);
    active.row.lock().unwrap()["status"] = "completed".into();

    trash_template(&state, &root, key, &input).unwrap();
    assert!(!file.exists());
    assert_eq!(json_keys(&directory).unwrap(), ["另一模板"]);
    assert_eq!(fs::read(&background).unwrap(), original_image);
    let trash = fs::read_dir(root.join("trash"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(fs::read_to_string(trash.join(filename)).unwrap(), original);
    let duplicate_err = trash_template(&state, &root, key, &input).unwrap_err();
    assert!(
        duplicate_err.contains("模板不存在"),
        "重复移除应提示模板不存在，实际：{duplicate_err}"
    );
    assert!(!duplicate_err.contains("商品资料"));

    // 缺少背景图且未传 expectedRevision 的损坏模板也允许被移入回收区
    let broken_key = "缺背景坏模板";
    fs::write(
        directory.join(format!("{broken_key}.json")),
        serde_json::to_vec(&json!({"name":broken_key,"category":"测试","template_type":"screen","background_path":"/nonexistent/bg.png","screen_points":[[0,0],[1,0],[1,1],[0,1]]})).unwrap(),
    )
    .unwrap();
    trash_template(
        &state,
        &root,
        broken_key,
        &json!({"confirm":true,"expectedKey":broken_key}),
    )
    .unwrap();
    assert!(!directory.join(format!("{broken_key}.json")).exists());
}

fn uploaded_background(root: &Path, id: &str) -> Result<(PathBuf, PathBuf), String> {
    let (uuid, extension) = id.rsplit_once('.').ok_or("图片标识无效")?;
    if !is_thread_id(uuid) || !matches!(extension, "png" | "jpg" | "webp" | "bmp" | "tif" | "tiff")
    {
        return Err("图片标识无效".into());
    }
    let saved = root.join("backgrounds");
    if saved.join(id).exists() {
        return Ok((saved.join(id), saved));
    }
    let uploads = root.join("uploads");
    Ok((uploads.join(id), uploads))
}

fn template_background_bytes(root: &Path, input: &Value) -> Result<Vec<u8>, String> {
    match (input["backgroundId"].as_str(), input["templateKey"].as_str()) {
        (Some(id), None) if input["templateKey"].is_null() => {
            let (file, directory) = uploaded_background(root, id)?;
            read_file(&directory, &file, MAX_INPUT)
        }
        (None, Some(key)) if input["backgroundId"].is_null() => {
            let saved = template(root, key)?;
            if input
                .get("expectedRevision")
                .is_some_and(|revision| revision != &saved.revision())
            {
                return Err("模板已更新，请重新打开后识别".into());
            }
            unchanged(
                &root.join("backgrounds"),
                &saved.background,
                MAX_PREVIEW,
                &saved.digest,
            )
        }
        _ => Err("请提供单个背景或模板".into()),
    }
}

fn detect_template(root: &Path, input: &Value) -> Result<Value, String> {
    let paper = template_surface(input)? == Surface::Paper;
    let bytes = template_background_bytes(root, input)?;
    let image = decode(&bytes)?;
    let points = media::detection::corners(&image, paper)
        .ok_or("未识别到四个边角，请在背景图上手动标记")?;
    Ok(json!({"points": points, "width": image.width(), "height": image.height()}))
}

fn template_surface(input: &Value) -> Result<Surface, String> {
    match input["templateType"].as_str() {
        Some("screen") => Ok(Surface::Screen),
        Some("document_paper") => Ok(Surface::Paper),
        _ => Err("模板类型无效".into()),
    }
}

fn template_points(input: &Value, (width, height): (u32, u32)) -> Result<Quad, String> {
    let points: Quad =
        serde_json::from_value(input["points"].clone()).map_err(|_| "请标记四个角")?;
    let points = media::order_points(points)?;
    if points.iter().any(|[x, y]| {
        *x < 0.0 || *y < 0.0 || *x >= f64::from(width) || *y >= f64::from(height)
    }) {
        return Err("模板四角越过背景".into());
    }
    Ok(points)
}

fn template_output(input: &Value) -> Result<Option<(u32, u32)>, String> {
    let dimension = |field| {
        input.get(field).map_or(Ok(0), |value| {
            value.as_u64().filter(|value| *value <= 10_000)
                .map(|value| value as u32).ok_or("模板输出尺寸无效")
        })
    };
    let (w, h) = (dimension("outputWidth")?, dimension("outputHeight")?);
    if (w, h) == (0, 0) {
        return Ok(None);
    }
    media::check_image_size(w, h)?;
    Ok(Some((w, h)))
}

fn render_template_preview(root: &Path, input: &Value, source: &[u8]) -> Result<fs::File, String> {
    let surface = template_surface(input)?;
    let fit = input.get("fit").map_or(Ok(Fit::Contain), |value| {
        value.as_str().ok_or("图片适配方式无效").and_then(Fit::parse)
    })?;
    let output_size = template_output(input)?;
    let background = decode(&template_background_bytes(root, input)?)?;
    let points = template_points(input, background.dimensions())?;
    let image = media::compose(decode(source)?, background, points, fit, 0, output_size, 0, surface)?;
    let mut file = tempfile::tempfile().map_err(|_| "无法暂存合成预览")?;
    image::DynamicImage::ImageRgb8(image)
        .write_to(&mut file, ImageFormat::Png)
        .map_err(|_| "无法生成预览 PNG")?;
    Ok(file)
}

fn render_selected_template_preview(backend: &Backend, root: &Path, input: &Value) -> Result<fs::File, String> {
    let source = input["sourceBackgroundId"].as_str().ok_or("请先选择试样图")?;
    let sample = if is_thread_id(source) {
        let mut previews = backend.rongjing.previews.lock().map_err(|_| "预览暂不可用")?;
        preview_bytes(&mut previews.samples, source)?.ok_or("试样图已过期，请重新选择")?
    } else {
        let (path, directory) = uploaded_background(root, source)?;
        read_file(&directory, &path, MAX_INPUT)?
    };
    let _renderer = backend.rongjing.renderer.lock().map_err(|_| "图片处理暂不可用")?;
    render_template_preview(root, input, &sample)
}

fn register_template_preview(backend: &Backend, file: fs::File) -> Result<String, String> {
    let mut previews = backend.rongjing.previews.lock().map_err(|_| "预览暂不可用")?;
    keep_preview(&mut previews.results, file, MAX_PREVIEW)
}

pub(super) fn template_preview_for_cli(backend: &Backend, input: &Value, limit: usize) -> Result<(String, Vec<u8>), String> {
    if backend.closing.load(Ordering::Acquire) { return Err("工作台正在关闭".into()); }
    let mut output = render_selected_template_preview(backend, &backend.engine.app_data.join("rongjing"), input)?;
    let bytes = read_preview_bytes(&mut output, limit)?;
    let id = register_template_preview(backend, output)?;
    Ok((id, bytes))
}

fn read_preview_bytes(output: &mut fs::File, limit: usize) -> Result<Vec<u8>, String> {
    let length = output.metadata().map_err(|_| "预览文件不可读取")?.len();
    if length == 0 || length > limit as u64 { return Err("图片超过命令行返回上限，请使用较小的输入图片".into()); }
    output.rewind().map_err(|_| "预览文件不可读取")?;
    let mut bytes = Vec::with_capacity(length as usize);
    output.take(limit as u64 + 1).read_to_end(&mut bytes).map_err(|_| "预览文件不可读取")?;
    if bytes.len() as u64 != length { return Err("本次预览文件长度不符".into()); }
    Ok(bytes)
}

pub(super) fn notes_cover(
    backend: &Arc<Backend>, project: &str, sources: &[Value], title: &str, subtitle: &str, limit: usize,
) -> Result<(Bytes, Response<Body>, &'static str), String> {
    if backend.closing.load(Ordering::Acquire) { return Err("工作台正在关闭".into()); }
    let bound = project_root(backend, project)?;
    let identity = writable_project(backend, project, &bound)?;
    let root = backend.engine.app_data.join("rongjing");
    let mut output = {
        let _rendering = backend.rongjing.renderer.lock().map_err(|_| "工作台暂不能生成封面")?;
        collage::cover_preview(backend, &root, project, &bound, sources, title, subtitle)?
    };
    let bytes = Bytes::from(read_preview_bytes(&mut output, limit)?);
    if backend.closing.load(Ordering::Acquire) || self_project_changed(backend, project, &bound, identity)? {
        return Err("生成期间原融景工作区已变化".into());
    }
    let source = execute(backend, Action::Upload(project.to_owned()), bytes.clone(), true, None, false)?;
    Ok((bytes, source, collage::TEACHER_COVER))
}

fn media_preview_response(bytes: Vec<u8>, mime:&'static str, range: Option<&str>) -> Response<Body> {
    let bytes = Bytes::from(bytes);
    let size = bytes.len();
    let (status, body, content_range) = match range {
        None => (StatusCode::OK, bytes, None),
        Some(value) => match super::media_stream::byte_range(value, size as u64) {
            Ok((start, end)) => (
                StatusCode::PARTIAL_CONTENT,
                bytes.slice(start as usize..=end as usize),
                Some(format!("bytes {start}-{end}/{size}")),
            ),
            Err(()) => (StatusCode::RANGE_NOT_SATISFIABLE, Bytes::new(), Some(format!("bytes */{size}"))),
        },
    };
    let mut result = response(status, mime, body);
    result.headers_mut().insert(header::ACCEPT_RANGES, header::HeaderValue::from_static("bytes"));
    if let Some(range) = content_range {
        result.headers_mut().insert(header::CONTENT_RANGE, range.parse().expect("numeric range"));
    }
    result
}

#[cfg(test)]
#[test]
fn rongjing_preview_activity_routes_are_separate_from_formal_jobs() {
    let project = Uuid::new_v4().to_string();
    let preview = Uuid::new_v4().to_string();
    let base = format!("/api/projects/{project}/rongjing/preview-jobs/{preview}");
    assert!(matches!(
        route(&Method::POST, &format!("{base}/lease")),
        Some(Action::LeaseMediaPreview(owner, id)) if owner == project && id == preview
    ));
    assert!(matches!(
        route(&Method::POST, &format!("{base}/cancel")),
        Some(Action::CancelMediaPreview(owner, id)) if owner == project && id == preview
    ));
    assert!(route(&Method::GET, &format!("{base}/lease")).is_none());
    let formal_job = format!("/api/projects/{project}/rongjing/jobs/{preview}/cancel");
    assert!(matches!(route(&Method::POST, &formal_job), Some(Action::Cancel(..))));
}

#[cfg(test)]
#[test]
fn rongjing_active_preview_survives_eviction_until_released() {
    let mut store = PreviewFiles::default();
    let mut file = tempfile::tempfile().unwrap();
    file.write_all(b"video").unwrap();
    let job = PreviewJob {
        project: "owner".into(),
        kind: PreviewKind::PageVideo(None, "fixture"),
        expires_at: 0,
    };
    let id = keep_preview_assets(&mut store.results, file, None, Some(job), 8).unwrap();
    let job = store.media_job("owner", &id).unwrap();
    assert!(job.set_playing(true) > preview_now());
    assert!(store.media_job("other", &id).is_err());

    let mut file = tempfile::tempfile().unwrap();
    file.write_all(b"old").unwrap();
    let old = keep_preview(&mut store.results, file, 8).unwrap();
    assert!(store.media_job("owner", &old).is_err());
    let mut file = tempfile::tempfile().unwrap();
    file.write_all(b"four").unwrap();
    assert!(keep_preview(&mut store.results, file, 8).is_err());
    assert_eq!(store.results.len(), 2);

    let mut file = tempfile::tempfile().unwrap();
    file.write_all(b"new").unwrap();
    keep_preview(&mut store.results, file, 8).unwrap();
    assert!(preview_bytes(&mut store.results, &old).unwrap().is_none());
    assert_eq!(preview_bytes(&mut store.results, &id).unwrap().unwrap(), b"video");

    let job = store.media_job("owner", &id).unwrap();
    assert!(job.set_playing(false) <= preview_now());
    let closed = preview_record(&id, job);
    assert_eq!(closed["status"], "completed");
    assert!(closed["expiresAt"].is_u64());
    assert!(preview_bytes(&mut store.results, &id).unwrap().is_some());

    let mut file = tempfile::tempfile().unwrap();
    file.write_all(b"12345678").unwrap();
    keep_preview(&mut store.results, file, 8).unwrap();
    assert!(preview_bytes(&mut store.results, &id).unwrap().is_none());
}

#[cfg(test)]
#[test]
fn rongjing_template_preview_returns_the_current_render_without_saving() {
    let root = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(root.path()).unwrap();
    let backgrounds = root.join("backgrounds");
    fs::create_dir(&backgrounds).unwrap();
    let id = format!("{}.png", Uuid::new_v4());
    let path = backgrounds.join(&id);
    let background = image::Rgb([24, 42, 68]);
    image::RgbImage::from_pixel(256, 192, background).save(&path).unwrap();
    let background_before = fs::read(&path).unwrap();
    let sample = image::Rgb([196, 109, 56]);
    let mut raw = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(98, 68, sample))
        .write_to(&mut raw, ImageFormat::Png).unwrap();
    let bytes = raw.into_inner();
    let mut sample_file = tempfile::tempfile().unwrap();
    sample_file.write_all(&bytes).unwrap();
    let mut store = PreviewFiles::default();
    let sample_id = keep_preview(&mut store.samples, sample_file, MAX_INPUT).unwrap();
    let mut request = json!({
        "backgroundId":id, "sourceBackgroundId":sample_id, "templateType":"screen", "fit":"stretch",
        "points":[[32,36],[222,29],[215,155],[36,163]],"outputWidth":320,"outputHeight":240,
    });
    let sample_bytes = preview_bytes(&mut store.samples, &sample_id).unwrap().unwrap();
    let file = render_template_preview(&root, &request, &sample_bytes).unwrap();
    let preview_id = keep_preview(&mut store.results, file, MAX_PREVIEW).unwrap();
    let bytes = preview_bytes(&mut store.results, &preview_id).unwrap().unwrap();
    let picture = decode(&bytes).unwrap();
    assert_eq!(picture.dimensions(), (320, 240));
    assert_eq!(*picture.get_pixel(3, 3), background);
    assert_eq!(*picture.get_pixel(160, 120), sample);
    assert_eq!(preview_bytes(&mut store.results, &preview_id).unwrap().unwrap(), bytes);
    let ranged = media_preview_response(bytes.clone(),"image/png", Some("bytes=0-7"));
    assert_eq!(ranged.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        ranged.headers()[header::CONTENT_RANGE].to_str().unwrap(),
        format!("bytes 0-7/{}", bytes.len())
    );
    assert_eq!(fs::read(&path).unwrap(), background_before);
    assert!(!root.join("templates").exists());
    request["points"][0][0] = json!(-1);
    assert!(render_template_preview(&root, &request, &sample_bytes).is_err());
}

#[cfg(test)]
#[test]
fn rongjing_automatic_corners_use_the_selected_background() {
    let root = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(root.path()).unwrap();
    let backgrounds = root.join("backgrounds");
    fs::create_dir(&backgrounds).unwrap();
    let id = format!("{}.png", Uuid::new_v4());
    let path = backgrounds.join(&id);
    for (kind, expected, foreground, background) in [
        (
            "screen",
            [[117.0, 96.0], [507.0, 112.0], [492.0, 316.0], [108.0, 305.0]],
            [28, 30, 33],
            [156, 138, 118],
        ),
        (
            "document_paper",
            [[170.0, 30.0], [407.0, 52.0], [387.0, 425.0], [146.0, 404.0]],
            [245, 241, 218],
            [107, 68, 53],
        ),
    ] {
        let image = image::RgbImage::from_fn(640, 480, |x, y| {
            let x = f64::from(x);
            let y = f64::from(y);
            let inside = (0..4).all(|i| {
                let [a, b] = expected[i];
                let [c, d] = expected[(i + 1) % 4];
                (c - a) * (y - b) >= (d - b) * (x - a)
            });
            image::Rgb(if inside { foreground } else { background })
        });
        image.save(&path).unwrap();
        let bytes = fs::read(&path).unwrap();
        let detected =
            detect_template(&root, &json!({"backgroundId": id, "templateType": kind})).unwrap();
        let points: Quad = serde_json::from_value(detected["points"].clone()).unwrap();
        assert_eq!(
            (detected["width"].as_u64(), detected["height"].as_u64()),
            (Some(640), Some(480))
        );
        for (observed, reference) in points.into_iter().zip(expected) {
            let error = (observed[0] - reference[0]).hypot(observed[1] - reference[1]);
            assert!(error < 12.0, "{kind}: {observed:?} vs {reference:?}");
        }
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
    let blank = image::RgbImage::from_pixel(640, 480, image::Rgb([162, 162, 162]));
    blank.save(&path).unwrap();
    let error = detect_template(&root, &json!({"backgroundId": id, "templateType": "screen"}))
        .unwrap_err();
    assert!(error.contains("手动标记"));
}

fn save_template(
    backend: &Backend,
    root: &Path,
    input: &Value,
    edit: Option<&str>,
    project: Option<&ProjectMedia<'_>>,
) -> Result<Template, String> {
    let name = input["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| {
            !name.is_empty()
                && name.encode_utf16().count() <= 180
                && !name.chars().any(char::is_control)
        })
        .ok_or("请填写模板名称")?;
    let category = input["category"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("未分类");
    if category.encode_utf16().count() > 80 || category.chars().any(char::is_control) {
        return Err("模板分组无效".into());
    }
    let kind = input["templateType"]
        .as_str()
        .filter(|value| matches!(*value, "screen" | "document_paper"))
        .ok_or("模板类型无效")?;
    let _save = backend
        .rongjing
        .registration
        .lock()
        .map_err(|_| "模板登记暂不可用")?;
    let original = edit.map(|key| template(root, key)).transpose()?;
    if let Some(saved) = &original {
        if input
            .get("expectedRevision")
            .is_some_and(|revision| revision != &saved.revision())
        {
            return Err("模板已更新，请重新打开后编辑".into());
        }
        let jobs = backend.rongjing.jobs.lock().map_err(|_| "任务状态不可用")?;
        for task in jobs
            .values()
            .filter(|task| task.template_keys.contains(&saved.key))
        {
            if task.row.lock().map_err(|_| "任务状态不可用")?["status"] == "running" {
                return Err("模板正在用于合成，请等待任务结束后再编辑".into());
            }
        }
    }
    let (mut background, (width, height), digest, pending_copy) =
        match input.get("backgroundId").filter(|id| !id.is_null()) {
            Some(id) => {
                let id = id.as_str().ok_or("背景图编号无效")?;
                let (file, bytes, needs_copy) = if let Some(project) = project {
                    let (file, bytes) = project.read_background(id)?;
                    (file, bytes, true)
                } else {
                    let (file, source) = uploaded_background(root, id)?;
                    let bytes = read_file(&source, &file, MAX_INPUT)?;
                    (file, bytes, source != root.join("backgrounds"))
                };
                let (_, size) = inspect(&bytes)?;
                let digest = Sha256::digest(&bytes);
                let copy = needs_copy.then_some(bytes);
                (file, size, digest, copy)
            }
            None => {
                let saved = original.as_ref().ok_or("请先上传背景图")?;
                (
                    saved.background.clone(),
                    saved.size,
                    sha2::digest::Output::<Sha256>::from(saved.digest),
                    None,
                )
            }
        };
    let digest = format!("{digest:x}");
    let points = template_points(input, (width, height))?;
    let (w, h) = template_output(input)?.unwrap_or((0, 0));
    let key = match (edit, input.get("submissionId")) {
        (Some(key), _) => key.to_owned(),
        (None, None) => Uuid::new_v4().to_string(),
        (None, Some(value)) => value
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or("模板提交编号无效")?
            .to_owned(),
    };
    if let Some(project) = project {
        project.current()?;
    }
    let root = ensure_directory(&backend.engine.app_data, "rongjing")?;
    let directory = ensure_directory(&root, "templates")?;
    let registration = directory.join(format!("{key}.json"));
    if original.is_none() && registration.exists() {
        let saved = template(&root, &key)?;
        if saved.info["name"] == name
            && saved.info["category"] == category
            && saved.info["template_type"] == kind
            && saved.info["background"]["sha256"] == digest
            && saved.points == points
            && saved.output.unwrap_or((0, 0)) == (w, h)
        {
            return Ok(saved);
        }
        return Err("模板提交编号已用于其他内容".into());
    }
    let backgrounds = ensure_directory(&root, "backgrounds")?;
    if let Some(bytes) = pending_copy {
        let copied = backgrounds.join(background.file_name().ok_or("背景图编号无效")?);
        if copied.exists() {
            let previous = read_file(&backgrounds, &copied, MAX_INPUT)?;
            if Sha256::digest(&previous) != Sha256::digest(&bytes) {
                return Err("模板提交编号已用于其他背景".into());
            }
        } else {
            write_new(&copied, &bytes)?;
        }
        background = copied;
    }
    let mut value = original
        .map(|saved| saved.info)
        .unwrap_or_else(|| json!({"render_preset":"clear"}));
    let mut background_info = value["background"].as_object().cloned().unwrap_or_default();
    background_info.insert("path".into(), json!(background));
    background_info.insert("width".into(), json!(width));
    background_info.insert("height".into(), json!(height));
    background_info.insert("sha256".into(), json!(digest));
    let fields = json!({"key":key,"name":name,"category":category,"template_type":kind,"background_path":background,
        "background":background_info,"template_path":registration,"screen_points":points,"output_width":w,"output_height":h});
    value
        .as_object_mut()
        .ok_or("模板记录无效")?
        .extend(fields.as_object().ok_or("模板记录无效")?.clone());
    if edit.is_some() {
        crate::workspace::write_json(&registration, &value).map_err(|_| "模板无法保存")?;
    } else {
        let record = serde_json::to_vec_pretty(&value).map_err(|_| "模板记录无效")?;
        write_new(&registration, &record)?;
    }
    template(&root, &key)
}

struct Source {
    file: PathBuf,
    root: PathBuf,
    digest: [u8; 32],
}
struct Group {
    id: String,
    name: String,
    inputs: Vec<Source>,
    keys: Vec<String>,
}
struct Batch {
    groups: Vec<Group>,
    templates: BTreeMap<String, Template>,
    format: ImageFormat,
    fit: Fit,
    width: u32,
    strength: u8,
    variation: media::variation::Level,
}

enum ImageJob {
    Batch(Batch),
    Collage(collage::Job),
    Clean(clean::Job),
    PageVideo(page_video::Job),
    VideoEmbed(video_embed::Job),
    Office(office::Job),
}

fn start(
    backend: &Arc<Backend>,
    root: &Path,
    project: &str,
    input: &Value,
    delivery: Option<ExportTarget>,
) -> Result<Value, String> {
    let _registration = backend
        .rongjing
        .registration
        .lock()
        .map_err(|_| "项目任务状态不可用")?;
    let project_root = project_root(backend, project)?;
    let project_identity = writable_project(backend, project, &project_root)?;
    let (id, submission) = match input.get("submissionId") {
        None => (Uuid::new_v4().to_string(), None),
        Some(value) => {
            let id = value
                .as_str()
                .filter(|id| is_thread_id(id))
                .ok_or("提交编号无效")?;
            let digest = format!("{:x}", Sha256::digest(input.to_string()));
            if let Some(row) = job_if_recorded(backend, &project_root, project, id)? {
                if row["submissionSha256"] != digest {
                    return Err("提交编号已用于不同的合成任务".into());
                }
                return Ok(row);
            }
            (id.to_owned(), Some(digest))
        }
    };
    let format = || match input["format"].as_str() {
        Some("PNG") => Ok(ImageFormat::Png),
        Some("JPEG") => Ok(ImageFormat::Jpeg),
        _ => Err("请选择 PNG 或 JPEG 输出"),
    };
    let (work, total, keys, kind) = match input["kind"].as_str() {
        Some("collage") => {
            let job = collage::Job::load(backend, root, project, &project_root, input, format()?, None)?;
            let total = job.total();
            (ImageJob::Collage(job), total, Vec::new(), Some("collage"))
        }
        Some("office") => {
            let job = office::Job::load(backend, project, &project_root, project_identity, input)?;
            let total = job.total();
            (ImageJob::Office(job), total, Vec::new(), Some("office"))
        }
        Some("dewatermark") => {
            let job=clean::Job::load(backend,project,&project_root,input)?;
            let total=job.total();
            (ImageJob::Clean(job),total,Vec::new(),Some("dewatermark"))
        }
        Some("page-video") => {
            let job=page_video::Job::load(backend,root,project,&project_root,input)?;
            let total=job.total();
            let keys=job.keys();
            (ImageJob::PageVideo(job),total,keys,Some("page-video"))
        }
        Some("video") => {
            let job=video_embed::Job::load(backend,root,project,&project_root,input)?;
            let total=job.total();
            let keys=job.keys();
            (ImageJob::VideoEmbed(job),total,keys,Some("video"))
        }
        None if input["kind"].is_null() => {
            let (batch, total) = load_batch(backend, root, project, &project_root, input, format()?)?;
            let keys = batch.templates.keys().cloned().collect();
            (ImageJob::Batch(batch), total, keys, None)
        }
        _ => return Err("当前融景入口尚不支持该处理类型".into()),
    };
    let mut row = json!({"id":id,"projectId":project,"status":"running","total":total,"completed":0,"results":[]});
    if let Some(kind) = kind {
        row["kind"] = json!(kind);
    }
    if let ImageJob::Office(job) = &work {
        let count = job.legacy_size_only_count();
        if count > 0 {
            row["sourceNotes"] = json!({"legacySizeOnlyCount":count,"message":"旧登记仅存文件大小，本次按当前副本建立快照"});
        }
    }
    if let Some(target) = &delivery {
        row["requestedOutputDirectory"] = json!(target.display_path());
        row["plannedOutputDirectory"] = json!(target.path.join(delivery_name(&id)));
    }
    if let Some(sha) = submission {
        if self_project_changed(backend, project, &project_root, project_identity)? {
            return Err("任务所属项目已变化".into());
        }
        row["submissionSha256"] = sha.into();
        let directory = ensure_directory(&project_root, ".rongjing")
            .and_then(|root| ensure_directory(&root, "job-receipts"))?;
        write_new(
            &directory.join(format!("{id}.json")),
            row.to_string().as_bytes(),
        )?;
    }
    let task = Arc::new(RunningJob {
        project: project.into(),
        row: Mutex::new(row.clone()),
        cancelled: AtomicBool::new(false),
        document_stop: matches!(&work, ImageJob::Office(_)).then(|| Arc::new(Default::default())),
        delivery: Mutex::new(delivery),
        template_keys: keys,
    });
    backend
        .rongjing
        .jobs
        .lock()
        .map_err(|_| "任务状态不可用")?
        .insert(id.clone(), task.clone());
    let backend = Arc::clone(backend);
    let template_root = root.join("backgrounds");
    tokio::task::spawn_blocking(move || {
        match work {
            ImageJob::Office(work) => {
                let result = work.run(&backend, &task, &project_root, project_identity, &id);
                finish_job(&backend, &task, &project_root, project_identity, &id, result);
            }
            other => run(&backend, &task, &project_root, &template_root, other, project_identity, &id),
        }
    });
    Ok(row)
}

pub(super) fn start_notes(
    backend: &Arc<Backend>, project: &str, mut input: serde_json::Map<String, Value>,
) -> Result<Value, String> {
    let delivery = input.remove("outputDirectory").map(|value| {
        let path = value.as_str().filter(|path| path.encode_utf16().count() <= 1500 && !path.chars().any(char::is_control))
            .ok_or("成品保存目录无效")?;
        ExportTarget::open(Path::new(path))
    }).transpose()?;
    input.insert("submissionId".into(), json!(Uuid::new_v4()));
    start(backend, &backend.engine.app_data.join("rongjing"), project, &Value::Object(input), delivery)
}

pub(super) fn select_output(
    backend: &Backend,
    slot: crate::workspace::RongjingOutputSlot,
    path: &Path,
) -> Result<PathBuf, String> {
    let target = ExportTarget::open(path)?;
    backend
        .workspace
        .authorize_rongjing_output(slot, target.display_path(), &target.identity)
        .map_err(|error| error.to_string())?;
    Ok(target.path)
}

fn authorized_output_target(
    workspace: &crate::workspace::Workspace,
    slot: crate::workspace::RongjingOutputSlot,
) -> Result<Option<ExportTarget>, String> {
    let Some((path, identity)) = workspace
        .authorized_rongjing_output(slot)
        .map_err(|error| error.to_string())?
    else {
        return Ok(None);
    };
    let changed = "导出文件夹已移动或替换，请重新选择。";
    let target = ExportTarget::open(&path).map_err(|_| changed)?;
    if target.path != path
        || (target.identity.device, target.identity.inode) != (identity.device, identity.inode)
    {
        return Err(changed.into());
    }
    Ok(Some(target))
}

fn authorized_batch_target(workspace: &crate::workspace::Workspace) -> Result<Option<ExportTarget>, String> {
    authorized_output_target(workspace, crate::workspace::RongjingOutputSlot::Batch)
}

pub(super) fn output_directory(
    backend: &Backend,
    slot: crate::workspace::RongjingOutputSlot,
) -> Result<Option<PathBuf>, String> {
    Ok(authorized_output_target(&backend.workspace, slot)?.map(|target| target.path))
}

#[test]
fn native_rongjing_batch_output_reopens_only_the_authorized_directory() {
    use crate::workspace::{RongjingOutputSlot, Workspace};

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let path = root.join("selected");
    fs::create_dir(&path).unwrap();
    let reopen = || Workspace::new(root.clone(), root.join("projects"));
    let target = ExportTarget::open(&path).unwrap();
    reopen().authorize_rongjing_batch_output(&path, &target.identity).unwrap();
    reopen().remember_rongjing_output_directory(RongjingOutputSlot::Office, &path).unwrap();
    assert_eq!(authorized_batch_target(&reopen()).unwrap().unwrap().path, path);

    fs::rename(&path, root.join("previous")).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(authorized_batch_target(&reopen()).is_err());
    let target = ExportTarget::open(&path).unwrap();
    reopen().authorize_rongjing_batch_output(&path, &target.identity).unwrap();
    assert_eq!(authorized_batch_target(&reopen()).unwrap().unwrap().path, path);

    reopen().remember_rongjing_output_directory(RongjingOutputSlot::Batch, &path).unwrap();
    assert!(authorized_batch_target(&reopen()).unwrap().is_none());
    assert_eq!(reopen().rongjing_output_directory(RongjingOutputSlot::Batch).unwrap(), Some(path));
}

pub(super) fn start_desktop_batch(backend: &Arc<Backend>, project: &str, mut input: Value, directory: &Path) -> Result<Value, String> {
    if !is_thread_id(project) { return Err("融景项目编号无效".into()); }
    if input.to_string().len() > 2 * 1024 * 1024 { return Err("任务参数过大".into()); }
    let fields = input.as_object_mut().ok_or("任务参数无效")?;
    if fields.contains_key("kind") || fields.contains_key("outputDirectory") {
        return Err("批量图片任务参数无效".into());
    }
    let target = authorized_batch_target(&backend.workspace)?
        .filter(|target| target.display_path() == directory)
        .ok_or("请在工作台选择本批导出文件夹。")?;
    if !target.current() { return Err("导出文件夹已移动或替换，请重新选择。".into()); }
    fields.insert("submissionId".into(), json!(Uuid::new_v4()));
    start(backend, &backend.engine.app_data.join("rongjing"), project, &input, Some(target))
}

pub(super) fn start_desktop_operation(
    backend: &Arc<Backend>,
    project: &str,
    mut input: Value,
    slot: crate::workspace::RongjingOutputSlot,
    directory: Option<&Path>,
) -> Result<Value, String> {
    if !is_thread_id(project) {
        return Err("融景项目编号无效".into());
    }
    if input.to_string().len() > 2 * 1024 * 1024 {
        return Err("任务参数过大".into());
    }
    let fields = input.as_object_mut().ok_or("任务参数无效")?;
    if fields.contains_key("outputDirectory") {
        return Err("请通过工作台目录选择器指定保存位置".into());
    }
    let delivery = if let Some(dir) = directory {
        let target = authorized_output_target(&backend.workspace, slot)?
            .filter(|target| target.display_path() == dir)
            .ok_or("请先在工作台选择并确认导出文件夹。")?;
        if !target.current() {
            return Err("导出文件夹已移动或替换，请重新选择。".into());
        }
        Some(target)
    } else {
        None
    };
    fields.insert("submissionId".into(), json!(Uuid::new_v4()));
    start(
        backend,
        &backend.engine.app_data.join("rongjing"),
        project,
        &input,
        delivery,
    )
}

pub(super) fn reveal_output_directory(
    backend: &Backend,
    project: Option<&str>,
    slot: Option<crate::workspace::RongjingOutputSlot>,
    requested: &Path,
) -> Result<(), String> {
    let raw = requested.to_str().ok_or("导出目录路径无效")?;
    if !requested.is_absolute() || raw.len() > 4096 || raw.chars().any(char::is_control) {
        return Err("导出目录路径无效".into());
    }
    let canonical = dunce::canonicalize(requested).map_err(|_| "找不到该导出目录，可能已被移动或删除")?;
    let mut allowed = false;
    if let Some(project_id) = project.filter(|id| is_thread_id(id)) {
        if let Ok(root) = project_root(backend, project_id) {
            if canonical.starts_with(&root) {
                allowed = true;
            }
        }
    }
    if !allowed {
        let slots: Vec<_> = match slot {
            Some(s) => vec![s],
            None => crate::workspace::RongjingOutputSlot::all_output_slots().to_vec(),
        };
        for candidate in slots {
            if let Ok(Some(target)) = authorized_output_target(&backend.workspace, candidate) {
                if target.current() && canonical.starts_with(&target.path) {
                    allowed = true;
                    break;
                }
            }
        }
    }
    if !allowed {
        return Err("只能打开当前项目或已授权的导出文件夹".into());
    }
    open_in_file_manager(&canonical)
}

fn open_in_file_manager(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("/usr/bin/open");
        if path.is_dir() {
            command.arg(path);
        } else {
            command.arg("-R").arg(path);
        }
        command.current_dir("/");
        let status = command.status().map_err(|_| "未能打开访达")?;
        if status.success() {
            Ok(())
        } else {
            Err("未能打开该文件夹".into())
        }
    }
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("explorer.exe");
        if path.is_dir() {
            command.arg(path);
        } else {
            command.arg(format!("/select,{}", path.display()));
        }
        let status = command.status().map_err(|_| "未能打开资源管理器")?;
        if status.success() {
            Ok(())
        } else {
            Err("未能打开该文件夹".into())
        }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = path;
        Err("当前平台不支持打开文件夹".into())
    }
}

fn load_batch(
    backend: &Backend,
    root: &Path,
    project: &str,
    project_root: &Path,
    input: &Value,
    format: ImageFormat,
) -> Result<(Batch, usize), String> {
    let fit = Fit::parse(input["fit"].as_str().unwrap_or_default())?;
    let width = input
        .get("maxWidth")
        .map_or(Some(0), Value::as_u64)
        .filter(|w| matches!(w, 0 | 1920 | 2560 | 3840))
        .ok_or("图片输出宽度无效")? as u32;
    let strength = input["realismStrength"]
        .as_u64()
        .filter(|value| *value <= 100)
        .ok_or("实拍强度无效")?;
    let realism = input["realismEnabled"].as_bool().ok_or("实拍选项无效")?;
    if input.get("outputDirectory").is_some() {
        return Err("先在项目内生成，再用「保存成品」选择目标目录".into());
    }
    let groups = input["groups"]
        .as_array()
        .filter(|groups| (1..=100).contains(&groups.len()))
        .ok_or("请选择图片分组")?;
    let mut batch = Batch {
        groups: Vec::new(),
        templates: BTreeMap::new(),
        format,
        fit,
        width,
        strength: if realism { strength as u8 } else { 0 },
        variation: media::variation::Level::parse(&input["diversify"])?,
    };
    let mut total = 0usize;
    for group in groups {
        let id = group["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("分组标识无效")?
            .to_owned();
        if batch.groups.iter().any(|group| group.id == id) {
            return Err("分组标识重复".into());
        }
        let sources = group["sources"]
            .as_array()
            .filter(|sources| !sources.is_empty())
            .ok_or("每组需要图片")?;
        let selected = group["templateKeys"]
            .as_array()
            .filter(|keys| !keys.is_empty())
            .ok_or("每组需要模板")?;
        let mut keys = Vec::new();
        for key in selected {
            let key = key.as_str().ok_or("模板标识无效")?;
            if !batch.templates.contains_key(key) {
                let template = template(root, key)?;
                decode(&unchanged(
                    &root.join("backgrounds"),
                    &template.background,
                    MAX_PREVIEW,
                    &template.digest,
                )?)?;
                batch.templates.insert(key.into(), template);
            }
            keys.push(key.into());
        }
        let mut inputs = Vec::new();
        for source in sources {
            let (source, bytes) = capture_reference(backend, project, project_root, source)?;
            decode(&bytes)?;
            inputs.push(source);
        }
        total = total
            .checked_add(inputs.len().checked_mul(keys.len()).ok_or("任务数量过大")?)
            .ok_or("任务数量过大")?;
        let raw = group["name"]
            .as_str()
            .unwrap_or("图片批量")
            .trim()
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("图片批量");
        let name = safe_name(
            Path::new(raw)
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or(raw),
        );
        batch.groups.push(Group {
            id,
            name,
            inputs,
            keys,
        });
    }
    Ok((batch, total))
}

fn run(
    backend: &Backend,
    job: &RunningJob,
    project: &Path,
    backgrounds: &Path,
    work: ImageJob,
    project_identity: (u64, u64),
    id: &str,
) {
    let result = (|| -> Result<(), String> {
        let _guard = backend
            .rongjing
            .renderer
            .lock()
            .map_err(|_| "合成任务暂不可用")?;
        verify_output_project(backend, job, project, project_identity)?;
        let visuals = ensure_directory(project, "visuals")?;
        let batch = match work {
            ImageJob::Batch(batch) => batch,
            ImageJob::Collage(work) => {
                return work.run(backend, job, project, &visuals, project_identity, id);
            }
            ImageJob::Clean(work) => {
                return work.run(backend, job, project, &visuals, project_identity, id);
            }
            ImageJob::Office(_) => return Err("资料导图应使用独立转换任务".into()),
            ImageJob::PageVideo(work) => return work.run(backend,job,project,&visuals,backgrounds,project_identity,id),
            ImageJob::VideoEmbed(work) => return work.run(backend,job,project,&visuals,backgrounds,project_identity,id),
        };
        let mut labels = BTreeMap::new();
        for (key, template) in &batch.templates {
            let label = safe_name(template.info["name"].as_str().unwrap_or(key));
            let label = if batch
                .templates
                .values()
                .filter(|other| other.info["name"] == template.info["name"])
                .count()
                > 1
            {
                safe_name(&format!(
                    "{}-{}",
                    template.info["category"].as_str().unwrap_or("未分类"),
                    template.info["name"].as_str().unwrap_or(key)
                ))
            } else {
                label
            };
            let mut candidate = label.clone();
            let mut seq = 2;
            while labels
                .values()
                .any(|previous: &String| previous.to_lowercase() == candidate.to_lowercase())
            {
                candidate = format!("{label}_{seq}");
                seq += 1;
            }
            labels.insert(key, candidate);
        }
        let extension = extension(batch.format)?;
        let mut image_index = 0;
        for group in batch.groups {
            check_running(backend, job)?;
            let output = unique_directory(&visuals, &group.name)?;
            let mut counts = BTreeMap::new();
            for source in group.inputs {
                check_running(backend, job)?;
                let bytes = unchanged(&source.root, &source.file, MAX_INPUT, &source.digest)?;
                let image = decode(&bytes)?;
                for key in &group.keys {
                    check_running(backend, job)?;
                    let template = &batch.templates[key];
                    let bytes = unchanged(
                        backgrounds,
                        &template.background,
                        MAX_PREVIEW,
                        &template.digest,
                    )?;
                    let surface = if template.info["template_type"] == "document_paper" {
                        media::Surface::Paper
                    } else {
                        media::Surface::Screen
                    };
                    let result = media::compose(
                        image.clone(),
                        decode(&bytes)?,
                        template.points,
                        batch.fit,
                        batch.width,
                        template.output,
                        batch.strength,
                        surface,
                    )?;
                    let seed = if batch.variation.enabled() { media::variation::seed(id, image_index) } else { 0 };
                    image_index += 1;
                    let result = batch.variation.render(result, seed);
                    let mut encoded = Cursor::new(Vec::new());
                    if batch.format == ImageFormat::Jpeg {
                        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, batch.variation.jpeg_quality(seed))
                            .encode_image(&result)
                            .map_err(|error| error.to_string())?;
                    } else {
                        result
                            .write_to(&mut encoded, batch.format)
                            .map_err(|error| error.to_string())?;
                    }
                    check_running(backend, job)?;
                    verify_output_project(backend, job, project, project_identity)?;
                    let directory = ensure_directory(&output, &labels[key])?;
                    let count = counts.entry(key).or_insert(0usize);
                    *count += 1;
                    let file = directory.join(format!("{count}.{extension}"));
                    let proof = write_proven_image(&file, encoded.get_ref())?;
                    let relative = file
                        .strip_prefix(project)
                        .map_err(|_| "成品不属于当前项目")?
                        .to_string_lossy()
                        .replace('\\', "/");
                    let mut row = job.row.lock().map_err(|_| "任务状态不可用")?;
                    let results = row["results"].as_array_mut().ok_or("任务状态不可用")?;
                    let index = results.len();
                    results.push(json!({"id":Uuid::new_v4(),"groupId":group.id,"templateKey":key,"artifactId":format!("rongjing::{id}:{index}"),
                        "imagePath":relative,"kind":"image","sourceKey":group.id,"sourceName":group.name,"sourceProof":proof,"publishRel":format!("{}/{count}.{extension}",labels[key]),
                        "previewUrl":format!("/api/projects/{}/rongjing/jobs/{id}/results/{index}",job.project)}));
                    row["completed"] = (index + 1).into();
                }
            }
        }
        Ok(())
    })();
    finish_job(backend,job,project,project_identity,id,result);
}

fn finish_job(
    backend:&Backend,job:&RunningJob,project:&Path,project_identity:(u64,u64),id:&str,result:Result<(),String>,
) {
    let target = job.delivery.lock().map(|mut saved| saved.take()).map_err(|_| "成品保存目录不可核对");
    let delivered = (|| -> Result<(), String> {
        let Some(target) = target? else { return Ok(()); };
        let record = snapshot(job)?;
        let check = || check_running(backend, job);
        if result.is_err() && record["results"].as_array().is_some_and(Vec::is_empty) {
            return Ok(());
        }
        let delivery = copy_job_results(backend, &job.project, project, project_identity, &record, &target, &delivery_name(id), true, &check)?;
        let cleaned = clean_delivered_project_visuals(project, project_identity, &record);
        let mut row = job.row.lock().map_err(|_| "任务状态不可用")?;
        apply_delivery(&mut row, &delivery, cleaned)
    })();
    let result = match (result, delivered) {
        (Ok(()), delivered) => delivered,
        (Err(render), Ok(())) => Err(render),
        (Err(render), Err(delivery)) => Err(format!("{render}。导出时：{delivery}")),
    };
    let Ok(mut row) = job.row.lock() else {
        return;
    };
    row["status"] = if result.is_ok() {
        "completed"
    } else if check_running(backend, job).is_err() {
        "cancelled"
    } else {
        "failed"
    }
    .into();
    if let Err(message) = result {
        row["error"] = message.into();
    }
    row["updatedAt"] = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64)
        .into();
    let save = verify_output_project(backend, job, project, project_identity)
        .and_then(|_| ensure_directory(project, ".rongjing"))
        .and_then(|directory| ensure_directory(&directory, "job-history"))
        .and_then(|directory| {
            write_new(
                &directory.join(format!("{id}.json")),
                row.to_string().as_bytes(),
            )
        });
    if save.is_err() {
        row["status"] = "failed".into();
        row["error"] = "成品保留，任务历史未能保存".into();
    }
}

fn clean_delivered_project_visuals(root: &Path, origin: (u64, u64), record: &Value) -> bool {
    let Ok(project_directory) = Dir::open_ambient_dir(root, ambient_authority()) else {
        return false;
    };
    let Ok(project_identity) = export_dir_id(&project_directory) else {
        return false;
    };
    if (project_identity.device, project_identity.inode) != origin
        || !export_directory_is_current(root, &project_identity)
    {
        return false;
    }
    let visuals_path = root.join("visuals");
    let Ok(visuals) = project_directory.open_dir_nofollow("visuals") else {
        return false;
    };
    let Ok(visuals_identity) = export_dir_id(&visuals) else {
        return false;
    };
    if !export_directory_is_current(&visuals_path, &visuals_identity) {
        return false;
    }
    let Some(results) = record["results"].as_array() else {
        return false;
    };
    let mut dirs_to_prune = std::collections::BTreeSet::<PathBuf>::new();
    let mut all_cleaned = true;
    for item in results {
        if !item["previewUrl"].as_str().is_some_and(|u| !u.is_empty()) {
            continue;
        }
        let Some(rel_str) = item["imagePath"].as_str() else {
            all_cleaned = false;
            continue;
        };
        let Ok(full) = relative_path(root, rel_str) else {
            all_cleaned = false;
            continue;
        };
        let Ok(inside) = full.strip_prefix(&visuals_path) else {
            all_cleaned = false;
            continue;
        };
        let Some(proof) = item
            .get("sourceProof")
            .and_then(|v| serde_json::from_value::<ExportImageProof>(v.clone()).ok())
        else {
            all_cleaned = false;
            continue;
        };
        let Some(file_name) = inside.file_name() else {
            all_cleaned = false;
            continue;
        };
        let Ok(parent) = export_parent(&visuals, inside, false) else {
            continue;
        };
        match open_export_source(&parent, Path::new(file_name)) {
            Ok(file) => {
                if export_file_stamp(&file).ok().as_ref() != Some(&proof.stamp) {
                    all_cleaned = false;
                    continue;
                }
                drop(file);
                if let Err(err) = parent.remove_file(file_name) {
                    if err.kind() != ErrorKind::NotFound {
                        all_cleaned = false;
                        continue;
                    }
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => (),
            Err(_) => {
                all_cleaned = false;
                continue;
            }
        }
        let mut cur = inside.parent();
        while let Some(dir_rel) = cur {
            if dir_rel.as_os_str().is_empty() {
                break;
            }
            dirs_to_prune.insert(dir_rel.to_path_buf());
            cur = dir_rel.parent();
        }
    }
    let mut ordered: Vec<PathBuf> = dirs_to_prune.into_iter().collect();
    ordered.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
    for dir_rel in ordered {
        let Some(leaf) = dir_rel.file_name() else {
            continue;
        };
        if let Ok(parent) = export_parent(&visuals, &dir_rel, false) {
            let _ = parent.remove_dir(leaf);
        }
    }
    all_cleaned
}

fn apply_delivery(row: &mut Value, delivery: &ExportReport, project_cleaned: bool) -> Result<(), String> {
    let results = row["results"].as_array_mut().ok_or("成品结果无法保存")?;
    if results.len() != delivery.files.len() { return Err("导出文件数与任务结果不符".into()); }
    let names = delivery.files.iter().map(|file| {
        let name = file.path.strip_prefix(&delivery.directory).ok().and_then(Path::to_str)
            .map(|name| name.replace('\\', "/")).ok_or("导出相对路径无效")?;
        let proof = serde_json::to_value(&file.proof).map_err(|_| "导出文件身份无法保存")?;
        Ok::<_, &str>((name, proof))
    }).collect::<Result<Vec<_>, _>>()?;
    for (result, (path, proof)) in results.iter_mut().zip(names) {
        result["projectImagePath"] = result["imagePath"].clone();
        result["imagePath"] = json!(path);
        result["previewUrl"] = json!("");
        result["outputProof"] = proof;
    }
    row["outputDirectory"] = json!(delivery.directory);
    row["outputIdentity"] = json!(delivery.identity);
    row["projectVisualsCleaned"] = json!(project_cleaned);
    Ok(())
}

fn check_running(backend: &Backend, job: &RunningJob) -> Result<(), String> {
    if backend.closing.load(Ordering::Acquire) || job.cancelled.load(Ordering::Acquire) {
        return Err("任务已停止".into());
    }
    Ok(())
}

fn project_root(backend: &Backend, id: &str) -> Result<PathBuf, String> {
    let project_index = backend
        .workspace
        .projects()
        .map_err(|error| error.to_string())?;
    let indexed = project_index.into_iter().find(|row| row["id"] == id);
    let row = if let Some(project) = backend
        .workspace
        .registered_rongjing(id)
        .map_err(|error| error.to_string())?
    {
        if indexed
            .as_ref()
            .is_some_and(|row| row["path"] != project["path"])
        {
            return Err("项目编号与融景业务工作区冲突".into());
        }
        project
    } else {
        indexed.ok_or("项目不存在")?
    };
    let path = PathBuf::from(row["path"].as_str().ok_or("项目目录不可用")?);
    if !path.is_absolute()
        || dunce::canonicalize(&path).ok().as_ref() != Some(&path)
        || !path.is_dir()
    {
        return Err("项目目录不可用".into());
    }
    Ok(path)
}

fn writable_project(backend: &Backend, id: &str, project: &Path) -> Result<(u64, u64), String> {
    let root = backend.workspace.project_storage_root();
    let fixed = project == root.join("业务资料/融景")
        && backend
            .workspace
            .registered_rongjing(id)
            .map_err(|error| error.to_string())?
            .is_some_and(|entry| {
                entry["path"]
                    .as_str()
                    .is_some_and(|path| Path::new(path) == project)
            });
    if (!fixed && project.parent() != Some(root))
        || dunce::canonicalize(root).ok().as_deref() != Some(root)
        || dunce::canonicalize(project).ok().as_deref() != Some(project)
    {
        return Err("请在当前工作台登记的项目目录中合成图片".into());
    }
    let file = open_read_only(project).map_err(|_| "项目目录不可用")?;
    let identity = identify(&file).map_err(|_| "项目目录身份不可用")?;
    Ok((identity.device, identity.inode))
}

fn verify_output_project(
    backend: &Backend,
    job: &RunningJob,
    path: &Path,
    original: (u64, u64),
) -> Result<(), String> {
    if self_project_changed(backend, &job.project, path, original)? {
        return Err("任务所属项目已变化".into());
    }
    Ok(())
}

fn self_project_changed(
    backend: &Backend,
    id: &str,
    path: &Path,
    original: (u64, u64),
) -> Result<bool, String> {
    Ok(project_root(backend, id)? != path || writable_project(backend, id, path)? != original)
}

struct ProjectMedia<'a> {
    backend: &'a Backend,
    id: &'a str,
    path: PathBuf,
    identity: (u64, u64),
    directory: Dir,
}

impl<'a> ProjectMedia<'a> {
    fn open(backend: &'a Backend, id: &'a str) -> Result<Self, String> {
        let path = project_root(backend, id)?;
        let identity = writable_project(backend, id, &path)?;
        let directory =
            Dir::open_ambient_dir(&path, ambient_authority()).map_err(|_| "项目目录不可用")?;
        let opened = export_dir_id(&directory)?;
        if (opened.device, opened.inode) != identity {
            return Err("项目目录已变化".into());
        }
        Ok(Self { backend, id, path, identity, directory })
    }

    fn current(&self) -> Result<(), String> {
        if self_project_changed(self.backend, self.id, &self.path, self.identity)? {
            return Err("任务所属项目已变化".into());
        }
        Ok(())
    }

    fn read_background(&self, id: &str) -> Result<(PathBuf, Vec<u8>), String> {
        let (key, suffix) = id.rsplit_once('.').ok_or("背景图编号无效")?;
        if !is_thread_id(key) || !matches!(suffix, "png" | "jpg") {
            return Err("背景图编号无效".into());
        }
        let relative = Path::new(".rongjing/backgrounds").join(id);
        let parent = export_parent(&self.directory, &relative, false)?;
        let parent_id = export_dir_id(&parent)?;
        let path = self.path.join(&relative);
        let bytes = crate::workspace::read_scoped_bytes(&parent, id, MAX_INPUT as u64)
            .map_err(|_| "项目背景图不可读取")?
            .ok_or("当前项目没有此背景图")?;
        self.current()?;
        if !export_directory_is_current(path.parent().ok_or("背景图路径无效")?, &parent_id) {
            return Err("项目背景图目录已变化".into());
        }
        let (format, _) = inspect(&bytes)?;
        if extension(format)? != suffix {
            return Err("背景图格式与原编号不符".into());
        }
        Ok((path, bytes))
    }

    fn write(
        &self,
        relative: &Path,
        bytes: &[u8],
        commit: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        self.current()?;
        let parent = export_parent(&self.directory, relative, true)?;
        let parent_id = export_dir_id(&parent)?;
        let path = self.path.join(relative);
        let directory = path.parent().ok_or("项目图片路径无效")?;
        let name = path.file_name().and_then(|name| name.to_str()).ok_or("项目图片路径无效")?;
        let current = || -> Result<(), String> {
            self.current()?;
            if !export_directory_is_current(directory, &parent_id) {
                return Err("项目图片目录已变化".into());
            }
            Ok(())
        };
        crate::workspace::scoped_fs::write_scoped_new(
            &parent,
            directory,
            name,
            bytes,
            || current().map_err(io::Error::other),
            || commit().map_err(io::Error::other),
        )
        .map_err(|error| format!("项目图片未能保存：{error}"))
    }
}

fn compose_artifact(
    backend: &Backend,
    media_root: &Path,
    project: &str,
    input: &Value,
    stop: &StopToken,
) -> Result<Value, String> {
    let scope = ProjectMedia::open(backend, project)?;
    let key = input["templateKey"].as_str().ok_or("请选择有效模板")?;
    let source = json!({"artifactId":input["artifactId"], "imageIndex":input["imageIndex"]});
    let _renderer = backend
        .rongjing
        .renderer
        .lock()
        .map_err(|_| "合成任务暂不可用")?;
    let check = || -> Result<(), String> {
        if stop.is_requested() {
            return Err("单张合成已取消".into());
        }
        Ok(())
    };
    check()?;
    let (_, bytes) = capture_reference(backend, project, &scope.path, &source)?;
    let template = template(media_root, key)?;
    let background = unchanged(
        &media_root.join("backgrounds"),
        &template.background,
        MAX_PREVIEW,
        &template.digest,
    )?;
    let surface = if template.info["template_type"] == "document_paper" {
        Surface::Paper
    } else {
        Surface::Screen
    };
    let result = media::compose(
        decode(&bytes)?,
        decode(&background)?,
        template.points,
        Fit::Contain,
        0,
        template.output,
        0,
        surface,
    )?;
    let mut encoded = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(result)
        .write_to(&mut encoded, ImageFormat::Png)
        .map_err(|_| "无法生成合成 PNG")?;

    check()?;
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "无法读取成品时间")?
        .as_millis();
    let relative = PathBuf::from(format!("visuals/rongjing-{timestamp}-{}.png", Uuid::new_v4().as_u128()));
    scope.write(&relative, encoded.get_ref(), || stop.commit().map_err(|_| "单张合成已取消".into()))?;
    Ok(json!({"imagePath":scope.path.join(relative),"artifactId":format!("rongjing::{timestamp}")}))
}

fn source_directory(backend: &Backend, project: &str) -> Result<PathBuf, String> {
    let mut root = backend
        .rongjing
        .sources
        .lock()
        .map_err(|_| "图片来源暂不可用")?;
    if root.is_none() {
        *root = Some(tempfile::tempdir().map_err(|error| error.to_string())?);
    }
    let root =
        dunce::canonicalize(root.as_ref().unwrap().path()).map_err(|error| error.to_string())?;
    ensure_directory(&root, project)
}

pub(super) fn presentation_importer(
    backend: Arc<Backend>,
    project: String,
) -> Result<impl FnOnce(PathBuf, Arc<super::document_export::StopToken>) -> Result<Value, String> + Send + 'static, String> {
    use super::document_export::{check_running, StopToken};
    let root = project_root(&backend, &project)?;
    let identity = writable_project(&backend, &project, &root)?;
    // Scope the rendered output to the project and session selected before the dialog.
    let run = move |path, stop: Arc<StopToken>| {
        let check_project = || -> Result<(), String> {
            check_running(&stop)?;
            if backend.closing.load(Ordering::Acquire)
                || self_project_changed(&backend, &project, &root, identity)?
            {
                return Err("原拼图项目已变化，请重新选择。".into());
            }
            Ok(())
        };
        check_project()?;
        super::document_export::with_presentation_pages(
            path,
            collage::MAX_SOURCES as u32,
            &stop,
            |pages, count, name| {
                check_project()?;
                use super::products::{ambient, child, directory_current};
                let path = source_directory(&backend, &project)?;
                let parent = path.parent().ok_or("图片来源暂不可用")?;
                let session = ambient(parent)?;
                directory_current(parent, &session)?;
                let directory = child(&session, &project)?.ok_or("图片来源目录已变化")?;
                directory_current(&path, &directory)?;
                let staged = stage_presentation_pages(directory, pages, count, &stop)?;
                check_project()?;
                directory_current(&path, &staged.directory)?;
                stop.commit()?;
                let files: Vec<_> = staged
                    .finish()
                    .into_iter()
                    .enumerate()
                    .map(|(index, id)| {
                        json!({"sourceId":id,"name":format!("第 {} 页.png", index + 1)})
                    })
                    .collect();
                Ok(json!({"project":project,"group":name,"files":files}))
            },
        )
    };
    Ok(run)
}

fn stage_presentation_pages(
    directory: Dir,
    pages: &Path,
    count: u32,
    stop: &super::document_export::StopToken,
) -> Result<StagedPresentation, String> {
    let mut staged = StagedPresentation {
        directory,
        files: Vec::new(),
    };
    for page in 1..=count {
        super::document_export::check_running(stop)?;
        let bytes = read_file(pages, &pages.join(format!("{page}.png")), MAX_INPUT)?;
        if inspect(&bytes)?.0 != ImageFormat::Png {
            return Err("PPT 页图格式无效".into());
        }
        let id = format!("{}.png", Uuid::new_v4());
        let mut file = staged
            .directory
            .open_with(
                &id,
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .follow(FollowSymlinks::No),
            )
            .map_err(|_| "无法暂存 PPT 页图")?
            .into_std();
        let identity = identify(&file).map_err(|_| "无法核对 PPT 页图")?;
        staged.files.push((id, identity));
        file.write_all(&bytes)
            .map_err(|_| "无法暂存 PPT 页图")?;
    }
    Ok(staged)
}

struct StagedPresentation {
    directory: Dir,
    files: Vec<(String, crate::file_identity::Identity)>,
}

impl StagedPresentation {
    fn finish(mut self) -> Vec<String> {
        // The session TempDir owns the published sources.
        std::mem::take(&mut self.files)
            .into_iter()
            .map(|(name, _)| name)
            .collect()
    }
}

impl Drop for StagedPresentation {
    fn drop(&mut self) {
        for (name, expected) in &self.files {
            let current = self
                .directory
                .open_with(name, OpenOptions::new().read(true).follow(FollowSymlinks::No))
                .and_then(|file| identify(&file.into_std()));
            if current.is_ok_and(|identity| identity == *expected) {
                let _ = self.directory.remove_file(name);
            }
        }
    }
}

#[cfg(test)]
#[test]
fn rongjing_presentation_import_preserves_page_order_and_discards_a_partial_batch() {
    let scratch = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(scratch.path()).unwrap();
    let pages = ensure_directory(&root, "pages").unwrap();
    let destination = ensure_directory(&root, "sources").unwrap();
    for page in 1..=12 {
        image::RgbImage::from_pixel(2, 2, image::Rgb([page, 20, 40]))
            .save(pages.join(format!("{page}.png")))
            .unwrap();
    }
    let open = || super::products::ambient(&destination).unwrap();
    let stop = super::document_export::StopToken::default();
    assert!(stage_presentation_pages(open(), &pages, 13, &stop).is_err());
    assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);
    let pending = stage_presentation_pages(open(), &pages, 12, &stop).unwrap().finish();
    assert_eq!(pending.len(), 12);
    for (index, id) in pending.into_iter().enumerate() {
        let bytes = read_file(&destination, &destination.join(id), MAX_INPUT).unwrap();
        assert_eq!(decode(&bytes).unwrap().get_pixel(0, 0)[0], index as u8 + 1);
    }
    #[cfg(unix)]
    {
        let dir = open();
        let moved = root.join("moved-sources");
        let other = ensure_directory(&root, "another-project").unwrap();
        fs::rename(&destination, &moved).unwrap();
        std::os::unix::fs::symlink(&other, &destination).unwrap();
        let pending = stage_presentation_pages(dir, &pages, 1, &stop).unwrap();
        assert!(super::products::directory_current(&destination, &pending.directory).is_err());
        drop(pending);
        assert_eq!(fs::read_dir(other).unwrap().count(), 0);
        assert_eq!(fs::read_dir(moved).unwrap().count(), 12);
    }
}

fn source_path(
    backend: &Backend,
    project: &str,
    root: &Path,
    id: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let (uuid, extension) = id.rsplit_once('.').ok_or("图片标识无效")?;
    if !is_thread_id(uuid) || !matches!(extension, "png" | "jpg" | "webp" | "bmp" | "tif" | "tiff")
    {
        return Err("图片标识无效".into());
    }
    let session = source_directory(backend, project)?;
    if session.join(id).exists() {
        return Ok((session.join(id), session));
    }
    let previous = root.join(".rongjing/sources");
    Ok((previous.join(id), previous))
}

fn capture_reference(
    backend: &Backend,
    project: &str,
    root: &Path,
    value: &Value,
) -> Result<(Source, Vec<u8>), String> {
    if let Some(id) = value["sourceId"].as_str() {
        if value.get("artifactId").is_some() || value.get("imageIndex").is_some() {
            return Err("请选择一个图片来源".into());
        }
        let (file, directory) = source_path(backend, project, root, id)?;
        let bytes = read_file(&directory, &file, MAX_INPUT)?;
        let digest = Sha256::digest(&bytes).into();
        return Ok((Source { file, root: directory, digest }, bytes));
    }
    if value.get("sourceId").is_some() {
        return Err("请选择一个图片来源".into());
    }
    let artifact = value["artifactId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("请先导入图片或选择当前项目的图片成品")?;
    let index = value["imageIndex"]
        .as_u64()
        .and_then(|index| usize::try_from(index).ok())
        .ok_or("成品图片序号无效")?;
    let directory = Dir::open_ambient_dir(root, ambient_authority())
        .map_err(|_| "成品所属项目不可读取")?;
    let identity = export_dir_id(&directory)?;
    let current = || -> Result<(), String> {
        if project_root(backend, project)? != root || !export_directory_is_current(root, &identity) {
            return Err("成品所属项目已变化".into());
        }
        Ok(())
    };
    current()?;
    let job_result = artifact.strip_prefix("rongjing::").and_then(|id| id.rsplit_once(':'));
    let (source_root, relative, mut file, expected) = if let Some((job, selected)) = job_result {
        if !is_thread_id(job) {
            return Err("融景成品编号无效".into());
        }
        if index != 0 {
            return Err("此融景成品只包含一张图".into());
        }
        let selected = selected.parse::<usize>().map_err(|_| "融景成品编号无效")?;
        let stored = job_if_recorded(backend, root, project, job)?.ok_or("原融景成品不存在")?;
        if !matches!(stored["status"].as_str(), Some("completed" | "cancelled" | "failed")) {
            return Err("请等待原融景任务结束".into());
        }
        let row = stored["results"]
            .get(selected)
            .filter(|row| row["artifactId"] == artifact && (row["kind"].is_null() || row["kind"] == "image"))
            .ok_or("原任务没有此图片成品")?;
        let delivered = !stored["outputDirectory"].is_null();
        let cleaned_in_project = stored["projectVisualsCleaned"] == true;
        if delivered && cleaned_in_project {
            let saved = stored["outputDirectory"].as_str().ok_or("原任务保存目录无效")?;
            let output = ExportTarget::open(Path::new(saved))?;
            if output.path != Path::new(saved) {
                return Err("本批原保存目录已移动或替换".into());
            }
            let expected_dir = serde_json::from_value::<crate::file_identity::Identity>(stored["outputIdentity"].clone())
                .map_err(|_| "原任务没有原交付目录凭据")?;
            if (output.identity.device, output.identity.inode) != (expected_dir.device, expected_dir.inode) {
                return Err("本批原保存目录已移动或替换".into());
            }
            let ext_path = relative_path(&output.path, row["imagePath"].as_str().ok_or("成品路径无效")?)?;
            let ext_rel = ext_path.strip_prefix(&output.path).map_err(|_| "成品超出原保存目录")?.to_owned();
            let folder = export_parent(&output.directory, &ext_rel, false)?;
            let name = ext_rel.file_name().ok_or("成品图片名称无效")?;
            let file = open_export_source(&folder, Path::new(name)).map_err(|_| "原交付成品已移动或不可读取")?;
            let output_proof = serde_json::from_value::<ExportImageProof>(row["outputProof"].clone())
                .map_err(|_| "原交付成品校验信息无效")?;
            (output.path, ext_rel, file, Some(output_proof))
        } else {
            let source = if delivered { &row["projectImagePath"] } else { &row["imagePath"] };
            let expected = row
                .get("sourceProof")
                .map(|proof| serde_json::from_value::<ExportImageProof>(proof.clone()))
                .transpose()
                .map_err(|_| "融景成品来源校验信息无效")?;
            if delivered && expected.is_none() {
                return Err("此交付没有可用的项目内图片".into());
            }
            let image = relative_path(root, source.as_str().ok_or("原任务没有可用的项目内图片")?)?;
            let relative = image.strip_prefix(root).map_err(|_| "成品超出当前项目")?.to_owned();
            let inside = relative.strip_prefix("visuals").map_err(|_| "成品超出项目图片目录")?;
            let visuals = directory
                .open_dir_nofollow("visuals")
                .map_err(|_| "项目成品目录不可读取")?;
            let parent = export_parent(&visuals, inside, false)?;
            let name = inside.file_name().ok_or("成品图片名称无效")?;
            let file = open_export_source(&parent, Path::new(name)).map_err(|_| "原融景图片不可读取")?;
            (root.to_owned(), relative, file, expected)
        }
    } else {
        let (relative, file) = crate::workspace::scoped_fs::publishing_image(&directory, artifact, index)
            .map_err(|_| "请选择当前项目的图片成品")?;
        (root.to_owned(), relative, file, None)
    };
    let stamp = export_file_stamp(&file)?;
    if !(1..=MAX_INPUT as u64).contains(&stamp.1) {
        return Err("请选择 20 MB 以内的成品图片".into());
    }
    let mut bytes = Vec::with_capacity(stamp.1 as usize);
    if let Some(proof) = &expected {
        verify_export_bytes(file, proof, &mut bytes)?;
    } else {
        (&mut file)
            .take(MAX_INPUT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "成品图片不可读取")?;
        if bytes.len() as u64 != stamp.1 || export_file_stamp(&file)? != stamp {
            return Err("读取期间成品图片已变化".into());
        }
    }
    current()?;
    let source = Source {
        file: source_root.join(relative),
        root: source_root,
        digest: Sha256::digest(&bytes).into(),
    };
    Ok((source, bytes))
}

fn active(backend: &Backend, project: &str, id: &str) -> Result<Option<Arc<RunningJob>>, String> {
    let tasks = backend.rongjing.jobs.lock().map_err(|_| "任务状态不可用")?;
    match tasks.get(id) {
        Some(task) if task.project == project => Ok(Some(task.clone())),
        Some(_) => Err("任务不属于当前项目".into()),
        None => Ok(None),
    }
}

fn snapshot(task: &RunningJob) -> Result<Value, String> {
    task.row
        .lock()
        .map(|row| row.clone())
        .map_err(|_| "任务状态不可用".into())
}

fn job(backend: &Backend, root: &Path, project: &str, id: &str) -> Result<Value, String> {
    let _guard = backend
        .rongjing
        .registration
        .lock()
        .map_err(|_| "项目任务状态不可用")?;
    job_if_recorded(backend, root, project, id)?.ok_or_else(|| "任务不存在".into())
}

fn job_if_recorded(
    backend: &Backend,
    root: &Path,
    project: &str,
    id: &str,
) -> Result<Option<Value>, String> {
    if let Some(task) = active(backend, project, id)? {
        return snapshot(&task).map(Some);
    }
    let history = root
        .join(".rongjing/job-history")
        .join(format!("{id}.json"));
    match fs::symlink_metadata(history) {
        Ok(_) => stored_job(root, project, id).map(Some),
        Err(error) if error.kind() == ErrorKind::NotFound => read_receipt(root, project, id),
        Err(_) => Err("任务记录无法读取".into()),
    }
}

fn read_receipt(root: &Path, project: &str, id: &str) -> Result<Option<Value>, String> {
    let directory = root.join(".rongjing/job-receipts");
    let path = directory.join(format!("{id}.json"));
    match fs::symlink_metadata(&path) {
        Ok(_) => (),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("任务回执无法读取".into()),
    }
    let mut row: Value =
        serde_json::from_slice(&read_file(&directory, &path, 8192)?).map_err(|_| "任务回执损坏")?;
    if row["id"] != id
        || row["projectId"] != project
        || !row["submissionSha256"].is_string()
        || row["results"] != json!([])
    {
        return Err("任务回执损坏".into());
    }
    row["status"] = "failed".into();
    row["error"] = "任务上次提交后未保存终态，请先查看成品目录。".into();
    Ok(Some(row))
}

fn stored_job(root: &Path, project: &str, id: &str) -> Result<Value, String> {
    let directory = root.join(".rongjing/job-history");
    let bytes = read_file(
        &directory,
        &directory.join(format!("{id}.json")),
        16 * 1024 * 1024,
    )?;
    let mut row: Value = serde_json::from_slice(&bytes).map_err(|_| "任务记录损坏")?;
    if row["id"] != id
        || row["projectId"] != project
        || !matches!(
            row["status"].as_str(),
            Some("completed" | "cancelled" | "failed")
        )
    {
        return Err("任务记录归属不符".into());
    }
    let external = !row["outputDirectory"].is_null();
    if external
        && !row["outputDirectory"]
            .as_str()
            .is_some_and(|path| Path::new(path).is_absolute())
    {
        return Err("历史保存目录无效".into());
    }
    for (index, result) in row["results"]
        .as_array_mut()
        .ok_or("任务结果损坏")?
        .iter_mut()
        .enumerate()
    {
        if !result.is_object() {
            return Err("任务结果损坏".into());
        }
        let preview = !external;
        if !external {
            let path = relative_path(root, result["imagePath"].as_str().ok_or("任务结果损坏")?)?;
            scoped_path(&root.join("visuals"), &path)?;
            let extension = path
                .extension()
                .and_then(|extension| extension.to_str())
                .ok_or("任务结果格式无效")?
                .to_ascii_lowercase();
            match extension.as_str() {
                "png" | "jpg" | "jpeg" => (),
                "mp4" => result["kind"] = json!("video"),
                _ => return Err("任务结果格式无效".into()),
            }
        }
        result["previewUrl"] = if !preview {
            String::new()
        } else {
            format!("/api/projects/{project}/rongjing/jobs/{id}/results/{index}")
        }
        .into();
    }
    Ok(row)
}

struct ExportTarget {
    supplied: PathBuf,
    path: PathBuf,
    directory: Dir,
    identity: crate::file_identity::Identity,
}

impl ExportTarget {
    fn open(supplied: &Path) -> Result<Self, String> {
        if !supplied.is_absolute() { return Err("请选择成品保存目录的绝对路径".into()); }
        let path = dunce::canonicalize(supplied).map_err(|_| "选择的目录不可用")?;
        if path.to_str().is_none() { return Err("保存目录名称无法显示".into()); }
        let observed = open_read_only(&path).and_then(|file| identify(&file)).map_err(|_| "选择的目录不可用")?;
        let directory = Dir::open_ambient_dir(&path, ambient_authority()).map_err(|_| "选择的目录不可用")?;
        let identity = export_dir_id(&directory)?;
        let target = Self { supplied: supplied.into(), path, directory, identity };
        if (observed.device, observed.inode) != (target.identity.device, target.identity.inode) || !target.current() {
            return Err("保存目录已变化".into());
        }
        Ok(target)
    }

    fn current(&self) -> bool {
        dunce::canonicalize(&self.supplied).ok().as_deref() == Some(self.path.as_path())
            && export_directory_is_current(&self.path, &self.identity)
    }

    fn display_path(&self) -> &Path { &self.path }
}

fn delivery_name(id: &str) -> String { format!("融景成品-{id}") }

struct ExportedFile { path: PathBuf, proof: ExportImageProof }
struct ExportReport { directory: PathBuf, identity: crate::file_identity::Identity, files: Vec<ExportedFile> }

impl ExportReport {
    fn view(self) -> Value {
        let files = self.files.into_iter().map(|file| file.path).collect::<Vec<_>>();
        json!({"directory":self.directory,"count":files.len(),"files":files})
    }
}

pub(super) fn export(
    backend: &Backend,
    project: &str,
    id: &str,
    directory: &Path,
) -> Result<Value, String> {
    if !is_thread_id(project) || !is_thread_id(id) {
        return Err("融景任务编号无效".into());
    }
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台即将关闭".into());
    }
    let root = project_root(backend, project)?;
    let project_identity = open_read_only(&root).and_then(|file| identify(&file)).map_err(|_| "无法核对原项目目录")?;
    let record = job(backend, &root, project, id)?;
    if !matches!(record["status"].as_str(), Some("completed" | "cancelled" | "failed")) {
        return Err("请等待合成任务结束".into());
    }
    let target = ExportTarget::open(directory)?;
    if let Some(saved) = record["outputDirectory"].as_str() {
        return existing_delivery(&record, Path::new(saved), &target).map(ExportReport::view);
    }
    let current = || {
        if backend.closing.load(Ordering::Acquire) { Err("工作台即将关闭，导出已停止".into()) } else { Ok(()) }
    };
    let name = delivery_name(&Uuid::new_v4().simple().to_string());
    copy_job_results(backend, project, &root, (project_identity.device, project_identity.inode), &record, &target, &name, false, &current)
        .map(ExportReport::view)
}

fn existing_delivery(record: &Value, saved: &Path, target: &ExportTarget) -> Result<ExportReport, String> {
    if target.path != saved && (record["requestedOutputDirectory"].as_str().map(Path::new) != Some(target.path.as_path())
        || saved.parent() != Some(target.path.as_path()))
    {
        return Err("请从本批原保存目录使用成品".into());
    }
    let output = ExportTarget::open(saved)?;
    if output.path != saved { return Err("本批原保存目录已移动或替换".into()); }
    let expected = serde_json::from_value::<crate::file_identity::Identity>(record["outputIdentity"].clone())
        .map_err(|_| "旧任务没有原交付凭据，请在历史保存目录查看成品")?;
    if (output.identity.device, output.identity.inode) != (expected.device, expected.inode) {
        return Err("本批原保存目录已移动或替换".into());
    }
    let mut files = Vec::new();
    for result in record["results"].as_array().ok_or("任务结果损坏")? {
        let path = relative_path(&output.path, result["imagePath"].as_str().ok_or("成品路径无效")?)?;
        let relative = path.strip_prefix(&output.path).map_err(|_| "成品路径无效")?;
        let folder = export_parent(&output.directory, relative, false)?;
        let file = open_export_source(&folder, Path::new(relative.file_name().ok_or("成品路径无效")?))
            .map_err(|_| "本批成品已移动或不可读取")?;
        let proof = serde_json::from_value::<ExportImageProof>(result["outputProof"].clone())
            .map_err(|_| "旧任务没有原成品凭据，请在历史保存目录查看成品")?;
        let limit = if result["kind"] == "video" { music::MAX_UPLOAD } else { MAX_PREVIEW as u64 };
        verify_export_bytes_with_limit(file, &proof, limit, io::sink())?;
        files.push(ExportedFile { path, proof });
    }
    if files.is_empty() || !target.current() || !output.current() { return Err("成品或保存目录已变化".into()); }
    Ok(ExportReport { directory: output.path, identity: output.identity, files })
}

fn copy_job_results(
    backend: &Backend, project: &str, root: &Path, origin: (u64, u64), record: &Value,
    target: &ExportTarget, name: &str, automatic: bool, current: &impl Fn() -> Result<(), String>,
) -> Result<ExportReport, String> {
    current()?;
    let visuals = root.join("visuals");
    let project_directory = Dir::open_ambient_dir(&root, ambient_authority())
        .map_err(|_| "无法打开原项目目录")?;
    let project_identity = export_dir_id(&project_directory)?;
    if (project_identity.device, project_identity.inode) != origin
        || project_root(backend, project)? != root || !export_directory_is_current(root, &project_identity)
    {
        return Err("成品所属项目已变化".into());
    }
    let mut images = Vec::new();
    for result in record["results"].as_array().ok_or("任务结果损坏")? {
        if !result["previewUrl"]
            .as_str()
            .is_some_and(|url| !url.is_empty())
        {
            continue;
        }
        let source = relative_path(&root, result["imagePath"].as_str().ok_or("成品路径无效")?)?;
        let relative = source.strip_prefix(&visuals).map_err(|_| "成品不属于当前项目")?.to_owned();
        let proof = result.get("sourceProof").map(|value| serde_json::from_value::<ExportImageProof>(value.clone()))
            .transpose().map_err(|_| "成品来源凭据无效")?;
        let is_video = result["kind"] == "video";
        if automatic && !is_video && proof.is_none() { return Err("本次制作品缺少来源凭据，已保留项目成品".into()); }
        images.push((relative, proof, is_video));
    }
    if images.is_empty() {
        return Err("此任务没有可导出的成品".into());
    }
    let source = project_directory.open_dir_nofollow("visuals").map_err(|_| "无法打开项目成品目录")?;
    let source_identity = export_dir_id(&source)?;
    if !target.current() {
        return Err("保存目录已变化".into());
    }
    if !target.directory.symlink_metadata(name).is_err_and(|error| error.kind() == ErrorKind::NotFound) {
        return Err("本次成品目录已存在或无法核对，请查原任务".into());
    }
    let staging = format!(".workbench-export-{}", Uuid::new_v4().simple());
    let mut builder = cap_std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    target.directory
        .create_dir_with(&staging, &builder)
        .map_err(|_| "无法在所选目录建立本次导出暂存")?;
    let destination = target.directory
        .open_dir_nofollow(&staging)
        .map_err(|_| "保存目录已变化")?;
    let staged_identity = destination
        .try_clone()
        .and_then(|dir| identify(&dir.into_std_file()))
        .map_err(|_| "保存目录已变化")?;
    let path = target.path.join(name);
    let staged_path = target.path.join(&staging);
    let verify = || {
        export_directory_is_current(root, &project_identity)
            && export_directory_is_current(&visuals, &source_identity)
            && target.current()
            && export_directory_is_current(&staged_path, &staged_identity)
    };
    let result = (|| -> Result<Vec<ExportedFile>, String> {
        let mut copies = Vec::with_capacity(images.len());
        for (relative, source_proof, is_video) in &images {
            current()?;
            if !verify() {
                return Err("项目或保存目录已变化".into());
            }
            let output = export_parent(&destination, relative, true)?;
            let parent = export_dir_id(&output)?;
            let name = relative.file_name().ok_or("成品保存路径无效")?;
            let written = if *is_video {
                if let Some(expected) = source_proof {
                    let stamp = copy_verified_export_video(&source, relative, &output, name, expected)?;
                    ExportImageProof { stamp, digest: expected.digest }
                } else {
                    copy_export_video(&source, relative, &output, name)?
                }
            } else if let Some(expected) = source_proof {
                let stamp = copy_verified_export_image(&source, relative, &output, name, expected)?;
                ExportImageProof { stamp, digest: expected.digest }
            } else {
                copy_export_image(&source, relative, &output, name)?
            };
            copies.push((relative, parent, written, *is_video));
        }
        let mut read = OpenOptions::new();
        read.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            read.custom_flags(libc::O_NONBLOCK);
        }
        for (relative, original_parent, written, is_video) in &copies {
            let parent = export_parent(&destination, relative, false)?;
            let name = relative.file_name().ok_or("成品保存路径无效")?;
            let file = parent.open_with(name, &read)
                .map_err(|_| "本次导出的成品已变化")?.into_std();
            let actual = export_dir_id(&parent)?;
            if (actual.device, actual.inode) != (original_parent.device, original_parent.inode) {
                return Err("本次导出的成品已变化".into());
            }
            let limit = if *is_video { music::MAX_UPLOAD } else { MAX_PREVIEW as u64 };
            verify_export_bytes_with_limit(file, written, limit, io::sink())?;
        }
        current()?;
        if project_root(backend, project)? != root || !verify() {
            return Err("项目或保存目录已变化".into());
        }
        Ok(copies.into_iter().map(|(relative, _, proof, _)| ExportedFile { path: path.join(relative), proof }).collect())
    })();
    let context = |message: String| format!("{message}。请核对本次导出位置 {} 或 {}", path.display(), staged_path.display());
    let files = result.map_err(context)?;
    current().map_err(context)?;
    if !verify() { return Err(context("项目或保存目录已变化".into())); }
    publish_export_stage(&target.directory, &staging, name, &staged_identity).map_err(context)?;
    if !target.current() || !export_directory_is_current(&path, &staged_identity) {
        return Err(context("本次导出目录移交结果未确认".into()));
    }
    Ok(ExportReport { directory: path, identity: staged_identity, files })
}

#[cfg(target_os = "macos")]
fn rename_export_dir_fallback(parent: &Dir, staging: &str, final_name: &str) -> io::Result<()> {
    use std::{
        ffi::{CString, OsStr},
        os::{fd::AsRawFd, unix::ffi::OsStrExt},
    };
    match parent.symlink_metadata(final_name) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Ok(_) => return Err(io::Error::from(ErrorKind::AlreadyExists)),
        Err(error) => return Err(error),
    }
    let from = CString::new(OsStr::new(staging).as_bytes())?;
    let to = CString::new(OsStr::new(final_name).as_bytes())?;
    let fd = parent.as_raw_fd();
    let code = unsafe { libc::renameat(fd, from.as_ptr(), fd, to.as_ptr()) };
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "macos")]
fn publish_export_stage_macos(parent: &Dir, staging: &str, final_name: &str) -> io::Result<()> {
    use std::ffi::OsStr;
    match crate::file_identity::rename_relative_noclobber_to(
        parent,
        parent,
        OsStr::new(staging),
        OsStr::new(final_name),
    ) {
        Ok(()) => Ok(()),
        // ExFAT 等非 APFS 外置卷不支持 renameatx_np(RENAME_EXCL) 并返回 ENOTSUP(45)；
        // 仅在此错误码下核验目标名不存在后，用父目录 fd 锚定 renameat 完成移交。
        Err(error) if error.raw_os_error() == Some(libc::ENOTSUP) => {
            rename_export_dir_fallback(parent, staging, final_name)
        }
        Err(error) => Err(error),
    }
}

fn publish_export_stage(
    parent: &Dir, staging: &str, final_name: &str, identity: &crate::file_identity::Identity,
) -> Result<(), String> {
    let reopened = parent.open_dir_nofollow(staging).map_err(|_| "本次导出暂存目录已变化")?;
    let observed = export_dir_id(&reopened)?;
    if (observed.device, observed.inode) != (identity.device, identity.inode) {
        return Err("本次导出暂存目录已变化".into());
    }
    #[cfg(target_os = "macos")]
    let moved = publish_export_stage_macos(parent, staging, final_name);
    #[cfg(windows)]
    let moved = {
        use std::ffi::OsStr;
        use cap_std::fs::OpenOptionsExt;
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No).custom_flags(0x0200_0000).access_mode(0x8000_0000 | 0x0001_0000);
        let handle = parent.open_with(staging, &options).map_err(|_| "本次导出暂存目录已变化")?.into_std();
        if identify(&handle).ok().is_none_or(|opened| (opened.device, opened.inode) != (identity.device, identity.inode)) {
            return Err("本次导出暂存目录已变化".into());
        }
        crate::file_identity::rename_open_noclobber(&handle, parent, OsStr::new(final_name))
    };
    moved.map_err(|_| "无法无覆盖地交付到指定目录".into())
}

#[cfg(test)]
#[test]
fn rongjing_delivery_preserves_existing_destination_and_detects_replaced_parent() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let chosen = path.join("chosen");
    fs::create_dir(&chosen).unwrap();
    let target = ExportTarget::open(&chosen).unwrap();
    target.directory.create_dir("stage").unwrap();
    target.directory.create_dir("final").unwrap();
    fs::write(chosen.join("final/untouched.txt"), "already present").unwrap();
    let stage = target.directory.open_dir_nofollow("stage").unwrap();
    let identity = export_dir_id(&stage).unwrap();
    assert!(publish_export_stage(&target.directory, "stage", "final", &identity).is_err());
    assert_eq!(fs::read_to_string(chosen.join("final/untouched.txt")).unwrap(), "already present");
    #[cfg(target_os = "macos")]
    {
        // 验证 ExFAT ENOTSUP 回退路径在目标已存在时仍严格拒绝覆盖，目标不存在时可安全移交
        let err = rename_export_dir_fallback(&target.directory, "stage", "final").unwrap_err();
        assert_eq!(err.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(chosen.join("final/untouched.txt")).unwrap(), "already present");
        target.directory.create_dir("stage-fallback").unwrap();
        fs::write(chosen.join("stage-fallback/item.txt"), "ok").unwrap();
        rename_export_dir_fallback(&target.directory, "stage-fallback", "final-fallback").unwrap();
        assert_eq!(fs::read_to_string(chosen.join("final-fallback/item.txt")).unwrap(), "ok");
        assert!(!chosen.join("stage-fallback").exists());
    }
    fs::rename(&chosen, path.join("moved")).unwrap();
    fs::create_dir(&chosen).unwrap();
    assert!(!target.current());

    // Verify clean_delivered_project_visuals removes internal visuals copy & empty batch dirs only when stamp matches
    let proj = path.join("proj");
    fs::create_dir_all(proj.join("visuals/batch-1/tpl-a")).unwrap();
    let img_path = proj.join("visuals/batch-1/tpl-a/1.jpg");
    fs::write(&img_path, b"verified-bytes").unwrap();
    let proj_id = identify(&fs::File::open(&proj).unwrap()).unwrap();
    let stamp = export_file_stamp(&fs::File::open(&img_path).unwrap()).unwrap();
    let proof = ExportImageProof { stamp, digest: [7u8; 32] };
    let record = json!({
        "results": [{
            "imagePath": "visuals/batch-1/tpl-a/1.jpg",
            "previewUrl": "/api/projects/p1/rongjing/jobs/j1/results/0",
            "sourceProof": proof
        }]
    });
    assert!(clean_delivered_project_visuals(&proj, (proj_id.device, proj_id.inode), &record));
    assert!(!img_path.exists());
    assert!(!proj.join("visuals/batch-1").exists());
    assert!(proj.join("visuals").is_dir());
}

fn export_dir_id(directory: &Dir) -> Result<crate::file_identity::Identity, String> {
    directory.try_clone().and_then(|dir| identify(&dir.into_std_file())).map_err(|_| "导出目录身份不可读取".into())
}

fn export_parent(directory: &Dir, relative: &Path, create: bool) -> Result<Dir, String> {
    let mut output = directory.try_clone().map_err(|_| "成品目录无法读取")?;
    for segment in relative.parent().ok_or("成品保存路径无效")? {
        if create {
            match output.create_dir(segment) {
                Ok(()) => (),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
                Err(_) => return Err("无法建立成品目录".into()),
            }
        }
        output = output.open_dir_nofollow(segment).map_err(|_| "成品目录位置已变化")?;
    }
    Ok(output)
}

type ExportFileStamp = (crate::file_identity::Identity, u64, std::time::SystemTime);

#[derive(Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub(in crate::backend) struct ExportImageProof {
    pub(in crate::backend) stamp: ExportFileStamp,
    digest: [u8; 32],
}

fn export_file_stamp(file: &fs::File) -> Result<ExportFileStamp, String> {
    let identity = identify(file).map_err(|_| "导出文件身份不可读取")?;
    let details = file.metadata().map_err(|_| "导出文件不可读取")?;
    if !details.is_file() || identity.links != 1 {
        return Err("导出文件不再是工作台写入的普通文件".into());
    }
    Ok((identity, details.len(), details.modified().map_err(|_| "导出文件版本不可读取")?))
}

pub(super) use crate::file_identity::export_directory_is_current;

fn open_export_source(root: &Dir, input: &Path) -> io::Result<fs::File> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    root.open_with(input, &options).map(|file| file.into_std())
}

pub(super) fn copy_export_image(
    root: &Dir,
    input: &Path,
    output: &Dir,
    name: &std::ffi::OsStr,
) -> Result<ExportImageProof, String> {
    let open = || open_export_source(root, input);
    let mut source = open().map_err(|_| "成品无法读取")?;
    let metadata = source.metadata().map_err(|_| "成品无法读取")?;
    let identity = identify(&source).map_err(|_| "成品身份无法核对")?;
    if !metadata.is_file() || identity.links != 1 || metadata.len() > MAX_PREVIEW as u64 {
        return Err("成品类型或大小无效".into());
    }
    let reader = ImageReader::new(BufReader::new(&mut source))
        .with_guessed_format()
        .map_err(|_| "成品格式无法读取")?;
    if !matches!(reader.format(), Some(ImageFormat::Png | ImageFormat::Jpeg)) {
        return Err("请导出 PNG 或 JPEG 成品".into());
    }
    let (width, height) = reader.into_dimensions().map_err(|_| "成品尺寸无法读取")?;
    media::check_image_size(width, height)?;
    source
        .seek(SeekFrom::Start(0))
        .map_err(|_| "成品无法读取")?;
    let mut destination = output
        .open_with(name, OpenOptions::new().write(true).create_new(true))
        .map_err(|_| "成品无法保存")?;
    let (copied, digest) = super::document_export::copy_with_digest(
        (&mut source).take(MAX_PREVIEW as u64 + 1), &mut destination,
    )
    .map_err(|_| "成品复制失败")?;
    let current = open().map_err(|_| "导出期间成品发生变化")?;
    if copied != metadata.len()
        || identify(&current).ok().as_ref() != Some(&identity)
        || current.metadata().and_then(|file| file.modified()).ok() != metadata.modified().ok()
    {
        return Err("导出期间成品发生变化".into());
    }
    destination.sync_all().map_err(|_| "成品无法保存")?;
    let written = export_file_stamp(&destination.into_std())?;
    if written.1 != copied {
        return Err("导出期间保存的图片字节数已变化".into());
    }
    Ok(ExportImageProof { stamp: written, digest })
}

fn copy_export_video(
    root: &Dir,
    input: &Path,
    output: &Dir,
    name: &std::ffi::OsStr,
) -> Result<ExportImageProof, String> {
    if !input.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("mp4")) {
        return Err("请导出 MP4 视频成品".into());
    }
    let open = || open_export_source(root, input);
    let mut source = open().map_err(|_| "视频成品无法读取")?;
    let metadata = source.metadata().map_err(|_| "视频成品无法读取")?;
    let identity = identify(&source).map_err(|_| "视频成品身份无法核对")?;
    if !metadata.is_file() || identity.links != 1 || metadata.len() < 12 || metadata.len() > music::MAX_UPLOAD {
        return Err("视频成品类型或大小无效".into());
    }
    let mut head = [0u8; 12];
    source.read_exact(&mut head).map_err(|_| "视频成品格式无法读取")?;
    if &head[4..8] != b"ftyp" {
        return Err("请导出有效 MP4 视频成品".into());
    }
    source.seek(SeekFrom::Start(0)).map_err(|_| "视频成品无法读取")?;
    let mut destination = output
        .open_with(name, OpenOptions::new().write(true).create_new(true))
        .map_err(|_| "视频成品无法保存")?;
    let (copied, digest) = super::document_export::copy_with_digest(
        (&mut source).take(music::MAX_UPLOAD + 1), &mut destination,
    )
    .map_err(|_| "视频成品复制失败")?;
    let current = open().map_err(|_| "导出期间视频成品发生变化")?;
    if copied != metadata.len()
        || identify(&current).ok().as_ref() != Some(&identity)
        || current.metadata().and_then(|file| file.modified()).ok() != metadata.modified().ok()
    {
        return Err("导出期间视频成品发生变化".into());
    }
    destination.sync_all().map_err(|_| "视频成品无法保存")?;
    let written = export_file_stamp(&destination.into_std())?;
    if written.1 != copied {
        return Err("导出期间保存的视频字节数已变化".into());
    }
    Ok(ExportImageProof { stamp: written, digest })
}

pub(super) fn prove_video_file(file: &Path) -> Result<ExportImageProof, String> {
    let mut source = open_read_only(file).map_err(|_| "视频成品无法核对")?;
    let metadata = source.metadata().map_err(|_| "视频成品无法核对")?;
    let identity = identify(&source).map_err(|_| "视频成品身份无法核对")?;
    if !metadata.is_file() || identity.links != 1 || metadata.len() < 12 || metadata.len() > music::MAX_UPLOAD {
        return Err("视频成品类型或大小无效".into());
    }
    let mut head = [0u8; 12];
    source.read_exact(&mut head).map_err(|_| "视频成品格式无法核对")?;
    if &head[4..8] != b"ftyp" {
        return Err("请保存有效 MP4 视频成品".into());
    }
    source.seek(SeekFrom::Start(0)).map_err(|_| "视频成品无法核对")?;
    let stamp = export_file_stamp(&source)?;
    let (copied, digest) = super::document_export::copy_with_digest(
        (&mut source).take(music::MAX_UPLOAD + 1),
        io::sink(),
    )
    .map_err(|_| "视频成品摘要无法计算")?;
    if copied != stamp.1 || export_file_stamp(&source)? != stamp {
        return Err("视频成品在核对期间发生变化".into());
    }
    Ok(ExportImageProof { stamp, digest })
}

fn copy_verified_export_video(
    root: &Dir, input: &Path, output: &Dir, name: &std::ffi::OsStr, expected: &ExportImageProof,
) -> Result<ExportFileStamp, String> {
    if !input.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("mp4")) {
        return Err("请导出 MP4 视频成品".into());
    }
    let mut source = open_export_source(root, input).map_err(|_| "视频成品无法读取")?;
    let mut head = [0u8; 12];
    source.read_exact(&mut head).map_err(|_| "视频成品格式无法读取")?;
    if &head[4..8] != b"ftyp" {
        return Err("请导出有效 MP4 视频成品".into());
    }
    source.seek(SeekFrom::Start(0)).map_err(|_| "视频成品无法读取")?;
    let mut destination = output
        .open_with(name, OpenOptions::new().write(true).create_new(true))
        .map_err(|_| "视频成品无法保存")?;
    verify_export_bytes_with_limit(source, expected, music::MAX_UPLOAD, &mut destination)?;
    destination.sync_all().map_err(|_| "视频成品保存未确认")?;
    let stamp = export_file_stamp(&destination.into_std())?;
    if stamp.1 != expected.stamp.1 {
        return Err("视频成品保存长度不符".into());
    }
    Ok(stamp)
}

pub(super) fn copy_verified_export_image(
    root: &Dir, input: &Path, output: &Dir, name: &std::ffi::OsStr, expected: &ExportImageProof,
) -> Result<ExportFileStamp, String> {
    let source = open_export_source(root, input).map_err(|_| "本次转换页图不可读取")?;
    let mut snapshot = tempfile::tempfile().map_err(|_| "无法暂存已转换页图")?;
    verify_export_bytes(source, expected, &mut snapshot)?;
    snapshot.rewind().map_err(|_| "无法读取已转换页图")?;
    let mut file = output.open_with(name, OpenOptions::new().write(true).create_new(true))
        .map_err(|_| "本次转换页图无法写入项目")?;
    let copied = io::copy(&mut snapshot, &mut file).map_err(|_| "本次转换页图写入失败")?;
    file.sync_all().map_err(|_| "本次转换页图保存未确认")?;
    let stamp = export_file_stamp(&file.into_std())?;
    if copied != expected.stamp.1 || stamp.1 != copied { return Err("本次转换页图保存长度不符".into()); }
    Ok(stamp)
}

fn verify_export_bytes(source: fs::File, expected: &ExportImageProof, output: impl Write) -> Result<(), String> {
    verify_export_bytes_with_limit(source, expected, MAX_PREVIEW as u64, output)
}

fn verify_export_bytes_with_limit(
    mut source: fs::File,
    expected: &ExportImageProof,
    limit: u64,
    output: impl Write,
) -> Result<(), String> {
    if expected.stamp.1 > limit || export_file_stamp(&source)? != expected.stamp {
        return Err("本批成品文件身份已变化".into());
    }
    let (bytes, digest) = super::document_export::copy_with_digest((&mut source).take(expected.stamp.1 + 1), output)
        .map_err(|_| "无法核对本批成品文件")?;
    if bytes != expected.stamp.1 || digest != expected.digest || export_file_stamp(&source)? != expected.stamp {
        return Err("本批成品文件内容已变化".into());
    }
    Ok(())
}

fn history(backend: &Backend, root: &Path, project: &str) -> Result<Value, String> {
    let _guard = backend
        .rongjing
        .registration
        .lock()
        .map_err(|_| "项目任务状态不可用")?;
    let directory = root.join(".rongjing/job-history");
    let mut jobs = Vec::new();
    let mut unreadable = Vec::new();
    for key in json_keys(&directory)?
        .into_iter()
        .filter(|key| is_thread_id(key))
    {
        match stored_job(root, project, &key) {
            Ok(mut row) => {
                if row["updatedAt"].is_null() {
                    if let Ok(mtime) = fs::metadata(directory.join(format!("{key}.json")))
                        .and_then(|metadata| metadata.modified())
                    {
                        row["updatedAt"] = (mtime
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64)
                            .into();
                    }
                }
                jobs.push(row);
            }
            Err(_) => unreadable.push(key),
        }
    }
    let current = backend
        .rongjing
        .jobs
        .lock()
        .map_err(|_| "任务状态不可用")?
        .values()
        .filter(|job| job.project == project)
        .cloned()
        .collect::<Vec<_>>();
    for task in current {
        let row = snapshot(&task)?;
        if !jobs.iter().any(|job| job["id"] == row["id"]) {
            jobs.push(row);
        }
    }
    for key in json_keys(&root.join(".rongjing/job-receipts"))?
        .into_iter()
        .filter(|key| is_thread_id(key))
    {
        if !jobs.iter().any(|job| job["id"] == key) && !unreadable.contains(&key) {
            match read_receipt(root, project, &key) {
                Ok(Some(row)) => jobs.push(row),
                Ok(None) => (),
                Err(_) => unreadable.push(key),
            }
        }
    }
    jobs.sort_by(|a, b| b["updatedAt"].as_u64().cmp(&a["updatedAt"].as_u64()));
    Ok(json!({"jobs":jobs,"unreadableIds":unreadable}))
}

fn json_keys(directory: &Path) -> Result<Vec<String>, String> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(vec![]),
        Err(error) => return Err(error.to_string()),
    };
    if dunce::canonicalize(directory).ok().as_deref() != Some(directory) {
        return Err("记录目录指向其他位置".into());
    }
    let mut keys = Vec::new();
    for file in entries {
        let file = file.map_err(|error| error.to_string())?;
        if let Some(name) = file
            .file_name()
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
            .filter(|name| !name.starts_with('.'))
        {
            keys.push(name.to_owned());
        }
    }
    keys.sort();
    Ok(keys)
}

fn image_response(file: PathBuf, root: &Path) -> Result<Response<Body>, String> {
    let bytes = read_file(root, &file, MAX_PREVIEW)?;
    let (format, _) = inspect(&bytes)?;
    Ok(response(StatusCode::OK, format.to_mime_type(), bytes))
}

fn decode_upload(body: &[u8]) -> Result<Vec<u8>, String> {
    let value: Value = serde_json::from_slice(body).map_err(|_| "图片请求无效")?;
    let (header, data) = value["data"]
        .as_str()
        .and_then(|value| value.split_once(','))
        .ok_or("图片请求无效")?;
    if !header.starts_with("data:image/") || !header.ends_with(";base64") {
        return Err("图片请求无效".into());
    }
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| "图片编码无效".into())
}

fn inspect(bytes: &[u8]) -> Result<(ImageFormat, (u32, u32)), String> {
    if bytes.len() > MAX_PREVIEW {
        return Err("图片过大".into());
    }
    let format = image::guess_format(bytes).map_err(|_| "图片格式无效")?;
    extension(format)?;
    let size = ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(|_| "图片尺寸无法读取")?;
    media::check_image_size(size.0, size.1)?;
    Ok((format, size))
}

fn decode(bytes: &[u8]) -> Result<image::RgbImage, String> {
    let (format, _) = inspect(bytes)?;
    ImageReader::with_format(Cursor::new(bytes), format)
        .decode()
        .map(|image| image.into_rgb8())
        .map_err(|_| "图片无法解码".into())
}

fn extension(format: ImageFormat) -> Result<&'static str, String> {
    match format {
        ImageFormat::Png => Ok("png"),
        ImageFormat::Jpeg => Ok("jpg"),
        ImageFormat::WebP => Ok("webp"),
        ImageFormat::Bmp => Ok("bmp"),
        ImageFormat::Tiff => Ok("tif"),
        _ => Err("请选择 PNG、JPEG、BMP、WebP 或 TIFF 图片".into()),
    }
}

fn unchanged(root: &Path, file: &Path, limit: usize, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
    let bytes = read_file(root, file, limit)?;
    let actual: [u8; 32] = Sha256::digest(&bytes).into();
    if &actual != digest {
        return Err("本次图片来源或模板已变化".into());
    }
    Ok(bytes)
}

fn relative_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    let relative = Path::new(name);
    if name.is_empty()
        || !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        || name.contains(['\\', ':', '\0'])
    {
        return Err("成品路径无效".into());
    }
    Ok(root.join(relative))
}

fn scoped_path(root: &Path, file: &Path) -> Result<(), String> {
    if !root.is_absolute()
        || !file.starts_with(root)
        || dunce::canonicalize(root).ok().as_deref() != Some(root)
        || dunce::canonicalize(file).ok().as_deref() != Some(file)
    {
        return Err("素材不存在或指向其他目录".into());
    }
    Ok(())
}

fn read_file(root: &Path, file: &Path, limit: usize) -> Result<Vec<u8>, String> {
    scoped_path(root, file)?;
    let source = open_read_only(file).map_err(|_| "素材无法读取")?;
    let metadata = source.metadata().map_err(|_| "素材无法读取")?;
    let identity = identify(&source).map_err(|_| "素材身份无法核对")?;
    if !metadata.is_file() || identity.links == 0 || metadata.len() > limit as u64 {
        return Err("素材类型或大小无效".into());
    }
    let mut data = Vec::new();
    source
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| "素材无法读取")?;
    scoped_path(root, file)?;
    let current = open_read_only(file).map_err(|_| "素材无法读取")?;
    if data.len() > limit
        || data.len() as u64 != metadata.len()
        || identify(&current).ok().as_ref() != Some(&identity)
        || current.metadata().and_then(|value| value.modified()).ok() != metadata.modified().ok()
    {
        return Err("素材读取期间发生变化".into());
    }
    Ok(data)
}

fn ensure_directory(root: &Path, name: &str) -> Result<PathBuf, String> {
    if dunce::canonicalize(root).ok().as_deref() != Some(root) {
        return Err("目录指向其他位置".into());
    }
    let path = root.join(name);
    match fs::create_dir(&path) {
        Ok(()) => (),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error.to_string()),
    }
    if !path.is_dir() || dunce::canonicalize(&path).ok().as_ref() != Some(&path) {
        return Err("目录指向其他位置".into());
    }
    Ok(path)
}

fn unique_directory(root: &Path, name: &str) -> Result<PathBuf, String> {
    for index in 1.. {
        let path = root.join(if index == 1 {
            name.to_owned()
        } else {
            format!("{name}_{index}")
        });
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.to_string()),
        }
    }
    unreachable!()
}

fn safe_name(name: &str) -> String {
    let name: String = name
        .trim()
        .chars()
        .take(80)
        .scan(0, |used, ch| {
            *used += ch.len_utf8();
            (*used <= 232).then_some(ch)
        })
        .map(|ch| {
            if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let name = name.trim_matches(['.', ' ']);
    if name.is_empty() {
        return "图片批量".into();
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix)
                .is_some_and(|suffix| suffix.len() == 1 && suffix.as_bytes()[0].is_ascii_digit())
        })
    {
        return format!("_{name}");
    }
    name.into()
}

fn write_new(file: &Path, bytes: &[u8]) -> Result<(), String> {
    write_new_file(file, bytes).map(|_| ())
}

fn write_proven_image(file: &Path, bytes: &[u8]) -> Result<ExportImageProof, String> {
    let stamp = export_file_stamp(&write_new_file(file, bytes)?)?;
    if stamp.1 != bytes.len() as u64 { return Err("制作成品写入后长度已变化".into()); }
    Ok(ExportImageProof { stamp, digest: Sha256::digest(bytes).into() })
}

fn write_new_file(file: &Path, bytes: &[u8]) -> Result<fs::File, String> {
    let directory = file.parent().ok_or("输出目录无效")?;
    if dunce::canonicalize(directory).ok().as_deref() != Some(directory) {
        return Err("输出目录指向其他位置".into());
    }
    let mut temporary = NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    temporary
        .write_all(bytes)
        .map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary.persist_noclobber(file).map_err(|error| error.to_string())
}

#[cfg(test)]
mod hardlink_tests {
    use super::*;

    #[test]
    fn read_file_accepts_hardlinked_template_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let file = root.join("tpl.json");
        let link = root.join("tpl-link.json");
        fs::write(&file, b"{\"name\":\"ok\"}").unwrap();
        fs::hard_link(&file, &link).unwrap();
        let bytes = read_file(&root, &file, 1024).unwrap();
        assert_eq!(bytes, b"{\"name\":\"ok\"}");
    }

    #[test]
    fn rongjing_routes_accept_assets_and_result_background_promotion() {
        let project = "10111213-1415-4617-8819-202122232425";
        let job_id = "20212223-2425-4627-8829-303132333435";
        assert!(matches!(
            route(&Method::POST, &format!("/api/projects/{project}/rongjing/assets")),
            Some(Action::UploadAsset(p)) if p == project
        ));
        assert!(matches!(
            route(
                &Method::POST,
                &format!("/api/projects/{project}/rongjing/jobs/{job_id}/results/2/background")
            ),
            Some(Action::UseResultAsBackground(p, j, 2)) if p == project && j == job_id
        ));
    }

    #[test]
    fn rongjing_output_slot_authorization_tracks_each_slot_and_detects_replacement() {
        use crate::workspace::{RongjingOutputSlot, Workspace};

        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let collage_dir = root.join("collage-out");
        let office_dir = root.join("office-out");
        fs::create_dir(&collage_dir).unwrap();
        fs::create_dir(&office_dir).unwrap();

        let ws = Workspace::new(root.clone(), root.join("projects"));
        let collage_target = ExportTarget::open(&collage_dir).unwrap();
        let office_target = ExportTarget::open(&office_dir).unwrap();
        ws.authorize_rongjing_output(
            RongjingOutputSlot::Collage,
            collage_target.display_path(),
            &collage_target.identity,
        )
        .unwrap();
        ws.authorize_rongjing_output(
            RongjingOutputSlot::Office,
            office_target.display_path(),
            &office_target.identity,
        )
        .unwrap();

        assert_eq!(
            authorized_output_target(&ws, RongjingOutputSlot::Collage)
                .unwrap()
                .unwrap()
                .path,
            collage_dir
        );
        assert_eq!(
            authorized_output_target(&ws, RongjingOutputSlot::Office)
                .unwrap()
                .unwrap()
                .path,
            office_dir
        );
        assert!(authorized_output_target(&ws, RongjingOutputSlot::AiBackground)
            .unwrap()
            .is_none());

        // 目录被替换后必须拒绝沿用旧授权
        fs::rename(&collage_dir, root.join("collage-old")).unwrap();
        fs::create_dir(&collage_dir).unwrap();
        assert!(authorized_output_target(&ws, RongjingOutputSlot::Collage).is_err());
        assert_eq!(
            authorized_output_target(&ws, RongjingOutputSlot::Office)
                .unwrap()
                .unwrap()
                .path,
            office_dir
        );
    }
}
