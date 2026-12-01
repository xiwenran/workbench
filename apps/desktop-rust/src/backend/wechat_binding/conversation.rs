use super::{approval, Active, Backend, Inbound, Target, Worker, MAX_QUEUE};
use crate::conversations::{
    self, sending,
    wechat_binding::{self, Artifact, Delivery},
};
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Seek},
    path::Path,
    sync::{atomic::Ordering, Arc},
    thread,
    time::Duration,
};
use tokio::sync::broadcast::error::TryRecvError;
use uuid::Uuid;

pub(super) fn receive(backend: &Arc<Backend>, worker_id: u64, message: Inbound) {
    let binding = &backend.wechat_binding;
    let Ok(mut state) = binding.state() else {
        return;
    };
    if !state.authentic(worker_id, &message.sender_id)
        || message.id.len() != 64
        || !message.id.bytes().all(|byte| byte.is_ascii_hexdigit())
        || state.seen.contains(&message.id)
    {
        return;
    }
    if state.seen.len() >= 500 {
        state.seen.pop_front();
    }
    state.seen.push_back(message.id.clone());
    let Some(worker) = state.worker.clone() else {
        return;
    };
    let text = message.text.trim();
    if approval::is_reply(text) {
        let notice = state
            .active
            .as_mut()
            .filter(|job| job.turn.is_some() && !job.cancel_requested)
            .map_or(Some("当前没有待回复的微信回合。"), |job| {
                job.requests.receive(&message)
            });
        if let Some(notice) = notice {
            send_aside(backend, worker_id, worker, &mut state, notice.into());
        }
        return;
    }
    let command = if message.attachments.is_empty() {
        match text {
            "/status" => Some(format!(
                "工作台会话：{}\n任务状态：{}\n待发送：{} 条",
                state.thread.as_deref().unwrap_or("未选择"),
                state.active.as_ref().map(|active| if active.requests.waiting() { "等待确认或回答" } else { "正在处理" }).unwrap_or("空闲"),
                state.queue.len()
            )),
            "/help" => Some("发送文字、图片或文件即可继续已绑定的工作台会话。\n/sessions 查看会话\n/use 数字 切换会话\n/new 新建会话\n/compact 压缩当前会话\n/status 查询状态\n/stop 停止当前微信任务并取消待发送消息。\n/confirm、/deny、/answer 按当前请求提示回复。".into()),
            _ => None,
        }
    } else {
        None
    };
    if let Some(reply) = command {
        send_aside(backend, worker_id, worker, &mut state, reply);
        return;
    }
    if text == "/stop" && message.attachments.is_empty() {
        state.queue.clear();
        let job = match state.active.as_mut() {
            Some(active) if active.cancel_requested => return,
            Some(active) => {
                active.cancel_requested = true;
                Some(active.id.clone())
            }
            None => None,
        };
        drop(state);
        let backend = Arc::clone(backend);
        thread::spawn(move || stop(&backend, worker_id, &worker, job.as_deref()));
        return;
    }
    if state.queue.len() >= MAX_QUEUE {
        send_aside(
            backend,
            worker_id,
            worker,
            &mut state,
            "待发送消息已满，请等待当前任务结束。".into(),
        );
        return;
    }
    state.queue.push_back(message);
    if state.active.is_some() {
        return;
    }
    let Some(job) = next(&mut state) else { return };
    drop(state);
    let backend = Arc::clone(backend);
    thread::spawn(move || drain(&backend, worker_id, &worker, job));
}

fn next(state: &mut super::State) -> Option<(Target, Inbound)> {
    let target = state.target.clone()?;
    let message = state.queue.pop_front()?;
    state.active = Some(Active {
        id: message.id.clone(),
        turn: None,
        requests: Default::default(),
        cancel_requested: false,
    });
    Some((target, message))
}

fn send_aside(
    backend: &Arc<Backend>,
    worker_id: u64,
    worker: Arc<Worker>,
    state: &mut super::State,
    text: String,
) {
    if state.notice_running {
        return;
    }
    state.notice_running = true;
    let owner = Arc::downgrade(backend);
    thread::spawn(move || {
        if let Some(backend) = owner.upgrade() {
            let _ = reply(&backend, worker_id, &worker, &text);
            if let Ok(mut state) = backend.wechat_binding.state() {
                if state.worker_id == worker_id {
                    state.notice_running = false;
                }
            }
        }
    });
}

fn stop(backend: &Arc<Backend>, worker_id: u64, worker: &Worker, job: Option<&str>) {
    let response = (|| {
        let _lock = backend
            .native_mutation
            .lock()
            .map_err(|_| "会话操作暂不可用")?;
        let state = backend.wechat_binding.state()?;
        if state.worker_id != worker_id {
            return Ok("当前连接已经变化。");
        }
        let (Some(thread), Some(turn)) = (
            state.thread.as_deref(),
            state
                .active
                .as_ref()
                .filter(|active| Some(active.id.as_str()) == job)
                .and_then(|active| active.turn.as_deref()),
        ) else {
            return Ok("当前没有执行中的微信回合，待发送消息已取消。");
        };
        let (thread, turn) = (thread.to_owned(), turn.to_owned());
        drop(state);
        sending::interrupt(&backend.engine, &thread, &json!({"expectedTurnId":turn}))?;
        Ok::<_, String>("已请求停止当前微信回合，待发送消息已取消。")
    })()
    .unwrap_or("停止结果未确认，请在工作台查看原会话。");
    let _ = reply(backend, worker_id, worker, response);
}

fn drain(backend: &Arc<Backend>, worker_id: u64, worker: &Worker, first: (Target, Inbound)) {
    let mut job = Some(first);
    while let Some((target, message)) = job {
        let outcome = execute(backend, worker_id, worker, &target, &message);
        if let Err(error) = outcome {
            if let Ok(mut state) = backend.wechat_binding.state() {
                if state.worker_id == worker_id {
                    state.error = Some(error.into());
                }
            }
            let _ = reply(backend, worker_id, worker, error);
        }
        let Ok(mut state) = backend.wechat_binding.state() else {
            return;
        };
        if state.worker_id != worker_id {
            return;
        }
        state.active = None;
        job = next(&mut state);
    }
}

fn execute(
    backend: &Arc<Backend>,
    worker_id: u64,
    worker: &Worker,
    selected: &Target,
    message: &Inbound,
) -> Result<(), &'static str> {
    let guard = backend
        .native_mutation
        .lock()
        .map_err(|_| "会话操作暂不可用。")?;
    if !active(backend, worker_id, message) {
        return Ok(());
    }
    if backend.wechat_binding.state().is_ok_and(|state| {
        state
            .active
            .as_ref()
            .is_some_and(|active| active.cancel_requested)
    }) {
        return Ok(());
    }
    if message.text.trim().starts_with('/') {
        let answer = command(backend, worker_id, selected, message)?;
        drop(guard);
        return reply(backend, worker_id, worker, &answer).map_err(|_| "微信指令结果回传失败。");
    }
    let (target, server) =
        wechat_binding::target(&backend.engine, &backend.workspace, &selected.thread)
            .map_err(|_| "原会话已变化，请在工作台重新选择绑定。")?;
    if &target != selected {
        return Err("原会话访问设置已变化，请在工作台重新绑定。");
    }
    if crate::backend::turn_queue::waiting(backend, &target.thread)
        .map_err(|_| "原会话待发送记录无法确认，请打开工作台检查。")?
    {
        return Err("原会话有待发送消息，请先打开工作台处理。");
    }
    let attachments = attachments(backend, message)?;
    let text = message.text.trim();
    if text.encode_utf16().count() > 245_000 {
        return Err("微信消息过长，请分段发送。");
    }
    let mut input = json!({
        "text":text, "attachments":attachments, "submissionId":Uuid::new_v4().to_string(),
    });
    let previous = wechat_binding::recorded_artifacts(&backend.engine, &target)
        .map_err(|_| "原会话成果归属无法确认，请在工作台查看。")?;
    let mut events = server.subscribe();
    let sent = if let Some(policy) = &target.legacy_policy {
        input["legacyPolicy"] = policy.as_str().into();
        let bind = |server: &crate::codex::AppServer,
                    thread: &str,
                    project: &str,
                    key: &str,
                    writable: bool| {
            crate::backend::products::bind_legacy_wechat(
                backend, server, thread, project, key, writable,
            )
        };
        sending::legacy_turn(
            &backend.engine,
            &backend.workspace,
            &target.thread,
            &input,
            &backend.closing,
            &bind,
        )
    } else {
        crate::backend::publishing::bind_conversation_tool(backend, &target.thread)
            .and_then(|_| crate::backend::products::bind_wechat(backend, &target.thread))
            .and_then(|_| {
                crate::backend::mobile_douyin::conversation::bind(backend, &target.thread)
            })
            .map_err(|_| "原业务会话与工作区不匹配，请打开工作台检查。")?;
        sending::turn(
            &backend.engine,
            &backend.workspace,
            &target.thread,
            &input,
            false,
        )
    }
    .map_err(|_| "微信消息未获会话确认，请打开工作台核对。")?;
    let turn = sent["turnId"]
        .as_str()
        .filter(|turn| conversations::is_thread_id(turn))
        .ok_or("未取得原生回合编号，请打开工作台核对。")?;
    {
        let mut state = backend
            .wechat_binding
            .state()
            .map_err(|_| "微信任务状态无法读取。")?;
        if state.remote_turns.len() >= 500 {
            state.remote_turns.pop_front();
        }
        state
            .remote_turns
            .push_back((target.thread.clone(), turn.into()));
        if !state.authentic(worker_id, &message.sender_id) {
            return Ok(());
        }
        state.active.as_mut().ok_or("微信回合已变化。")?.turn = Some(turn.into());
    }
    drop(guard);
    let nonce = server.connection_nonce();
    while active(backend, worker_id, message) {
        let event = match events.try_recv() {
            Ok(event) => event,
            Err(TryRecvError::Empty) if server.connected() => {
                let notice = submit_reply(backend, worker_id, message, &target, &server, turn);
                if let Some(notice) = notice {
                    let _ = reply(backend, worker_id, worker, notice);
                }
                thread::sleep(Duration::from_millis(150));
                continue;
            }
            Err(_) => return Err("原生会话事件中断，请打开工作台核对本次回合。"),
        };
        let method = event["method"].as_str().unwrap_or_default();
        let params = &event["params"];
        if event["connectionNonce"] != nonce || params["threadId"] != target.thread {
            continue;
        }
        if method == "serverRequest/resolved" {
            let id = params["requestId"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| params["requestId"].to_string());
            if let Ok(mut state) = backend.wechat_binding.state() {
                if let Some(job) = approval_job(&mut state, worker_id, message, &target, turn) {
                    job.requests.resolved(&id);
                }
            }
            continue;
        }
        if params["turnId"] != turn && params["turn"]["id"] != turn {
            continue;
        }
        if let Some(id) = event["requestId"].as_str().filter(|id| !id.is_empty()) {
            if approval::is_request(method) {
                let first = backend.wechat_binding.state().ok().and_then(|mut state| {
                    approval_job(&mut state, worker_id, message, &target, turn)?.requests.opened(id)
                });
                if let Some(first) = first {
                    let (text, prompt) = approval::Prompt::preview(method, params, &target, first);
                    if reply(backend, worker_id, worker, &text).is_err() {
                        continue;
                    }
                    if let (Some(prompt), Ok(mut state)) = (prompt, backend.wechat_binding.state()) {
                        if let Some(job) = approval_job(&mut state, worker_id, message, &target, turn) {
                            job.requests.delivered(id, prompt);
                        }
                    }
                }
            }
        }
        if method == "turn/completed" {
            if let Ok(mut state) = backend.wechat_binding.state() {
                if let Some(job) = approval_job(&mut state, worker_id, message, &target, turn) {
                    job.requests = Default::default();
                }
            }
            let current =
                wechat_binding::target(&backend.engine, &backend.workspace, &target.thread)
                    .map_err(|_| "原会话归属已变化，回复未发送。")?;
            if current.0 != target || !Arc::ptr_eq(&current.1, &server) {
                return Err("原会话归属已变化，回复未发送。");
            }
            let (text, artifacts) =
                wechat_binding::result(&backend.engine, &server, &target, turn, &previous)
                    .map_err(|_| "无法确认原会话保存的结果，请打开工作台查看。")?;
            reply(backend, worker_id, worker, &text)
                .map_err(|_| "本次结果回传失败，请打开工作台查看。")?;
            for artifact in artifacts {
                if !active(backend, worker_id, message) {
                    return Ok(());
                }
                match artifact {
                    Delivery::File(file) => send_artifact(worker, &target, &file)?,
                    Delivery::Generated(item) => {
                        send_generated(worker, &backend.engine, &target, &item)?;
                    }
                }
            }
            return Ok(());
        }
    }
    Ok(())
}

fn command(
    backend: &Arc<Backend>,
    worker_id: u64,
    current: &Target,
    message: &Inbound,
) -> Result<String, &'static str> {
    if !message.attachments.is_empty() {
        return Err("会话指令请单独发送，附件另发一条消息。");
    }
    let text = message.text.trim();
    if text == "/sessions" {
        let listed = conversations::list(&backend.engine, &HashMap::new())
            .map_err(|_| "工作台会话列表无法读取。")?;
        let mut rows = Vec::new();
        let mut choices = Vec::new();
        for thread in listed["threads"].as_array().into_iter().flatten() {
            let Some(id) = thread["id"].as_str() else {
                continue;
            };
            if wechat_binding::target(&backend.engine, &backend.workspace, id).is_err() {
                continue;
            }
            choices.push(id.to_owned());
            let label = thread["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(id)
                .chars()
                .filter(|character| !character.is_control())
                .take(100)
                .collect::<String>();
            rows.push(format!("{}. {label}", choices.len()));
            if choices.len() >= 10 {
                break;
            }
        }
        let mut state = backend
            .wechat_binding
            .state()
            .map_err(|_| "微信连接状态暂不可读取。")?;
        if !state.authentic(worker_id, &message.sender_id) {
            return Err("原微信连接已变化。");
        }
        state.choices = choices;
        return Ok(if rows.is_empty() {
            "暂无可连接的工作台会话。".into()
        } else {
            rows.join("\n") + "\n发送 /use 数字 切换。"
        });
    }
    let (target, _) = wechat_binding::target(&backend.engine, &backend.workspace, &current.thread)
        .map_err(|_| "原会话已变化，请在工作台重新绑定。")?;
    if &target != current {
        return Err("原会话访问设置已变化，请在工作台重新绑定。");
    }
    if text == "/compact" {
        if crate::backend::turn_queue::waiting(backend, &target.thread)
            .map_err(|_| "待发送状态无法确认。")?
        {
            return Err("原会话有待发送消息，请打开工作台处理。");
        }
        let input = target
            .legacy_policy
            .as_ref()
            .map_or_else(|| json!({}), |key| json!({"legacyPolicy":key}));
        sending::compact(&backend.engine, &backend.workspace, &target.thread, &input)
            .map_err(|_| "未能确认压缩请求，请打开工作台核对原会话。")?;
        return Ok("已请求压缩当前会话。".into());
    }
    let id = if text == "/new" {
        let mut input = json!({"cwd":target.cwd});
        if let Some(project) = &target.project {
            input["projectId"] = project.as_str().into();
        }
        sending::create(&backend.engine, &backend.workspace, &input, None)
            .map_err(|_| "原目录无法直接新建会话，请从工作台选择项目后创建。")?["thread"]["id"]
            .as_str()
            .filter(|id| conversations::is_thread_id(id))
            .ok_or("新会话编号未确认，请打开工作台核对。")?
            .to_owned()
    } else if let Some(index) = text.strip_prefix("/use ") {
        let index = index
            .parse::<usize>()
            .ok()
            .filter(|index| (1..=10).contains(index))
            .ok_or("请发送 /use 及会话列表里的数字。")?;
        backend
            .wechat_binding
            .state()
            .map_err(|_| "微信连接状态暂不可读取。")?
            .choices
            .get(index - 1)
            .cloned()
            .ok_or("请先发送 /sessions，再选列表中的会话。")?
    } else {
        return Err("未识别的会话指令，发送 /help 查看可用指令。");
    };
    let (target, _) = wechat_binding::target(&backend.engine, &backend.workspace, &id)
        .map_err(|_| "目标会话归属或访问设置无法确认，请打开工作台。")?;
    let mut state = backend
        .wechat_binding
        .state()
        .map_err(|_| "微信连接状态暂不可读取。")?;
    if !state.authentic(worker_id, &message.sender_id) {
        return Err("原微信连接已变化。");
    }
    super::save(
        &backend.engine.app_data,
        &target.thread,
        true,
        target.legacy_policy.as_deref(),
        Some(&message.sender_id),
    )
    .map_err(|_| "新会话绑定未保存，原绑定继续有效。")?;
    state.thread = Some(target.thread.clone());
    state.target = Some(target);
    Ok(if text == "/new" {
        "已新建并切换工作台会话。"
    } else {
        "已切换工作台会话。"
    }
    .into())
}

fn active(backend: &Backend, worker_id: u64, message: &Inbound) -> bool {
    !backend.closing.load(Ordering::Acquire)
        && backend.wechat_binding.state().is_ok_and(|state| {
            state.authentic(worker_id, &message.sender_id)
                && state
                    .active
                    .as_ref()
                    .is_some_and(|active| active.id == message.id)
        })
}

fn approval_job<'a>(
    state: &'a mut super::State,
    worker_id: u64,
    message: &Inbound,
    target: &Target,
    turn: &str,
) -> Option<&'a mut Active> {
    if !state.authentic(worker_id, &message.sender_id) || state.target.as_ref() != Some(target) {
        return None;
    }
    state.active.as_mut().filter(|job| {
        job.id == message.id && job.turn.as_deref() == Some(turn) && !job.cancel_requested
    })
}

fn submit_reply(
    backend: &Backend,
    worker_id: u64,
    message: &Inbound,
    target: &Target,
    server: &Arc<crate::codex::AppServer>,
    turn: &str,
) -> Option<&'static str> {
    let submission = backend.wechat_binding.state().ok().and_then(|mut state| {
        approval_job(&mut state, worker_id, message, target, turn)?.requests.take_reply()
    })?;
    let (id, mut input) = match submission {
        Ok(submission) => submission,
        Err(hint) => return Some(hint),
    };
    let result = (|| {
        let _native = backend.native_mutation.lock().ok()?;
        if !server.connected() || backend.closing.load(Ordering::Acquire) {
            return None;
        }
        let (current, connection) =
            wechat_binding::target(&backend.engine, &backend.workspace, &target.thread).ok()?;
        let mut state = backend.wechat_binding.state().ok()?;
        approval_job(&mut state, worker_id, message, target, turn)?;
        if !state.online
            || current != *target
            || !Arc::ptr_eq(&connection, server)
            || !server
                .owned_turn(&target.thread)
                .is_some_and(|owned| owned.id == turn)
        {
            return None;
        }
        input["connectionNonce"] = server.connection_nonce().into();
        // Holding the binding lock keeps stop, rebind and login changes from
        // racing this single response. The engine checks its original request.
        conversations::approvals::respond(&backend.engine, &target.thread, &id, input).ok()
    })();
    Some(if result.is_some() {
        "已提交本次回复。"
    } else {
        "本次回复未获确认，请打开工作台核对原请求。"
    })
}

fn reply(backend: &Backend, worker_id: u64, worker: &Worker, text: &str) -> Result<(), String> {
    if backend.closing.load(Ordering::Acquire)
        || !backend
            .wechat_binding
            .state()
            .is_ok_and(|state| state.worker_id == worker_id && state.target.is_some())
    {
        return Err("微信连接已变化，回复未发送".into());
    }
    let text: String = text
        .chars()
        .scan(0, |size, character| {
            *size += character.len_utf16();
            (*size <= 200_000).then_some(character)
        })
        .collect();
    worker.request("sendText", json!({"text":text})).map(|_| ())
}

fn attachments(backend: &Backend, message: &Inbound) -> Result<Vec<Value>, &'static str> {
    if message.attachments.len() > 10 {
        return Err("每条微信消息最多接收十个附件。");
    }
    let root = dunce::canonicalize(&backend.engine.app_data)
        .map_err(|_| "微信附件目录无法读取。")?
        .join("wechat/inbound-attachments");
    message
        .attachments
        .iter()
        .map(|item| {
            let name = Path::new(&item.file_name)
                .file_name()
                .and_then(|name| name.to_str())
                .filter(|name| !name.trim().is_empty())
                .ok_or("微信附件名称无效。")?;
            let path = &item.path;
            if !path.is_absolute()
                || !path.starts_with(&root)
                || dunce::canonicalize(path).ok().as_ref() != Some(path)
                || !fs::symlink_metadata(path).is_ok_and(|file| file.is_file())
            {
                return Err("微信附件不属于当前工作台的接收目录。");
            }
            let kind = match item.kind.as_str() {
                "image" => "localImage",
                "file" => "mention",
                _ => return Err("微信附件类型无法确认。"),
            };
            Ok(json!({"path":path,"name":name,"type":kind}))
        })
        .collect()
}

fn send_generated(
    worker: &Worker,
    engine: &super::Engine,
    target: &Target,
    item: &Value,
) -> Result<(), &'static str> {
    let (bytes, extension) =
        crate::visual_output::load_image(&engine.codex_home, &target.thread, item)
            .map_err(|_| "原生图片不属于本次工具调用，或图片格式无法确认。")?;
    if bytes.len() > 20 * 1024 * 1024 {
        return Err("原生图片超过微信回传范围。");
    }
    let folder = tempfile::tempdir().map_err(|_| "微信回传文件无法准备。")?;
    let staged = folder.path().join(format!("工作台生成图片.{extension}"));
    fs::write(&staged, bytes).map_err(|_| "微信回传文件无法准备。")?;
    worker
        .request("sendImage", json!({"path":staged}))
        .map(|_| ())
        .map_err(|_| "原生图片回传失败，请打开工作台查看。")
}

fn send_artifact(
    worker: &Worker,
    target: &Target,
    artifact: &Artifact,
) -> Result<(), &'static str> {
    let (root, relative) = target
        .roots
        .iter()
        .find_map(|root| {
            artifact
                .path
                .strip_prefix(&root.path)
                .ok()
                .map(|path| (root, path))
        })
        .ok_or("原会话成果归属无法确认，未通过微信发送。")?;
    if dunce::canonicalize(&root.path).ok().as_ref() != Some(&root.path)
        || dunce::canonicalize(&artifact.path).ok().as_ref() != Some(&artifact.path)
    {
        return Err("原会话成果归属无法确认，未通过微信发送。");
    }
    let directory = Dir::open_ambient_dir(&root.path, ambient_authority())
        .map_err(|_| "原会话成果目录无法读取。")?;
    let identity = directory
        .try_clone()
        .and_then(|copy| crate::file_identity::identify(&copy.into_std_file()))
        .map_err(|_| "原会话成果目录无法核对。")?;
    if identity.device != root.device || identity.inode != root.inode {
        return Err("原会话成果目录已变化。");
    }
    let mut file = crate::workspace::history::open_file(&directory, relative)
        .map_err(|_| "原会话成果无法读取。")?;
    let limit = if artifact.image { 20 } else { 50 } * 1024 * 1024;
    let size = file
        .metadata()
        .ok()
        .map(|meta| meta.len())
        .filter(|size| *size > 0 && *size <= limit)
        .ok_or("原会话成果大小超出微信回传范围。")?;
    let name = relative.file_name().ok_or("原会话成果名称无效。")?;
    let temp = tempfile::tempdir().map_err(|_| "微信回传文件无法准备。")?;
    let staged = temp.path().join(name);
    let mut output = fs::File::create_new(&staged).map_err(|_| "微信回传文件无法准备。")?;
    let mut header = Vec::new();
    (&mut file)
        .take(16)
        .read_to_end(&mut header)
        .map_err(|_| "原会话成果无法读取。")?;
    let valid = match artifact.extension.as_str() {
        "pdf" => header.starts_with(b"%PDF-"),
        "pptx" | "docx" | "xlsx" => header.starts_with(b"PK\x03\x04"),
        _ => conversations::preview::image_mime(&header).is_some(),
    };
    if !valid {
        return Err("原会话成果格式与扩展名不符，未通过微信发送。");
    }
    file.rewind().map_err(|_| "原会话成果无法读取。")?;
    if io::copy(&mut file.take(size + 1), &mut output).ok() != Some(size) {
        return Err("原会话成果内容已变化，未通过微信发送。");
    }
    drop(output);
    worker
        .request(
            if artifact.image {
                "sendImage"
            } else {
                "sendFile"
            },
            json!({"path":staged}),
        )
        .map(|_| ())
        .map_err(|_| "原会话成果回传失败，请打开工作台查看。")
}
