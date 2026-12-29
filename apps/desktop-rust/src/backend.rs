use crate::workspace::{DirectoryInput, DirectoryUpdateError, Workspace};
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited};
use hyper::body::{Bytes, Incoming};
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

pub(crate) mod document_export;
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

pub struct Engine {
    pub resources_dir: PathBuf,
    pub app_data: PathBuf,
    pub codex_home: PathBuf,
    pub home: PathBuf,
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
        }
    }
}

struct Backend {
    credentials: Credentials,
    renderer: PathBuf,
    engine: Arc<Engine>,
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
    feedback_previews: Mutex<research_feedback::Pending>,
    feedback_remote: Mutex<research_feedback::RemotePending>,
    feedback_fetching: Mutex<research_feedback::ActiveReads>,
    feedback_claim_gate: Mutex<()>,
    yixiaoer_connection_gate: Mutex<()>,
    radar_refresh: Mutex<()>,
    project_initializations: Mutex<project_initialization::Previews>,
    publishing_feishu: Mutex<publishing::FeishuConnection>,
    publishing_scan: publishing::ScheduleScanState,
    publishing_source_scans: publishing::SourceScans,
    publishing_import_previews: publishing::ImportPreviews,
    publishing_import_jobs: publishing::ImportJobs,
    publishing_scheduler: OnceLock<JoinHandle<()>>,
    source_uploads: tokio::sync::Semaphore,
    rongjing: rongjing::State,
    updates: updates::UpdateState,
    zhifa_backups: publishing::ZhifaBackupPreviews,
    closing: Arc<AtomicBool>,
}

pub struct Server {
    port: u16,
    pub launch_code: String,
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
            confirmed_requests: Arc::clone(&confirmed_requests),
            native_mutation: Mutex::new(()),
            product_settings: Mutex::new(()),
            product_sharing: Mutex::new(()),
            product_prices: Mutex::new(()),
            product_upload_targets: Default::default(),
            product_upload_drafts: Default::default(),
            #[cfg(test)]
            directory_upload_fixture: Default::default(),
            feedback_previews: Mutex::new(Default::default()),
            feedback_remote: Mutex::new(Default::default()),
            feedback_fetching: Mutex::new(Default::default()),
            feedback_claim_gate: Mutex::new(()),
            yixiaoer_connection_gate: Mutex::new(()),
            radar_refresh: Mutex::new(()),
            project_initializations: Default::default(),
            publishing_feishu: Mutex::new(Default::default()),
            publishing_scan: Default::default(),
            publishing_source_scans: Default::default(),
            publishing_import_previews: Default::default(),
            publishing_import_jobs: Default::default(),
            publishing_scheduler: OnceLock::new(),
            source_uploads: tokio::sync::Semaphore::new(2),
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

    pub fn window_check(&self, _with_attachment: bool) -> impl Fn() -> bool + Send + 'static {
        let requests = Arc::clone(&self.confirmed_requests);
        move || requests.load(Ordering::Acquire) & CHECK_BOOTSTRAP == CHECK_BOOTSTRAP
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

impl Drop for Server {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::Release);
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
        _ => 0,
    };
    let credentials = &backend.credentials;
    let mut result = if !credentials.verify_origin(headers) {
        error(StatusCode::FORBIDDEN, "跨来源请求已拒绝")
    } else if (path == "/api" || path.starts_with("/api/")) && !credentials.verify_session(headers)
    {
        error(StatusCode::UNAUTHORIZED, "工作台会话未授权")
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
            (&Method::POST, "/api/conversations/directories")
            | (&Method::DELETE, "/api/conversations/directories") => {
                let add = method == Method::POST;
                directories_request(backend.clone(), request.into_body(), add).await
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
    if result.status().is_success() && confirmed_request != 0 {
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
    fn bootstrap_directories_and_removed_ai_routes_behave_as_expected() {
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

        assert!(!server.window_check(false)());
        let boot = call("GET", "/api/bootstrap", &headers, "");
        assert!(boot.starts_with("HTTP/1.1 200"), "{boot}");
        assert!(server.window_check(false)());

        // 已切除的 AI 对话与三端 CLI 探测路由返回 404
        assert!(call("GET", "/api/local-cli/status", &headers, "").starts_with("HTTP/1.1 404"));
        assert!(call("GET", "/api/conversations", &headers, "").starts_with("HTTP/1.1 404"));

        // 保留工作区目录路由与项目创建路由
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

        let added = call(
            "POST",
            "/api/conversations/directories",
            &headers,
            &json!({"cwd": proj_path, "name": "验证目录"}).to_string(),
        );
        assert!(added.starts_with("HTTP/1.1 201"), "{added}");
        let dirs = call("GET", "/api/conversations/directories", &headers, "");
        assert!(dirs.starts_with("HTTP/1.1 200") && dirs.contains(proj_path), "{dirs}");
    }
}
