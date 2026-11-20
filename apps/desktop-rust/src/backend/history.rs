use super::{error, json_response, state_json, Backend, Body};
use crate::workspace::history;
use http_body_util::{BodyExt, Limited, StreamBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    header::{self, HeaderValue},
    Response, StatusCode, Uri,
};
use serde_json::Value;
use std::{collections::HashMap, sync::Arc};
use tokio::io::AsyncReadExt;

pub(super) fn watch_visual_turn(backend: &Arc<Backend>, thread: &str, turn: &Value) {
    let Some(turn) = turn.as_str().filter(|turn| !turn.is_empty()) else {
        return;
    };
    let key = (thread.to_owned(), turn.to_owned());
    let Ok(mut pending) = backend.visual_pending.lock() else {
        return;
    };
    if !pending.insert(key.clone()) {
        return;
    }
    drop(pending);
    let backend = Arc::downgrade(backend);
    tokio::spawn(async move {
        wait_for_visual_turn(&backend, &key.0, &key.1).await;
        if let Some(backend) = backend.upgrade() {
            if let Ok(mut pending) = backend.visual_pending.lock() {
                pending.remove(&key);
            }
        }
    });
}

async fn wait_for_visual_turn(backend: &std::sync::Weak<Backend>, thread: &str, turn: &str) {
    let Some(active) = backend.upgrade() else {
        return;
    };
    let session = thread.to_owned();
    let setup = tokio::task::spawn_blocking(move || {
        let link = crate::conversations::visual_link(&active.engine, &session).ok()??;
        let server = active.engine.server().ok()?;
        Some((server, link))
    })
    .await;
    let Ok(Some((server, link))) = setup else {
        return;
    };
    let mut events = server.subscribe();
    if server
        .owned_turn(thread)
        .is_some_and(|owned| owned.id == turn)
    {
        let terminal = tokio::time::timeout(std::time::Duration::from_secs(900), async {
            loop {
                let event = events.recv().await.ok()?;
                if event.is_null() {
                    return None;
                }
                if event["method"] == "turn/completed"
                    && event["params"]["threadId"] == thread
                    && event["params"]["turn"]["id"] == turn
                {
                    return Some(event["params"]["turn"]["status"] == "completed");
                }
            }
        })
        .await;
        if matches!(terminal, Ok(Some(false)) | Err(_)) {
            return;
        }
    }
    let Some(backend) = backend.upgrade() else {
        return;
    };
    if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
        return;
    }
    let thread = thread.to_owned();
    let turn = turn.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        let meta = server.request("thread/read", serde_json::json!({"threadId":thread,"includeTurns":false}))?;
        if meta["thread"]["id"] != thread || meta["thread"]["cwd"] != link["cwd"] {
            return Err("原生图片会话归属不一致".to_owned());
        }
        let page = server.request("thread/turns/list", serde_json::json!({"threadId":thread,"limit":1,"sortDirection":"desc","itemsView":"full"}))?;
        if let Some(result) = page["data"].as_array().into_iter().flatten().find(|row| row["id"] == turn) {
            crate::visual_output::adopt_turn(&backend.engine, &backend.workspace, &link, &meta["thread"]["cwd"], result)?;
        }
        Ok::<(), String>(())
    }).await;
    if !matches!(result, Ok(Ok(()))) {
        eprintln!("原生图片后台保存未确认，将在打开会话时重新核对");
    }
}

pub(super) enum Change {
    SaveReply,
    Confirm,
    Continue,
    TrashPreview,
    Trash,
    VisualStart,
}

pub(super) enum IngestAction { Preview, Apply, Recover }

pub(super) fn ingest_route(path: &str) -> Option<(&str, IngestAction)> {
    let (project, action) = path.strip_prefix("/api/projects/")?.split_once('/')?;
    if !crate::conversations::is_thread_id(project) {
        return None;
    }
    match action {
        "ingest/preview" => Some((project, IngestAction::Preview)),
        "ingest/recover" => Some((project, IngestAction::Recover)),
        "ingest" => Some((project, IngestAction::Apply)),
        _ => None,
    }
}

pub(super) async fn ingest(
    backend: Arc<Backend>,
    project: String,
    action: IngestAction,
    body: Incoming,
) -> Response<Body> {
    let body = match Limited::new(body, history::ingest::REQUEST_LIMIT).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "正文请求过大"),
    };
    let input = match serde_json::from_slice::<Value>(&body) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "正文请求格式无效"),
    };
    let result = tokio::task::spawn_blocking(move || {
        let _guard = backend.native_mutation.lock().map_err(|_| "项目正文暂不可写".to_owned())?;
        let result = match action {
            IngestAction::Preview => history::ingest::preview(&backend.workspace, &project, &input),
            IngestAction::Apply => history::ingest::apply(&backend.workspace, &project, &input),
            IngestAction::Recover => history::ingest::recover(&backend.workspace, &project),
        };
        result.map_err(|error| error.to_string())
    }).await;
    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "正文导入未完成"),
    }
}

pub(super) async fn change(
    backend: Arc<Backend>,
    action: Change,
    body: Incoming,
) -> Response<Body> {
    let limit = if matches!(&action, Change::VisualStart) {
        2 * 1024 * 1024
    } else {
        16 * 1024
    };
    let body = match Limited::new(body, limit).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "创作记录请求过大"),
    };
    let data: Value = match serde_json::from_slice(&body) {
        Ok(data) => data,
        Err(_) => return error(StatusCode::BAD_REQUEST, "创作记录请求格式无效"),
    };
    let result = tokio::task::spawn_blocking(move || {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "创作记录暂不可写")?;
        let fields = data.as_object().ok_or("创作记录请求格式无效")?;
        let read = |name: &str| {
            data[name]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or("缺少创作记录编号")
        };
        match action {
            Change::SaveReply if fields.len() == 3 || (fields.len() == 4 && fields.contains_key("before")) => {
                let (thread, turn, item) = (read("threadId")?, read("turnId")?, read("itemId")?);
                let before = fields.get("before").map(|cursor| {
                    cursor.as_str().filter(|value| crate::conversations::valid_history_cursor(value)).ok_or("会话分页位置无效")
                }).transpose()?;
                let (text, project) =
                    crate::conversations::saved_reply(&backend.engine, thread, turn, item, before)?;
                history::save_reply(
                    &backend.workspace,
                    project.as_deref(),
                    thread,
                    turn,
                    item,
                    &text,
                )
                .map_err(|error| error.to_string())
            }
            Change::Confirm if fields.len() == 2 => {
                history::confirm(&backend.workspace, read("projectId")?, read("id")?)
                    .map_err(|error| error.to_string())
            }
            Change::TrashPreview if fields.len() == 2 => {
                history::trash_preview(&backend.workspace, read("projectId")?, read("id")?)
                    .map_err(|error| error.to_string())
            }
            Change::Trash if fields.len() == 4 && data["confirm"] == true => {
                history::trash_item(&backend.workspace, read("projectId")?, read("id")?, read("revision")?)
                    .map_err(|error| error.to_string())
            }
            Change::Continue if fields.len() == 3 => {
                let (project, id, request_id) =
                    (read("projectId")?, read("id")?, read("requestId")?);
                let (cwd, attachment) = history::continuation(&backend.workspace, project, id)
                    .map_err(|error| error.to_string())?;
                crate::conversations::sending::continue_from_history(
                    &backend.engine,
                    &backend.workspace,
                    &cwd,
                    project,
                    id,
                    request_id,
                    attachment,
                )
            }
            Change::VisualStart => crate::visual::start(&backend.engine, &backend.workspace, &data),
            _ => Err("创作记录请求格式无效".into()),
        }
    })
    .await;
    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "创作记录写入失败"),
    }
}

pub(super) async fn handle(backend: Arc<Backend>, uri: &Uri) -> Response<Body> {
    if uri.path() == "/api/history" {
        return state_json(backend, |backend| history::list(&backend.workspace)).await;
    }
    let Some(query) = uri
        .query()
        .and_then(|query| tauri::Url::parse(&format!("http://localhost/?{query}")).ok())
    else {
        return error(StatusCode::BAD_REQUEST, "缺少创作记录编号");
    };
    let mut fields: HashMap<_, _> = query.query_pairs().into_owned().collect();
    let (Some(project), Some(id)) = (fields.remove("projectId"), fields.remove("id")) else {
        return error(StatusCode::BAD_REQUEST, "缺少创作记录编号");
    };
    if !crate::conversations::is_thread_id(&project) || id.is_empty() || id.len() > 4096 {
        return error(StatusCode::BAD_REQUEST, "创作记录编号无效");
    }
    if uri.path() == "/api/history/detail" {
        return state_json(backend, move |backend| {
            history::detail(&backend.workspace, &project, &id)
        })
        .await;
    }
    if uri.path() == "/api/visual/history" {
        return state_json(backend, move |backend| {
            crate::visual::restore(&backend.workspace, &project, &id).map_err(Into::into)
        })
        .await;
    }
    let Some(name) = fields.remove("name") else {
        return error(StatusCode::BAD_REQUEST, "缺少成品文件名");
    };
    let download = fields.get("download").is_some_and(|value| value == "1");
    match tokio::task::spawn_blocking(move || {
        let (file, mime) = history::file(&backend.workspace, &project, &id, &name)
            .map_err(|error| error.to_string())?;
        let size = file.metadata().map_err(|error| error.to_string())?.len();
        Ok::<_, String>((file, size, name, mime))
    })
    .await
    {
        Ok(Ok((file, size, name, mime))) => file_response(file, size, &name, mime, download),
        Ok(Err(message)) => error(StatusCode::NOT_FOUND, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "成品文件不可读取"),
    }
}

pub(super) fn file_response(
    file: std::fs::File,
    size: u64,
    name: &str,
    mime: Option<&'static str>,
    download: bool,
) -> Response<Body> {
    let file = tokio::fs::File::from_std(file);
    let stream = futures_util::stream::unfold((file, size), |(mut file, remaining)| async move {
        if remaining == 0 {
            return None;
        }
        let mut buffer = vec![0; remaining.min(128 * 1024) as usize];
        let read = file
            .read(&mut buffer)
            .await
            .ok()
            .filter(|read| *read != 0)?;
        buffer.truncate(read);
        Some((
            Ok(Frame::data(Bytes::from(buffer))),
            (file, remaining - read as u64),
        ))
    });
    let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
    let headers = response.headers_mut();
    let attachment = download || mime.is_none();
    let mime = if attachment {
        "application/octet-stream"
    } else {
        mime.unwrap_or("application/octet-stream")
    };
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    if attachment {
        let filename =
            percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
        if let Ok(value) =
            HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{filename}"))
        {
            headers.insert(header::CONTENT_DISPOSITION, value);
        }
    }
    response
}
