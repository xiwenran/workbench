use crate::file_identity::export_directory_is_current;
use super::{
    child,
    feishu::ProjectAnchor,
    import_confirm::legacy_writer_idle,
    local::{dir_identity, open_child},
    sources::{move_checked, registered_source_ids},
};
use crate::{
    backend::{error, json_response, Backend, Body},
    conversations::is_thread_id,
    file_identity::{identify, Identity},
    workspace::write_record_checked,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Request, Response, StatusCode, Uri};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{self, Read},
    sync::{atomic::Ordering, Arc},
};

const MAX_STATE: usize = 512 * 1024;
const MAX_REVISION: u64 = 9_007_199_254_740_991;
const STATE: &str = "workspace.json";
const LOCK: &str = "workspace-write.lock";
const PENDING: &str = ".workspace-save-pending";
const RECOVERY: &str = ".workspace-recovery";
const PRIOR: &str = "previous.json";
const NEXT: &str = "next.json";

type WriteError = (StatusCode, String);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteInput {
    expected_revision: u64,
    state: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DraftState {
    schema_version: u8,
    source_ids: Vec<String>,
    active_topic: String,
    selected_note_key: String,
    accounts: Vec<Account>,
    windows: Vec<Window>,
    interval_min: u16,
    start_date: String,
    assignments: Option<HashMap<String, Assignment>>,
    topic_overrides: Option<HashMap<String, String>>,
    note_drafts: Option<HashMap<String, NoteDraft>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account {
    id: Option<String>,
    label: String,
    platform: String,
    store_group: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Window {
    start: String,
    end: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Assignment {
    xhs: String,
    dy: String,
    time: String,
    #[serde(rename = "manual")]
    _manual: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NoteDraft {
    title: String,
    body: String,
    tags: Vec<String>,
    image_indexes: Vec<u64>,
    #[serde(rename = "skipped")]
    _skipped: bool,
}

fn valid_text(value: &str, max: usize, empty: bool) -> bool {
    value.encode_utf16().count() <= max
        && (empty || !value.trim().is_empty())
        && !value.contains('\0')
}

fn valid_window(value: &str) -> bool {
    matches!(value.as_bytes(), [a, b, b':', c, d] if [a,b,c,d].into_iter().all(u8::is_ascii_digit))
}

pub(super) fn validate(state: &Value, sources: Option<&HashSet<String>>) -> Result<(), String> {
    if serde_json::to_vec(state)
        .map_err(|_| "工作草稿无法编码")?
        .len()
        > MAX_STATE
    {
        return Err("工作草稿超过 512 KiB，请缩小范围".into());
    }
    let draft: DraftState =
        serde_json::from_value(state.clone()).map_err(|_| "工作草稿格式不正确")?;
    if draft.source_ids.len() > 50
        || sources.is_some_and(|sources| draft.source_ids.iter().any(|id| !sources.contains(id)))
    {
        return Err("工作草稿含其他项目或未登记的素材目录".into());
    }
    if draft.schema_version != 1
        || !(1..=1440).contains(&draft.interval_min)
        || !valid_text(&draft.active_topic, 2000, true)
        || !valid_text(&draft.selected_note_key, 2000, true)
        || !valid_text(&draft.start_date, 20, true)
        || draft.accounts.len() > 200
        || draft.windows.len() > 10
        || draft.accounts.iter().any(|item| {
            !matches!(item.platform.as_str(), "xiaohongshu" | "douyin")
                || !valid_text(&item.label, 200, false)
                || !valid_text(&item.store_group, 200, true)
                || item
                    .id
                    .as_deref()
                    .is_some_and(|id| !valid_text(id, 200, false))
        })
        || draft
            .windows
            .iter()
            .any(|item| !valid_window(&item.start) || !valid_window(&item.end))
    {
        return Err("工作草稿版本、账号或排期参数不正确".into());
    }
    if draft.assignments.iter().flatten().any(|(key, item)| {
        !valid_text(key, 2000, false)
            || !valid_text(&item.xhs, 200, true)
            || !valid_text(&item.dy, 200, true)
            || !valid_text(&item.time, 100, true)
    }) || draft
        .topic_overrides
        .iter()
        .flatten()
        .any(|(key, topic)| !valid_text(key, 2000, false) || !valid_text(topic, 2000, true))
        || draft.note_drafts.iter().flatten().any(|(key, item)| {
            !valid_text(key, 2000, false)
                || !valid_text(&item.title, 1000, true)
                || !valid_text(&item.body, 30000, true)
                || item.tags.iter().any(|tag| tag.encode_utf16().count() > 200)
                || item.image_indexes.iter().any(|index| *index > MAX_REVISION)
        })
    {
        return Err("排期条目、主题或笔记草稿格式不正确".into());
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
struct Version {
    identity: Identity,
    bytes: Vec<u8>,
}

fn file_version(dir: &Dir, name: &str) -> Result<Option<Version>, String> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = match dir.open_with(name, &options) {
        Ok(file) => file.into_std(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("发布草稿文件无法读取".into()),
    };
    let identity = identify(&file).map_err(|_| "发布草稿文件身份无法读取")?;
    if identity.links != 1 || !file.metadata().is_ok_and(|info| info.is_file()) {
        return Err("发布草稿文件并非独立普通文件".into());
    }
    let mut bytes = Vec::new();
    file.take(4 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "发布草稿文件无法读取")?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err("原发布草稿文件超出读取范围".into());
    }
    Ok(Some(Version { identity, bytes }))
}

fn existing(dir: Option<&Dir>) -> Result<(Option<Version>, Value), String> {
    let before = dir
        .map(|dir| {
            if child(dir, PENDING)?.is_some() {
                return Err(
                    "排期草稿正在保存或有待恢复的旧版本，请核对 .zhifa/.workspace-save-pending"
                        .into(),
                );
            }
            file_version(dir, STATE)
        })
        .transpose()?
        .flatten();
    let value: Value = before
        .as_ref()
        .map(|file| serde_json::from_slice(&file.bytes))
        .transpose()
        .map_err(|_| "发布草稿格式无效")?
        .unwrap_or_else(|| json!({"revision":0,"state":null}));
    let revision = value["revision"]
        .as_u64()
        .filter(|revision| *revision <= MAX_REVISION)
        .ok_or("发布草稿版本无效")?;
    let state = value.get("state").ok_or("发布草稿格式无效")?;
    if !state.is_null() {
        validate(state, None).map_err(|_| "原发布草稿格式有误，已保留原文件")?;
    }
    Ok((before, json!({"revision":revision,"state":state})))
}

pub(in crate::backend) fn read(backend: &Backend, project: &str) -> Result<Value, String> {
    let owner = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let root = owner.open_directory()?;
    let planning = child(&root, ".zhifa")?;
    let planning_id = planning.as_ref().map(dir_identity).transpose()?;
    let (_, value) = existing(planning.as_ref())?;
    if !owner.current(backend, project)
        || planning_id
            .as_ref()
            .is_some_and(|id| !export_directory_is_current(&owner.path().join(".zhifa"), id))
    {
        return Err("发布工作区已变化，请重新读取".into());
    }
    Ok(value)
}

fn open_lock(dir: &Dir, create: bool) -> Result<(File, Identity), String> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(create)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NONBLOCK);
    }
    let file = dir
        .open_with(LOCK, &options)
        .map_err(|_| "排期草稿写入锁无法读取")?
        .into_std();
    let identity = identify(&file).map_err(|_| "排期草稿写入锁无法核对")?;
    if identity.links != 1 || !file.metadata().is_ok_and(|data| data.is_file()) {
        return Err("排期草稿写入锁不是工作区内的普通文件".into());
    }
    Ok((file, identity))
}

fn commit(
    owner: &ProjectAnchor,
    input: WriteInput,
    current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    current()?;
    let root = owner.open_directory()?;
    let planning = open_child(&root, ".zhifa", true)?.ok_or("发布草稿目录无法建立")?;
    let planning_id = dir_identity(&planning)?;
    let path = owner.path().join(".zhifa");
    if !export_directory_is_current(&path, &planning_id) {
        return Err("发布草稿目录已变化，请重新读取".into());
    }
    let (lock, lock_id) = open_lock(&planning, true)?;
    lock.try_lock()
        .map_err(|_| "其他工作台窗口正在保存排期草稿，请刷新后重试")?;
    let (before, previous) = existing(Some(&planning))?;
    let revision = previous["revision"].as_u64().ok_or("发布草稿版本无效")?;
    if revision != input.expected_revision || revision == MAX_REVISION {
        return Err("工作草稿已变化或已达到版本上限，请刷新后重试".into());
    }
    let next = json!({"revision":revision+1,"state":input.state});
    let bytes = serde_json::to_vec(&next).map_err(|_| "工作草稿无法编码")?;
    let ready = || -> Result<(), String> {
        current()?;
        if !export_directory_is_current(&path, &planning_id)
            || open_lock(&planning, false)?.1 != lock_id
        {
            return Err("发布草稿目录或写入锁已变化".into());
        }
        Ok(())
    };
    replace(&planning, &path, revision, before.as_ref(), &bytes, ready)?;
    Ok(next)
}

fn replace(
    planning: &Dir,
    path: &std::path::Path,
    revision: u64,
    before: Option<&Version>,
    bytes: &[u8],
    ready: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    ready()?;
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    planning
        .create_dir_with(PENDING, &builder)
        .map_err(|_| "排期草稿恢复目录无法建立，请核对原文件")?;
    let stage = child(planning, PENDING)?.ok_or("排期草稿恢复目录不可读取")?;
    let stage_id = dir_identity(&stage)?;
    let verify = || -> Result<(), String> {
        ready()?;
        if !export_directory_is_current(&path.join(PENDING), &stage_id) {
            return Err("排期草稿恢复目录已变化".into());
        }
        Ok(())
    };
    if let Err(error) = write_record_checked(&stage, NEXT, bytes, None, || {
        verify().map_err(io::Error::other)
    }) {
        let _ = stage.remove_open_dir();
        return Err(format!("排期草稿暂存未确认：{error}"));
    }
    let staged = file_version(&stage, NEXT)?.ok_or("排期草稿暂存文件已变化")?;
    if staged.bytes != bytes {
        return Err(format!("排期草稿暂存内容已变化，请核对 .zhifa/{PENDING}"));
    }
    let mut displaced = None;
    let mut published = false;
    let result = (|| -> Result<(), String> {
        verify()?;
        if let Some(before) = before {
            move_checked(planning, &stage, STATE, PRIOR, &before.identity)?;
            displaced = file_version(&stage, PRIOR)?;
            if displaced.as_ref() != Some(before) {
                return Err("发现其他窗口已更新排期草稿".into());
            }
        }
        verify()?;
        move_checked(&stage, planning, NEXT, STATE, &staged.identity)?;
        published = true;
        verify()?;
        if file_version(planning, STATE)?.as_ref() != Some(&staged) {
            return Err("本次保存后草稿文件已变化".into());
        }
        Ok(())
    })();
    if let Err(error) = result {
        let rollback = (|| -> Result<(), String> {
            if published {
                if file_version(planning, STATE)?.as_ref() != Some(&staged) {
                    return Err("新版文件已变化".into());
                }
                move_checked(planning, &stage, STATE, NEXT, &staged.identity)?;
            }
            if let Some(prior) = &displaced {
                if file_version(&stage, PRIOR)?.as_ref() != Some(prior) {
                    return Err("原文件暂存后已变化".into());
                }
                move_checked(&stage, planning, PRIOR, STATE, &prior.identity)?;
            }
            remove_staged(&stage, NEXT, &staged)?;
            stage
                .remove_open_dir()
                .map_err(|_| "恢复目录仍有待核对文件".into())
        })();
        return Err(if rollback.is_ok() {
            error
        } else {
            format!("{error}。保留现场，请核对 .zhifa/{PENDING}")
        });
    }
    let finish = || -> Result<(), String> {
        verify()?;
        if let Some(prior) = &displaced {
            match planning.create_dir_with(RECOVERY, &builder) {
                Ok(()) => (),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(_) => return Err("草稿恢复目录无法建立".into()),
            }
            let previous = child(planning, RECOVERY)?.ok_or("草稿恢复目录不可读取")?;
            let backup = format!("revision-{revision}-{}.json", uuid::Uuid::new_v4());
            let recovery_id = dir_identity(&previous)?;
            if !export_directory_is_current(&path.join(RECOVERY), &recovery_id)
                || file_version(&stage, PRIOR)?.as_ref() != Some(prior)
            {
                return Err("草稿恢复文件或目录已变化".into());
            }
            move_checked(&stage, &previous, PRIOR, &backup, &prior.identity)?;
            if file_version(&previous, &backup)?.as_ref() != Some(prior) {
                return Err("草稿恢复文件回读不一致".into());
            }
        }
        stage
            .remove_open_dir()
            .map_err(|_| "草稿恢复暂存目录未能关闭")?;
        ready()?;
        if file_version(planning, STATE)?.as_ref() != Some(&staged) {
            return Err("新草稿位置或内容已变化".into());
        }
        Ok(())
    };
    finish()
        .map_err(|error| format!("{error}。请核对原工作区的 .zhifa/{PENDING} 或 .zhifa/{RECOVERY}"))
}

fn remove_staged(dir: &Dir, name: &str, expected: &Version) -> Result<(), String> {
    if file_version(dir, name)?.as_ref() != Some(expected) {
        return Err(format!("恢复文件身份已变化，请核对 .zhifa/{PENDING}"));
    }
    dir.remove_file(name)
        .map_err(|_| format!("恢复文件无法移除，请核对 .zhifa/{PENDING}"))
}

fn bad(message: impl Into<String>) -> WriteError {
    (StatusCode::BAD_REQUEST, message.into())
}
fn conflict(message: String) -> WriteError {
    (StatusCode::CONFLICT, message)
}

pub(in crate::backend) fn save(
    backend: &Backend,
    project: &str,
    value: Value,
) -> Result<Value, WriteError> {
    let input: WriteInput =
        serde_json::from_value(value).map_err(|_| bad("排期草稿保存参数无效"))?;
    let owner = ProjectAnchor::open(backend, project)?;
    let current = || {
        if backend.closing.load(Ordering::Acquire) || !owner.current(backend, project) {
            return Err("发布工作区已变化或正在关闭，请重新读取".into());
        }
        legacy_writer_idle(backend)
    };
    current().map_err(conflict)?;
    let sources = registered_source_ids(&owner).map_err(conflict)?;
    validate(&input.state, Some(&sources)).map_err(bad)?;
    commit(&owner, input, &current).map_err(conflict)
}

fn query_project(uri: &Uri) -> Result<Option<String>, String> {
    let Some(query) = uri.query() else {
        return Ok(None);
    };
    let url = url::Url::parse(&format!("http://127.0.0.1/?{query}"))
        .map_err(|_| "发布工作区查询参数无效")?;
    let params: Vec<_> = url.query_pairs().collect();
    match params.as_slice() {
        [(key, value)] if key == "projectId" && is_thread_id(value) => Ok(Some(value.to_string())),
        _ => Err("发布工作区编号无效".into()),
    }
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    request: Request<Incoming>,
) -> Response<Body> {
    let requested = match query_project(request.uri()) {
        Ok(project) => project,
        Err(reason) => return error(StatusCode::BAD_REQUEST, &reason),
    };
    let write = if request.method() == Method::PUT {
        let Ok(body) = Limited::new(request.into_body(), 2_000_000).collect().await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "排期草稿参数过大");
        };
        let Ok(Value::Object(mut value)) = serde_json::from_slice(&body.to_bytes()) else {
            return error(StatusCode::BAD_REQUEST, "排期草稿参数格式无效");
        };
        let project = match value.remove("projectId") {
            None => requested,
            Some(Value::String(project))
                if is_thread_id(&project) && requested.as_ref().is_none_or(|id| id == &project) =>
            {
                Some(project)
            }
            _ => return error(StatusCode::BAD_REQUEST, "发布工作区编号不一致"),
        };
        (project, Some(Value::Object(value)))
    } else {
        (requested, None)
    };
    let (Some(project), input) = write else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    match tokio::task::spawn_blocking(move || match input {
        Some(input) => save(&backend, &project, input),
        None => read(&backend, &project).map_err(conflict),
    })
    .await
    {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err((status, reason))) => error(status, &reason),
        Err(_) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "排期草稿操作未确认，请读取当前版本",
        ),
    }
}

#[cfg(test)]
#[test]
fn publishing_workspace_save_preserves_current_revision_on_conflict() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let owner = ProjectAnchor::fixture(&root);
    let source = "10111213-1415-4617-8819-202122232425";
    let state = json!({"schemaVersion":1,"sourceIds":[source],"activeTopic":"主题","selectedNoteKey":"主题/1",
        "accounts":[{"label":"账号","platform":"xiaohongshu","storeGroup":"店铺"}],
        "windows":[{"start":"08:00","end":"20:30"}],"intervalMin":15,"startDate":"2026-11-20",
        "assignments":{"主题/1":{"xhs":"账号","dy":"","time":"08:15","manual":true}},
        "topicOverrides":{},"noteDrafts":{"主题/1":{"title":"原图文","body":"原正文","tags":["主题"],"imageIndexes":[2,0],"skipped":false}}});
    let allowed = HashSet::from([source.to_owned()]);
    validate(&state, Some(&allowed)).unwrap();
    assert!(validate(&state, Some(&HashSet::new())).is_err());
    let input = |revision, state| WriteInput {
        expected_revision: revision,
        state,
    };
    let saved = commit(&owner, input(0, state.clone()), &|| Ok(())).unwrap();
    assert_eq!(saved, json!({"revision":1,"state":state}));
    let dir = child(&owner.open_directory().unwrap(), ".zhifa")
        .unwrap()
        .unwrap();
    let mut changed = state.clone();
    changed["activeTopic"] = json!("另一个窗口");
    assert!(commit(&owner, input(0, changed.clone()), &|| Ok(())).is_err());
    let (held, _) = open_lock(&dir, false).unwrap();
    held.try_lock().unwrap();
    assert!(commit(&owner, input(1, changed.clone()), &|| Ok(())).is_err());
    drop(held);
    let calls = std::cell::Cell::new(0);
    assert!(commit(&owner, input(1, changed.clone()), &|| {
        calls.set(calls.get() + 1);
        if calls.get() == 1 {
            Ok(())
        } else {
            Err("模拟提交前工作区变化".into())
        }
    })
    .is_err());
    assert_eq!(existing(Some(&dir)).unwrap().1, saved);

    let planning = root.join(".zhifa");
    let draft = planning.join(STATE);
    let original = std::fs::read(&draft).unwrap();
    let damaged = br#"{"revision":1,"state":{"schemaVersion":1}}"#;
    std::fs::write(&draft, damaged).unwrap();
    assert!(commit(&owner, input(1, changed.clone()), &|| Ok(())).is_err());
    assert_eq!(std::fs::read(&draft).unwrap(), damaged);
    std::fs::write(&draft, &original).unwrap();

    let displaced = root.join("displaced");
    assert!(commit(&owner, input(1, changed.clone()), &|| {
        if std::fs::read_to_string(&draft).is_ok_and(|text| text.contains("另一个窗口")) {
            std::fs::rename(&planning, &displaced).unwrap();
            return Err("模拟新文件发布后目录移动".into());
        }
        Ok(())
    })
    .is_err());
    assert_eq!(std::fs::read(displaced.join(STATE)).unwrap(), original);
    std::fs::rename(displaced, &planning).unwrap();

    let updated = commit(&owner, input(1, changed.clone()), &|| Ok(())).unwrap();
    let updated_bytes = std::fs::read(&draft).unwrap();
    assert_eq!(updated["revision"], 2);
    let mut backups = std::fs::read_dir(planning.join(RECOVERY)).unwrap();
    let backup = backups.next().unwrap().unwrap().path();
    assert_eq!(std::fs::read(backup).unwrap(), original);
    assert!(backups.next().is_none());

    let legacy = json!({"revision":3,"state":state});
    let legacy_bytes = serde_json::to_vec(&legacy).unwrap();
    assert!(commit(&owner, input(2, changed), &|| {
        if !draft.exists() && planning.join(PENDING).join(PRIOR).exists() {
            std::fs::write(&draft, &legacy_bytes).unwrap();
        }
        Ok(())
    })
    .is_err());
    assert_eq!(std::fs::read(&draft).unwrap(), legacy_bytes);
    assert_eq!(
        std::fs::read(planning.join(PENDING).join(PRIOR)).unwrap(),
        updated_bytes
    );
}
