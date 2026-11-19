use super::products::{ambient, child, directory_current, ensure_dir, metadata, read_limited};
use super::{error, json_response, response, Backend, Body};
use crate::file_identity::identify;
use cap_std::fs::Dir;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode, Uri};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

const LIMIT: u64 = 16 * 1024 * 1024;
const IMAGE_LIMIT: u64 = 40 * 1024 * 1024;
const MAX_IMAGES: usize = 18;
const PREFIX: &str = "/api/mobile-douyin/";
pub(super) mod conversation;
#[cfg(target_os = "macos")]
pub(crate) mod cleanup;
mod task;

pub(super) enum Action {
    Workspace(String),
    Music,
    Add,
    Conversation,
    Preview(String, String),
    Task(task::Command),
    Review(String, String, bool),
}
pub(super) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    let path = uri.path().strip_prefix(PREFIX)?;
    let project = || {
        tauri::Url::parse(&format!("http://localhost{uri}"))
            .ok()?
            .query_pairs()
            .find(|(key, _)| key == "projectId")
            .map(|(_, value)| value.into_owned())
    };
    match (method, path) {
        (&Method::GET, "workspace") => Some(Action::Workspace(project()?)),
        (&Method::PATCH, "music") => Some(Action::Music),
        (&Method::POST, "notes") => Some(Action::Add),
        (&Method::POST, "conversations") => Some(Action::Conversation),
        (&Method::POST, "tasks/start") => Some(Action::Task(task::Command::Start)),
        (&Method::POST, "tasks/resume") => Some(Action::Task(task::Command::Resume)),
        (&Method::POST, "tasks/approve") => Some(Action::Task(task::Command::Approve)),
        (&Method::GET, _) => {
            let (id, suffix) = path.strip_prefix("notes/")?.split_once('/')?;
            match suffix {
                "preview" => Some(Action::Preview(project()?, id.into())),
                "review" => Some(Action::Review(project()?, id.into(), false)),
                "review-image" => Some(Action::Review(project()?, id.into(), true)),
                _ => None,
            }
        }
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Add {
    project_id: String,
    source_directory: Option<PathBuf>,
    image_paths: Option<Vec<PathBuf>>,
    name: Option<String>,
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    request: Request<Incoming>,
) -> Response<Body> {
    if !cfg!(target_os = "macos") {
        return error(
            StatusCode::BAD_REQUEST,
            "抖音草稿适用于 macOS 与已支持的小米手机。",
        );
    }
    let body = if matches!(action, Action::Music | Action::Add | Action::Conversation | Action::Task(_)) {
        match Limited::new(request.into_body(), 32768).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => return error(StatusCode::BAD_REQUEST, "抖音草稿请求过大"),
        }
    } else {
        Default::default()
    };
    let result = tokio::task::spawn_blocking(move || -> Result<Response<Body>, String> {
        let host = Host::open(&backend.engine.app_data)?;
        match action {
            Action::Workspace(project) => {
                let scope = Project::open(&backend, &host, &project)?;
                let mut state = host.workspace(&scope)?;
                let active = backend
                    .mobile_run
                    .lock()
                    .map_err(|_| "手机执行状态不可读")?;
                if let Some(run) = active.as_deref() {
                    if let Some(notes) = state["notes"].as_array_mut() {
                        for note in notes.iter_mut().filter(|note| note["runId"] == run) {
                            note["status"] = json!("running");
                        }
                    }
                }
                scope.current(&backend)?;
                Ok(json_response(StatusCode::OK, state))
            }
            Action::Music => {
                let input: Value = serde_json::from_slice(&body).map_err(|_| "音乐设置请求无效")?;
                let _lock = backend
                    .mobile_notes
                    .lock()
                    .map_err(|_| "抖音草稿保存暂不可用")?;
                Ok(json_response(StatusCode::OK, host.music(&input)?))
            }
            Action::Add => {
                let data: Add = serde_json::from_slice(&body).map_err(|_| "抖音笔记请求无效")?;
                Ok(json_response(
                    StatusCode::CREATED,
                    add(&backend, data, false)?,
                ))
            }
            Action::Conversation => Ok(json_response(
                StatusCode::CREATED,
                conversation::start(&backend, &host, &body)?,
            )),
            Action::Preview(project, id) => {
                let scope = Project::open(&backend, &host, &project)?;
                let (bytes, mime) = host.preview(&scope, &id)?;
                scope.current(&backend)?;
                let mut reply = response(StatusCode::OK, mime, bytes);
                reply.headers_mut().insert(
                    header::CACHE_CONTROL,
                    hyper::header::HeaderValue::from_static("private, no-store"),
                );
                reply.headers_mut().insert(
                    header::X_CONTENT_TYPE_OPTIONS,
                    hyper::header::HeaderValue::from_static("nosniff"),
                );
                Ok(reply)
            }
            Action::Task(command) => Ok(json_response(
                StatusCode::ACCEPTED,
                task::execute(backend.clone(), &host, command, &body)?,
            )),
            Action::Review(project, id, binary) => {
                let scope = Project::open(&backend, &host, &project)?;
                task::review(&backend, &host, &scope, &id, binary)
            }
        }
    })
    .await;
    match result {
        Ok(Ok(reply)) => reply,
        Ok(Err(reason)) => error(StatusCode::BAD_REQUEST, &reason),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "抖音草稿操作未完成"),
    }
}

pub(super) fn add_from_picker(
    backend: &Backend,
    project_id: String,
    paths: Vec<PathBuf>,
    directory: bool,
) -> Result<Value, String> {
    let (source_directory, image_paths) = if directory {
        if paths.len() != 1 {
            return Err("本次只能选择一个独立笔记目录".into());
        }
        (paths.into_iter().next(), None)
    } else {
        (None, Some(paths))
    };
    add(
        backend,
        Add {
            project_id,
            source_directory,
            image_paths,
            name: None,
        },
        true,
    )
}

fn add(backend: &Backend, input: Add, picked: bool) -> Result<Value, String> {
    if !cfg!(target_os = "macos") {
        return Err("抖音草稿适用于 macOS。".into());
    }
    let _lock = backend
        .mobile_notes
        .lock()
        .map_err(|_| "抖音草稿保存暂不可用")?;
    let host = Host::open(&backend.engine.app_data)?;
    let project = Project::open(backend, &host, &input.project_id)?;
    let (files, source) = match (input.source_directory, input.image_paths) {
        (Some(directory), None) => {
            authorize(&directory, &project.root, picked)?;
            let anchor = if picked {
                actual_dir(&directory)?
            } else {
                beneath(&project.anchor, &project.root, &directory)?
            };
            let paths = numbered(&directory, &anchor)?;
            (paths, Some((directory, anchor)))
        }
        (None, Some(files)) => (files, None),
        _ => return Err("请选择一个编号套图目录或一组图片".into()),
    };
    if files.is_empty()
        || files.len() > MAX_IMAGES
        || files.iter().collect::<HashSet<_>>().len() != files.len()
    {
        return Err("每篇需要 1–18 张不重复的图片，第一张为封面".into());
    }
    let mut images = Vec::with_capacity(files.len());
    for file in &files {
        authorize(file, &project.root, picked)?;
        let snapshot = if let Some((path, anchor)) = &source {
            image_at(path, anchor, file, false)?
        } else if picked {
            image(file, false)?
        } else {
            image_at(&project.root, &project.anchor, file, false)?
        };
        images.push(snapshot.meta);
    }
    let name = match input.name {
        Some(name) => text(&json!(name), "笔记名称", 100)?,
        None => source
            .as_ref()
            .map(|(path, _)| path.as_path())
            .or_else(|| files.first().and_then(|file| file.parent()))
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .unwrap_or("本次笔记")
            .to_owned(),
    };
    let mut state = host.project_state(&project)?;
    let notes = state["notes"]
        .as_array_mut()
        .ok_or("抖音笔记记录格式无效")?;
    if let Some(note) = notes
        .iter()
        .find(|note| note["images"].as_array() == Some(&images))
    {
        project.current(backend)?;
        return Ok(note.clone());
    }
    let mut note =
        json!({"id":Uuid::new_v4().to_string(),"name":name,"images":images,"status":"queued"});
    if let Some((source, anchor)) = source {
        directory_current(&source, &anchor)?;
        note["sourceDirectory"] = json!(source);
    }
    notes.push(note.clone());
    project.current(backend)?;
    host.save(
        &host.projects,
        &host.path.join("projects"),
        &project.name,
        &state,
    )?;
    Ok(note)
}

struct Project {
    id: String,
    root: PathBuf,
    anchor: Dir,
    name: String,
}
impl Project {
    fn path(backend: &Backend, id: &str) -> Result<PathBuf, String> {
        if !crate::conversations::is_thread_id(id) {
            return Err("手机工作区编号无效".into());
        }
        let binding = backend
            .workspace
            .registered_business("mobile", id)
            .map_err(|_| "手机工作区归属无法读取")?
            .ok_or("手机工作区未登记")?;
        let path = binding["path"].as_str().ok_or("手机工作区路径缺失")?;
        if backend
            .workspace
            .projects()
            .map_err(|_| "项目目录无法核对")?
            .iter()
            .any(|project| project["id"] == id && project["path"] != path)
        {
            return Err("手机工作区与项目编号冲突".into());
        }
        Ok(path.into())
    }
    fn open(backend: &Backend, host: &Host, id: &str) -> Result<Self, String> {
        let root = Self::path(backend, id)?;
        let anchor = ambient(&root)?;
        directory_current(&root, &anchor)?;
        let path = root.to_str().ok_or("手机工作区路径无效")?;
        let name = format!("{:x}.json", Sha256::digest(path));
        directory_current(&host.path.join("projects"), &host.projects)?;
        Ok(Self {
            id: id.into(),
            root,
            anchor,
            name,
        })
    }
    fn current(&self, backend: &Backend) -> Result<(), String> {
        if backend.closing.load(std::sync::atomic::Ordering::Acquire)
            || Self::path(backend, &self.id)? != self.root
        {
            return Err("原手机工作区已变化".into());
        }
        directory_current(&self.root, &self.anchor)
    }
}

struct Host {
    path: PathBuf,
    dir: Dir,
    projects: Dir,
    codex: PathBuf,
}
impl Host {
    fn open(app: &Path) -> Result<Self, String> {
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let path = app.join("mobile-douyin");
        let dir = ensure_dir(&root, "mobile-douyin")?;
        directory_current(&path, &dir)?;
        let projects = ensure_dir(&dir, "projects")?;
        Ok(Self {
            path,
            dir,
            projects,
            codex: app.join("codex"),
        })
    }
    fn save(&self, dir: &Dir, path: &Path, name: &str, value: &Value) -> Result<(), String> {
        directory_current(path, dir)?;
        let bytes = serde_json::to_vec_pretty(value).map_err(|_| "抖音草稿记录无法保存")?;
        if bytes.len() as u64 > LIMIT {
            return Err("抖音草稿记录超过可保存大小".into());
        }
        let mut temp = tempfile::Builder::new()
            .prefix(".mobile-note-")
            .make_in(path, crate::backend::publishing::private_new_file)
            .map_err(|_| "抖音草稿临时记录无法创建")?;
        use std::io::Write;
        temp.write_all(&bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| "抖音草稿记录无法写入")?;
        let temp = temp.into_temp_path();
        directory_current(path, dir)?;
        dir.rename(temp.file_name().ok_or("抖音草稿临时记录无效")?, dir, name)
            .map_err(|_| "抖音草稿记录无法登记")?;
        directory_current(path, dir)
    }
    fn project_state(&self, project: &Project) -> Result<Value, String> {
        directory_current(&self.path.join("projects"), &self.projects)?;
        read(&self.projects, &project.name, json!({"notes":[]}))
    }
    fn preferences(&self) -> Result<Value, String> {
        directory_current(&self.path, &self.dir)?;
        read(
            &self.dir,
            "preferences.json",
            json!({"selectedMusicId":"bgm-yuchuan","music":[
                {"id":"bgm-yuchuan","name":"不烧心BGM","artist":"语川","version":"剪辑版","seconds":26},
                {"id":"bgm-muyu","name":"不烧心BGM","artist":"沐语","version":"剪辑版","seconds":39},
                {"id":"xiloubiexu","name":"西楼别序","seconds":227}
            ]}),
        )
    }
    fn music(&self, input: &Value) -> Result<Value, String> {
        if input.as_object().is_none_or(|obj| {
            obj.is_empty()
                || obj
                    .keys()
                    .any(|key| !matches!(key.as_str(), "add" | "selectedMusicId"))
        }) {
            return Err("音乐设置格式无效".into());
        }
        let mut prefs = self.preferences()?;
        if let Some(data) = input.get("add") {
            let songs = prefs["music"]
                .as_array_mut()
                .ok_or("常用音乐记录格式无效")?;
            if songs.len() >= 30 {
                return Err("常用音乐最多保留 30 首".into());
            }
            let id = Uuid::new_v4().to_string();
            let mut song = json!({"id":id,"name":text(&data["name"],"歌名",100)?});
            for field in ["artist", "version"] {
                if !data[field].is_null() && data[field] != "" {
                    song[field] = json!(text(&data[field], "音乐资料", 100)?);
                }
            }
            if let Some(seconds) = data["seconds"].as_u64().filter(|value| *value > 0) {
                song["seconds"] = json!(seconds);
            }
            songs.push(song);
            prefs["selectedMusicId"] = json!(id);
        }
        if let Some(value) = input.get("selectedMusicId") {
            let id = text(value, "音乐编号", 100)?;
            if !prefs["music"]
                .as_array()
                .is_some_and(|songs| songs.iter().any(|song| song["id"] == id))
            {
                return Err("所选音乐不存在".into());
            }
            prefs["selectedMusicId"] = json!(id);
        }
        self.save(&self.dir, &self.path, "preferences.json", &prefs)?;
        Ok(prefs)
    }
    fn workspace(&self, project: &Project) -> Result<Value, String> {
        self.read_workspace(project, None)
    }

    fn read_workspace(&self, project: &Project, selected: Option<&str>) -> Result<Value, String> {
        let state = self.project_state(project)?;
        let mut prefs = self.preferences()?;
        let mut notes = Vec::new();
        for saved in state["notes"].as_array().ok_or("抖音笔记记录格式无效")? {
            if selected.is_some_and(|id| saved["id"] != id) {
                continue;
            }
            let mut note = saved.clone();
            let id = note["id"]
                .as_str()
                .filter(|id| Uuid::parse_str(id).is_ok())
                .ok_or("抖音笔记编号无效")?;
            note["previewUrl"] = json!(format!(
                "{PREFIX}notes/{id}/preview?projectId={}",
                project.id
            ));
            if let Some(id) = note["runId"].as_str() {
                if !run_id(id) {
                    return Err("原手机任务编号无效".into());
                }
                let (receipt, timing) = match child(&self.dir, "states")? {
                    Some(states) => {
                        directory_current(&self.path.join("states"), &states)?;
                        (
                            read(&states, &format!("{id}.json"), Value::Null)?,
                            read(&states, &format!("{id}.timing.json"), Value::Null)?,
                        )
                    }
                    None => (Value::Null, Value::Null),
                };
                note["timing"] = timing;
                if !receipt.is_null() {
                    note["phase"] = receipt["status"].clone();
                    note["actualMusic"] = receipt["music_selection"].clone();
                    note["verification"] = receipt["verification"].clone();
                }
                if note["status"] != "completed" && note["cleanup"].is_null() {
                    note["status"] = if note["error"].is_string() {
                        json!("failed")
                    } else {
                        json!(receipt["status"].as_str().unwrap_or("interrupted"))
                    };
                }
            }
            notes.push(note);
        }
        prefs["notes"] = json!(notes);
        prefs["sources"] = if state["sources"].is_array() {
            state["sources"].clone()
        } else {
            json!([])
        };
        prefs["binding"] =
            json!({"name":"mobile-douyin","path":self.codex.join("skills/mobile-douyin/SKILL.md")});
        Ok(prefs)
    }
    fn preview(&self, project: &Project, id: &str) -> Result<(Vec<u8>, &'static str), String> {
        if Uuid::parse_str(id).is_err() {
            return Err("抖音笔记编号无效".into());
        }
        let state = self.project_state(project)?;
        let note = state["notes"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["id"] == id))
            .ok_or("本次笔记不存在")?;
        let first = &note["images"][0];
        let extension = first["extension"]
            .as_str()
            .filter(|value| matches!(*value, ".png" | ".jpg" | ".jpeg"))
            .ok_or("封面类型无效")?;
        let path = if let Some(run) = note["runId"].as_str() {
            if !run_id(run) {
                return Err("原手机任务编号无效".into());
            }
            self.path
                .join("source")
                .join(run)
                .join(format!("0{extension}"))
        } else {
            PathBuf::from(first["path"].as_str().ok_or("封面路径缺失")?)
        };
        let snapshot = image(&path, true)?;
        if snapshot.meta["sha256"] != first["sha256"] || snapshot.meta["extension"] != extension {
            return Err("封面与登记时的原图不符".into());
        }
        Ok((snapshot.bytes, snapshot.mime))
    }
}

fn read(dir: &Dir, name: &str, fallback: Value) -> Result<Value, String> {
    match dir.symlink_metadata(name) {
        Ok(_) => serde_json::from_slice(&read_limited(dir, name, LIMIT)?)
            .map_err(|_| "原抖音草稿记录格式无效".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(fallback),
        Err(_) => Err("原抖音草稿记录无法读取".into()),
    }
}
fn text(value: &Value, label: &str, max: usize) -> Result<String, String> {
    value
        .as_str()
        .filter(|value| {
            !value.trim().is_empty()
                && value.encode_utf16().count() <= max
                && !value.chars().any(char::is_control)
        })
        .map(|value| value.trim().to_owned())
        .ok_or_else(|| format!("{label}无效"))
}
fn run_id(id: &str) -> bool {
    id.len() == 8
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn valid_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute()
        || path.parent().is_none()
        || path.components().any(|component| {
            let value = component.as_os_str().to_string_lossy().to_ascii_lowercase();
            value == ".git"
                || value == ".ssh"
                || value.starts_with(".env")
                || value.contains("credentials")
                || value.contains("secrets")
                || value.ends_with(".key")
                || value.ends_with(".pem")
        })
        || dunce::canonicalize(path).ok().as_deref() != Some(path)
    {
        return Err("素材须为实际路径，且不能经过受保护路径或链接".into());
    }
    Ok(())
}
fn authorize(path: &Path, root: &Path, picked: bool) -> Result<(), String> {
    valid_path(path)?;
    if !picked && (path == root || !path.starts_with(root)) {
        return Err("请选择手机工作区内的图片，外部素材请用原生选择器".into());
    }
    Ok(())
}
fn beneath(base: &Dir, root: &Path, path: &Path) -> Result<Dir, String> {
    use std::path::Component;
    let remaining = path
        .strip_prefix(root)
        .map_err(|_| "素材不属于原登记目录")?;
    let mut current = base.try_clone().map_err(|_| "素材目录不可读取")?;
    for part in remaining.components() {
        let Component::Normal(name) = part else {
            return Err("素材目录层级无效".into());
        };
        let name = name.to_str().ok_or("素材目录名称无效")?;
        current = child(&current, name)?.ok_or("原素材目录已变化")?;
    }
    directory_current(path, &current)?;
    Ok(current)
}
fn actual_dir(path: &Path) -> Result<Dir, String> {
    let root = path.ancestors().last().ok_or("原素材目录缺失")?;
    beneath(&ambient(root)?, root, path)
}

fn numbered(path: &Path, anchor: &Dir) -> Result<Vec<PathBuf>, String> {
    if std::env::var_os("HOME").is_some_and(|home| Path::new(&home) == path) {
        return Err("请选择独立的编号套图目录".into());
    }
    let mut images = Vec::new();
    let mut sidecars = Vec::new();
    directory_current(path, anchor)?;
    let entries = anchor.entries().map_err(|_| "套图目录不可读")?;
    for entry in entries {
        let entry = entry.map_err(|_| "套图目录不可读")?;
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            return Err("套图目录只能包含原图及对应附加文件".into());
        }
        let name = entry.file_name().into_string().map_err(|_| "图片名无效")?;
        if let Some(original) = name.strip_prefix("._") {
            sidecars.push((original.to_owned(), name));
        } else {
            let (prefix, ext) = name.rsplit_once('.').ok_or("套图目录有非图片文件")?;
            if !matches!(ext.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg")
                || prefix.is_empty()
                || !prefix.bytes().all(|byte| byte.is_ascii_digit())
            {
                return Err("套图目录请只保留从 0 编号的 PNG 或 JPG 图片".into());
            }
            images.push((
                prefix.parse::<usize>().map_err(|_| "图片编号无效")?,
                name.clone(),
                path.join(name),
            ));
        }
    }
    for (name, file) in sidecars {
        let mut magic = [0; 4];
        if !images.iter().any(|(_, original, _)| original == &name)
            || !metadata(anchor, &file, IMAGE_LIMIT)
                .is_ok_and(|mut file| file.read_exact(&mut magic).is_ok())
            || magic != [0, 5, 22, 7]
        {
            return Err("套图目录有无法确认的附加文件".into());
        }
    }
    images.sort_by_key(|(index, _, _)| *index);
    if images
        .iter()
        .enumerate()
        .any(|(position, (index, _, _))| position != *index)
    {
        return Err("封面从 0 开始，图片需要连续编号".into());
    }
    directory_current(path, anchor)?;
    Ok(images.into_iter().map(|(_, _, path)| path).collect())
}

struct Image {
    meta: Value,
    #[cfg(target_os = "macos")]
    identity: crate::file_identity::Identity,
    bytes: Vec<u8>,
    mime: &'static str,
}
fn image(path: &Path, keep: bool) -> Result<Image, String> {
    valid_path(path)?;
    let parent = path.parent().ok_or("原图片目录缺失")?;
    image_at(parent, &actual_dir(parent)?, path, keep)
}
fn image_at(root: &Path, anchor: &Dir, path: &Path, keep: bool) -> Result<Image, String> {
    valid_path(path)?;
    let parent = path.parent().ok_or("原图片目录缺失")?;
    let dir = beneath(anchor, root, parent)?;
    let leaf = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("图片名称无效")?;
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or("图片扩展名无效")?;
    let png = ext == "png";
    if !png && !matches!(ext.as_str(), "jpg" | "jpeg") {
        return Err("抖音草稿支持 PNG 和 JPG 图片".into());
    }
    let file = metadata(&dir, leaf, IMAGE_LIMIT)?;
    let before = file.metadata().map_err(|_| "原图片状态不可读")?;
    let identity = identify(&file).map_err(|_| "原图片身份不可读")?;
    if !before.is_file() || !(3..=IMAGE_LIMIT).contains(&before.len()) {
        return Err("图片必须为不超过 40 MiB 的普通文件".into());
    }
    let mut source = (&file).take(before.len() + 1);
    let mut magic = [0u8; 8];
    let signature = if png { 8 } else { 3 };
    source
        .read_exact(&mut magic[..signature])
        .map_err(|_| "原图片文件不完整")?;
    if png && magic != *b"\x89PNG\r\n\x1a\n" || !png && magic[..3] != [255, 216, 255] {
        return Err("图片内容与扩展名不符".into());
    }
    let mut bytes = if keep {
        Vec::with_capacity(before.len() as usize)
    } else {
        Vec::new()
    };
    let mut sha = Sha256::new();
    sha.update(&magic[..signature]);
    if keep {
        bytes.extend_from_slice(&magic[..signature]);
    }
    let mut count = signature as u64;
    let mut block = [0u8; 64 * 1024];
    loop {
        let read = source.read(&mut block).map_err(|_| "读取原图片失败")?;
        if read == 0 {
            break;
        }
        count += read as u64;
        sha.update(&block[..read]);
        if keep {
            bytes.extend_from_slice(&block[..read]);
        }
    }
    directory_current(parent, &dir)?;
    let after = metadata(&dir, leaf, IMAGE_LIMIT)?;
    if count != before.len()
        || identify(&after).ok().as_ref() != Some(&identity)
        || after.metadata().and_then(|meta| meta.modified()).ok() != before.modified().ok()
    {
        return Err("图片在读取期间已变化".into());
    }
    let mime = if png { "image/png" } else { "image/jpeg" };
    Ok(Image {
        meta: json!({"path":path,"sha256":format!("{:x}",sha.finalize()),"extension":format!(".{ext}")}),
        #[cfg(target_os = "macos")]
        identity,
        bytes,
        mime,
    })
}

#[cfg(test)]
#[test]
fn mobile_douyin_restores_original_notes_music_and_numbered_covers() {
    let fixture = tempfile::tempdir().unwrap();
    let app = dunce::canonicalize(fixture.path()).unwrap();
    let host = Host::open(&app).unwrap();
    let root = app.join("手机操作");
    std::fs::create_dir(&root).unwrap();
    let name = format!("{:x}.json", Sha256::digest(root.to_str().unwrap()));
    let project = Project {
        id: "phoneProject".into(),
        root: root.clone(),
        anchor: ambient(&root).unwrap(),
        name,
    };
    assert_eq!(
        host.preferences().unwrap()["selectedMusicId"],
        "bgm-yuchuan"
    );
    let music = host
        .music(&json!({"add":{"name":"测试配乐","artist":"示例","version":""}}))
        .unwrap();
    assert_eq!(music["music"].as_array().unwrap().len(), 4);
    assert_eq!(host.preferences().unwrap(), music);
    let cover = root.join("0.png");
    image::DynamicImage::new_rgb8(2, 3).save(&cover).unwrap();
    assert_eq!(
        numbered(&root, &project.anchor).unwrap(),
        vec![cover.clone()]
    );
    let id = Uuid::new_v4().to_string();
    let snapshot = image(&cover, false).unwrap();
    let note = json!({"id":id,"name":"旧稿","images":[snapshot.meta],"status":"queued"});
    let state = json!({"notes":[note],"productions":[{"id":"one","bar":"preserved"}]});
    host.save(
        &host.projects,
        &host.path.join("projects"),
        &project.name,
        &state,
    )
    .unwrap();
    let workspace = host.workspace(&project).unwrap();
    assert_eq!(workspace["notes"][0]["name"], "旧稿");
    assert_eq!(workspace["binding"]["name"], "mobile-douyin");
    assert_eq!(
        host.project_state(&project).unwrap()["productions"],
        state["productions"]
    );
    let (bytes, mime) = host.preview(&project, &id).unwrap();
    assert_eq!(bytes, std::fs::read(&cover).unwrap());
    assert_eq!(mime, "image/png");
    image::DynamicImage::new_rgb8(5, 3).save(&cover).unwrap();
    assert!(host.preview(&project, &id).is_err());
    std::fs::write(root.join("other.txt"), "other").unwrap();
    assert!(numbered(&root, &project.anchor).is_err());
    #[cfg(unix)]
    {
        let outside = app.join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::copy(&cover, outside.join("0.png")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("linked")).unwrap();
        assert!(image_at(&root, &project.anchor, &root.join("linked/0.png"), false).is_err());
    }
}
