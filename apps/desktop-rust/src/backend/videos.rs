use super::{error, json_response, Backend, Body};
use crate::{
    conversations::is_thread_id,
    file_identity::{identify, open_read_only},
};
use http_body_util::{BodyExt, Empty, StreamBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    header::{self, HeaderValue},
    Method, Request, Response, StatusCode,
};
use serde_json::{json, Map, Value};
use std::{
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::io::AsyncReadExt;

mod mutation;

type Failure = (StatusCode, &'static str);
const PROJECT_MISSING: Failure = (StatusCode::NOT_FOUND, "视频所属项目不存在");
const UNSAFE: Failure = (StatusCode::FORBIDDEN, "视频文件路径不可用");
const MISSING: Failure = (StatusCode::NOT_FOUND, "视频或素材文件不存在");
const INVALID: Failure = (StatusCode::BAD_REQUEST, "视频清单损坏或归属不符");
const UNAVAILABLE: Failure = (StatusCode::INTERNAL_SERVER_ERROR, "视频资料暂不可读取");
const MAX_DOCUMENT: u64 = 32 * 1024 * 1024;

pub(super) enum Action {
    Create,
    Update(String),
    Captions(String),
    Upload(String),
    Render(String, RenderAction),
    Workspace,
    Topics,
    AddTopic(String),
    Source(String),
    Model(String, ModelAction),
    Voice(String, bool),
    Usage(String),
    Document(String),
    Asset(String, String),
    Output(String, usize, &'static str),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ModelAction {
    Plan,
    Chat,
    Images,
    ImageQuote,
    Recover,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RenderAction {
    Preview,
    Approve,
    Final,
    Cancel,
}

pub(super) fn route(method: &Method, path: &str) -> Option<Action> {
    if method == Method::POST && path == "/api/videos" {
        return Some(Action::Create);
    }
    let route: Vec<_> = path.strip_prefix("/api/videos/")?.split('/').collect();
    match (method, route.as_slice()) {
        (&Method::GET, ["workspace"]) => Some(Action::Workspace),
        (&Method::GET, ["topics"]) => Some(Action::Topics),
        (&Method::GET, [id, "usage"]) if is_thread_id(id) => Some(Action::Usage((*id).into())),
        (&Method::GET, [id]) if is_thread_id(id) => Some(Action::Document((*id).into())),
        (&Method::PATCH, [id]) if is_thread_id(id) => Some(Action::Update((*id).into())),
        (&Method::POST, [id, "captions"]) if is_thread_id(id) => {
            Some(Action::Captions((*id).into()))
        }
        (&Method::POST, [id, "topic"]) if is_thread_id(id) => Some(Action::AddTopic((*id).into())),
        (&Method::POST, [id, "source"]) if is_thread_id(id) => Some(Action::Source((*id).into())),
        (&Method::POST, [id, "voice", "quote"]) if is_thread_id(id) => Some(Action::Voice((*id).into(), true)),
        (&Method::POST, [id, "voice"]) if is_thread_id(id) => Some(Action::Voice((*id).into(), false)),
        (&Method::POST, [id, "images", "quote"]) if is_thread_id(id) => Some(Action::Model((*id).into(), ModelAction::ImageQuote)),
        (&Method::POST, [id, action @ ("plan" | "chat" | "images" | "recover")]) if is_thread_id(id) => {
            let action = match *action {
                "plan" => ModelAction::Plan,
                "chat" => ModelAction::Chat,
                "images" => ModelAction::Images,
                _ => ModelAction::Recover,
            };
            Some(Action::Model((*id).into(), action))
        }
        (&Method::POST, [id, "assets"]) if is_thread_id(id) => Some(Action::Upload((*id).into())),
        (&Method::POST, [id, action @ ("preview" | "approve" | "render" | "cancel")]) if is_thread_id(id) => {
            let action = match *action {
                "approve" => RenderAction::Approve,
                "render" => RenderAction::Final,
                "cancel" => RenderAction::Cancel,
                _ => RenderAction::Preview,
            };
            Some(Action::Render((*id).into(), action))
        }
        (&Method::GET | &Method::HEAD, [id, "media", asset])
            if is_thread_id(id) && is_thread_id(asset) =>
        {
            Some(Action::Asset((*id).into(), (*asset).into()))
        }
        (&Method::GET | &Method::HEAD, [id, "output", index, kind]) if is_thread_id(id) => {
            let index = index
                .parse::<usize>()
                .ok()
                .filter(|n| n.to_string() == *index)?;
            let kind = match *kind {
                "video" => "video",
                "cover" => "cover",
                "subtitles" => "subtitles",
                "report" => "report",
                _ => return None,
            };
            Some(Action::Output((*id).into(), index, kind))
        }
        _ => None,
    }
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    request: Request<Incoming>,
) -> Response<Body> {
    if let Action::Upload(id) = action {
        return mutation::upload(backend, id, request).await;
    }
    if let Action::Render(id, action) = action {
        return mutation::render(backend, id, action, request.into_body()).await;
    }
    if let Action::Model(id, action) = action {
        return mutation::model(backend, id, action, request.into_body()).await;
    }
    if let Action::Voice(id, quote) = action {
        return mutation::voice(backend, id, quote, request.into_body()).await;
    }
    if matches!(
        action,
        Action::Create | Action::Update(_) | Action::Captions(_) | Action::AddTopic(_) | Action::Source(_)
    ) {
        return mutation::handle(backend, action, request.into_body()).await;
    }
    let project = request.uri().query().and_then(|query| {
        let url = tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok()?;
        let mut fields = url.query_pairs().filter(|(key, _)| key == "projectId");
        let project = fields.next()?.1.into_owned();
        (is_thread_id(&project) && fields.next().is_none()).then_some(project)
    });
    let Some(project) = project else {
        return error(StatusCode::BAD_REQUEST, "视频项目编号无效");
    };
    let head = request.method() == Method::HEAD;
    let ranges = request.headers().get_all(header::RANGE);
    let mut ranges = ranges.iter();
    let range = ranges.next().map(|value| {
        if ranges.next().is_some() {
            return String::new();
        }
        value.to_str().unwrap_or_default().to_owned()
    });
    match tokio::task::spawn_blocking(move || prepare(&backend, &project, action, range.as_deref()))
        .await
    {
        Ok(Ok(Reply::Json(data))) => json_response(StatusCode::OK, data),
        Ok(Ok(Reply::Media(media))) => media.response(head),
        Ok(Err((status, message))) => error(status, message),
        Err(_) => error(UNAVAILABLE.0, UNAVAILABLE.1),
    }
}

enum Reply {
    Json(Value),
    Media(Media),
}

fn prepare(
    backend: &Backend,
    project: &str,
    action: Action,
    range: Option<&str>,
) -> Result<Reply, Failure> {
    let owner = project_root(backend, project)?;
    if matches!(action, Action::Topics) {
        return topics(backend).map(Reply::Json);
    }
    let root = owner.join("video");
    match (open_directory(&root), &action) {
        (Err(MISSING), Action::Workspace) => {
            let mut result = workspace(vec![], vec![], Map::new());
            result["modelAvailable"] = json!(mutation::model_available(backend));
            return Ok(Reply::Json(result))
        }
        (result, _) => result?,
    }
    let (id, selection) = match action {
        Action::Create
        | Action::Update(_)
        | Action::Captions(_)
        | Action::AddTopic(_)
        | Action::Source(_)
        | Action::Model(_, _)
        | Action::Voice(_, _)
        | Action::Topics
        | Action::Upload(_)
        | Action::Render(_, _) => {
            unreachable!("mutations have their own handler")
        }
        Action::Workspace => {
            let mut result = list(&root, project)?;
            result["modelAvailable"] = json!(mutation::model_available(backend));
            return Ok(Reply::Json(result));
        }
        Action::Document(id) => return document(&root.join(&id), project, &id).map(Reply::Json),
        Action::Usage(id) => {
            let folder = root.join(&id);
            document(&folder, project, &id)?;
            return video_usage(backend, project, &id, &folder).map(Reply::Json);
        }
        Action::Asset(id, asset) => (id, Selection::Asset(asset)),
        Action::Output(id, index, kind) => (id, Selection::Output(index, kind)),
    };
    let root = root.join(&id);
    let saved = document(&root, project, &id)?;
    let (relative, kind) = match selection {
        Selection::Asset(asset) => {
            let entry = saved["assets"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .find(|entry| entry["id"] == asset)
                .ok_or(MISSING)?;
            (
                entry["path"].as_str(),
                entry["kind"].as_str().ok_or(INVALID)?,
            )
        }
        Selection::Output(index, kind) => {
            let entry = saved["outputs"]
                .as_array()
                .ok_or(INVALID)?
                .get(index)
                .ok_or(MISSING)?;
            (entry[kind].as_str(), kind)
        }
    };
    let relative = relative.ok_or(INVALID)?;
    let mime = content_type(kind, relative).ok_or(UNSAFE)?;
    let file = open_file(&root, relative)?;
    Media::prepare(file, mime, range).map(Reply::Media)
}

fn video_usage(backend: &Backend, project: &str, id: &str, folder: &Path) -> Result<Value, Failure> {
    use sha2::{Digest, Sha256};
    let directory = backend.engine.app_data.join("video-model-sessions");
    if !directory.exists() {
        return Ok(json!({"threads":[],"reason":"尚未取得可核对的模型线程记录。"}));
    }
    open_directory(&directory)?;
    let scope = format!("{project}:{id}");
    let mut threads = Vec::new();
    for purpose in ["creation", "image"] {
        let identity = format!("{:x}", Sha256::digest(json!([scope,purpose]).to_string()));
        let file = match open_file(&directory, &format!("{identity}.json")) {
            Err(MISSING) => continue,
            result => result?,
        };
        let value: Value = serde_json::from_reader(io::BufReader::new(file.take(MAX_DOCUMENT))).map_err(|_| INVALID)?;
        if value["version"] != 1 || value["executor"] != "workbench-codex" || value["projectId"] != scope
            || value["purpose"] != purpose || value["cwd"] != json!(folder)
        {
            return Err((StatusCode::CONFLICT, "视频模型登记归属不符"));
        }
        let Some(thread) = value["threadId"].as_str().filter(|thread| is_thread_id(thread)) else { continue };
        let mut entry = json!({"threadId":thread,"purpose":purpose,"model":value["model"],
            "effort":value["effort"],"requests":value["requests"].as_array().ok_or(INVALID)?.len(),"usage":null});
        match crate::conversations::video_thread_usage(&backend.engine, thread, folder) {
            Ok(Some(usage)) => entry["usage"] = usage,
            Ok(None) => entry["reason"] = json!("尚无原生用量记录"),
            Err(_) => entry["reason"] = json!("原生用量记录暂无法核对，请刷新"),
        }
        threads.push(entry);
    }
    Ok(if threads.is_empty() {
        json!({"threads":[],"reason":"尚未取得可核对的模型线程记录。"})
    } else { json!({"threads":threads}) })
}

fn research_project(backend: &Backend) -> Result<String, Failure> {
    backend.workspace.registered_business_id("research")
        .map_err(|_| UNAVAILABLE)?.ok_or((StatusCode::SERVICE_UNAVAILABLE, "内容雷达尚未登记"))
}

fn topics(backend: &Backend) -> Result<Value, Failure> {
    use crate::workspace::research::{read_active, Read};
    let project = research_project(backend)?;
    let jobs = read_active(&backend.workspace, &project, Read::Jobs, None).map_err(|_| UNAVAILABLE)?;
    let mut items = Vec::new();
    for summary in jobs.as_array().ok_or(INVALID)? {
        if summary["itemCount"].as_u64() == Some(0) {
            continue;
        }
        let job_id = summary["id"].as_str().ok_or(INVALID)?;
        let job = read_active(&backend.workspace, &project, Read::Job(job_id), None).map_err(|_| UNAVAILABLE)?;
        for (index, item) in job["items"].as_array().ok_or(INVALID)?.iter().enumerate() {
            items.push(json!({"jobId":job_id,"index":index,"title":item["title"],
                "author":item["author"],"url":item["url"],"observedAt":job["createdAt"],
                "hasText":item["text"].as_str().is_some_and(|body| !body.trim().is_empty())}));
            if items.len() == 200 {
                return Ok(json!({"items":items}));
            }
        }
    }
    Ok(json!({"items":items}))
}

enum Selection {
    Asset(String),
    Output(usize, &'static str),
}

fn project_root(backend: &Backend, id: &str) -> Result<PathBuf, Failure> {
    let indexed = backend
        .workspace
        .projects()
        .map_err(|_| UNAVAILABLE)?
        .into_iter()
        .find(|entry| entry["id"] == id);
    let business = backend
        .workspace
        .registered_business("video", id)
        .map_err(|_| UNAVAILABLE)?;
    let project = match (business, indexed) {
        (Some(business), Some(indexed)) if business["path"] != indexed["path"] => {
            return Err((StatusCode::CONFLICT, "项目编号与视频业务工作区冲突"));
        }
        (Some(project), _) | (_, Some(project)) => project,
        _ => return Err(PROJECT_MISSING),
    };
    let path = PathBuf::from(project["path"].as_str().ok_or(PROJECT_MISSING)?);
    open_directory(&path)?;
    Ok(path)
}

fn open_directory(path: &Path) -> Result<(), Failure> {
    let metadata = fs::symlink_metadata(path).map_err(file_error)?;
    if metadata.is_dir() && dunce::canonicalize(path).map_err(file_error)? == path {
        Ok(())
    } else {
        Err(UNSAFE)
    }
}

fn file_error(error: io::Error) -> Failure {
    match error.kind() {
        io::ErrorKind::NotFound => MISSING,
        io::ErrorKind::PermissionDenied => UNSAFE,
        _ => UNAVAILABLE,
    }
}

fn open_file(root: &Path, relative: &str) -> Result<File, Failure> {
    let mut path = root.to_owned();
    for segment in relative.split(|c| c == '/' || (cfg!(windows) && c == '\\')) {
        let name = segment.to_ascii_lowercase();
        if segment.is_empty()
            || matches!(name.as_str(), "." | ".." | ".git" | ".ssh" | "auth.json")
            || name.starts_with(".env")
            || name.contains("credentials")
            || name.contains("secrets")
            || segment.contains(['\\', ':', '\0'])
        {
            return Err(UNSAFE);
        }
        path.push(segment);
    }
    let checked = || -> Result<File, Failure> {
        if !fs::symlink_metadata(&path).map_err(file_error)?.is_file()
            || dunce::canonicalize(&path).map_err(file_error)? != path
        {
            return Err(UNSAFE);
        }
        open_read_only(&path).map_err(file_error)
    };
    let file = checked()?;
    let actual = identify(&file).map_err(file_error)?;
    if actual.links != 1
        || !file.metadata().map_err(file_error)?.is_file()
        || identify(&checked()?).map_err(file_error)? != actual
    {
        return Err(UNSAFE);
    }
    Ok(file)
}

fn document(root: &Path, project: &str, id: &str) -> Result<Value, Failure> {
    open_directory(root)?;
    let file = open_file(root, "project.json")?;
    if file.metadata().map_err(file_error)?.len() > MAX_DOCUMENT {
        return Err(INVALID);
    }
    let data: Value = serde_json::from_reader(io::BufReader::new(file.take(MAX_DOCUMENT)))
        .map_err(|_| INVALID)?;
    if data["version"] != 1
        || data["id"] != id
        || data["projectId"] != project
        || !data["revision"].as_u64().is_some_and(|value| value > 0)
        || !data["assets"].is_array()
        || !data["jobs"].is_array()
    {
        return Err(INVALID);
    }
    Ok(data)
}

fn list(root: &Path, project: &str) -> Result<Value, Failure> {
    let mut videos = Vec::new();
    let mut unreadable = Vec::new();
    let mut directories = Map::new();
    for entry in fs::read_dir(root).map_err(file_error)? {
        let entry = entry.map_err(file_error)?;
        let Some(id) = entry
            .file_name()
            .into_string()
            .ok()
            .filter(|name| is_thread_id(name))
        else {
            continue;
        };
        if !entry.file_type().map_err(file_error)?.is_dir() {
            continue;
        }
        match document(&entry.path(), project, &id) {
            Ok(saved) => {
                directories.insert(id, json!(entry.path()));
                videos.push(saved);
            }
            Err(_) => unreadable.push(id),
        }
    }
    videos.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
    unreadable.sort();
    Ok(workspace(videos, unreadable, directories))
}

fn workspace(
    videos: Vec<Value>,
    unreadable: Vec<String>,
    directories: Map<String, Value>,
) -> Value {
    json!({"videos":videos,"unreadableIds":unreadable,"directories":directories,"modelAvailable":false,
    "templates":[
        {"id":"characters","name":"草地牛＋噜噜","description":"角色插画、动作与讲解"},
        {"id":"handdraw","name":"手绘讲解","description":"逐笔描绘、填色与口播"},
        {"id":"material","name":"动效讲解","description":"真实画面、动态文字与口播"}
    ]})
}

fn content_type(kind: &str, relative: &str) -> Option<&'static str> {
    let extension = relative.rsplit_once('.')?.1.to_ascii_lowercase();
    match (kind, extension.as_str()) {
        ("video", "mp4") => Some("video/mp4"),
        ("image" | "cover", "png") => Some("image/png"),
        ("image" | "cover", "jpg" | "jpeg") => Some("image/jpeg"),
        ("image" | "cover", "webp") => Some("image/webp"),
        ("audio", "wav") => Some("audio/wav"),
        ("audio", "mp3") => Some("audio/mpeg"),
        ("audio", "m4a") => Some("audio/mp4"),
        ("audio", "aac") => Some("audio/aac"),
        ("audio", "ogg") => Some("audio/ogg"),
        ("subtitles", "srt") => Some("application/x-subrip; charset=utf-8"),
        ("report", "json") => Some("application/json; charset=utf-8"),
        _ => None,
    }
}

struct Media {
    file: File,
    mime: &'static str,
    size: u64,
    range: Result<Option<(u64, u64)>, ()>,
}

pub(super) fn scoped_mp4(root:&Path,relative:&str,range:Option<&str>)->Result<Response<Body>,String> {
    scoped_media(root,relative,"video/mp4",range)
}

pub(super) fn scoped_media(root:&Path,relative:&str,mime:&'static str,range:Option<&str>)->Result<Response<Body>,String> {
    let file=open_file(root,relative).map_err(|(_,message)|message.to_owned())?;
    open_media(file,mime,range)
}

pub(super) fn open_media(file:File,mime:&'static str,range:Option<&str>)->Result<Response<Body>,String> {
    Ok(Media::prepare(file,mime,range).map_err(|(_,message)|message.to_owned())?.response(false))
}

impl Media {
    fn prepare(mut file: File, mime: &'static str, range: Option<&str>) -> Result<Self, Failure> {
        let size = file.metadata().map_err(file_error)?.len();
        let range = range.map(|value| byte_range(value, size)).transpose();
        if let Ok(Some((start, _))) = range {
            file.seek(SeekFrom::Start(start)).map_err(file_error)?;
        }
        Ok(Self {
            file,
            mime,
            size,
            range,
        })
    }

    fn response(self, head: bool) -> Response<Body> {
        let (status, length, content_range) = match self.range {
            Err(()) => (
                StatusCode::RANGE_NOT_SATISFIABLE,
                0,
                Some(format!("bytes */{}", self.size)),
            ),
            Ok(Some((start, end))) => (
                StatusCode::PARTIAL_CONTENT,
                end - start + 1,
                Some(format!("bytes {start}-{end}/{}", self.size)),
            ),
            Ok(None) => (StatusCode::OK, self.size, None),
        };
        let body = if head || length == 0 {
            Empty::new().boxed_unsync()
        } else {
            let file = tokio::fs::File::from_std(self.file);
            let stream =
                futures_util::stream::unfold((file, length), |(mut file, remaining)| async move {
                    if remaining == 0 {
                        return None;
                    }
                    let mut bytes = vec![0; remaining.min(128 * 1024) as usize];
                    match file.read(&mut bytes).await {
                        Ok(read) if read > 0 => {
                            bytes.truncate(read);
                            Some((
                                Ok(Frame::data(Bytes::from(bytes))),
                                (file, remaining - read as u64),
                            ))
                        }
                        _ => {
                            eprintln!("视频文件读取中断");
                            None
                        }
                    }
                });
            StreamBody::new(stream).boxed_unsync()
        };
        let mut response = Response::new(body);
        *response.status_mut() = status;
        let headers = response.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(self.mime));
        headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        headers.insert(header::CONTENT_LENGTH, length.into());
        if let Some(range) = content_range {
            headers.insert(header::CONTENT_RANGE, range.parse().expect("numeric range"));
        }
        response
    }
}

pub(super) fn byte_range(value: &str, size: u64) -> Result<(u64, u64), ()> {
    let (first, last) = value
        .strip_prefix("bytes=")
        .and_then(|value| value.split_once('-'))
        .ok_or(())?;
    let parse = |value: &str| {
        if value.bytes().all(|byte| byte.is_ascii_digit()) {
            value.parse::<u64>().ok()
        } else {
            None
        }
    };
    let end = size.checked_sub(1).ok_or(())?;
    if first.is_empty() {
        let suffix = parse(last).filter(|length| *length != 0).ok_or(())?;
        return Ok((size.saturating_sub(suffix), end));
    }
    let start = parse(first).filter(|start| *start <= end).ok_or(())?;
    let last = if last.is_empty() {
        end
    } else {
        parse(last).ok_or(())?.min(end)
    };
    (start <= last).then_some((start, last)).ok_or(())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[test]
    fn range_requests_follow_single_range_semantics() {
        assert_eq!(byte_range("bytes=4-20", 10), Ok((4, 9)));
        assert_eq!(byte_range("bytes=4-", 10), Ok((4, 9)));
        assert_eq!(byte_range("bytes=-30", 10), Ok((0, 9)));
        assert_eq!(byte_range("bytes=-1", 10), Ok((9, 9)));
        for value in [
            "bytes=9-8",
            "bytes=-0",
            "bytes=10-",
            "bytes=+1-2",
            "bytes=0-2,4-8",
            "bytes=-",
        ] {
            assert_eq!(byte_range(value, 10), Err(()));
        }
        assert_eq!(byte_range("bytes=0-", 0), Err(()));
    }

    pub(in crate::backend) fn check_workspace(
        call: &(impl Fn(&str, &str, &str, &str) -> Vec<u8> + Sync),
        headers: &str,
        business: &Value,
        other: &str,
        fixture: PathBuf,
    ) {
        let project = business["id"].as_str().unwrap();
        let root = PathBuf::from(business["path"].as_str().unwrap()).join("video");
        let listing = format!("/api/videos/workspace?projectId={project}");
        assert!(call("GET", &listing, "", "").starts_with(b"HTTP/1.1 401"));
        assert!(call("GET", &listing, headers, "").starts_with(b"HTTP/1.1 200"));
        assert!(
            !root.exists(),
            "reading an unused workspace must leave it empty"
        );

        let first = "5b6e4f9f-69e4-4d14-b804-38672035b188";
        let second = "5b6e4f9f-69e4-4d14-b804-38672035b189";
        let broken = "5b6e4f9f-69e4-4d14-b804-38672035b187";
        let voice = "5b6e4f9f-69e4-4d14-b804-38672035b186";
        let bad = "5b6e4f9f-69e4-4d14-b804-38672035b185";
        for id in [first, second, broken] {
            fs::create_dir_all(root.join(id)).unwrap();
        }
        let first_root = root.join(first);
        let output = first_root.join("render").join("previous");
        fs::create_dir_all(&output).unwrap();
        fs::create_dir(first_root.join("assets")).unwrap();
        for name in ["film.mp4", "cover.png", "captions.srt", "report.json"] {
            fs::copy(fixture.join(name), output.join(name)).unwrap();
        }
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tools/handdraw-production/examples/skill-share/voice-full.wav");
        fs::copy(source, first_root.join("assets/voice.wav")).unwrap();
        let film = fs::read(output.join("film.mp4")).unwrap();
        let video_name = if cfg!(windows) {
            "render\\previous\\film.mp4"
        } else {
            "render/previous/film.mp4"
        };
        let header = json!({"version":1,"projectId":project,"revision":4,"jobs":[],"assets":[],"outputs":[],
            "template":"handdraw","ratio":"16:9","targetSeconds":45,"audience":"旧视频受众"});
        let mut first_record = header.clone();
        first_record["id"] = json!(first);
        first_record["title"] = json!("手绘片段 <旧记录>");
        first_record["brief"] = json!("分享过的手绘视频");
        first_record["updatedAt"] = json!("2026-11-18T14:00:00.000Z");
        first_record["shots"] = json!([{
            "id":"5b6e4f9f-69e4-4d14-b804-38672035b183","narration":"分镜原稿",
            "imagePrompt":"原画面描述","seconds":45.0,"drawingFrame":{"x":0.2,"y":0.2,"w":0.6,"h":0.5},
            "drawingParts":[{"id":"主体","polygon":[[0.0,0.0],[1.0,0.0],[0.2,1.0]]}]
        }]);
        use sha2::{Digest, Sha256};
        first_record["audioScriptSha256"] =
            json!(format!("{:x}", Sha256::digest("[\"分镜原稿\"]")));
        first_record["captions"] = json!([{"start":0.1,"end":2.0,"text":"原字幕"}]);
        first_record["assets"] = json!([
            {"id":voice,"kind":"audio","path":"assets/voice.wav"},
            {"id":bad,"kind":"audio","path":"../assets/voice.wav"}
        ]);
        first_record["audioAssetId"] = json!(voice);
        first_record["outputs"] = json!([{"kind":"final","video":video_name,
            "cover":"render/previous/cover.png","subtitles":"render/previous/captions.srt","report":"render/previous/report.json"}]);
        let record = first_record.to_string();
        fs::write(first_root.join("project.json"), &record).unwrap();
        let mut second_record = header;
        second_record["id"] = json!(second);
        second_record["title"] = json!("另一条视频");
        second_record["updatedAt"] = json!("2026-11-17T14:00:00.000Z");
        fs::write(
            root.join(second).join("project.json"),
            second_record.to_string(),
        )
        .unwrap();
        fs::write(root.join(broken).join("project.json"), r#"{"version":1}"#).unwrap();
        let listed = String::from_utf8(call("GET", &listing, headers, "")).unwrap();
        let data: Value = serde_json::from_str(listed.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(data["videos"][0], first_record);
        assert_eq!(data["videos"][1], second_record);
        assert_eq!(data["unreadableIds"], json!([broken]));
        let file = format!("/api/videos/{first}/output/0/video?projectId={project}");
        let exact = call(
            "GET",
            &file,
            &format!("{headers}Range: bytes=32-65570\r\n"),
            "",
        );
        assert!(exact.starts_with(b"HTTP/1.1 206"));
        let boundary = exact
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .unwrap();
        assert_eq!(&exact[boundary + 4..], &film[32..=65570]);
        let declared = String::from_utf8(call("HEAD", &file, headers, "")).unwrap();
        let (header, bytes) = declared.split_once("\r\n\r\n").unwrap();
        assert!(header.contains(&format!("content-length: {}", film.len())));
        assert!(bytes.is_empty());
        let invalid = call(
            "GET",
            &file,
            &format!("{headers}Range: bytes=1-2,4-5\r\n"),
            "",
        );
        assert!(invalid.starts_with(b"HTTP/1.1 416"));
        let media = |asset| format!("/api/videos/{first}/media/{asset}?projectId={project}");
        assert!(call("HEAD", &media(voice), headers, "").starts_with(b"HTTP/1.1 200"));
        assert!(call("HEAD", &media(bad), headers, "").starts_with(b"HTTP/1.1 403"));
        assert!(
            call("GET", &file.replace(project, other), headers, "").starts_with(b"HTTP/1.1 404")
        );
        assert_eq!(
            fs::read_to_string(first_root.join("project.json")).unwrap(),
            record
        );
        let patch_path = format!("/api/videos/{first}");
        let change = json!({"projectId":project,"revision":4,"title":"编辑回验"}).to_string();
        let manifest = first_root.join("project.json");
        let lock = first_root.join(".write-lock");
        let host = std::process::Command::new("node")
            .args(["-p", "require('node:os').hostname()"])
            .output()
            .unwrap();
        assert!(host.status.success());
        let owner =
            json!({"pid":std::process::id(),"host":String::from_utf8(host.stdout).unwrap().trim(),
            "nonce":"old-runtime-owner"})
            .to_string();
        fs::write(&lock, &owner).unwrap();
        assert!(call("PATCH", &patch_path, headers, &change).starts_with(b"HTTP/1.1 409"));
        assert_eq!(fs::read_to_string(&lock).unwrap(), owner);
        assert_eq!(fs::read_to_string(&manifest).unwrap(), record);
        fs::remove_file(&lock).unwrap();

        let create_path = "/api/videos";
        let posting = json!({"projectId":other,"title":"新视频回验","template":"material",
            "submissionId":"baaa0f63-68c9-46ad-9c3d-123ab8a2166b"});
        let first_create = call("POST", create_path, headers, &posting.to_string());
        let repeat_create = call("POST", create_path, headers, &posting.to_string());
        assert!(first_create.starts_with(b"HTTP/1.1 201"));
        let json_body = |data: Vec<u8>| -> Value {
            let text = String::from_utf8(data).unwrap();
            serde_json::from_str(text.split_once("\r\n\r\n").unwrap().1).unwrap()
        };
        let saved = json_body(first_create);
        assert_eq!(saved, json_body(repeat_create));
        let request = format!("/api/videos/{}", saved["id"].as_str().unwrap());
        let patch = |title| json!({"projectId":other,"revision":1,"title":title}).to_string();
        let (one, two) = std::thread::scope(|scope| {
            let first = scope.spawn(|| call("PATCH", &request, headers, &patch("并发一")));
            let second = scope.spawn(|| call("PATCH", &request, headers, &patch("并发二")));
            (first.join().unwrap(), second.join().unwrap())
        });
        let results = [one, two];
        assert_eq!(
            results
                .iter()
                .filter(|response| response.starts_with(b"HTTP/1.1 200"))
                .count(),
            1
        );
        assert_eq!(
            results
                .iter()
                .filter(|response| response.starts_with(b"HTTP/1.1 409"))
                .count(),
            1
        );
        let reopened = json_body(call(
            "GET",
            &format!("{request}?projectId={other}"),
            headers,
            "",
        ));
        assert_eq!(reopened["revision"], 2);
        assert_eq!(reopened["template"], "material");
        assert!(
            call("POST", create_path, headers, &posting.to_string()).starts_with(b"HTTP/1.1 409")
        );
        let source = json!({"projectId":other,"revision":2,"title":"离线资料","text":"只供本轮分镜参考"});
        let saved = json_body(call("POST", &format!("{request}/source"), headers, &source.to_string()));
        assert_eq!(saved["revision"], 3);
        assert_eq!(saved["sources"][0]["text"], "只供本轮分镜参考");
        let shot = "5b6e4f9f-69e4-4d14-b804-38672035b184";
        let edited = json!({"projectId":other,"revision":3,"shots":[{"id":shot,"narration":"测试内容","imagePrompt":"展示真实页面"}]});
        let saved = json_body(call("PATCH", &request, headers, &edited.to_string()));
        assert_eq!(saved["revision"], 4);
        let target = json!({"projectId":other,"revision":4,"shotId":shot}).to_string();
        let quote = json_body(call("POST", &format!("{request}/images/quote"), headers, &target));
        assert_eq!(quote["shots"][0]["id"], shot);
        assert_eq!(quote["shots"][0]["generate"], true);
        assert!(quote["shots"][0]["prompt"].as_str().unwrap().contains("展示真实页面"));
        assert!(call("POST", &format!("{request}/images"), headers, &target).starts_with(b"HTTP/1.1 409"));
        let after = json_body(call("GET", &format!("{request}?projectId={other}"), headers, ""));
        assert_eq!(after, saved, "报价和未确认的画面请求不能写入任务");
        println!("视频旧版写锁兼容、创建去重与并发修订回验通过");
        println!("视频旧项目、真实 MP4 范围播放、HEAD、旁白及路径隔离回验通过");
        mutation::check_voice_routes(call, headers, business);
    }
}
