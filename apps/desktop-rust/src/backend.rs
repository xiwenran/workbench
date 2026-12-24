use crate::local_cli::{self, CliId, LocalCliState};
use crate::workspace::{
    DirectoryInput, DirectoryUpdateError, RegistrationChange, RegistrationError, Workspace,
};
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::body::{Bytes, Frame, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::error::Error;
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::sync::oneshot;

pub(crate) mod agent_guide;
pub(crate) mod document_export;
#[cfg(target_os = "macos")]
pub(crate) mod fs_cleanup;
mod lark_status;
mod media_stream;
mod products;
mod project_initialization;
mod publishing;
mod publishing_cli;
mod research_feedback;
mod research_radar;
mod rongjing;
mod updates;
mod workspace_environment;

pub(crate) use products::netdisk_mcp_bridge;
pub(crate) use products::netdisk_upload_cli;
pub(crate) use products::product_price_fen;
pub(crate) use products::settings::Action as ProductSettingsAction;
pub(crate) use publishing::{FeishuSettingsAction, YixiaoerSettingsAction};

const LAUNCH_TTL: Duration = Duration::from_secs(30);
const CHECK_BOOTSTRAP: u8 = 1;
const CHECK_LOCAL_CLI: u8 = 2;
const CHECK_ATTACHMENT: u8 = 4;
const POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

struct Credentials {
    port: u16,
    launch: Mutex<Option<(String, Instant)>>,
    session: String,
}

impl Credentials {
    fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn verify_origin(&self, headers: &HeaderMap) -> bool {
        let host = read_header(headers, "host");
        let port = self.port;
        (host == Some(format!("127.0.0.1:{port}").as_str())
            || host == Some(format!("localhost:{port}").as_str()))
            && read_header(headers, "sec-fetch-site") != Some("cross-site")
            && match headers.get(header::ORIGIN) {
                None => true,
                Some(value) => host.is_some_and(|host| {
                    value.to_str().ok() == Some(format!("http://{host}").as_str())
                }),
            }
    }

    fn exchange(&self, code: Option<&str>) -> bool {
        let Ok(mut launch) = self.launch.lock() else {
            return false;
        };
        let Some((expected, time)) = launch.as_ref() else {
            return false;
        };
        if time.elapsed() > LAUNCH_TTL || !matches_token(code, expected) {
            return false;
        }
        *launch = None;
        true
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

fn matches_token(actual: Option<&str>, expected: &str) -> bool {
    actual.is_some_and(|value| bool::from(value.as_bytes().ct_eq(expected.as_bytes())))
}

fn read_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

pub(crate) struct ActiveTurn {
    pub(crate) turn_id: String,
    pub(crate) child: Arc<Mutex<Option<std::process::Child>>>,
    pub(crate) cancelled: Arc<AtomicBool>,
}

pub struct Engine {
    pub resources_dir: PathBuf,
    pub app_data: PathBuf,
    pub codex_home: PathBuf,
    pub home: PathBuf,
    pub(crate) local_cli: LocalCliState,
    pub(crate) events: crate::conversations::EventBus,
    active_turns: Mutex<HashMap<String, ActiveTurn>>,
}

impl Engine {
    pub(crate) fn new(
        resources_dir: PathBuf,
        app_data: PathBuf,
        codex_home: PathBuf,
        home: PathBuf,
    ) -> Self {
        Self {
            resources_dir,
            app_data,
            codex_home,
            home,
            local_cli: LocalCliState::default(),
            events: crate::conversations::EventBus::default(),
            active_turns: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn register_active_turn(&self, thread_id: String, turn: ActiveTurn) {
        if let Ok(mut guard) = self.active_turns.lock() {
            guard.insert(thread_id, turn);
        }
    }

    pub(crate) fn clear_active_turn(&self, thread_id: &str, turn_id: &str) {
        if let Ok(mut guard) = self.active_turns.lock() {
            if guard
                .get(thread_id)
                .is_some_and(|active| active.turn_id == turn_id)
            {
                guard.remove(thread_id);
            }
        }
    }

    pub(crate) fn is_turn_active(&self, thread_id: &str) -> bool {
        self.active_turns
            .lock()
            .ok()
            .is_some_and(|guard| guard.contains_key(thread_id))
    }

    pub(crate) fn active_turn_id(&self, thread_id: &str) -> Option<String> {
        self.active_turns
            .lock()
            .ok()
            .and_then(|guard| guard.get(thread_id).map(|t| t.turn_id.clone()))
    }

    pub(crate) fn interrupt_active_turn(&self, thread_id: &str) -> bool {
        let Some(turn) = self
            .active_turns
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(thread_id))
        else {
            return false;
        };
        turn.cancelled.store(true, Ordering::Release);
        if let Ok(mut child_guard) = turn.child.lock() {
            if let Some(child) = child_guard.as_mut() {
                let _ = child.kill();
            }
        }
        true
    }

    pub(crate) fn interrupt_all_turns(&self) {
        let turns: Vec<ActiveTurn> = self
            .active_turns
            .lock()
            .ok()
            .map(|mut guard| guard.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for turn in turns {
            turn.cancelled.store(true, Ordering::Release);
            if let Ok(mut child_guard) = turn.child.lock() {
                if let Some(child) = child_guard.as_mut() {
                    let _ = child.kill();
                }
            }
        }
    }
}

struct Backend {
    credentials: Credentials,
    renderer: PathBuf,
    engine: Arc<Engine>,
    clipboard_root: Result<crate::conversations::clipboard_file::Root, String>,
    workspace: Workspace,
    confirmed_requests: Arc<AtomicU8>,
    native_mutation: Mutex<()>,
    product_settings: Mutex<()>,
    product_sharing: Mutex<()>,
    product_prices: Mutex<()>,
    product_upload_targets: Arc<Mutex<HashMap<String, Option<String>>>>,
    product_upload_drafts: products::ProductUploadDrafts,
    #[cfg(test)]
    directory_upload_fixture: Mutex<Option<products::DirectoryFixture>>,
    selected_images: crate::conversations::preview::SelectedImages,
    feedback_previews: Mutex<research_feedback::Pending>,
    feedback_remote: Mutex<research_feedback::RemotePending>,
    feedback_fetching: Mutex<research_feedback::ActiveReads>,
    feedback_claim_gate: Mutex<()>,
    yixiaoer_connection_gate: Mutex<()>,
    radar_refresh: Mutex<()>,
    project_initializations: Mutex<project_initialization::Previews>,
    workspace_git_mutation: Mutex<()>,
    publishing_feishu: Mutex<publishing::FeishuConnection>,
    publishing_scan: publishing::ScheduleScanState,
    publishing_source_scans: publishing::SourceScans,
    publishing_import_previews: publishing::ImportPreviews,
    publishing_import_jobs: publishing::ImportJobs,
    publishing_scheduler: OnceLock<JoinHandle<()>>,
    source_uploads: tokio::sync::Semaphore,
    agent_guide: agent_guide::State,
    rongjing: rongjing::State,
    updates: updates::UpdateState,
    zhifa_backups: publishing::ZhifaBackupPreviews,
    closing: Arc<AtomicBool>,
}

pub struct Server {
    port: u16,
    pub launch_code: String,
    pub selected_images: crate::conversations::preview::SelectedImages,
    confirmed_requests: Arc<AtomicU8>,
    backend: Arc<Backend>,
    closing: Arc<AtomicBool>,
    stop: Option<oneshot::Sender<()>>,
    worker: Option<JoinHandle<()>>,
}

impl Server {
    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn seed_directory_resume_fixture(&self, project: &str) -> Result<Value, String> {
        products::seed_directory_fixture(&self.backend, project)
    }

    pub(crate) fn prepare_clipboard_attachment(
        &self,
        thread: String,
        name: String,
        mime: String,
        bytes: Vec<u8>,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            if backend.closing.load(Ordering::Acquire) {
                return Err("工作台正在关闭，附件未加入草稿".into());
            }
            let root = backend.clipboard_root.as_ref().map_err(Clone::clone)?;
            crate::conversations::clipboard_file::save(
                root,
                &backend.selected_images,
                &thread,
                &name,
                &mime,
                bytes,
            )
            .map_err(|error| error.to_string())
        }
    }

    pub(crate) fn open_workspace_directory(
        &self,
        cwd: String,
        target: String,
    ) -> impl FnOnce() -> Result<(), String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            if target == "reveal" {
                return workspace_environment::reveal_path(&backend.workspace, &cwd);
            }
            workspace_environment::open_directory(&backend.workspace, &cwd, &target)
        }
    }

    pub(crate) fn prepare_workspace_git(
        &self,
        mut input: Value,
    ) -> impl FnOnce() -> Result<(workspace_environment::MutationPlan, Option<String>), String>
        + Send
        + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let _lock = backend
                .workspace_git_mutation
                .try_lock()
                .map_err(|_| "正在处理 Git 操作")?;
            let owner = if input["action"] == "removeWorktree" {
                let owner = input
                    .as_object_mut()
                    .and_then(|fields| fields.remove("threadId"))
                    .and_then(|id| {
                        id.as_str()
                            .filter(|id| crate::conversations::is_thread_id(id))
                            .map(str::to_owned)
                    })
                    .ok_or("无法确认当前会话的工作目录")?;
                let cwd = input["cwd"].as_str().ok_or("无法确认当前会话的工作目录")?;
                check_workspace_git_session(&backend.engine, &owner, Path::new(cwd))?;
                Some(owner)
            } else {
                None
            };
            let plan = workspace_environment::prepare(&backend.workspace, &input)
                .map_err(|error| error.to_string())?;
            Ok((plan, owner))
        }
    }

    pub(crate) fn apply_workspace_git(
        &self,
        plan: workspace_environment::MutationPlan,
        owner: Option<String>,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let _lock = backend
                .workspace_git_mutation
                .try_lock()
                .map_err(|_| "正在处理 Git 操作")?;
            if backend.closing.load(Ordering::Acquire) {
                return Err("工作台正在关闭，Git 操作尚未开始".into());
            }
            if let Some(owner) = owner.as_deref() {
                check_workspace_git_session(&backend.engine, owner, plan.source_directory())?;
            }
            workspace_environment::apply(&backend.workspace, plan)
                .map_err(|error| error.to_string())
        }
    }

    #[cfg(test)]
    pub fn start(renderer: PathBuf, engine: Engine) -> Result<Self, Box<dyn Error>> {
        Self::start_with_cli(renderer, engine, None)
    }

    pub(crate) fn start_with_cli(
        renderer: PathBuf,
        engine: Engine,
        channel: Option<&'static str>,
    ) -> Result<Self, Box<dyn Error>> {
        let projects = crate::profile::safe_subdir(
            engine.app_data.parent().ok_or("工作台隔离目录缺失")?,
            "projects",
        )?;
        Self::start_at(renderer, engine, projects, channel)
    }

    pub(crate) fn start_production(
        renderer: PathBuf,
        engine: Engine,
        projects: PathBuf,
    ) -> Result<Self, Box<dyn Error>> {
        Self::start_at(renderer, engine, projects, Some("production"))
    }

    fn start_at(
        renderer: PathBuf,
        engine: Engine,
        projects: PathBuf,
        channel: Option<&'static str>,
    ) -> Result<Self, Box<dyn Error>> {
        if !renderer.join("index.html").is_file() {
            return Err("缺少前端界面构建产物".into());
        }
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        socket.set_nonblocking(true)?;
        let port = socket.local_addr()?.port();
        let launch_code = random_token()?;
        let confirmed_requests = Arc::new(AtomicU8::new(0));
        let selected_images = crate::conversations::preview::SelectedImages::open(&engine.app_data);
        let closing = Arc::new(AtomicBool::new(false));
        let engine = Arc::new(engine);
        let backend = Arc::new(Backend {
            credentials: Credentials {
                port,
                launch: Mutex::new(Some((launch_code.clone(), Instant::now()))),
                session: random_token()?,
            },
            renderer,
            workspace: Workspace::new(engine.app_data.clone(), projects),
            clipboard_root: crate::conversations::clipboard_file::Root::open(&engine.app_data)
                .map_err(|error| format!("剪贴板附件目录暂不可用：{error}")),
            confirmed_requests: Arc::clone(&confirmed_requests),
            native_mutation: Mutex::new(()),
            product_settings: Mutex::new(()),
            product_sharing: Mutex::new(()),
            product_prices: Mutex::new(()),
            product_upload_targets: Default::default(),
            product_upload_drafts: Default::default(),
            #[cfg(test)]
            directory_upload_fixture: Default::default(),
            selected_images: selected_images.clone(),
            feedback_previews: Mutex::new(Default::default()),
            feedback_remote: Mutex::new(Default::default()),
            feedback_fetching: Mutex::new(Default::default()),
            feedback_claim_gate: Mutex::new(()),
            yixiaoer_connection_gate: Mutex::new(()),
            radar_refresh: Mutex::new(()),
            project_initializations: Default::default(),
            workspace_git_mutation: Mutex::new(()),
            publishing_feishu: Mutex::new(Default::default()),
            publishing_scan: Default::default(),
            publishing_source_scans: Default::default(),
            publishing_import_previews: Default::default(),
            publishing_import_jobs: Default::default(),
            publishing_scheduler: OnceLock::new(),
            source_uploads: tokio::sync::Semaphore::new(2),
            agent_guide: Default::default(),
            rongjing: Default::default(),
            updates: Default::default(),
            zhifa_backups: Default::default(),
            closing: Arc::clone(&closing),
            engine,
        });
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let listener = {
            let _guard = runtime.enter();
            tokio::net::TcpListener::from_std(socket)?
        };
        let (stop, mut stopped) = oneshot::channel();
        let scheduler = publishing::start_schedule(&backend)?;
        backend
            .publishing_scheduler
            .set(scheduler)
            .map_err(|_| std::io::Error::other("发布调度已启动"))?;
        rongjing::spawn_startup_sweep(Arc::clone(&backend));
        runtime.spawn(research_feedback::run_feedback_scheduler(Arc::clone(
            &backend,
        )));
        if let Some(channel) = channel {
            agent_guide::spawn_startup_warmup(Arc::clone(&backend));
            runtime.spawn(publishing_cli::run(Arc::clone(&backend), channel));
        }
        let state = Arc::clone(&backend);
        let worker = thread::spawn(move || {
            runtime.block_on(async {
                loop {
                    let connection = tokio::select! {
                        _ = &mut stopped => break,
                        connection = listener.accept() => connection,
                    };
                    let Ok((socket, _)) = connection else { break };
                    let state = Arc::clone(&state);
                    tokio::spawn(async move {
                        let _ = http1::Builder::new()
                            .timer(hyper_util::rt::TokioTimer::new())
                            .header_read_timeout(Duration::from_secs(10))
                            .serve_connection(
                                TokioIo::new(socket),
                                service_fn(move |req| route(req, state.clone())),
                            )
                            .await;
                    });
                }
            });
        });
        Ok(Self {
            port,
            launch_code,
            selected_images,
            confirmed_requests,
            backend,
            closing,
            stop: Some(stop),
            worker: Some(worker),
        })
    }

    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub(crate) fn rongjing_output_directory(
        &self,
        slot: crate::workspace::RongjingOutputSlot,
    ) -> Result<Option<PathBuf>, String> {
        self.backend
            .workspace
            .rongjing_output_directory(slot)
            .map_err(|error| error.to_string())
    }

    pub(crate) fn remember_rongjing_output_directory(
        &self,
        slot: crate::workspace::RongjingOutputSlot,
        directory: &Path,
    ) -> Result<(), String> {
        self.backend
            .workspace
            .remember_rongjing_output_directory(slot, directory)
            .map_err(|error| error.to_string())
    }

    pub(crate) fn rongjing_exporter(
        &self,
    ) -> impl FnOnce(&str, &str, &Path) -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move |project, job, directory| rongjing::export(&backend, project, job, directory)
    }

    pub(crate) fn rongjing_output_picker(
        &self,
        slot: crate::workspace::RongjingOutputSlot,
    ) -> impl FnOnce(PathBuf) -> Result<PathBuf, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move |path| rongjing::select_output(&backend, slot, &path)
    }

    pub(crate) fn rongjing_output_reader(
        &self,
        slot: crate::workspace::RongjingOutputSlot,
    ) -> impl FnOnce() -> Result<Option<PathBuf>, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || rongjing::output_directory(&backend, slot)
    }

    pub(crate) fn rongjing_operation_starter(
        &self,
    ) -> impl FnOnce(String, Value, crate::workspace::RongjingOutputSlot, Option<PathBuf>) -> Result<Value, String>
        + Send
        + 'static {
        let backend = Arc::clone(&self.backend);
        move |project, input, slot, directory| {
            rongjing::start_desktop_operation(&backend, &project, input, slot, directory.as_deref())
        }
    }

    pub(crate) fn rongjing_output_revealer(
        &self,
    ) -> impl FnOnce(Option<String>, Option<crate::workspace::RongjingOutputSlot>, PathBuf) -> Result<(), String>
        + Send
        + 'static {
        let backend = Arc::clone(&self.backend);
        move |project, slot, directory| {
            rongjing::reveal_output_directory(&backend, project.as_deref(), slot, &directory)
        }
    }

    pub(crate) fn rongjing_batch_output_picker(
        &self,
    ) -> impl FnOnce(PathBuf) -> Result<PathBuf, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move |path| rongjing::select_batch_output(&backend, &path)
    }

    pub(crate) fn rongjing_batch_output_reader(
        &self,
    ) -> impl FnOnce() -> Result<Option<PathBuf>, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || rongjing::batch_output(&backend)
    }

    pub(crate) fn rongjing_batch_starter(
        &self,
    ) -> impl FnOnce(String, Value, PathBuf) -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move |project, input, directory| {
            rongjing::start_desktop_batch(&backend, &project, input, &directory)
        }
    }

    pub(crate) fn rongjing_presentation_importer(
        &self,
        project: String,
    ) -> Result<
        impl FnOnce(PathBuf, Arc<document_export::StopToken>) -> Result<Value, String>
            + Send
            + 'static,
        String,
    > {
        rongjing::presentation_importer(Arc::clone(&self.backend), project)
    }

    pub fn window_check(&self, with_attachment: bool) -> impl Fn() -> bool + Send + 'static {
        let requests = Arc::clone(&self.confirmed_requests);
        let expected =
            CHECK_BOOTSTRAP | CHECK_LOCAL_CLI | if with_attachment { CHECK_ATTACHMENT } else { 0 };
        move || requests.load(Ordering::Acquire) & expected == expected
    }

    pub(crate) fn feishu_settings_action(
        &self,
        project: String,
        action: publishing::FeishuSettingsAction,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || publishing::update_feishu_settings(&backend, &project, action)
    }

    pub(crate) fn yixiaoer_settings_action(
        &self,
        project: String,
        action: YixiaoerSettingsAction,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || publishing::update_yixiaoer_settings(&backend, &project, action)
    }

    pub(crate) fn product_settings_action(
        &self,
        project: String,
        action: ProductSettingsAction,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || products::settings::apply(&backend, &project, action)
    }
}

fn check_workspace_git_session(engine: &Engine, id: &str, cwd: &Path) -> Result<(), String> {
    if engine.is_turn_active(id) {
        return Err("当前会话仍在运行，请等待回合结束后再操作".into());
    }
    let Some(record) =
        crate::conversations::read(engine, &Workspace::new(engine.app_data.clone(), cwd.to_path_buf()), id, crate::conversations::HistoryQuery::Recent)
            .ok()
    else {
        return Err("无法核对当前会话的工作目录".into());
    };
    let actual = record["thread"]["cwd"]
        .as_str()
        .and_then(|path| dunce::canonicalize(path).ok());
    if record["thread"]["id"] != id
        || actual.as_ref() != dunce::canonicalize(cwd).ok().as_ref()
        || actual.is_none()
    {
        return Err("当前会话的工作目录已变化，请刷新后确认".into());
    }
    Ok(())
}

impl Drop for Server {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::Release);
        self.backend.engine.interrupt_all_turns();
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn random_token() -> Result<String, Box<dyn Error>> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("无法建立本机会话：{error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

type Body = UnsyncBoxBody<Bytes, Infallible>;

async fn route(
    request: Request<Incoming>,
    backend: Arc<Backend>,
) -> Result<Response<Body>, Infallible> {
    let headers = request.headers();
    let path = request.uri().path();
    let method = request.method();
    let confirmed_request = match (method, path) {
        (&Method::GET, "/api/bootstrap") => CHECK_BOOTSTRAP,
        (&Method::GET, "/api/local-cli/status" | "/api/local-cli/health") => CHECK_LOCAL_CLI,
        (&Method::GET, path)
            if path.starts_with("/api/conversations/") && path.ends_with("/file-preview") =>
        {
            CHECK_ATTACHMENT
        }
        _ => 0,
    };
    let credentials = &backend.credentials;
    let mut result = if !credentials.verify_origin(headers) {
        error(StatusCode::FORBIDDEN, "跨来源请求已拒绝")
    } else if (path == "/api" || path.starts_with("/api/")) && !credentials.verify_session(headers)
    {
        error(StatusCode::UNAUTHORIZED, "工作台会话未授权")
    } else if method == Method::GET && path == "/api/local-cli/status" {
        let refresh = request
            .uri()
            .query()
            .is_some_and(|q| q.split('&').any(|pair| pair == "refresh=1" || pair == "refresh=true"));
        state_json(backend.clone(), move |state| {
            let home = local_cli::user_home_for_cli(&state.engine.home);
            Ok(state.engine.local_cli.snapshot(&state.engine.app_data, &home, refresh))
        })
        .await
    } else if method == Method::GET && path == "/api/local-cli/health" {
        state_json(backend.clone(), |state| {
            let home = local_cli::user_home_for_cli(&state.engine.home);
            Ok(state.engine.local_cli.health(&state.engine.app_data, &home))
        })
        .await
    } else if method == Method::POST && path == "/api/local-cli/select" {
        local_cli_select_request(backend.clone(), request.into_body()).await
    } else if method == Method::POST && path == "/api/local-cli/open-login" {
        local_cli_open_login_request(backend.clone(), request.into_body()).await
    } else if publishing::zhifa_backup_route(method, path) {
        let query = request.uri().query().map(str::to_owned);
        publishing::handle_zhifa_backup(
            backend.clone(),
            method.clone(),
            path.to_owned(),
            query,
            request.into_body(),
        )
        .await
    } else if method == Method::GET && path == "/api/lark/status" {
        lark_status::handle_status().await
    } else if let (&Method::GET, Some(thread)) = (method, path.strip_prefix("/api/lark/documents/"))
    {
        let thread = thread.to_owned();
        state_json(backend.clone(), move |backend| {
            Ok(lark_status::document_messages(
                &backend.engine.app_data,
                &thread,
            )?)
        })
        .await
    } else if path == "/api/lark/targets"
        && matches!(method, &Method::GET | &Method::PUT | &Method::DELETE)
    {
        lark_status::handle_targets(backend.clone(), method.clone(), request.into_body()).await
    } else if method == Method::GET
        && path.starts_with("/api/conversations/")
        && (path.ends_with("/context-usage") || path.ends_with("/usage"))
    {
        let snapshot = path.ends_with("/usage");
        let thread = path
            .trim_start_matches("/api/conversations/")
            .trim_end_matches("/context-usage")
            .trim_end_matches("/usage")
            .to_owned();
        native_state(backend.clone(), move |engine| {
            if snapshot {
                crate::conversations::usage_snapshot(engine, &thread)
            } else {
                crate::conversations::latest_context_usage(engine, &thread)
            }
        })
        .await
    } else if let Some(action) = updates::route(method, path) {
        updates::handle(backend.clone(), action, request.into_body()).await
    } else if let Some((project, action)) = project_initialization::route(method, path) {
        project_initialization::handle(
            backend.clone(),
            project.to_owned(),
            action,
            request.into_body(),
        )
        .await
    } else if workspace_environment::route(method, path) {
        workspace_environment::handle(backend.clone(), request.uri()).await
    } else if let Some(action) = rongjing::route(method, path) {
        rongjing::handle(backend.clone(), action, request).await
    } else if let Some(action) = agent_guide::route(method, request.uri()) {
        agent_guide::handle(backend.clone(), action, request.into_body()).await
    } else if let Some(action) = research_radar::route(method, request.uri()) {
        research_radar::handle(backend.clone(), action, request.into_body()).await
    } else if let (&Method::GET, Some(project)) =
        (method, crate::workspace::research::feedback::route(path))
    {
        let project = project.to_owned();
        state_json(backend.clone(), move |backend| {
            crate::workspace::research::feedback::view(&backend.workspace, &project)
        })
        .await
    } else if let (&Method::POST, Some((project, action))) = (method, research_feedback::route(path))
    {
        research_feedback::handle(
            backend.clone(),
            project.to_owned(),
            action,
            request.into_body(),
        )
        .await
    } else if let Some(project) = publishing::route(method, path) {
        publishing::handle(backend.clone(), project).await
    } else if let Some(action) = publishing::local_route(method, request.uri()) {
        publishing::local_handle(backend.clone(), action, request.into_body()).await
    } else if method == Method::GET && path == "/api/zhifa/status" {
        publishing::zhifa_status(backend.clone(), request.uri()).await
    } else if method == Method::POST && path == "/api/zhifa/publish" {
        publishing::manage_schedule(
            backend.clone(),
            request.into_body(),
            publishing::ScheduleAction::ZhifaPublish,
        )
        .await
    } else if method == Method::POST
        && matches!(path, "/api/zhifa/scheduler/start" | "/api/zhifa/scheduler/stop")
    {
        let action = match path {
            "/api/zhifa/scheduler/start" => publishing::ScheduleAction::ZhifaStart,
            _ => publishing::ScheduleAction::ZhifaStop,
        };
        publishing::manage_schedule(backend.clone(), request.into_body(), action).await
    } else if method == Method::GET && path == "/api/zhifa/records" {
        publishing::feishu_records(backend.clone(), request.uri()).await
    } else if (method == Method::GET || method == Method::PUT) && path == "/api/zhifa/workspace-state"
    {
        publishing::handle_workspace_state(backend.clone(), request).await
    } else if method == Method::GET && path == "/api/zhifa/media" {
        publishing::source_media(backend.clone(), request.uri()).await
    } else if method == Method::PUT && path == "/api/zhifa/sources/upload" {
        publishing::handle_source_upload(backend.clone(), request).await
    } else if method == Method::POST
        && matches!(
            path,
            "/api/zhifa/sources"
                | "/api/zhifa/scan"
                | "/api/zhifa/sources/upload-session"
                | "/api/zhifa/sources/upload/complete"
        )
    {
        let action = match path {
            "/api/zhifa/sources" => publishing::SourceAction::Register,
            "/api/zhifa/sources/upload-session" => publishing::SourceAction::BeginUpload,
            "/api/zhifa/sources/upload/complete" => publishing::SourceAction::CompleteUpload,
            _ => publishing::SourceAction::Scan,
        };
        publishing::handle_sources(backend.clone(), action, request.into_body()).await
    } else if method == Method::GET && path == "/api/zhifa/accounts" {
        publishing::yixiaoer_accounts(backend.clone(), request.uri()).await
    } else if let Some(action) = publishing::settings_routes::route(method, path) {
        publishing::settings_routes::handle(backend.clone(), action, request).await
    } else if method == Method::GET && path == "/api/zhifa/yixiaoer/product-cards" {
        publishing::yixiaoer_product_cards(backend.clone(), request.uri()).await
    } else if method == Method::POST && path == "/api/zhifa/accounts/authorize" {
        publishing::authorize_yixiaoer_accounts(backend.clone(), request.into_body()).await
    } else if method == Method::POST && path == "/api/zhifa/schedule/validate" {
        publishing::validate_import_schedule(backend.clone(), request.into_body()).await
    } else if method == Method::POST && path == "/api/zhifa/import/preview" {
        publishing::handle_import_preview(backend.clone(), request.into_body()).await
    } else if method == Method::POST && path == "/api/zhifa/import/confirm" {
        publishing::handle_confirm(backend.clone(), request.into_body()).await
    } else if let Some(id) = (method == Method::GET)
        .then(|| publishing::job_route(path))
        .flatten()
    {
        publishing::handle_job(backend.clone(), id, request.uri()).await
    } else if method == Method::POST && path == "/api/publishing/schedule/scan" {
        publishing::scan_schedule(backend.clone(), request.into_body()).await
    } else if method == Method::POST
        && matches!(
            path,
            "/api/publishing/schedule/queue"
                | "/api/publishing/schedule/jobs"
                | "/api/publishing/schedule/cancel"
                | "/api/publishing/schedule/start"
                | "/api/publishing/schedule/stop"
                | "/api/publishing/schedule/dispatch"
        )
    {
        let action = match path {
            "/api/publishing/schedule/queue" => publishing::ScheduleAction::Queue,
            "/api/publishing/schedule/cancel" => publishing::ScheduleAction::Cancel,
            "/api/publishing/schedule/start" => publishing::ScheduleAction::Start,
            "/api/publishing/schedule/stop" => publishing::ScheduleAction::Stop,
            "/api/publishing/schedule/dispatch" => publishing::ScheduleAction::Dispatch,
            _ => publishing::ScheduleAction::List,
        };
        publishing::manage_schedule(backend.clone(), request.into_body(), action).await
    } else if method == Method::POST && path == "/api/publishing/preparations" {
        publishing::create_preparation(backend.clone(), request.into_body()).await
    } else if method == Method::POST && path == "/api/publishing/preparations/cancel" {
        publishing::cancel_preparation(backend.clone(), request.into_body()).await
    } else if method == Method::POST && path == "/api/publishing/preparations/materials" {
        publishing::download_materials(backend.clone(), request.into_body()).await
    } else if method == Method::POST
        && matches!(
            path,
            "/api/publishing/preparations/receipt"
                | "/api/publishing/preparations/reconcile"
                | "/api/publishing/preparations/sync"
        )
    {
        let action = match path {
            "/api/publishing/preparations/sync" => publishing::ReceiptAction::SyncFeishu,
            "/api/publishing/preparations/reconcile" => publishing::ReceiptAction::Reconcile,
            _ => publishing::ReceiptAction::Lookup,
        };
        publishing::check_receipt(backend.clone(), request.into_body(), action).await
    } else if method == Method::POST
        && matches!(
            path,
            "/api/publishing/preparations/submit" | "/api/publishing/preparations/dispatch-preview"
        )
    {
        let send = path == "/api/publishing/preparations/submit";
        publishing::submit_preparation(backend.clone(), request.into_body(), send).await
    } else if let Some(project) = (method == Method::GET)
        .then(|| publishing::preparation_route(path))
        .flatten()
    {
        publishing::list_preparations(backend.clone(), project).await
    } else if let Some(project) = (method == Method::GET)
        .then(|| publishing::schedule_scan_route(path))
        .flatten()
    {
        publishing::schedule_scan_latest(backend.clone(), project).await
    } else if let Some(action) = products::route(method, request.uri()) {
        products::handle(backend.clone(), action, request).await
    } else if let Some(action) = project_action(method, path) {
        project_request(backend.clone(), action, request.into_body()).await
    } else if let Some(action) = sending_path(method, path) {
        sending_request(backend.clone(), action, request.into_body()).await
    } else if let Some(id) = events_thread(method, path) {
        let cursor = read_header(headers, "last-event-id")
            .map(str::to_owned)
            .or_else(|| {
                let url =
                    tauri::Url::parse(&format!("http://127.0.0.1/?{}", request.uri().query()?))
                        .ok()?;
                url.query_pairs()
                    .find(|(name, _)| name == "after")
                    .map(|(_, value)| value.into_owned())
            });
        let paged_history = request.uri().query() == Some("recent=1");
        conversation_event_stream(backend.clone(), id.to_owned(), cursor, paged_history).await
    } else if let Some((id, action)) = native_action_path(method, path) {
        native_action_request(
            backend.clone(),
            id.to_owned(),
            action.to_owned(),
            request.into_body(),
        )
        .await
    } else {
        match (method, path) {
            (&Method::GET, "/health") => json_response(
                StatusCode::OK,
                json!({"status":"ok","service":"content-workbench","version":crate::updates::HOST_VERSION}),
            ),
            (&Method::POST, "/_desktop/session") => {
                let direct = read_header(headers, "origin") == Some(credentials.origin().as_str());
                if direct && credentials.exchange(read_header(headers, "x-tuyan-launch")) {
                    let mut result = json_response(StatusCode::OK, json!({"ok":true}));
                    let cookie = format!(
                        "tuyan_session_{}={}; Path=/api; HttpOnly; SameSite=Strict",
                        credentials.port, credentials.session
                    );
                    result.headers_mut().insert(
                        header::SET_COOKIE,
                        HeaderValue::from_str(&cookie).expect("validated cookie"),
                    );
                    result
                } else {
                    error(StatusCode::UNAUTHORIZED, "工作台启动会话已过期或无效")
                }
            }
            (&Method::GET, "/api/bootstrap") => {
                state_json(backend.clone(), |state| {
                    let mut data = state
                        .workspace
                        .bootstrap_with_resources(Some(&state.engine.resources_dir))?;
                    data["bitbrowserPublishing"] = false.into();
                    Ok(data)
                })
                .await
            }
            (&Method::GET, "/api/groups") => {
                state_json(backend.clone(), |state| Ok(json!(state.workspace.groups()?))).await
            }
            (&Method::GET, "/api/runtime-components") => {
                json_response(StatusCode::OK, json!({"mode":"full","components":[]}))
            }
            (&Method::GET, "/api/settings") => {
                state_json(backend.clone(), |state| {
                    state.workspace.public_settings_view()
                })
                .await
            }
            (&Method::PUT, "/api/settings") => {
                let bytes = match Limited::new(request.into_body(), 256 * 1024).collect().await {
                    Ok(body) => body.to_bytes(),
                    Err(_) => return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "设置内容过大")),
                };
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(input) => {
                        state_json(backend.clone(), move |state| {
                            state.workspace.save_settings(&input)
                        })
                        .await
                    }
                    Err(_) => error(StatusCode::BAD_REQUEST, "设置内容必须是有效 JSON"),
                }
            }
            (&Method::GET, "/api/skills") => json_response(StatusCode::OK, json!({"skills":[]})),
            (&Method::GET, "/api/skills/catalogs") => {
                json_response(StatusCode::OK, json!({"catalogs":[]}))
            }
            (&Method::POST, "/api/settings/integrations/rongjing/check") => json_response(
                StatusCode::OK,
                json!({"connected":true,"ok":true,"message":"笔记制作内置引擎已就绪"}),
            ),
            (&Method::PUT, "/api/settings/integrations/rongjing") => {
                let bytes = match Limited::new(request.into_body(), 64 * 1024).collect().await {
                    Ok(body) => body.to_bytes(),
                    Err(_) => return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "设置内容过大")),
                };
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(patch) => {
                        state_json(backend.clone(), move |state| {
                            state
                                .workspace
                                .save_settings(&json!({"integrations": {"rongjing": patch}}))
                        })
                        .await
                    }
                    Err(_) => error(StatusCode::BAD_REQUEST, "设置内容必须是有效 JSON"),
                }
            }
            (&Method::PATCH, "/api/settings/sidebar-navigation") => {
                match Limited::new(request.into_body(), 1024).collect().await {
                    Ok(body) => match serde_json::from_slice(&body.to_bytes()) {
                        Ok(value) if Workspace::valid_sidebar_input(&value) => {
                            state_json(backend.clone(), move |state| {
                                state.workspace.sidebar(&value)
                            })
                            .await
                        }
                        _ => error(StatusCode::BAD_REQUEST, "侧栏导航设置无效。"),
                    },
                    Err(_) => error(StatusCode::PAYLOAD_TOO_LARGE, "侧栏请求过大。"),
                }
            }
            (&Method::GET, "/api/conversations/directories") => {
                state_json(backend.clone(), |backend| backend.workspace.directories()).await
            }
            (&Method::GET, "/api/conversations/skills") => {
                let thread = request
                    .uri()
                    .query()
                    .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
                    .and_then(|url| {
                        url.query_pairs()
                            .find(|(key, _)| key == "threadId")
                            .map(|(_, value)| value.into_owned())
                    });
                state_json(backend.clone(), move |backend| {
                    crate::conversations::skills::catalogue(
                        &backend.engine,
                        &backend.workspace,
                        thread.as_deref(),
                    )
                    .map_err(Into::into)
                })
                .await
            }
            (&Method::POST, "/api/conversations/skills/config") => {
                skill_config_request(backend.clone(), request.into_body()).await
            }
            (&Method::GET, "/api/conversations/skill-registrations") => {
                state_json(backend.clone(), |state| {
                    state.workspace.skill_registrations()
                })
                .await
            }
            (&Method::POST, "/api/conversations/skill-registrations")
            | (&Method::DELETE, "/api/conversations/skill-registrations") => {
                let save = method == Method::POST;
                skill_registration_request(backend.clone(), request.into_body(), save).await
            }
            (&Method::POST, "/api/conversations/directories")
            | (&Method::DELETE, "/api/conversations/directories") => {
                let add = method == Method::POST;
                directories_request(backend.clone(), request.into_body(), add).await
            }
            (&Method::GET, "/api/conversations/preferences") => {
                state_json(backend.clone(), |state| state.workspace.preferences()).await
            }
            (&Method::GET, "/api/conversations/recovery") => {
                recovery_state(
                    backend.clone(),
                    StatusCode::OK,
                    StatusCode::SERVICE_UNAVAILABLE,
                    crate::conversations::recovery::list,
                )
                .await
            }
            (&Method::POST, "/api/conversations/recovery/dismiss") => {
                update_recovery(backend.clone(), None, request.into_body()).await
            }
            (&Method::POST, path)
                if path
                    .strip_prefix("/api/conversations/recovery/")
                    .is_some_and(crate::conversations::recovery_id) =>
            {
                let id = path
                    .trim_start_matches("/api/conversations/recovery/")
                    .to_owned();
                update_recovery(backend.clone(), Some(id), request.into_body()).await
            }
            (&Method::GET, "/api/conversations/native-capabilities") => json_response(
                StatusCode::OK,
                crate::conversations::actions::capabilities(),
            ),
            (&Method::GET, "/api/conversations/approval-requirements") => {
                native_state(
                    backend.clone(),
                    crate::conversations::actions::approval_requirements,
                )
                .await
            }
            (&Method::GET, "/api/conversations/modes") => json_response(
                StatusCode::OK,
                json!({"data": [{"id": "plan", "label": "只读规划"}, {"id": "auto", "label": "工作区自动执行"}]}),
            ),
            (&Method::GET, "/api/conversations/client-state") => {
                state_json(backend.clone(), |state| state.workspace.drafts()).await
            }
            (&Method::PATCH, "/api/conversations/client-state") => {
                patch_draft_request(backend.clone(), request.into_body()).await
            }
            (&Method::PUT, "/api/conversations/client-state") => {
                match Limited::new(request.into_body(), 2 * 1024 * 1024)
                    .collect()
                    .await
                {
                    Ok(body) => match serde_json::from_slice::<Value>(&body.to_bytes()) {
                        Ok(input) => match crate::workspace::draft_input(input) {
                            Ok((key, value)) => {
                                state_json(backend.clone(), move |state| {
                                    let _guard = state
                                        .native_mutation
                                        .lock()
                                        .map_err(|_| "会话操作暂不可用")?;
                                    state.workspace.save_draft(key, value)
                                })
                                .await
                            }
                            Err(message) => error(StatusCode::BAD_REQUEST, message),
                        },
                        Err(_) => error(StatusCode::BAD_REQUEST, "会话草稿或选择无效"),
                    },
                    Err(_) => error(StatusCode::PAYLOAD_TOO_LARGE, "会话草稿请求过大"),
                }
            }
            (&Method::PUT, "/api/conversations/preferences") => {
                match Limited::new(request.into_body(), 2 * 1024 * 1024)
                    .collect()
                    .await
                {
                    Ok(body) => match serde_json::from_slice::<Value>(&body.to_bytes()) {
                        Ok(value) => match crate::workspace::normalize_preferences(&value) {
                            Ok(preferences) => {
                                state_json(backend.clone(), move |state| {
                                    state.workspace.save_preferences(preferences)
                                })
                                .await
                            }
                            Err(message) => error(StatusCode::BAD_REQUEST, &message),
                        },
                        Err(_) => error(StatusCode::BAD_REQUEST, "会话偏好必须是有效 JSON"),
                    },
                    Err(_) => error(StatusCode::PAYLOAD_TOO_LARGE, "会话偏好请求过大"),
                }
            }
            (&Method::GET, "/api/conversations") => {
                let query = request
                    .uri()
                    .query()
                    .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
                    .map(|url| url.query_pairs().into_owned().collect::<HashMap<_, _>>())
                    .unwrap_or_default();
                state_json(backend.clone(), move |backend| {
                    if let Some(project) = query.get("projectId") {
                        let cwd = query.get("cwd").ok_or("请选择业务工作区目录")?;
                        let cwd = dunce::canonicalize(cwd).map_err(|_| "业务工作区目录不可用")?;
                        if backend
                            .workspace
                            .conversation_business(&cwd, Some(project))?
                            .is_none()
                        {
                            return Err("业务工作区归属无法核对".into());
                        }
                    }
                    if query.get("includePinned").is_some_and(|flag| flag == "1")
                        && query.contains_key("cwd")
                        && !query.contains_key("cursor")
                        && !query.contains_key("search")
                        && query.get("archived").is_some_and(|flag| flag == "0")
                    {
                        return crate::conversations::list_with_pins(
                            &backend.engine,
                            &query,
                            &backend.workspace.preferences()?,
                        )
                        .map_err(Into::into);
                    }
                    crate::conversations::list(&backend.engine, &query).map_err(Into::into)
                })
                .await
            }
            (&Method::GET, path)
                if path
                    .strip_prefix("/api/conversations/")
                    .and_then(|path| path.strip_suffix("/queue"))
                    .is_some_and(crate::conversations::is_thread_id) =>
            {
                json_response(StatusCode::OK, json!({ "items": [] }))
            }
            (&Method::GET, path)
                if path
                    .strip_prefix("/api/conversations/")
                    .and_then(|path| path.strip_suffix("/message-text"))
                    .is_some_and(crate::conversations::is_thread_id) =>
            {
                let thread = path
                    .trim_start_matches("/api/conversations/")
                    .trim_end_matches("/message-text")
                    .to_owned();
                match message_text_query(request.uri()) {
                    Some((turn, item, before)) => {
                        state_json(backend.clone(), move |backend| {
                            crate::conversations::message_text(
                                &backend.engine,
                                &thread,
                                &turn,
                                &item,
                                before.as_deref(),
                            )
                            .map_err(Into::into)
                        })
                        .await
                    }
                    None => error(StatusCode::BAD_REQUEST, "会话正文参数无效"),
                }
            }
            (&Method::GET | &Method::DELETE, "/api/conversations/draft/file-preview") => {
                let query = request
                    .uri()
                    .query()
                    .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok());
                let params = query
                    .as_ref()
                    .map(|url| url.query_pairs().into_owned().collect::<Vec<_>>())
                    .unwrap_or_default();
                match params.as_slice() {
                    [(key, owner), (name, token)] if key == "owner" && name == "selected" => {
                        let (owner, token) = (owner.clone(), token.clone());
                        let images = backend.selected_images.clone();
                        if method == Method::DELETE {
                            match tokio::task::spawn_blocking(move || {
                                images
                                    .discard_draft(&owner, &token)
                                    .map_err(|error| error.to_string())
                            })
                            .await
                            {
                                Ok(Ok(())) => json_response(StatusCode::OK, json!({"ok":true})),
                                _ => error(StatusCode::BAD_REQUEST, "草稿照片选择未能撤销"),
                            }
                        } else {
                            match tokio::task::spawn_blocking(move || {
                                images
                                    .read_draft(&owner, &token)
                                    .map_err(|error| error.to_string())
                            })
                            .await
                            {
                                Ok(Ok(crate::conversations::preview::Preview::Image {
                                    mime,
                                    bytes,
                                })) => {
                                    let mut result = response(StatusCode::OK, mime, bytes);
                                    result.headers_mut().insert(
                                        header::CONTENT_SECURITY_POLICY,
                                        HeaderValue::from_static("default-src 'none'; sandbox"),
                                    );
                                    result
                                }
                                _ => error(StatusCode::NOT_FOUND, "草稿图片暂不可预览"),
                            }
                        }
                    }
                    _ => error(StatusCode::BAD_REQUEST, "草稿图片选择无效"),
                }
            }
            (&Method::GET, "/api/conversations/clipboard-preview") => {
                let name = request
                    .uri()
                    .query()
                    .and_then(|query| query.strip_prefix("name="))
                    .filter(|name| name.len() <= 41)
                    .unwrap_or_default()
                    .to_owned();
                let backend = backend.clone();
                match tokio::task::spawn_blocking(move || {
                    let root = backend.clipboard_root.as_ref().map_err(Clone::clone)?;
                    root.preview(&name).map_err(|error| error.to_string())
                })
                .await
                {
                    Ok(Ok(crate::conversations::preview::Preview::Image { mime, bytes })) => {
                        let mut result = response(StatusCode::OK, mime, bytes);
                        result.headers_mut().insert(
                            header::CONTENT_SECURITY_POLICY,
                            HeaderValue::from_static("default-src 'none'; sandbox"),
                        );
                        result
                    }
                    _ => error(StatusCode::NOT_FOUND, "剪贴板图片暂不可预览"),
                }
            }
            (&Method::GET, _)
                if path
                    .strip_prefix("/api/conversations/")
                    .and_then(|path| path.strip_suffix("/file-preview"))
                    .is_some_and(crate::conversations::is_thread_id) =>
            {
                let id = path
                    .trim_start_matches("/api/conversations/")
                    .trim_end_matches("/file-preview")
                    .to_owned();
                let input = request
                    .uri()
                    .query()
                    .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
                    .and_then(|url| {
                        url.query_pairs()
                            .find(|(name, _)| name == "path")
                            .map(|(_, value)| value.into_owned())
                    })
                    .unwrap_or_default();
                let token = request
                    .uri()
                    .query()
                    .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
                    .and_then(|url| {
                        url.query_pairs()
                            .find(|(name, _)| name == "selected")
                            .map(|(_, value)| value.into_owned())
                    });
                let backend = backend.clone();
                match tokio::task::spawn_blocking(move || {
                    let preview = match token {
                        Some(token) => crate::conversations::preview::get_selected(
                            &backend.engine,
                            &backend.selected_images,
                            &id,
                            &token,
                        ),
                        None => crate::conversations::preview::get_with_selection(
                            &backend.engine,
                            &backend.selected_images,
                            &id,
                            &input,
                        ),
                    };
                    preview.map_err(|error| error.to_string())
                })
                .await
                {
                    Ok(Ok(
                        crate::conversations::preview::Preview::Text(value)
                        | crate::conversations::preview::Preview::Gallery(value),
                    )) => json_response(StatusCode::OK, value),
                    Ok(Ok(crate::conversations::preview::Preview::Image { mime, bytes })) => {
                        let mut result = response(StatusCode::OK, mime, bytes);
                        result.headers_mut().insert(
                            header::CONTENT_SECURITY_POLICY,
                            HeaderValue::from_static("default-src 'none'; sandbox"),
                        );
                        result
                    }
                    Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
                    Err(_) => error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "文件无法预览，请稍后重试。",
                    ),
                }
            }
            (&Method::GET, _)
                if path
                    .strip_prefix("/api/conversations/")
                    .is_some_and(crate::conversations::is_thread_id) =>
            {
                let id = path.trim_start_matches("/api/conversations/").to_owned();
                if let Ok(query) = conversation_history_query(request.uri()) {
                    let backend = backend.clone();
                    match tokio::task::spawn_blocking(move || {
                        crate::conversations::read(&backend.engine, &backend.workspace, &id, query)
                    })
                    .await
                    {
                        Ok(Ok(history)) => json_response(StatusCode::OK, history),
                        Ok(Err(message)) => error(StatusCode::NOT_FOUND, &message),
                        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "会话记录不可读取"),
                    }
                } else {
                    error(StatusCode::BAD_REQUEST, "会话分页参数无效")
                }
            }
            (&Method::GET, "/") => asset(&backend, "index.html", "text/html; charset=utf-8"),
            (&Method::GET, "/loader.js") => {
                asset(&backend, "loader.js", "text/javascript; charset=utf-8")
            }
            (&Method::GET, "/workbench.wasm") => {
                asset(&backend, "workbench.wasm", "application/wasm")
            }
            (&Method::GET, "/workbench.css") => {
                asset(&backend, "workbench.css", "text/css; charset=utf-8")
            }
            (&Method::GET, path) if !path.starts_with("/api/") && path != "/api" => {
                static_asset(&backend, path)
            }
            _ => error(StatusCode::NOT_FOUND, "请求的功能不可用"),
        }
    };
    let is_image = result
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|mime| mime.starts_with("image/"));
    if result.status().is_success()
        && confirmed_request != 0
        && (confirmed_request != CHECK_ATTACHMENT || is_image)
    {
        backend
            .confirmed_requests
            .fetch_or(confirmed_request, Ordering::Release);
    }
    let response_headers = result.headers_mut();
    response_headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static(POLICY));
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response_headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    response_headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    Ok(result)
}

async fn local_cli_select_request(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let bytes = match Limited::new(body, 16 * 1024).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "请求内容过大"),
    };
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return error(StatusCode::BAD_REQUEST, "请求参数必须是有效 JSON");
    };
    let cli = match input.get("cli") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_str().and_then(CliId::from_str) {
            Some(id) => Some(id),
            None => return error(StatusCode::BAD_REQUEST, "CLI 客户端仅支持 codex、agy 或 grok"),
        },
    };
    if cli.is_none() && input.get("executionMode").is_none() {
        return error(StatusCode::BAD_REQUEST, "请提供 cli 参数");
    }
    match tokio::task::spawn_blocking(move || {
        let home = local_cli::user_home_for_cli(&backend.engine.home);
        backend
            .engine
            .local_cli
            .select(&backend.engine.app_data, &home, cli)
    })
    .await
    {
        Ok(Ok(status)) => json_response(StatusCode::OK, status),
        Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "保存 CLI 偏好失败"),
    }
}

async fn local_cli_open_login_request(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let bytes = match Limited::new(body, 8 * 1024).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "请求内容过大"),
    };
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return error(StatusCode::BAD_REQUEST, "请求参数必须是有效 JSON");
    };
    let Some(cli) = input["cli"].as_str().and_then(CliId::from_str) else {
        return error(StatusCode::BAD_REQUEST, "CLI 客户端仅支持 codex、agy 或 grok");
    };
    match tokio::task::spawn_blocking(move || {
        let home = local_cli::user_home_for_cli(&backend.engine.home);
        local_cli::open_login_terminal(cli, &backend.engine.app_data, &home)
    })
    .await
    {
        Ok(Ok(result)) => json_response(StatusCode::OK, result),
        Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "唤起登录终端失败"),
    }
}

fn conversation_history_query(
    uri: &hyper::Uri,
) -> Result<crate::conversations::HistoryQuery, &'static str> {
    use crate::conversations::{valid_history_cursor, HistoryQuery};
    let Some(query) = uri.query() else {
        return Ok(HistoryQuery::Full);
    };
    let url = tauri::Url::parse(&format!("http://127.0.0.1/?{query}"))
        .map_err(|_| "会话分页参数无效")?;
    let mut fields = url
        .query_pairs()
        .filter(|(key, _)| matches!(key.as_ref(), "recent" | "before"));
    let first = fields.next();
    if fields.next().is_some() {
        return Err("会话分页参数无效");
    }
    match first {
        None => Ok(HistoryQuery::Full),
        Some((name, value)) if name == "recent" && value == "1" => Ok(HistoryQuery::Recent),
        Some((name, value)) if name == "before" && valid_history_cursor(&value) => {
            Ok(HistoryQuery::Older(value.into_owned()))
        }
        _ => Err("会话分页参数无效"),
    }
}

fn message_text_query(uri: &hyper::Uri) -> Option<(String, String, Option<String>)> {
    let url = tauri::Url::parse(&format!("http://127.0.0.1/?{}", uri.query()?)).ok()?;
    let (mut turn, mut item, mut before) = (None, None, None);
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "turnId" if turn.is_none() && crate::conversations::valid_turn_id(&value) => {
                turn = Some(value.into_owned())
            }
            "itemId" if item.is_none() && crate::conversations::valid_turn_id(&value) => {
                item = Some(value.into_owned())
            }
            "before" if before.is_none() && crate::conversations::valid_history_cursor(&value) => {
                before = Some(value.into_owned())
            }
            _ => return None,
        }
    }
    Some((turn?, item?, before))
}

async fn patch_draft_request(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let body = match Limited::new(body, 4 * 1024 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "草稿请求过大"),
    };
    let Ok(input) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "草稿请求格式无效");
    };
    let text = |key: &str| {
        input[key]
            .as_str()
            .filter(|text| text.encode_utf16().count() <= 250_000)
    };
    let (Some(key), Some(previous), Some(draft)) = (
        input["key"]
            .as_str()
            .filter(|key| crate::conversations::is_thread_id(key)),
        text("previous"),
        text("draft"),
    ) else {
        return error(StatusCode::BAD_REQUEST, "草稿请求格式无效");
    };
    let attachment_update = match input.get("attachmentChange") {
        None => None,
        Some(change) => {
            let (Some(previous), Some(next)) =
                (change["previous"].as_array(), change["next"].as_array())
            else {
                return error(StatusCode::BAD_REQUEST, "草稿附件格式无效");
            };
            if next.len() > crate::conversations::attachments::LIMIT
                || !next.iter().all(|item| {
                    item["path"].as_str().is_some_and(|path| {
                        Path::new(path).is_absolute() && !path.contains('\0')
                    }) && item["name"]
                        .as_str()
                        .is_some_and(|name| !name.trim().is_empty())
                        && matches!(
                            item["type"].as_str(),
                            Some("localImage" | "mention" | "skill")
                        )
                })
            {
                return error(StatusCode::BAD_REQUEST, "草稿附件格式无效");
            }
            Some((previous.clone(), next.clone()))
        }
    };
    let (key, previous, draft) = (key.to_owned(), previous.to_owned(), draft.to_owned());
    let execution = match input.get("executionChange") {
        None => None,
        Some(change) => {
            let Some(next) = crate::model_choice::pair(&change["next"]) else {
                return error(StatusCode::BAD_REQUEST, "会话模型选择无效");
            };
            Some((change["previous"].clone(), next))
        }
    };
    match tokio::task::spawn_blocking(move || {
        backend
            .workspace
            .patch_draft_text(
                &key,
                &previous,
                &draft,
                attachment_update
                    .as_ref()
                    .map(|(before, after)| (before.as_slice(), after.as_slice())),
                execution.as_ref().map(|(before, after)| (before, after)),
            )
            .map_err(|error| error.to_string())
    })
    .await
    {
        Ok(Ok(value)) if value["saved"] == true => json_response(StatusCode::OK, value),
        Ok(Ok(value)) => json_response(StatusCode::CONFLICT, value),
        _ => error(StatusCode::INTERNAL_SERVER_ERROR, "会话草稿暂不可保存"),
    }
}

enum SendingAction {
    Create,
    Start(String),
    Interrupt(String),
}

fn sending_path(method: &Method, path: &str) -> Option<SendingAction> {
    if method != Method::POST {
        return None;
    }
    if path == "/api/conversations" {
        return Some(SendingAction::Create);
    }
    let (thread, action) = path.strip_prefix("/api/conversations/")?.split_once('/')?;
    if !crate::conversations::is_thread_id(thread) {
        return None;
    }
    match action {
        "turns" => Some(SendingAction::Start(thread.into())),
        "interrupt" => Some(SendingAction::Interrupt(thread.into())),
        _ => None,
    }
}

async fn sending_request(
    backend: Arc<Backend>,
    action: SendingAction,
    body: Incoming,
) -> Response<Body> {
    let body = match Limited::new(body, 2 * 1024 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "会话请求过大"),
    };
    let input = match serde_json::from_slice(&body) {
        Ok(input) => input,
        Err(_) if body.is_empty() && matches!(action, SendingAction::Interrupt(_)) => json!({}),
        Err(_) => return error(StatusCode::BAD_REQUEST, "会话请求格式无效"),
    };
    let status = match action {
        SendingAction::Create | SendingAction::Start(_) => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    match action {
        SendingAction::Start(thread) => {
            match tokio::task::spawn_blocking(move || {
                let _guard = backend
                    .native_mutation
                    .lock()
                    .map_err(|_| crate::conversations::sending::TurnError::bad_request("会话操作暂不可用"))?;
                let mut response = crate::conversations::sending::start_turn(
                    Arc::clone(&backend.engine),
                    &thread,
                    &input,
                    Arc::clone(&backend.closing),
                )?;
                for attachment in input["attachments"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|attachment| attachment["type"] == "localImage")
                {
                    if let (Some(path), Some(owner), Some(token)) = (
                        attachment["path"].as_str(),
                        attachment["previewGrant"]["owner"].as_str(),
                        attachment["previewGrant"]["token"].as_str(),
                    ) {
                        if backend
                            .selected_images
                            .adopt_sent_draft_image(&thread, owner, token, Path::new(path))
                            .is_err()
                        {
                            response["warning"] = "消息已发送，所选图片的预览未能保留".into();
                        }
                    }
                }
                Ok::<Value, crate::conversations::sending::TurnError>(response)
            })
            .await
            {
                Ok(Ok(value)) => json_response(status, value),
                Ok(Err(err)) => {
                    let code = StatusCode::from_u16(err.status).unwrap_or(StatusCode::BAD_REQUEST);
                    let mut body = json!({"error": err.message});
                    if let Some(c) = err.code {
                        body["code"] = json!(c);
                    }
                    if let Some(cli) = err.cli {
                        body["cli"] = json!(cli);
                    }
                    json_response(code, body)
                }
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "会话提交失败"),
            }
        }
        SendingAction::Interrupt(thread) => {
            match tokio::task::spawn_blocking(move || {
                crate::conversations::sending::interrupt(&backend.engine, &thread, &input)
            })
            .await
            {
                Ok(Ok(value)) => json_response(StatusCode::OK, value),
                Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "中断请求失败"),
            }
        }
        SendingAction::Create => {
            match tokio::task::spawn_blocking(move || {
                let _guard = backend
                    .native_mutation
                    .lock()
                    .map_err(|_| "会话操作暂不可用")?;
                if input.get("worktreeOf").is_some() {
                    create_worktree_conversation(&backend, &input)
                } else {
                    crate::conversations::sending::create(
                        &backend.engine,
                        &backend.workspace,
                        &input,
                        None,
                    )
                }
            })
            .await
            {
                Ok(Ok(value)) => json_response(status, value),
                Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "创建会话失败"),
            }
        }
    }
}

fn create_worktree_conversation(backend: &Backend, input: &Value) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| {
        fields
            .keys()
            .all(|key| matches!(key.as_str(), "cwd" | "worktreeOf" | "access" | "approvalMode"))
    }) {
        return Err("工作树会话参数无效".into());
    }
    let access = crate::conversations::sending::requested_access(input)?;
    let from = input["worktreeOf"].as_str().ok_or("来源工作目录无效")?;
    let selected = input["cwd"].as_str().ok_or("目标工作树路径无效")?;
    let _guard = backend
        .workspace_git_mutation
        .try_lock()
        .map_err(|_| "正在处理 Git 操作")?;
    let worktree = workspace_environment::conversation_worktree(&backend.workspace, from, selected)?;
    let mut request = json!({"cwd":worktree.cwd()});
    let directory = DirectoryInput::parse(&request, false)?;
    backend
        .workspace
        .register_worktree_directory(directory, &|| worktree.verify())
        .map_err(|error| match error {
            DirectoryUpdateError::Invalid(message) => message,
            DirectoryUpdateError::Unavailable(error) => error.to_string(),
        })?;
    if access != crate::conversations::sending::Access::ReadOnly {
        request["access"] = "workspace".into();
    }
    if access == crate::conversations::sending::Access::Auto {
        request["approvalMode"] = "auto".into();
    }
    crate::conversations::sending::create(
        &backend.engine,
        &backend.workspace,
        &request,
        Some(worktree.identity()),
    )
}

fn events_thread<'a>(method: &Method, path: &'a str) -> Option<&'a str> {
    if method != Method::GET {
        return None;
    }
    path.strip_prefix("/api/conversations/")?
        .strip_suffix("/events")
        .filter(|id| crate::conversations::is_thread_id(id))
}

async fn conversation_event_stream(
    backend: Arc<Backend>,
    thread: String,
    cursor: Option<String>,
    paged_history: bool,
) -> Response<Body> {
    let subscription = backend.engine.events.subscribe(
        &thread,
        cursor.as_deref(),
        paged_history,
        backend.engine.app_data.clone(),
    );
    let subscription = match subscription {
        Ok(subscription) => subscription,
        Err(message) => return error(StatusCode::SERVICE_UNAVAILABLE, &message),
    };
    let events = futures_util::stream::unfold(subscription, |mut subscription| async move {
        let text = subscription.next().await?;
        Some((Ok(Frame::data(Bytes::from(text))), subscription))
    });
    let mut response = Response::new(StreamBody::new(events).boxed_unsync());
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    response
}

fn native_action_path<'a>(method: &Method, path: &'a str) -> Option<(&'a str, &'a str)> {
    if method != Method::POST {
        return None;
    }
    let (id, action) = path
        .strip_prefix("/api/conversations/")?
        .split_once("/native/")?;
    (crate::conversations::is_thread_id(id)
        && matches!(action, "rename" | "archive" | "restore" | "delete"))
    .then_some((id, action))
}

async fn update_recovery(
    backend: Arc<Backend>,
    id: Option<String>,
    body: Incoming,
) -> Response<Body> {
    let Ok(body) = Limited::new(body, 2 * 1024 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "恢复提醒请求过大");
    };
    let input = match serde_json::from_slice::<Value>(&body.to_bytes()) {
        Ok(input) if input["confirmed"] == true => input,
        _ => return error(StatusCode::BAD_REQUEST, "请先确认要处理的会话恢复提醒"),
    };
    let status = if id.is_some() {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let closing = Arc::clone(&backend.closing);
    recovery_state(backend, status, StatusCode::CONFLICT, move |engine| match id {
        Some(id) => crate::conversations::recovery::resume(engine, &id, &input["mode"], &closing),
        None => crate::conversations::recovery::dismiss(engine, &input["ids"]),
    })
    .await
}

async fn recovery_state(
    backend: Arc<Backend>,
    success: StatusCode,
    failure: StatusCode,
    operation: impl FnOnce(&Engine) -> Result<Value, String> + Send + 'static,
) -> Response<Body> {
    match tokio::task::spawn_blocking(move || {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "会话操作暂不可用")?;
        operation(&backend.engine)
    })
    .await
    {
        Ok(Ok(value)) => json_response(success, value),
        Ok(Err(message)) => error(failure, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "会话恢复记录不可用"),
    }
}

async fn native_state(
    backend: Arc<Backend>,
    read: impl FnOnce(&Engine) -> Result<Value, String> + Send + 'static,
) -> Response<Body> {
    match tokio::task::spawn_blocking(move || read(&backend.engine)).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::SERVICE_UNAVAILABLE, &message),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "会话状态不可读取"),
    }
}

async fn skill_config_request(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let bytes = match Limited::new(body, 64 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "技能启停请求过大"),
    };
    let input = match serde_json::from_slice(&bytes) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "技能启停请求必须是有效 JSON"),
    };
    match tokio::task::spawn_blocking(move || {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "工作台设置操作暂不可用")?;
        crate::conversations::skills::configure(&backend.engine, &backend.workspace, &input)
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "技能启停操作失败"),
    }
}

async fn skill_registration_request(
    backend: Arc<Backend>,
    body: Incoming,
    save: bool,
) -> Response<Body> {
    let bytes = match Limited::new(body, 64 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "技能登记请求过大"),
    };
    let input = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "技能登记必须是有效 JSON"),
    };
    let change = match RegistrationChange::parse(&input, save) {
        Ok(change) => change,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let result = tokio::task::spawn_blocking(move || {
        backend
            .workspace
            .update_skill_registrations(change)
            .map_err(|error| match error {
                RegistrationError::Full => (StatusCode::BAD_REQUEST, "技能登记列表超过上限".into()),
                RegistrationError::Storage(error) => {
                    (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            })
    })
    .await;
    match result {
        Ok(Ok(value)) => json_response(
            if save {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            },
            value,
        ),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "技能登记保存失败"),
    }
}

async fn native_action_request(
    backend: Arc<Backend>,
    id: String,
    action: String,
    body: Incoming,
) -> Response<Body> {
    let body = match Limited::new(body, 2 * 1024 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "会话操作请求过大"),
    };
    let input = match serde_json::from_slice(&body) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "会话操作参数无效"),
    };
    match tokio::task::spawn_blocking(move || {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "会话操作暂不可用")?;
        crate::conversations::actions::manage(&backend.engine, &id, &action, input)
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "会话操作失败"),
    }
}

enum ProjectAction {
    CreateProject,
    RemoveProject(String),
    CreateGroup,
    RenameGroup(String),
    DeleteGroup(String),
    MoveToGroup(String),
}

fn project_action(method: &Method, path: &str) -> Option<ProjectAction> {
    use ProjectAction::*;
    let mut parts = path.strip_prefix("/api/")?.split('/');
    match (
        method,
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    ) {
        (&Method::POST, Some("projects"), None, None, None) => Some(CreateProject),
        (&Method::POST, Some("groups"), None, None, None) => Some(CreateGroup),
        (&Method::DELETE, Some("projects"), Some(id), None, None) if !id.is_empty() => {
            Some(RemoveProject(id.into()))
        }
        (&Method::DELETE, Some("groups"), Some(id), None, None) if !id.is_empty() => {
            Some(DeleteGroup(id.into()))
        }
        (&Method::PATCH, Some("groups"), Some(id), Some("rename"), None) if !id.is_empty() => {
            Some(RenameGroup(id.into()))
        }
        (&Method::POST, Some("projects"), Some(id), Some("move-group"), None) if !id.is_empty() => {
            Some(MoveToGroup(id.into()))
        }
        _ => None,
    }
}

async fn project_request(
    backend: Arc<Backend>,
    action: ProjectAction,
    body: Incoming,
) -> Response<Body> {
    use ProjectAction::*;
    let data = if matches!(action, RemoveProject(_) | DeleteGroup(_)) {
        Value::Null
    } else {
        let body = match Limited::new(body, 2 * 1024 * 1024).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "项目请求过大。"),
        };
        match serde_json::from_slice::<Value>(&body) {
            Ok(value) if value.is_object() => value,
            _ => return error(StatusCode::BAD_REQUEST, "项目请求格式无效。"),
        }
    };
    let created = matches!(action, CreateProject | CreateGroup);
    let response = tokio::task::spawn_blocking(move || -> Result<Value, (StatusCode, String)> {
        let workspace = &backend.workspace;
        let name = || {
            data["name"]
                .as_str()
                .ok_or((StatusCode::BAD_REQUEST, "分组名称无效。".to_owned()))
        };
        let result = match action {
            CreateProject => workspace.create_project(&data),
            RemoveProject(id) => {
                let _guard = backend
                    .native_mutation
                    .lock()
                    .map_err(|_| (StatusCode::CONFLICT, "项目当前不可移除".into()))?;
                return rongjing::remove_project(&backend, &id);
            }
            CreateGroup => workspace.create_group(name()?),
            RenameGroup(id) => workspace.rename_group(&id, name()?),
            DeleteGroup(id) => workspace.delete_group(&id),
            MoveToGroup(id) => {
                let group = data
                    .get("groupId")
                    .filter(|value| value.is_null() || value.is_string())
                    .ok_or((StatusCode::BAD_REQUEST, "分组编号格式无效。".to_owned()))?;
                workspace.move_project_to_group(&id, group.as_str())
            }
        };
        result.map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
    })
    .await;
    match response {
        Ok(Ok(value)) => json_response(
            if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            },
            value,
        ),
        Ok(Err((code, message))) => error(code, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "工作台项目操作失败"),
    }
}

async fn state_json(
    backend: Arc<Backend>,
    operation: impl FnOnce(&Backend) -> Result<Value, Box<dyn Error>> + Send + 'static,
) -> Response<Body> {
    match tokio::task::spawn_blocking(move || {
        operation(&backend).map_err(|error| error.to_string())
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::INTERNAL_SERVER_ERROR, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "工作台状态操作失败"),
    }
}

async fn directories_request(backend: Arc<Backend>, body: Incoming, add: bool) -> Response<Body> {
    let body = match Limited::new(body, 2 * 1024 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "目录登记请求过大"),
    };
    let value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "目录登记必须是有效 JSON"),
    };
    let input = match DirectoryInput::parse(&value, add) {
        Ok(input) => input,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let result = tokio::task::spawn_blocking(move || -> Result<Value, (StatusCode, String)> {
        backend
            .workspace
            .update_directory(input, add)
            .map_err(|error| match error {
                DirectoryUpdateError::Invalid(message) => (StatusCode::BAD_REQUEST, message),
                DirectoryUpdateError::Unavailable(error) => {
                    (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
                }
            })
    })
    .await;
    match result {
        Ok(Ok(value)) => json_response(
            if add {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            },
            value,
        ),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "目录登记保存失败"),
    }
}

fn resolve_renderer_file(backend: &Backend, relative: &str) -> Option<PathBuf> {
    let roots = [
        backend.renderer.clone(),
        backend.engine.resources_dir.join("renderer"),
    ];
    for dir in roots {
        let Ok(root) = dunce::canonicalize(&dir) else {
            continue;
        };
        let candidate = root.join(relative);
        if let Ok(resolved) = dunce::canonicalize(&candidate) {
            if resolved.starts_with(&root) && resolved.is_file() {
                return Some(resolved);
            }
        }
    }
    None
}

fn asset(backend: &Backend, file: &str, content_type: &'static str) -> Response<Body> {
    match resolve_renderer_file(backend, file).and_then(|p| std::fs::read(p).ok()) {
        Some(bytes) => response(StatusCode::OK, content_type, bytes),
        None => error(StatusCode::NOT_FOUND, "界面资源不可用"),
    }
}

fn static_asset(backend: &Backend, path: &str) -> Response<Body> {
    let relative = path.trim_start_matches('/');
    if relative.is_empty()
        || relative.split('/').any(|part| {
            part.is_empty()
                || part == "."
                || part == ".."
                || part.contains('\\')
                || part.contains(':')
                || part.contains('\0')
        })
    {
        return error(StatusCode::NOT_FOUND, "请求的功能不可用");
    }
    let Some(resolved) = resolve_renderer_file(backend, relative) else {
        return error(StatusCode::NOT_FOUND, "界面资源不可用");
    };
    let mime = match resolved.extension().and_then(|ext| ext.to_str()).unwrap_or("") {
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        _ => return error(StatusCode::NOT_FOUND, "不支持的静态资源类型"),
    };
    match std::fs::read(resolved) {
        Ok(bytes) => response(StatusCode::OK, mime, bytes),
        Err(_) => error(StatusCode::NOT_FOUND, "界面资源不可用"),
    }
}

fn error(status: StatusCode, message: &str) -> Response<Body> {
    json_response(status, json!({"error":message}))
}

fn json_response(status: StatusCode, value: Value) -> Response<Body> {
    response(status, "application/json; charset=utf-8", value.to_string())
}

fn response(
    status: StatusCode,
    content_type: &'static str,
    value: impl Into<Bytes>,
) -> Response<Body> {
    let mut result = Response::new(Full::new(value.into()).boxed_unsync());
    *result.status_mut() = status;
    result
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    #[test]
    fn launch_exchange_is_single_use_and_distinct_from_the_session() {
        let credentials = Credentials {
            port: 43000,
            launch: Mutex::new(Some(("test-code".into(), Instant::now()))),
            session: "test-session".into(),
        };
        assert!(!credentials.exchange(Some("test-session")));
        assert!(credentials.exchange(Some("test-code")));
        assert!(!credentials.exchange(Some("test-code")));
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("127.0.0.1:43000"));
        headers.insert("origin", HeaderValue::from_static("http://127.0.0.1:43000"));
        headers.insert(
            "cookie",
            HeaderValue::from_static("other=local; tuyan_session_43000=test-session"),
        );
        assert!(credentials.verify_origin(&headers));
        assert!(credentials.verify_session(&headers));
        headers.insert("origin", HeaderValue::from_static("http://127.0.0.1:43001"));
        assert!(!credentials.verify_origin(&headers));
        headers.insert("x-tuyan-session", HeaderValue::from_static("test-code"));
        assert!(!credentials.verify_session(&headers));
    }

    #[test]
    fn local_cli_and_conversation_routes_work_without_bundled_codex() {
        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let app_data = crate::profile::safe_subdir(&root, "appData").unwrap();
        let resources = crate::profile::safe_subdir(&root, "resources").unwrap();
        let renderer = crate::profile::safe_subdir(&root, "renderer").unwrap();
        std::fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
        let engine = Engine::new(
            resources,
            app_data.clone(),
            crate::profile::safe_subdir(&app_data, "codex").unwrap(),
            crate::profile::safe_subdir(&root, "home").unwrap(),
        );
        let server = Server::start(renderer, engine).unwrap();
        let host = format!("127.0.0.1:{}", server.port);
        let origin = server.origin();

        let call = |method: &str, url: &str, headers: &str, data: &str| -> String {
            let mut stream = TcpStream::connect(&host).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(15)))
                .unwrap();
            write!(
                stream,
                "{method} {url} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{data}",
                data.len()
            )
            .unwrap();
            let mut buf = String::new();
            stream.read_to_string(&mut buf).unwrap();
            buf
        };

        let exchange = call(
            "POST",
            "/_desktop/session",
            &format!("x-tuyan-launch: {}\r\n", server.launch_code),
            "",
        );
        assert!(exchange.starts_with("HTTP/1.1 200"), "{exchange}");
        let cookie = exchange
            .lines()
            .find_map(|line| line.strip_prefix("set-cookie: "))
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        let headers = format!("Cookie: {cookie}\r\n");

        let boot = call("GET", "/api/bootstrap", &headers, "");
        assert!(boot.starts_with("HTTP/1.1 200"), "{boot}");
        assert!(!server.window_check(false)());

        let cli_status = call("GET", "/api/local-cli/status", &headers, "");
        assert!(cli_status.starts_with("HTTP/1.1 200"), "{cli_status}");
        let parsed: Value =
            serde_json::from_str(cli_status.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["clients"].as_array().unwrap().len(), 3);
        assert!(server.window_check(false)());

        let selected = call(
            "POST",
            "/api/local-cli/select",
            &headers,
            r#"{"cli":"codex"}"#,
        );
        assert!(selected.starts_with("HTTP/1.1 200"), "{selected}");
        let selected_json: Value =
            serde_json::from_str(selected.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(selected_json["ok"], true);

        // 测试新建与读取本地会话
        let created_project = call(
            "POST",
            "/api/projects",
            &headers,
            r#"{"name":"精简验证项目","primaryLanguage":"zh"}"#,
        );
        assert!(created_project.starts_with("HTTP/1.1 201"), "{created_project}");
        let proj: Value =
            serde_json::from_str(created_project.split_once("\r\n\r\n").unwrap().1).unwrap();
        let proj_path = proj["project"]["path"].as_str().unwrap();
        let proj_id = proj["project"]["id"].as_str().unwrap();

        let created_conv = call(
            "POST",
            "/api/conversations",
            &headers,
            &json!({"cwd": proj_path, "projectId": proj_id}).to_string(),
        );
        assert!(created_conv.starts_with("HTTP/1.1 201"), "{created_conv}");
        let conv: Value =
            serde_json::from_str(created_conv.split_once("\r\n\r\n").unwrap().1).unwrap();
        let tid = conv["thread"]["id"].as_str().unwrap();

        let listed = call("GET", "/api/conversations", &headers, "");
        assert!(listed.starts_with("HTTP/1.1 200") && listed.contains(tid));
        let detail = call("GET", &format!("/api/conversations/{tid}"), &headers, "");
        assert!(detail.starts_with("HTTP/1.1 200") && detail.contains(tid));
        let queue = call("GET", &format!("/api/conversations/{tid}/queue"), &headers, "");
        assert!(queue.starts_with("HTTP/1.1 200") && queue.contains("\"items\":[]"), "{queue}");

        let caps = call("GET", "/api/conversations/native-capabilities", &headers, "");
        assert!(caps.starts_with("HTTP/1.1 200") && caps.contains("\"actions\""), "{caps}");

        let renamed = call(
            "POST",
            &format!("/api/conversations/{tid}/native/rename"),
            &headers,
            r#"{"name":"新会话标题"}"#,
        );
        assert!(renamed.starts_with("HTTP/1.1 200") && renamed.contains("新会话标题"), "{renamed}");

        let archived = call(
            "POST",
            &format!("/api/conversations/{tid}/native/archive"),
            &headers,
            "{}",
        );
        assert!(archived.starts_with("HTTP/1.1 200"), "{archived}");

        let deleted = call(
            "POST",
            &format!("/api/conversations/{tid}/native/delete"),
            &headers,
            "{}",
        );
        assert!(deleted.starts_with("HTTP/1.1 200"), "{deleted}");
        let listed_after = call("GET", "/api/conversations?archived=1", &headers, "");
        assert!(!listed_after.contains(tid), "{listed_after}");
    }
}
