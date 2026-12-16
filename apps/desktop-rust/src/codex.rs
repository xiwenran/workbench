use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::error::Error;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

mod approval;
mod host_tools;
mod mcp_verification;
pub(crate) use mcp_verification::Verification;
pub(crate) use host_tools::PUBLISHING as PUBLISHING_TOOL;
pub(crate) use host_tools::PRODUCT as PRODUCT_TOOL;
pub(crate) use host_tools::MOBILE as MOBILE_TOOL;
pub(crate) use host_tools::BROWSER as BROWSER_TOOL;
pub(crate) use host_tools::RESEARCH as RESEARCH_TOOL;
#[cfg(test)]
mod contract_tests;

const BASELINE_MANIFEST: &str = include_str!("../../../vendor/codex/manifest.json");
const CANDIDATE_MANIFEST: &str = include_str!("../codex-manifest.json");
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

pub struct Runtime {
    version: String,
    resources: PathBuf,
    executable: PathBuf,
    path_dir: PathBuf,
}

impl Runtime {
    pub fn load(resource_root: &Path) -> Result<Self, Box<dyn Error>> {
        let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => "darwin-arm64",
            ("windows", "x86_64") => "win32-x64",
            _ => return Err("此平台没有匹配的内置引擎".into()),
        };
        let target_root = resource_root
            .canonicalize()?
            .join("vendor/codex")
            .join(platform);
        if target_root.canonicalize()? != target_root {
            return Err("内置引擎目录指向其他位置".into());
        }
        let package = target_root.join("codex-package.json");
        let meta = fs::symlink_metadata(&package)?;
        if !meta.is_file() || meta.len() > 128 * 1024 || package.canonicalize()? != package {
            return Err("内置引擎版本记录无效".into());
        }
        let package: Value = serde_json::from_reader(File::open(package)?)?;
        let version = package["version"].as_str().ok_or("内置引擎清单缺少版本")?;
        let manifests = [CANDIDATE_MANIFEST, BASELINE_MANIFEST].map(serde_json::from_str::<Value>);
        let [candidate, baseline] = manifests;
        let manifest = [candidate?, baseline?].into_iter()
            .find(|manifest| manifest["version"] == version)
            .ok_or("内置引擎版本与工作台固定清单不符")?;
        let target = &manifest["targets"][platform];
        let files = target["files"].as_object().ok_or("内置引擎清单缺少文件")?;
        for (relative, expected) in files {
            let relative_path = Path::new(relative);
            if !relative_path
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
            {
                return Err("内置引擎清单包含无效文件路径".into());
            }
            let file = target_root.join(relative_path);
            if file.canonicalize()? != file || !fs::symlink_metadata(&file)?.is_file() {
                return Err(format!("内置引擎文件指向其他位置：{relative}").into());
            }
            let mut hash = Sha256::new();
            io::copy(&mut File::open(file)?, &mut hash)?;
            if expected.as_str() != Some(&format!("{:x}", hash.finalize())) {
                return Err(format!("内置引擎文件校验失败：{relative}").into());
            }
        }
        let executable = target["executable"]
            .as_str()
            .filter(|value| files.contains_key(*value))
            .ok_or("内置引擎清单缺少可执行入口")?;
        Ok(Self {
            version: version.to_owned(),
            resources: dunce::canonicalize(resource_root)?,
            executable: target_root.join(executable),
            path_dir: target_root.join("codex-path"),
        })
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub(crate) fn resources(&self) -> &Path { &self.resources }

    pub fn connect(&self, codex_home: &Path, home: &Path) -> Result<AppServer, Box<dyn Error>> {
        self.connect_with_env(codex_home, home, &[])
    }

    pub fn connect_with_env(
        &self,
        codex_home: &Path,
        home: &Path,
        extra_env: &[(&str, &str)],
    ) -> Result<AppServer, Box<dyn Error>> {
        let mut process = self.command(codex_home, home)?;
        for (k, v) in extra_env {
            process.env(k, v);
        }
        process.args([
            "-c",
            "model_provider=\"openai\"",
            "-c",
            "cli_auth_credentials_store=\"file\"",
            "-c",
            "shell_environment_policy.set.DEEPSEEK_API_KEY=\"\"",
            "-c",
            "shell_environment_policy.set.GEMINI_BRIDGE_TOKEN=\"\"",
            "-c",
            "features.remote_plugin=false",
            "app-server",
            "--listen",
            "stdio://",
        ]);
        AppServer::start(process)
    }

    fn command(&self, codex_home: &Path, home: &Path) -> Result<Command, Box<dyn Error>> {
        let mut process = Command::new(&self.executable);
        process.env_clear().current_dir(home);
        for name in [
            "SystemRoot",
            "WINDIR",
            "COMSPEC",
            "PATHEXT",
            "LANG",
            "LC_ALL",
        ] {
            if let Some(value) = std::env::var_os(name) {
                process.env(name, value);
            }
        }
        let mut path = vec![self.path_dir.clone()];
        #[cfg(windows)]
        if let Some(root) = std::env::var_os("SystemRoot") {
            path.push(PathBuf::from(root).join("System32"));
        }
        #[cfg(unix)]
        path.extend(
            ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
                .into_iter()
                .map(PathBuf::from),
        );
        process
            .env("PATH", std::env::join_paths(path)?)
            .env("CODEX_HOME", codex_home)
            .env("HOME", home)
            .env("USERPROFILE", home)
            .env("APPDATA", home)
            .env("LOCALAPPDATA", home)
            .env("SHELL", "/bin/sh");
        Ok(process)
    }
}

type PendingResult = Result<Value, String>;
type PendingSender = mpsc::Sender<PendingResult>;

struct ConnectionState {
    closed: bool,
    pending: HashMap<u64, PendingSender>,
    approvals: HashMap<String, Approval>,
    journal: crate::conversations::events::Journal,
    owned_turns: HashMap<String, OwnedTurn>,
    pending_compactions: HashSet<String>,
    login_results: VecDeque<(String, bool)>,
    host_tools: host_tools::Registry,
}

#[derive(Clone)]
pub struct OwnedTurn {
    pub id: String,
    pub can_steer: bool,
    compaction: bool,
}

struct Approval {
    id: Value,
    method: String,
    params: Value,
    answered: bool,
    opening_verification: bool,
}

pub struct AppServer {
    child: Child,
    input: Option<Arc<Mutex<ChildStdin>>>,
    state: Arc<Mutex<ConnectionState>>,
    events: broadcast::Sender<Value>,
    connection_nonce: String,
    next_id: AtomicU64,
}

impl AppServer {
    fn start(mut command: Command) -> Result<Self, Box<dyn Error>> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let (events, _) = broadcast::channel(512);
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|error| format!("无法建立原生引擎连接：{error}"))?;
        let connection_nonce: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
        let child = command.spawn()?;
        let mut server = Self {
            child,
            input: None,
            state: Arc::new(Mutex::new(ConnectionState {
                closed: false,
                pending: HashMap::new(),
                approvals: HashMap::new(),
                journal: Default::default(),
                owned_turns: HashMap::new(),
                pending_compactions: HashSet::new(),
                login_results: VecDeque::new(),
                host_tools: Default::default(),
            })),
            events,
            connection_nonce,
            next_id: AtomicU64::new(1),
        };
        server.input = Some(Arc::new(Mutex::new(
            server.child.stdin.take().ok_or("内置引擎输入不可用")?,
        )));
        let output = server.child.stdout.take().ok_or("内置引擎输出不可用")?;
        let state = server.state.clone();
        let nonce = server.connection_nonce.clone();
        let events = server.events.clone();
        let writer = Arc::downgrade(server.input.as_ref().ok_or("内置引擎输入不可用")?);
        let dispatch = host_tools::Dispatch::start(Arc::clone(&state), writer)?;
        thread::spawn(move || receive(output, state, events, nonce, dispatch));
        server.send_request(
            "initialize",
            json!({
                "clientInfo": { "name": "tuyan-conversation", "version": "1.0.0" },
                "capabilities": { "experimentalApi": true }
            }),
            INITIALIZE_TIMEOUT,
        )?;
        server.write(json!({ "method": "initialized" }))?;
        Ok(server)
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn connected(&self) -> bool {
        self.state.lock().is_ok_and(|state| !state.closed)
    }

    pub(crate) fn bind_publishing_tool(&self, thread: &str, handler: host_tools::Handler) -> Result<(), String> {
        self.bind_host_tool(thread,PUBLISHING_TOOL,handler)
    }

    pub(crate) fn bind_host_tool(&self, thread: &str, tool: &'static str, handler: host_tools::Handler) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        if state.closed || !crate::conversations::is_thread_id(thread) {
            return Err("无法绑定当前会话工具".into());
        }
        state.host_tools.bind(thread, tool,handler);
        Ok(())
    }

    pub(crate) fn bind_legacy_product(&self, thread: &str, handler: host_tools::Handler) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        if state.closed || !crate::conversations::is_thread_id(thread)
            || !state.host_tools.bind_once(thread, PRODUCT_TOOL, handler)
        {
            return Err("原商品工具仍有回合在执行或连接已变化".into());
        }
        Ok(())
    }

    pub(crate) fn discard_legacy_product(&self, thread: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.host_tools.discard_once(thread, PRODUCT_TOOL);
        }
    }

    pub(crate) fn bind_browser_tool(&self, thread: &str, handler: host_tools::Handler) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        if state.closed || !crate::conversations::is_thread_id(thread)
            || !state.host_tools.bind_once(thread, BROWSER_TOOL, handler)
        {
            return Err("浏览器工具仍有回合在执行或连接已变化".into());
        }
        Ok(())
    }

    pub(crate) fn discard_browser_tool(&self, thread: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.host_tools.discard_once(thread, BROWSER_TOOL);
        }
    }

    pub fn track_turn(&self, thread: &str, turn: &str, can_steer: bool) {
        if let Ok(mut state) = self.state.lock() {
            if !state.closed && !state.journal.completed(thread, turn) {
                state.owned_turns.insert(
                    thread.into(),
                    OwnedTurn { id: turn.into(), can_steer, compaction: false },
                );
            }
        }
    }

    pub fn owned_turn(&self, thread: &str) -> Option<OwnedTurn> {
        let state = self.state.lock().ok()?;
        state.owned_turns.get(thread).filter(|_| !state.closed).cloned()
    }

    pub fn compacting(&self, thread: &str) -> bool {
        self.state.lock().is_ok_and(|state| {
            !state.closed && (state.pending_compactions.contains(thread)
                || state.owned_turns.get(thread).is_some_and(|turn| turn.compaction))
        })
    }

    pub fn compact(&self, thread: &str) -> Result<(), String> {
        {
            let mut state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
            if state.closed || state.owned_turns.contains_key(thread)
                || !state.pending_compactions.insert(thread.into()) {
                return Err("当前会话正在处理，请稍后压缩".into());
            }
        }
        match self.request("thread/compact/start", json!({"threadId":thread})) {
            Ok(_) => Ok(()),
            Err(message) if message.starts_with("Codex -") && message.contains(": ") => {
                if let Ok(mut state) = self.state.lock() { state.pending_compactions.remove(thread); }
                Err(message)
            }
            Err(_) => Err("压缩请求结果未确认，请查看原会话状态。".into()),
        }
    }

    pub fn connection_nonce(&self) -> &str {
        &self.connection_nonce
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    pub(crate) fn take_login_result(&self, id: &str) -> Option<bool> {
        let mut state = self.state.lock().ok()?;
        let index = state.login_results.iter().position(|(recorded, _)| recorded == id)?;
        state.login_results.remove(index).map(|(_, success)| success)
    }

    pub(crate) fn publish_conversation_event(&self, method: &str, params: Value) {
        if let Ok(mut state) = self.state.lock() {
            let mut event = json!({"method":method,"params":params,"connectionNonce":self.connection_nonce});
            state.journal.record(&mut event, &self.connection_nonce);
            let _ = self.events.send(event);
        }
    }

    pub fn conversation_event_cursor(&self) -> Result<(&str, u64), String> {
        let state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        Ok((&self.connection_nonce, state.journal.sequence()))
    }

    pub fn conversation_events(
        &self,
        app_data: &Path,
        thread: &str,
        after: Option<&str>,
        paged_history: bool,
    ) -> Result<crate::conversations::events::Subscription, String> {
        let state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        if state.closed {
            return Err("内置引擎已断开".into());
        }
        let receiver = self.subscribe();
        let requests = state
            .approvals
            .iter()
            .filter_map(|(id, request)| {
                if request.answered || request.params["threadId"] != thread {
                    return None;
                }
                crate::conversations::events::snapshot_request(
                    app_data,
                    id,
                    &self.connection_nonce,
                    &request.method,
                    &request.params,
                )
            })
            .collect();
        Ok(state.journal.subscription(
            thread,
            &self.connection_nonce,
            after,
            paged_history,
            requests,
            receiver,
            Some(app_data.to_owned()),
        ))
    }

    pub fn respond_approval(
        &self,
        app_data: &Path,
        thread_id: &str,
        request_id: &str,
        nonce: &str,
        result: Value,
    ) -> Result<(), String> {
        self.respond_scoped_approval(app_data, thread_id, request_id, nonce, result, None)
    }

    pub(crate) fn collaboration_questions(&self, thread: &str, turn: &str) -> Result<Vec<Value>, String> {
        let state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        if state.closed {
            return Err("审批连接已失效，请重新查看请求".into());
        }
        Ok(state.approvals.iter().filter_map(|(id, request)| {
            (!request.answered && request.method == "item/tool/requestUserInput"
                && request.params["threadId"] == thread && request.params["turnId"] == turn)
                .then(|| json!({"requestId":id,"connectionNonce":self.connection_nonce,"method":request.method,
                    "params":{"threadId":thread,"turnId":turn,"questions":request.params["questions"]}}))
        }).collect())
    }

    pub(crate) fn collaboration_answer_resolved(&self, thread: &str, turn: &str, request: &str) -> bool {
        self.state.lock().is_ok_and(|state| state.journal.answered(thread, turn, request))
    }

    pub(crate) fn respond_scoped_approval(
        &self, app_data: &Path, thread_id: &str, request_id: &str,
        nonce: &str, result: Value, collaboration_turn: Option<&str>,
    ) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        if state.closed || self.connection_nonce != nonce {
            return Err("审批连接已失效，请重新查看请求".into());
        }
        let request = state
            .approvals
            .get_mut(request_id)
            .filter(|request| {
                !request.answered && !request.opening_verification
                    && request.params["threadId"].as_str() == Some(thread_id)
                    && collaboration_turn.is_none_or(|turn| request.method == "item/tool/requestUserInput"
                        && request.params["turnId"] == turn)
            })
            .ok_or("审批请求不存在或不属于此会话")?;
        approval::validate(&request.method, &request.params, &result)?;
        if request.method == "item/tool/requestUserInput" {
            crate::conversations::approval_preview::validate_reply(
                app_data,
                thread_id,
                &request.params,
                &result,
            )?;
        }
        let native_id = request.id.clone();
        self.write(json!({ "id": native_id, "result": result }))?;
        request.answered = true;
        Ok(())
    }

    pub fn request(&self, method: &str, params: Value) -> PendingResult {
        self.send_request(method, params, REQUEST_TIMEOUT)
    }

    fn send_request(&self, method: &str, params: Value, timeout: Duration) -> PendingResult {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
            if state.closed {
                return Err("内置引擎已断开".into());
            }
            state.pending.insert(id, tx);
        }
        let result = self
            .write(json!({ "id": id, "method": method, "params": params }))
            .and_then(|()| {
                rx.recv_timeout(timeout)
                    .map_err(|_| format!("Codex {method} 超时或连接已断开"))
            })
            .and_then(|reply| reply);
        if let Ok(mut state) = self.state.lock() {
            state.pending.remove(&id);
        }
        result
    }

    fn write(&self, message: Value) -> Result<(), String> {
        let pipe = self.input.as_ref().ok_or("内置引擎输入已关闭")?;
        let mut pipe = pipe.lock().map_err(|_| "内置引擎输入不可用")?;
        writeln!(pipe, "{message}").map_err(|_| "内置引擎连接写入失败".into())
    }
}

fn request_key(id: &Value) -> Option<String> {
    id.as_str()
        .map(str::to_owned)
        .or_else(|| id.as_number().map(ToString::to_string))
}

fn receive(
    output: ChildStdout,
    state: Arc<Mutex<ConnectionState>>,
    events: broadcast::Sender<Value>,
    nonce: String,
    dispatch: host_tools::Dispatch,
) {
    for line in BufReader::new(output).lines() {
        let Ok(line) = line else { break };
        let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Ok(mut state) = state.lock() else { break };
        if let Some(method) = message["method"].as_str().map(str::to_owned) {
            let mut params = message.get_mut("params").map(Value::take).unwrap_or_else(|| json!({}));
            if method == "item/tool/call" {
                dispatch.deliver(&state, message["id"].clone(), params);
                continue;
            }
            trim_media_events(&mut params);
            if method == "account/login/completed" {
                if let Some(id) = params["loginId"].as_str().filter(|id| crate::conversations::is_thread_id(id)) {
                    state.login_results.retain(|(recorded, _)| recorded != id);
                    state.login_results.push_back((id.to_owned(), params["success"] == true));
                    if state.login_results.len() > 8 {
                        state.login_results.pop_front();
                    }
                }
                continue;
            }
            if method == "turn/started" {
                if let (Some(thread), Some(turn)) = (params["threadId"].as_str(), params["turn"]["id"].as_str()) {
                    state.host_tools.started(thread, turn);
                    if state.pending_compactions.remove(thread) {
                        state.owned_turns.insert(thread.into(), OwnedTurn { id:turn.into(), can_steer:false, compaction:true });
                    }
                }
            }
            if method == "turn/completed" {
                if let Some(thread) = params["threadId"].as_str() {
                    if let Some(turn) = params["turn"]["id"].as_str() {
                        state.host_tools.completed(thread, turn);
                    }
                    if state.owned_turns.get(thread).is_some_and(|turn| {
                        params["turn"]["id"] == turn.id
                    }) {
                        state.owned_turns.remove(thread);
                    }
                }
            }
            let mut event = json!({ "method": method, "params": params, "connectionNonce": nonce });
            if let Some(key) = request_key(&message["id"]) {
                state.approvals.insert(
                    key.clone(),
                    Approval {
                        id: message["id"].clone(),
                        method: method.to_owned(),
                        params,
                        answered: false,
                        opening_verification: false,
                    },
                );
                event["requestId"] = Value::String(key);
            } else if method == "serverRequest/resolved" {
                if let Some(key) = request_key(&params["requestId"]) {
                    let matches = state.approvals.get(&key).is_some_and(|original|
                        original.id == params["requestId"]
                            && (params["threadId"].is_null() || original.params["threadId"] == params["threadId"])
                            && (params["turnId"].is_null() || original.params["turnId"].is_null()
                                || original.params["turnId"] == params["turnId"]));
                    if let Some(original) = matches.then(|| state.approvals.remove(&key)).flatten() {
                        if event["params"]["threadId"].is_null() {
                            if let Some(thread) = original.params["threadId"].as_str() {
                                event["params"]["threadId"] = thread.into();
                            }
                        }
                        if original.method == "item/tool/requestUserInput" && original.answered {
                            if let Some(turn) = original.params["turnId"].as_str()
                                .filter(|turn| params["turnId"].is_null() || params["turnId"] == *turn)
                            {
                                state.journal.record_answer(&original.params["threadId"], turn, &key);
                            }
                        }
                    }
                }
            }
            state.journal.record(&mut event, &nonce);
            let _ = events.send(event);
            continue;
        }
        let Some(id) = message["id"]
            .as_u64()
            .or_else(|| message["id"].as_str()?.parse().ok())
        else {
            continue;
        };
        if let Some(reply) = state.pending.remove(&id) {
            let result = if let Some(error) = message.get("error").filter(|error| error.is_object())
            {
                Err(format!(
                    "Codex {}: {}",
                    error["code"],
                    error["message"].as_str().unwrap_or("请求失败")
                ))
            } else {
                Ok(message["result"].take())
            };
            let _ = reply.send(result);
        }
    }
    if let Ok(mut state) = state.lock() {
        state.closed = true;
        for (_, reply) in state.pending.drain() {
            let _ = reply.send(Err("内置引擎已断开".into()));
        }
        let threads: std::collections::HashSet<_> = state
            .approvals
            .drain()
            .filter(|(_, request)| !request.answered)
            .filter_map(|(_, request)| request.params["threadId"].as_str().map(str::to_owned))
            .collect();
        for thread_id in threads {
            let mut event = json!({"method":"conversation/connectionLost","params":{"threadId":thread_id,"connectionNonce":nonce},"connectionNonce":nonce});
            state.journal.record(&mut event, &nonce);
            let _ = events.send(event);
        }
        let _ = events.send(Value::Null);
    }
}

fn trim_media_events(params: &mut Value) {
    fn strip(item: &mut Value) {
        if matches!(item["type"].as_str(), Some("imageGeneration" | "imageView")) {
            if let Some(item) = item.as_object_mut() {
                for field in ["result", "savedPath", "path", "imagePath", "image"] {
                    item.remove(field);
                }
            }
        }
    }
    if let Some(item) = params.get_mut("item") {
        strip(item);
    }
    if let Some(items) = params.get_mut("turn").and_then(|turn| turn.get_mut("items")).and_then(Value::as_array_mut) {
        items.iter_mut().for_each(strip);
    }
}

impl Drop for AppServer {
    fn drop(&mut self) {
        self.input.take();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        #[cfg(unix)]
        if let Ok(pid) = libc::pid_t::try_from(self.child.id()) {
            // The child is the unreaped leader of the process group we created.
            unsafe {
                libc::killpg(pid, libc::SIGKILL);
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn hosted_publication_tool_accepts_only_the_bound_active_turn() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", r#"
            IFS= read -r line || exit 1
            printf '%s\n' '{"id":1,"result":{}}'
            IFS= read -r line || exit 1
            IFS= read -r line || exit 1
            printf '%s\n' \
                '{"id":"inactive","method":"item/tool/call","params":{"tool":"workbench_publishing","threadId":"00000000-0000-4000-8000-000000000591","turnId":"00000000-0000-4000-8000-000000000592","arguments":{"action":"jobs"}}}' \
                '{"method":"turn/started","params":{"threadId":"00000000-0000-4000-8000-000000000591","turn":{"id":"00000000-0000-4000-8000-000000000592"}}}' \
                '{"id":909,"method":"item/tool/call","params":{"tool":"workbench_publishing","threadId":"00000000-0000-4000-8000-000000000591","turnId":"00000000-0000-4000-8000-000000000592","arguments":{"action":"jobs"}}}' \
                '{"id":"other","method":"item/tool/call","params":{"tool":"workbench_publishing","threadId":"00000000-0000-4000-8000-000000000593","turnId":"00000000-0000-4000-8000-000000000592","arguments":{"action":"jobs"}}}'
            checks=0
            for attempt in 1 2 3; do
                IFS= read -r line || exit 1
                case "$line" in
                    *'"id":909'*'fixture-row'*'"success":true'*) checks=$((checks + 1));;
                    *'"id":"inactive"'*'"success":false'*) checks=$((checks + 1));;
                    *'"id":"other"'*'"success":false'*) checks=$((checks + 1));;
                esac
            done
            printf '{"id":2,"result":{"checks":%s}}\n' "$checks"
        "#]);
        let server = AppServer::start(command).unwrap();
        let calls = Arc::new(AtomicU64::new(0));
        let seen = calls.clone();
        server.bind_publishing_tool("00000000-0000-4000-8000-000000000591", Arc::new(move |input, current| {
            assert!(current());
            assert_eq!(input["action"], "jobs");
            seen.fetch_add(1, Ordering::Relaxed);
            Ok(json!({"record":"fixture-row"}))
        })).unwrap();
        assert_eq!(server.request("fixture/read", json!({})).unwrap()["checks"], 3);
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn approval_uses_current_thread_connection_and_original_rpc_id() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", r#"
          IFS= read -r line || exit 1
          printf '%s\n' '{"id":1,"result":{}}'
          IFS= read -r line || exit 1
          IFS= read -r line || exit 1
          printf '%s\n' '{"id":2,"result":{}}' '{"id":"approval-id","method":"item/commandExecution/requestApproval","params":{"threadId":"fixture-thread"}}'
          IFS= read -r line || exit 1
          if [ "$line" = '{"id":"approval-id","result":{"decision":"decline"}}' ]; then
            printf '%s\n' '{"method":"fixture/ack","params":{"accepted":true}}'
          fi
        "#]);
        let server = AppServer::start(command).unwrap();
        let mut events = server.subscribe();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        server
            .send_request("fixture/approval", json!({}), Duration::from_secs(3))
            .unwrap();
        let event = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(3), events.recv()).await })
            .unwrap()
            .unwrap();
        let nonce = event["connectionNonce"].as_str().unwrap();
        let id = event["requestId"].as_str().unwrap();
        assert!(server
            .respond_approval(
                Path::new("."),
                "another-thread",
                id,
                nonce,
                json!({"decision":"accept"})
            )
            .is_err());
        assert!(server
            .respond_approval(
                Path::new("."),
                "fixture-thread",
                id,
                "old",
                json!({"decision":"accept"})
            )
            .is_err());
        assert!(server
            .respond_approval(
                Path::new("."),
                "fixture-thread",
                id,
                nonce,
                json!({"decision":"decline"})
            )
            .is_ok());
        assert!(server
            .respond_approval(
                Path::new("."),
                "fixture-thread",
                id,
                nonce,
                json!({"decision":"accept"})
            )
            .is_err());
        let ack = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(3), events.recv()).await })
            .unwrap()
            .unwrap();
        assert_eq!(ack["params"]["accepted"], true);
    }
}
