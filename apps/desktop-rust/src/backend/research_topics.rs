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
    AuthorWorks(String, String),
    AuthorWorksRefresh(String, String),
}

pub(super) fn route(method: &Method, path: &str) -> Option<Action> {
    if let Some(rest) = path.strip_prefix("/api/research/projects/") {
        let mut parts = rest.split('/');
        let project = parts.next()?;
        let accounts_seg = parts.next()?;
        let account = parts.next()?;
        let works_seg = parts.next()?;
        let tail = parts.next();
        if accounts_seg == "accounts"
            && works_seg == "works"
            && crate::conversations::is_thread_id(project)
            && crate::conversations::is_thread_id(account)
        {
            return match (method, tail) {
                (&Method::GET, None) => Some(Action::AuthorWorks(project.to_owned(), account.to_owned())),
                (&Method::POST, Some("refresh")) if parts.next().is_none() => {
                    Some(Action::AuthorWorksRefresh(project.to_owned(), account.to_owned()))
                }
                _ => None,
            };
        }
    }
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
    if let Action::AuthorWorks(project, account) = action {
        return state_json(backend, move |backend| {
            super::research_author_works::read_cached(backend, &project, &account)
                .map_err(Into::into)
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
    if matches!(action, Action::Refresh | Action::AuthorWorksRefresh(_, _))
        && !input.as_object().is_some_and(serde_json::Map::is_empty)
    {
        return error(StatusCode::BAD_REQUEST, "刷新参数无效");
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
            Action::AuthorWorksRefresh(project, account) => {
                super::research_author_works::refresh(&backend, &project, &account)
            }
            Action::View | Action::AuthorWorks(_, _) => {
                unreachable!("read-only request handled before parsing the body")
            }
        }
    }).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "操作结果未确认"),
    }
}

pub(super) struct InstalledCli {
    node: PathBuf,
    entry: PathBuf,
    #[cfg(windows)]
    home: PathBuf,
    #[cfg(windows)]
    roaming: PathBuf,
}

impl InstalledCli {
    pub(super) fn open(home: &Path) -> Result<Self, String> {
        #[cfg(windows)]
        let roaming = {
            use windows_sys::Win32::UI::Shell::FOLDERID_RoamingAppData;
            crate::profile::windows_known_folder(&FOLDERID_RoamingAppData)
                .map_err(|_| "无法读取 Windows 的易撰安装目录")?
        };
        #[cfg(windows)]
        let entry = windows_npm_entry(&roaming)
            .map_err(|_| "未找到 Windows 用户目录中通过 npm 安装的易撰 CLI。")?;
        #[cfg(not(windows))]
        let entry = Self::unix_entry(home)?;
        Ok(Self {
            node: node().ok_or("本机缺少可用的 Node.js，易撰暂不可连接")?,
            entry,
            #[cfg(windows)]
            home: home.to_owned(),
            #[cfg(windows)]
            roaming,
        })
    }

    #[cfg(not(windows))]
    fn unix_entry(home: &Path) -> Result<PathBuf, String> {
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
        Ok(entry)
    }

    pub(super) fn call(&self, args: &[&str], closing: &AtomicBool) -> Result<Value, String> {
        const LIMIT: usize = 1024 * 1024;
        let unavailable = "易撰暂未返回可用数据，请稍后手动重试。";
        if closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        #[cfg(windows)]
        let _entry_pins = pin_windows_npm_entry(&self.roaming, &self.entry)
            .map_err(|_| "易撰安装目录或入口已变化，请重新刷新")?;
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
            command.env("USERPROFILE", &self.home).env("APPDATA", &self.roaming);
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

#[cfg(windows)]
fn pin_windows_npm_entry(roaming: &Path, entry: &Path) -> std::io::Result<Vec<std::fs::File>> {
    use std::{fs::OpenOptions, io, os::windows::fs::OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    };
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "易撰入口发生变化");
    let root = dunce::canonicalize(roaming)?;
    if entry != root.join("npm/node_modules/@yizhuan-cli/cli/src/index.js") {
        return Err(invalid());
    }
    let mut path = root;
    let mut opened = Vec::new();
    for part in ["", "npm", "node_modules", "@yizhuan-cli", "cli", "src", "index.js"] {
        if !part.is_empty() {
            path.push(part);
        }
        let is_entry = path == entry;
        let flags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
        let share = if is_entry { FILE_SHARE_READ } else { FILE_SHARE_READ | FILE_SHARE_WRITE };
        let file = OpenOptions::new().read(true).share_mode(share).custom_flags(flags).open(&path)?;
        let metadata = file.metadata()?;
        if dunce::canonicalize(&path)? != path || if is_entry { !metadata.is_file() } else { !metadata.is_dir() } {
            return Err(invalid());
        }
        opened.push(file);
    }
    if windows_npm_entry(roaming)? != entry {
        return Err(invalid());
    }
    Ok(opened)
}

#[cfg(any(windows, test))]
fn windows_npm_entry(roaming: &Path) -> std::io::Result<PathBuf> {
    use std::io::{self, ErrorKind};
    let invalid = || io::Error::new(ErrorKind::InvalidData, "易撰 npm 安装目录或入口无效");
    let package = dunce::canonicalize(roaming)?.join("npm/node_modules/@yizhuan-cli/cli");
    let manifest = package.join("package.json");
    let entry = package.join("src/index.js");
    if dunce::canonicalize(&manifest)? != manifest || dunce::canonicalize(&entry)? != entry || !entry.is_file() {
        return Err(invalid());
    }
    let file = crate::file_identity::open_read_only(&manifest)?;
    let mut bytes = Vec::new();
    const LIMIT: u64 = 128 * 1024;
    if !file.metadata()?.is_file() {
        return Err(invalid());
    }
    file.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(invalid());
    }
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if manifest["name"] != "@yizhuan-cli/cli" ||
        !matches!(manifest["bin"]["yizhuan"].as_str(), Some("src/index.js" | "./src/index.js")) {
        return Err(invalid());
    }
    Ok(entry)
}

#[test]
fn research_topics_checks_the_default_windows_npm_entry() {
    let fixture = tempfile::tempdir().unwrap();
    let roaming = dunce::canonicalize(fixture.path()).unwrap();
    let package = roaming.join("npm/node_modules/@yizhuan-cli/cli");
    std::fs::create_dir_all(package.join("src")).unwrap();
    let entry = package.join("src/index.js");
    std::fs::write(&entry, "// fixture").unwrap();
    let manifest = package.join("package.json");
    std::fs::write(&manifest, r#"{"name":"@yizhuan-cli/cli","bin":{"yizhuan":"src/index.js"}}"#).unwrap();
    assert_eq!(windows_npm_entry(&roaming).unwrap(), entry);
    std::fs::write(manifest, r#"{"name":"@yizhuan-cli/cli","bin":{"yizhuan":"../outside.js"}}"#).unwrap();
    assert!(windows_npm_entry(&roaming).is_err());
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
