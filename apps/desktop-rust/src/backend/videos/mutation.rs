use super::*;
use crate::file_identity::Identity;
use http_body_util::Limited;
use sha2::{Digest, Sha256};
use std::io::Write;
use uuid::Uuid;

mod jobs;
mod locking;
mod model;
mod shots;
mod sources;
mod subtitles;
mod uploads;
mod voice;
pub(super) use jobs::render;
pub(super) use model::{handle as model, model_available};
pub(super) use uploads::upload;
#[cfg(test)]
pub(super) use voice::check_routes as check_voice_routes;
pub(super) use voice::handle as voice;

const BAD_INPUT: Failure = (StatusCode::BAD_REQUEST, "视频项目信息无效");
const REVISION: Failure = (StatusCode::CONFLICT, "内容已更新，请刷新后再操作");
const BUSY: Failure = (StatusCode::CONFLICT, "视频仍有执行中或待核对的任务");
const WRITE_FAILED: Failure = (StatusCode::INTERNAL_SERVER_ERROR, "视频项目保存失败");
const NOT_WRITABLE: Failure = (StatusCode::FORBIDDEN, "请在候选工作台的项目副本中保存视频");
const PRESET_UNAVAILABLE: Failure = (StatusCode::SERVICE_UNAVAILABLE, "手绘预设资源暂不可用");
const FIELDS: &[&str] = &[
    "title",
    "brief",
    "audience",
    "template",
    "ratio",
    "targetSeconds",
];

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    let limit = match &action {
        Action::Captions(_) => 1024 * 1024,
        Action::Update(_) => MAX_DOCUMENT as usize,
        _ => 256 * 1024,
    };
    let Ok(body) = Limited::new(body, limit).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "视频项目设置超过大小限制");
    };
    let Ok(data) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return error(BAD_INPUT.0, BAD_INPUT.1);
    };
    let Some(project) = data["projectId"].as_str().filter(|id| is_thread_id(id)) else {
        return error(BAD_INPUT.0, BAD_INPUT.1);
    };
    let project = project.to_owned();
    match tokio::task::spawn_blocking(move || match action {
        Action::Create => {
            create(&backend, &project, &data).map(|value| (StatusCode::CREATED, value))
        }
        Action::Update(id) => {
            update(&backend, &project, &id, &data).map(|value| (StatusCode::OK, value))
        }
        Action::Captions(id) => {
            subtitles::import(&backend, &project, &id, &data).map(|value| (StatusCode::OK, value))
        }
        Action::AddTopic(id) => {
            add_topic(&backend, &project, &id, &data).map(|value| (StatusCode::OK, value))
        }
        Action::Source(id) => {
            sources::add(&backend, &project, &id, &data).map(|value| (StatusCode::OK, value))
        }
        _ => unreachable!("read action dispatched as a mutation"),
    })
    .await
    {
        Ok(Ok((status, value))) => json_response(status, value),
        Ok(Err((status, message))) => error(status, message),
        Err(_) => error(WRITE_FAILED.0, WRITE_FAILED.1),
    }
}

fn validate_fields(data: &Value, additional: &[&str]) -> Result<(), Failure> {
    let fields = data.as_object().ok_or(BAD_INPUT)?;
    if fields.keys().any(|key| {
        key != "projectId" && !FIELDS.contains(&key.as_str()) && !additional.contains(&key.as_str())
    }) {
        return Err((StatusCode::BAD_REQUEST, "此入口只接受视频项目设置"));
    }
    Ok(())
}

fn settings(document: &mut Value, input: &Value) -> Result<(), Failure> {
    for (key, max) in [("title", 200), ("brief", 20000), ("audience", 500)] {
        if let Some(value) = input.get(key) {
            let text = value
                .as_str()
                .filter(|text| text.encode_utf16().count() <= max)
                .map(str::trim)
                .filter(|text| key == "brief" || !text.is_empty())
                .ok_or(BAD_INPUT)?;
            document[key] = json!(text);
        }
    }
    for key in ["template", "ratio", "targetSeconds", "drawingTool"] {
        if let Some(value) = input.get(key) {
            document[key] = value.clone();
        }
    }
    if let Some(template) = input["template"]
        .as_str()
        .filter(|template| *template != "handdraw")
    {
        let object = document.as_object_mut().ok_or(INVALID)?;
        for key in [
            "drawingActions",
            "drawingLabels",
            "drawingStyle",
            "drawingOverlays",
            "drawingTool",
        ] {
            object.remove(key);
        }
        if template == "characters" {
            object.remove("music");
        }
    }
    if !matches!(
        document["template"].as_str(),
        Some("handdraw" | "material" | "characters")
    ) || !matches!(document["ratio"].as_str(), Some("16:9" | "9:16"))
        || (document["template"] == "material" && document["ratio"] != "16:9")
        || !document["targetSeconds"]
            .as_f64()
            .is_some_and(|value| (10.0..=1800.0).contains(&value))
        || document
            .get("drawingTool")
            .is_some_and(|value| !matches!(value.as_str(), Some("hand" | "none")))
    {
        return Err((StatusCode::BAD_REQUEST, "模板、画幅、时长或画笔选项无效"));
    }
    Ok(())
}

fn create(backend: &Backend, project: &str, input: &Value) -> Result<Value, Failure> {
    validate_fields(input, &["handdrawPreset", "submissionId"])?;
    if input.get("title").is_none() {
        return Err(BAD_INPUT);
    }
    let id = match input.get("submissionId") {
        Some(value) => value
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or(BAD_INPUT)?
            .to_owned(),
        None => Uuid::new_v4().to_string(),
    };
    let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
    let mut record = json!({
        "version":1,"id":id,"projectId":project,"title":"","brief":"",
        "audience":"关注 AI 实践的普通读者","template":"characters","ratio":"16:9","targetSeconds":60,
        "revision":1,"status":"draft","createdAt":now,"updatedAt":now,
        "sources":[],"shots":[],"assets":[],"referenceAssetIds":[],"captions":[],"jobs":[],"outputs":[]
    });
    settings(&mut record, input)?;
    let preset = if let Some(name) = input.get("handdrawPreset") {
        if name != "xili-notes-v1" || record["template"] != "handdraw" || record["ratio"] != "16:9"
        {
            return Err((StatusCode::BAD_REQUEST, "本人手绘预设需要横版手绘模板"));
        }
        true
    } else {
        false
    };
    let (owner, identity) = writable_project(backend, project)?;
    let root = owner.join("video");
    match fs::create_dir(&root) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(WRITE_FAILED),
    }
    let root_identity = directory_identity(&root)?;
    let destination = root.join(&id);
    match fs::symlink_metadata(&destination) {
        Ok(_) => return existing_created(&destination, project, &id, &record, preset),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err(WRITE_FAILED),
    }
    let staging = tempfile::Builder::new()
        .prefix(".creating-")
        .tempdir_in(&root)
        .map_err(|_| WRITE_FAILED)?;
    if preset {
        install_preset(
            backend.engine.runtime.resources(),
            staging.path(),
            &mut record,
        )?;
    }
    crate::workspace::write_json(&staging.path().join("project.json"), &record)
        .map_err(|_| WRITE_FAILED)?;
    verify_project(backend, project, &owner, &identity)?;
    if !same_directory(&root, &root_identity)? {
        return Err(NOT_WRITABLE);
    }
    match fs::rename(staging.path(), &destination) {
        Ok(()) => Ok(record),
        Err(_) if fs::symlink_metadata(&destination).is_ok() => {
            existing_created(&destination, project, &id, &record, preset)
        }
        Err(_) => Err(WRITE_FAILED),
    }
}

fn existing_created(
    destination: &Path,
    project: &str,
    id: &str,
    record: &Value,
    preset: bool,
) -> Result<Value, Failure> {
    let saved = document(destination, project, id).map_err(|_| REVISION)?;
    if saved["revision"] == 1
        && FIELDS.iter().all(|field| saved[*field] == record[*field])
        && (saved["drawingStyle"]["preset"] == "xili-notes-v1") == preset
    {
        Ok(saved)
    } else {
        Err(REVISION)
    }
}

fn update(backend: &Backend, project: &str, id: &str, input: &Value) -> Result<Value, Failure> {
    validate_fields(
        input,
        &[
            "revision",
            "drawingTool",
            "shots",
            "drawingActions",
            "drawingOverlays",
            "music",
        ],
    )?;
    mutate(
        backend,
        project,
        id,
        revision(input["revision"].as_u64())?,
        |saved, _| apply_update(saved, input).map(|()| None),
    )
}

fn apply_update(saved: &mut Value, input: &Value) -> Result<(), Failure> {
    settings(saved, input)?;
    if saved["drawingStyle"]["preset"] == "xili-notes-v1"
        && (saved["template"] != "handdraw" || saved["ratio"] != "16:9")
    {
        return Err((StatusCode::BAD_REQUEST, "本人手绘预设需要横版手绘模板"));
    }
    if let Some(music) = input.get("music") {
        if !music.is_null() {
            return Err(BAD_INPUT);
        }
        saved.as_object_mut().ok_or(INVALID)?.remove("music");
    }
    let notebook_changed = shots::update_notebook(saved, input)?;
    if let Some(shots) = input.get("shots") {
        shots::replace(saved, shots)?;
    } else if notebook_changed {
        shots::verify_timeline(saved, saved["shots"].as_array().ok_or(INVALID)?)?;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn handdraw_editor_saves_visual_updates_and_removes_only_music_binding() {
    let picture = "30d63d27-6691-4344-8e4a-ca01eab91af0";
    let shot = "70ada7c5-4062-4a68-a45c-08a530a8285f";
    let frame = json!({"x":0.1,"y":0.1,"w":0.4,"h":0.4});
    let mut record = json!({
        "title":"手绘视频","template":"handdraw","ratio":"16:9","targetSeconds":30,
        "assets":[{"id":picture,"kind":"image"},{"id":"audio","kind":"audio"},{"id":"music","kind":"audio"}],
        "audioAssetId":"audio","music":{"assetId":"music","gain":0.16},
        "shots":[{"id":shot,"narration":"原旁白","imagePrompt":"原画面","seconds":8}]
    });
    let actions = json!([{"id":"subject","assetId":picture,"start":0,"end":3,"sceneEnd":8,
        "drawingFrame":frame,"drawingParts":[{"id":"主体","polygon":[[0,0],[1,0],[0,1]]}],
        "settleFrame":frame,"settleEnd":4,"drawingSpeed":1.5}]);
    let overlays = json!([{"id":"note","kind":"handwriting","start":4,"drawEnd":5,"end":7,
        "text":"实际改动","color":"#123456","frame":frame}]);
    let mut shots = record["shots"].clone();
    shots[0]["imagePrompt"] = json!("同时保存的新画面描述");
    apply_update(
        &mut record,
        &json!({"shots":shots,"drawingActions":actions,"drawingOverlays":overlays}),
    )
    .unwrap();
    assert_eq!(record["drawingActions"][0]["settleEnd"].as_f64(), Some(4.0));
    assert_eq!(record["drawingOverlays"][0]["size"].as_f64(), Some(38.0));
    assert_eq!(record["shots"][0]["imagePrompt"], "同时保存的新画面描述");
    apply_update(&mut record, &json!({"music":null})).unwrap();
    assert!(record.get("music").is_none());
    assert_eq!(record["assets"].as_array().unwrap().len(), 3);
    assert_eq!(record["audioAssetId"], "audio");
    assert_eq!(record["drawingOverlays"][0]["text"], "实际改动");
    let base = record.clone();

    let overlapping = json!([{"id":"line","kind":"stroke","start":2,"drawEnd":3,"end":4,
        "frame":frame,"points":[[0,0],[1,1]]}]);
    assert!(apply_update(&mut record, &json!({"drawingOverlays":overlapping})).is_err());
    let mut other = base.clone();
    let foreign = json!([{"id":"image","kind":"image","start":4,"drawEnd":5,"end":7,
        "frame":frame,"assetId":"foreign"}]);
    assert!(apply_update(&mut other, &json!({"drawingOverlays":foreign})).is_err());
    let mut other = base;
    assert!(apply_update(&mut other, &json!({"music":{"assetId":"music","gain":0.1}})).is_err());
}

fn revision(value: Option<u64>) -> Result<u64, Failure> {
    value
        .filter(|value| (1..9_007_199_254_740_991).contains(value))
        .ok_or(BAD_INPUT)
}

fn mutate(
    backend: &Backend,
    project: &str,
    id: &str,
    revision: u64,
    apply: impl FnOnce(&mut Value, &Path) -> Result<Option<uploads::Staged>, Failure>,
) -> Result<Value, Failure> {
    let (owner, identity) = writable_project(backend, project)?;
    let root = owner.join("video").join(id);
    let video_identity = directory_identity(&root)?;
    let _lock = locking::acquire(&root)?;
    let mut saved = document(&root, project, id)?;
    if saved["revision"] != revision {
        return Err(REVISION);
    }
    if saved["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .any(|job| matches!(job["state"].as_str(), Some("running" | "unknown")))
    {
        return Err(BUSY);
    }
    let pending = apply(&mut saved, &root)?;
    saved["updatedAt"] = json!(crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?);
    saved["revision"] = json!(revision + 1);
    saved["status"] = json!(if saved["shots"]
        .as_array()
        .is_some_and(|shots| !shots.is_empty())
    {
        "planned"
    } else {
        "draft"
    });
    let object = saved.as_object_mut().ok_or(INVALID)?;
    object.remove("approval");
    object.remove("error");
    verify_project(backend, project, &owner, &identity)?;
    if !same_directory(&root, &video_identity)? {
        return Err(NOT_WRITABLE);
    }
    let published = pending.map(uploads::Staged::publish).transpose()?;
    if crate::workspace::write_json(&root.join("project.json"), &saved).is_err() {
        if let Some(published) = published {
            published.rollback();
        }
        return Err(WRITE_FAILED);
    }
    Ok(saved)
}

fn writable_project(backend: &Backend, id: &str) -> Result<(PathBuf, Identity), Failure> {
    let path = project_root(backend, id)?;
    let projects = backend.workspace.project_storage_root();
    let fixed = path == projects.join("业务资料/视频制作")
        && backend
            .workspace
            .registered_business("video", id)
            .map_err(|_| UNAVAILABLE)?
            .is_some_and(|value| {
                value["path"]
                    .as_str()
                    .is_some_and(|saved| Path::new(saved) == path)
            });
    if !fixed && path.parent() != Some(projects) {
        return Err(NOT_WRITABLE);
    }
    directory_identity(&path).map(|identity| (path, identity))
}

fn add_topic(backend: &Backend, project: &str, id: &str, input: &Value) -> Result<Value, Failure> {
    use crate::workspace::research::{read_active, Read};
    let job_id = input["jobId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or(BAD_INPUT)?;
    let index = input["index"]
        .as_u64()
        .and_then(|value| usize::try_from(value).ok())
        .ok_or(BAD_INPUT)?;
    let revision = revision(input["revision"].as_u64())?;
    let radar = research_project(backend)?;
    let job =
        read_active(&backend.workspace, &radar, Read::Job(job_id), None).map_err(|_| MISSING)?;
    let item = job["items"]
        .as_array()
        .and_then(|items| items.get(index))
        .ok_or(MISSING)?;
    let text = item["text"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .ok_or((
            StatusCode::BAD_REQUEST,
            "该采集记录尚未取得正文，请补充原文后使用",
        ))?;
    let title = item["title"]
        .as_str()
        .filter(|title| !title.trim().is_empty() && title.encode_utf16().count() <= 300)
        .ok_or(BAD_INPUT)?;
    let author = item["author"].as_str().unwrap_or("未取得");
    let observed = job["createdAt"].as_str().ok_or(INVALID)?;
    let text = format!("来源作者：{author}\n采集时间：{observed}\n\n{text}");
    if text.encode_utf16().count() > 100_000 {
        return Err((StatusCode::BAD_REQUEST, "资料正文过长，请先选择相关段落"));
    }
    let mut source = json!({"id":Uuid::new_v4().to_string(),"kind":"text","title":title,
        "text":text,"sha256":format!("{:x}", Sha256::digest(text.as_bytes()))});
    if let Some(raw) = item["url"].as_str().filter(|raw| !raw.is_empty()) {
        let parsed = tauri::Url::parse(raw)
            .ok()
            .filter(|url| {
                matches!(url.scheme(), "http" | "https")
                    && url.username().is_empty()
                    && url.password().is_none()
            })
            .ok_or(BAD_INPUT)?;
        source["kind"] = json!("link");
        source["url"] = json!(parsed.as_str());
    }
    sources::insert(backend, project, id, revision, source)
}

fn directory_identity(path: &Path) -> Result<Identity, Failure> {
    open_directory(path)?;
    let file = open_read_only(path).map_err(file_error)?;
    if !file.metadata().map_err(file_error)?.is_dir() {
        return Err(UNSAFE);
    }
    identify(&file).map_err(file_error)
}

fn same_directory(path: &Path, expected: &Identity) -> Result<bool, Failure> {
    let current = directory_identity(path)?;
    Ok(current.device == expected.device && current.inode == expected.inode)
}

fn verify_project(
    backend: &Backend,
    project: &str,
    owner: &Path,
    expected: &Identity,
) -> Result<(), Failure> {
    if project_root(backend, project)? != owner || !same_directory(owner, expected)? {
        return Err(NOT_WRITABLE);
    }
    Ok(())
}

fn install_preset(resources: &Path, root: &Path, record: &mut Value) -> Result<(), Failure> {
    let manifest =
        open_file(resources, "video/runtime-manifest.json").map_err(|_| PRESET_UNAVAILABLE)?;
    let manifest: Value =
        serde_json::from_reader(io::BufReader::new(manifest.take(4 * 1024 * 1024)))
            .map_err(|_| PRESET_UNAVAILABLE)?;
    let target = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("windows", "x86_64") => "win32-x64",
        _ => return Err(PRESET_UNAVAILABLE),
    };
    if manifest["version"] != 1 || manifest["available"] != true || manifest["target"] != target {
        return Err(PRESET_UNAVAILABLE);
    }
    fs::create_dir(root.join("assets")).map_err(|_| WRITE_FAILED)?;
    let mut assets = Vec::new();
    let mut references = Vec::new();
    for name in ["ip-hand", "ip-anchor", "identity", "style"] {
        let source = format!("tools/handdraw-production/assets/{name}.png");
        let file = open_file(resources, &source).map_err(|_| PRESET_UNAVAILABLE)?;
        let mut bytes = Vec::new();
        file.take(20 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| PRESET_UNAVAILABLE)?;
        let sha256 = format!("{:x}", Sha256::digest(&bytes));
        if bytes.is_empty()
            || bytes.len() > 20 * 1024 * 1024
            || manifest["files"][&source] != sha256
        {
            return Err(PRESET_UNAVAILABLE);
        }
        let id = Uuid::new_v4().to_string();
        let path = format!("assets/{id}.png");
        File::create_new(root.join(&path))
            .and_then(|mut file| {
                file.write_all(&bytes)?;
                file.sync_all()
            })
            .map_err(|_| WRITE_FAILED)?;
        assets.push(json!({"id":id,"kind":"image","path":path,"sha256":sha256,
            "bytes":bytes.len(),"createdAt":record["createdAt"]}));
        if name == "ip-hand" {
            record["drawingStyle"] = json!({"preset":"xili-notes-v1","hand":{
                "assetId":id,"nib":[136,98],"wrist":[465,520],"scale":0.28,"forearmToEdge":true
            }});
        } else {
            references.push(id);
        }
    }
    record["assets"] = json!(assets);
    record["referenceAssetIds"] = json!(references);
    Ok(())
}
