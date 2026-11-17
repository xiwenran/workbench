use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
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
#[cfg(test)]
mod contract_tests;

const MANIFEST: &str = include_str!("../../../vendor/codex/manifest.json");
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

pub struct Runtime {
    version: String,
    executable: PathBuf,
    path_dir: PathBuf,
}

impl Runtime {
    pub fn load(resource_root: &Path) -> Result<Self, Box<dyn Error>> {
        let manifest: Value = serde_json::from_str(MANIFEST)?;
        let version = manifest["version"]
            .as_str()
            .ok_or("内置引擎清单缺少版本")?
            .to_owned();
        let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => "darwin-arm64",
            ("windows", "x86_64") => "win32-x64",
            _ => return Err("此平台没有匹配的内置引擎".into()),
        };
        let target = &manifest["targets"][platform];
        let target_root = resource_root
            .canonicalize()?
            .join("vendor/codex")
            .join(platform);
        if target_root.canonicalize()? != target_root {
            return Err("内置引擎目录指向其他位置".into());
        }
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
            version,
            executable: target_root.join(executable),
            path_dir: target_root.join("codex-path"),
        })
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn connect(&self, codex_home: &Path, home: &Path) -> Result<AppServer, Box<dyn Error>> {
        let mut process = self.command(codex_home, home)?;
        process.args([
            "-c",
            "model_provider=\"openai\"",
            "-c",
            "cli_auth_credentials_store=\"file\"",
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
}

struct Approval {
    id: Value,
    method: String,
    params: Value,
}

pub struct AppServer {
    child: Child,
    input: Option<Mutex<ChildStdin>>,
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
            })),
            events,
            connection_nonce,
            next_id: AtomicU64::new(1),
        };
        server.input = Some(Mutex::new(
            server.child.stdin.take().ok_or("内置引擎输入不可用")?,
        ));
        let output = server.child.stdout.take().ok_or("内置引擎输出不可用")?;
        let state = server.state.clone();
        let nonce = server.connection_nonce.clone();
        let events = server.events.clone();
        thread::spawn(move || receive(output, state, events, nonce));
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

    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    pub fn respond_approval(
        &self,
        thread_id: &str,
        request_id: &str,
        nonce: &str,
        result: Value,
    ) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| "内置引擎连接状态无效")?;
        if state.closed || self.connection_nonce != nonce {
            return Err("审批连接已失效，请重新查看请求".into());
        }
        let request = state
            .approvals
            .get(request_id)
            .filter(|request| request.params["threadId"].as_str() == Some(thread_id))
            .ok_or("审批请求不存在或不属于此会话")?;
        approval::validate(&request.method, &request.params, &result)?;
        let native_id = request.id.clone();
        state.approvals.remove(request_id);
        self.write(json!({ "id": native_id, "result": result }))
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
) {
    for line in BufReader::new(output).lines() {
        let Ok(line) = line else { break };
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Ok(mut state) = state.lock() else { break };
        if let Some(method) = message["method"].as_str() {
            let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
            let mut event = json!({ "method": method, "params": params, "connectionNonce": nonce });
            if let Some(key) = request_key(&message["id"]) {
                state.approvals.insert(
                    key.clone(),
                    Approval {
                        id: message["id"].clone(),
                        method: method.to_owned(),
                        params,
                    },
                );
                event["requestId"] = Value::String(key);
            } else if method == "serverRequest/resolved" {
                if let Some(key) = request_key(&params["requestId"]) {
                    state.approvals.remove(&key);
                }
            }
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
                Ok(message["result"].clone())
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
            .filter_map(|(_, request)| request.params["threadId"].as_str().map(str::to_owned))
            .collect();
        for thread_id in threads {
            let _ = events.send(json!({"method":"conversation/connectionLost","params":{"threadId":thread_id,"connectionNonce":nonce},"connectionNonce":nonce}));
        }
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
            .respond_approval("another-thread", id, nonce, json!({"decision":"accept"}))
            .is_err());
        assert!(server
            .respond_approval("fixture-thread", id, "old", json!({"decision":"accept"}))
            .is_err());
        assert!(server
            .respond_approval("fixture-thread", id, nonce, json!({"decision":"decline"}))
            .is_ok());
        assert!(server
            .respond_approval("fixture-thread", id, nonce, json!({"decision":"accept"}))
            .is_err());
        let ack = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(3), events.recv()).await })
            .unwrap()
            .unwrap();
        assert_eq!(ack["params"]["accepted"], true);
    }
}
