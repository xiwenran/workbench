use crate::codex::{AppServer, Runtime};
use crate::workspace::{DirectoryInput, DirectoryUpdateError, RegistrationChange, RegistrationError, Workspace};
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::body::{Bytes, Frame, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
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

mod turn_queue;
pub(crate) mod agent_guide;
pub(crate) mod ai_providers;
mod gemini_bridge;
mod lark_status;
mod history;
mod text_tools;
mod public_web;
mod research_batch;
mod research_control;
mod research_feedback;
mod research_media;
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod research_youtube;
mod research_topics;
mod research_radar;
mod research_author_works;
pub(crate) mod research_conversation;
mod knowledge;
pub(crate) mod knowledge_sync;
pub(crate) mod collaboration;
pub(crate) mod knowledge_initialize;
pub(crate) mod browser_automation;
pub(crate) mod computer_use;
pub(crate) mod knowledge_ingest;
pub(crate) mod knowledge_intake;
mod knowledge_save;
mod knowledge_lint;
mod project_initialization;
mod github;
mod updates;
mod products;
pub(crate) use products::netdisk_mcp_bridge;
pub(crate) use products::netdisk_upload_cli;
pub(crate) mod mobile_douyin;
pub(crate) use mobile_douyin::conversation::spec as mobile_tool_spec;
pub(crate) use products::{compatible_sku_snapshot, SkuValue};
pub(crate) use products::draft_delivery_digest;
pub(crate) use products::product_price_fen;
pub(crate) use products::settings::Action as ProductSettingsAction;
pub(crate) mod document_export;
mod publishing;
#[cfg(target_os = "macos")]
mod publishing_cli;
pub(crate) use publishing::{BitBrowserSettingsAction, FeishuSettingsAction, YixiaoerSettingsAction};
mod rongjing;
mod videos;
mod wechat_chat_import;
mod wechat_binding;
mod workspace_environment;

const LAUNCH_TTL: Duration = Duration::from_secs(30);
const CHECK_BOOTSTRAP: u8 = 1;
const CHECK_ACCOUNT: u8 = 2;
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

pub struct Engine {
    pub runtime: Runtime,
    pub app_data: PathBuf,
    pub codex_home: PathBuf,
    pub home: PathBuf,
    pub connection: Mutex<Option<Arc<AppServer>>>,
}

impl Engine {
    pub fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.server()?.request(method, params)
    }

    pub(crate) fn server(&self) -> Result<Arc<AppServer>, String> {
        let mut connection = self.connection.lock().map_err(|_| "内置引擎连接状态无效")?;
        if connection.as_ref().is_none_or(|server| !server.connected()) {
            let ds_key = ai_providers::read_runtime_key(&self.app_data);
            let gemini_token = gemini_bridge::bridge_token();
            let mut extra_env: Vec<(&str, &str)> = Vec::new();
            if let Some(key) = ds_key.as_deref() {
                extra_env.push(("DEEPSEEK_API_KEY", key));
            }
            if let Some(token) = gemini_token.as_deref() {
                extra_env.push(("GEMINI_BRIDGE_TOKEN", token));
            }
            *connection = Some(Arc::new(
                self.runtime
                    .connect_with_env(&self.codex_home, &self.home, &extra_env)
                    .map_err(|error| error.to_string())?,
            ));
        }
        connection
            .as_ref()
            .map(Arc::clone)
            .ok_or_else(|| "内置引擎连接初始化失败".to_owned())
    }

    pub(crate) fn reset_connection(&self) {
        if let Ok(mut connection) = self.connection.lock() {
            *connection = None;
        }
    }
}

struct Backend {
    credentials: Credentials,
    renderer: PathBuf,
    engine: Engine,
    clipboard_root: Result<crate::conversations::clipboard_file::Root, String>,
    workspace: Workspace,
    production: bool,
    browser_automation: Arc<browser_automation::BrowserAutomation>,
    confirmed_requests: Arc<AtomicU8>,
    native_mutation: Mutex<()>,
    product_settings: Mutex<()>,
    mobile_notes: Mutex<()>,
    mobile_run: Mutex<Option<String>>,
    product_sharing: Mutex<()>,
    product_prices: Mutex<()>,
    product_upload_targets: Arc<Mutex<std::collections::HashMap<String,Option<String>>>>,
    product_upload_drafts: products::ProductUploadDrafts,
    #[cfg(test)]
    directory_upload_fixture: Mutex<Option<products::DirectoryFixture>>,
    selected_images: crate::conversations::preview::SelectedImages,
    queues: turn_queue::Queues,
    visual_pending: Mutex<std::collections::HashSet<(String, String)>>,
    video_tasks: Mutex<std::collections::HashMap<(String, String), Arc<AtomicBool>>>,
    research_pending: Mutex<Option<ActiveResearch>>,
    feedback_previews: Mutex<research_feedback::Pending>,
    feedback_remote: Mutex<research_feedback::RemotePending>,
    feedback_fetching: Mutex<research_feedback::ActiveReads>,
    feedback_claim_gate: Mutex<()>,
    yixiaoer_connection_gate: Mutex<()>,
    topics_refresh: Mutex<()>,
    radar_refresh: Mutex<()>,
    knowledge_editor: Mutex<crate::workspace::knowledge::Editor>,
    knowledge_initialization: Mutex<knowledge_initialize::Selections>,
    project_initializations: Mutex<project_initialization::Previews>,
    knowledge_attachment_previews: Mutex<crate::workspace::knowledge::attachments::Previews>,
    github: Mutex<github::State>,
    workspace_git_mutation: Mutex<()>,
    wechat_scan: Mutex<()>,
    wechat_binding: wechat_binding::WechatBinding,
    wechat_scan_error: Mutex<Option<String>>,
    publishing_feishu: Mutex<publishing::FeishuConnection>,
    publishing_bitbrowser: publishing::BitBrowserSettings,
    publishing_scan: publishing::ScheduleScanState,
    publishing_approvals: publishing::PublishingApprovals,
    publishing_source_scans: publishing::SourceScans,
    publishing_import_previews: publishing::ImportPreviews,
    publishing_import_jobs: publishing::ImportJobs,
    publishing_scheduler: OnceLock<JoinHandle<()>>,
    source_uploads: tokio::sync::Semaphore,
    rongjing: rongjing::State,
    ai_providers: ai_providers::AiProviderState,
    updates: updates::UpdateState,
    zhifa_backups: publishing::ZhifaBackupPreviews,
    login: crate::account::LoginState,
    closing: Arc<AtomicBool>,
}

struct ActiveResearch {
    project: String,
    id: String,
    control: Arc<research_control::Control>,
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

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ResearchCopy {
    Topic { url: String },
    Analysis { project: String, job: String },
}

fn read_research_record(backend: &Backend, project: &str, job: &str) -> Result<Value, String> {
    use crate::workspace::research;
    if !crate::conversations::is_thread_id(project) || !crate::conversations::is_thread_id(job) {
        return Err("采集记录编号无效".into());
    }
    research::read_active(&backend.workspace, project, research::Read::Job(job), None)
        .map_err(|error| error.to_string())
}

fn read_active_research(backend: &Backend, project: &str, action: crate::workspace::research::Read<'_>) -> Result<Value, String> {
    let active = backend.research_pending.lock().map_err(|_| "采集状态暂不可读取")?
        .as_ref().filter(|active| active.project == project).map(|active| active.id.clone());
    crate::workspace::research::read_active(&backend.workspace, project, action, active.as_deref())
        .map_err(|error| error.to_string())
}

pub(crate) struct McpVerification {
    connection: Arc<AppServer>,
    request: crate::codex::Verification,
}

impl McpVerification {
    pub(crate) fn description(&self) -> String { self.request.description() }
}

impl Server {
    #[cfg(test)]
    pub(crate) fn seed_directory_resume_fixture(&self, project: &str) -> Result<Value, String> {
        products::seed_directory_fixture(&self.backend, project)
    }

    pub(crate) fn prepare_research_copy(&self, selection: ResearchCopy)
        -> impl FnOnce() -> Result<String, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            use crate::workspace::research;
            match selection {
                ResearchCopy::Topic { url } => {
                    let boards = research::topics::view(&backend.engine.app_data, false)
                        .map_err(|error| error.to_string())?;
                    let known = boards["boards"].as_object().into_iter().flat_map(|boards| boards.values())
                        .flat_map(|board| board["items"].as_array().into_iter().flatten())
                        .any(|item| item["url"].as_str() == Some(url.as_str()));
                    known.then_some(url).ok_or_else(|| "此话题链接已更新，请重新选择".into())
                }
                ResearchCopy::Analysis { project, job } => {
                    let record = read_research_record(&backend, &project, &job)?;
                    crate::research_material::analysis_text(&record).ok_or_else(|| "此记录暂无分析材料".into())
                }
            }
        }
    }

    pub(crate) fn prepare_research_source(&self, project: String, job: String, href: String)
        -> impl FnOnce() -> Result<tauri::Url, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let record = read_research_record(&backend, &project, &job)?;
            let url = record["items"].as_array().into_iter().flatten()
                .filter_map(|item| item["url"].as_str())
                .find(|url| *url == href.as_str())
                .ok_or("采集记录中的来源链接已变化，请重新打开记录")?;
            tauri::Url::parse(url).map_err(|_| "来源链接无效".into())
        }
    }

    pub(crate) fn prepare_clipboard_attachment(&self, thread: String, name: String, mime: String, bytes: Vec<u8>)
        -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            if backend.closing.load(Ordering::Acquire) {
                return Err("工作台正在关闭，附件未加入草稿".into());
            }
            let root = backend.clipboard_root.as_ref().map_err(Clone::clone)?;
            crate::conversations::clipboard_file::save(root, &backend.selected_images,
                &thread, &name, &mime, bytes).map_err(|error| error.to_string())
        }
    }

    pub(crate) fn prepare_mcp_verification(&self, thread: String, request: String, nonce: String)
    -> impl FnOnce() -> Result<McpVerification, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            if !crate::conversations::is_thread_id(&thread) || request.len() > 512 || nonce.len() > 512 {
                return Err("验证请求参数无效".into());
            }
            crate::conversations::approvals::require_approval_scope(&backend.engine, &thread, false)?;
            let connection = backend.engine.connection.lock().map_err(|_| "验证连接暂不可用")?
                .as_ref().cloned().ok_or("验证连接已失效")?;
            let request = connection.prepare_mcp_verification(&thread, &request, &nonce)?;
            Ok(McpVerification { connection, request })
        }
    }

    pub(crate) fn open_mcp_verification(&self, plan: McpVerification, current: crate::native_commands::WindowConversation)
    -> impl FnOnce() -> Result<(), String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let thread = plan.request.thread();
            let check = || -> Result<(), String> {
                if backend.closing.load(Ordering::Acquire) || !backend.engine.connection.lock().ok().is_some_and(|connection| {
                    connection.as_ref().is_some_and(|active| Arc::ptr_eq(active, &plan.connection))
                }) {
                    return Err("验证连接已失效，请重新查看请求".into());
                }
                crate::conversations::approvals::require_approval_scope(&backend.engine, thread, false)
            };
            check()?;
            current.require(thread)?;
            plan.connection.open_mcp_verification(&plan.request, crate::account::open_in_browser, || {
                check()?;
                current.guard(thread)
            })
        }
    }

    pub(crate) fn open_workspace_directory(&self, cwd: String, target: String)
    -> impl FnOnce() -> Result<(), String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            if target == "reveal" {
                return workspace_environment::reveal_path(&backend.workspace, &cwd);
            }
            workspace_environment::open_directory(&backend.workspace, &cwd, &target)
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn reveal_history_file(&self, project: String, item: String, name: String)
        -> impl FnOnce() -> Result<(), String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            crate::workspace::history::reveal_file(&backend.workspace, &project, &item, &name, |path| {
                let status = std::process::Command::new("/usr/bin/open").arg("-R").arg(path)
                    .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null()).status()?;
                if !status.success() { return Err(std::io::Error::other("访达未能定位此成品")); }
                Ok(())
            }).map_err(|error| error.to_string())
        }
    }

    pub(crate) fn prepare_workspace_git(&self, mut input: Value)
    -> impl FnOnce() -> Result<(workspace_environment::MutationPlan, Option<String>), String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let _lock = backend.workspace_git_mutation.try_lock().map_err(|_| "正在处理 Git 操作")?;
            let owner = if input["action"] == "removeWorktree" {
                let owner = input.as_object_mut().and_then(|fields| fields.remove("threadId"))
                    .and_then(|id| id.as_str().filter(|id| crate::conversations::is_thread_id(id)).map(str::to_owned))
                    .ok_or("无法确认当前会话的工作目录")?;
                let cwd = input["cwd"].as_str().ok_or("无法确认当前会话的工作目录")?;
                check_workspace_git_session(&backend.engine, &owner, std::path::Path::new(cwd))?;
                Some(owner)
            } else {
                None
            };
            let plan = workspace_environment::prepare(&backend.workspace, &input).map_err(|error|error.to_string())?;
            Ok((plan, owner))
        }
    }

    pub(crate) fn apply_workspace_git(&self, plan: workspace_environment::MutationPlan, owner: Option<String>)
    -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let _lock = backend.workspace_git_mutation.try_lock().map_err(|_| "正在处理 Git 操作")?;
            if backend.closing.load(Ordering::Acquire) { return Err("工作台正在关闭，Git 操作尚未开始".into()); }
            if let Some(owner) = owner.as_deref() {
                check_workspace_git_session(&backend.engine, owner, plan.source_directory())?;
            }
            workspace_environment::apply(&backend.workspace, plan).map_err(|error|error.to_string())
        }
    }

    pub(crate) fn select_knowledge_initialization_parent(&self, path: PathBuf) -> Result<Value, String> {
        self.backend.knowledge_initialization.lock().map_err(|_| "新知识库目录选择暂不可用")?.select(path)
    }

    pub(crate) fn connect_knowledge_sync_source(&self, path: PathBuf) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let _guard = backend.native_mutation.lock().map_err(|_| "工作台设置操作暂不可用")?;
            knowledge_sync::connect_source(&backend.engine.app_data, path)
        }
    }

    pub(crate) fn collaboration_preview_for_window(&self, thread: String, request: Value) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || collaboration::native_preview(&backend.engine, &thread, &request).map_err(|error| error.message)
    }

    pub(crate) fn confirm_collaboration_from_window(&self, thread: String, request: Value, shown: Value) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            match collaboration::native_confirm(&backend, &thread, &request, &shown) {
                Ok(result) => Ok(result),
                Err(error) if matches!(error.status, 400 | 403 | 404 | 409) => {
                    Ok(json!({"rejected":true,"error":error.message}))
                }
                Err(error) => Err(error.message)
            }
        }
    }

    pub(crate) fn wechat_receiver_action(&self, enabled: bool) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let _guard = backend.wechat_scan.try_lock().map_err(|_| "正在检查微信接收目录")?;
            wechat_chat_import::configure(&backend.engine.app_data, &backend.engine.home, backend.production, enabled)
                .map_err(|error| error.to_string())
        }
    }

    pub(crate) fn computer_use_status_action(&self) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || Ok(computer_use::status(&backend.engine))
    }

    pub(crate) fn computer_use_set_enabled_action(&self, enabled: bool) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            let _guard = backend.native_mutation.lock().map_err(|_| "电脑操作状态锁不可用")?;
            computer_use::set_enabled(&backend.engine, enabled)
        }
    }

    pub(crate) fn github_restore_action(
        &self,
        id: String,
    ) -> Result<(String, impl std::future::Future<Output = Result<Value, String>> + Send + 'static), String> {
        github::native_restore_action(Arc::clone(&self.backend), id)
    }

    pub(crate) fn github_backup_action(
        &self,
        id: String,
        confirmation: String,
    ) -> Result<(String, impl std::future::Future<Output = Result<Value, String>> + Send + 'static), String> {
        github::native_backup_action(Arc::clone(&self.backend), id, confirmation)
    }

    #[cfg(test)]
    pub fn start(renderer: PathBuf, engine: Engine) -> Result<Self, Box<dyn Error>> {
        Self::start_with_cli(renderer, engine, None)
    }

    pub(crate) fn start_with_cli(renderer: PathBuf, engine: Engine, channel: Option<&'static str>) -> Result<Self, Box<dyn Error>> {
        let projects = crate::profile::safe_subdir(
            engine.app_data.parent().ok_or("工作台隔离目录缺失")?,
            "projects",
        )?;
        Self::start_at(renderer, engine, projects, false, channel)
    }

    pub(crate) fn start_production(renderer: PathBuf, engine: Engine, projects: PathBuf) -> Result<Self, Box<dyn Error>> {
        Self::start_at(renderer, engine, projects, true, Some("production"))
    }

    fn start_at(renderer: PathBuf, engine: Engine, projects: PathBuf, production: bool, channel: Option<&'static str>) -> Result<Self, Box<dyn Error>> {
        if !renderer.join("index.html").is_file() {
            return Err("缺少前端界面构建产物".into());
        }
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        socket.set_nonblocking(true)?;
        let port = socket.local_addr()?.port();
        let _ = gemini_bridge::register_endpoint(port);
        let launch_code = random_token()?;
        let confirmed_requests = Arc::new(AtomicU8::new(0));
        let selected_images = crate::conversations::preview::SelectedImages::open(&engine.app_data);
        if !cfg!(test) {
            let _ = products::sync_bundled_product_skills(engine.runtime.resources(), &engine.codex_home);
            let _ = products::sync_bundled_product_skills(&engine.app_data.join("updates/active"), &engine.codex_home);
            let _ = products::netdisk_mcp_bridge::sync_codex_config(&engine.codex_home, &engine.app_data);
            let _ = crate::conversations::echo_hooks::prune_obsolete(&engine);
        }
        let queues = turn_queue::open(&engine.app_data)?;
        let closing = Arc::new(AtomicBool::new(false));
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
            production,
            browser_automation: Arc::new(browser_automation::BrowserAutomation::new(engine.runtime.resources(), &engine.app_data, production)),
            confirmed_requests: Arc::clone(&confirmed_requests),
            native_mutation: Mutex::new(()),
            video_tasks: Default::default(),
            product_settings: Mutex::new(()),
            mobile_notes: Mutex::new(()),
            mobile_run: Mutex::new(None),
            product_sharing: Mutex::new(()),
            product_prices: Mutex::new(()),
            product_upload_targets: Default::default(),
            product_upload_drafts: Default::default(),
            #[cfg(test)]
            directory_upload_fixture: Default::default(),
            selected_images: selected_images.clone(),
            queues,
            visual_pending: Mutex::new(Default::default()),
            research_pending: Mutex::new(None),
            feedback_previews: Mutex::new(Default::default()),
            feedback_remote: Mutex::new(Default::default()),
            feedback_fetching: Mutex::new(Default::default()),
            feedback_claim_gate: Mutex::new(()),
            yixiaoer_connection_gate: Mutex::new(()),
            topics_refresh: Mutex::new(()),
            radar_refresh: Mutex::new(()),
            knowledge_editor: Mutex::new(Default::default()),
            knowledge_initialization: Mutex::new(Default::default()),
            project_initializations: Default::default(),
            knowledge_attachment_previews: Mutex::new(Default::default()),
            github: Mutex::new(Default::default()),
            workspace_git_mutation: Mutex::new(()),
            wechat_scan: Mutex::new(()),
            wechat_binding: wechat_binding::WechatBinding::new(),
            wechat_scan_error: Mutex::new(None),
            publishing_feishu: Mutex::new(Default::default()),
            publishing_bitbrowser: Default::default(),
            publishing_scan: Default::default(),
            publishing_approvals: Default::default(),
            publishing_source_scans: Default::default(),
            publishing_import_previews: Default::default(),
            publishing_import_jobs: Default::default(),
            publishing_scheduler: OnceLock::new(),
            source_uploads: tokio::sync::Semaphore::new(2),
            rongjing: Default::default(),
            ai_providers: Default::default(),
            updates: Default::default(),
            zhifa_backups: Default::default(),
            login: Default::default(),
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
        if production {
            let app = Arc::clone(&backend);
            runtime.spawn_blocking(move || wechat_binding::restore(&app));
        }
        let scheduler = publishing::start_schedule(&backend)?;
        backend.publishing_scheduler.set(scheduler)
            .map_err(|_| std::io::Error::other("发布调度已启动"))?;
        if cfg!(target_os = "macos") && production {
            runtime.spawn(wechat_chat_import::receive_in_background(Arc::clone(&backend)));
        }
        runtime.spawn(research_feedback::run_feedback_scheduler(Arc::clone(&backend)));
        #[cfg(target_os = "macos")]
        if let Some(channel) = channel {
            runtime.spawn(publishing_cli::run(Arc::clone(&backend), channel));
        }
        #[cfg(not(target_os = "macos"))]
        let _ = channel;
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
        self.backend.workspace.rongjing_output_directory(slot)
            .map_err(|error| error.to_string())
    }

    pub(crate) fn remember_rongjing_output_directory(
        &self,
        slot: crate::workspace::RongjingOutputSlot,
        directory: &std::path::Path,
    ) -> Result<(), String> {
        self.backend.workspace.remember_rongjing_output_directory(slot, directory)
            .map_err(|error| error.to_string())
    }

    pub(crate) fn rongjing_exporter(
        &self,
    ) -> impl FnOnce(&str, &str, &std::path::Path) -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move |project, job, directory| rongjing::export(&backend, project, job, directory)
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
        move |project, input, directory| rongjing::start_desktop_batch(&backend, &project, input, &directory)
    }

    pub(crate) fn rongjing_presentation_importer(
        &self,
        project: String,
    ) -> Result<impl FnOnce(PathBuf, Arc<document_export::StopToken>) -> Result<Value, String> + Send + 'static, String> {
        rongjing::presentation_importer(Arc::clone(&self.backend), project)
    }

    pub(crate) fn codex_login_action(
        &self, cancel: bool,
    ) -> impl FnOnce() -> Result<(), String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            if cancel {
                return backend.login.cancel();
            }
            let server = backend.engine.server().map_err(|_| "内置 Codex 引擎不可用")?;
            backend.login.start(
                server, &backend.closing, crate::account::open_in_browser,
            )
        }
    }

    pub fn window_check(&self, with_attachment: bool) -> impl Fn() -> bool + Send + 'static {
        let requests = Arc::clone(&self.confirmed_requests);
        let expected =
            CHECK_BOOTSTRAP | CHECK_ACCOUNT | if with_attachment { CHECK_ATTACHMENT } else { 0 };
        move || requests.load(Ordering::Acquire) & expected == expected
    }

    pub(crate) fn knowledge_registrar(&self) -> impl FnOnce(crate::workspace::knowledge::SelectedRoot, Vec<PathBuf>) -> Result<(), String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move |root, folders| {
            let _guard = backend.native_mutation.lock().map_err(|_| "当前无法保存知识库登记")?;
            if backend.closing.load(Ordering::Acquire) {
                return Err("工作台正在关闭，未保存知识库登记".into());
            }
            crate::workspace::knowledge::register(&backend.engine.app_data, &root, &folders).map(|_| ())
        }
    }

    pub(crate) fn feishu_settings_action(
        &self, project: String, action: publishing::FeishuSettingsAction,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || publishing::update_feishu_settings(&backend, &project, action)
    }

    pub(crate) fn yixiaoer_settings_action(
        &self, project: String, action: YixiaoerSettingsAction,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || publishing::update_yixiaoer_settings(&backend, &project, action)
    }

    pub(crate) fn bitbrowser_settings_action(
        &self, project: String, action: BitBrowserSettingsAction,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || {
            if backend.production {
                return Err("比特浏览器发布已停用".into());
            }
            publishing::update_bitbrowser_settings(&backend, &project, action)
        }
    }

    pub(crate) fn product_settings_action(
        &self, project: String, action: ProductSettingsAction,
    ) -> impl FnOnce() -> Result<Value, String> + Send + 'static {
        let backend = Arc::clone(&self.backend);
        move || products::settings::apply(&backend, &project, action)
    }

    pub(crate) fn accept_mobile_note(
        &self,project:String,paths:Vec<PathBuf>,directory:bool,
    )->impl FnOnce()->Result<Value,String>+Send+'static {
        let backend=Arc::clone(&self.backend);
        move || mobile_douyin::add_from_picker(&backend,project,paths,directory)
    }
}

fn check_workspace_git_session(engine: &Engine, id: &str, cwd: &std::path::Path) -> Result<(), String> {
    let data = engine.server()?.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    let thread = &data["thread"];
    let actual = thread["cwd"].as_str().and_then(|path| dunce::canonicalize(path).ok());
    if thread["id"] != id || actual.as_ref() != dunce::canonicalize(cwd).ok().as_ref() || actual.is_none() {
        return Err("当前会话的工作目录已变化，请刷新后确认".into());
    }
    if thread["status"] == "active" || thread["status"]["type"] == "active" {
        return Err("当前会话仍在运行，请等回合结束后再操作".into());
    }
    Ok(())
}

impl Drop for Server {
    fn drop(&mut self) {
        self.closing.store(true, Ordering::Release);
        self.backend.wechat_binding.shutdown();
        if let Ok(active) = self.backend.research_pending.lock() {
            if let Some(active) = active.as_ref() {
                let _ = active.control.stop();
            }
        }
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
        (&Method::GET, "/api/codex/account/status") => CHECK_ACCOUNT,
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
    } else if gemini_bridge::route(method, path) {
        gemini_bridge::handle(backend.clone(), headers.clone(), request.into_body()).await
    } else if (path == "/api" || path.starts_with("/api/")) && !credentials.verify_session(headers)
    {
        error(StatusCode::UNAUTHORIZED, "工作台会话未授权")
    } else if request.uri().query().is_none() && ((method == Method::PUT && path == "/api/browser-automation/config")
        || (method == Method::POST && path == "/api/browser-automation/control")) {
        let config = method == Method::PUT;
        let browser = Arc::clone(&backend.browser_automation);
        settings_operation(request.into_body(), move |input| {
            if config && browser_automation::valid_config(&input) { browser.configure(&input) }
            else if !config && browser_automation::valid_control(&input) { browser.control(&input) }
            else { Err("浏览器操作参数无效".into()) }
        }).await
    } else if method == Method::POST && matches!(path, "/api/knowledge/initialize/plan" | "/api/knowledge/initialize/create") {
        knowledge_initialize::handle(backend.clone(), request).await
    } else if let Some((thread, action)) = collaboration_route(path) {
        let route = (thread.to_owned(), action.to_owned());
        collaboration_request(Arc::clone(&backend), route, request).await
    } else if path.starts_with("/api/knowledge/sync/") {
        knowledge_sync::handle(backend.clone(), request).await
    } else if path.starts_with("/api/knowledge/intake/") {
        knowledge_intake::handle(backend.clone(), request).await
    } else if matches!(path, "/api/knowledge/save/sections" | "/api/knowledge/save/preview" | "/api/knowledge/save/confirm"
        | "/api/knowledge/moc/preview" | "/api/knowledge/moc/confirm" | "/api/knowledge/pipeline/constraint") {
        knowledge_save::handle(backend.clone(), request).await
    } else if path.starts_with("/api/knowledge/ingest/") {
        knowledge_ingest::handle(backend.clone(), request).await
    } else if method == Method::POST && matches!(path, "/api/wechat/refresh" | "/api/wechat/login" | "/api/wechat/login-poll"
        | "/api/wechat/disconnect" | "/api/wechat/connect" | "/api/wechat/cancel-pending") && request.uri().query().is_none() {
        let action = path.trim_start_matches("/api/wechat/").to_owned();
        let app = Arc::clone(&backend);
        settings_operation(request.into_body(), move |input| wechat_binding::action(&app, &action, &input)).await
    } else if let Some(thread) = publishing::import_route(method, path) {
        publishing::handle_conversation_import(backend.clone(), thread.to_owned(), method.clone(), request.into_body()).await
    } else if let Some(thread) = publishing::approval_route(method, path) {
        publishing::handle_conversation_approval(backend.clone(), thread.to_owned(), method.clone(), request.into_body()).await
    } else if ai_providers::route(method, path) {
        ai_providers::handle(backend.clone(), method.clone(), path.to_owned(), request.into_body()).await
    } else if let (&Method::GET, Some(hash)) = (method, path.strip_prefix("/api/echo/package/")) {
        let hash = hash.to_owned();
        native_state(backend.clone(), move |engine| crate::conversations::echo_rules::read_package(engine, &hash)).await
    } else if method == Method::POST && path == "/api/echo/check-source" && request.uri().query().is_none() {
        let empty = match Limited::new(request.into_body(), 4096).collect().await {
            Ok(body) => serde_json::from_slice::<Value>(&body.to_bytes()).is_ok_and(|body| body == json!({})),
            Err(_) => false,
        };
        if empty {
            native_state(backend.clone(), crate::conversations::echo_rules::check_source).await
        } else {
            error(StatusCode::BAD_REQUEST, "规则核对只接受空请求对象")
        }
    } else if request.uri().query().is_none() && (
        method == Method::POST && matches!(path, "/api/echo/read-source" | "/api/echo/hooks/check-source" | "/api/echo/hooks/import" | "/api/echo/hooks/import-workflows")
        || method == Method::PUT && matches!(path, "/api/echo/enabled" | "/api/echo/hooks/enabled")) {
        let action = path.to_owned();
        let app = Arc::clone(&backend);
        settings_operation(request.into_body(), move |input| {
            use crate::conversations::{echo_hooks, echo_rules};
            let _guard = app.native_mutation.lock().map_err(|_| "工作台设置操作暂不可用")?;
            if matches!(action.as_str(), "/api/echo/enabled" | "/api/echo/hooks/enabled") {
                let enabled = input["enabled"].as_bool().filter(|_| input.as_object().is_some_and(|fields| fields.len() == 1))
                    .ok_or("启用参数必须仅包含 enabled 布尔值")?;
                return if action == "/api/echo/enabled" { echo_rules::set_enabled(&app.engine, enabled) }
                    else { echo_hooks::set_enabled(&app.engine, enabled) };
            }
            if input != json!({}) { return Err("此设置操作只接受空请求对象".into()); }
            match action.as_str() {
                "/api/echo/read-source" => echo_rules::import_source(&app.engine),
                "/api/echo/hooks/check-source" => echo_hooks::check_source(&app.engine),
                _ => echo_hooks::import_bundle(&app.engine, echo_hooks::CURRENT_VERSION),
            }
        }).await
    } else if publishing::zhifa_backup_route(method, path) {
        let query = request.uri().query().map(str::to_owned);
        publishing::handle_zhifa_backup(backend.clone(), method.clone(), path.to_owned(), query, request.into_body()).await
    } else if method == Method::GET && path == "/api/lark/status" {
        lark_status::handle_status().await
    } else if let (&Method::GET, Some(thread)) = (method, path.strip_prefix("/api/lark/documents/")) {
        let thread = thread.to_owned();
        state_json(backend.clone(), move |backend| {
            Ok(lark_status::document_messages(&backend.engine.app_data, &thread)?)
        }).await
    } else if path == "/api/lark/targets" && matches!(method, &Method::GET | &Method::PUT | &Method::DELETE) {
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
            if snapshot { crate::conversations::usage_snapshot(engine, &thread) }
            else { crate::conversations::latest_context_usage(engine, &thread) }
        })
        .await
    } else if let Some(action) = github::route(method, path) {
        github::handle(backend.clone(), action, request).await
    } else if let Some(action) = updates::route(method, path) {
        updates::handle(backend.clone(), action, request.into_body()).await
    } else if let Some((project, action)) = project_initialization::route(method, path) {
        project_initialization::handle(backend.clone(), project.to_owned(), action, request.into_body()).await
    } else if workspace_environment::route(method, path) {
        workspace_environment::handle(backend.clone(), request.uri()).await
    } else if method == Method::GET && path == "/api/wechat-chat-import/status" && request.uri().query().is_none() {
        state_json(backend.clone(), |backend| {
            let mut status = wechat_chat_import::status(&backend.engine.app_data, &backend.engine.home, backend.production)?;
            let failure = backend.wechat_scan_error.lock().map_err(|_| "微信接收状态暂不可读取")?;
            if status["enabled"] == true && status["receiverError"].is_null() {
                if let Some(error) = failure.as_ref() { status["receiverError"] = json!(error); }
            }
            Ok(status)
        }).await
    } else if method == Method::POST && path == "/api/wechat-chat-import/scan" && request.uri().query().is_none() {
        state_json(backend.clone(), |backend| {
            let _scan = backend.wechat_scan.try_lock().map_err(|_| "正在检查接收目录")?;
            wechat_chat_import::scan(&backend.engine.app_data, &backend.engine.home, backend.production)
        }).await
    } else if let Some(action) = rongjing::route(method, path) {
        rongjing::handle(backend.clone(), action, request).await
    } else if let Some(action) = videos::route(method, path) {
        videos::handle(backend.clone(), action, request).await
    } else if let Some(action) = research_topics::route(method, path) {
        research_topics::handle(backend.clone(), action, request.into_body()).await
    } else if let Some(action) = agent_guide::route(method, request.uri()) {
        agent_guide::handle(backend.clone(), action, request.into_body()).await
    } else if let Some(action) = research_radar::route(method, request.uri()) {
        research_radar::handle(backend.clone(), action, request.into_body()).await
    } else if let (&Method::GET, Some(project)) = (method, crate::workspace::research::feedback::route(path)) {
        let project = project.to_owned();
        state_json(backend.clone(), move |backend| {
            crate::workspace::research::feedback::view(&backend.workspace, &project)
        }).await
    } else if let (&Method::POST, Some((project, action))) = (method, research_feedback::route(path)) {
        research_feedback::handle(backend.clone(), project.to_owned(), action, request.into_body()).await
    } else if let (&Method::POST, Some((project, crate::workspace::research::Read::Accounts))) = (method, crate::workspace::research::route(path)) {
        add_research_account(backend.clone(), project.to_owned(), request.into_body()).await
    } else if let (&Method::POST, Some((project, crate::workspace::research::Read::Jobs))) = (method, crate::workspace::research::route(path)) {
        start_research_link(backend.clone(), project.to_owned(), request.into_body()).await
    } else if let (&Method::POST, Some((project, id, retry))) = (method, research_job_update_route(path)) {
        research_job_update(backend.clone(), project.to_owned(), id.to_owned(), retry, request.into_body()).await
    } else if let (&Method::GET, Some((project, id, row, file))) = (method, crate::workspace::research::downloads::route(path)) {
        research_file(backend.clone(), project.to_owned(), id.to_owned(), row, file).await
    } else if method == Method::GET && crate::workspace::research::route(path).is_some() {
        let path = path.to_owned();
        state_json(backend.clone(), move |backend| {
            let (project, action) = crate::workspace::research::route(&path).ok_or("采集记录路径无效")?;
            Ok(read_active_research(backend, project, action)?)
        }).await
    } else if let Some(project) = publishing::route(method, path) {
        publishing::handle(backend.clone(), project).await
    } else if let Some(action) = publishing::local_route(method, request.uri()) {
        publishing::local_handle(backend.clone(), action, request.into_body()).await
    } else if method == Method::GET && path == "/api/zhifa/status" {
        publishing::zhifa_status(backend.clone(), request.uri()).await
    } else if method == Method::POST && path == "/api/zhifa/publish" {
        publishing::manage_schedule(backend.clone(), request.into_body(), publishing::ScheduleAction::ZhifaPublish).await
    } else if method == Method::POST && matches!(path, "/api/zhifa/scheduler/start" | "/api/zhifa/scheduler/stop") {
        let action = match path {
            "/api/zhifa/scheduler/start" => publishing::ScheduleAction::ZhifaStart,
            _ => publishing::ScheduleAction::ZhifaStop,
        };
        publishing::manage_schedule(backend.clone(), request.into_body(), action).await
    } else if method == Method::GET && path == "/api/zhifa/records" {
        publishing::feishu_records(backend.clone(), request.uri()).await
    } else if (method == Method::GET || method == Method::PUT) && path == "/api/zhifa/workspace-state" {
        publishing::handle_workspace_state(backend.clone(), request).await
    } else if method == Method::GET && path == "/api/zhifa/media" {
        publishing::source_media(backend.clone(), request.uri()).await
    } else if method == Method::PUT && path == "/api/zhifa/sources/upload" {
        publishing::handle_source_upload(backend.clone(), request).await
    } else if method == Method::POST && matches!(path, "/api/zhifa/sources" | "/api/zhifa/scan" | "/api/zhifa/sources/upload-session" | "/api/zhifa/sources/upload/complete") {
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
    } else if let Some(id) = (method == Method::GET).then(|| publishing::job_route(path)).flatten() {
        publishing::handle_job(backend.clone(), id, request.uri()).await
    } else if method == Method::POST && path == "/api/publishing/schedule/scan" {
        publishing::scan_schedule(backend.clone(), request.into_body()).await
    } else if method == Method::POST && matches!(path, "/api/publishing/schedule/queue" | "/api/publishing/schedule/jobs" | "/api/publishing/schedule/cancel" | "/api/publishing/schedule/start" | "/api/publishing/schedule/stop" | "/api/publishing/schedule/dispatch") {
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
        publishing::create_preparation(backend.clone(),request.into_body()).await
    } else if method == Method::POST && path == "/api/publishing/preparations/cancel" {
        publishing::cancel_preparation(backend.clone(),request.into_body()).await
    } else if method == Method::POST && path == "/api/publishing/preparations/materials" {
        publishing::download_materials(backend.clone(),request.into_body()).await
    } else if method == Method::POST && matches!(path, "/api/publishing/preparations/receipt" | "/api/publishing/preparations/reconcile" | "/api/publishing/preparations/sync") {
        let action = match path {
            "/api/publishing/preparations/sync" => publishing::ReceiptAction::SyncFeishu,
            "/api/publishing/preparations/reconcile" => publishing::ReceiptAction::Reconcile,
            _ => publishing::ReceiptAction::Lookup,
        };
        publishing::check_receipt(backend.clone(), request.into_body(), action).await
    } else if method == Method::POST && matches!(path, "/api/publishing/preparations/submit" | "/api/publishing/preparations/dispatch-preview") {
        let send = path == "/api/publishing/preparations/submit";
        publishing::submit_preparation(backend.clone(), request.into_body(), send).await
    } else if let Some(project) = (method == Method::GET).then(|| publishing::preparation_route(path)).flatten() {
        publishing::list_preparations(backend.clone(),project).await
    } else if let Some(project) = (method == Method::GET).then(|| publishing::schedule_scan_route(path)).flatten() {
        publishing::schedule_scan_latest(backend.clone(), project).await
    } else if let Some(action) = products::route(method, request.uri()) {
        products::handle(backend.clone(), action, request).await
    } else if let Some(action) = mobile_douyin::route(method,request.uri()) {
        mobile_douyin::handle(backend.clone(),action,request).await
    } else if method == Method::GET && matches!(path, "/api/knowledge/libraries" | "/api/knowledge/usage-rules" | "/api/knowledge/directory" | "/api/knowledge/read" | "/api/knowledge/search" | "/api/knowledge/resolve" | "/api/knowledge/asset" | "/api/knowledge/editor/draft" | "/api/knowledge/attachments/download") {
        knowledge::handle(backend.clone(), request.uri()).await
    } else if method == Method::PUT && path == "/api/knowledge/usage-rules" {
        knowledge::update(backend.clone(), knowledge::Update::UsageRules, request.into_body()).await
    } else if method == Method::POST && path == "/api/knowledge/lint" && request.uri().query().is_none() {
        knowledge_lint::handle(backend.clone(), request.into_body()).await
    } else if method == Method::POST && matches!(path, "/api/knowledge/libraries/activate" | "/api/knowledge/libraries/remove" | "/api/knowledge/sort-preference" | "/api/knowledge/reference" | "/api/knowledge/editor/preview" | "/api/knowledge/editor/confirm" | "/api/knowledge/editor/draft" | "/api/knowledge/annotations" | "/api/knowledge/reading-state" | "/api/knowledge/attachments/browse" | "/api/knowledge/attachments/preview" | "/api/knowledge/attachments/confirm" | "/api/knowledge/attachments/reconcile") {
        let operation = match path {
            "/api/knowledge/libraries/activate" => knowledge::Update::Activate,
            "/api/knowledge/libraries/remove" => knowledge::Update::Revoke,
            "/api/knowledge/reference" => knowledge::Update::Reference,
            "/api/knowledge/editor/preview" => knowledge::Update::EditPreview,
            "/api/knowledge/editor/confirm" => knowledge::Update::EditConfirm,
            "/api/knowledge/editor/draft" => knowledge::Update::SaveDraft,
            "/api/knowledge/annotations" => knowledge::Update::Annotate,
            "/api/knowledge/reading-state" => knowledge::Update::Reading,
            "/api/knowledge/attachments/browse" => knowledge::Update::BrowseAttachments,
            "/api/knowledge/attachments/preview" => knowledge::Update::PreviewAttachment,
            "/api/knowledge/attachments/confirm" => knowledge::Update::ConfirmAttachment,
            "/api/knowledge/attachments/reconcile" => knowledge::Update::ReconcileAttachment,
            _ => knowledge::Update::Sort,
        };
        if request.uri().query().is_some() {
            error(StatusCode::BAD_REQUEST, "知识库设置不接受额外参数")
        } else {
            knowledge::update(backend.clone(), operation, request.into_body()).await
        }
    } else if method == Method::GET && path == "/api/ingest/projects" {
        state_json(backend.clone(), |backend| crate::workspace::history::ingest::choices(&backend.workspace)).await
    } else if method == Method::POST && path == "/api/ingest/link" {
        public_web::handle(request.into_body()).await
    } else if let Some((project, tool)) = (method == Method::POST).then(|| text_tools::route(path)).flatten() {
        text_tools::handle(backend.clone(), project.to_owned(), tool, request).await
    } else if let Some((project, action)) = (method == Method::POST).then(|| history::ingest_route(path)).flatten() {
        history::ingest(backend.clone(), project.to_owned(), action, request.into_body()).await
    } else if method == Method::GET && matches!(path, "/api/history" | "/api/history/detail" | "/api/history/file" | "/api/visual/history") {
        history::handle(backend.clone(), request.uri()).await
    } else if method == Method::POST && matches!(path, "/api/history/save-reply" | "/api/history/confirm" | "/api/history/continue" | "/api/history/trash/preview" | "/api/history/trash" | "/api/visual/start") {
        let action = match path {
            "/api/history/save-reply" => history::Change::SaveReply,
            "/api/history/continue" => history::Change::Continue,
            "/api/history/trash/preview" => history::Change::TrashPreview,
            "/api/history/trash" => history::Change::Trash,
            "/api/visual/start" => history::Change::VisualStart,
            _ => history::Change::Confirm,
        };
        history::change(backend.clone(), action, request.into_body()).await
    } else if let Some(action) = project_action(method, path) {
        project_request(backend.clone(), action, request.into_body()).await
    } else if let Some(thread) = turn_queue::thread(method, path) {
        let thread = thread.to_owned();
        turn_queue::request(backend.clone(), thread, request).await
    } else if let Some(action) = sending_path(method, path) {
        sending_request(backend.clone(), action, request.into_body()).await
    } else if let Some((thread, request_id)) = approval_path(method, path) {
        approval_request(
            backend.clone(),
            thread.to_owned(),
            request_id,
            request.into_body(),
        )
        .await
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
                json!({"status":"ok","service":"content-workbench","version":"1.0.0"}),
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
                        .bootstrap_with_resources(Some(state.engine.runtime.resources()))?;
                    data["bitbrowserPublishing"] = (!state.production).into();
                    Ok(data)
                }).await
            }
            (&Method::GET, "/api/groups") => {
                state_json(backend.clone(), |state| {
                    Ok(json!(state.workspace.groups()?))
                })
                .await
            }
            (&Method::GET, "/api/runtime-components") => {
                json_response(StatusCode::OK, json!({"mode":"full","components":[]}))
            }
            (&Method::GET, "/api/settings") => {
                state_json(backend.clone(), |state| state.workspace.public_settings_view()).await
            }
            (&Method::PUT, "/api/settings") => {
                let bytes = match Limited::new(request.into_body(), 256 * 1024).collect().await {
                    Ok(body) => body.to_bytes(),
                    Err(_) => return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "设置内容过大")),
                };
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(input) => {
                        state_json(backend.clone(), move |state| state.workspace.save_settings(&input)).await
                    }
                    Err(_) => error(StatusCode::BAD_REQUEST, "设置内容必须是有效 JSON"),
                }
            }
            (&Method::GET, "/api/skills") => {
                json_response(StatusCode::OK, json!({"skills":[]}))
            }
            (&Method::GET, "/api/skills/catalogs") => {
                json_response(StatusCode::OK, json!({"catalogs":[]}))
            }
            (&Method::POST, "/api/settings/integrations/rongjing/check") => {
                json_response(StatusCode::OK, json!({"connected":true,"ok":true,"message":"图文合成内置引擎已就绪"}))
            }
            (&Method::PUT, "/api/settings/integrations/rongjing") => {
                let bytes = match Limited::new(request.into_body(), 64 * 1024).collect().await {
                    Ok(body) => body.to_bytes(),
                    Err(_) => return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "设置内容过大")),
                };
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(patch) => {
                        state_json(backend.clone(), move |state| {
                            state.workspace.save_settings(&json!({"integrations": {"rongjing": patch}}))
                        }).await
                    }
                    Err(_) => error(StatusCode::BAD_REQUEST, "设置内容必须是有效 JSON"),
                }
            }
            (&Method::GET, "/api/echo/status") => {
                let backend = backend.clone();
                match tokio::task::spawn_blocking(move || crate::conversations::echo_rules::status(&backend.engine)).await {
                    Ok(status) => json_response(StatusCode::OK, status),
                    Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "任务规则状态无法读取"),
                }
            }
            (&Method::GET, "/api/echo/hooks/status") => {
                native_state(backend.clone(), crate::conversations::echo_hooks::status).await
            }
            (&Method::GET, "/api/browser-automation/status") => {
                let browser = Arc::clone(&backend.browser_automation);
                native_state(backend.clone(), move |_| browser.status()).await
            }
            (&Method::GET, "/api/wechat/status") => {
                match backend.wechat_binding.status(&backend.engine, backend.production) {
                    Ok(status) => json_response(StatusCode::OK, status),
                    Err(message) => error(StatusCode::SERVICE_UNAVAILABLE, &message),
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
            (&Method::GET, "/api/codex/account/status") => account_status(backend.clone()).await,
            (&Method::POST, "/api/codex/account/logout") => account_logout_request(backend.clone()).await,
            (&Method::POST, "/api/codex/account/api-key") => {
                account_api_key_request(backend.clone(), request.into_body()).await
            }
            (&Method::GET, "/api/codex/account/rate-limits") => {
                native_state(backend.clone(), crate::account::rate_limits).await
            }
            (&Method::GET, "/api/codex/account/preferences") => {
                state_json(backend.clone(), |state| state.workspace.model_preference()).await
            }
            (&Method::PUT, "/api/codex/account/preferences") => {
                model_preference_request(backend.clone(), request.into_body()).await
            }
            (&Method::GET, "/api/codex/account/models") => {
                native_state(backend.clone(), crate::account::models).await
            }
            (&Method::GET, "/api/conversations/directories") => {
                state_json(backend.clone(), |backend| backend.workspace.directories()).await
            }
            (&Method::GET, "/api/conversations/skills") => {
                let thread = request.uri().query()
                    .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
                    .and_then(|url| url.query_pairs().find(|(key, _)| key == "threadId")
                        .map(|(_, value)| value.into_owned()));
                state_json(backend.clone(), move |backend| {
                    crate::conversations::skills::catalogue(&backend.engine, &backend.workspace, thread.as_deref()).map_err(Into::into)
                }).await
            }
            (&Method::POST, "/api/conversations/skills/config") => {
                skill_config_request(backend.clone(), request.into_body()).await
            }
            (&Method::GET, "/api/conversations/skill-registrations") => {
                state_json(backend.clone(), |state| state.workspace.skill_registrations()).await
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
                recovery_state(backend.clone(), StatusCode::OK, StatusCode::SERVICE_UNAVAILABLE, crate::conversations::recovery::list).await
            }
            (&Method::POST, "/api/conversations/recovery/dismiss") => {
                update_recovery(backend.clone(), None, request.into_body()).await
            }
            (&Method::POST, path) if path.strip_prefix("/api/conversations/recovery/").is_some_and(crate::conversations::recovery_id) => {
                let id = path.trim_start_matches("/api/conversations/recovery/").to_owned();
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
            (&Method::GET, "/api/conversations/modes") => {
                native_state(backend.clone(), |engine| {
                    engine.request("collaborationMode/list", json!({}))
                })
                .await
            }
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
                                    let _guard = state.native_mutation.lock().map_err(|_| "会话操作暂不可用")?;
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
                    .map(|url| url.query_pairs().into_owned().collect::<std::collections::HashMap<_, _>>())
                    .unwrap_or_default();
                state_json(backend.clone(), move |backend| {
                    if let Some(project) = query.get("projectId") {
                        let cwd = query.get("cwd").ok_or("请选择业务工作区目录")?;
                        let cwd = dunce::canonicalize(cwd).map_err(|_| "业务工作区目录不可用")?;
                        if backend.workspace.conversation_business(&cwd, Some(project))?.is_none() {
                            return Err("业务工作区归属无法核对".into());
                        }
                    }
                    if query.get("includePinned").is_some_and(|flag| flag == "1") && query.contains_key("cwd")
                        && !query.contains_key("cursor") && !query.contains_key("search")
                        && query.get("archived").is_some_and(|flag| flag == "0") {
                        return crate::conversations::list_with_pins(&backend.engine, &query, &backend.workspace.preferences()?).map_err(Into::into);
                    }
                    crate::conversations::list(&backend.engine, &query).map_err(Into::into)
                })
                .await
            }
            (&Method::GET, path) if path.strip_prefix("/api/conversations/")
                .and_then(|path| path.strip_suffix("/message-text")).is_some_and(crate::conversations::is_thread_id) => {
                let thread = path.trim_start_matches("/api/conversations/").trim_end_matches("/message-text").to_owned();
                match message_text_query(request.uri()) {
                    Some((turn, item, before)) => state_json(backend.clone(), move |backend| {
                        crate::conversations::message_text(&backend.engine, &thread, &turn, &item, before.as_deref()).map_err(Into::into)
                    }).await,
                    None => error(StatusCode::BAD_REQUEST, "会话正文参数无效"),
                }
            }
            (&Method::GET, path) if path.strip_prefix("/api/conversations/")
                .and_then(|path| path.strip_suffix("/process")).is_some_and(crate::conversations::is_thread_id) => {
                let thread = path.trim_start_matches("/api/conversations/").trim_end_matches("/process").to_owned();
                match process_query(request.uri()) {
                    Some((turn, cursor)) => state_json(backend.clone(), move |backend| {
                        crate::conversations::process::read(&backend.engine, &thread, &turn, cursor.as_deref()).map_err(Into::into)
                    }).await,
                    None => error(StatusCode::BAD_REQUEST, "执行明细参数无效"),
                }
            }
            (&Method::GET, _)
                if path
                    .strip_prefix("/api/conversations/")
                    .and_then(|path| path.strip_suffix("/project-reference"))
                    .is_some_and(crate::conversations::is_thread_id) =>
            {
                let id = path.trim_start_matches("/api/conversations/")
                    .trim_end_matches("/project-reference").to_owned();
                state_json(backend.clone(), move |backend| {
                    crate::conversations::project_reference(&backend.engine, &backend.workspace, &id)
                        .map_err(Into::into)
                })
                .await
            }
            (&Method::GET | &Method::DELETE, "/api/conversations/draft/file-preview") => {
                let query = request.uri().query().and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok());
                let params = query.as_ref().map(|url| url.query_pairs().into_owned().collect::<Vec<_>>()).unwrap_or_default();
                match params.as_slice() {
                    [(key, owner), (name, token)] if key == "owner" && name == "selected" => {
                        let (owner, token) = (owner.clone(), token.clone());
                        let images = backend.selected_images.clone();
                        if method == Method::DELETE {
                            match tokio::task::spawn_blocking(move || images.discard_draft(&owner, &token).map_err(|error| error.to_string())).await {
                                Ok(Ok(())) => json_response(StatusCode::OK, json!({"ok":true})),
                                _ => error(StatusCode::BAD_REQUEST, "草稿照片选择未能撤销"),
                            }
                        } else {
                            match tokio::task::spawn_blocking(move || images.read_draft(&owner, &token).map_err(|error| error.to_string())).await {
                                Ok(Ok(crate::conversations::preview::Preview::Image { mime, bytes })) => {
                                    let mut result = response(StatusCode::OK, mime, bytes);
                                    result.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox"));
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
                let name = request.uri().query()
                    .and_then(|query| query.strip_prefix("name="))
                    .filter(|name| name.len() <= 41)
                    .unwrap_or_default().to_owned();
                let backend = backend.clone();
                match tokio::task::spawn_blocking(move || {
                    let root = backend.clipboard_root.as_ref().map_err(Clone::clone)?;
                    root.preview(&name).map_err(|error| error.to_string())
                }).await {
                    Ok(Ok(crate::conversations::preview::Preview::Image { mime, bytes })) => {
                        let mut result = response(StatusCode::OK, mime, bytes);
                        result.headers_mut().insert(header::CONTENT_SECURITY_POLICY,
                            HeaderValue::from_static("default-src 'none'; sandbox"));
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
                    Ok(Ok(crate::conversations::preview::Preview::Text(value)
                        | crate::conversations::preview::Preview::Gallery(value))) => {
                        json_response(StatusCode::OK, value)
                    }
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
                    let older = matches!(query, crate::conversations::HistoryQuery::Older(_));
                    let mut history = crate::conversations::read(&backend.engine, &backend.workspace, &id, query)?;
                    if older { return Ok(history); }
                    history["turnQueue"] = turn_queue::snapshot(&backend, &id)?;
                    if history["link"]["chatAnalysis"].is_object() && history["link"]["rustWechatAnalysis"].is_null() {
                        let verified = crate::conversations::wechat::legacy_proof(&backend.engine.app_data, &history["link"], &id)
                            .and_then(|proof| {
                                if history["thread"]["cwd"] == history["link"]["cwd"] { Ok(proof) }
                                else { Err("旧微信分析会话的原生目录不符".into()) }
                            });
                        match verified {
                            Ok(_) => history["legacyWechatTextOnly"] = true.into(),
                            Err(message) => history["legacySendUnavailable"] = message.into(),
                        }
                    } else if history["link"].is_object() && history["link"]["rustReadOnly"] != true && history["link"]["rustWorkspaceWrite"].is_null() {
                        match crate::conversations::legacy_send::offer(&backend.engine, &backend.workspace, &history["thread"], &history["link"]) {
                            Ok(policy) => history["legacySendPolicy"] = policy.summary(),
                            Err(message) => history["legacySendUnavailable"] = message.into(),
                        }
                    }
                    Ok::<Value, String>(history)
                })
                .await
                {
                    Ok(Ok(history)) => json_response(StatusCode::OK, history),
                    Ok(Err(message)) => error(StatusCode::INTERNAL_SERVER_ERROR, &message),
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
            (&Method::GET, "/animation-effects/runtime.js") => {
                asset(&backend, "animation-effects/runtime.js", "text/javascript; charset=utf-8")
            }
            (&Method::GET, "/animation-effects/catalog.json") => {
                asset(&backend, "animation-effects/catalog.json", "application/json; charset=utf-8")
            }
            (&Method::GET, path)
                if path.starts_with("/animation-effects/packs/")
                    && path.ends_with("/pack.js")
                    && path.split('/').count() == 5
                    && path
                        .split('/')
                        .nth(3)
                        .is_some_and(|pack| !pack.is_empty() && pack.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')) =>
            {
                asset(&backend, &path[1..], "text/javascript; charset=utf-8")
            }
            (&Method::GET, path) if crate::visual_catalog::preview_file(path).is_some() => {
                visual_preview(&backend, &path[1..])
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

fn conversation_history_query(uri: &hyper::Uri) -> Result<crate::conversations::HistoryQuery, &'static str> {
    use crate::conversations::{valid_history_cursor, HistoryQuery};
    let Some(query) = uri.query() else { return Ok(HistoryQuery::Full) };
    let url = tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).map_err(|_| "会话分页参数无效")?;
    let mut fields = url.query_pairs().filter(|(key, _)| matches!(key.as_ref(), "recent" | "before"));
    let first = fields.next();
    if fields.next().is_some() { return Err("会话分页参数无效"); }
    match first {
        None => Ok(HistoryQuery::Full),
        Some((name, value)) if name == "recent" && value == "1" => Ok(HistoryQuery::Recent),
        Some((name, value)) if name == "before" && valid_history_cursor(&value) => Ok(HistoryQuery::Older(value.into_owned())),
        _ => Err("会话分页参数无效"),
    }
}

fn process_query(uri: &hyper::Uri) -> Option<(String, Option<String>)> {
    let url = tauri::Url::parse(&format!("http://127.0.0.1/?{}", uri.query()?)).ok()?;
    let mut turn = None;
    let mut cursor = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "turnId" if turn.is_none() && crate::conversations::process::valid_turn_id(&value) => turn = Some(value.into_owned()),
            "cursor" if cursor.is_none() && crate::conversations::valid_history_cursor(&value) => cursor = Some(value.into_owned()),
            _ => return None,
        }
    }
    Some((turn?, cursor))
}

fn message_text_query(uri: &hyper::Uri) -> Option<(String, String, Option<String>)> {
    let url = tauri::Url::parse(&format!("http://127.0.0.1/?{}", uri.query()?)).ok()?;
    let (mut turn, mut item, mut before) = (None, None, None);
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "turnId" if turn.is_none() && crate::conversations::process::valid_turn_id(&value) => turn = Some(value.into_owned()),
            "itemId" if item.is_none() && crate::conversations::process::valid_turn_id(&value) => item = Some(value.into_owned()),
            "before" if before.is_none() && crate::conversations::valid_history_cursor(&value) => before = Some(value.into_owned()),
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
                    if item["type"] == "knowledgeReference" {
                        return crate::workspace::knowledge::reference_item(item).is_ok();
                    }
                    if item["type"] == "projectReference" {
                        return crate::workspace::history::project_reference::item(item).is_ok();
                    }
                    item["path"].as_str().is_some_and(|path| {
                        std::path::Path::new(path).is_absolute() && !path.contains('\0')
                    }) && item["name"]
                        .as_str()
                        .is_some_and(|name| !name.trim().is_empty())
                        && matches!(item["type"].as_str(), Some("localImage" | "mention" | "skill"))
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
    Steer(String),
    Interrupt(String),
    Compact(String),
}

fn sending_path(method: &Method, path: &str) -> Option<SendingAction> {
    if method != Method::POST {
        return None;
    }
    if path == "/api/conversations" {
        return Some(SendingAction::Create);
    }
    let (thread, action) = path.strip_prefix("/api/conversations/")?.split_once('/')?;
    if !crate::conversations::is_thread_id(thread) { return None; }
    match action {
        "turns" => Some(SendingAction::Start(thread.into())),
        "steer" => Some(SendingAction::Steer(thread.into())),
        "interrupt" => Some(SendingAction::Interrupt(thread.into())),
        "compact" => Some(SendingAction::Compact(thread.into())),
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
        Err(_) if body.is_empty() && matches!(action, SendingAction::Compact(_)) => json!({}),
        Err(_) => return error(StatusCode::BAD_REQUEST, "会话请求格式无效"),
    };
    let status = match action {
        SendingAction::Create | SendingAction::Start(_) => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    match tokio::task::spawn_blocking(move || {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "会话操作暂不可用")?;
        match action {
            SendingAction::Start(thread) => {
                if backend.closing.load(Ordering::Acquire) {
                    return Err("工作台正在关闭，消息尚未发送".into());
                }
                if input.get("legacyPolicy").is_none() {
                    publishing::bind_conversation_tool(&backend, &thread)?;
                    products::bind_conversation_tool(&backend, &thread, input["workingMode"] == "plan")?;
                    mobile_douyin::conversation::bind(&backend, &thread)?;
                    research_conversation::bind(&backend, &thread)?;
                }
                let mut response = crate::conversations::sending::desktop_turn(&backend.engine, &backend.workspace,
                    &thread, &input, &backend.closing,
                    &|server, id, project, key, writable| products::bind_legacy_conversation_tool(&backend, server, id, project, key, writable),
                    &|server, legacy, read_only| browser_automation::bind(&backend, server, &thread, legacy, read_only))?;
                if input["submissionId"].as_str().is_some_and(|id| backend.queues.confirm_submission(&thread, id).is_err()) {
                    response["warning"] = "消息已发送，排队回执未能更新".into();
                }
                for attachment in input["attachments"].as_array().into_iter().flatten()
                    .filter(|attachment| attachment["type"] == "localImage") {
                    if let (Some(path), Some(owner), Some(token)) = (attachment["path"].as_str(),
                        attachment["previewGrant"]["owner"].as_str(), attachment["previewGrant"]["token"].as_str()) {
                        if backend.selected_images.adopt_sent_draft_image(&thread, owner, token, Path::new(path)).is_err() {
                            response["warning"] = "消息已发送，所选图片的预览未能保留".into();
                        }
                    }
                }
                history::watch_visual_turn(&backend, &thread, &response["turnId"]);
                Ok(response)
            }
            SendingAction::Steer(thread) => crate::conversations::sending::turn(&backend.engine, &backend.workspace, &thread, &input, true),
            SendingAction::Interrupt(thread) => crate::conversations::sending::interrupt(&backend.engine, &thread, &input),
            SendingAction::Compact(thread) => {
                if turn_queue::waiting(&backend, &thread)? { return Err("请先处理待发送消息".into()); }
                crate::conversations::sending::compact(&backend.engine, &backend.workspace, &thread, &input)
            }
            SendingAction::Create => {
                if input.get("worktreeOf").is_some() {
                    create_worktree_conversation(&backend, &input)
                } else {
                    crate::conversations::sending::create(&backend.engine, &backend.workspace, &input, None)
                }
            }
        }
    })
    .await
    {
        Ok(Ok(value)) => json_response(status, value),
        Ok(Err(message)) if message == crate::conversations::sending::LEGACY_POLICY_CHANGED =>
            json_response(StatusCode::CONFLICT, json!({"error":message,"code":"legacyPolicyChanged"})),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "会话提交失败"),
    }
}

fn create_worktree_conversation(backend: &Backend, input: &Value) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.keys().all(|key| matches!(key.as_str(), "cwd" | "worktreeOf" | "access" | "approvalMode"))) {
        return Err("工作树会话参数无效".into());
    }
    let access = crate::conversations::sending::requested_access(input)?;
    let from = input["worktreeOf"].as_str().ok_or("来源工作目录无效")?;
    let selected = input["cwd"].as_str().ok_or("目标工作树路径无效")?;
    let _guard = backend.workspace_git_mutation.try_lock().map_err(|_| "正在处理 Git 操作")?;
    let worktree = workspace_environment::conversation_worktree(&backend.workspace, from, selected)?;
    let mut request = json!({"cwd":worktree.cwd()});
    let directory = DirectoryInput::parse(&request, false)?;
    backend.workspace.register_worktree_directory(directory, &|| worktree.verify()).map_err(|error| match error {
        DirectoryUpdateError::Invalid(message) => message,
        DirectoryUpdateError::Unavailable(error) => error.to_string(),
    })?;
    if access != crate::conversations::sending::Access::ReadOnly {
        request["access"] = "workspace".into();
    }
    if access == crate::conversations::sending::Access::Auto {
        request["approvalMode"] = "auto".into();
    }
    crate::conversations::sending::create(&backend.engine, &backend.workspace, &request, Some(worktree.identity()))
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
    let subscription = tokio::task::spawn_blocking(move || {
        backend.engine.server()?.conversation_events(
            &backend.engine.app_data,
            &thread,
            cursor.as_deref(),
            paged_history,
        )
    })
    .await;
    let subscription = match subscription {
        Ok(Ok(subscription)) => subscription,
        Ok(Err(message)) => return error(StatusCode::SERVICE_UNAVAILABLE, &message),
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "会话事件暂不可用"),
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

fn approval_path<'a>(method: &Method, path: &'a str) -> Option<(&'a str, String)> {
    if method != Method::POST {
        return None;
    }
    let (thread, request) = path
        .strip_prefix("/api/conversations/")?
        .split_once("/approvals/")?;
    if !crate::conversations::is_thread_id(thread) || request.is_empty() || request.contains('/') {
        return None;
    }
    let request = percent_encoding::percent_decode_str(request)
        .decode_utf8()
        .ok()?
        .into_owned();
    Some((thread, request))
}

async fn approval_request(
    backend: Arc<Backend>,
    thread: String,
    request: String,
    body: Incoming,
) -> Response<Body> {
    let body = match Limited::new(body, 2 * 1024 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "审批请求过大"),
    };
    let input = match serde_json::from_slice(&body) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "审批请求格式无效"),
    };
    match tokio::task::spawn_blocking(move || {
        crate::conversations::approvals::respond(&backend.engine, &thread, &request, input)
    })
    .await
    {
        Ok(Ok(())) => json_response(StatusCode::OK, json!({"ok":true})),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "审批提交失败"),
    }
}

fn native_action_path<'a>(method: &Method, path: &'a str) -> Option<(&'a str, &'a str)> {
    if method != Method::POST {
        return None;
    }
    let (id, action) = path
        .strip_prefix("/api/conversations/")?
        .split_once("/native/")?;
    ((crate::conversations::is_thread_id(id) && matches!(action, "rename" | "archive" | "restore"))
        || (id == "global" && matches!(action, "plugins" | "plugins-refresh" | "plugins-installed"
            | "plugin-read" | "plugin-install" | "plugin-uninstall")))
        .then_some((id, action))
}

async fn update_recovery(backend: Arc<Backend>, id: Option<String>, body: Incoming) -> Response<Body> {
    let Ok(body) = Limited::new(body, 2 * 1024 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "恢复提醒请求过大");
    };
    let input = match serde_json::from_slice::<Value>(&body.to_bytes()) {
        Ok(input) if input["confirmed"] == true => input,
        _ => return error(StatusCode::BAD_REQUEST, "请先确认要处理的会话恢复提醒"),
    };
    let status = if id.is_some() { StatusCode::CREATED } else { StatusCode::OK };
    let closing = Arc::clone(&backend.closing);
    recovery_state(backend, status, StatusCode::CONFLICT, move |engine| match id {
        Some(id) => crate::conversations::recovery::resume(engine, &id, &input["mode"], &closing),
        None => crate::conversations::recovery::dismiss(engine, &input["ids"]),
    }).await
}

async fn recovery_state(backend: Arc<Backend>, success: StatusCode, failure: StatusCode, operation: impl FnOnce(&Engine) -> Result<Value, String> + Send + 'static) -> Response<Body> {
    match tokio::task::spawn_blocking(move || {
        let _guard = backend.native_mutation.lock().map_err(|_| "会话操作暂不可用")?;
        operation(&backend.engine)
    }).await {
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
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "内置引擎状态不可读取"),
    }
}

async fn settings_operation(
    body: Incoming,
    operation: impl FnOnce(Value) -> Result<Value, String> + Send + 'static,
) -> Response<Body> {
    let Ok(body) = Limited::new(body, 4096).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "操作参数过大");
    };
    let Ok(input) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "操作参数必须是 JSON 对象");
    };
    match tokio::task::spawn_blocking(move || operation(input)).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "工作台操作未完成"),
    }
}

fn collaboration_route(path: &str) -> Option<(&str, &str)> {
    let (thread, tail) = path.strip_prefix("/api/conversations/")?.split_once('/')?;
    if !crate::conversations::is_thread_id(thread) { return None; }
    let action = if tail == "collaboration" { "" } else { tail.strip_prefix("collaboration/")? };
    Some((thread, action))
}

async fn collaboration_request(backend: Arc<Backend>, (thread, action): (String, String), request: Request<Incoming>) -> Response<Body> {
    let read = action.is_empty() || action == "outcomes" || action.starts_with("previews/");
    if request.uri().query().is_some() || (read && request.method() != Method::GET) || (!read && request.method() != Method::POST) {
        return error(StatusCode::BAD_REQUEST, "协作操作的请求方式或参数无效");
    }
    let input = if read { json!({}) } else {
        let Ok(body) = Limited::new(request.into_body(), 128 * 1024).collect().await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "协作参数过大");
        };
        match serde_json::from_slice::<Value>(&body.to_bytes()) {
            Ok(input) if input.is_object() => input,
            _ => return error(StatusCode::BAD_REQUEST, "协作操作需要 JSON 对象"),
        }
    };
    match tokio::task::spawn_blocking(move || collaboration::dispatch(&backend, &thread, &action, input)).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(e)) => error(StatusCode::from_u16(e.status).unwrap_or(StatusCode::CONFLICT), &e.message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "协作操作未完成"),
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
        let _guard = backend.native_mutation.lock().map_err(|_| "工作台设置操作暂不可用")?;
        crate::conversations::skills::configure(&backend.engine, &backend.workspace, &input)
    }).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "技能启停操作失败"),
    }
}

async fn skill_registration_request(backend: Arc<Backend>, body: Incoming, save: bool) -> Response<Body> {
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
        backend.workspace.update_skill_registrations(change).map_err(|error| match error {
            RegistrationError::Full => (StatusCode::BAD_REQUEST, "技能登记列表超过上限".into()),
            RegistrationError::Storage(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        })
    }).await;
    match result {
        Ok(Ok(value)) => json_response(if save { StatusCode::CREATED } else { StatusCode::OK }, value),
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
                let _guard = backend.native_mutation.lock().map_err(|_| {
                    (StatusCode::CONFLICT, "项目当前不可移除".into())
                })?;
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

async fn add_research_account(backend: Arc<Backend>, project: String, body: Incoming) -> Response<Body> {
    let bytes = match Limited::new(body, 64 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "账号信息超过大小限制"),
    };
    let input: Value = match serde_json::from_slice(&bytes) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "账号信息格式无效"),
    };
    match tokio::task::spawn_blocking(move || {
        crate::workspace::research::add_account(&backend.workspace, &project, &input, public_web::account_redirect)
            .map_err(|error| error.to_string())
    }).await {
        Ok(Ok(value)) => json_response(StatusCode::CREATED, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "账号登记结果未确认"),
    }
}

async fn research_file(backend: Arc<Backend>, project: String, id: String, row: usize, file: usize) -> Response<Body> {
    match tokio::task::spawn_blocking(move || {
        crate::workspace::research::downloads::open(&backend.workspace, &project, &id, row, file)
            .map_err(|error| error.to_string())
    }).await {
        Ok(Ok(saved)) => {
            let mut response = history::file_response(saved.file, saved.size, &saved.name, Some(saved.mime), true);
            response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(saved.mime));
            response.headers_mut().insert("x-content-type-options", HeaderValue::from_static("nosniff"));
            response
        }
        Ok(Err(message)) => error(StatusCode::NOT_FOUND, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "下载文件暂不可读取"),
    }
}

async fn start_research_link(backend: Arc<Backend>, project: String, body: Incoming) -> Response<Body> {
    let bytes = match Limited::new(body, 64 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "采集信息超过大小限制"),
    };
    let input = match serde_json::from_slice::<Value>(&bytes) {
        Ok(input) if input.as_object().is_some_and(|fields| fields.keys().all(|key| matches!(key.as_str(), "source" | "input" | "maxPages"))) => input,
        _ => return error(StatusCode::BAD_REQUEST, "采集参数无效"),
    };
    queue_research(backend, project, input).await
}

async fn queue_research(backend: Arc<Backend>, project: String, input: Value) -> Response<Body> {
    let batch = input["source"] == "downloads";
    if (!batch && input["source"] != "link") || input.get("maxPages").is_some_and(|pages| pages != 1) {
        return error(StatusCode::BAD_REQUEST, "请选择作品链接采集或批量下载");
    }
    let Some(text) = input["input"].as_str().filter(|input| input.encode_utf16().count() <= 8000) else {
        return error(StatusCode::BAD_REQUEST, "请输入 8000 字符以内的分享链接");
    };
    let urls = match if batch { public_web::research::batch_urls(text) }
        else { public_web::research::share_url(text).map(|url| vec![url]) } {
        Ok(urls) => urls,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    let target = public_web::research::display_url(&urls[0]);
    let executor = tokio::runtime::Handle::current();
    match tokio::task::spawn_blocking(move || {
        let mut pending = backend.research_pending.lock().map_err(|_| "采集任务暂不可登记")?;
        if pending.is_some() {
            return Err("当前项目已有采集任务正在运行".to_owned());
        }
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".to_owned());
        }
        let run = crate::workspace::research::LinkRun::start(&backend.workspace, &project, &input, &target)
            .map_err(|error| error.to_string())?;
        let control = Arc::new(research_control::Control::default());
        let id = run.id.clone();
        *pending = Some(ActiveResearch { project: run.project.clone(), id: id.clone(), control: Arc::clone(&control) });
        drop(pending);
        let response = run.status();
        // Start the recorded job even when the originating HTTP request disconnects.
        executor.spawn(async move {
            let worker = Arc::clone(&backend);
            let work_control = Arc::clone(&control);
            let finished = tokio::task::spawn_blocking(move || {
                if batch {
                    research_batch::run(run, &worker.workspace, worker.engine.runtime.resources(), urls, &work_control).is_ok()
                } else {
                    let result = public_web::research::collect(&urls[0], Arc::clone(&work_control));
                    if work_control.stopping() {
                        run.cancel(&worker.workspace).is_ok()
                    } else {
                        run.finish(&worker.workspace, result).is_ok()
                    }
                }
            }).await;
            if !matches!(finished, Ok(true)) {
                eprintln!("内容雷达结果写入未确认");
            }
            if let Ok(mut pending) = backend.research_pending.lock() {
                control.finish();
                if pending.as_ref().is_some_and(|active| active.id == id) {
                    pending.take();
                }
            } else {
                control.finish();
            }
        });
        Ok(response)
    }).await {
        Ok(Ok(response)) => json_response(StatusCode::ACCEPTED, response),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "采集登记未确认"),
    }
}

fn research_job_update_route(path: &str) -> Option<(&str, &str, bool)> {
    let (base, operation) = path.rsplit_once('/')?;
    let retry = match operation {
        "retry" => true,
        "cancel" => false,
        _ => return None,
    };
    match crate::workspace::research::route(base)? {
        (project, crate::workspace::research::Read::Job(id)) => Some((project, id, retry)),
        _ => None,
    }
}

async fn research_job_update(backend: Arc<Backend>, project: String, id: String, retry: bool, body: Incoming) -> Response<Body> {
    let payload = Limited::new(body, 4096).collect().await.ok()
        .and_then(|body| serde_json::from_slice::<Value>(&body.to_bytes()).ok());
    if !payload.as_ref().and_then(Value::as_object).is_some_and(serde_json::Map::is_empty) {
        return error(StatusCode::BAD_REQUEST, "采集任务操作参数无效");
    }
    if retry {
        let worker = Arc::clone(&backend);
        let owner = project.clone();
        return match tokio::task::spawn_blocking(move || {
            let (job, input) = crate::workspace::research::retry_source(&worker.workspace, &owner, &id)
                .map_err(|error| error.to_string())?;
            research_retry_input(&job, input)
        }).await {
            Ok(Ok(input)) => queue_research(backend, project, input).await,
            Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
            Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "上次采集请求不可读取"),
        };
    }
    let active = match backend.research_pending.lock() {
        Ok(active) => active.as_ref().filter(|active| active.project == project && active.id == id)
            .map(|active| Arc::clone(&active.control)),
        Err(_) => return error(StatusCode::INTERNAL_SERVER_ERROR, "采集状态不可读取"),
    };
    if let Some(active) = active {
        if let Err(message) = active.stop() {
            return error(StatusCode::CONFLICT, &message);
        }
        if tokio::time::timeout(Duration::from_secs(12), active.wait_until_done()).await.is_err() {
            return json_response(StatusCode::ACCEPTED, json!({"id":id,"projectId":project,"status":"running","stopRequested":true}));
        }
    }
    state_json(backend, move |backend| {
        crate::workspace::research::read_active(&backend.workspace, &project,
            crate::workspace::research::Read::Job(&id), None)
    }).await
}

fn research_retry_input(job: &Value, mut input: Value) -> Result<Value, String> {
    use public_web::research::{legacy_link_matches, share_url, share_urls};
    let bound = job.get("requestSha256").is_some();
    let original = input["input"].as_str().ok_or("原下载或采集地址不可读取")?;
    if input["source"] != "downloads" {
        if !bound && !legacy_link_matches(&share_url(original)?, &job["target"]) {
            return Err("旧记录无法核对原链接，请重新粘贴分享链接".into());
        }
        return Ok(input);
    }
    let links = share_urls(original)?;
    if job.get("downloads").is_none() {
        if !bound && !(links.len() == 1 && legacy_link_matches(&links[0], &job["target"])) {
            return Err("旧批次缺少可核对的作品记录，请重新粘贴分享链接".into());
        }
        return Ok(input);
    }
    let rows = job["downloads"].as_array().filter(|rows| rows.len() == links.len())
        .ok_or("原下载链接与批次记录数量不一致")?;
    let mut remaining = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        if row["index"].as_u64() != Some(index as u64) {
            return Err("原下载链接与作品编号不一致".into());
        }
        match row["status"].as_str() {
            Some("downloaded" | "duplicate") => (),
            Some("partial" | "failed" | "pending" | "downloading") => {
                if !bound && !legacy_link_matches(&links[index], &row["url"]) {
                    return Err("旧批次的原链接与作品记录无法核对，请重新粘贴分享链接".into());
                }
                remaining.push(links[index].as_str());
            }
            _ => return Err("原下载状态待确认".into()),
        }
    }
    if remaining.is_empty() {
        return Err("此批没有可重试项".into());
    }
    input["input"] = json!(remaining.join("\n"));
    Ok(input)
}

#[cfg(test)]
#[test]
fn research_retry_uses_only_unfinished_original_links() {
    let input = json!({"source":"downloads","input":"https://www.youtube.com/watch?v=0123456789A\nhttps://v.douyin.com/unfinished/\nhttps://xhslink.com/completed"});
    let mut job = json!({"downloads":[{"index":0,"status":"downloaded"},{"index":1,"status":"partial","url":"https://v.douyin.com/unfinished/"},{"index":2,"status":"duplicate"}]});
    assert_eq!(research_retry_input(&job,input.clone()).unwrap()["input"],"https://v.douyin.com/unfinished/");
    let swapped = json!({"source":"downloads","input":"https://v.douyin.com/unfinished/\nhttps://xhslink.com/completed\nhttps://www.youtube.com/watch?v=0123456789A"});
    assert!(research_retry_input(&job,swapped).is_err());
    job["downloads"][1]["index"] = json!(0);
    assert!(research_retry_input(&job,input).is_err());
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

async fn account_status(backend: Arc<Backend>) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || {
        let platform = if cfg!(target_os = "macos") { "darwin" } else { "win32" };
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        let (login_pending, login_error) = backend.login.status();
        let account = backend.engine.request("account/read", json!({"refreshToken":false}))?;
        let details = &account["account"];
        let kind = details["type"].as_str();
        let state = match kind {
            None if login_pending => "logging-in",
            None => "signed-out",
            Some("chatgpt" | "apiKey") => "ready",
            Some(_) => "unsupported-account",
        };
        let details = if let Some(kind) = kind {
            json!({"type":kind,"email":details["email"].as_str(),"planType":details["planType"].as_str()})
        } else { Value::Null };
        let mut preference = backend.workspace.model_preference().map_err(|error| error.to_string())?;
        let mut models = if state == "ready" {
            crate::account::models(&backend.engine)?
        } else {
            json!([])
        };
        let has_deepseek_key = ai_providers::read_runtime_key(&backend.engine.app_data).is_some();
        let default_deepseek = ai_providers::active_default_deepseek(&backend.engine.app_data);
        let has_gemini_key = ai_providers::read_gemini_runtime_key(&backend.engine.app_data).is_some();
        let default_gemini = ai_providers::active_default_gemini(&backend.engine.app_data);
        let mut effective_state = state;
        if has_deepseek_key || has_gemini_key {
            let ds_models = if has_deepseek_key { ai_providers::deepseek_models() } else { json!([]) };
            let gm_models = if has_gemini_key { ai_providers::gemini_models(&backend.engine.app_data) } else { json!([]) };
            let mut merged = Vec::new();
            let push_list = |dst: &mut Vec<Value>, src: &Value| {
                if let Some(arr) = src.as_array() {
                    dst.extend(arr.iter().cloned());
                }
            };
            if default_gemini.is_some() {
                push_list(&mut merged, &gm_models);
                push_list(&mut merged, &models);
                push_list(&mut merged, &ds_models);
            } else if default_deepseek.is_some() {
                push_list(&mut merged, &ds_models);
                push_list(&mut merged, &models);
                push_list(&mut merged, &gm_models);
            } else {
                push_list(&mut merged, &models);
                push_list(&mut merged, &ds_models);
                push_list(&mut merged, &gm_models);
            }
            models = Value::Array(merged);
            if let Some((gm_model, gm_effort)) = default_gemini {
                preference = json!({"model": gm_model, "effort": gm_effort});
                if effective_state == "signed-out" {
                    effective_state = "ready";
                }
            } else if let Some((ds_model, ds_effort)) = default_deepseek {
                preference = json!({"model": ds_model, "effort": ds_effort});
                if effective_state == "signed-out" {
                    effective_state = "ready";
                }
            }
        }
        let (rate_limits, quota_error) = if kind == Some("chatgpt") {
            match crate::account::rate_limits(&backend.engine) {
                Ok(limits) => (limits, None),
                Err(_) => (json!([]), Some("额度暂时无法读取，可继续使用已读取的模型配置。")),
            }
        } else { (json!([]), None) };
        let mut status = json!({
            "engine":{"managed":true,"available":true,"source":"bundled","runtimeVersion":backend.engine.runtime.version(),"platform":platform,"arch":arch},
            "state":effective_state,"account":details,"requiresOpenaiAuth":account["requiresOpenaiAuth"].as_bool(),
            "models":models,"preference":preference,"rateLimits":rate_limits,"retainedLogins":[],"imageGeneration":"unverified",
        });
        if let Some(message) = quota_error.or(login_error.filter(|_| kind.is_none())) {
            status["error"] = message.into();
        }
        Ok::<_, String>(status)
    }).await;
    match result {
        Ok(Ok(status)) => json_response(StatusCode::OK, status),
        _ => error(StatusCode::BAD_GATEWAY, "原生账户连接失败，请重试"),
    }
}

async fn account_logout_request(backend: Arc<Backend>) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || {
        let server = backend.engine.server()?;
        backend.login.logout(server)?;
        Ok::<_, String>(json!({"ok": true}))
    })
    .await;
    match result {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err(msg)) => error(StatusCode::BAD_GATEWAY, &msg),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "退出登录失败"),
    }
}

async fn account_api_key_request(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let bytes = match Limited::new(body, 64 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "请求体过大"),
    };
    let input: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => return error(StatusCode::BAD_REQUEST, "请求体必须是有效 JSON"),
    };
    let api_key = input["apiKey"].as_str().unwrap_or("").to_string();
    let result = tokio::task::spawn_blocking(move || {
        let server = backend.engine.server()?;
        backend.login.login_api_key(server, &api_key)?;
        Ok::<_, String>(json!({"ok": true}))
    })
    .await;
    match result {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "API 密钥登录失败"),
    }
}

async fn model_preference_request(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let body = match Limited::new(body, 2 * 1024 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "模型偏好请求过大"),
    };
    let input = match serde_json::from_slice(&body) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "模型偏好必须是有效 JSON"),
    };
    let Some(preference) = crate::workspace::model_preference(&input) else {
        return error(StatusCode::BAD_REQUEST, "模型和思考强度必须是文字");
    };
    let result = tokio::task::spawn_blocking(move || -> Result<Value, (StatusCode, String)> {
        let _guard = backend.native_mutation.lock().map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "会话操作暂不可用".into()))?;
        crate::account::validate_preference(&backend.engine, &preference)
            .map_err(|error| (StatusCode::BAD_REQUEST, error))?;
        backend
            .workspace
            .save_model_preference(preference)
            .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
    })
    .await;
    match result {
        Ok(Ok(preference)) => json_response(StatusCode::OK, preference),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "模型偏好保存失败"),
    }
}

fn resolve_renderer_file(backend: &Backend, relative: &str) -> Option<PathBuf> {
    let roots = [
        backend.renderer.clone(),
        backend.engine.runtime.resources().join("renderer"),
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
            part.is_empty() || part == "." || part == ".." || part.contains('\\') || part.contains(':') || part.contains('\0')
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

fn visual_preview(backend: &Backend, file: &str) -> Response<Body> {
    let webp_rel = PathBuf::from(file).with_extension("webp");
    let webp_str = webp_rel.to_string_lossy();
    if let Some(path) = resolve_renderer_file(backend, &webp_str) {
        return match std::fs::read(path) {
            Ok(bytes) => response(StatusCode::OK, "image/webp", bytes),
            Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "模板参考图无法读取"),
        };
    }
    asset(backend, file, "image/png")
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
    #[ignore = "requires packaged resources, the React build and a local test browser"]
    fn installed_flow_entrypoints_work_in_an_isolated_workspace() {
        let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("packaged resources"));
        let root = tempfile::Builder::new().prefix("workbench-flows-").tempdir().unwrap();
        let root_path = dunce::canonicalize(root.path()).unwrap();
        let app_data = crate::profile::safe_subdir(&root_path, "appData").unwrap();
        let vault = crate::profile::safe_subdir(&root_path, "fixture-vault").unwrap();
        let inbox = crate::profile::safe_subdir(&vault, "收件箱").unwrap();
        std::fs::write(inbox.join("示例.md"), "- [x] 验证草稿\n隔离样本\n").unwrap();
        crate::workspace::knowledge::register(&app_data,
            &crate::workspace::knowledge::SelectedRoot::new(vault).unwrap(), &[inbox]).unwrap();
        let engine = Engine {
            runtime: Runtime::load(&resources).unwrap(),
            codex_home: crate::profile::safe_subdir(&app_data, "codex").unwrap(),
            home: crate::profile::safe_subdir(&root_path, "home").unwrap(),
            app_data, connection: Mutex::new(None),
        };
        let server = Server::start(resources.join("renderer"), engine).unwrap();
        let created = server.backend.workspace.create_project(&json!({"name":"验收项目","primaryLanguage":"zh"})).unwrap();
        let input = json!({"origin":server.origin(),"launch":server.launch_code,
            "project":created["project"]["id"],"root":root_path});
        let driver = Path::new(env!("CARGO_MANIFEST_DIR")).join("renderer/tests/flow-entrypoints.mjs");
        let mut child = std::process::Command::new("node").arg(driver)
            .stdin(std::process::Stdio::piped()).spawn().unwrap();
        serde_json::to_writer(child.stdin.take().unwrap(), &input).unwrap();
        assert!(child.wait().unwrap().success());
    }

    fn check_native_rongjing_batch_output(server: &Server, root: &std::path::Path, project: &str,
        headers: &str, call: &impl Fn(&str, &str, &str, &str) -> String) {
        use base64::Engine as _;

        let selected = root.join("native-batch-selected");
        let other = root.join("native-batch-other");
        for directory in [&selected, &other] {
            std::fs::create_dir(directory).unwrap();
        }
        let media = root.join("appData/rongjing");
        std::fs::create_dir_all(media.join("templates")).unwrap();
        std::fs::create_dir_all(media.join("backgrounds")).unwrap();
        let background = media.join("backgrounds/native-batch.png");
        image::RgbImage::from_pixel(64, 48, image::Rgb([20, 42, 65])).save(&background).unwrap();
        let template = json!({"name":"原生批量测试","category":"教室","background_path":background,
            "template_type":"screen","screen_points":[[6,6],[54,6],[54,40],[6,40]]});
        std::fs::write(media.join("templates/native-batch.json"), template.to_string()).unwrap();
        let source = json!({"name":"原生批量图片.png","data":format!("data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(std::fs::read(&background).unwrap()))});
        let api = format!("/api/projects/{project}/rongjing");
        let uploaded = call("POST", &format!("{api}/sources"), headers, &source.to_string());
        assert!(uploaded.starts_with("HTTP/1.1 201"), "{uploaded}");
        let source: Value = serde_json::from_str(uploaded.split_once("\r\n\r\n").unwrap().1).unwrap();
        let input = json!({"groups":[{"id":"fixture","name":"课件","sources":[{"sourceId":source["sourceId"]}],"templateKeys":["native-batch"]}],
            "format":"PNG","fit":"cover","maxWidth":0,"realismEnabled":false,"realismStrength":0});

        let start = |directory: &std::path::Path| {
            let start = server.rongjing_batch_starter();
            let (project, input, directory) = (project.to_owned(), input.clone(), directory.to_owned());
            tauri::async_runtime::block_on(async move {
                tauri::async_runtime::spawn_blocking(move || start(project, input, directory)).await.unwrap()
            })
        };
        server.remember_rongjing_output_directory(crate::workspace::RongjingOutputSlot::Batch, &selected).unwrap();
        assert_eq!(server.rongjing_batch_output_reader()().unwrap(), None);
        assert!(start(&selected).unwrap_err().contains("选择本批"));
        assert_eq!(server.rongjing_batch_output_picker()(selected.clone()).unwrap(), selected);
        assert_eq!(server.rongjing_batch_output_reader()().unwrap().as_ref(), Some(&selected));
        assert!(start(&other).unwrap_err().contains("选择本批"));
        server.rongjing_batch_output_picker()(other.clone()).unwrap();
        assert!(start(&selected).unwrap_err().contains("选择本批"));
        std::fs::rename(&other, root.join("native-batch-moved")).unwrap();
        std::fs::create_dir(&other).unwrap();
        assert!(server.rongjing_batch_output_reader()().unwrap_err().contains("移动或替换"));
        assert!(start(&other).unwrap_err().contains("移动或替换"));
        server.rongjing_batch_output_picker()(selected.clone()).unwrap();

        let mut forged = input.clone();
        forged["outputDirectory"] = json!(selected);
        let rejected = call("POST", &format!("{api}/jobs"), headers, &forged.to_string());
        assert!(rejected.starts_with("HTTP/1.1 400") && rejected.contains("先在项目内生成"), "{rejected}");
        let started = start(&selected).unwrap();
        let id = started["id"].as_str().unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        let completed = loop {
            let response = call("GET", &format!("{api}/jobs/{id}"), headers, "");
            assert!(response.starts_with("HTTP/1.1 200"), "{response}");
            let row: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
            if row["status"] != "running" || Instant::now() >= deadline { break row; }
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(completed["status"], "completed", "{completed}");
        let output = PathBuf::from(completed["outputDirectory"].as_str().unwrap());
        assert_eq!(output.parent(), Some(selected.as_path()));
        let exported = output.join(completed["results"][0]["imagePath"].as_str().unwrap());
        assert_eq!(image::open(exported).unwrap().into_rgb8().dimensions(), (64, 48));
        assert_eq!(std::fs::read_dir(&other).unwrap().count(), 0);
        println!("融景本机批量导出回验通过：未选择、旧选择、同路径替换和 HTTP 路径均拒绝，所选目录成品可解码");
    }

    #[test]
    #[ignore = "requires the pinned Codex resources"]
    fn authenticated_workspace_routes_round_trip_an_isolated_project() {
        let resources = PathBuf::from(
            std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("pinned resources required"),
        );
        let profile = tempfile::Builder::new().prefix("workbench-fixture-").tempdir().unwrap();
        let root = dunce::canonicalize(profile.path()).unwrap();
        let app_data = crate::profile::safe_subdir(&root, "appData").unwrap();
        let renderer = crate::profile::safe_subdir(&root, "renderer").unwrap();
        std::fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
        std::fs::write(renderer.join("workbench.wasm"), []).unwrap();
        let browser_wasm = std::env::var_os("WORKBENCH_TEST_RONGJING_BROWSER_WASM");
        let video_wasm = std::env::var_os("WORKBENCH_TEST_VIDEO_WASM");
        let dom_only = std::env::var_os("WORKBENCH_TEST_RONGJING_DOM").is_some();
        if let Some(wasm) = browser_wasm.as_ref().or(video_wasm.as_ref()) {
            let assets = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("renderer");
            for name in ["index.html", "loader.js", "workbench.css"] {
                std::fs::copy(assets.join(name),renderer.join(name)).unwrap();
            }
            std::fs::copy(wasm,renderer.join("workbench.wasm")).unwrap();
        }
        let engine = Engine {
            runtime: Runtime::load(&resources).unwrap(),
            codex_home: crate::profile::safe_subdir(&app_data, "codex").unwrap(),
            home: crate::profile::safe_subdir(&root, "home").unwrap(),
            app_data,
            connection: Mutex::new(None),
        };
        let history = std::env::var_os("WORKBENCH_TEST_CODEX_TRANSCRIPT").map(|source| {
            let source = PathBuf::from(source);
            let bytes = std::fs::read(&source).unwrap();
            let first = bytes.split(|byte| *byte == b'\n').next().unwrap();
            let data: Value = serde_json::from_slice(first).unwrap();
            let id = data["payload"]["id"].as_str().unwrap().to_owned();
            assert_eq!(data["type"], "session_meta");
            assert!(crate::conversations::is_thread_id(&id));
            let date = data["payload"]["timestamp"].as_str().unwrap().get(..10).unwrap();
            assert!(date.bytes().all(|byte| byte.is_ascii_digit() || byte == b'-'));
            let sessions = engine.codex_home.join("sessions").join(date.replace('-', "/"));
            std::fs::create_dir_all(&sessions).unwrap();
            let fixture = sessions.join(source.file_name().unwrap());
            std::fs::write(&fixture, &bytes).unwrap();
            let links = json!([{"threadId":id,"cwd":data["payload"]["cwd"],"provider":"openai", "createdAt":data["payload"]["timestamp"]}]);
            std::fs::write(engine.app_data.join("codex-managed-conversation-links.json"), links.to_string()).unwrap();
            (id, fixture, bytes)
        });
        let server = Server::start(renderer, engine).unwrap();
        let host = format!("127.0.0.1:{}", server.port);
        let origin = server.origin();
        let call_bytes = |method: &str, url: &str, headers: &str, data: &str| {
            let mut connection = TcpStream::connect(&host).unwrap();
            connection
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            write!(connection, "{method} {url} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{data}", data.len()).unwrap();
            let mut response = Vec::new();
            connection.read_to_end(&mut response).unwrap();
            response
        };
        let call = |method: &str, url: &str, headers: &str, data: &str| {
            String::from_utf8(call_bytes(method, url, headers, data)).unwrap()
        };
        let payload = r#"{"name":"课堂测试","primaryLanguage":"zh"}"#;
        assert!(call("POST", "/api/projects", "", payload).starts_with("HTTP/1.1 401"));
        let challenge = format!(
            "Origin: {origin}\r\nx-tuyan-launch: {}\r\n",
            server.launch_code
        );
        let exchange = call("POST", "/_desktop/session", &challenge, "");
        assert!(exchange.starts_with("HTTP/1.1 200"));
        assert!(call("POST", "/_desktop/session", &challenge, "").starts_with("HTTP/1.1 401"));
        let cookie = exchange
            .lines()
            .find_map(|line| line.strip_prefix("set-cookie: "))
            .expect("session cookie")
            .split(';')
            .next()
            .unwrap();
        let headers = format!("Cookie: {cookie}\r\nOrigin: {origin}\r\n");
        for api in [
            "/api/codex/account/models",
            "/api/conversations/approval-requirements",
            "/api/conversations/modes",
        ] {
            let response = call("GET", api, &headers, "");
            assert!(response.starts_with("HTTP/1.1 200"), "{api}: {response}");
        }
        let created = call("POST", "/api/projects", &headers, payload);
        assert!(created.starts_with("HTTP/1.1 201"));
        let created: Value =
            serde_json::from_str(created.split_once("\r\n\r\n").unwrap().1).unwrap();
        let fetched = call("GET", "/api/bootstrap", &headers, "");
        assert!(fetched.starts_with("HTTP/1.1 200"));
        let fetched: Value =
            serde_json::from_str(fetched.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(created["project"]["id"], fetched["projects"][0]["id"]);
        assert!(PathBuf::from(created["project"]["path"].as_str().unwrap())
            .join("project.json")
            .is_file());
        {
            let project = fetched["businessWorkspaces"]["publishing"]["id"].as_str().unwrap();
            let foreign_project = created["project"]["id"].as_str().unwrap();
            let data = root.join("appData");
            let (mut settings, _) = publishing::read_settings_root(&data).unwrap();
            settings["integrations"]["zhifa"]["schedule"] =
                json!({"isMasterPublisher": false, "periods": [], "retainedField": true});
            crate::workspace::write_json(&data.join("state/settings.json"), &settings).unwrap();
            let status_path = format!("/api/zhifa/status?projectId={project}");
            let decode = |response: String| -> Value {
                assert!(response.starts_with("HTTP/1.1 200"), "{response}");
                serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap()
            };
            let rule_status = || decode(call("GET", "/api/echo/status", &headers, ""));
            assert_eq!(rule_status()["enabled"], false);
            let rule_hash = crate::conversations::echo_rules::stage_status_fixture(&server.backend.engine);
            let applied_rules = rule_status();
            assert_eq!(applied_rules["enabled"], true);
            assert_eq!(applied_rules["scope"], "codex-rules");
            assert_eq!(applied_rules["snapshot"]["sha256"], rule_hash);
            assert!(applied_rules["snapshot"].get("content").is_none());
            let rule_source = decode(call("POST", "/api/echo/check-source", &headers, "{}"));
            assert_eq!(rule_source["changed"], false);
            assert_eq!(rule_source["sha256"], rule_hash);
            let configured_source = std::fs::create_dir(root.join("echo-source-fixture"))
                .map(|()| root.join("echo-source-fixture")).unwrap();
            std::fs::create_dir(configured_source.join("config")).unwrap();
            std::fs::create_dir(configured_source.join("docs")).unwrap();
            std::fs::create_dir(data.join("echo-maintenance")).unwrap();
            std::fs::write(configured_source.join("config/AGENTS.md"), "隔离规则新版本").unwrap();
            std::fs::write(configured_source.join("config/CLAUDE.md"), "旧来源").unwrap();
            std::fs::write(configured_source.join("docs/obsidian-sync-map.yml"), "{}").unwrap();
            let source_connection = data.join("echo-maintenance/connection.json");
            crate::workspace::write_json(&source_connection, &json!({"root":configured_source})).unwrap();
            let changed_rules = decode(call("POST", "/api/echo/check-source", &headers, "{}"));
            assert_eq!(changed_rules["changed"], true);
            assert_eq!(changed_rules["snapshotSha256"], rule_hash);
            assert_eq!(changed_rules["sourcePath"], json!(configured_source.join("config/AGENTS.md")));
            crate::workspace::write_json(&source_connection, &Value::Null).unwrap();
            let rule_package = format!("/api/echo/package/{rule_hash}");
            assert_eq!(decode(call("GET", &rule_package, &headers, ""))["sha256"], rule_hash);
            assert!(call("GET", &rule_package, "", "").starts_with("HTTP/1.1 401"));
            assert!(call("POST", "/api/echo/check-source", &headers, r#"{"path":"/tmp"}"#).starts_with("HTTP/1.1 400"));
            std::fs::write(data.join("echo-rule-packages").join(format!("{rule_hash}.json")), "{}").unwrap();
            let damaged_rules = rule_status();
            assert!(damaged_rules["snapshot"].is_null());
            assert!(damaged_rules["error"].is_string());
            let initialization = format!("/api/projects/{foreign_project}/initialization");
            assert_eq!(decode(call("GET", &format!("{initialization}/receipt"), &headers, "")), Value::Null);
            let project_files = PathBuf::from(created["project"]["path"].as_str().unwrap());
            std::fs::write(project_files.join("CLAUDE.md"), "已有项目规范").unwrap();
            let preview = decode(call("POST", &format!("{initialization}/preview"), &headers, "{}"));
            assert_eq!(preview["files"][0]["action"], "preserve");
            assert_eq!(preview["files"][1]["action"], "create");
            assert!(!project_files.join("AGENTS.md").exists());
            let input = json!({"previewId":preview["id"],"confirm":true}).to_string();
            let receipt = decode(call("POST", &format!("{initialization}/confirm"), &headers, &input));
            assert_eq!(receipt["status"], "completed");
            assert_eq!(std::fs::read_to_string(project_files.join("CLAUDE.md")).unwrap(), "已有项目规范");
            assert_eq!(decode(call("GET", &format!("{initialization}/receipt"), &headers, ""))["verified"], true);
            assert!(call("POST", &format!("{initialization}/confirm"), &headers, &input).starts_with("HTTP/1.1 409"));
            let status = || decode(call("GET", &status_path, &headers, ""))["scheduler"].clone();
            // Older queues lacked a journal. The original Recent activity panel still requests
            // the same status route and receives saved events for its own project.
            crate::workspace::write_json(&data.join("publishing-scheduled-approvals.json"), &json!({
                "version":1,"jobs":{}, "logs":[
                    {"project":project,"time":"2026-11-29T01:00:00Z","level":"info","message":"飞书改期，已更新原队列"},
                    {"project":foreign_project,"time":"2026-11-29T01:01:00Z","level":"info","message":"另一个项目"}
                ]
            })).unwrap();
            assert_eq!(status()["recentLogs"].as_array().unwrap().len(), 1);
            assert_eq!(status()["recentLogs"][0]["message"], "飞书改期，已更新原队列");
            let lark_path = format!("/api/lark/documents/{project}");
            assert_eq!(decode(call("GET", &lark_path, &headers, "")), json!([]));
            use sha2::{Digest, Sha256};
            let body = "历史飞书参考正文";
            let digest = format!("{:x}", Sha256::digest(body.as_bytes()));
            let sources = json!({
                (project): {"kind":"feishu_document","originalUrl":"https://sample.feishu.cn/docx/doc",
                    "documentId":"doc","trust":"external_reference","body":body,"sha256":digest}
            });
            crate::workspace::write_json(&data.join("lark-document-sources.json"), &sources).unwrap();
            assert_eq!(decode(call("GET", &lark_path, &headers, ""))[0]["source"]["body"], body);
            assert_eq!(decode(call("GET", &format!("/api/lark/documents/{foreign_project}"), &headers, "")), json!([]));
            let radar = &fetched["businessWorkspaces"]["research"];
            let video = &fetched["businessWorkspaces"]["video"];
            let video_project = video["id"].as_str().unwrap();
            let radar_job = uuid::Uuid::new_v4().to_string();
            let collection = PathBuf::from(radar["path"].as_str().unwrap())
                .join("research/collections").join(&radar_job);
            std::fs::create_dir_all(&collection).unwrap();
            crate::workspace::write_json(&collection.join("job.json"), &json!({
                "id":radar_job,"projectId":radar["id"],"source":"link","target":"https://www.douyin.com/video/123",
                "title":"离线选题","createdAt":"2026-11-29T01:00:00Z","status":"complete","message":"测试资料",
                "warnings":[],"items":[{"title":"可用选题","text":"隔离样本正文","author":"样本作者","comments":[]}]
            })).unwrap();
            let topics = decode(call("GET", &format!("/api/videos/topics?projectId={video_project}"), &headers, ""));
            assert_eq!(topics["items"][0]["title"], "可用选题", "{topics}");
            assert_eq!(topics["items"][0]["hasText"], true);
            let response = call("POST", "/api/videos", &headers, &json!({"projectId":video_project,"title":"离线视频"}).to_string());
            assert!(response.starts_with("HTTP/1.1 201"), "{response}");
            let draft: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
            let add_source = format!("/api/videos/{}/topic", draft["id"].as_str().unwrap());
            let input = json!({"projectId":video_project,"revision":draft["revision"],"jobId":radar_job,"index":0}).to_string();
            let updated = decode(call("POST", &add_source, &headers, &input));
            assert!(updated["sources"][0]["text"].as_str().unwrap().ends_with("隔离样本正文"));
            assert!(call("POST", &add_source, &headers, &input).starts_with("HTTP/1.1 409"));
            let usage_rules = "/api/knowledge/usage-rules?source=obsidian";
            assert_eq!(decode(call("GET", usage_rules, &headers, ""))["rules"], "");
            let rule = json!({"source":"obsidian","rules":"隔离样本知识库使用说明"});
            assert_eq!(decode(call("PUT", "/api/knowledge/usage-rules", &headers, &rule.to_string()))["rules"], rule["rules"]);
            assert_eq!(decode(call("GET", usage_rules, &headers, ""))["rules"], rule["rules"]);
            assert_eq!(decode(call("GET", "/api/knowledge/usage-rules?source=feishu", &headers, ""))["rules"], "");
            let vault = root.join("fixture-knowledge");
            std::fs::create_dir_all(vault.join("已授权")).unwrap();
            std::fs::create_dir_all(vault.join("其他")).unwrap();
            std::fs::write(vault.join("已授权/甲.md"), "# 甲\n[[乙]]").unwrap();
            std::fs::write(vault.join("已授权/乙.md"), "# 乙").unwrap();
            std::fs::write(vault.join("其他/越界.md"), "独立文档").unwrap();
            let identity = crate::file_identity::identify(&crate::file_identity::open_read_only(&vault).unwrap()).unwrap();
            #[allow(unused_mut)]
            let mut binding = json!({"dev":identity.device,"ino":identity.inode});
            #[cfg(windows)]
            { binding["win32"] = json!([identity.device.to_string(),identity.inode.to_string()]); }
            crate::workspace::write_json(&data.join("knowledge-library.json"), &json!({
                "version":2,"activeId":"lint-fixture","activationNonce":"fixture",
                "libraries":[{"id":"lint-fixture","root":vault,"enabled":true,"readonly":true,
                    "allowedDirectories":["已授权"],"rootIdentity":binding,"authorizationRevision":"fixture"}]
            })).unwrap();
            assert!(call("POST", "/api/knowledge/lint", &headers, r#"{"path":"其他"}"#).starts_with("HTTP/1.1 400"));
            if std::env::var_os("WORKBENCH_TEST_PACKAGED_ECHO").is_some() {
                let lint = decode(call("POST", "/api/knowledge/lint", &headers, "{}"));
                assert_eq!(lint["scope"], json!(["已授权"]));
                assert_eq!(lint["documentsRead"], 2);
                assert_eq!(lint["summary"]["link_count"], 1);
                assert!(!lint.to_string().contains("越界"));
            }
            let usage_path = format!("/api/videos/{}/usage?projectId={video_project}", draft["id"].as_str().unwrap());
            assert_eq!(decode(call("GET", &usage_path, &headers, ""))["threads"], json!([]));
            let control = |action, input: Value| call(
                "POST", &format!("/api/zhifa/scheduler/{action}"), &headers, &input.to_string(),
            );
            let native_settings = |action: Value| server.yixiaoer_settings_action(
                project.to_owned(), serde_json::from_value(action).unwrap()
            )();

            let initial = status();
            assert_eq!(initial["running"], false);
            assert_eq!(initial["schedule"]["isMasterPublisher"], false);
            assert!(initial["scheduleRevision"].as_str().is_some_and(|value| value.len() == 64));
            let unregistered_start = control("start", json!({"projectId":foreign_project}));
            assert!(unregistered_start.starts_with("HTTP/1.1 409"), "{unregistered_start}");
            assert_eq!(status()["scheduleRevision"], initial["scheduleRevision"]);
            let xhs_only = control("start", json!({"projectId":project,"platforms":["xiaohongshu"]}));
            assert!(xhs_only.starts_with("HTTP/1.1 409") && xhs_only.contains("完整平台范围"), "{xhs_only}");
            assert_eq!(status()["scheduleRevision"], initial["scheduleRevision"]);
            let started = decode(control("start", json!({
                "projectId":project,
                "platforms":["xiaohongshu","douyin"],
                "expectedRevision":initial["scheduleRevision"]
            })));
            assert_eq!(started["running"], true);
            assert_eq!(started["schedule"]["isMasterPublisher"], true);
            assert_eq!(started["schedule"]["periods"], json!([]));
            let read_from_settings = native_settings(json!({"type":"readSchedule"})).unwrap();
            assert_eq!(read_from_settings["schedule"], started["schedule"]);
            assert_eq!(read_from_settings["revision"], started["scheduleRevision"]);
            assert!(native_settings(json!({
                "type":"saveSchedulePeriods", "periods":[], "expectedRevision":initial["scheduleRevision"]
            })).is_err());
            let settings_stop = native_settings(json!({
                "type":"setPublishingHost", "enabled":false, "expectedRevision":started["scheduleRevision"]
            })).unwrap();
            assert_eq!(status()["running"], false);
            assert_eq!(status()["scheduleRevision"], settings_stop["revision"]);
            let stale_start = control("start", json!({
                "projectId":project,"expectedRevision":started["scheduleRevision"]
            }));
            assert!(stale_start.starts_with("HTTP/1.1 409"), "{stale_start}");
            assert_eq!(status()["schedule"]["isMasterPublisher"], false);
            let settings_start = native_settings(json!({
                "type":"setPublishingHost", "enabled":true, "expectedRevision":settings_stop["revision"]
            })).unwrap();
            assert_eq!(status()["running"], true);
            let stopped = decode(control("stop", json!({
                "projectId":project,"expectedRevision":settings_start["revision"]
            })));
            assert_eq!(stopped["running"], false);
            assert_eq!(stopped["schedule"]["isMasterPublisher"], false);
            let disabled_publish = call("POST", "/api/zhifa/publish", &headers, &json!({"projectId":project}).to_string());
            assert!(disabled_publish.starts_with("HTTP/1.1 409") && disabled_publish.contains("未启用发布主机"), "{disabled_publish}");
            let legacy_start = decode(call("POST", "/api/publishing/schedule/start", &headers, "{}"));
            assert_eq!(legacy_start["schedulerRunning"], true);
            assert!(!data.join("settings.json").exists());
            let saved = publishing::read_settings_root(&data).unwrap().0;
            assert_eq!(saved["integrations"]["zhifa"]["schedule"]["retainedField"], true);

            let job = |project, record, due, phase| json!({
                "approval": {"projectId": project, "id":"608a1a78-d65a-41f3-a313-83ac5522c165", "recordId":record,
                    "platform":"xiaohongshu","confirmed":true,"dispatchFingerprint":"a".repeat(64)},
                "account":"测试账号","title":"隔离排期","dueAt":due,"nextAt":due,"phase":phase,"message":""
            });
            let mut jobs = serde_json::Map::new();
            for mut entry in [
                job(project, "future-record", 4_000_000_000_000_i64, "queued"),
                job(project, "original-receipt", 1_i64, "review"),
                job(foreign_project, "other-project-record", 1_i64, "queued"),
            ] {
                let id = uuid::Uuid::new_v4().to_string();
                entry["id"] = json!(id);
                jobs.insert(id, entry);
            }
            let queue = data.join("publishing-scheduled-approvals.json");
            crate::workspace::write_json(&queue, &json!({"version": 1, "jobs": jobs})).unwrap();
            let publish = |input: Value| call("POST", "/api/zhifa/publish", &headers, &input.to_string());
            for (record, expected) in [
                ("future-record", "尚未到发布时间"),
                ("other-project-record", "没有该记录已确认的发布排期"),
                ("unapproved-record", "没有该记录已确认的发布排期"),
            ] {
                let response = publish(json!({"projectId":project,"recordId":record,"platform":"xiaohongshu"}));
                assert!(response.starts_with("HTTP/1.1 409") && response.contains(expected), "{response}");
            }
            let invalid = publish(json!({"projectId":project,"recordId":null}));
            assert!(invalid.starts_with("HTTP/1.1 400"), "{invalid}");
            let unregistered = publish(json!({"projectId":foreign_project}));
            assert!(unregistered.starts_with("HTTP/1.1 409"), "{unregistered}");
            let legacy_recovery = publish(json!({"projectId":project,"recordId":"original-receipt","recovery":{"token":"test"}}));
            assert!(legacy_recovery.starts_with("HTTP/1.1 409") && legacy_recovery.contains("旧版恢复确认"), "{legacy_recovery}");
            for (input, stage) in [
                (json!({"projectId":project,"recordId":"original-receipt","platform":"xiaohongshu"}), "checking"),
            ] {
                let response = publish(input);
                assert!(response.starts_with("HTTP/1.1 200"), "{response}");
                let body: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
                assert!(body["running"].is_boolean());
                assert_eq!(body["scheduledCount"], 2);
                assert_eq!(body["currentProgress"]["stage"], stage);
            }
            let legacy_stop = decode(call("POST", "/api/publishing/schedule/stop", &headers, "{}"));
            assert_eq!(legacy_stop["schedulerRunning"], false);
            let saved: Value = serde_json::from_slice(&std::fs::read(&queue).unwrap()).unwrap();
            for job in saved["jobs"].as_object().unwrap().values() {
                let expected = if job["approval"]["recordId"] == "original-receipt" { "retry_queued" } else { "queued" };
                assert_eq!(job["phase"], expected);
            }
            assert!(!data.join("zhifa/publish-facts/publish-attempts").exists());
        }
        if let Some(fixture) = std::env::var_os("WORKBENCH_TEST_VIDEO_FIXTURE") {
            videos::tests::check_workspace(
                &call_bytes,
                &headers,
                &fetched["businessWorkspaces"]["video"],
                created["project"]["id"].as_str().unwrap(),
                PathBuf::from(fixture),
            );
            if video_wasm.is_some() {
                let driver = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("renderer/tests/video-dom.mjs");
                let output = std::process::Command::new("node")
                    .arg(driver).arg(&origin).arg(cookie)
                    .arg(fetched["businessWorkspaces"]["video"]["id"].as_str().unwrap())
                    .output().unwrap();
                assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
                print!("{}", String::from_utf8_lossy(&output.stdout));
            }
        }
        if let Some(fixture) = std::env::var_os("WORKBENCH_TEST_RONGJING_EXPORT") {
            let project = created["project"]["id"].as_str().unwrap();
            let project_root = PathBuf::from(created["project"]["path"].as_str().unwrap());
            let source = "visuals/课件/屏幕/1.png";
            std::fs::create_dir_all(project_root.join("visuals/课件/屏幕")).unwrap();
            let original = std::fs::read(fixture).unwrap();
            std::fs::write(project_root.join(source), &original).unwrap();
            let output = root.join("selected-output");
            std::fs::create_dir(&output).unwrap();
            let history = project_root.join(".rongjing/job-history");
            std::fs::create_dir_all(&history).unwrap();
            let id = "bc39688e-4028-427f-aecc-b3c412ebd3b4";
            let path = history.join(format!("{id}.json"));
            let mut record = json!({"id":id,"projectId":project,"status":"completed","total":1,
                "completed":1,"results":[{"kind":"image","imagePath":source}]});
            std::fs::write(&path, record.to_string()).unwrap();
            let first = server.rongjing_exporter()(project, id, &output).unwrap();
            let second = server.rongjing_exporter()(project, id, &output).unwrap();
            assert_eq!(first["count"], 1);
            assert_ne!(first["directory"], second["directory"]);
            for exported in [first, second] {
                let path = PathBuf::from(exported["directory"].as_str().unwrap()).join("课件/屏幕/1.png");
                assert_eq!(std::fs::read(path).unwrap(), original);
            }
            std::fs::write(project_root.join("visuals/课件/屏幕/2.png"), b"bad image").unwrap();
            record["results"].as_array_mut().unwrap().push(json!({"kind":"image","imagePath":"visuals/课件/屏幕/2.png"}));
            std::fs::write(path, record.to_string()).unwrap();
            assert!(server.rongjing_exporter()(project, id, &output).is_err());
            assert_eq!(std::fs::read_dir(output).unwrap().count(), 2);
            assert_eq!(std::fs::read(project_root.join(source)).unwrap(), original);
            println!("融景历史导出回验通过：目录层级与字节一致、重复保存使用新目录、失败回收本轮目录");
        }
        if let Some(fixture) = std::env::var_os("WORKBENCH_TEST_RONGJING_CREATE") {
            use base64::Engine as _;
            let fixture = PathBuf::from(fixture);
            let data_dir = root.join("appData/rongjing");
            let background = std::fs::read(fixture.join("背景.png")).unwrap();
            let legacy: Value = serde_json::from_slice(&std::fs::read(fixture.join("baseline-template.json")).unwrap()).unwrap();
            let legacy = &legacy["data"]["template"];
            let decode = |http: &str| -> Value {
                serde_json::from_str(http.split_once("\r\n\r\n").unwrap().1).unwrap()
            };
            let upload = json!({"data":format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&background))});
            let uploaded = call("POST", "/api/rongjing/backgrounds", &headers, &upload.to_string());
            assert!(uploaded.starts_with("HTTP/1.1 201"), "{uploaded}");
            let response = decode(&uploaded);
            let input = json!({"name":"候选本地模板","category":"隔离测试","templateType":"screen",
                "backgroundId":response["backgroundId"],"points":legacy["screen_points"],"outputWidth":0,"outputHeight":0,
                "submissionId":"7235ae5f-a6b1-41b2-85e8-7862d2979d43"});
            let saved = call("POST", "/api/rongjing/templates", &headers, &input.to_string());
            assert!(saved.starts_with("HTTP/1.1 201"), "{saved}");
            let saved = decode(&saved);
            let repeated = call("POST", "/api/rongjing/templates", &headers, &input.to_string());
            assert_eq!(decode(&repeated), saved);
            let preview = saved["template"]["backgroundUrl"].as_str().unwrap();
            let image = call_bytes("GET", preview, &headers, "");
            let boundary = image.windows(4).position(|bytes| bytes == b"\r\n\r\n").unwrap();
            assert_eq!(&image[boundary + 4..], background.as_slice());

            let legacy_file = legacy["background_path"].as_str().unwrap().rsplit(['/', '\\']).next().unwrap();
            let local = data_dir.join("backgrounds").join(legacy_file);
            std::fs::write(&local, &background).unwrap();
            let prior = data_dir.join("templates/迁入旧模板.json");
            std::fs::write(&prior, legacy.to_string()).unwrap();
            let listed = decode(&call("GET", "/api/rongjing/templates", &headers, ""));
            assert_eq!(listed["templates"].as_array().unwrap().len(), 2);
            assert!(listed["templates"].as_array().unwrap().iter().any(|value| value["key"] == "迁入旧模板"));
            assert_eq!(std::fs::read_to_string(&prior).unwrap(), legacy.to_string());
            std::fs::write(&local, b"wrong background").unwrap();
            let listed = decode(&call("GET", "/api/rongjing/templates", &headers, ""));
            assert_eq!(listed["unreadableKeys"], json!(["迁入旧模板"]));
            std::fs::write(&local, &background).unwrap();
            let path = "/api/rongjing/templates/%E8%BF%81%E5%85%A5%E6%97%A7%E6%A8%A1%E6%9D%BF";
            let read = decode(&call("GET", path, &headers, ""));
            let version = read["template"]["revision"].clone();
            let mut edit = json!({"name":"已编辑的旧模板","category":"课件","templateType":"screen",
                "points":read["template"]["points"],"outputWidth":960,"outputHeight":720,
                "expectedRevision":version});
            let changed = call("PUT", path, &headers, &edit.to_string());
            assert!(changed.starts_with("HTTP/1.1 200"), "{changed}");
            let changed = decode(&changed);
            assert_eq!(changed["template"]["key"], "迁入旧模板");
            assert_eq!(changed["template"]["name"], "已编辑的旧模板");
            assert_eq!(changed["template"]["outputWidth"], 960);
            assert_ne!(changed["template"]["revision"], version);
            let written: Value = serde_json::from_slice(&std::fs::read(&prior).unwrap()).unwrap();
            assert_eq!(written["render_preset"], legacy["render_preset"]);
            assert_eq!(written["background"]["sha256"], legacy["background"]["sha256"]);
            assert_eq!(std::fs::read(&local).unwrap(), background);
            edit["name"] = json!("过期的编辑");
            assert!(call("PUT", path, &headers, &edit.to_string()).contains("模板已更新"));
            assert_eq!(decode(&call("GET", path, &headers, "")), changed);
            println!("融景旧模板编辑回验通过：同编号、原图与旧参数保留、过期版本拒绝");
            println!("融景候选无旧程序模板回验通过：新建、重试、模板背景读回与搬移校验");
        }
        if let Some(fixture) = std::env::var_os("WORKBENCH_TEST_RONGJING_FIXTURE") {
            use base64::Engine as _;
            let fixture = PathBuf::from(fixture);
            let media_root = root.join("appData/rongjing");
            let templates = media_root.join("templates");
            let backgrounds = media_root.join("backgrounds");
            std::fs::create_dir_all(&templates).unwrap();
            std::fs::create_dir_all(&backgrounds).unwrap();
            let original: Value = serde_json::from_slice(&std::fs::read(fixture.join("baseline-template.json")).unwrap()).unwrap();
            let original = &original["data"]["template"];
            let background = backgrounds.join("fixture.png");
            std::fs::copy(fixture.join("背景.png"), &background).unwrap();
            let mut template = original.clone();
            template["background_path"] = json!(background);
            std::fs::write(templates.join("课堂测试样本.json"), template.to_string()).unwrap();
            assert!(call("GET", "/api/rongjing/templates", "", "").starts_with("HTTP/1.1 401"));
            let index = call("GET", "/api/rongjing/templates", &headers, "");
            assert!(index.starts_with("HTTP/1.1 200"), "{index}");
            let index: Value = serde_json::from_str(index.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(index["templates"][0]["key"], "课堂测试样本");
            let project = created["project"]["id"].as_str().unwrap();
            let api = format!("/api/projects/{project}/rongjing");
            let image = std::fs::read(fixture.join("课件.png")).unwrap();
            let data = json!({"name":"课件.png","data":format!("data:image/png;base64,{}",base64::engine::general_purpose::STANDARD.encode(image))});
            let imported = call("POST", &format!("{api}/sources"), &headers, &data.to_string());
            assert!(imported.starts_with("HTTP/1.1 201"), "{imported}");
            let imported: Value = serde_json::from_str(imported.split_once("\r\n\r\n").unwrap().1).unwrap();
            let input = json!({"submissionId":uuid::Uuid::new_v4(),"groups":[{"id":"fixture","name":"课件","sources":[{"sourceId":imported["sourceId"]}],"templateKeys":["课堂测试样本"]}],
                "format":"PNG","fit":"cover","maxWidth":0,"realismEnabled":false,"realismStrength":0});
            let launched = call("POST", &format!("{api}/jobs"), &headers, &input.to_string());
            assert!(launched.starts_with("HTTP/1.1 201"), "{launched}");
            let launched: Value = serde_json::from_str(launched.split_once("\r\n\r\n").unwrap().1).unwrap();
            let id = launched["id"].as_str().unwrap();
            assert_eq!(launched["id"],input["submissionId"]);
            let end = Instant::now() + Duration::from_secs(15);
            let result = loop {
                let result = call("GET", &format!("{api}/jobs/{id}"), &headers, "");
                let result: Value = serde_json::from_str(result.split_once("\r\n\r\n").unwrap().1).unwrap();
                if result["status"] != "running" || Instant::now() >= end { break result; }
                std::thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(result["status"], "completed", "{result}");
            let replay = call("POST", &format!("{api}/jobs"), &headers, &input.to_string());
            let replay: Value = serde_json::from_str(replay.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(replay["results"],result["results"]);
            let mut changed = input.clone();
            changed["fit"] = "contain".into();
            assert!(call("POST", &format!("{api}/jobs"), &headers, &changed.to_string()).contains("提交编号已用于不同"));
            let rendered = call_bytes("GET", result["results"][0]["previewUrl"].as_str().unwrap(), &headers, "");
            let split = rendered.windows(4).position(|bytes| bytes == b"\r\n\r\n").unwrap();
            let rendered = &rendered[split + 4..];
            let comparison: Value = serde_json::from_slice(&std::fs::read(fixture.join("composition-compare.json")).unwrap()).unwrap();
            let baseline = image::open(fixture.join(comparison["baseline"].as_str().unwrap())).unwrap().into_rgb8();
            let candidate = image::load_from_memory(rendered).unwrap().into_rgb8();
            assert_eq!(candidate.dimensions(), baseline.dimensions());
            let mean = candidate.iter().zip(baseline.iter()).map(|(a,b)| a.abs_diff(*b) as u64).sum::<u64>() as f64 / candidate.len() as f64;
            assert!(mean < 0.25, "旧版平均像素误差 {mean}");
            println!("融景旧模板回验 {:?}，平均通道误差 {mean:.4}", candidate.dimensions());
            let path = PathBuf::from(created["project"]["path"].as_str().unwrap()).join(result["results"][0]["imagePath"].as_str().unwrap());
            assert_eq!(std::fs::read(path).unwrap(), rendered);
            if let Some(realism_fixture) = std::env::var_os("WORKBENCH_TEST_REALISM_FIXTURE") {
                let fixture = PathBuf::from(realism_fixture);
                let mut enhanced = input.clone();
                enhanced["submissionId"] = json!(uuid::Uuid::new_v4());
                enhanced["realismEnabled"] = true.into();
                enhanced["realismStrength"] = 70.into();
                let launch = call("POST", &format!("{api}/jobs"), &headers, &enhanced.to_string());
                assert!(launch.starts_with("HTTP/1.1 201"), "{launch}");
                let id = enhanced["submissionId"].as_str().unwrap();
                let deadline = Instant::now() + Duration::from_secs(15);
                let result = loop {
                    let response = call("GET", &format!("{api}/jobs/{id}"), &headers, "");
                    let row: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
                    if row["status"] != "running" || Instant::now() >= deadline { break row; }
                    std::thread::sleep(Duration::from_millis(20));
                };
                assert_eq!(result["status"], "completed", "{result}");
                let path = PathBuf::from(created["project"]["path"].as_str().unwrap()).join(result["results"][0]["imagePath"].as_str().unwrap());
                let enhanced = image::open(path).unwrap().into_rgb8();
                let legacy: Value = serde_json::from_slice(&std::fs::read(fixture.join("legacy-flat.json")).unwrap()).unwrap();
                let legacy = image::open(legacy["data"]["artifacts"][0]["path"].as_str().unwrap()).unwrap().into_rgb8();
                assert_eq!(enhanced.dimensions(), legacy.dimensions());
                assert_eq!(enhanced[(0,0)], candidate[(0,0)]);
                assert_ne!(enhanced.as_raw(), candidate.as_raw());
                let mean = enhanced.iter().zip(legacy.iter()).map(|(a,b)| a.abs_diff(*b) as u64).sum::<u64>() as f64 / enhanced.len() as f64;
                assert!(mean < 2.0, "实拍增强全图像素平均绝对误差 {mean}");
                println!("实拍增强经 HTTP 完成（强度 70，全图通道误差 {mean:.4}）");
            }
            if let Some(paper_fixture) = std::env::var_os("WORKBENCH_TEST_PAPER_FIXTURE") {
                let fixture = PathBuf::from(paper_fixture);
                let paper_background = backgrounds.join("paper.png");
                std::fs::copy(fixture.join("state/backgrounds/paper.png"), &paper_background).unwrap();
                let mut paper: Value = serde_json::from_slice(&std::fs::read(fixture.join("state/templates/paper.json")).unwrap()).unwrap();
                paper["background_path"] = json!(paper_background);
                std::fs::write(templates.join("paper.json"), paper.to_string()).unwrap();
                let mut batch = input.clone();
                batch["submissionId"] = json!(uuid::Uuid::new_v4());
                batch["groups"][0]["templateKeys"] = json!(["paper"]);
                let launch = call("POST", &format!("{api}/jobs"), &headers, &batch.to_string());
                assert!(launch.starts_with("HTTP/1.1 201"), "{launch}");
                let id = batch["submissionId"].as_str().unwrap();
                let deadline = Instant::now() + Duration::from_secs(15);
                let completed = loop {
                    let response = call("GET", &format!("{api}/jobs/{id}"), &headers, "");
                    let row: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
                    if row["status"] != "running" || Instant::now() >= deadline { break row; }
                    std::thread::sleep(Duration::from_millis(20));
                };
                assert_eq!(completed["status"], "completed", "{completed}");
                let reported: Value = serde_json::from_slice(&std::fs::read(fixture.join("legacy-paper.json")).unwrap()).unwrap();
                let legacy = image::open(reported["data"]["artifacts"][0]["path"].as_str().unwrap()).unwrap().into_rgb8();
                let path = PathBuf::from(created["project"]["path"].as_str().unwrap()).join(completed["results"][0]["imagePath"].as_str().unwrap());
                let actual = image::open(&path).unwrap().into_rgb8();
                assert_eq!(actual.dimensions(), (960,750));
                let mean = actual.iter().zip(legacy.iter()).map(|(a,b)| a.abs_diff(*b) as u64).sum::<u64>() as f64 / actual.len() as f64;
                assert!(mean < 1.5, "纸张全图通道误差 {mean}");
                if let Some(destination) = std::env::var_os("WORKBENCH_TEST_PAPER_RESULT") {
                    let mut target = std::fs::OpenOptions::new().create_new(true).write(true).open(destination).unwrap();
                    std::io::copy(&mut std::fs::File::open(path).unwrap(), &mut target).unwrap();
                }
                println!("纸张模板经 HTTP 完成（960×750，全图通道误差 {mean:.4}）");
            }
            let list = call("GET", &format!("{api}/jobs"), &headers, "");
            assert!(list.contains(id));
            let project_path = PathBuf::from(created["project"]["path"].as_str().unwrap());
            let sources = project_path.join(".rongjing/sources");
            std::fs::create_dir_all(&sources).unwrap();
            let broken = "00000000-0000-4000-8000-000000000060.png";
            let mut truncated = std::fs::read(fixture.join("课件.png")).unwrap();
            truncated.truncate(256);
            let reader = || image::ImageReader::with_format(std::io::Cursor::new(&truncated), image::ImageFormat::Png);
            assert!(reader().into_dimensions().is_ok() && reader().decode().is_err());
            std::fs::write(sources.join(broken), truncated).unwrap();
            let mut bad_batch = input.clone();
            bad_batch["submissionId"] = json!(uuid::Uuid::new_v4());
            bad_batch["groups"][0]["sources"].as_array_mut().unwrap().push(json!({"sourceId":broken}));
            let visuals = project_path.join("visuals");
            let before = std::fs::read_dir(&visuals).unwrap().count();
            let denied = call("POST", &format!("{api}/jobs"), &headers, &bad_batch.to_string());
            assert!(denied.starts_with("HTTP/1.1 400") && denied.contains("无法解码"), "{denied}");
            assert_eq!(std::fs::read_dir(&visuals).unwrap().count(), before);
            let history_root = project_path.join(".rongjing/job-history");
            let malformed = "00000000-0000-4000-8000-000000000061";
            let old_video = "00000000-0000-4000-8000-000000000062";
            std::fs::write(history_root.join(format!("{malformed}.json")),json!({"id":malformed,"projectId":project,
                "status":"completed","outputDirectory":root,"results":[true]}).to_string()).unwrap();
            std::fs::write(project_path.join("visuals/legacy-fixture.mp4"), b"legacy media reference").unwrap();
            std::fs::write(history_root.join(format!("{old_video}.json")),json!({"id":old_video,"projectId":project,
                "status":"completed","results":[{"imagePath":"visuals/legacy-fixture.mp4","kind":"video"}]}).to_string()).unwrap();
            let list = call("GET", &format!("{api}/jobs"), &headers, "");
            let list: Value = serde_json::from_str(list.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(list["unreadableIds"], json!([malformed]));
            let video = list["jobs"].as_array().unwrap().iter().find(|job| job["id"] == old_video).unwrap();
            assert_eq!(video["results"][0]["previewUrl"], "");
            let external = root.join("original-project-fixture");
            std::fs::create_dir(&external).unwrap();
            let connection = rusqlite::Connection::open(root.join("appData/state/content-workbench.sqlite")).unwrap();
            connection.execute("UPDATE projects SET path=?1 WHERE id=?2", [external.to_str().unwrap(), project]).unwrap();
            let denied = call("POST", &format!("{api}/jobs"), &headers, &input.to_string());
            assert!(denied.starts_with("HTTP/1.1 400") && denied.contains("项目副本"));
            assert_eq!(std::fs::read_dir(external).unwrap().count(), 0);
            connection.execute("UPDATE projects SET path=?1 WHERE id=?2", [project_path.to_str().unwrap(), project]).unwrap();
            let other = "00000000-0000-4000-8000-000000000001";
            assert!(call("GET", &format!("/api/projects/{other}/rongjing/jobs/{id}/results/0"), &headers, "").starts_with("HTTP/1.1 400"));
            if browser_wasm.is_some() {
                let business = &fetched["businessWorkspaces"]["rongjing"];
                let business_id = business["id"].as_str().unwrap();
                connection.execute("UPDATE projects SET id=?1 WHERE id=?2", [business_id, project]).unwrap();
                let rejected = call("GET", &format!("/api/projects/{business_id}/rongjing/jobs"), &headers, "");
                assert!(rejected.starts_with("HTTP/1.1 400") && rejected.contains("工作区冲突"));
                connection.execute("UPDATE projects SET id=?1 WHERE id=?2", [project, business_id]).unwrap();
                let (runner, name) = if dom_only { ("node", "rongjing-dom.mjs") } else { ("python3", "rongjing-browser.py") };
                let driver = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("renderer/tests").join(name);
                let output = std::process::Command::new(runner).arg(driver).arg(&origin).arg(cookie)
                    .arg(fixture.join("课件.png")).arg(business["id"].as_str().unwrap()).output().unwrap();
                assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
                print!("{}",String::from_utf8_lossy(&output.stdout));
                assert!(PathBuf::from(business["path"].as_str().unwrap()).join("visuals/课件/课堂测试样本/1.png").is_file());
                let visuals = PathBuf::from(business["path"].as_str().unwrap()).join("visuals");
                let paper = dom_only && std::env::var_os("WORKBENCH_TEST_PAPER_FIXTURE").is_some();
                assert_eq!(std::fs::read_dir(&visuals).unwrap().count(), if paper { 2 } else { 1 });
                if paper { assert!(visuals.join("课件_2/纸张回验/1.png").is_file()); }
            }
        }
        check_native_rongjing_batch_output(&server, &root, created["project"]["id"].as_str().unwrap(), &headers, &call);
        let prefs = json!({"pinnedThreads":[{"id":"fixture-thread","title":"课堂测试","cwd":created["project"]["path"]}],
            "collapsedCwds":[created["project"]["path"],created["project"]["path"]]});
        let saved = call(
            "PUT",
            "/api/conversations/preferences",
            &headers,
            &prefs.to_string(),
        );
        assert!(saved.starts_with("HTTP/1.1 200"));
        let reply = call("GET", "/api/conversations/preferences", &headers, "");
        let persisted: Value =
            serde_json::from_str(reply.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(persisted["pinnedThreads"], prefs["pinnedThreads"]);
        assert_eq!(
            persisted["collapsedCwds"],
            json!([created["project"]["path"]])
        );
        let source = json!({"cwd":created["project"]["path"],"name":"课堂工程目录"});
        let added = call(
            "POST",
            "/api/conversations/directories",
            &headers,
            &source.to_string(),
        );
        assert!(added.starts_with("HTTP/1.1 201"));
        let indexed = call("GET", "/api/conversations/directories", &headers, "");
        let indexed: Value =
            serde_json::from_str(indexed.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(indexed["directories"][0]["name"], source["name"]);
        assert_eq!(indexed["directories"][0]["status"], "available");
        let detached = call(
            "DELETE",
            "/api/conversations/directories",
            &headers,
            &json!({"cwd":source["cwd"]}).to_string(),
        );
        assert!(detached.ends_with("{\"directories\":[]}"));
        let draft = json!({"key":"课堂回归","value":{"draft":"旧格式草稿🙂","controls":{"provider":"openai"}}});
        let saved_draft = call(
            "PUT",
            "/api/conversations/client-state",
            &headers,
            &draft.to_string(),
        );
        assert!(saved_draft.starts_with("HTTP/1.1 200"));
        let invalid = json!({"key":"课堂回归","value":{"draft":"错误写入","controls":{"provider":"unknown"}}});
        assert!(call(
            "PUT",
            "/api/conversations/client-state",
            &headers,
            &invalid.to_string()
        )
        .starts_with("HTTP/1.1 400"));
        let drafts = call("GET", "/api/conversations/client-state", &headers, "");
        let drafts: Value = serde_json::from_str(drafts.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(drafts["课堂回归"], draft["value"]);
        let draft_id = "00000000-0000-4000-8000-000000000014";
        let old_value = json!({"key":draft_id,"value":{"draft":"旧文字","controls":{"provider":"openai","model":"fixture"},
            "attachments":[{"path":"fixture.png","name":"fixture.png","type":"localImage"}]}});
        let endpoint = "/api/conversations/client-state";
        assert!(call("PUT", endpoint, &headers, &old_value.to_string()).starts_with("HTTP/1.1 200"));
        let edit = json!({"key":draft_id,"previous":"旧文字","draft":"新文字"});
        assert!(call("PATCH", endpoint, &headers, &edit.to_string()).starts_with("HTTP/1.1 200"));
        assert!(call("PATCH", endpoint, &headers, &edit.to_string()).starts_with("HTTP/1.1 200"));
        let stale = json!({"key":draft_id,"previous":"旧文字","draft":"晚到的旧写入"});
        assert!(call("PATCH", endpoint, &headers, &stale.to_string()).starts_with("HTTP/1.1 409"));
        let final_state = call("GET", endpoint, &headers, "");
        let final_state: Value =
            serde_json::from_str(final_state.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(final_state[draft_id]["draft"], "新文字");
        let attachment_change = json!({"key":draft_id,"previous":"新文字","draft":"新文字",
            "attachmentChange":{"previous":old_value["value"]["attachments"],"next":[]}});
        assert!(
            call("PATCH", endpoint, &headers, &attachment_change.to_string())
                .starts_with("HTTP/1.1 200")
        );
        assert!(
            call("PATCH", endpoint, &headers, &attachment_change.to_string())
                .starts_with("HTTP/1.1 200")
        );
        let stale_attachment_change = json!({"key":draft_id,"previous":"新文字","draft":"不应写入",
            "attachmentChange":{"previous":old_value["value"]["attachments"],"next":[]}});
        assert!(call(
            "PATCH",
            endpoint,
            &headers,
            &stale_attachment_change.to_string()
        )
        .starts_with("HTTP/1.1 409"));
        let after = call("GET", endpoint, &headers, "");
        let after: Value = serde_json::from_str(after.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(after[draft_id]["draft"], "新文字");
        assert_eq!(after[draft_id]["attachments"], json!([]));
        assert_eq!(after[draft_id]["controls"], old_value["value"]["controls"]);
        assert_eq!(
            final_state[draft_id]["controls"],
            old_value["value"]["controls"]
        );
        assert_eq!(
            final_state[draft_id]["attachments"],
            old_value["value"]["attachments"]
        );
        if let Some((id, path, bytes)) = history {
            let listed = call("GET", "/api/conversations?scan=1", &headers, "");
            assert!(listed.starts_with("HTTP/1.1 200"));
            let listed: Value =
                serde_json::from_str(listed.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(listed["threads"][0]["id"], id);
            let read = call("GET", &format!("/api/conversations/{id}"), &headers, "");
            assert!(read.starts_with("HTTP/1.1 200"));
            let read: Value = serde_json::from_str(read.split_once("\r\n\r\n").unwrap().1).unwrap();
            let recovery_endpoint = "/api/conversations/recovery";
            let recovery_file = root.join("appData/conversation-recovery.json");
            let initial_recovery = call("GET", recovery_endpoint, &headers, "");
            assert!(initial_recovery.starts_with("HTTP/1.1 200"), "{initial_recovery}");
            assert_eq!(initial_recovery.split_once("\r\n\r\n").unwrap().1, "[]");
            assert_eq!(std::fs::read_to_string(&recovery_file).unwrap(), "[]");
            let recovery_record = json!({
                "id":"legacy-review", "threadId":id, "cwd":read["thread"]["cwd"],
                "epoch":"legacy", "startedAt":"2026-11-18T00:00:00.000Z", "review":true,
                "turnId":"different-turn"
            });
            std::fs::write(&recovery_file, json!([recovery_record]).to_string()).unwrap();
            let response = call("GET", recovery_endpoint, &headers, "");
            assert!(response.starts_with("HTTP/1.1 200"), "{response}");
            let candidates: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(candidates[0]["id"], "legacy-review");
            assert_eq!(candidates[0]["state"], "review");
            assert!(candidates[0].get("epoch").is_none());
            let mut foreign = recovery_record.clone();
            foreign["id"] = "foreign".into();
            foreign["cwd"] = "/wrong-location".into();
            std::fs::write(&recovery_file, json!([recovery_record, foreign]).to_string()).unwrap();
            let dismiss_endpoint = "/api/conversations/recovery/dismiss";
            let dismiss = json!({"ids":["foreign","legacy-review"],"confirmed":true}).to_string();
            assert!(call("POST", dismiss_endpoint, "", &dismiss).starts_with("HTTP/1.1 401"));
            assert!(call("POST", dismiss_endpoint, &headers, r#"{"ids":["legacy-review"]}"#).starts_with("HTTP/1.1 400"));
            let dismissed = call("POST", dismiss_endpoint, &headers, &dismiss);
            assert!(dismissed.starts_with("HTTP/1.1 200"), "{dismissed}");
            assert_eq!(serde_json::from_str::<Value>(dismissed.split_once("\r\n\r\n").unwrap().1).unwrap(), json!({"dismissed":["legacy-review"]}));
            let persisted: Value = serde_json::from_slice(&std::fs::read(&recovery_file).unwrap()).unwrap();
            assert_eq!(persisted, json!([foreign]));
            let recovered = call("GET", recovery_endpoint, &headers, "");
            assert_eq!(recovered.split_once("\r\n\r\n").unwrap().1, "[]");
            assert_eq!(call("POST", dismiss_endpoint, &headers, &dismiss).split_once("\r\n\r\n").unwrap().1, r#"{"dismissed":[]}"#);
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            let input = read["turns"][0]["items"][0]["content"].as_array().unwrap();
            assert!(input.iter().any(|part| part["type"] == "text"));
            let attachment = input
                .iter()
                .find(|part| part["type"] == "localImage")
                .unwrap();
            let attachment_path = attachment["path"].as_str().unwrap();
            let mut url =
                tauri::Url::parse(&format!("{origin}/api/conversations/{id}/file-preview"))
                    .unwrap();
            url.query_pairs_mut().append_pair("path", attachment_path);
            let preview_url = format!("{}?{}", url.path(), url.query().unwrap());
            let attachment = call_bytes("GET", &preview_url, &headers, "");
            let split = attachment
                .windows(4)
                .position(|part| part == b"\r\n\r\n")
                .unwrap();
            assert!(
                attachment.starts_with(b"HTTP/1.1 200"),
                "{}",
                String::from_utf8_lossy(&attachment)
            );
            assert_eq!(
                &attachment[split + 4..],
                std::fs::read(attachment_path).unwrap()
            );
            let escape = format!(
                "{}/../outside.txt",
                PathBuf::from(attachment_path).parent().unwrap().display()
            );
            url.set_query(None);
            url.query_pairs_mut().append_pair("path", &escape);
            let request = format!("{}?{}", url.path(), url.query().unwrap());
            assert!(call("GET", &request, &headers, "").starts_with("HTTP/1.1 400"));
            let selected = root.join("outside-project.png");
            image::RgbImage::from_pixel(2, 2, image::Rgb([10, 20, 30]))
                .save(&selected)
                .unwrap();
            url.set_query(None);
            url.query_pairs_mut()
                .append_pair("path", selected.to_str().unwrap());
            let path_url = format!("{}?{}", url.path(), url.query().unwrap());
            assert!(call("GET", &path_url, &headers, "").starts_with("HTTP/1.1 400"));
            let token = server.selected_images.issue(&id, &selected).unwrap();
            let selected_url = format!("/api/conversations/{id}/file-preview?selected={token}");
            assert!(call("GET", &selected_url, "", "").starts_with("HTTP/1.1 401"));
            let result = call_bytes("GET", &selected_url, &headers, "");
            assert!(result.starts_with(b"HTTP/1.1 200"));
            let split = result
                .windows(4)
                .position(|part| part == b"\r\n\r\n")
                .unwrap();
            assert_eq!(&result[split + 4..], std::fs::read(&selected).unwrap());
            let reopened =
                crate::conversations::preview::SelectedImages::open(&root.join("appData"));
            let preview = reopened
                .read_path(&id, selected.to_str().unwrap())
                .unwrap()
                .unwrap();
            assert!(
                matches!(preview, crate::conversations::preview::Preview::Image { bytes, .. }
                if bytes == std::fs::read(&selected).unwrap())
            );
            assert!(call_bytes("GET", &path_url, &headers, "").starts_with(b"HTTP/1.1 200"));
            assert!(server
                .selected_images
                .read("00000000-0000-4000-8000-000000000001", &token.to_string())
                .is_err());
            image::RgbImage::from_pixel(2, 2, image::Rgb([12, 21, 32]))
                .save(&selected)
                .unwrap();
            assert!(call("GET", &selected_url, &headers, "").starts_with("HTTP/1.1 400"));
            assert!(reopened.read_path(&id, selected.to_str().unwrap()).is_err());
            assert!(call("GET", &path_url, &headers, "").starts_with("HTTP/1.1 400"));
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            let action = |name| format!("/api/conversations/{id}/native/{name}");
            let denied = call("POST", &action("archive"), &headers, "{}");
            assert!(denied.starts_with("HTTP/1.1 400"));
            let renamed = call(
                "POST",
                &action("rename"),
                &headers,
                r#"{"name":"旧会话回归"}"#,
            );
            assert!(renamed.starts_with("HTTP/1.1 200"), "{renamed}");
            let archived = call(
                "POST",
                &action("archive"),
                &headers,
                r#"{"confirmed":true}"#,
            );
            assert!(archived.starts_with("HTTP/1.1 200"), "{archived}");
            let listed = call("GET", "/api/conversations?archived=1&scan=1", &headers, "");
            let listed: Value =
                serde_json::from_str(listed.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(listed["threads"][0]["id"], id);
            let restored = call("POST", &action("restore"), &headers, "{}");
            assert!(restored.starts_with("HTTP/1.1 200"), "{restored}");
            let reread = call("GET", &format!("/api/conversations/{id}"), &headers, "");
            let reread: Value =
                serde_json::from_str(reread.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(reread["thread"]["name"], "旧会话回归");
            let end = bytes.strip_suffix(b"\n").unwrap();
            let last_line = end.iter().rposition(|byte| *byte == b'\n').unwrap() + 1;
            let terminal: Value = serde_json::from_slice(&end[last_line..]).unwrap();
            assert_eq!(terminal["payload"]["type"], "task_complete");
            // Load the unfinished copy on a fresh engine so cached or archived thread state
            // from the completed-record checks cannot affect the migration probe.
            let legacy = crate::profile::safe_subdir(&root, "legacy").unwrap();
            let codex_home = crate::profile::safe_subdir(&legacy, "codex").unwrap();
            let relative = path.strip_prefix(root.join("appData/codex")).unwrap();
            let unfinished = codex_home.join(relative);
            std::fs::create_dir_all(unfinished.parent().unwrap()).unwrap();
            std::fs::write(&unfinished, &bytes[..last_line]).unwrap();
            std::fs::copy(root.join("appData/codex-managed-conversation-links.json"), legacy.join("codex-managed-conversation-links.json")).unwrap();
            let legacy_engine = Engine {
                runtime: Runtime::load(&resources).unwrap(),
                codex_home,
                home: crate::profile::safe_subdir(&legacy, "home").unwrap(),
                app_data: legacy,
                connection: Mutex::new(None),
            };
            let candidates = crate::conversations::recovery::list(&legacy_engine).unwrap();
            assert_eq!(candidates[0]["threadId"], id, "{candidates}");
            assert_eq!(candidates[0]["state"], "review");
            let ids = json!([candidates[0]["id"]]);
            assert_eq!(crate::conversations::recovery::dismiss(&legacy_engine, &ids).unwrap(), json!({"dismissed":ids}));
            assert_eq!(crate::conversations::recovery::list(&legacy_engine).unwrap(), json!([]));
            assert_eq!(std::fs::read(&unfinished).unwrap(), &bytes[..last_line]);
        }
    }
}
