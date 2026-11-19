use super::{error, json_response, research_control::Control, state_json, Backend, Body};
use crate::workspace::research::topics;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, TryLockError,
    },
    thread,
    time::{Duration, Instant},
};

pub(super) enum Action {
    View,
    Refresh,
    Comments,
}

pub(super) fn route(method: &Method, path: &str) -> Option<Action> {
    match (method, path) {
        (&Method::GET, "/api/research/topics") => Some(Action::View),
        (&Method::POST, "/api/research/topics/refresh") => Some(Action::Refresh),
        (&Method::POST, "/api/research/topics/comments") => Some(Action::Comments),
        _ => None,
    }
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    if matches!(action, Action::View) {
        return state_json(backend, |backend| {
            let refreshing = match backend.topics_refresh.try_lock() {
                Ok(_) => false,
                Err(TryLockError::WouldBlock) => true,
                Err(TryLockError::Poisoned(_)) => return Err("热点更新状态暂时不可用".into()),
            };
            topics::view(&backend.engine.app_data, refreshing)
        })
        .await;
    }
    let bytes = match Limited::new(body, 12 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "热点操作参数超出大小限制"),
    };
    let input: Value = match serde_json::from_slice(&bytes) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "热点操作参数无效"),
    };
    if matches!(action, Action::Refresh)
        && !input.as_object().is_some_and(serde_json::Map::is_empty)
    {
        return error(StatusCode::BAD_REQUEST, "更新热点参数无效");
    }
    match tokio::task::spawn_blocking(move || {
        let app = &backend.engine.app_data;
        let closing = || backend.closing.load(Ordering::Acquire);
        match action {
            Action::Refresh => {
                let _guard = backend.topics_refresh.try_lock().map_err(|_| "热点更新正在进行，请稍后查看")?;
                let tool = InstalledCli::open(&backend.engine.home)?;
                topics::refresh(app, |platform| {
                    let query = json!({"intent":"hot_topics","scope":"platform","platform":platform,"timeRange":"today"});
                    tool.call(&["query","--json",&query.to_string()], &backend.closing)
                }, closing).map_err(|error|error.to_string())
            }
            Action::Comments => {
                let query = topics::comment_query(&input)?;
                let tool = InstalledCli::open(&backend.engine.home)?;
                let reply = tool.call(&["execute","--ability","works","--params",&query.to_string()], &backend.closing)?;
                topics::comment_page(&reply, &query["cursor"])
            }
            Action::View => unreachable!("read-only request handled before parsing the body"),
        }
    }).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "热点操作结果未确认"),
    }
}

struct InstalledCli {
    node: PathBuf,
    entry: PathBuf,
}

impl InstalledCli {
    fn open(home: &Path) -> Result<Self, String> {
        let missing = || "本机易撰未就绪，请检查已安装的易撰 CLI。".to_owned();
        let base = home.join(".local/share/yizhuan-cli");
        if dunce::canonicalize(&base).map_err(|_| missing())? != base {
            return Err(missing());
        }
        let entry = dunce::canonicalize(home.join(".local/bin/yizhuan")).map_err(|_| missing())?;
        let relative = entry.strip_prefix(&base).map_err(|_| missing())?;
        let mut parts = relative.iter();
        let version = parts
            .next()
            .and_then(|value| value.to_str())
            .ok_or_else(missing)?;
        let components: Vec<_> = version.split('.').collect();
        if components.len() != 3
            || components
                .iter()
                .any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()))
            || parts.next() != Some(std::ffi::OsStr::new("src"))
            || parts.next() != Some(std::ffi::OsStr::new("index.js"))
            || parts.next().is_some()
            || !entry.is_file()
        {
            return Err(missing());
        }
        Ok(Self {
            node: node().ok_or("本机缺少可用的 Node.js，易撰暂不可连接")?,
            entry,
        })
    }

    fn call(&self, args: &[&str], closing: &AtomicBool) -> Result<Value, String> {
        const LIMIT: usize = 1024 * 1024;
        let unavailable = "易撰暂未返回可用数据，请稍后手动重试。";
        if closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        let mut command = Command::new(&self.node);
        command
            .arg(&self.entry)
            .args(args)
            .env_clear()
            .env("YIZHUAN_TRIGGER", "user_initiated")
            .env("YIZHUAN_TELEMETRY", "0");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            if let Some(system) = std::env::var_os("SystemRoot") {
                command.env("SystemRoot", system);
            }
            command.creation_flags(0x0800_0000);
        }
        let control = Control::default();
        let (done, wait) = mpsc::channel();
        let result = thread::scope(|scope| {
            let stop = &control;
            scope.spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(15);
                loop {
                    if closing.load(Ordering::Acquire) || Instant::now() >= deadline {
                        let _ = stop.stop();
                        return;
                    }
                    if !matches!(
                        wait.recv_timeout(Duration::from_millis(100)),
                        Err(mpsc::RecvTimeoutError::Timeout)
                    ) {
                        return;
                    }
                }
            });
            let result = control.execute(command, b"", |stdout| {
                let mut output = Vec::new();
                stdout
                    .take((LIMIT + 1) as u64)
                    .read_to_end(&mut output)
                    .map_err(|_| unavailable)?;
                if output.len() > LIMIT {
                    return Err(unavailable.into());
                }
                Ok((output, false))
            });
            let _ = done.send(());
            result
        });
        let (bytes, status) = result.map_err(|_| unavailable)?;
        if !status.success() {
            return Err(unavailable.into());
        }
        serde_json::from_slice(&bytes).map_err(|_| unavailable.into())
    }
}

fn node() -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [PathBuf::from(std::env::var_os("ProgramFiles")?).join("nodejs/node.exe")];
    #[cfg(not(windows))]
    let candidates = [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]
    .map(PathBuf::from);
    candidates
        .into_iter()
        .filter_map(|path| dunce::canonicalize(path).ok())
        .find(|path| path.is_file())
}
