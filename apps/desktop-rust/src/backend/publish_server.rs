pub(crate) mod publishing;

#[allow(dead_code)]
pub(crate) mod products {
    use crate::file_identity::{identify, matches_directory};
    use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
    use cap_std::{
        ambient_authority,
        fs::{Dir, OpenOptions},
    };
    use std::{
        io::{ErrorKind, Read},
        path::Path,
    };

    pub(crate) mod netdisk;
    pub(super) mod settings;
    pub(super) mod share;
    pub(crate) mod upload;

    pub(super) fn ambient(path: &Path) -> Result<Dir, String> {
        Dir::open_ambient_dir(path, ambient_authority()).map_err(|_| "商品资料目录无法读取".into())
    }

    pub(super) fn directory_current(path: &Path, dir: &Dir) -> Result<(), String> {
        let file = dir
            .try_clone()
            .map_err(|_| "商品资料目录无法核对")?
            .into_std_file();
        if !identify(&file).is_ok_and(|id| matches_directory(path, &id)) {
            return Err("商品资料目录已变化，请重新选择".into());
        }
        Ok(())
    }

    pub(super) fn child(dir: &Dir, name: &str) -> Result<Option<Dir>, String> {
        match dir.open_dir_nofollow(name) {
            Ok(child) => Ok(Some(child)),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err("商品资料目录无法读取或包含非预期链接".into()),
        }
    }

    pub(super) fn ensure_dir(dir: &Dir, name: &str) -> Result<Dir, String> {
        match dir.create_dir(name) {
            Ok(()) => (),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => (),
            Err(_) => return Err("无法创建商品资料目录".into()),
        }
        child(dir, name)?.ok_or_else(|| "商品资料目录在创建后已变化".into())
    }

    pub(super) fn metadata(dir: &Dir, name: &str, limit: u64) -> Result<std::fs::File, String> {
        metadata_between(dir, name, 1, limit)
    }

    pub(super) fn metadata_between(
        dir: &Dir,
        name: &str,
        minimum: u64,
        limit: u64,
    ) -> Result<std::fs::File, String> {
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = dir
            .open_with(name, &options)
            .map_err(|_| "商品资料文件无法读取")?
            .into_std();
        let meta = file.metadata().map_err(|_| "商品资料文件无法核对")?;
        let id = identify(&file).map_err(|_| "商品资料文件无法核对")?;
        if !meta.is_file() || id.links != 1 || !(minimum..=limit).contains(&meta.len()) {
            return Err("商品资料文件格式或大小无效".into());
        }
        Ok(file)
    }

    pub(super) fn read_limited(dir: &Dir, name: &str, limit: u64) -> Result<Vec<u8>, String> {
        let file = metadata(dir, name, limit)?;
        let initial = file.metadata().map_err(|_| "商品资料文件无法核对")?;
        let mut bytes = Vec::with_capacity(initial.len() as usize);
        (&file)
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "商品资料文件无法读取")?;
        let after = file.metadata().map_err(|_| "商品资料文件无法核对")?;
        let current = metadata(dir, name, limit)?;
        if bytes.len() as u64 != initial.len()
            || after.len() != initial.len()
            || initial.modified().ok() != after.modified().ok()
            || identify(&current).ok() != identify(&file).ok()
        {
            return Err("商品资料文件在读取时发生变化".into());
        }
        Ok(bytes)
    }
}

pub(crate) use products::netdisk::mcp_bridge as netdisk_mcp_bridge;
pub(crate) use products::upload::cli as netdisk_upload_cli;

use crate::workspace::{PublishingSchedule, Workspace};
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::error::Error;
use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;

const LAUNCH_TTL: Duration = Duration::from_secs(300);
const LAUNCH_SOCKET: &str = "launch.sock";
const SESSION_FILE: &str = ".publish-server-session";
const SESSION_COOKIE_MAX_AGE: u64 = 30 * 24 * 60 * 60;
const POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

#[cfg(unix)]
static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_shutdown_signal(_: libc::c_int) {
    SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
}

#[cfg(unix)]
fn install_shutdown_handlers() {
    SHUTDOWN_REQUESTED.store(false, Ordering::SeqCst);
    unsafe {
        libc::signal(libc::SIGTERM, handle_shutdown_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, handle_shutdown_signal as *const () as libc::sighandler_t);
    }
}

fn shutdown_requested() -> bool {
    #[cfg(unix)]
    {
        SHUTDOWN_REQUESTED.load(Ordering::Acquire)
    }
    #[cfg(not(unix))]
    {
        false
    }
}

pub(crate) type Body = UnsyncBoxBody<Bytes, std::io::Error>;

pub(crate) struct ServeConfig {
    pub data_dir: PathBuf,
    pub web_dist: PathBuf,
    pub host: String,
    pub port: u16,
    pub host_label: String,
    pub bridge_channel: Option<String>,
}

pub(crate) struct Engine {
    pub app_data: PathBuf,
    pub home: PathBuf,
    pub resources_dir: PathBuf,
}

pub(crate) struct Backend {
    credentials: Credentials,
    renderer: PathBuf,
    host_label: String,
    engine: Engine,
    workspace: Workspace,
    yixiaoer_connection_gate: Mutex<()>,
    publishing_feishu: Mutex<publishing::FeishuConnection>,
    publishing_scan: publishing::ScheduleScanState,
    publishing_scheduler: OnceLock<JoinHandle<()>>,
    closing: Arc<AtomicBool>,
}

struct Credentials {
    port: u16,
    launch: Mutex<Option<(String, Instant)>>,
    session: String,
}

impl Credentials {
    fn new(port: u16, app_data: &Path) -> Result<Self, String> {
        Ok(Self {
            port,
            launch: Mutex::new(None),
            session: load_or_create_session(app_data)?,
        })
    }

    fn issue_launch_code(&self) -> Result<String, String> {
        let code = random_hex_32()?;
        let mut guard = self.launch.lock().map_err(|_| "登录凭证签发锁不可用")?;
        *guard = Some((code.clone(), Instant::now()));
        Ok(code)
    }

    fn verify_origin(&self, headers: &HeaderMap) -> bool {
        let host = read_header(headers, "host");
        let port = self.port;
        (host == Some(format!("127.0.0.1:{port}").as_str())
            || host == Some(format!("localhost:{port}").as_str())
            || host == Some(format!("[::1]:{port}").as_str()))
            && read_header(headers, "sec-fetch-site") != Some("cross-site")
            && match headers.get(header::ORIGIN) {
                None => true,
                Some(value) => host.is_some_and(|host| {
                    value.to_str().ok() == Some(format!("http://{host}").as_str())
                }),
            }
    }

    fn exchange(&self, code: Option<&str>) -> Option<String> {
        let mut launch = self.launch.lock().ok()?;
        let (expected, time) = launch.as_ref()?;
        if time.elapsed() > LAUNCH_TTL || !matches_token(code, expected) {
            return None;
        }
        *launch = None;
        Some(self.session.clone())
    }

    fn verify_session(&self, headers: &HeaderMap) -> bool {
        let name = format!("tuyan_session_{}=", self.port);
        let cookie = read_header(headers, "cookie").and_then(|value| {
            value
                .split(';')
                .find_map(|part| part.trim().strip_prefix(&name))
        });
        matches_token(
            read_header(headers, "x-tuyan-session").or(cookie),
            &self.session,
        )
    }
}

fn load_or_create_session(app_data: &Path) -> Result<String, String> {
    let path = app_data.join(SESSION_FILE);
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.is_file() {
            if let Ok(raw) = fs::read_to_string(&path) {
                let token = raw.trim();
                if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Ok(token.to_owned());
                }
            }
        }
    }
    let token = random_hex_32()?;
    let mut temp = tempfile::Builder::new()
        .prefix(".publish-session-")
        .make_in(app_data, publishing::private_new_file)
        .map_err(|_| "无法创建持久化会话文件")?;
    temp.write_all(token.as_bytes())
        .and_then(|_| temp.flush())
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|_| "无法写入持久化会话文件")?;
    temp.persist(&path)
        .map_err(|_| "无法保存持久化会话文件")?;
    Ok(token)
}

fn random_hex_32() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "系统随机数生成器不可用")?;
    let mut hex = String::with_capacity(64);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn matches_token(actual: Option<&str>, expected: &str) -> bool {
    actual.is_some_and(|value| bool::from(value.as_bytes().ct_eq(expected.as_bytes())))
}

fn read_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

pub(crate) fn validate_loopback_host(host: &str) -> Result<IpAddr, String> {
    let ip: IpAddr = host
        .parse()
        .map_err(|_| format!("--host 必须是回环 IP（127.0.0.1 或 ::1），收到：{host}"))?;
    if !ip.is_loopback() {
        return Err(format!(
            "安全限制：无头发布服务禁止绑定非回环地址（收到 {host}），请仅使用 127.0.0.1 或 ::1 并通过 SSH 隧道访问"
        ));
    }
    Ok(ip)
}

pub(crate) fn run_doctor(
    data_dir: &Path,
    web_dist: Option<&Path>,
    host: &str,
    port: u16,
    host_label: &str,
) -> Result<Value, Box<dyn Error>> {
    let ip = validate_loopback_host(host)?;
    let curl = publishing::verify_system_curl()?;
    #[cfg(target_os = "linux")]
    let (ffmpeg, ffprobe) = crate::media::video::verify_system_video_tools()?;
    let ledger_dir = publishing::verify_ledger_home()?;
    ensure_private_dir(data_dir)?;
    let app_data = ensure_private_dir(&data_dir.join("app-data"))?;
    let app_data_cap = cap_std::fs::Dir::open_ambient_dir(&app_data, cap_std::ambient_authority())
        .map_err(|_| "发布数据目录无法以受控句柄打开")?;
    crate::file_identity::sync_directory(&app_data_cap)
        .map_err(|error| format!("发布数据目录同步校验失败：{error}"))?;
    let projects_root = ensure_private_dir(&data_dir.join("publishing-workspace"))?;
    let workspace = Workspace::new(app_data.clone(), projects_root.clone());
    let boot = workspace.bootstrap()?;
    let publishing_id = workspace
        .registered_business_id("publishing")?
        .ok_or("最小发布工作区登记失败")?;

    let mut web_dist_ok = None;
    if let Some(dist) = web_dist {
        let index = dist.join("index.html");
        let worker = dist.join("browser-session-worker.js");
        if !index.is_file() {
            return Err(format!("前端目录缺少 index.html：{}", index.display()).into());
        }
        if !worker.is_file() {
            return Err(format!(
                "前端目录缺少 browser-session-worker.js：{}",
                worker.display()
            )
            .into());
        }
        web_dist_ok = Some(dist.canonicalize()?.display().to_string());
    }

    let tz = std::env::var("TZ").unwrap_or_else(|_| "<system-default>".into());
    #[cfg(target_os = "linux")]
    let (ffmpeg_path, ffprobe_path) = (
        Some(ffmpeg.display().to_string()),
        Some(ffprobe.display().to_string()),
    );
    #[cfg(not(target_os = "linux"))]
    let (ffmpeg_path, ffprobe_path): (Option<String>, Option<String>) = (None, None);
    Ok(json!({
        "ok": true,
        "hostLabel": host_label,
        "bind": format!("{ip}:{port}"),
        "curl": curl.display().to_string(),
        "ffmpeg": ffmpeg_path,
        "ffprobe": ffprobe_path,
        "accountLedgerDir": ledger_dir.display().to_string(),
        "tzEnv": tz,
        "dataDir": data_dir.canonicalize()?.display().to_string(),
        "publishingWorkspaceId": publishing_id,
        "publishingWorkspacePresent": boot["businessWorkspaces"]["publishing"].is_object(),
        "webDist": web_dist_ok,
        "headlessBridgeSupported": true,
        "netdiskUploadSupported": true,
        "mcpBaiduNetdiskSupported": true,
    }))
}

fn ensure_private_dir(path: &Path) -> Result<PathBuf, Box<dyn Error>> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(dunce::canonicalize(path)?)
}

fn init_backend(config: &ServeConfig) -> Result<(Arc<Backend>, String), Box<dyn Error>> {
    let _ = validate_loopback_host(&config.host)?;
    let _ = publishing::verify_system_curl()?;
    #[cfg(target_os = "linux")]
    let _ = crate::media::video::verify_system_video_tools()?;
    let data_dir = ensure_private_dir(&config.data_dir)?;
    let app_data = ensure_private_dir(&data_dir.join("app-data"))?;
    let projects_root = ensure_private_dir(&data_dir.join("publishing-workspace"))?;
    let renderer = dunce::canonicalize(&config.web_dist)?;
    if !renderer.join("index.html").is_file()
        || !renderer.join("browser-session-worker.js").is_file()
    {
        return Err("前端静态目录缺少 index.html 或 browser-session-worker.js".into());
    }
    let workspace = Workspace::new(app_data.clone(), projects_root);
    let _ = workspace.bootstrap()?;
    let publishing_id = workspace
        .registered_business_id("publishing")?
        .ok_or("最小发布工作区未能完成登记")?;
    let resources = ensure_private_dir(&data_dir.join("resources"))?;
    let home = crate::profile::system_home().unwrap_or_else(|_| data_dir.clone());
    let backend = Arc::new(Backend {
        credentials: Credentials::new(config.port, &app_data)?,
        renderer,
        host_label: config.host_label.clone(),
        engine: Engine {
            app_data,
            home,
            resources_dir: resources,
        },
        workspace,
        yixiaoer_connection_gate: Mutex::new(()),
        publishing_feishu: Mutex::new(Default::default()),
        publishing_scan: Default::default(),
        publishing_scheduler: OnceLock::new(),
        closing: Arc::new(AtomicBool::new(false)),
    });
    Ok((backend, publishing_id))
}

#[cfg(unix)]
fn spawn_launch_socket(
    data_dir: &Path,
    host: String,
    port: u16,
    backend: Arc<Backend>,
) -> Result<(), Box<dyn Error>> {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;

    let socket_path = data_dir.join(LAUNCH_SOCKET);
    if socket_path.exists() {
        let _ = fs::remove_file(&socket_path);
    }
    let listener = UnixListener::bind(&socket_path)?;
    fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600))?;
    std::thread::Builder::new()
        .name("publish-launch-issuer".into())
        .spawn(move || {
            for stream in listener.incoming() {
                if backend.closing.load(Ordering::Acquire) {
                    break;
                }
                let Ok(mut stream) = stream else {
                    continue;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                let mut cmd = [0u8; 16];
                let Ok(read) = stream.read(&mut cmd) else {
                    continue;
                };
                let req = String::from_utf8_lossy(&cmd[..read]);
                if req.trim() != "ISSUE" {
                    let _ = stream.write_all(b"ERR invalid command\n");
                    continue;
                }
                match backend.credentials.issue_launch_code() {
                    Ok(code) => {
                        let url_host = if host.contains(':') {
                            format!("[{host}]")
                        } else {
                            host.clone()
                        };
                        let line =
                            format!("OK http://{url_host}:{port}/#workbench-launch={code}\n");
                        let _ = stream.write_all(line.as_bytes());
                    }
                    Err(err) => {
                        let _ = stream.write_all(format!("ERR {err}\n").as_bytes());
                    }
                }
            }
        })?;
    Ok(())
}

#[cfg(unix)]
pub(crate) fn request_launch_url(data_dir: &Path) -> Result<String, Box<dyn Error>> {
    use std::os::unix::net::UnixStream;

    let socket_path = dunce::canonicalize(data_dir)?.join(LAUNCH_SOCKET);
    let mut stream = UnixStream::connect(&socket_path).map_err(|_| {
        format!(
            "无法连接运行中的发布服务签发通道（{}），请确认服务已启动且当前用户有权限访问",
            socket_path.display()
        )
    })?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(3)))?;
    stream.write_all(b"ISSUE\n")?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply)?;
    let trimmed = reply.trim();
    if let Some(url) = trimmed.strip_prefix("OK ") {
        Ok(url.to_owned())
    } else {
        Err(format!("签发登录链接失败：{trimmed}").into())
    }
}

#[cfg(not(unix))]
pub(crate) fn request_launch_url(_data_dir: &Path) -> Result<String, Box<dyn Error>> {
    Err("仅 Unix/Linux 环境支持本机套接字签发通道".into())
}

pub(crate) fn serve(config: ServeConfig) -> Result<(), Box<dyn Error>> {
    let ip = validate_loopback_host(&config.host)?;
    let (backend, publishing_id) = init_backend(&config)?;
    let scheduler = publishing::start_schedule(&backend)?;
    backend
        .publishing_scheduler
        .set(scheduler)
        .map_err(|_| "发布调度线程重复启动")?;

    let canonical_data = dunce::canonicalize(&config.data_dir)?;
    #[cfg(unix)]
    spawn_launch_socket(&canonical_data, config.host.clone(), config.port, backend.clone())?;

    let addr = SocketAddr::new(ip, config.port);
    #[cfg(unix)]
    install_shutdown_handlers();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let tz = std::env::var("TZ").unwrap_or_else(|_| "<system-default>".into());
    eprintln!(
        "[workbench-publish-server] ready host_label={} bind=http://{} tz={} workspace_id={} commit={} built_at={}",
        config.host_label,
        addr,
        tz,
        publishing_id,
        env!("WORKBENCH_GIT_SHA"),
        env!("WORKBENCH_BUILD_TIME")
    );

    let serve_backend = Arc::clone(&backend);
    let bridge_channel = config.bridge_channel.clone();
    let result = runtime.block_on(async move {
        let listener = tokio::net::TcpListener::bind(addr).await?;
        let bridge_task = bridge_channel.map(|channel| {
            let b = Arc::clone(&serve_backend);
            tokio::spawn(async move {
                run_headless_bridge(b, channel).await;
            })
        });
        loop {
            if shutdown_requested() {
                break;
            }
            match tokio::time::timeout(Duration::from_millis(500), listener.accept()).await {
                Ok(Ok((stream, _))) => {
                    let backend = Arc::clone(&serve_backend);
                    tokio::spawn(async move {
                        let service = service_fn(move |req| {
                            let backend = Arc::clone(&backend);
                            async move { Ok::<_, Infallible>(route(backend, req).await) }
                        });
                        let _ = http1::Builder::new()
                            .serve_connection(TokioIo::new(stream), service)
                            .await;
                    });
                }
                Ok(Err(err)) => return Err(err.into()),
                Err(_) => continue,
            }
        }
        serve_backend.closing.store(true, Ordering::Release);
        if let Some(task) = bridge_task {
            let _ = task.await;
        }
        Ok::<(), Box<dyn Error>>(())
    });

    if shutdown_requested() {
        eprintln!("[workbench-publish-server] shutdown signal received, draining scheduler...");
        backend.closing.store(true, Ordering::Release);
        if let Some(worker) = backend.publishing_scheduler.get() {
            worker.thread().unpark();
            let deadline = Instant::now() + Duration::from_secs(25);
            while !worker.is_finished() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        eprintln!("[workbench-publish-server] shutdown complete.");
    }
    result
}

pub(crate) fn serve_bridge_only(
    data_dir: PathBuf,
    channel: String,
    host_label: String,
) -> Result<(), Box<dyn Error>> {
    validate_bridge_channel(&channel)?;
    let _ = publishing::verify_system_curl()?;
    let data_dir = ensure_private_dir(&data_dir)?;
    let app_data = ensure_private_dir(&data_dir.join("app-data"))?;
    let projects_root = ensure_private_dir(&data_dir.join("publishing-workspace"))?;
    let workspace = Workspace::new(app_data.clone(), projects_root);
    let _ = workspace.bootstrap()?;
    let publishing_id = workspace
        .registered_business_id("publishing")?
        .ok_or("最小发布工作区未能完成登记")?;
    let resources = ensure_private_dir(&data_dir.join("resources"))?;
    let home = crate::profile::system_home().unwrap_or_else(|_| data_dir.clone());
    let backend = Arc::new(Backend {
        credentials: Credentials::new(18769, &app_data)?,
        renderer: data_dir.clone(),
        host_label: host_label.clone(),
        engine: Engine {
            app_data,
            home,
            resources_dir: resources,
        },
        workspace,
        yixiaoer_connection_gate: Mutex::new(()),
        publishing_feishu: Mutex::new(Default::default()),
        publishing_scan: Default::default(),
        publishing_scheduler: OnceLock::new(),
        closing: Arc::new(AtomicBool::new(false)),
    });
    #[cfg(unix)]
    install_shutdown_handlers();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    eprintln!(
        "[workbench-publish-server] headless bridge ready host_label={} channel={} workspace_id={}",
        host_label, channel, publishing_id
    );
    runtime.block_on(async move {
        run_headless_bridge(backend, channel).await;
    });
    Ok(())
}

pub(crate) fn validate_bridge_channel(channel: &str) -> Result<(), String> {
    if matches!(channel, "production" | "candidate" | "development") {
        Ok(())
    } else {
        Err("工作台回环桥通道无效，仅支持 production、candidate 或 development".into())
    }
}

struct HeadlessBridgeHandle {
    handshake_path: PathBuf,
    pid: u32,
    port: u16,
    token: String,
}

impl Drop for HeadlessBridgeHandle {
    fn drop(&mut self) {
        if let Ok(bytes) = fs::read(&self.handshake_path) {
            if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                let same_pid = val["pid"].as_u64() == Some(u64::from(self.pid));
                let same_token = val["token"]
                    .as_str()
                    .is_some_and(|t| bool::from(t.as_bytes().ct_eq(self.token.as_bytes())));
                if same_pid && same_token {
                    let _ = fs::remove_file(&self.handshake_path);
                }
            }
        }
    }
}

fn open_headless_bridge(
    app_data: &Path,
    channel: &str,
) -> std::io::Result<(HeadlessBridgeHandle, std::net::TcpListener)> {
    let bridge_dir = app_data.join("bridge");
    fs::create_dir_all(&bridge_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&bridge_dir, fs::Permissions::from_mode(0o700))?;
    }
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let token = random_hex_32().map_err(std::io::Error::other)?;
    let pid = std::process::id();
    let payload = json!({
        "protocolVersion": 1,
        "channel": channel,
        "pid": pid,
        "port": port,
        "token": token,
        "appData": app_data.display().to_string(),
        "mode": "headless",
    });
    let bytes = serde_json::to_vec_pretty(&payload).map_err(std::io::Error::other)?;
    let dest = bridge_dir.join(format!("{channel}.json"));
    let mut tmp = tempfile::NamedTempFile::new_in(&bridge_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&dest).map_err(|e| e.error)?;
    Ok((
        HeadlessBridgeHandle {
            handshake_path: dest,
            pid,
            port,
            token,
        },
        listener,
    ))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HeadlessBridgeCommand {
    command: String,
    project_id: Option<String>,
    input: Option<serde_json::Map<String, Value>>,
    #[allow(dead_code)]
    confirmed: Option<bool>,
}

async fn run_headless_bridge(backend: Arc<Backend>, channel: String) {
    let (handle, std_listener) = match open_headless_bridge(&backend.engine.app_data, &channel) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("[workbench-publish-server] 无头本地回环桥未启动：{err}");
            return;
        }
    };
    let listener = match tokio::net::TcpListener::from_std(std_listener) {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("[workbench-publish-server] 无头本地回环桥监听初始化失败：{err}");
            return;
        }
    };
    let port = handle.port;
    let token = Arc::new(handle.token.clone());
    let slots = Arc::new(tokio::sync::Semaphore::new(4));
    eprintln!(
        "[workbench-publish-server] local-cli bridge listening on 127.0.0.1:{port} ({})",
        handle.handshake_path.display()
    );
    loop {
        if shutdown_requested() || backend.closing.load(Ordering::Acquire) {
            break;
        }
        let Ok(Ok((stream, _))) =
            tokio::time::timeout(Duration::from_millis(500), listener.accept()).await
        else {
            continue;
        };
        let b = Arc::clone(&backend);
        let tok = Arc::clone(&token);
        let sem = Arc::clone(&slots);
        tokio::spawn(async move {
            let svc = service_fn(move |req| {
                let b = Arc::clone(&b);
                let tok = Arc::clone(&tok);
                let sem = Arc::clone(&sem);
                async move { Ok::<_, Infallible>(handle_headless_bridge_req(req, port, tok, sem, b).await) }
            });
            let _ = http1::Builder::new()
                .timer(hyper_util::rt::TokioTimer::new())
                .header_read_timeout(Duration::from_secs(10))
                .serve_connection(TokioIo::new(stream), svc)
                .await;
        });
    }
    drop(handle);
}

async fn handle_headless_bridge_req(
    req: Request<Incoming>,
    port: u16,
    token: Arc<String>,
    slots: Arc<tokio::sync::Semaphore>,
    backend: Arc<Backend>,
) -> Response<Body> {
    if req.method() != Method::POST || req.uri().path() != "/api/local-cli/invoke" {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"未找到对应的本地桥接口"}),
        );
    }
    let expected_host = format!("127.0.0.1:{port}");
    let host_ok = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|h| h == expected_host);
    if !host_ok
        || req.headers().contains_key(header::ORIGIN)
        || req
            .headers()
            .keys()
            .any(|k| k.as_str().to_ascii_lowercase().starts_with("sec-fetch-"))
    {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"无头本地桥请求头校验未通过"}),
        );
    }
    let presented = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.strip_prefix("Bearer "));
    if !matches_token(presented, &token) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"本地桥认证令牌无效"}),
        );
    }
    let Ok(Ok(_slot)) =
        tokio::time::timeout(Duration::from_secs(30), Arc::clone(&slots).acquire_owned()).await
    else {
        return json_response(
            StatusCode::TOO_MANY_REQUESTS,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"本地桥并发排队等待超时（30s），请稍后重试"}),
        );
    };
    let bytes = match tokio::time::timeout(
        Duration::from_secs(15),
        Limited::new(req.into_body(), 2 * 1024 * 1024).collect(),
    )
    .await
    {
        Ok(Ok(collected)) => collected.to_bytes(),
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"读取命令请求超时或参数过大"}),
            );
        }
    };
    let cmd = match serde_json::from_slice::<HeadlessBridgeCommand>(&bytes) {
        Ok(cmd) => cmd,
        Err(_) => {
            return json_response(
                StatusCode::OK,
                json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"工作台命令参数无效"}),
            );
        }
    };
    let outcome = dispatch_headless_bridge(backend, cmd).await;
    let body = match outcome {
        Ok(value) => json!({"backend":"workbench","protocolVersion":1,"ok":true,"value":value}),
        Err(error) => json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":error}),
    };
    json_response(StatusCode::OK, body)
}

async fn dispatch_headless_bridge(
    backend: Arc<Backend>,
    cmd: HeadlessBridgeCommand,
) -> Result<Value, String> {
    let id = backend
        .workspace
        .registered_business_id("publishing")
        .map_err(|e| e.to_string())?
        .ok_or("无头发布工作区未登记")?;
    if cmd.project_id.as_deref().is_some_and(|p| p != id) {
        return Err("命令指定的项目不属于当前发布工作区".into());
    }
    let owner = backend
        .workspace
        .registered_business("publishing", &id)
        .map_err(|e| e.to_string())?
        .ok_or("无头发布工作区记录不可读取")?;
    let fields = cmd.input.unwrap_or_default();
    match cmd.command.as_str() {
        "context" => Ok(json!({
            "backend": "workbench",
            "mode": "headless",
            "workspace": "publishing",
            "project": { "id": id, "name": owner["name"] },
            "protocolVersion": 1,
        })),
        "status" => {
            let uri: hyper::Uri = format!("/api/zhifa/status?projectId={id}")
                .parse()
                .map_err(|_| "状态查询路径无效")?;
            decode_bridge_response(publishing::zhifa_status(backend, &uri).await).await
        }
        "accounts" | "records" | "product-cards" => {
            let path = if cmd.command == "product-cards" {
                "yixiaoer/product-cards"
            } else {
                cmd.command.as_str()
            };
            let mut url = url::Url::parse(&format!("http://127.0.0.1/api/zhifa/{path}"))
                .map_err(|_| "无头查询路径无效")?;
            {
                let mut q = url.query_pairs_mut();
                q.append_pair("projectId", &id);
                for (k, v) in fields {
                    if let Some(s) = v.as_str() {
                        q.append_pair(&k, s);
                    } else if let Some(n) = v.as_u64() {
                        q.append_pair(&k, &n.to_string());
                    }
                }
            }
            let raw_uri = format!(
                "{}{}",
                url.path(),
                url.query().map(|q| format!("?{q}")).unwrap_or_default()
            );
            let uri: hyper::Uri = raw_uri.parse().map_err(|_| "无头查询路径编码失败")?;
            let resp = match cmd.command.as_str() {
                "accounts" => publishing::yixiaoer_accounts(backend, &uri).await,
                "records" => publishing::feishu_records(backend, &uri).await,
                _ => publishing::yixiaoer_product_cards(backend, &uri).await,
            };
            decode_bridge_response(resp).await
        }
        _ => Err("云端轻量发布引擎（workbench-publish-server）仅开放 context、status、accounts、records、product-cards；笔记制作与素材上传建档请连接 workbench-desktop --headless-bridge（无窗口后台桥）或桌面工作台".into()),
    }
}

async fn decode_bridge_response(resp: Response<Body>) -> Result<Value, String> {
    let status = resp.status();
    let bytes = Limited::new(resp.into_body(), 20 * 1024 * 1024)
        .collect()
        .await
        .map_err(|_| "无头响应过大或读取失败")?
        .to_bytes();
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "无头响应格式无效")?;
    if !status.is_success() {
        return Err(value["error"]
            .as_str()
            .unwrap_or("无头命令执行失败")
            .to_owned());
    }
    Ok(value)
}

async fn route(backend: Arc<Backend>, request: Request<Incoming>) -> Response<Body> {
    let method = request.method().clone();
    let path = request.uri().path().to_owned();

    if method == Method::GET && path == "/health" {
        return health_response(&backend);
    }

    if method == Method::POST && path == "/browser-session" {
        if !backend.credentials.verify_origin(request.headers()) {
            return error(StatusCode::FORBIDDEN, "禁止跨来源请求");
        }
        return exchange_browser_session(backend, request).await;
    }

    if !path.starts_with("/api/") {
        if method != Method::GET && method != Method::HEAD {
            return error(StatusCode::METHOD_NOT_ALLOWED, "静态资源仅支持 GET");
        }
        return serve_static(&backend.renderer, &path);
    }

    if !backend.credentials.verify_origin(request.headers()) {
        return error(StatusCode::FORBIDDEN, "禁止跨来源访问发布接口");
    }
    if !backend.credentials.verify_session(request.headers()) {
        return error(StatusCode::UNAUTHORIZED, "请通过一次性登录链接打开无头发布页");
    }

    route_api(backend, method, path, request).await
}

async fn route_api(
    backend: Arc<Backend>,
    method: Method,
    path: String,
    request: Request<Incoming>,
) -> Response<Body> {
    // 物理白名单：仅开放无头发布运行与设置所需接口，绝不注册知识库、对话、融景、商品、GitHub 或比特浏览器路由。
    if method == Method::GET && path == "/api/bootstrap" {
        return bootstrap_response(backend).await;
    }
    if method == Method::GET && path == "/api/conversations/directories" {
        // App.tsx 首屏并发读取工作目录列表，无头发布模式下仅返回只读空数组。
        return json_response(StatusCode::OK, json!([]));
    }
    if method == Method::GET && path == "/api/settings/integrations/zhifa" {
        return get_zhifa_settings(backend).await;
    }
    if method == Method::PATCH && path == "/api/settings/integrations/zhifa" {
        return patch_zhifa_settings(backend, request.into_body()).await;
    }
    if method == Method::POST && path == "/api/settings/integrations/zhifa/secret" {
        return set_zhifa_secret(backend, request.into_body()).await;
    }
    if let Some(project) = publishing::route(&method, &path) {
        return publishing::handle(backend, project).await;
    }
    if method == Method::GET && path == "/api/zhifa/workspace-state" {
        // 无头发布服务不做本地素材草稿导入，返回空草稿快照消除前端提示。
        return json_response(StatusCode::OK, json!({ "revision": 0, "state": null }));
    }
    if method == Method::GET && path == "/api/zhifa/status" {
        return publishing::zhifa_status(backend, request.uri()).await;
    }
    if method == Method::POST && path == "/api/zhifa/publish" {
        return publishing::manage_schedule(
            backend,
            request.into_body(),
            publishing::ScheduleAction::ZhifaPublish,
        )
        .await;
    }
    if method == Method::POST
        && matches!(
            path.as_str(),
            "/api/zhifa/scheduler/start" | "/api/zhifa/scheduler/stop"
        )
    {
        let action = if path == "/api/zhifa/scheduler/start" {
            publishing::ScheduleAction::ZhifaStart
        } else {
            publishing::ScheduleAction::ZhifaStop
        };
        return publishing::manage_schedule(backend, request.into_body(), action).await;
    }
    if method == Method::GET && path == "/api/zhifa/records" {
        return publishing::feishu_records(backend, request.uri()).await;
    }
    if method == Method::GET && path == "/api/zhifa/accounts" {
        return publishing::yixiaoer_accounts(backend, request.uri()).await;
    }
    if method == Method::POST && path == "/api/zhifa/accounts/authorize" {
        return publishing::authorize_yixiaoer_accounts(backend, request.into_body()).await;
    }
    if method == Method::GET && path == "/api/zhifa/yixiaoer/product-cards" {
        return publishing::yixiaoer_product_cards(backend, request.uri()).await;
    }
    if let Some(action) = publishing::settings_routes::route(&method, &path) {
        return publishing::settings_routes::handle(backend, action, request).await;
    }
    if method == Method::POST && path == "/api/publishing/schedule/scan" {
        return publishing::scan_schedule(backend, request.into_body()).await;
    }
    if method == Method::POST
        && matches!(
            path.as_str(),
            "/api/publishing/schedule/queue"
                | "/api/publishing/schedule/jobs"
                | "/api/publishing/schedule/cancel"
                | "/api/publishing/schedule/start"
                | "/api/publishing/schedule/stop"
                | "/api/publishing/schedule/dispatch"
        )
    {
        let action = match path.as_str() {
            "/api/publishing/schedule/queue" => publishing::ScheduleAction::Queue,
            "/api/publishing/schedule/cancel" => publishing::ScheduleAction::Cancel,
            "/api/publishing/schedule/start" => publishing::ScheduleAction::Start,
            "/api/publishing/schedule/stop" => publishing::ScheduleAction::Stop,
            "/api/publishing/schedule/dispatch" => publishing::ScheduleAction::Dispatch,
            _ => publishing::ScheduleAction::List,
        };
        return publishing::manage_schedule(backend, request.into_body(), action).await;
    }
    if method == Method::POST && path == "/api/publishing/preparations" {
        return publishing::create_preparation(backend, request.into_body()).await;
    }
    if method == Method::POST && path == "/api/publishing/preparations/cancel" {
        return publishing::cancel_preparation(backend, request.into_body()).await;
    }
    if method == Method::POST && path == "/api/publishing/preparations/materials" {
        return publishing::download_materials(backend, request.into_body()).await;
    }
    if method == Method::POST
        && matches!(
            path.as_str(),
            "/api/publishing/preparations/receipt"
                | "/api/publishing/preparations/reconcile"
                | "/api/publishing/preparations/sync"
        )
    {
        let action = match path.as_str() {
            "/api/publishing/preparations/sync" => publishing::ReceiptAction::SyncFeishu,
            "/api/publishing/preparations/reconcile" => publishing::ReceiptAction::Reconcile,
            _ => publishing::ReceiptAction::Lookup,
        };
        return publishing::check_receipt(backend, request.into_body(), action).await;
    }
    if method == Method::POST
        && matches!(
            path.as_str(),
            "/api/publishing/preparations/submit"
                | "/api/publishing/preparations/dispatch-preview"
        )
    {
        let send = path == "/api/publishing/preparations/submit";
        return publishing::submit_preparation(backend, request.into_body(), send).await;
    }
    if let Some(project) = (method == Method::GET)
        .then(|| publishing::preparation_route(&path))
        .flatten()
    {
        return publishing::list_preparations(backend, project).await;
    }
    if let Some(project) = (method == Method::GET)
        .then(|| publishing::schedule_scan_route(&path))
        .flatten()
    {
        return publishing::schedule_scan_latest(backend, project).await;
    }

    error(StatusCode::NOT_FOUND, "无头发布服务未开放该接口")
}

fn health_response(backend: &Backend) -> Response<Body> {
    let tz = std::env::var("TZ").unwrap_or_else(|_| "<system-default>".into());
    let master = backend
        .workspace
        .publishing_schedule()
        .ok()
        .and_then(|value| value["schedule"]["isMasterPublisher"].as_bool())
        .unwrap_or(false);
    let scheduler_state = publishing::scheduler_state(backend);
    let queue = publishing::queue_summary(&backend.engine.app_data);
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "mode": "publish-server",
            "version": env!("CARGO_PKG_VERSION"),
            "gitCommit": env!("WORKBENCH_GIT_SHA"),
            "builtAt": env!("WORKBENCH_BUILD_TIME"),
            "hostLabel": backend.host_label,
            "tzEnv": tz,
            "isMasterPublisher": master,
            "schedulerState": scheduler_state,
            "queue": queue,
        }),
    )
}

async fn exchange_browser_session(
    backend: Arc<Backend>,
    request: Request<Incoming>,
) -> Response<Body> {
    let Ok(body) = Limited::new(request.into_body(), 4 * 1024).collect().await else {
        return error(StatusCode::BAD_REQUEST, "登录请求格式无效");
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "登录请求 JSON 无效");
    };
    let code = payload["code"].as_str();
    let Some(token) = backend.credentials.exchange(code) else {
        return error(StatusCode::UNAUTHORIZED, "启动链接已过期或已使用，请重新签发");
    };
    let cookie = format!(
        "tuyan_session_{}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={SESSION_COOKIE_MAX_AGE}",
        backend.credentials.port
    );
    let payload = serde_json::to_vec(&json!({ "sessionToken": token }))
        .unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .header(header::SET_COOKIE, cookie)
        .body(full_body(payload))
        .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "响应构建失败"))
}

async fn bootstrap_response(backend: Arc<Backend>) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let mut boot = backend
            .workspace
            .bootstrap()
            .map_err(|error| error.to_string())?;
        boot["managedCodex"] = json!(false);
        boot["publishServerMode"] = json!(true);
        boot["hostLabel"] = json!(backend.host_label);
        if let Some(settings) = boot["settings"].as_object_mut() {
            settings.insert(
                "workspaceName".into(),
                json!(format!("发布主机 · {}", backend.host_label)),
            );
            settings.insert("sidebarModules".into(), json!(["zhifa"]));
        }
        Ok(boot)
    })
    .await;
    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::INTERNAL_SERVER_ERROR, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "发布工作区初始化失败"),
    }
}

fn read_zhifa_settings_sync(backend: &Backend) -> Result<Value, String> {
    let project = backend
        .workspace
        .registered_business_id("publishing")
        .map_err(|error| error.to_string())?
        .ok_or("最小发布工作区尚未登记")?;
    let yixiaoer = publishing::update_yixiaoer_settings(
        backend,
        &project,
        publishing::YixiaoerSettingsAction::Read,
    )?;
    let schedule_res = publishing::update_yixiaoer_settings(
        backend,
        &project,
        publishing::YixiaoerSettingsAction::ReadSchedule,
    )?;
    let feishu = publishing::update_feishu_settings(
        backend,
        &project,
        publishing::FeishuSettingsAction::Read,
    )?;
    let is_set = |value: &Value| matches!(value.as_str(), Some("saved" | "session"));
    Ok(json!({
        "yixiaoer": {
            "teamId": yixiaoer["teamId"].as_str().unwrap_or(""),
            "clientId": yixiaoer["clientId"].as_str().unwrap_or(""),
            "apiKeyConfigured": is_set(&yixiaoer["entry"]),
        },
        "feishu": {
            "appId": feishu["appId"].as_str().unwrap_or(""),
            "tableId": feishu["tableId"].as_str().unwrap_or(""),
            "wikiUrl": feishu["wikiUrl"].as_str().unwrap_or(""),
            "appSecretConfigured": is_set(&feishu["entries"]["feishuAppSecret"]),
            "appTokenConfigured": is_set(&feishu["entries"]["feishuAppToken"]),
            "tables": {
                "xiaohongshu": {
                    "tableId": feishu["xiaohongshuTableId"].as_str().unwrap_or(""),
                    "appTokenConfigured": is_set(&feishu["entries"]["xiaohongshuAppToken"]),
                },
                "douyin": {
                    "tableId": feishu["douyinTableId"].as_str().unwrap_or(""),
                    "appTokenConfigured": is_set(&feishu["entries"]["douyinAppToken"]),
                }
            }
        },
        "schedule": schedule_res["schedule"],
        "scheduleRevision": schedule_res["revision"],
        "defaultMusic": null,
        "aiWriting": {
            "enabled": false,
            "provider": "openai",
            "apiBaseUrl": "",
            "model": "",
            "apiKeyConfigured": false
        },
        "capabilities": {
            "secretStorage": true,
            "publisherControl": true,
            "remoteAccounts": true,
            "musicValidation": false,
            "backup": false,
            "agentInstall": false
        }
    }))
}

async fn get_zhifa_settings(backend: Arc<Backend>) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || read_zhifa_settings_sync(&backend)).await;
    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "读取发布设置失败"),
    }
}

async fn patch_zhifa_settings(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let Ok(bytes) = Limited::new(body, 64 * 1024).collect().await else {
        return error(StatusCode::BAD_REQUEST, "发布设置参数超出限制");
    };
    let Ok(patch) = serde_json::from_slice::<Value>(&bytes.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "发布设置参数格式无效");
    };
    if !patch.is_object() {
        return error(StatusCode::BAD_REQUEST, "发布设置参数必须是对象");
    }
    let result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let project = backend
            .workspace
            .registered_business_id("publishing")
            .map_err(|error| error.to_string())?
            .ok_or("最小发布工作区尚未登记")?;
        let current = read_zhifa_settings_sync(&backend)?;

        if let Some(yxe) = patch.get("yixiaoer").and_then(Value::as_object) {
            let team_id = yxe
                .get("teamId")
                .and_then(Value::as_str)
                .unwrap_or_else(|| current["yixiaoer"]["teamId"].as_str().unwrap_or(""))
                .to_owned();
            let client_id = yxe
                .get("clientId")
                .and_then(Value::as_str)
                .unwrap_or_else(|| current["yixiaoer"]["clientId"].as_str().unwrap_or(""))
                .to_owned();
            publishing::update_yixiaoer_settings(
                &backend,
                &project,
                publishing::YixiaoerSettingsAction::SaveFields { team_id, client_id },
            )?;
        }

        if let Some(fs_patch) = patch.get("feishu").and_then(Value::as_object) {
            let tables = fs_patch.get("tables").and_then(Value::as_object);
            let fields = serde_json::from_value(json!({
                "appId": fs_patch
                    .get("appId")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| current["feishu"]["appId"].as_str().unwrap_or("")),
                "tableId": fs_patch
                    .get("tableId")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| current["feishu"]["tableId"].as_str().unwrap_or("")),
                "wikiUrl": fs_patch
                    .get("wikiUrl")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| current["feishu"]["wikiUrl"].as_str().unwrap_or("")),
                "xiaohongshuTableId": tables
                    .and_then(|t| t.get("xiaohongshu"))
                    .and_then(|x| x.get("tableId"))
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| current["feishu"]["tables"]["xiaohongshu"]["tableId"].as_str().unwrap_or("")),
                "douyinTableId": tables
                    .and_then(|t| t.get("douyin"))
                    .and_then(|d| d.get("tableId"))
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| current["feishu"]["tables"]["douyin"]["tableId"].as_str().unwrap_or("")),
            }))
            .map_err(|_| "飞书字段格式无效")?;
            publishing::update_feishu_settings(
                &backend,
                &project,
                publishing::FeishuSettingsAction::SaveFields { fields },
            )?;
        }

        if let Some(schedule_patch) = patch.get("schedule").and_then(Value::as_object) {
            let revision = patch
                .get("expectedRevision")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| current["scheduleRevision"].as_str().map(ToOwned::to_owned))
                .ok_or("缺少排期版本校验号")?;
            let merged_periods = schedule_patch
                .get("periods")
                .cloned()
                .unwrap_or_else(|| current["schedule"]["periods"].clone());
            let merged_master = schedule_patch
                .get("isMasterPublisher")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| {
                    current["schedule"]["isMasterPublisher"]
                        .as_bool()
                        .unwrap_or(false)
                });
            let schedule: PublishingSchedule = serde_json::from_value(json!({
                "periods": merged_periods,
                "isMasterPublisher": merged_master,
            }))
            .map_err(|_| "排期时段参数无效")?;
            publishing::update_yixiaoer_settings(
                &backend,
                &project,
                publishing::YixiaoerSettingsAction::SaveSchedule {
                    schedule,
                    expected_revision: revision,
                },
            )?;
        }

        read_zhifa_settings_sync(&backend)
    })
    .await;

    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "保存发布设置失败"),
    }
}

async fn set_zhifa_secret(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let Ok(bytes) = Limited::new(body, 32 * 1024).collect().await else {
        return error(StatusCode::BAD_REQUEST, "密钥参数超出限制");
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&bytes.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "密钥参数格式无效");
    };
    let Some(name) = payload["name"].as_str().map(ToOwned::to_owned) else {
        return error(StatusCode::BAD_REQUEST, "缺少密钥字段名");
    };
    let value = payload["value"].as_str().map(ToOwned::to_owned);
    let remember = payload["remember"].as_bool().unwrap_or(true);

    let result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let project = backend
            .workspace
            .registered_business_id("publishing")
            .map_err(|error| error.to_string())?
            .ok_or("最小发布工作区尚未登记")?;
        let non_empty = value
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(ToOwned::to_owned);

        match name.as_str() {
            "yixiaoerApiKey" => {
                let action = match non_empty {
                    Some(input) => publishing::YixiaoerSettingsAction::SetKey { input, remember },
                    None => publishing::YixiaoerSettingsAction::RestoreSaved,
                };
                publishing::update_yixiaoer_settings(&backend, &project, action)?;
            }
            "feishuAppSecret" | "feishuAppToken" | "xiaohongshuAppToken" | "douyinAppToken" => {
                let action = match non_empty {
                    Some(input) => publishing::FeishuSettingsAction::SetEntry {
                        slot: name,
                        input,
                        remember,
                    },
                    None => publishing::FeishuSettingsAction::RestoreSaved { slot: name },
                };
                publishing::update_feishu_settings(&backend, &project, action)?;
            }
            _ => return Err("不支持修改该密钥字段".into()),
        }
        read_zhifa_settings_sync(&backend)
    })
    .await;

    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "保存密钥失败"),
    }
}

fn serve_static(root: &Path, raw_path: &str) -> Response<Body> {
    let rel = raw_path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    let candidate = Path::new(rel);
    if candidate.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return error(StatusCode::BAD_REQUEST, "文件路径无效");
    }
    let mut target = root.join(candidate);
    if !target.is_file() {
        // SPA 前端路由回退 index.html（仅限无扩展名路径）
        if candidate.extension().is_none() {
            target = root.join("index.html");
        } else {
            return error(StatusCode::NOT_FOUND, "静态资源不存在");
        }
    }
    let Ok(canonical) = dunce::canonicalize(&target) else {
        return error(StatusCode::NOT_FOUND, "静态资源不存在");
    };
    if !canonical.starts_with(root) {
        return error(StatusCode::FORBIDDEN, "禁止越界读取文件");
    }
    let Ok(bytes) = fs::read(&canonical) else {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "静态资源读取失败");
    };
    let mime = match canonical.extension().and_then(|ext| ext.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("json") => "application/json; charset=utf-8",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    };
    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_SECURITY_POLICY, POLICY)
        .header("x-content-type-options", "nosniff");
    if rel == "browser-session-worker.js" {
        response = response.header(header::CACHE_CONTROL, "no-store");
    }
    response
        .body(full_body(bytes))
        .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "响应构建失败"))
}

pub(crate) fn json_response(status: StatusCode, value: Value) -> Response<Body> {
    let payload = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .body(full_body(payload))
        .unwrap_or_else(|_| Response::new(full_body(Vec::new())))
}

pub(crate) fn error(status: StatusCode, message: &str) -> Response<Body> {
    json_response(status, json!({ "error": message }))
}

fn full_body(bytes: Vec<u8>) -> Body {
    Body::new(
        Full::new(Bytes::from(bytes))
            .map_err(|never: Infallible| match never {})
            .boxed_unsync(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;
    use tempfile::TempDir;

    fn make_test_backend() -> (TempDir, Arc<Backend>) {
        let dir = TempDir::new().unwrap();
        let web = dir.path().join("web");
        fs::create_dir_all(&web).unwrap();
        fs::write(web.join("index.html"), "<!doctype html><html></html>").unwrap();
        fs::write(web.join("browser-session-worker.js"), "// worker").unwrap();
        let cfg = ServeConfig {
            data_dir: dir.path().join("data"),
            web_dist: web,
            host: "127.0.0.1".into(),
            port: 18769,
            host_label: "test-oracle".into(),
            bridge_channel: None,
        };
        let (backend, _) = init_backend(&cfg).unwrap();
        (dir, backend)
    }

    #[test]
    fn non_loopback_host_is_rejected() {
        assert!(validate_loopback_host("127.0.0.1").is_ok());
        assert!(validate_loopback_host("::1").is_ok());
        assert!(validate_loopback_host("0.0.0.0").is_err());
        assert!(validate_loopback_host("192.168.1.10").is_err());
    }

    #[test]
    fn persisted_session_survives_restart_with_private_permissions() {
        let dir = TempDir::new().unwrap();
        let app_data = dir.path().join("app-data");
        fs::create_dir_all(&app_data).unwrap();
        let first = Credentials::new(18769, &app_data).unwrap();
        let second = Credentials::new(18769, &app_data).unwrap();
        assert_eq!(first.session.len(), 64);
        assert_eq!(first.session, second.session);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(app_data.join(SESSION_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn launch_code_is_single_use_and_grants_session() {
        let (_dir, backend) = make_test_backend();
        let code = backend.credentials.issue_launch_code().unwrap();
        assert_eq!(code.len(), 64);
        let token = backend.credentials.exchange(Some(&code));
        assert!(token.is_some());
        // 二次复用同一个 launch code 必须拒绝
        assert!(backend.credentials.exchange(Some(&code)).is_none());

        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:18769"));
        headers.insert(
            "x-tuyan-session",
            HeaderValue::from_str(&token.unwrap()).unwrap(),
        );
        assert!(backend.credentials.verify_origin(&headers));
        assert!(backend.credentials.verify_session(&headers));
    }

    #[test]
    fn zhifa_settings_exposes_secret_storage_and_persists_fields() {
        let (_dir, backend) = make_test_backend();
        let initial = read_zhifa_settings_sync(&backend).unwrap();
        assert_eq!(initial["capabilities"]["secretStorage"], true);
        assert_eq!(initial["schedule"]["isMasterPublisher"], false);
        assert_eq!(initial["yixiaoer"]["clientId"], "");
    }

    #[test]
    fn http_whitelist_auth_and_isolation_work_end_to_end() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = TempDir::new().unwrap();
        let web = dir.path().join("web");
        fs::create_dir_all(&web).unwrap();
        fs::write(web.join("index.html"), "<!doctype html><html>ok</html>").unwrap();
        fs::write(web.join("browser-session-worker.js"), "// sw").unwrap();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let cfg = ServeConfig {
                data_dir: dir.path().join("data"),
                web_dist: web,
                host: "127.0.0.1".into(),
                port,
                host_label: "e2e-oracle".into(),
                bridge_channel: None,
            };
            let (backend, _) = init_backend(&cfg).unwrap();
            let launch_code = backend.credentials.issue_launch_code().unwrap();

            let srv_backend = Arc::clone(&backend);
            let server_task = tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    let b = Arc::clone(&srv_backend);
                    tokio::spawn(async move {
                        let svc = service_fn(move |req| {
                            let b = Arc::clone(&b);
                            async move { Ok::<_, Infallible>(route(b, req).await) }
                        });
                        let _ = http1::Builder::new()
                            .serve_connection(TokioIo::new(stream), svc)
                            .await;
                    });
                }
            });

            async fn send_raw(port: u16, req: &str) -> (u16, String) {
                let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
                    .await
                    .unwrap();
                stream.write_all(req.as_bytes()).await.unwrap();
                stream.flush().await.unwrap();
                let mut resp = String::new();
                stream.read_to_string(&mut resp).await.unwrap();
                let status = resp
                    .lines()
                    .next()
                    .unwrap()
                    .split_whitespace()
                    .nth(1)
                    .unwrap()
                    .parse::<u16>()
                    .unwrap();
                let body = resp.split("\r\n\r\n").nth(1).unwrap_or("").to_owned();
                (status, body)
            }

            // 1. /health 无需登录，且包含编译版本与纯数字队列摘要
            let (st, body) = send_raw(
                port,
                &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 200);
            let health: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(health["hostLabel"], "e2e-oracle");
            assert!(health["gitCommit"].as_str().is_some_and(|s| !s.is_empty()));
            assert!(health["builtAt"].as_str().is_some_and(|s| !s.is_empty()));
            assert_eq!(health["queue"]["readable"], true);
            assert_eq!(health["queue"]["running"], 0);
            assert_eq!(health["queue"]["following"], 0);

            // 2. 未登录访问 /api/bootstrap 必须 401
            let (st, _) = send_raw(
                port,
                &format!("GET /api/bootstrap HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
            )
            .await;
            assert_eq!(st, 401);

            // 3. POST /browser-session 换 token，二次复用必须 401
            let payload = format!("{{\"code\":\"{launch_code}\"}}");
            let req = format!(
                "POST /browser-session HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            let (st, body) = send_raw(port, &req).await;
            assert_eq!(st, 200);
            let parsed: Value = serde_json::from_str(&body).unwrap();
            let token = parsed["sessionToken"].as_str().unwrap().to_owned();
            let (st_replay, _) = send_raw(port, &req).await;
            assert_eq!(st_replay, 401);

            // 4. 跨站 Origin 必须 403
            let (st_cross, _) = send_raw(
                port,
                &format!(
                    "GET /api/bootstrap HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nX-Tuyan-Session: {token}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st_cross, 403);

            // 5. 带有效 session 读取设置返回 secretStorage: true
            let (st_cfg, cfg_body) = send_raw(
                port,
                &format!(
                    "GET /api/settings/integrations/zhifa HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Tuyan-Session: {token}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st_cfg, 200);
            let cfg_json: Value = serde_json::from_str(&cfg_body).unwrap();
            assert_eq!(cfg_json["capabilities"]["secretStorage"], true);

            // 6. 物理白名单隔离：非发布路由全返回 404
            for forbidden in [
                "GET /api/knowledge/libraries",
                "PUT /api/settings",
                "GET /api/conversations",
                "GET /api/rongjing/templates",
            ] {
                let (st_404, _) = send_raw(
                    port,
                    &format!(
                        "{forbidden} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Tuyan-Session: {token}\r\nConnection: close\r\n\r\n"
                    ),
                )
                .await;
                assert_eq!(st_404, 404, "route {forbidden} must not be exposed");
            }

            server_task.abort();
        });
    }
}
