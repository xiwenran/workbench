use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

const FAILURE: &str = "网页连接组件已断开，请刷新状态。";
const LIMIT: u64 = 5 * 1024 * 1024;
type Response = Result<Value, String>;
type Pending = HashMap<u64, mpsc::Sender<Response>>;

pub(super) struct Worker {
    input: Mutex<ChildStdin>,
    pending: Arc<Mutex<Option<Pending>>>,
    sequence: AtomicU64,
}

impl Worker {
    pub(super) fn start(node: &Path, bridge: &Path, app_data: &Path) -> Result<Self, String> {
        let mut command = Command::new(node);
        command.env_clear();
        for key in [
            "HOME",
            "USER",
            "LOGNAME",
            "USERPROFILE",
            "LOCALAPPDATA",
            "APPDATA",
            "SystemRoot",
            "WINDIR",
            "TMPDIR",
            "TEMP",
            "TMP",
            "LANG",
            "LC_ALL",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        #[cfg(unix)]
        command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .current_dir(app_data)
            .arg(bridge)
            .arg(app_data)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| FAILURE)?;
        let input = child.stdin.take().ok_or(FAILURE)?;
        let mut output = BufReader::new(child.stdout.take().ok_or(FAILURE)?);
        let pending = Arc::new(Mutex::new(Some(Pending::new())));
        let dispatch = Arc::clone(&pending);
        std::thread::Builder::new()
            .name("workbench-browser-replies".into())
            .spawn(move || {
                let mut line = Vec::new();
                loop {
                    line.clear();
                    let Ok(bytes) = output.by_ref().take(LIMIT).read_until(b'\n', &mut line) else {
                        break;
                    };
                    if bytes == 0 || line.last() != Some(&b'\n') {
                        break;
                    }
                    let Ok(mut reply) = serde_json::from_slice::<Value>(&line) else {
                        break;
                    };
                    let Some(id) = reply["id"].as_u64() else {
                        break;
                    };
                    if let Ok(mut guard) = dispatch.lock() {
                        if let Some(reply_to) =
                            guard.as_mut().and_then(|pending| pending.remove(&id))
                        {
                            let result = if let Some(message) = reply["error"].as_str() {
                                Err(message.to_owned())
                            } else {
                                reply
                                    .get_mut("value")
                                    .map(Value::take)
                                    .ok_or_else(|| FAILURE.into())
                            };
                            let _ = reply_to.send(result);
                        }
                    }
                }
                if let Ok(mut guard) = dispatch.lock() {
                    guard.take();
                }
                let _ = child.wait();
            })
            .map_err(|_| FAILURE)?;
        Ok(Self {
            input: Mutex::new(input),
            pending,
            sequence: AtomicU64::new(1),
        })
    }

    pub(super) fn connected(&self) -> bool {
        self.pending.lock().is_ok_and(|guard| guard.is_some())
    }

    pub(super) fn call(&self, method: &str, value: &Value, current: &dyn Fn() -> bool) -> Response {
        if !current() {
            return Err("原会话已结束。".into());
        }
        let id = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (send, receive) = mpsc::channel();
        self.pending
            .lock()
            .map_err(|_| FAILURE)?
            .as_mut()
            .ok_or(FAILURE)?
            .insert(id, send);
        let result = self
            .send(json!({"id":id,"method":method,"value":value}))
            .and_then(|()| {
                let started = Instant::now();
                loop {
                    if !current() || started.elapsed() > Duration::from_secs(75) {
                        let _ = self.send(json!({"id":id,"method":"cancel"}));
                        return Err(
                            "网页任务已撤销或超时，操作结果可能未知，请核对当前页面。".into()
                        );
                    }
                    match receive.recv_timeout(Duration::from_millis(100)) {
                        Ok(result) => return result,
                        Err(mpsc::RecvTimeoutError::Disconnected) => return Err(FAILURE.into()),
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                }
            });
        if let Ok(mut guard) = self.pending.lock() {
            if let Some(pending) = guard.as_mut() {
                pending.remove(&id);
            }
        }
        result
    }

    fn send(&self, request: Value) -> Result<(), String> {
        let mut input = self.input.lock().map_err(|_| FAILURE)?;
        writeln!(input, "{request}").map_err(|_| FAILURE.into())
    }
}
