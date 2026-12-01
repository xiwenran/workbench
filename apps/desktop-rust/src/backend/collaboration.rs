use super::{Backend, Engine};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

mod handoff;
mod ledger;
mod outcomes;
mod previews;
mod tasks;

pub(crate) use previews::{direct_intent, record_direct_source};
pub(crate) use previews::{native_confirm, native_preview};

#[derive(Debug)]
pub(crate) struct CollaborationError {
    pub(crate) status: u16,
    pub(crate) message: String,
}

impl CollaborationError {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            message: message.into(),
        }
    }
    fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: 403,
            message: message.into(),
        }
    }
    fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: 409,
            message: message.into(),
        }
    }
    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            status: 503,
            message: message.into(),
        }
    }
}

type Result<T> = std::result::Result<T, CollaborationError>;

fn guard<T>(lock: &Mutex<T>) -> Result<MutexGuard<'_, T>> {
    lock.lock()
        .map_err(|_| CollaborationError::unavailable("协作账本暂不可用"))
}

fn fields(input: &Value, allowed: &[&str]) -> Result<()> {
    if input
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| allowed.contains(&key.as_str())))
    {
        Ok(())
    } else {
        Err(CollaborationError::invalid("协作请求包含无效或额外字段"))
    }
}

fn id(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|value| {
            (8..=160).contains(&value.len())
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
        .ok_or_else(|| CollaborationError::invalid("协作操作标识无效"))
}

fn revision(row: &Value, expected: &Value) -> Result<()> {
    if expected.as_u64().is_some() && row["revision"] == *expected {
        Ok(())
    } else {
        Err(CollaborationError::conflict("协作状态已变化，请刷新后确认"))
    }
}

fn bounded(value: &Value, limit: usize) -> Result<&str> {
    value
        .as_str()
        .filter(|text| {
            !text.trim().is_empty() && !text.contains('\0') && text.encode_utf16().count() <= limit
        })
        .ok_or_else(|| CollaborationError::invalid("协作请求文字无效"))
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn terminal(task: &Value) -> bool {
    matches!(
        task["executionState"].as_str(),
        Some("ended" | "stopped" | "blocked")
    )
}

fn now_ms() -> u64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as u64
}

fn now() -> String {
    time::OffsetDateTime::now_utc()
        .format(time::macros::format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
        ))
        .expect("date format is static")
}

fn access(engine: &Engine, thread: &str, controller: bool, historical: bool) -> Result<Value> {
    let link = crate::conversations::collaboration_link(engine, thread)
        .map_err(CollaborationError::unavailable)?
        .ok_or_else(|| CollaborationError::forbidden("当前会话没有独立协作入口"))?;
    if ["hostTask", "preparation", "chatAnalysis"]
        .iter()
        .any(|key| !link[*key].is_null())
        || controller && !link["collaboration"].is_null()
        || !historical
            && !link["controllerContinuation"].is_null()
            && link["controllerContinuation"]["state"] != "active"
    {
        return Err(CollaborationError::forbidden("当前会话没有独立协作入口"));
    }
    let native = engine
        .server()
        .and_then(|server| {
            server.request(
                "thread/read",
                json!({"threadId":thread,"includeTurns":false}),
            )
        })
        .map_err(CollaborationError::unavailable)?;
    if native["thread"]["id"] != thread
        || native["thread"]["cwd"] != link["cwd"]
        || !link["cwd"]
            .as_str()
            .is_some_and(|cwd| canonical(Path::new(cwd)))
    {
        return Err(CollaborationError::forbidden("会话目录或归属已变化"));
    }
    Ok(link)
}

fn canonical(path: &Path) -> bool {
    dunce::canonicalize(path).is_ok_and(|verified| verified.as_os_str() == path.as_os_str())
}

fn protected(path: &Path) -> bool {
    path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy().to_ascii_lowercase();
        name.starts_with(".env")
            || matches!(
                name.as_str(),
                ".ssh" | ".git" | ".codex" | ".claude" | ".agents" | ".aws" | "token" | "tokens"
            )
            || name.contains("credentials")
            || name.contains("secrets")
            || name.ends_with(".key")
            || name.ends_with(".pem")
    })
}

fn notify(engine: &Engine, task: &Value) {
    if let Ok(server) = engine.server() {
        for role in ["controllerThreadId", "executorThreadId"] {
            if let Some(thread) = task[role].as_str() {
                server.publish_conversation_event(
                    "conversation/collaborationUpdated",
                    json!({"threadId":thread,"taskId":task["taskId"],"revision":task["revision"]}),
                );
            }
        }
    }
}

static ROUTES: Mutex<()> = Mutex::new(());

pub(super) fn dispatch(
    backend: &Backend,
    thread: &str,
    action: &str,
    input: Value,
) -> Result<Value> {
    let engine = &backend.engine;
    let _serial = guard(&ROUTES)?;
    match action.split('/').collect::<Vec<_>>().as_slice() {
        [""] => snapshot(backend, thread),
        ["outcomes"] => outcomes::list(backend, thread),
        ["previews", preview] => previews::confirmation_preview(engine, thread, preview),
        ["prepare"] => previews::prepare(backend, thread, &input),
        ["claim-preview"] => previews::claim(engine, thread, &input),
        ["cancel-preview"] => previews::cancel(engine, thread, &input),
        ["confirm"] => Err(CollaborationError::forbidden(
            "请通过桌面确认窗口授权本次创建与派发",
        )),
        ["tasks", task, "messages"] => tasks::send(backend, thread, task, &input),
        ["tasks", task, "stop"] => tasks::stop(backend, thread, task, &input),
        ["tasks", task, "verify"] => tasks::verify(backend, thread, task, &input),
        ["questions", question, "answer"] => tasks::answer(backend, thread, question, &input),
        ["tasks", task, "outcomes", "prepare"] => outcomes::prepare(engine, thread, task, &input),
        ["tasks", task, "outcomes", "save"] => outcomes::save(backend, thread, task, &input),
        _ => Err(CollaborationError {
            status: 404,
            message: "协作入口不存在".into(),
        }),
    }
}

fn snapshot(backend: &Backend, thread: &str) -> Result<Value> {
    let engine = &backend.engine;
    let link = access(engine, thread, false, true)?;
    handoff::recover_controller(backend, thread)?;
    handoff::recover_executor(backend, thread)?;
    let natural = if link["collaboration"].is_null()
        && (link["controllerContinuation"].is_null()
            || link["controllerContinuation"]["state"] == "active")
    {
        previews::collect_natural(backend, thread, &link)?
    } else {
        None
    };
    tasks::reconcile(backend, thread)?;
    let state = ledger::read(engine)?;
    let handoffs: Vec<_> = state
        .previews
        .iter()
        .filter(|preview| {
            preview["handoff"].is_object()
                && [
                    &preview["controllerThreadId"],
                    &preview["handoff"]["sourceThreadId"],
                    &preview["transfer"]["candidateThreadId"],
                ]
                .into_iter()
                .any(|id| id == thread)
        })
        .collect();
    let mut tasks: Vec<_> = state
        .tasks
        .iter()
        .filter(|task| {
            ledger::belongs(task, thread)
                || handoffs.iter().any(|preview| {
                    rows(&preview["transfer"]["transferredTaskIds"]).contains(&task["taskId"])
                })
        })
        .cloned()
        .collect();
    for task in &mut tasks {
        outcomes::check_reuse(task);
    }
    let visible = |row: &&Value| tasks.iter().any(|task| task["taskId"] == row["taskId"]);
    let available = |preview: &&Value| {
        preview["controllerThreadId"] == thread
            && preview["intentId"].is_string()
            && previews::available(preview)
    };
    let mut intents = rows(&link["collaborationIntents"]).to_vec();
    for intent in natural {
        if !intents
            .iter()
            .any(|entry| entry["intentId"] == intent["intentId"])
        {
            intents.push(intent);
        }
    }
    let display = link
        .get("collaborationDisplay")
        .cloned()
        .unwrap_or_else(|| {
            json!(intents
                .iter()
                .map(|value| json!({"turnId":value["turnId"],"userText":value["userText"]}))
                .collect::<Vec<_>>())
        });
    for intent in &mut intents {
        if intent["state"] == "preparing" && intent["currentNative"].is_null() {
            intent["state"] = "failed".into();
            intent["error"] = "连接或执行已变化，范围建议未提交，请在聊天中重新发起".into();
        }
        if let Some(fields) = intent.as_object_mut() {
            fields.remove("currentNative");
        }
    }
    let inherited: Vec<_> = handoffs
        .iter()
        .filter(|preview| {
            preview["transfer"]["state"] == "completed"
                && preview["transfer"]["candidateThreadId"] == thread
        })
        .flat_map(|preview| rows(&preview["handoff"]["hostTasks"]))
        .cloned()
        .collect();
    let host_tasks = crate::conversations::collaboration_host_children(engine, thread, &inherited)
        .map_err(CollaborationError::unavailable)?;
    Ok(
        json!({"tasks":tasks,"messages":state.messages.iter().filter(visible).collect::<Vec<_>>(),
        "questions":state.questions.iter().filter(visible).collect::<Vec<_>>(),"display":display,"intents":intents,
        "handoffs":handoffs,"hostTasks":host_tasks,"pendingPreviews":state.previews.iter().filter(available).filter(|p| p["claim"].is_null()).collect::<Vec<_>>(),
        "claimedPreviews":state.previews.iter().filter(available).filter(|p| p["claim"].is_object()).collect::<Vec<_>>() }),
    )
}
