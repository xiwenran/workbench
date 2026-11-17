use crate::codex::{AppServer, Runtime};
use crate::workspace::Workspace;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::error::Error;
use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::sync::oneshot;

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

    fn server(&self) -> Result<Arc<AppServer>, String> {
        let mut connection = self.connection.lock().map_err(|_| "内置引擎连接状态无效")?;
        if connection.as_ref().is_none_or(|server| !server.connected()) {
            *connection = Some(Arc::new(
                self.runtime
                    .connect(&self.codex_home, &self.home)
                    .map_err(|error| error.to_string())?,
            ));
        }
        Ok(Arc::clone(connection.as_ref().expect("opened connection")))
    }
}

struct Backend {
    credentials: Credentials,
    renderer: PathBuf,
    engine: Engine,
    workspace: Workspace,
    confirmed_requests: Arc<AtomicU8>,
}

pub struct Server {
    port: u16,
    pub launch_code: String,
    confirmed_requests: Arc<AtomicU8>,
    stop: Option<oneshot::Sender<()>>,
    worker: Option<JoinHandle<()>>,
}

impl Server {
    pub fn start(renderer: PathBuf, engine: Engine) -> Result<Self, Box<dyn Error>> {
        if !renderer.join("index.html").is_file() || !renderer.join("workbench.wasm").is_file() {
            return Err("缺少 Rust 界面构建产物".into());
        }
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        socket.set_nonblocking(true)?;
        let port = socket.local_addr()?.port();
        let launch_code = random_token()?;
        let confirmed_requests = Arc::new(AtomicU8::new(0));
        let backend = Arc::new(Backend {
            credentials: Credentials {
                port,
                launch: Mutex::new(Some((launch_code.clone(), Instant::now()))),
                session: random_token()?,
            },
            renderer,
            workspace: Workspace::new(
                engine.app_data.clone(),
                crate::profile::safe_subdir(
                    engine.app_data.parent().ok_or("工作台隔离目录缺失")?,
                    "projects",
                )?,
            ),
            confirmed_requests: Arc::clone(&confirmed_requests),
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
        let worker = thread::spawn(move || {
            runtime.block_on(async {
                loop {
                    let connection = tokio::select! {
                        _ = &mut stopped => break,
                        connection = listener.accept() => connection,
                    };
                    let Ok((socket, _)) = connection else { break };
                    let state = backend.clone();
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
            stop: Some(stop),
            worker: Some(worker),
        })
    }

    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn window_check(&self, with_attachment: bool) -> impl Fn() -> bool + Send + 'static {
        let requests = Arc::clone(&self.confirmed_requests);
        let expected =
            CHECK_BOOTSTRAP | CHECK_ACCOUNT | if with_attachment { CHECK_ATTACHMENT } else { 0 };
        move || requests.load(Ordering::Acquire) & expected == expected
    }
}

impl Drop for Server {
    fn drop(&mut self) {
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

type Body = Full<Bytes>;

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
    } else if (path == "/api" || path.starts_with("/api/")) && !credentials.verify_session(headers)
    {
        error(StatusCode::UNAUTHORIZED, "工作台会话未授权")
    } else if let Some(action) = project_action(method, path) {
        project_request(backend.clone(), action, request.into_body()).await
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
                state_json(backend.clone(), |state| state.workspace.bootstrap()).await
            }
            (&Method::GET, "/api/groups") => {
                state_json(backend.clone(), |state| {
                    Ok(json!(state.workspace.groups()?))
                })
                .await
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
            (&Method::GET, "/api/conversations/directories") => {
                state_json(backend.clone(), |backend| {
                    crate::conversations::directories(&backend.engine).map_err(Into::into)
                })
                .await
            }
            (&Method::GET, "/api/conversations") => {
                let query = request
                    .uri()
                    .query()
                    .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
                    .map(|url| url.query_pairs().into_owned().collect())
                    .unwrap_or_default();
                state_json(backend.clone(), move |backend| {
                    crate::conversations::list(&backend.engine, &query).map_err(Into::into)
                })
                .await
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
                let backend = backend.clone();
                match tokio::task::spawn_blocking(move || {
                    crate::conversations::preview::get(&backend.engine, &id, &input)
                        .map_err(|error| error.to_string())
                })
                .await
                {
                    Ok(Ok(crate::conversations::preview::Preview::Text(value))) => {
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
                let backend = backend.clone();
                match tokio::task::spawn_blocking(move || {
                    crate::conversations::read(&backend.engine, &id)
                })
                .await
                {
                    Ok(Ok(history)) => json_response(StatusCode::OK, history),
                    Ok(Err(message)) => error(StatusCode::INTERNAL_SERVER_ERROR, &message),
                    Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "会话记录不可读取"),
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
            RemoveProject(id) => workspace.remove_project(&id),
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

async fn account_status(backend: Arc<Backend>) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || {
        let platform = if cfg!(target_os = "macos") { "darwin" } else { "win32" };
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        let account = backend.engine.request("account/read", json!({"refreshToken":false}))?;
        let details = &account["account"];
        let kind = details["type"].as_str();
        let state = match kind {
            None => "signed-out",
            Some("chatgpt" | "apiKey") => "ready",
            Some(_) => "unsupported-account",
        };
        let details = if let Some(kind) = kind {
            json!({"type":kind,"email":details["email"].as_str(),"planType":details["planType"].as_str()})
        } else { Value::Null };
        Ok::<_, String>(json!({
            "engine":{"managed":true,"available":true,"source":"bundled","runtimeVersion":backend.engine.runtime.version(),"platform":platform,"arch":arch},
            "state":state,"account":details,"requiresOpenaiAuth":account["requiresOpenaiAuth"].as_bool(),
            "models":[],"preference":null,"rateLimits":[],"retainedLogins":[],"imageGeneration":"unverified",
        }))
    }).await;
    match result {
        Ok(Ok(status)) => json_response(StatusCode::OK, status),
        _ => error(StatusCode::BAD_GATEWAY, "原生账户连接失败，请重试"),
    }
}

fn asset(backend: &Backend, file: &str, content_type: &'static str) -> Response<Body> {
    match std::fs::read(backend.renderer.join(file)) {
        Ok(bytes) => response(StatusCode::OK, content_type, bytes),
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
    let mut result = Response::new(Full::new(value.into()));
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
    #[ignore = "requires the pinned Codex resources"]
    fn authenticated_workspace_routes_round_trip_an_isolated_project() {
        let resources = PathBuf::from(
            std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("pinned resources required"),
        );
        let profile = tempfile::tempdir().unwrap();
        let root = profile.path().canonicalize().unwrap();
        let app_data = crate::profile::safe_subdir(&root, "appData").unwrap();
        let renderer = crate::profile::safe_subdir(&root, "renderer").unwrap();
        std::fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
        std::fs::write(renderer.join("workbench.wasm"), []).unwrap();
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
        if let Some((id, path, bytes)) = history {
            let listed = call("GET", "/api/conversations?scan=1", &headers, "");
            assert!(listed.starts_with("HTTP/1.1 200"));
            let listed: Value =
                serde_json::from_str(listed.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(listed["threads"][0]["id"], id);
            let read = call("GET", &format!("/api/conversations/{id}"), &headers, "");
            assert!(read.starts_with("HTTP/1.1 200"));
            let read: Value = serde_json::from_str(read.split_once("\r\n\r\n").unwrap().1).unwrap();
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
            assert_eq!(std::fs::read(path).unwrap(), bytes);
        }
    }
}
