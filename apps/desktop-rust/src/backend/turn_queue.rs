use super::{error, json_response, Backend, Body};
use crate::{
    codex::AppServer,
    conversations::{is_thread_id, sending},
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex, Weak},
};
use tokio::sync::{broadcast, oneshot};

type Rows = HashMap<String, QueueEntry>;

pub(super) struct Queues {
    rows: Mutex<Rows>,
    file: PathBuf,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct QueueEntry {
    pending: Option<Queued>,
    cancelled: Option<Value>,
}

#[derive(Serialize, Deserialize)]
struct Queued {
    id: String,
    previous: String,
    input: Value,
    #[serde(skip)]
    cancel: Option<oneshot::Sender<()>>,
    failure: Option<String>,
    dispatching: bool,
}

impl Queued {
    fn summary(&self) -> Value {
        json!({"id":self.id,"expectedTurnId":self.previous,"input":self.input,"unconfirmed":self.dispatching})
    }
}

pub(super) fn open(root: &Path) -> Result<Queues, Box<dyn std::error::Error>> {
    let file = root.join("conversation-queued-drafts.json");
    let mut rows: Rows = match fs::symlink_metadata(&file) {
        Ok(meta) if meta.is_file() && dunce::canonicalize(&file)? == file => {
            serde_json::from_slice(&fs::read(&file)?)?
        }
        Ok(_) => return Err("待发送消息记录指向其他位置".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => HashMap::new(),
        Err(error) => return Err(error.into()),
    };
    for row in rows.values_mut().filter_map(|entry| entry.pending.as_mut()) {
        row.failure.get_or_insert_with(|| {
            if row.dispatching {
                "工作台已重开，待发送消息的提交状态未确认，请核对原会话".into()
            } else {
                "工作台已重开，待发送消息未自动执行".into()
            }
        });
    }
    Ok(Queues {
        rows: Mutex::new(rows),
        file,
    })
}

impl Queues {
    fn save(&self, rows: &Rows) -> Result<(), String> {
        let data = serde_json::to_value(rows).map_err(|error| error.to_string())?;
        crate::workspace::write_json(&self.file, &data).map_err(|error| error.to_string())
    }

    pub(super) fn confirm_submission(&self, thread: &str, id: &str) -> Result<(), String> {
        let mut rows = self.rows.lock().map_err(|_| "排队状态不可用")?;
        let Some(receipt) = rows
            .get_mut(thread)
            .and_then(|entry| entry.cancelled.as_mut())
            .filter(|row| row["id"] == id && row["unconfirmed"] == true)
        else {
            return Ok(());
        };
        let previous = receipt.clone();
        receipt["unconfirmed"] = false.into();
        receipt["restorePending"] = false.into();
        if let Err(message) = self.save(&rows) {
            rows.get_mut(thread).unwrap().cancelled = Some(previous);
            return Err(message);
        }
        Ok(())
    }
}

pub(super) fn snapshot(backend: &Backend, thread: &str) -> Result<Value, String> {
    let rows = backend.queues.rows.lock().map_err(|_| "排队状态不可用")?;
    let entry = rows.get(thread);
    let mut state = match entry.and_then(|entry| entry.pending.as_ref()) {
        Some(queued) if queued.failure.is_some() => {
            json!({"queued":null,"failed":queued.summary(),"error":queued.failure})
        }
        Some(queued) => json!({"queued":queued.summary()}),
        None => json!({"queued":null}),
    };
    if let Some(cancelled) = entry.and_then(|entry| entry.cancelled.as_ref()) {
        if cancelled["restorePending"] == true || cancelled["unconfirmed"] == true {
            state["cancelled"] = cancelled.clone();
        }
    }
    Ok(state)
}

pub(super) fn waiting(backend: &Backend, thread: &str) -> Result<bool, String> {
    let rows = backend.queues.rows.lock().map_err(|_| "排队状态不可用")?;
    Ok(rows
        .get(thread)
        .and_then(|entry| entry.pending.as_ref())
        .is_some_and(|row| row.failure.is_none()))
}

pub(super) fn thread<'a>(method: &Method, path: &'a str) -> Option<&'a str> {
    if !matches!(*method, Method::GET | Method::POST | Method::DELETE) {
        return None;
    }
    path.strip_prefix("/api/conversations/")?
        .strip_suffix("/queue")
        .filter(|id| is_thread_id(id))
}

pub(super) async fn request(
    backend: Arc<Backend>,
    thread: String,
    request: Request<Incoming>,
) -> Response<Body> {
    let method = request.method().clone();
    if method == Method::GET {
        return match snapshot(&backend, &thread) {
            Ok(state) => json_response(StatusCode::OK, state),
            Err(message) => error(StatusCode::SERVICE_UNAVAILABLE, &message),
        };
    }
    if method == Method::DELETE {
        let query = request.uri().query();
        let restored = query.and_then(|query| query.strip_suffix("&restored=1"));
        let id = match restored.or(query) {
            None => None,
            Some(query) => match query.strip_prefix("id=").filter(|id| is_thread_id(id)) {
                Some(id) => Some(id.to_owned()),
                None => return error(StatusCode::BAD_REQUEST, "待发送消息编号无效"),
            },
        };
        let restored = restored.is_some();
        return match tokio::task::spawn_blocking(move || {
            if restored {
                acknowledge_restored(&backend, &thread, id.as_deref().unwrap_or_default())
            } else {
                cancel(&backend, &thread, id.as_deref())
            }
        })
        .await
        {
            Ok(Ok(value)) => json_response(StatusCode::OK, value),
            Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
            Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "无法取消队列"),
        };
    }
    let Ok(body) = Limited::new(request.into_body(), 2 * 1024 * 1024)
        .collect()
        .await
    else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "排队消息过大");
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "排队消息参数无效");
    };
    let scheduled = tokio::task::spawn_blocking(move || {
        let (id, job) = schedule(&backend, &thread, payload)?;
        // Registration and ownership of the observer outlive the HTTP response.
        if let Some(job) = job {
            tokio::spawn(observe(Arc::downgrade(&backend), thread, job));
        }
        Ok::<String, String>(id)
    })
    .await;
    match scheduled {
        Ok(Ok(id)) => json_response(StatusCode::OK, json!({"queued":true,"id":id})),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "无法登记待发送消息"),
    }
}

struct Job {
    id: String,
    previous: String,
    legacy_key: Option<String>,
    server: Arc<AppServer>,
    events: broadcast::Receiver<Value>,
    cancelled: oneshot::Receiver<()>,
}

fn schedule(
    backend: &Backend,
    thread: &str,
    mut payload: Value,
) -> Result<(String, Option<Job>), String> {
    let previous = payload["expectedTurnId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("请确认当前回合编号")?
        .to_owned();
    let mut input = payload["input"].take();
    sending::validate_queue(&input)?;
    let input_fields = input.as_object_mut().ok_or("排队消息参数无效")?;
    let submission = input_fields
        .entry("submissionId")
        .or_insert_with(|| uuid::Uuid::new_v4().to_string().into());
    let id = submission
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("消息提交编号无效")?
        .to_owned();
    let _guard = backend
        .native_mutation
        .lock()
        .map_err(|_| "会话操作暂不可用")?;
    {
        let rows = backend.queues.rows.lock().map_err(|_| "排队状态不可用")?;
        if let Some(entry) = rows.get(thread) {
            if let Some(queued) = &entry.pending {
                if queued.id == id
                    && queued.previous == previous
                    && queued.input == input
                    && queued.failure.is_none()
                {
                    return Ok((id, None));
                }
                return Err("已有一条待发送消息，请先取消或等待发送".into());
            }
            if entry
                .cancelled
                .as_ref()
                .is_some_and(|queued| queued["id"] == id)
            {
                return Err("此条排队消息已取消，请取回原稿后重新排队".into());
            }
        }
    }
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let (server, legacy_key) = sending::queue_target(&backend.engine, &backend.workspace, thread, &previous)?;
    let events = server.subscribe();
    let mut rows = backend.queues.rows.lock().map_err(|_| "排队状态不可用")?;
    let (cancel, cancelled) = oneshot::channel();
    rows.entry(thread.into()).or_default().pending = Some(Queued {
        id: id.clone(),
        previous: previous.clone(),
        input,
        cancel: Some(cancel),
        failure: None,
        dispatching: false,
    });
    if let Err(message) = backend.queues.save(&rows) {
        rows.get_mut(thread).unwrap().pending = None;
        return Err(message);
    }
    Ok((
        id.clone(),
        Some(Job {
            id,
            previous,
            legacy_key,
            server,
            events,
            cancelled,
        }),
    ))
}

fn cancel(backend: &Backend, thread: &str, id: Option<&str>) -> Result<Value, String> {
    let _guard = backend
        .native_mutation
        .lock()
        .map_err(|_| "会话操作暂不可用")?;
    let mut rows = backend.queues.rows.lock().map_err(|_| "排队状态不可用")?;
    let entry = rows.get_mut(thread);
    if let Some(previous) = entry
        .as_ref()
        .and_then(|entry| entry.cancelled.as_ref())
        .filter(|row| id.is_some_and(|id| row["id"] == id))
    {
        return Ok(json!({"cancelled":true,"queued":previous}));
    }
    if id.is_some_and(|id| {
        entry
            .as_ref()
            .and_then(|entry| entry.pending.as_ref())
            .is_none_or(|queued| queued.id != id)
    }) {
        return Err("待发送消息已变化，请刷新后查看".into());
    }
    let Some(entry) = entry else {
        return Ok(json!({"cancelled":true,"queued":null}));
    };
    let Some(queued) = entry.pending.take() else {
        return Ok(json!({"cancelled":true,"queued":null}));
    };
    let mut summary = queued.summary();
    summary["restorePending"] = true.into();
    let prior = entry.cancelled.replace(summary.clone());
    if let Err(message) = backend.queues.save(&rows) {
        let entry = rows.get_mut(thread).unwrap();
        entry.pending = Some(queued);
        entry.cancelled = prior;
        return Err(message);
    }
    if let Some(cancel) = queued.cancel {
        let _ = cancel.send(());
    }
    Ok(json!({"cancelled":true,"queued":summary}))
}

fn acknowledge_restored(backend: &Backend, thread: &str, id: &str) -> Result<Value, String> {
    let _guard = backend
        .native_mutation
        .lock()
        .map_err(|_| "会话操作暂不可用")?;
    let mut rows = backend.queues.rows.lock().map_err(|_| "排队状态不可用")?;
    let receipt = rows
        .get_mut(thread)
        .and_then(|entry| entry.cancelled.as_mut())
        .filter(|receipt| receipt["id"] == id)
        .ok_or("取回记录已变化")?;
    let previous = receipt["restorePending"].take();
    receipt["restorePending"] = false.into();
    if let Err(message) = backend.queues.save(&rows) {
        rows.get_mut(thread).unwrap().cancelled.as_mut().unwrap()["restorePending"] = previous;
        return Err(message);
    }
    Ok(json!({"restored":true}))
}

async fn observe(backend: Weak<Backend>, thread: String, mut job: Job) {
    loop {
        let Some(backend) = backend.upgrade() else {
            return;
        };
        let (worker_thread, id, previous, server, legacy_key) = (
            thread.clone(),
            job.id.clone(),
            job.previous.clone(),
            job.server.clone(),
            job.legacy_key.clone(),
        );
        match tokio::task::spawn_blocking(move || {
            drain(&backend, &worker_thread, &id, &previous, &server, legacy_key.as_deref())
        })
        .await
        {
            Ok(false) => (),
            _ => return,
        }
        loop {
            let event = tokio::select! {
                _ = &mut job.cancelled => return,
                event = job.events.recv() => event,
            };
            match event {
                Ok(event)
                    if event.is_null()
                        || (event["params"]["threadId"] == thread
                            && ((event["method"] == "turn/completed"
                                && event["params"]["turn"]["id"] == job.previous)
                                || (event["method"] == "thread/status/changed"
                                    && event["params"]["status"]["type"] == "idle"))) =>
                {
                    break
                }
                Ok(_) => (),
                Err(broadcast::error::RecvError::Lagged(_)) => break,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }
}

fn drain(
    backend: &Arc<Backend>,
    thread: &str,
    id: &str,
    previous: &str,
    server: &Arc<AppServer>,
    legacy_key: Option<&str>,
) -> bool {
    let Ok(_guard) = backend.native_mutation.lock() else {
        return true;
    };
    if backend.closing.load(Ordering::Acquire) {
        return true;
    }
    let input = backend.queues.rows.lock().ok().and_then(|rows| {
        rows.get(thread)
            .and_then(|entry| entry.pending.as_ref())
            .filter(|row| row.id == id)
            .map(|row| row.input.clone())
    });
    let Some(input) = input else {
        return true;
    };
    let result = if !server.connected() {
        Err("连接已变化，待发送消息未自动重试".into())
    } else {
        match sending::ready_for_queued_turn(&backend.engine, server, thread) {
            Ok(false) => return false,
            Ok(true) => reserve(backend, thread).and_then(|()| {
                if backend.closing.load(Ordering::Acquire) {
                    return Err("工作台正在关闭，待发送消息未自动执行".into());
                }
                if legacy_key.is_none() {
                    super::products::bind_conversation_tool(backend, thread, input["workingMode"] == "plan")?;
                    super::research_conversation::bind(backend, thread)?;
                }
                sending::queued_turn(
                    &backend.engine,
                    &backend.workspace,
                    thread,
                    &input,
                    server,
                    previous,
                    &backend.closing,
                    legacy_key,
                    &|server, id, project, key, writable| super::products::bind_legacy_conversation_tool(backend, server, id, project, key, writable),
                    &|server, legacy, read_only| super::browser_automation::bind(backend, server, thread, legacy, read_only),
                )
            }),
            Err(message) => Err(message),
        }
    };
    let Ok(mut rows) = backend.queues.rows.lock() else {
        return true;
    };
    match result {
        Ok(value) => {
            let pending = rows.get_mut(thread).and_then(|entry| entry.pending.take());
            if backend.queues.save(&rows).is_err() {
                if let Some(mut row) = pending {
                    row.failure = Some("下一轮已发送，但排队记录未能更新，请核对原会话".into());
                    rows.get_mut(thread).unwrap().pending = Some(row);
                }
            }
            server.publish_conversation_event(
                "conversation/queueStarted",
                json!({"threadId":thread,"turnId":value["turnId"]}),
            );
            super::history::watch_visual_turn(backend, thread, &value["turnId"]);
        }
        Err(message) => {
            if let Some(row) = rows
                .get_mut(thread)
                .and_then(|entry| entry.pending.as_mut())
            {
                row.failure = Some(message.clone());
                row.dispatching = message.starts_with(sending::QUEUE_UNCONFIRMED);
            }
            let _ = backend.queues.save(&rows);
            server.publish_conversation_event(
                "conversation/queueFailed",
                json!({"threadId":thread,"message":message,"input":input}),
            );
        }
    }
    true
}

fn reserve(backend: &Backend, thread: &str) -> Result<(), String> {
    let mut rows = backend.queues.rows.lock().map_err(|_| "排队状态不可用")?;
    rows.get_mut(thread)
        .and_then(|entry| entry.pending.as_mut())
        .ok_or("排队消息已变化")?
        .dispatching = true;
    backend.queues.save(&rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reopening_keeps_queued_drafts_without_registering_a_sender() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let id = "00000000-0000-4000-8000-000000000101";
        let thread = "00000000-0000-4000-8000-000000000102";
        let mut rows = HashMap::from([(
            thread.to_owned(),
            QueueEntry {
                pending: Some(Queued {
                    id: id.into(),
                    previous: "previous".into(),
                    input: json!({"text":"重开后可以取回","submissionId":id}),
                    cancel: None,
                    failure: None,
                    dispatching: false,
                }),
                cancelled: None,
            },
        )]);
        let queues = open(&root).unwrap();
        for dispatching in [false, true] {
            rows.get_mut(thread)
                .unwrap()
                .pending
                .as_mut()
                .unwrap()
                .dispatching = dispatching;
            queues.save(&rows).unwrap();
            let reopened = open(&root).unwrap();
            let saved = reopened.rows.lock().unwrap();
            let queued = saved[thread].pending.as_ref().unwrap();
            assert_eq!(queued.input["text"], "重开后可以取回");
            assert_eq!(queued.summary()["unconfirmed"], dispatching);
            assert!(queued.failure.as_ref().unwrap().contains(if dispatching {
                "提交状态未确认"
            } else {
                "未自动执行"
            }));
            assert!(queued.cancel.is_none());
        }
    }

    #[test]
    fn a_confirmed_submission_retires_the_uncertain_receipt() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let queues = open(&root).unwrap();
        let rows = HashMap::from([(
            "thread".into(),
            QueueEntry {
                pending: None,
                cancelled: Some(
                    json!({"id":"submission","unconfirmed":true,"restorePending":false}),
                ),
            },
        )]);
        queues.save(&rows).unwrap();
        let queues = open(&root).unwrap();
        queues.confirm_submission("thread", "unrelated").unwrap();
        assert_eq!(
            queues.rows.lock().unwrap()["thread"]
                .cancelled
                .as_ref()
                .unwrap()["unconfirmed"],
            true
        );
        queues.confirm_submission("thread", "submission").unwrap();
        let reopened = open(&root).unwrap();
        assert_eq!(
            reopened.rows.lock().unwrap()["thread"]
                .cancelled
                .as_ref()
                .unwrap()["unconfirmed"],
            false
        );
    }
}
