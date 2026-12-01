use super::{error, json_response, Backend, Body};
use crate::{
    conversations::is_thread_id,
    file_identity::{identify, open_read_only, Identity},
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

const NAMES: [&str; 2] = ["CLAUDE.md", "AGENTS.md"];
type Failure = (StatusCode, String);
type FileState = Option<(u64, Option<SystemTime>, bool)>;
pub(super) type Previews = HashMap<String, Plan>;

pub(super) struct Plan {
    project: String,
    identity: String,
    preview: Value,
    states: Vec<FileState>,
    expires: Instant,
}

pub(super) enum Action {
    Preview,
    Confirm,
    Receipt,
}

pub(super) fn route<'a>(method: &Method, path: &'a str) -> Option<(&'a str, Action)> {
    let (id, action) = path
        .strip_prefix("/api/projects/")?
        .split_once("/initialization/")?;
    if !is_thread_id(id) {
        return None;
    }
    Some((
        id,
        match (method, action) {
            (&Method::POST, "preview") => Action::Preview,
            (&Method::POST, "confirm") => Action::Confirm,
            (&Method::GET, "receipt") => Action::Receipt,
            _ => return None,
        },
    ))
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    project: String,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    let mut input = Value::Null;
    if matches!(action, Action::Confirm) {
        let Ok(body) = Limited::new(body, 4096).collect().await else {
            return error(StatusCode::BAD_REQUEST, "项目初始化确认不可读取");
        };
        input = serde_json::from_slice(&body.to_bytes()).unwrap_or(Value::Null);
    }
    match tokio::task::spawn_blocking(move || match action {
        Action::Preview => preview(&backend, &project),
        Action::Confirm => confirm(&backend, &project, &input),
        Action::Receipt => latest(&backend, &project),
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "项目初始化操作未完成"),
    }
}

fn conflict() -> Failure {
    (
        StatusCode::CONFLICT,
        "项目或规范文件已变化，请重新预览".into(),
    )
}
fn storage() -> Failure {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        "项目初始化回执无法读写".into(),
    )
}

fn registered(backend: &Backend, id: &str) -> Result<(Value, PathBuf, String, Identity), Failure> {
    let project = backend
        .workspace
        .projects()
        .map_err(|_| storage())?
        .into_iter()
        .find(|entry| entry["id"] == id)
        .ok_or((StatusCode::NOT_FOUND, "工作台未登记此项目".into()))?;
    let raw = Path::new(project["path"].as_str().ok_or_else(conflict)?);
    let root = dunce::canonicalize(raw).map_err(|_| conflict())?;
    let parent = dunce::canonicalize(raw.parent().ok_or_else(conflict)?).map_err(|_| conflict())?;
    if !root.is_dir() || !parent.is_dir() {
        return Err(conflict());
    }
    let stamp = |path: &Path| {
        open_read_only(path)
            .and_then(|file| identify(&file))
            .map_err(|_| conflict())
    };
    let dir = stamp(&root)?;
    let above = stamp(&parent)?;
    // This is the Electron receipt identity format.
    let identity = json!([
        project["id"],
        project["name"],
        project["primaryLanguage"],
        raw,
        root,
        parent,
        dir.device.to_string(),
        dir.inode.to_string(),
        above.device.to_string(),
        above.inode.to_string()
    ])
    .to_string();
    Ok((project, root, identity, dir))
}

fn open_registered(path: &Path, expected: &Identity) -> Result<Dir, Failure> {
    let dir = Dir::open_ambient_dir(path, ambient_authority()).map_err(|_| conflict())?;
    let actual = identify(&dir.try_clone().map_err(|_| conflict())?.into_std_file())
        .map_err(|_| conflict())?;
    if actual.device != expected.device || actual.inode != expected.inode {
        return Err(conflict());
    }
    Ok(dir)
}

fn state(dir: &Dir, name: &str) -> Result<FileState, Failure> {
    match dir.symlink_metadata(name) {
        Ok(meta) => Ok(Some((
            meta.len(),
            meta.modified().ok().map(|time| time.into_std()),
            meta.is_symlink(),
        ))),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(conflict()),
    }
}

fn states(dir: &Dir) -> Result<Vec<FileState>, Failure> {
    NAMES.iter().map(|name| state(dir, name)).collect()
}

fn template(project: &Value, file: &str) -> String {
    let clean = |field: &str| {
        project[field]
            .as_str()
            .unwrap_or_default()
            .replace(['\r', '\n', '\x60', '|'], " ")
            .trim()
            .to_owned()
    };
    let tool = if file == "CLAUDE.md" {
        "Claude Code"
    } else {
        "Codex"
    };
    let language = clean("primaryLanguage");
    let name = clean("name");
    let language = if language.is_empty() {
        "待补录"
    } else {
        &language
    };
    format!("# {name} — {tool} 项目说明\n\n## 项目概览\n\n**产品名**：{name}\n**定位**：待补录。\n**主要流程入口**：工作台中的本项目；具体流程待补录。\n**用户语言**：{language}。\n\n## 项目坐标\n\n| 类别 | 入口 |\n|---|---|\n| 项目根目录 | 本文件所在目录（./） |\n| 工作台登记 | 工作台「项目管理」中的本项目 |\n| Claude Code 规范 | ./CLAUDE.md |\n| Codex 规范 | ./AGENTS.md |\n\n坐标只记录固定入口；实际进度以当前项目中的记录为准。知识库和外部 Echo 登记由项目所有者独立维护。\n\n## 技术栈\n\n待项目所有者补录：语言、框架和核心依赖。\n\n## 项目专属护栏\n\n遵守当前执行环境中的全局规则。在修改项目之前读取本项目现有规范；项目独有约束由项目所有者补录。\n")
}

fn preview(backend: &Backend, id: &str) -> Result<Value, Failure> {
    let (project, path, identity, stamp) = registered(backend, id)?;
    let dir = open_registered(&path, &stamp)?;
    let snapshot = states(&dir)?;
    let files = NAMES.iter().zip(&snapshot).map(|(name, state)| {
        if state.is_some() {
            json!({"name":name,"action":"preserve","content":"已有规范保留原样，请由项目所有者审阅。"})
        } else {
            json!({"name":name,"action":"create","content":template(&project, name)})
        }
    }).collect::<Vec<_>>();
    if registered(backend, id)?.2 != identity || states(&dir)? != snapshot {
        return Err(conflict());
    }
    let key = Uuid::new_v4().to_string();
    let result = json!({"id":key,"projectId":id,"projectName":project["name"],"registered":true,"files":files});
    let now = Instant::now();
    let mut plans = backend
        .project_initializations
        .lock()
        .map_err(|_| storage())?;
    plans.retain(|_, plan| plan.expires > now && plan.project != id);
    plans.insert(
        key,
        Plan {
            project: id.into(),
            identity,
            preview: result.clone(),
            states: snapshot,
            expires: now + Duration::from_secs(600),
        },
    );
    Ok(result)
}

fn receipts(backend: &Backend) -> PathBuf {
    backend.engine.app_data.join("project-initialization")
}
fn hash(text: &[u8]) -> String {
    format!("{:x}", Sha256::digest(text))
}

fn confirm(backend: &Backend, id: &str, input: &Value) -> Result<Value, Failure> {
    let key = input["previewId"]
        .as_str()
        .filter(|value| is_thread_id(value))
        .ok_or_else(conflict)?;
    if input["confirm"] != true {
        return Err(conflict());
    }
    let plan = {
        let mut plans = backend
            .project_initializations
            .lock()
            .map_err(|_| storage())?;
        if !plans
            .get(key)
            .is_some_and(|plan| plan.project == id && plan.expires > Instant::now())
        {
            return Err(conflict());
        }
        plans.remove(key).ok_or_else(conflict)?
    };
    let dir = receipts(backend);
    fs::create_dir_all(&dir).map_err(|_| storage())?;
    if dunce::canonicalize(&dir).ok().as_deref() != Some(dir.as_path()) {
        return Err(storage());
    }
    let receipt_id = Uuid::new_v4().to_string();
    let receipt_path = dir.join(format!("{receipt_id}.json"));
    let now = crate::workspace::timestamp().map_err(|_| storage())?;
    let mut receipt = json!({"id":receipt_id,"projectId":id,"status":"conflict","created":[],"preserved":[],
        "createdAt":now,"identity":plan.identity,"error":"操作未完成，请重新打开检查实际结果。"});
    crate::workspace::write_json(&receipt_path, &receipt).map_err(|_| storage())?;
    let mut created = Vec::new();
    let mut preserved = Vec::new();
    let result = (|| -> Result<(), Failure> {
        let (_, folder, identity, stamp) = registered(backend, id)?;
        let root = open_registered(&folder, &stamp)?;
        if identity != plan.identity || states(&root)? != plan.states {
            return Err(conflict());
        }
        for (name, rule) in NAMES
            .iter()
            .zip(plan.preview["files"].as_array().ok_or_else(conflict)?)
        {
            if registered(backend, id)?.2 != plan.identity {
                return Err(conflict());
            }
            if rule["action"] == "preserve" {
                preserved.push(*name);
                continue;
            }
            let content = rule["content"].as_str().ok_or_else(conflict)?.as_bytes();
            let mut options = OpenOptions::new();
            options
                .write(true)
                .create_new(true)
                .follow(FollowSymlinks::No);
            let mut file = root.open_with(name, &options).map_err(|_| conflict())?;
            created.push(json!({"name":name,"sha256":hash(content)}));
            receipt["created"] = json!(created);
            receipt["preserved"] = json!(preserved);
            receipt["status"] = json!("partial");
            crate::workspace::write_json(&receipt_path, &receipt).map_err(|_| storage())?;
            file.write_all(content)
                .and_then(|_| file.sync_all())
                .map_err(|_| storage())?;
            if registered(backend, id)?.2 != plan.identity
                || rule_hash(&root, name) != Some(hash(content))
            {
                return Err(conflict());
            }
        }
        Ok(())
    })();
    receipt["created"] = json!(created);
    receipt["preserved"] = json!(preserved);
    if let Err((_, message)) = result {
        receipt["status"] = json!(if created.is_empty() {
            "conflict"
        } else {
            "partial"
        });
        receipt["error"] = json!(message);
    } else {
        receipt["status"] = json!("completed");
        receipt.as_object_mut().ok_or_else(storage)?.remove("error");
    }
    crate::workspace::write_json(&receipt_path, &receipt).map_err(|_| storage())?;
    receipt
        .as_object_mut()
        .ok_or_else(storage)?
        .remove("identity");
    Ok(receipt)
}

fn latest(backend: &Backend, id: &str) -> Result<Value, Failure> {
    let (_, path, identity, stamp) = registered(backend, id)?;
    let entries = match fs::read_dir(receipts(backend)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Value::Null),
        Err(_) => return Err(storage()),
    };
    let mut best: Option<Value> = None;
    for entry in entries {
        let entry = entry.map_err(|_| storage())?;
        let path = entry.path();
        if !path
            .file_stem()
            .and_then(|name| name.to_str())
            .is_some_and(is_thread_id)
            || path.extension().and_then(|ext| ext.to_str()) != Some("json")
            || !entry.file_type().map_err(|_| storage())?.is_file()
        {
            continue;
        }
        let value: Value = serde_json::from_reader(open_read_only(&path).map_err(|_| storage())?)
            .map_err(|_| storage())?;
        if value["projectId"] == id
            && best.as_ref().and_then(|value| value["createdAt"].as_str())
                < value["createdAt"].as_str()
        {
            best = Some(value);
        }
    }
    let Some(mut value) = best else {
        return Ok(Value::Null);
    };
    let root = open_registered(&path, &stamp)?;
    let mut verified = value["identity"] == identity && value["status"] == "completed";
    for item in value["preserved"].as_array().ok_or_else(storage)? {
        let name = item
            .as_str()
            .filter(|name| NAMES.contains(name))
            .ok_or_else(storage)?;
        verified &= state(&root, name)?.is_some();
    }
    for item in value["created"].as_array().ok_or_else(storage)? {
        let name = item["name"]
            .as_str()
            .filter(|name| NAMES.contains(name))
            .ok_or_else(storage)?;
        verified &= rule_hash(&root, name).is_some_and(|content| item["sha256"] == content);
    }
    value
        .as_object_mut()
        .ok_or_else(storage)?
        .remove("identity");
    value["verified"] = json!(verified);
    Ok(value)
}

fn rule_hash(root: &Dir, name: &str) -> Option<String> {
    use std::io::Read;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = root.open_with(name, &options).ok()?;
    if !file
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() <= 16384)
    {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(16385).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= 16384).then(|| hash(&bytes))
}
