mod approval;
mod conversation;
mod transport;

use super::{Backend, Engine};
use crate::{
    conversations::{is_thread_id, wechat_binding::Target},
    workspace::write_json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex, MutexGuard, OnceLock},
};
use transport::Worker;

const STATE_ERROR: &str = "微信连接状态暂不可读取";
const OFFLINE: &str = "工作台微信连接已断开，请重新连接。";
const MAX_QUEUE: usize = 20;

pub(super) struct WechatBinding {
    state: Mutex<State>,
    operation: Mutex<()>,
    runtime: OnceLock<Option<PathBuf>>,
}

#[derive(Default)]
struct State {
    worker: Option<Arc<Worker>>,
    worker_id: u64,
    sender: Option<String>,
    thread: Option<String>,
    target: Option<Target>,
    qr_image: Option<String>,
    login_status: Option<String>,
    online: bool,
    notice_running: bool,
    queue: VecDeque<Inbound>,
    seen: VecDeque<String>,
    active: Option<Active>,
    choices: Vec<String>,
    remote_turns: VecDeque<(String, String)>,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    thread_id: String,
    enabled: bool,
    legacy_policy: Option<String>,
    sender_digest: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Inbound {
    id: String,
    sender_id: String,
    created_at_ms: Option<u64>,
    text: String,
    attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attachment {
    path: PathBuf,
    file_name: String,
    kind: String,
}

struct Active {
    id: String,
    turn: Option<String>,
    requests: approval::Requests,
    cancel_requested: bool,
}

impl WechatBinding {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(State::default()),
            operation: Mutex::new(()),
            runtime: OnceLock::new(),
        }
    }

    fn state(&self) -> Result<MutexGuard<'_, State>, String> {
        self.state.lock().map_err(|_| STATE_ERROR.into())
    }

    fn runtime(&self, engine: &Engine, production: bool) -> Option<&Path> {
        self.runtime
            .get_or_init(|| transport::node(engine.runtime.resources(), production))
            .as_deref()
    }

    pub(super) fn status(&self, engine: &Engine, production: bool) -> Result<Value, String> {
        let available = self.runtime(engine, production).is_some();
        let state = self.state()?;
        let wanted = state.target.is_some();
        let mut value = json!({
            "available":available, "loggedIn":state.sender.is_some(),
            "connected":wanted && state.online, "connecting":wanted && !state.online,
            "threadId":state.thread, "busy":state.active.is_some(), "queued":state.queue.len(),
            "awaitingApproval":state.active.as_ref().is_some_and(|active| active.requests.waiting())
        });
        if let Some(image) = &state.qr_image {
            value["qrImage"] = image.as_str().into();
        }
        if let Some(status) = &state.login_status {
            value["loginStatus"] = status.as_str().into();
        }
        if let Some(error) = &state.error {
            value["error"] = error.as_str().into();
        }
        if !available {
            value["error"] = "当前工作台缺少可用的微信通信组件。".into();
        }
        Ok(value)
    }

    pub(super) fn shutdown(&self) {
        let Ok(mut state) = self.state() else { return };
        let worker = state.detach();
        drop(state);
        if let Some(worker) = worker {
            worker.stop();
        }
    }

    pub(super) fn desktop_turn(&self, thread: &str, turn: &str) -> bool {
        self.state().is_ok_and(|state| {
            !state
                .remote_turns
                .iter()
                .any(|(source, id)| source == thread && id == turn)
        })
    }
}

impl State {
    fn detach(&mut self) -> Option<Arc<Worker>> {
        self.worker_id = self.worker_id.wrapping_add(1);
        self.online = false;
        self.notice_running = false;
        self.target = None;
        self.queue.clear();
        self.choices.clear();
        self.active = None;
        self.qr_image = None;
        self.login_status = None;
        self.worker.take()
    }

    fn authentic(&self, worker_id: u64, sender: &str) -> bool {
        self.worker_id == worker_id
            && self.target.is_some()
            && self.sender.as_deref() == Some(sender)
    }
}

pub(super) fn action(backend: &Arc<Backend>, action: &str, input: &Value) -> Result<Value, String> {
    let binding = &backend.wechat_binding;
    let fields = input.as_object().ok_or("微信操作参数无效")?;
    if action == "connect" {
        if fields.len() != 1 || !input["threadId"].as_str().is_some_and(is_thread_id) {
            return Err("请先选择工作台会话".into());
        }
    } else if !fields.is_empty() {
        return Err("微信操作参数无效".into());
    }
    let _operation = binding
        .operation
        .try_lock()
        .map_err(|_| "微信连接正在更新，请稍后重试")?;
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let outcome = match action {
        "refresh" => persist_thread(backend).and_then(|_| refresh(backend)),
        "login" => login(backend, false),
        "login-poll" => login(backend, true),
        "connect" => connect(
            backend,
            input["threadId"].as_str().unwrap_or_default(),
            None,
        ),
        "cancel-pending" => binding.state().map(|mut state| state.queue.clear()),
        "disconnect" => disconnect(backend),
        _ => return Err("微信操作无效".into()),
    };
    if let Err(error) = outcome {
        binding.state()?.error = Some(error.clone());
        return Err(error);
    }
    binding.status(&backend.engine, backend.production)
}

pub(super) fn restore(backend: &Arc<Backend>) {
    let binding = &backend.wechat_binding;
    let Ok(_operation) = binding.operation.try_lock() else {
        return;
    };
    let result = (|| {
        let saved = saved(&backend.engine.app_data)?;
        if let Some(saved) = saved {
            binding.state()?.thread = Some(saved.thread_id.clone());
            if saved.enabled && !backend.closing.load(Ordering::Acquire) {
                return connect(backend, &saved.thread_id, Some(&saved));
            }
        }
        if !backend.closing.load(Ordering::Acquire)
            && backend.engine.app_data.join("wechat").is_dir()
        {
            refresh(backend)?;
        }
        Ok::<(), String>(())
    })();
    if let Err(error) = result {
        if let Ok(mut state) = binding.state() {
            state.error = Some(error);
        }
    }
}

fn persist_thread(backend: &Arc<Backend>) -> Result<(), String> {
    let saved = saved(&backend.engine.app_data)?;
    let mut state = backend.wechat_binding.state()?;
    if state.target.is_none() {
        state.thread = saved.map(|saved| saved.thread_id);
    }
    Ok(())
}

fn saved(root: &Path) -> Result<Option<Saved>, String> {
    let path = root.join("wechat-binding.json");
    let file = match crate::file_identity::open_read_only(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("微信会话设置无法读取".into()),
    };
    if !file
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() < 4096)
    {
        return Err("微信会话设置不合法".into());
    }
    let saved: Saved = serde_json::from_reader(file.take(4096)).map_err(|_| "微信会话设置损坏")?;
    if !is_thread_id(&saved.thread_id) {
        return Err("微信会话编号无效".into());
    }
    Ok(Some(saved))
}

fn save(
    root: &Path,
    thread: &str,
    enabled: bool,
    policy: Option<&str>,
    sender: Option<&str>,
) -> Result<(), String> {
    write_json(
        &root.join("wechat-binding.json"),
        &json!({
            "threadId":thread,"enabled":enabled,"legacyPolicy":policy,"senderDigest":sender.map(sender_digest),
        }),
    )
    .map_err(|_| "微信会话绑定未保存".into())
}

fn sender_digest(sender: &str) -> String {
    format!("{:x}", Sha256::digest(sender.as_bytes()))
}

fn matches_saved_sender(previous: Option<&Saved>, sender: &str) -> bool {
    previous.is_none_or(|saved| saved.sender_digest.as_ref() == Some(&sender_digest(sender)))
}

fn worker(backend: &Arc<Backend>) -> Result<Arc<Worker>, String> {
    let binding = &backend.wechat_binding;
    let runtime = binding
        .runtime(&backend.engine, backend.production)
        .ok_or("当前工作台缺少可用的微信通信组件")?;
    let mut state = binding.state()?;
    if let Some(worker) = state.worker.as_ref().filter(|worker| worker.alive()) {
        return Ok(Arc::clone(worker));
    }
    let root = dunce::canonicalize(&backend.engine.app_data)
        .map_err(|_| "工作台微信目录无法读取")?
        .join("wechat");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(&root) {
        Ok(()) => (),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err("微信独立数据目录无法创建".into()),
    }
    if !fs::symlink_metadata(&root).is_ok_and(|metadata| metadata.is_dir())
        || dunce::canonicalize(&root).ok().as_ref() != Some(&root)
    {
        return Err("微信独立数据目录指向其他位置".into());
    }
    state.detach();
    let worker_id = state.worker_id;
    let owner = Arc::downgrade(backend);
    let worker = Arc::new(Worker::start(runtime, &root, move |value| {
        if let Some(backend) = owner.upgrade() {
            event(&backend, worker_id, value);
        }
    })?);
    state.worker = Some(Arc::clone(&worker));
    Ok(worker)
}

fn refresh(backend: &Arc<Backend>) -> Result<(), String> {
    let worker = worker(backend)?;
    let result = worker.request("status", json!({}))?;
    let sender = result["senderId"].as_str().map(str::to_owned);
    let mut state = backend.wechat_binding.state()?;
    if state.target.is_some() && state.sender != sender {
        let worker = state.detach();
        state.sender = sender;
        drop(state);
        if let Some(worker) = worker {
            worker.stop();
        }
        return Err("微信登录已变化，请重新连接".into());
    }
    state.sender = sender;
    if state.target.is_none() || state.online {
        state.error = None;
    }
    Ok(())
}

fn login(backend: &Arc<Backend>, poll: bool) -> Result<(), String> {
    let binding = &backend.wechat_binding;
    {
        let mut state = binding.state()?;
        if state.target.is_some() {
            return Err("请先断开原微信会话".into());
        }
        if poll && state.qr_image.is_none() {
            return Err("二维码已失效，请重新获取".into());
        }
        if !poll {
            state.qr_image = None;
            state.login_status = None;
        }
    }
    let worker = worker(backend)?;
    let result = worker.request(if poll { "loginPoll" } else { "login" }, json!({}))?;
    let mut state = binding.state()?;
    state.login_status = result["loginStatus"].as_str().map(str::to_owned);
    match state.login_status.as_deref() {
        Some("confirmed") => {
            state.sender = result["senderId"].as_str().map(str::to_owned);
            state.qr_image = None;
            state.seen.clear();
        }
        Some("expired") => state.qr_image = None,
        _ if !poll => state.qr_image = result["qrImage"].as_str().map(str::to_owned),
        _ => (),
    }
    state.error = None;
    Ok(())
}

fn connect(backend: &Arc<Backend>, thread: &str, previous: Option<&Saved>) -> Result<(), String> {
    let binding = &backend.wechat_binding;
    let (target, _) =
        crate::conversations::wechat_binding::target(&backend.engine, &backend.workspace, thread)?;
    let expected_policy = previous.and_then(|saved| saved.legacy_policy.as_deref());
    if expected_policy.is_some() && expected_policy != target.legacy_policy.as_deref() {
        return Err("原会话的访问设置已变化，请在工作台重新选择绑定".into());
    }
    let worker = worker(backend)?;
    let current = worker.request("status", json!({}))?;
    let sender = current["senderId"].as_str().ok_or("请先扫码登录本人微信")?;
    if !matches_saved_sender(previous, sender) {
        return Err("原绑定未记录当前微信身份，请在工作台确认账号并重新连接原会话".into());
    }
    {
        let mut state = binding.state()?;
        if state.active.is_some() || !state.queue.is_empty() {
            return Err("请先结束当前微信任务或处理待发送消息".into());
        }
        if state.qr_image.is_some() {
            return Err("请等本次扫码结束，再连接会话".into());
        }
        if state.target.is_some() && state.sender.as_deref() != Some(sender) {
            return Err("微信登录已变化，请先断开连接".into());
        }
        save(
            &backend.engine.app_data,
            thread,
            true,
            target.legacy_policy.as_deref(),
            Some(sender),
        )?;
        if state.target.is_some() {
            state.thread = Some(thread.into());
            state.target = Some(target);
            return Ok(());
        }
        state.thread = Some(thread.into());
        state.target = Some(target.clone());
        state.sender = Some(sender.into());
        state.error = None;
    }
    let connected = worker.request("connect", json!({}));
    if connected
        .as_ref()
        .is_ok_and(|result| result["senderId"].as_str() == Some(sender))
    {
        return Ok(());
    }
    binding.shutdown();
    save(
        &backend.engine.app_data,
        thread,
        false,
        target.legacy_policy.as_deref(),
        None,
    )?;
    Err(connected
        .err()
        .unwrap_or_else(|| "微信发送者未能确认，请重新连接".into()))
}

#[cfg(test)]
#[test]
fn restored_binding_needs_the_original_sender_but_explicit_binding_accepts_a_new_sender() {
    let mut saved: Saved = serde_json::from_value(json!({"enabled":true,"threadId":"original"})).unwrap();
    assert!(!matches_saved_sender(Some(&saved), "owner"));
    saved.sender_digest = Some(sender_digest("owner"));
    assert!(matches_saved_sender(Some(&saved), "owner"));
    assert!(!matches_saved_sender(Some(&saved), "different"));
    assert!(matches_saved_sender(None, "different"));
}

fn disconnect(backend: &Arc<Backend>) -> Result<(), String> {
    let _native = backend
        .native_mutation
        .lock()
        .map_err(|_| "会话操作暂不可用")?;
    let binding = &backend.wechat_binding;
    let mut state = binding.state()?;
    if let Some(thread) = state
        .thread
        .clone()
        .or(saved(&backend.engine.app_data)?.map(|saved| saved.thread_id))
    {
        save(&backend.engine.app_data, &thread, false, None, None)?;
        state.thread = Some(thread);
    }
    let worker = state.detach();
    state.error = None;
    drop(state);
    if let Some(worker) = worker {
        worker.stop();
    }
    Ok(())
}

fn event(backend: &Arc<Backend>, worker_id: u64, value: Value) {
    if backend.closing.load(Ordering::Acquire) {
        return;
    }
    if value["event"] == "inbound" {
        if let Ok(message) = serde_json::from_value(value["value"].clone()) {
            conversation::receive(backend, worker_id, message);
        }
        return;
    }
    let Ok(mut state) = backend.wechat_binding.state() else {
        return;
    };
    if state.worker_id != worker_id {
        return;
    }
    match value["event"].as_str() {
        Some("online") if state.target.is_some() => {
            state.online = true;
            state.error = None;
        }
        Some("offline") if state.target.is_some() => {
            state.online = false;
            state.error = Some("微信网络连接中断，正在重连。".into());
        }
        Some("error" | "stopped") => {
            let worker = state.detach();
            state.error = Some(if value["event"] == "stopped" {
                OFFLINE.into()
            } else {
                "微信连接已停止，请检查网络或重新扫码。".into()
            });
            drop(state);
            if let Some(worker) = worker {
                worker.stop();
            }
        }
        _ => (),
    }
}
