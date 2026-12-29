use super::{publishing, Backend, Body};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header::{self, HeaderMap, HeaderValue},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode, Uri,
};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    fs,
    io::{self, ErrorKind, Write},
    net::{Ipv4Addr, TcpListener as StdTcpListener},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{sync::Semaphore, time::timeout};

mod notes;

const REQUEST_LIMIT: u64 = 28 * 1024 * 1024;
const JSON_LIMIT: usize = 64 * 1024;
const RESPONSE_LIMIT: usize = 20 * 1024 * 1024;
const INVOKE_PATH: &str = "/api/local-cli/invoke";

struct BridgeHandle {
    handshake_path: PathBuf,
    pid: u32,
    port: u16,
    token: String,
}

impl Drop for BridgeHandle {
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

fn random_bridge_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|err| io::Error::other(format!("无法生成本地桥令牌：{err}")))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn ensure_private_bridge_dir(app_data: &Path) -> io::Result<PathBuf> {
    fs::create_dir_all(app_data)?;
    let bridge_dir = app_data.join("bridge");

    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
        match fs::DirBuilder::new().mode(0o700).create(&bridge_dir) {
            Ok(()) => {}
            Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err),
        }
        let meta = fs::symlink_metadata(&bridge_dir)?;
        let uid = unsafe { libc::geteuid() };
        if !meta.is_dir() || meta.file_type().is_symlink() || meta.uid() != uid {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "本地桥目录类型或归属无效",
            ));
        }
        if meta.mode() & 0o077 != 0 {
            fs::set_permissions(&bridge_dir, fs::Permissions::from_mode(0o700))?;
            let recheck = fs::symlink_metadata(&bridge_dir)?;
            if recheck.mode() & 0o077 != 0 {
                return Err(io::Error::new(
                    ErrorKind::PermissionDenied,
                    "本地桥目录权限未能锁定为仅当前用户可访问",
                ));
            }
        }
        let canonical = dunce::canonicalize(&bridge_dir)?;
        let app_canonical = dunce::canonicalize(app_data)?;
        if canonical != app_canonical.join("bridge") {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "本地桥目录指向其他位置",
            ));
        }
        Ok(canonical)
    }

    #[cfg(windows)]
    {
        match fs::create_dir(&bridge_dir) {
            Ok(()) => {}
            Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err),
        }
        let meta = fs::symlink_metadata(&bridge_dir)?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "本地桥目录类型无效",
            ));
        }
        let canonical = dunce::canonicalize(&bridge_dir)?;
        lock_windows_private_dir(&canonical)?;
        Ok(canonical)
    }
}

#[cfg(windows)]
fn lock_windows_private_dir(dir: &Path) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let whoami = Command::new("whoami")
        .args(["/user", "/fo", "csv", "/nh"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(0x0800_0000)
        .output()?;
    if !whoami.status.success() {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "无法获取当前 Windows 用户 SID",
        ));
    }
    let line = String::from_utf8_lossy(&whoami.stdout);
    let sid = line
        .trim()
        .rsplit(',')
        .next()
        .map(|s| s.trim().trim_matches('"'))
        .filter(|s| s.starts_with("S-1-") && s.bytes().all(|b| b.is_ascii_digit() || b == b'-' || b == b'S'))
        .ok_or_else(|| {
            io::Error::new(
                ErrorKind::PermissionDenied,
                "解析当前 Windows 用户 SID 失败",
            )
        })?;
    let grant_arg = format!("*{sid}:(OI)(CI)(F)");
    let status = Command::new("icacls")
        .arg(dir)
        .args(["/inheritance:r", "/grant:r", &grant_arg])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags(0x0800_0000)
        .status()?;
    if !status.success() {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "无法锁定本地桥目录的 Windows 私有访问权限",
        ));
    }
    Ok(())
}

fn write_handshake_atomic(
    bridge_dir: &Path,
    channel: &str,
    pid: u32,
    port: u16,
    token: &str,
    app_data: &Path,
) -> io::Result<PathBuf> {
    let payload = json!({
        "protocolVersion": 1,
        "channel": channel,
        "pid": pid,
        "port": port,
        "token": token,
        "appData": app_data.display().to_string(),
    });
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|err| io::Error::other(format!("本地桥握手信息编码失败：{err}")))?;
    let dest = bridge_dir.join(format!("{channel}.json"));
    let mut tmp = tempfile::NamedTempFile::new_in(bridge_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&dest).map_err(|e| e.error)?;
    Ok(dest)
}

fn verify_bridge_request(
    headers: &HeaderMap,
    expected_port: u16,
    expected_token: &str,
) -> Result<(), (StatusCode, &'static str)> {
    // 1. 强制校验 Host 精确等于 127.0.0.1:<port>
    let expected_host = format!("127.0.0.1:{expected_port}");
    let host_ok = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|h| h == expected_host);
    if !host_ok {
        return Err((StatusCode::FORBIDDEN, "本地桥请求主机头校验未通过"));
    }

    // 2. 硬拒绝任何携带 Origin 或 Sec-Fetch-* 请求头的请求（防浏览器跨站访问）
    if headers.contains_key(header::ORIGIN) {
        return Err((StatusCode::FORBIDDEN, "本地桥不接受浏览器来源请求"));
    }
    for name in headers.keys() {
        if name.as_str().to_ascii_lowercase().starts_with("sec-fetch-") {
            return Err((StatusCode::FORBIDDEN, "本地桥不接受浏览器 Fetch 头部请求"));
        }
    }

    // 3. 恒定时间校验 Authorization: Bearer <bridgeToken>
    let presented = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.strip_prefix("Bearer "));
    let authorized = presented
        .is_some_and(|token| bool::from(token.as_bytes().ct_eq(expected_token.as_bytes())));
    if !authorized {
        return Err((StatusCode::UNAUTHORIZED, "本地桥认证令牌无效"));
    }

    Ok(())
}

fn json_bridge_response(status: StatusCode, value: Value) -> Response<Body> {
    let mut res = Response::new(Full::new(Bytes::from(value.to_string())).boxed_unsync());
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    res
}

async fn handle_bridge_http<F, R>(
    req: Request<Incoming>,
    port: u16,
    token: Arc<String>,
    slots: Arc<Semaphore>,
    operation: F,
) -> Result<Response<Body>, Infallible>
where
    F: FnOnce(Command) -> R + Send + 'static,
    R: std::future::Future<Output = Result<Value, String>> + Send + 'static,
{
    if req.method() != Method::POST || req.uri().path() != INVOKE_PATH {
        return Ok(json_bridge_response(
            StatusCode::NOT_FOUND,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"未找到对应的本地桥接口"}),
        ));
    }
    if let Err((status, message)) = verify_bridge_request(req.headers(), port, &token) {
        return Ok(json_bridge_response(
            status,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":message}),
        ));
    }
    let Ok(Ok(_slot)) = timeout(Duration::from_secs(30), Arc::clone(&slots).acquire_owned()).await
    else {
        return Ok(json_bridge_response(
            StatusCode::TOO_MANY_REQUESTS,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"本地桥并发排队等待超时（30s），请稍后重试"}),
        ));
    };

    let bytes = match timeout(
        Duration::from_secs(15),
        Limited::new(req.into_body(), REQUEST_LIMIT as usize).collect(),
    )
    .await
    {
        Ok(Ok(collected)) => collected.to_bytes(),
        Ok(Err(_)) => {
            return Ok(json_bridge_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"工作台命令参数过大"}),
            ))
        }
        Err(_) => {
            return Ok(json_bridge_response(
                StatusCode::REQUEST_TIMEOUT,
                json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"读取命令请求超时"}),
            ))
        }
    };

    let request = match serde_json::from_slice::<Command>(&bytes) {
        Ok(command)
            if command.command == "upload-file"
                || bytes.len() <= JSON_LIMIT
                || matches!(
                    command.command.as_str(),
                    "validate"
                        | "preview"
                        | "save-workspace"
                        | "notes:batch"
                        | "notes:operation"
                ) && bytes.len() <= 2 * 1024 * 1024 =>
        {
            Ok(command)
        }
        Ok(_) => Err("工作台命令参数过大".to_owned()),
        Err(_) => Err("工作台命令参数无效".to_owned()),
    };
    drop(bytes);

    let result = match request {
        Ok(command) => timeout(Duration::from_secs(300), operation(command))
            .await
            .unwrap_or_else(|_| Err("工作台命令结果未确认，请沿用原编号核对".into())),
        Err(error) => Err(error),
    };

    let response = match result {
        Ok(value) => json!({"backend":"workbench","protocolVersion":1,"ok":true,"value":value}),
        Err(error) => json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":error}),
    };
    let serialized = response.to_string();
    if serialized.len() > RESPONSE_LIMIT {
        return Ok(json_bridge_response(
            StatusCode::OK,
            json!({"backend":"workbench","protocolVersion":1,"ok":false,"error":"工作台返回过大，请缩小查询范围"}),
        ));
    }
    Ok(json_bridge_response(StatusCode::OK, response))
}

fn open_bridge(app_data: &Path, channel: &str) -> io::Result<(BridgeHandle, StdTcpListener)> {
    let bridge_dir = ensure_private_bridge_dir(app_data)?;
    let listener = StdTcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let token = random_bridge_token()?;
    let pid = std::process::id();
    let handshake_path = write_handshake_atomic(&bridge_dir, channel, pid, port, &token, app_data)?;
    Ok((
        BridgeHandle {
            handshake_path,
            pid,
            port,
            token,
        },
        listener,
    ))
}

pub(super) async fn run(backend: Arc<Backend>, channel: &'static str) {
    let (handle, std_listener) = match open_bridge(&backend.engine.app_data, channel) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("工作台本地回环桥未启动，请检查数据目录权限：{err}");
            return;
        }
    };
    let listener = match tokio::net::TcpListener::from_std(std_listener) {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("工作台本地回环桥异步监听初始化失败：{err}");
            return;
        }
    };
    serve_bridge(handle, listener, backend.closing.clone(), move |request| {
        dispatch(Arc::clone(&backend), request)
    })
    .await;
}

async fn serve_bridge<F, R>(
    handle: BridgeHandle,
    listener: tokio::net::TcpListener,
    closing: Arc<std::sync::atomic::AtomicBool>,
    operation: F,
) where
    F: Fn(Command) -> R + Clone + Send + 'static,
    R: std::future::Future<Output = Result<Value, String>> + Send + 'static,
{
    let port = handle.port;
    let token = Arc::new(handle.token.clone());
    let slots = Arc::new(Semaphore::new(4));

    loop {
        if closing.load(Ordering::Acquire) {
            break;
        }
        let accept_res = timeout(Duration::from_millis(500), listener.accept()).await;
        let Ok(Ok((socket, _))) = accept_res else {
            continue;
        };
        let token = Arc::clone(&token);
        let slots = Arc::clone(&slots);
        let operation = operation.clone();
        tokio::spawn(async move {
            let _ = http1::Builder::new()
                .timer(hyper_util::rt::TokioTimer::new())
                .header_read_timeout(Duration::from_secs(10))
                .serve_connection(
                    TokioIo::new(socket),
                    service_fn(move |req| {
                        handle_bridge_http(
                            req,
                            port,
                            Arc::clone(&token),
                            Arc::clone(&slots),
                            operation.clone(),
                        )
                    }),
                )
                .await;
        });
    }
    drop(handle);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    command: String,
    project_id: Option<String>,
    input: Option<serde_json::Map<String, Value>>,
    confirmed: Option<bool>,
}

fn business_owner(
    workspace: &crate::workspace::Workspace,
    key: &str,
    requested: Option<&str>,
) -> Result<Value, String> {
    let id = workspace
        .registered_business_id(key)
        .map_err(|error| error.to_string())?
        .ok_or("工作台业务目录未登记，请先在应用中完成初始化")?;
    if requested.is_some_and(|project| project != id) {
        return Err("命令指定的项目不属于当前业务工作区".into());
    }
    let owner = workspace
        .registered_business(key, &id)
        .map_err(|error| error.to_string())?
        .ok_or("工作台业务目录已变化，请在应用中检查保存位置")?;
    Ok(json!({"id":id,"name":owner["name"].as_str().ok_or("工作台业务目录名称不可读取")?}))
}

async fn dispatch(backend: Arc<Backend>, request: Command) -> Result<Value, String> {
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let command = request.command.as_str();
    let payload = request.input.unwrap_or_default();
    let allowed: &[&str] = match command {
        "context" | "notes:context" | "status" | "workspace" | "accounts" | "publication-status" => {
            &[]
        }
        "records" => &["platform", "cursor", "limit", "status"],
        "recover-records" => &["recordIds"],
        "product-cards" => &["accountName", "keyword", "cursor", "productId"],
        "save-workspace" => &["expectedRevision", "state"],
        "preview" => &["records"],
        "confirm" => &["previewId", "approvalFingerprint"],
        "job" => &["jobId"],
        "validate" => &[
            "schedule",
            "allowPartialSchedule",
            "confirmation",
            "minBatchIntervalMinutes",
        ],
        "register-source" => &["relativePath"],
        "scan" => &["sourceIds"],
        "upload-start" => &["label"],
        "upload-complete" => &["uploadId"],
        "upload-file" => &["uploadId", "relativePath", "base64"],
        _ => notes::allowed_fields(command, &payload)
            .ok_or("当前工作台命令入口尚未支持该操作")?,
    };
    let shared_write = notes::requires_confirmation(command);
    if (command == "confirm" || command == "recover-records" || shared_write)
        != (request.confirmed == Some(true))
    {
        return Err(if shared_write {
            "保存共享制作设置须显式 --confirm"
        } else {
            "建档须显式确认，其他命令不接受确认参数"
        }
        .into());
    }
    if payload.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("命令只接受已登记的参数".into());
    }
    let key = if command.starts_with("notes:") {
        "rongjing"
    } else {
        "publishing"
    };
    let state = Arc::clone(&backend);
    let requested = request.project_id;
    let owner = tokio::task::spawn_blocking(move || {
        business_owner(&state.workspace, key, requested.as_deref())
    })
    .await
    .map_err(|_| "工作台业务目录读取失败")??;
    let actual = owner["id"].as_str().ok_or("工作台业务目录不可读取")?;
    if command.starts_with("notes:") && command != "notes:context" {
        return notes::run(backend, actual, command, payload).await;
    }
    match command {
        "recover-records" => {
            let project = actual.to_owned();
            let ids: Vec<String> =
                serde_json::from_value(payload.get("recordIds").cloned().unwrap_or_default())
                    .map_err(|_| "请选择原飞书记录编号")?;
            tokio::task::spawn_blocking(move || publishing::recover_records(&backend, &project, &ids))
                .await
                .map_err(|_| "原记录核对未完成")?
        }
        "save-workspace" => {
            let project = actual.to_owned();
            tokio::task::spawn_blocking(move || {
                publishing::save_cli_workspace(&backend, &project, Value::Object(payload))
                    .map_err(|(_, message)| message)
            })
            .await
            .map_err(|_| "排期草稿保存未确认，请查询当前版本")?
        }
        "confirm" => {
            let project = actual.to_owned();
            tokio::task::spawn_blocking(move || {
                publishing::confirm_import_command(backend, &project, Value::Object(payload))
            })
            .await
            .map_err(|_| "建档确认未取得结果，请查询原预览编号")?
        }
        "job" => {
            let project = actual.to_owned();
            let id = payload
                .get("jobId")
                .and_then(Value::as_str)
                .filter(|id| crate::conversations::is_thread_id(id))
                .ok_or("建档任务编号无效")?
                .to_owned();
            tokio::task::spawn_blocking(move || {
                publishing::import_job_command(&backend, &project, &id)
            })
            .await
            .map_err(|_| "建档任务回执不可读取")?
        }
        "preview" => {
            let project = actual.to_owned();
            tokio::task::spawn_blocking(move || {
                publishing::preview_import_command(&backend, &project, Value::Object(payload))
            })
            .await
            .map_err(|_| "建档预览未完成")?
        }
        "validate" => {
            let project = actual.to_owned();
            tokio::task::spawn_blocking(move || {
                publishing::validate_import_schedule_command(
                    &backend,
                    &project,
                    Value::Object(payload),
                )
            })
            .await
            .map_err(|_| "发布排期校验未完成")?
        }
        "register-source" | "scan" | "upload-start" | "upload-complete" => {
            let project = actual.to_owned();
            let action = match command {
                "register-source" => publishing::SourceAction::Register,
                "upload-start" => publishing::SourceAction::BeginUpload,
                "upload-complete" => publishing::SourceAction::CompleteUpload,
                _ => publishing::SourceAction::Scan,
            };
            tokio::task::spawn_blocking(move || {
                publishing::execute_source_command(&backend, &project, action, payload)
                    .map_err(|(_, message)| message)
            })
            .await
            .map_err(|_| "发布素材操作未完成")?
        }
        "upload-file" => {
            let project = actual.to_owned();
            let _slot = backend
                .source_uploads
                .try_acquire()
                .map_err(|_| "已有素材正在上传，请稍后重试")?;
            let state = Arc::clone(&backend);
            tokio::task::spawn_blocking(move || {
                let id = payload
                    .get("uploadId")
                    .and_then(Value::as_str)
                    .filter(|id| crate::conversations::is_thread_id(id))
                    .ok_or("上传会话编号无效")?;
                let path = payload
                    .get("relativePath")
                    .and_then(Value::as_str)
                    .ok_or("素材相对路径无效")?;
                let encoded = payload
                    .get("base64")
                    .and_then(Value::as_str)
                    .filter(|data| data.len() <= publishing::SOURCE_UPLOAD_LIMIT.div_ceil(3) * 4)
                    .ok_or("素材内容编码无效或超过 20 MiB")?;
                let bytes = STANDARD.decode(encoded).map_err(|_| "素材内容编码无效")?;
                publishing::receive_source_file(&state, &project, id, path, &bytes)
                    .map_err(|(_, message)| message)
            })
            .await
            .map_err(|_| "素材上传结果未确认，请沿用同一会话核对")?
        }
        "context" | "notes:context" => {
            Ok(json!({"backend":"workbench","workspace":key,"project":owner,"protocolVersion":1}))
        }
        "publication-status" => {
            let project = actual.to_owned();
            tokio::task::spawn_blocking(move || {
                publishing::legacy_publication_status(&backend, &project)
            })
            .await
            .map_err(|_| "原发布任务状态读取失败")?
        }
        "workspace" | "status" => {
            let project = actual.to_owned();
            let workspace = command == "workspace";
            tokio::task::spawn_blocking(move || {
                if workspace {
                    publishing::cli_workspace(&backend, &project)
                } else {
                    publishing::cli_status(&backend, &project)
                }
            })
            .await
            .map_err(|_| "工作台发布状态读取失败")?
        }
        "accounts" | "records" | "product-cards" => {
            let uri = query(command, actual, payload)?;
            let reply = match command {
                "accounts" => publishing::yixiaoer_accounts(backend, &uri).await,
                "product-cards" => publishing::yixiaoer_product_cards(backend, &uri).await,
                _ => publishing::feishu_records(backend, &uri).await,
            };
            decode(reply).await
        }
        _ => unreachable!(),
    }
}

fn query(
    command: &str,
    project: &str,
    fields: serde_json::Map<String, Value>,
) -> Result<Uri, String> {
    let path = if command == "product-cards" {
        "yixiaoer/product-cards"
    } else {
        command
    };
    let mut address = url::Url::parse(&format!("http://127.0.0.1/api/zhifa/{path}"))
        .map_err(|_| "工作台查询路径无效")?;
    let mut parameters = address.query_pairs_mut();
    parameters.append_pair("projectId", project);
    if command == "records"
        && !matches!(
            fields.get("platform").and_then(Value::as_str),
            Some("xiaohongshu" | "douyin")
        )
    {
        return Err("查询记录须选择小红书或抖音".into());
    }
    for (key, value) in fields {
        if key == "limit" {
            let limit = value
                .as_u64()
                .filter(|limit| (1..=80).contains(limit))
                .ok_or("每页记录数须为 1 至 80")?;
            parameters.append_pair(&key, &limit.to_string());
        } else {
            let text = value
                .as_str()
                .filter(|text| {
                    let length = if command == "product-cards" {
                        text.encode_utf16().count()
                    } else {
                        text.len()
                    };
                    length <= 2000 && !text.chars().any(char::is_control)
                })
                .ok_or("工作台查询字段格式无效")?;
            parameters.append_pair(&key, text);
        }
    }
    drop(parameters);
    format!("{}?{}", address.path(), address.query().unwrap_or_default())
        .parse()
        .map_err(|_| "工作台查询参数无效".into())
}

async fn decode(response: Response<Body>) -> Result<Value, String> {
    let (parts, body) = response.into_parts();
    let bytes = Limited::new(body, RESPONSE_LIMIT)
        .collect()
        .await
        .map_err(|_| "工作台返回过大，请缩小查询范围")?
        .to_bytes();
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| "工作台返回格式无效")?;
    if !parts.status.is_success() {
        return Err(data["error"]
            .as_str()
            .unwrap_or("工作台查询未完成")
            .to_owned());
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpStream;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn loopback_bridge_enforces_host_origin_sec_fetch_and_bearer_token() {
        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let app_data = root.join("appData");
        let (handle, std_listener) = open_bridge(&app_data, "candidate").unwrap();
        let port = handle.port;
        let token = handle.token.clone();
        let handshake_path = handle.handshake_path.clone();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::symlink_metadata(app_data.join("bridge"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let file_mode = fs::symlink_metadata(&handshake_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        let meta: Value = serde_json::from_slice(&fs::read(&handshake_path).unwrap()).unwrap();
        assert_eq!(meta["protocolVersion"], 1);
        assert_eq!(meta["channel"], "candidate");
        assert_eq!(meta["port"], port);
        assert_eq!(meta["token"], token);

        let closing = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&closing);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let listener = {
            let _guard = runtime.enter();
            tokio::net::TcpListener::from_std(std_listener).unwrap()
        };
        let worker = std::thread::spawn(move || {
            runtime.block_on(serve_bridge(handle, listener, stop_flag, |req| async move {
                if req.command == "context" {
                    Ok(json!({"project":{"id":"fixture"}}))
                } else {
                    Err("尚未支持".into())
                }
            }));
        });

        let send_raw = |host_header: &str, extra_headers: &str, body: &str| -> String {
            let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            write!(
                stream,
                "POST {INVOKE_PATH} HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra_headers}\r\n{body}",
                body.len()
            )
            .unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            response
        };

        let body = r#"{"command":"context","input":{}}"#;
        let auth = format!("Authorization: Bearer {token}\r\n");

        // 1. 合法请求
        let ok = send_raw(&format!("127.0.0.1:{port}"), &auth, body);
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        let parsed: Value = serde_json::from_str(ok.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(
            parsed,
            json!({"backend":"workbench","protocolVersion":1,"ok":true,"value":{"project":{"id":"fixture"}}})
        );

        // 2. 携带 Origin 拒绝
        let with_origin = send_raw(
            &format!("127.0.0.1:{port}"),
            &format!("{auth}Origin: http://127.0.0.1:{port}\r\n"),
            body,
        );
        assert!(with_origin.starts_with("HTTP/1.1 403"), "{with_origin}");

        // 3. 携带 Sec-Fetch-Site 拒绝
        let with_fetch = send_raw(
            &format!("127.0.0.1:{port}"),
            &format!("{auth}Sec-Fetch-Site: same-origin\r\n"),
            body,
        );
        assert!(with_fetch.starts_with("HTTP/1.1 403"), "{with_fetch}");

        // 4. 错误 Host 拒绝
        let bad_host = send_raw(&format!("localhost:{port}"), &auth, body);
        assert!(bad_host.starts_with("HTTP/1.1 403"), "{bad_host}");

        // 5. 错误 Bearer Token 拒绝
        let bad_token = send_raw(
            &format!("127.0.0.1:{port}"),
            "Authorization: Bearer wrong-token\r\n",
            body,
        );
        assert!(bad_token.starts_with("HTTP/1.1 401"), "{bad_token}");

        // 6. 未知字段拒绝
        let bad_field = send_raw(
            &format!("127.0.0.1:{port}"),
            &auth,
            r#"{"command":"context","token":"extra"}"#,
        );
        let parsed_bad: Value =
            serde_json::from_str(bad_field.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(parsed_bad["ok"], false);

        closing.store(true, Ordering::Release);
        worker.join().unwrap();
        assert!(!handshake_path.exists());
    }
}
