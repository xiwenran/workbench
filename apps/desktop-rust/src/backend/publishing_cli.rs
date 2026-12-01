use super::{publishing, Backend, Body};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use cap_std::{ambient_authority, fs::Dir};
use http_body_util::{BodyExt, Limited};
use hyper::{Response, Uri};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, ErrorKind},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::Semaphore,
    time::timeout,
};

mod notes;

const REQUEST_LIMIT: u64 = 28 * 1024 * 1024;
const JSON_LIMIT: usize = 64 * 1024;
const RESPONSE_LIMIT: usize = 20 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Identity(u64, u64);

fn identity(path: &Path, uid: u32, directory: bool) -> io::Result<Identity> {
    let meta = fs::symlink_metadata(path)?;
    let expected = if directory {
        meta.is_dir()
    } else {
        meta.file_type().is_socket()
    };
    if !expected || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "工作台命令入口类型或权限无效",
        ));
    }
    Ok(Identity(meta.dev(), meta.ino()))
}

fn private_directory(path: &Path, uid: u32) -> io::Result<Identity> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => (),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error),
    }
    let owned = identity(path, uid, true)?;
    if dunce::canonicalize(path)? != path {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "工作台命令目录指向其他位置",
        ));
    }
    Ok(owned)
}

fn retire(path: &Path, uid: u32, root: Identity, expected: Identity) -> io::Result<()> {
    use crate::file_identity::{identify, rename_relative_noclobber_to};
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("工作台命令目录无效"))?;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::other("工作台命令名称无效"))?;
    let anchored = Dir::open_ambient_dir(parent, ambient_authority())?;
    let opened = identify(&anchored.try_clone()?.into_std_file())?;
    if Identity(opened.device, opened.inode) != root
        || identity(parent, uid, true)? != root
        || identity(path, uid, false)? != expected
    {
        return Err(io::Error::other("工作台命令入口已变化"));
    }
    let slot = format!(".retired-{}", uuid::Uuid::new_v4().simple());
    rename_relative_noclobber_to(&anchored, &anchored, name, slot.as_ref())?;
    if identity(parent, uid, true).ok() != Some(root)
        || identity(&parent.join(&slot), uid, false).ok() != Some(expected)
    {
        rename_relative_noclobber_to(&anchored, &anchored, slot.as_ref(), name)?;
        return Err(io::Error::other("工作台命令入口已变化"));
    }
    anchored.remove_file(slot)
}

struct Endpoint {
    uid: u32,
    directory: PathBuf,
    root: Identity,
    instance: PathBuf,
    public: PathBuf,
    socket: Identity,
}

impl Endpoint {
    fn verify_directory(&self) -> io::Result<()> {
        if identity(&self.directory, self.uid, true)? != self.root {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "工作台命令目录已变化",
            ));
        }
        Ok(())
    }

    async fn open(directory: PathBuf, name: &str) -> io::Result<(Self, UnixListener)> {
        let uid = unsafe { libc::geteuid() };
        let root = private_directory(&directory, uid)?;
        let public = directory.join(name);
        match identity(&public, uid, false) {
            Ok(previous) => {
                match timeout(Duration::from_millis(1500), UnixStream::connect(&public)).await {
                    Ok(Err(error))
                        if matches!(
                            error.kind(),
                            ErrorKind::ConnectionRefused | ErrorKind::NotFound
                        ) =>
                    {
                        ()
                    }
                    _ => {
                        return Err(io::Error::new(
                            ErrorKind::AddrInUse,
                            "原工作台命令入口正在使用或未能核对",
                        ))
                    }
                }
                retire(&public, uid, root, previous)?;
            }
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }

        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let instance = directory.join(format!(".rust-{}", &nonce[..10]));
        let listener = UnixListener::bind(&instance)?;
        // The directory is already private. The socket itself is made private before publication.
        fs::set_permissions(&instance, fs::Permissions::from_mode(0o600))?;
        let socket = identity(&instance, uid, false)?;
        let endpoint = Self {
            uid,
            directory,
            root,
            instance,
            public,
            socket,
        };
        endpoint.verify_directory()?;
        fs::hard_link(&endpoint.instance, &endpoint.public)?;
        if identity(&endpoint.public, uid, false)? != socket {
            return Err(io::Error::new(
                ErrorKind::AddrInUse,
                "工作台命令入口未确认发布",
            ));
        }
        Ok((endpoint, listener))
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        if self.verify_directory().is_err() {
            return;
        }
        for path in [&self.public, &self.instance] {
            if identity(path, self.uid, false).ok() == Some(self.socket) {
                let _ = retire(path, self.uid, self.root, self.socket);
            }
        }
    }
}

pub(super) async fn run(backend: Arc<Backend>, channel: &'static str) {
    let open = async {
        let uid = unsafe { libc::geteuid() };
        let dir = dunce::canonicalize("/tmp")?.join(format!("workbench-publish-{uid}"));
        Endpoint::open(dir, &format!("{channel}.sock")).await
    };
    let Ok((endpoint, listener)) = open.await else {
        eprintln!("工作台命令入口未启动，请检查对应通道是否已在使用");
        return;
    };
    serve(&endpoint, &listener, move |request| {
        dispatch(Arc::clone(&backend), request)
    })
    .await;
}

async fn serve<F, R>(endpoint: &Endpoint, listener: &UnixListener, operation: F)
where
    F: Fn(Command) -> R + Clone + Send + 'static,
    R: std::future::Future<Output = Result<Value, String>> + Send + 'static,
{
    let slots = Arc::new(Semaphore::new(4));
    while let Ok((socket, _)) = listener.accept().await {
        if endpoint.verify_directory().is_err()
            || identity(&endpoint.public, endpoint.uid, false).ok() != Some(endpoint.socket)
        {
            break;
        }
        if socket
            .peer_cred()
            .ok()
            .is_none_or(|peer| peer.uid() != endpoint.uid)
        {
            continue;
        }
        let Ok(slot) = Arc::clone(&slots).try_acquire_owned() else {
            continue;
        };
        let operation = operation.clone();
        tokio::spawn(async move {
            let _slot = slot;
            connection(socket, operation).await;
        });
    }
}

async fn connection<F, R>(mut socket: UnixStream, operation: F)
where
    F: FnOnce(Command) -> R,
    R: std::future::Future<Output = Result<Value, String>>,
{
    let mut bytes = Vec::new();
    if !matches!(
        timeout(
            Duration::from_secs(15),
            (&mut socket)
                .take(REQUEST_LIMIT + 1)
                .read_to_end(&mut bytes)
        )
        .await,
        Ok(Ok(_))
    ) {
        return;
    }
    let request = if bytes.len() as u64 > REQUEST_LIMIT {
        Err("工作台命令参数过大".into())
    } else {
        match serde_json::from_slice::<Command>(&bytes) {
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
            Ok(_) => Err("工作台命令参数过大".into()),
            Err(_) => Err("工作台命令参数无效".into()),
        }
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
    if let Ok(reply) = serde_json::to_vec(&response) {
        let overflow = r#"{"backend":"workbench","protocolVersion":1,"ok":false,"error":"工作台返回过大，请缩小查询范围"}"#;
        let payload = if reply.len() > RESPONSE_LIMIT {
            overflow.as_bytes()
        } else {
            &reply
        };
        let _ = timeout(Duration::from_secs(15), socket.write_all(payload)).await;
    }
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
        "context" | "notes:context" | "status" | "workspace" | "accounts" | "publication-status" => &[],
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
        _ => notes::allowed_fields(command, &payload).ok_or("当前工作台命令入口尚未支持该操作")?,
    };
    let shared_write = notes::requires_confirmation(command);
    if (command == "confirm" || command == "recover-records" || shared_write) != (request.confirmed == Some(true)) {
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
            let ids: Vec<String> = serde_json::from_value(payload.get("recordIds").cloned().unwrap_or_default())
                .map_err(|_| "请选择原飞书记录编号")?;
            tokio::task::spawn_blocking(move || publishing::recover_records(&backend, &project, &ids))
                .await.map_err(|_| "原记录核对未完成")?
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
            tokio::task::spawn_blocking(move || publishing::legacy_publication_status(&backend, &project))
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
    let mut address = tauri::Url::parse(&format!("http://127.0.0.1/api/zhifa/{path}"))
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
#[test]
fn publishing_cli_preserves_the_private_socket_and_protocol() {
    let fixture = tempfile::tempdir_in("/private/tmp").unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let workspace = crate::workspace::Workspace::new(root.join("app"), root.join("projects"));
    assert!(business_owner(&workspace, "publishing", Some("wrong-project")).is_err());
    assert!(!root.join("app").exists() && !root.join("projects").exists());
    let directory = root.join("cli");
    let path = directory.join("candidate.sock");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let (endpoint, listener) = Endpoint::open(directory.clone(), "candidate.sock").await.unwrap();
        assert_eq!(fs::symlink_metadata(&directory).unwrap().mode() & 0o777, 0o700);
        assert_eq!(fs::symlink_metadata(&path).unwrap().mode() & 0o777, 0o600);
        let original = endpoint.socket;
        let worker = tokio::spawn(async move {
            serve(&endpoint, &listener, |request| async move {
                if request.command == "context" { Ok(json!({"project":{"id":"fixture"}})) }
                else { Err("尚未支持".into()) }
            }).await
        });
        assert!(Endpoint::open(directory.clone(), "candidate.sock").await.is_err());
        assert_eq!(identity(&path, unsafe { libc::geteuid() }, false).unwrap(), original);
        let request = |body: &'static [u8]| {
            let path = path.clone();
            async move {
                let mut socket = UnixStream::connect(path).await.unwrap();
                socket.write_all(body).await.unwrap();
                socket.shutdown().await.unwrap();
                let mut text = Vec::new();
                socket.read_to_end(&mut text).await.unwrap();
                serde_json::from_slice::<Value>(&text).unwrap()
            }
        };
        let read = request(br#"{"command":"context","input":{}}"#).await;
        assert_eq!(read, json!({"backend":"workbench","protocolVersion":1,"ok":true,"value":{"project":{"id":"fixture"}}}));
        assert_eq!(request(br#"{"command":"context","token":"fixture"}"#).await["ok"], false);
        worker.abort();
        let _ = worker.await;
        assert!(!path.exists());
        let stale = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        drop(stale);
        let recovered = Endpoint::open(directory, "candidate.sock").await.unwrap();
        drop(recovered);
        assert!(!path.exists());
    });
}
