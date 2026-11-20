use super::{json_response, Backend, Body};
use crate::{
    file_identity::identify,
    workspace::{read_scoped_bytes, write_record_checked_with_limit, Workspace},
};
use cap_std::{ambient_authority, fs::Dir};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

#[path = "github_backup_read.rs"]
mod backup;
#[path = "github_backup_preview.rs"]
mod backup_preview;
#[path = "github_backup_upload.rs"]
mod backup_upload;

const MAPPING_FILE: &str = "github-mappings.json";
const MAX_MAPPINGS: u64 = 64 * 1024 * 1024;
const MAX_OUTPUT: u64 = 512 * 1024;
const PROJECTION: &str = r#"map({id, name, fullName: .full_name, description, visibility: (if .private then "private" else "public" end)})"#;

#[derive(Default)]
pub(super) struct State {
    repositories: HashMap<u32, HashMap<u64, String>>,
    backup: backup_upload::Approvals,
}

pub(super) enum Action {
    Status,
    Repositories,
    Mappings,
    SaveMapping,
    BackupReceipts,
    BackupSnapshots,
    BackupPreview,
    BackupReconcile,
    BackupRestorePreview,
}

pub(super) fn route(method: &Method, path: &str) -> Option<Action> {
    match (method, path) {
        (&Method::GET, "/api/github/status") => Some(Action::Status),
        (&Method::GET, "/api/github/repositories") => Some(Action::Repositories),
        (&Method::GET, "/api/github/mappings") => Some(Action::Mappings),
        (&Method::PUT, "/api/github/mappings") => Some(Action::SaveMapping),
        (&Method::GET, "/api/github/backup/receipts") => Some(Action::BackupReceipts),
        (&Method::POST, "/api/github/backup/snapshots") => Some(Action::BackupSnapshots),
        (&Method::POST, "/api/github/backup/preview") => Some(Action::BackupPreview),
        (&Method::POST, "/api/github/backup/reconcile") => Some(Action::BackupReconcile),
        (&Method::POST, "/api/github/backup/restore-preview") => Some(Action::BackupRestorePreview),
        _ => None,
    }
}

#[derive(Debug)]
struct Failure(StatusCode, &'static str, &'static str);
type Result<T> = std::result::Result<T, Failure>;
const INVALID_PAGE: Failure = Failure(
    StatusCode::BAD_REQUEST,
    "INVALID_PAGE",
    "仓库页码须为 1 到 100",
);
const INVALID_MAPPING: Failure = Failure(
    StatusCode::BAD_REQUEST,
    "INVALID_MAPPING",
    "项目或仓库关联参数无效",
);
const STALE_MAPPING: Failure = Failure(
    StatusCode::CONFLICT,
    "MAPPING_CHANGED",
    "项目关联已变化，请刷新后重新确认",
);
const STORAGE: Failure = Failure(
    StatusCode::INTERNAL_SERVER_ERROR,
    "GITHUB_STORAGE_ERROR",
    "GitHub 本地关联暂不可用",
);
const UNAVAILABLE: Failure = Failure(
    StatusCode::SERVICE_UNAVAILABLE,
    "CLI_UNAVAILABLE",
    "GitHub 工具版本无法识别",
);
const MISSING: Failure = Failure(
    StatusCode::SERVICE_UNAVAILABLE,
    "CLI_NOT_FOUND",
    "未找到 GitHub 命令行工具",
);
const NETWORK: Failure = Failure(
    StatusCode::BAD_GATEWAY,
    "GITHUB_NETWORK_ERROR",
    "GitHub 仓库请求失败或超时，请检查网络",
);
const INVALID_RESPONSE: Failure = Failure(
    StatusCode::BAD_GATEWAY,
    "GITHUB_INVALID_RESPONSE",
    "GitHub 返回了无法识别的仓库数据",
);

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    request: Request<Incoming>,
) -> Response<Body> {
    let uri = request.uri().clone();
    let backup_input = matches!(action, Action::BackupSnapshots | Action::BackupPreview | Action::BackupReconcile | Action::BackupRestorePreview);
    let input = if matches!(action, Action::SaveMapping) || backup_input {
        let body = match Limited::new(request.into_body(), 16 * 1024).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => {
                return reply(Err(if backup_input {
                    backup::INVALID
                } else {
                    INVALID_MAPPING
                }))
            }
        };
        match serde_json::from_slice(&body) {
            Ok(value) => value,
            Err(_) => {
                return reply(Err(if backup_input {
                    backup::INVALID
                } else {
                    INVALID_MAPPING
                }))
            }
        }
    } else {
        Value::Null
    };
    let result = tokio::task::spawn_blocking(move || {
        let app_data = &backend.engine.app_data;
        match action {
            Action::Status if uri.query().is_none() => status(|args| run(app_data, args)),
            Action::Repositories => {
                let page = requested_page(&uri)?;
                backend
                    .github
                    .lock()
                    .map_err(|_| STORAGE)?
                    .repositories(page, |args| run(app_data, args))
            }
            Action::Mappings if uri.query().is_none() => mappings(app_data, &backend.workspace),
            Action::BackupReceipts if uri.query().is_none() => {
                let lock = backend.github.lock().map_err(|_| STORAGE)?;
                let active = lock.backup.active.clone();
                drop(lock);
                backup::receipts(app_data, active.as_deref())
            }
            Action::BackupSnapshots if uri.query().is_none() => {
                backup::snapshots(app_data, &backend.workspace, &input, |args| {
                    run(app_data, args)
                })
            }
            Action::BackupPreview if uri.query().is_none() => {
                let preview = backup_preview::preview(app_data, &backend.workspace, &input, |args| {
                    run(app_data, args)
                })?;
                let response = preview.response.clone();
                backend.github.lock().map_err(|_| STORAGE)?.backup.remember(preview)?;
                Ok(response)
            }
            Action::BackupReconcile if uri.query().is_none() => {
                let active = backend.github.lock().map_err(|_| STORAGE)?.backup.active.clone();
                backup_upload::reconcile(app_data, &backend.workspace, &input, active.as_deref(), |args| {
                    run_backup(app_data, args, None, backup_upload::READBACK_LIMIT)
                })
            }
            Action::BackupRestorePreview if uri.query().is_none() => {
                let plan = backup_upload::restoration::preview(app_data, &backend.workspace, &input, |args| {
                    run_backup(app_data, args, None, backup_upload::READBACK_LIMIT)
                })?;
                let response = plan.response();
                backend.github.lock().map_err(|_| STORAGE)?.backup.restores.remember(plan);
                Ok(response)
            }
            Action::SaveMapping if uri.query().is_none() => backend
                .github
                .lock()
                .map_err(|_| STORAGE)?
                .save(app_data, &backend.workspace, &input, |args| {
                    run(app_data, args)
                }),
            _ => Err(INVALID_MAPPING),
        }
    })
    .await;
    reply(result.unwrap_or(Err(STORAGE)))
}

pub(super) fn native_backup_action(
    backend: Arc<Backend>,
    id: String,
    confirmation: String,
) -> std::result::Result<(String, impl std::future::Future<Output = std::result::Result<Value, String>> + Send + 'static), String> {
    let description = backend.github.lock().map_err(|_| STORAGE.2.to_owned())?
        .backup.describe(&id, &confirmation).map_err(|error| error.2.to_owned())?;
    Ok((description, async move {
        backup_upload::start(backend, id, confirmation).await.map_err(|error| error.2.to_owned())
    }))
}

pub(super) fn native_restore_action(
    backend: Arc<Backend>,
    id: String,
) -> std::result::Result<(String, impl std::future::Future<Output = std::result::Result<Value, String>> + Send + 'static), String> {
    let state = backend.github.lock().map_err(|_| STORAGE.2.to_owned())?;
    let description = state.backup.restores.describe(&id, state.backup.active.is_some()).map_err(|error| error.2.to_owned())?;
    drop(state);
    Ok((description, async move {
        backup_upload::restoration::start(backend, id).await.map_err(|error| error.2.to_owned())
    }))
}

fn reply(result: Result<Value>) -> Response<Body> {
    let mut response = match result {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(Failure(status, code, message)) => {
            json_response(status, json!({"error":message,"code":code}))
        }
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

fn requested_page(uri: &Uri) -> Result<u32> {
    let Some(query) = uri.query().filter(|query| !query.is_empty()) else {
        return Ok(1);
    };
    let url = tauri::Url::parse(&format!("http://localhost/?{query}")).map_err(|_| INVALID_PAGE)?;
    let mut fields = url.query_pairs();
    let (key, value) = fields.next().ok_or(INVALID_PAGE)?;
    if key != "page"
        || fields.next().is_some()
        || value.starts_with('0')
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(INVALID_PAGE);
    }
    value
        .parse()
        .ok()
        .filter(|page| (1..=100).contains(page))
        .ok_or(INVALID_PAGE)
}

fn status(invoke: impl FnOnce(&[&str]) -> Result<Output>) -> Result<Value> {
    let output = match invoke(&["--version"]) {
        Ok(output) => output,
        Err(Failure(_, "CLI_NOT_FOUND", _)) => {
            return Ok(json!({"available":false,"version":null,"authentication":"unknown"}))
        }
        Err(error) => return Err(error),
    };
    let line = String::from_utf8_lossy(&output.stdout);
    let version = line
        .strip_prefix("gh version ")
        .and_then(|line| line.split_whitespace().next())
        .and_then(|version| {
            let end = version
                .find(|ch: char| !ch.is_ascii_digit() && ch != '.')
                .unwrap_or(version.len());
            let version = &version[..end];
            (version.split('.').count() == 3 && version.split('.').all(|part| !part.is_empty()))
                .then_some(version)
        })
        .filter(|_| output.success)
        .ok_or(UNAVAILABLE)?;
    Ok(json!({"available":true,"version":version,"authentication":"unknown"}))
}

impl State {
    fn repositories(
        &mut self,
        page: u32,
        invoke: impl FnOnce(&[&str]) -> Result<Output>,
    ) -> Result<Value> {
        if page == 1 {
            self.repositories.clear();
        }
        self.repositories.remove(&page);
        let endpoint = format!("user/repos?per_page=30&page={page}&sort=updated");
        let output = invoke(&[
            "api",
            "--hostname",
            "github.com",
            "--method",
            "GET",
            &endpoint,
            "--jq",
            PROJECTION,
        ])?;
        if !output.success {
            let diagnostic = format!(
                "{}\n{}",
                String::from_utf8_lossy(&output.stderr),
                String::from_utf8_lossy(&output.stdout)
            )
            .to_ascii_lowercase();
            if ["http 401", "authentication", "gh auth login", "not logged"]
                .iter()
                .any(|value| diagnostic.contains(value))
            {
                return Err(Failure(
                    StatusCode::FORBIDDEN,
                    "AUTH_REQUIRED",
                    "请在本机登录 GitHub 后重试",
                ));
            }
            if ["http 403", "http 404", "forbidden", "permission"]
                .iter()
                .any(|value| diagnostic.contains(value))
            {
                return Err(Failure(
                    StatusCode::FORBIDDEN,
                    "PERMISSION_DENIED",
                    "GitHub 权限不足，无法读取仓库列表",
                ));
            }
            return Err(NETWORK);
        }
        let rows: Vec<Value> =
            serde_json::from_slice(&output.stdout).map_err(|_| INVALID_RESPONSE)?;
        if rows.len() > 30 {
            return Err(INVALID_RESPONSE);
        }
        let mut seen = HashSet::new();
        let repositories = rows
            .iter()
            .map(|row| {
                let id = positive_id(&row["id"])
                    .filter(|id| seen.insert(*id))
                    .ok_or(INVALID_RESPONSE)?;
                let full = full_name(&row["fullName"]).ok_or(INVALID_RESPONSE)?;
                let name = full.split_once('/').ok_or(INVALID_RESPONSE)?.1;
                if row["name"] != name
                    || !row.get("description").is_some_and(|value| {
                        value.is_null()
                            || value.as_str().is_some_and(|description| {
                                description.encode_utf16().count() <= 4096
                            })
                    })
                    || !matches!(row["visibility"].as_str(), Some("public" | "private"))
                {
                    return Err(INVALID_RESPONSE);
                }
                Ok(
                    json!({"id":id,"name":name,"fullName":full,"description":row["description"],
                "visibility":row["visibility"],"url":format!("https://github.com/{full}")}),
                )
            })
            .collect::<Result<Vec<_>>>()?;
        self.repositories.insert(
            page,
            repositories
                .iter()
                .filter_map(|row| {
                    Some((
                        positive_id(&row["id"])?,
                        full_name(&row["fullName"])?.to_owned(),
                    ))
                })
                .collect(),
        );
        let next = (repositories.len() == 30 && page < 100).then_some(page + 1);
        Ok(json!({"repositories":repositories,"page":page,"nextPage":next}))
    }

    fn save(
        &self,
        app: &Path,
        workspace: &Workspace,
        input: &Value,
        invoke: impl FnOnce(&[&str]) -> Result<Output>,
    ) -> Result<Value> {
        if !input.as_object().is_some_and(|fields| {
            (3..=4).contains(&fields.len())
                && fields.keys().all(|key| {
                    matches!(
                        key.as_str(),
                        "localProjectId" | "repositoryId" | "fullName" | "expectedMapping"
                    )
                })
        }) {
            return Err(INVALID_MAPPING);
        }
        let project = input["localProjectId"].as_str().ok_or(INVALID_MAPPING)?;
        let repo = positive_id(&input["repositoryId"]).ok_or(INVALID_MAPPING)?;
        let full = full_name(&input["fullName"]).ok_or(INVALID_MAPPING)?;
        if !self
            .repositories
            .values()
            .any(|page| page.get(&repo).map(String::as_str) == Some(full))
        {
            return Err(INVALID_MAPPING);
        }
        let projects = local_projects(workspace)?;
        let current = || {
            if !local_projects(workspace)?
                .iter()
                .any(|row| row["id"] == project)
            {
                return Err(Failure(
                    StatusCode::BAD_REQUEST,
                    "UNREGISTERED_PROJECT",
                    "本地项目尚未登记或已移除",
                ));
            }
            Ok(())
        };
        current()?;
        let root = app_directory(app)?;
        let identity = root
            .try_clone()
            .and_then(|dir| identify(&dir.into_std_file()))
            .map_err(|_| STORAGE)?;
        let (previous, mut mappings) = read_mappings(&root)?;
        let previous_row = mappings.iter().find(|row| row["localProjectId"] == project);
        let same =
            previous_row.is_some_and(|row| row["repositoryId"] == repo && row["fullName"] == full);
        match input.get("expectedMapping") {
            Some(value) if previous_row.unwrap_or(&Value::Null) != value => {
                return Err(STALE_MAPPING)
            }
            None if previous_row.is_some() && !same => return Err(STALE_MAPPING),
            _ => (),
        }
        let endpoint = format!("repos/{full}");
        let output = invoke(&[
            "api",
            "--hostname",
            "github.com",
            "--method",
            "GET",
            &endpoint,
            "--jq",
            "{id,fullName:.full_name}",
        ])?;
        if !output.success {
            return Err(Failure(
                StatusCode::FORBIDDEN,
                "PERMISSION_DENIED",
                "当前 GitHub 连接无法确认该仓库，请重新读取列表",
            ));
        }
        let verified: Value =
            serde_json::from_slice(&output.stdout).map_err(|_| INVALID_RESPONSE)?;
        if positive_id(&verified["id"]) != Some(repo)
            || full_name(&verified["fullName"]) != Some(full)
        {
            return Err(INVALID_MAPPING);
        }
        if same {
            return Ok(json!({"mappings":mappings,"localProjects":projects}));
        }
        let now = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .map_err(|_| STORAGE)?;
        let mapping = json!({"localProjectId":project,"repositoryId":repo,"fullName":full,
            "url":format!("https://github.com/{full}"),"updatedAt":now});
        if let Some(saved) = mappings
            .iter_mut()
            .find(|row| row["localProjectId"] == project)
        {
            *saved = mapping;
        } else {
            if mappings.len() >= 10_000 {
                return Err(INVALID_MAPPING);
            }
            mappings.push(mapping);
        }
        let bytes = serde_json::to_vec_pretty(&mappings).map_err(|_| STORAGE)?;
        if bytes.len() as u64 > MAX_MAPPINGS {
            return Err(STORAGE);
        }
        write_record_checked_with_limit(
            &root,
            MAPPING_FILE,
            &bytes,
            previous.as_deref(),
            MAX_MAPPINGS,
            || {
                current().map_err(|_| io::Error::other("项目登记已变化"))?;
                let reopened =
                    app_directory(app).map_err(|_| io::Error::other("本地数据目录已变化"))?;
                let actual = identify(&reopened.into_std_file())?;
                if (actual.device, actual.inode) != (identity.device, identity.inode) {
                    return Err(io::Error::other("本地数据目录已变化"));
                }
                Ok(())
            },
        )
        .map_err(|error| {
            if error.kind() == io::ErrorKind::WouldBlock {
                STALE_MAPPING
            } else {
                STORAGE
            }
        })?;
        Ok(json!({"mappings":mappings,"localProjects":projects}))
    }
}

fn positive_id(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|id| (1..=9_007_199_254_740_991).contains(id))
}

fn full_name(value: &Value) -> Option<&str> {
    let full = value.as_str()?;
    let (owner, name) = full.split_once('/')?;
    let valid = (1..=39).contains(&owner.len())
        && owner.as_bytes()[0].is_ascii_alphanumeric()
        && owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && (1..=100).contains(&name.len())
        && !matches!(name, "." | "..")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'));
    valid.then_some(full)
}

fn local_projects(workspace: &Workspace) -> Result<Vec<Value>> {
    let projects = workspace.projects().map_err(|_| STORAGE)?;
    let dirs = workspace.directories().map_err(|_| STORAGE)?;
    let rows = projects.iter().filter(|row| row["status"] != "missing").filter_map(|row| {
        let id = row["id"].as_str()?;
        Some(json!({"id":format!("content:{id}"),"name":row["name"],"path":row["path"],"kind":"content"}))
    });
    let directories = dirs["directories"].as_array().ok_or(STORAGE)?.iter()
        .filter(|row| row["status"] == "available").filter_map(|row| {
            let cwd = row["cwd"].as_str()?;
            Some(json!({"id":format!("directory:{cwd}"),"name":row["name"],"path":cwd,"kind":"directory"}))
        });
    Ok(rows.chain(directories).collect())
}

fn app_directory(path: &Path) -> Result<Dir> {
    if dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return Err(STORAGE);
    }
    Dir::open_ambient_dir(path, ambient_authority()).map_err(|_| STORAGE)
}

fn mappings(app: &Path, workspace: &Workspace) -> Result<Value> {
    let (_, rows) = read_mappings(&app_directory(app)?)?;
    Ok(json!({"mappings":rows,"localProjects":local_projects(workspace)?}))
}

fn read_mappings(dir: &Dir) -> Result<(Option<Vec<u8>>, Vec<Value>)> {
    let bytes = read_scoped_bytes(dir, MAPPING_FILE, MAX_MAPPINGS).map_err(|_| STORAGE)?;
    let Some(contents) = &bytes else {
        return Ok((None, Vec::new()));
    };
    let rows: Vec<Value> = serde_json::from_slice(contents).map_err(|_| STORAGE)?;
    if rows.len() > 10_000 {
        return Err(STORAGE);
    }
    let mut seen = HashSet::new();
    let rows = rows.iter().map(|row| {
        let project = row["localProjectId"].as_str().filter(|id| seen.insert(*id)).ok_or(STORAGE)?;
        let repo = positive_id(&row["repositoryId"]).ok_or(STORAGE)?;
        let full = full_name(&row["fullName"]).ok_or(STORAGE)?;
        let url = format!("https://github.com/{full}");
        let updated = row["updatedAt"].as_str()
            .filter(|date| OffsetDateTime::parse(date, &Rfc3339).is_ok()).ok_or(STORAGE)?;
        if row["url"] != url { return Err(STORAGE); }
        Ok(json!({"localProjectId":project,"repositoryId":repo,"fullName":full,"url":url,"updatedAt":updated}))
    }).collect::<Result<_>>()?;
    Ok((bytes, rows))
}

struct Output {
    success: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

pub(super) fn executable() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    candidates.extend(["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].map(PathBuf::from));
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86};
        for id in [&FOLDERID_ProgramFiles, &FOLDERID_ProgramFilesX86] {
            if let Ok(root) = crate::profile::windows_known_folder(id) {
                candidates.push(root.join("GitHub CLI/gh.exe"));
            }
        }
    }
    candidates
        .into_iter()
        .filter(|path| path.is_absolute())
        .find_map(|path| {
            let actual = dunce::canonicalize(&path).ok()?;
            #[cfg(target_os = "macos")]
            if actual != path
                && ![
                    Path::new("/opt/homebrew/Cellar/gh"),
                    Path::new("/usr/local/Cellar/gh"),
                ]
                .iter()
                .any(|root| actual.starts_with(root) && actual.ends_with("bin/gh"))
            {
                return None;
            }
            #[cfg(windows)]
            if !actual
                .to_string_lossy()
                .eq_ignore_ascii_case(&path.to_string_lossy())
            {
                return None;
            }
            let info = actual.metadata().ok()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if info.permissions().mode() & 0o111 == 0 {
                    return None;
                }
            }
            info.is_file().then_some(actual)
        })
}

fn run(app: &Path, args: &[&str]) -> Result<Output> {
    run_command(app, args, Stdio::null(), MAX_OUTPUT, Duration::from_secs(20))
}

fn run_backup(app: &Path, args: &[&str], data: Option<&Value>, limit: u64) -> Result<Output> {
    let stdin = if let Some(data) = data {
        let mut file = tempfile::tempfile().map_err(|_| NETWORK)?;
        serde_json::to_writer(&mut file, data).map_err(|_| NETWORK)?;
        file.flush().map_err(|_| NETWORK)?;
        file.seek(SeekFrom::Start(0)).map_err(|_| NETWORK)?;
        Stdio::from(file)
    } else {
        Stdio::null()
    };
    run_command(app, args, stdin, limit, Duration::from_secs(120))
}

fn run_command(app: &Path, args: &[&str], stdin: Stdio, limit: u64, timeout: Duration) -> Result<Output> {
    let executable = executable().ok_or(MISSING)?;
    let mut stdout = tempfile::tempfile().map_err(|_| NETWORK)?;
    let mut stderr = tempfile::tempfile().map_err(|_| NETWORK)?;
    let mut command = Command::new(executable);
    command.env_clear();
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "GH_CONFIG_DIR",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "ALL_PROXY",
        "https_proxy",
        "http_proxy",
        "no_proxy",
        "all_proxy",
    ] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    #[cfg(target_os = "macos")]
    command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::UI::Shell::FOLDERID_System;
        let system = crate::profile::windows_known_folder(&FOLDERID_System).map_err(|_| NETWORK)?;
        command.env("PATH", system);
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .args(args)
        .current_dir(app)
        .stdin(stdin)
        .env("GH_HOST", "github.com")
        .env("GH_DEBUG", "")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_PAGER", "cat")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .stdout(stdout.try_clone().map_err(|_| NETWORK)?)
        .stderr(stderr.try_clone().map_err(|_| NETWORK)?)
        .spawn()
        .map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                MISSING
            } else {
                NETWORK
            }
        })?;
    let expires = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(exit)) => {
                return Ok(Output {
                    success: exit.success(),
                    stdout: bounded_output(&mut stdout, limit)?,
                    stderr: bounded_output(&mut stderr, MAX_OUTPUT)?,
                })
            }
            Ok(None)
                if Instant::now() < expires
                    && stdout.metadata().is_ok_and(|meta| meta.len() <= limit)
                    && stderr.metadata().is_ok_and(|meta| meta.len() <= MAX_OUTPUT) =>
            {
                std::thread::sleep(Duration::from_millis(35));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(NETWORK);
            }
        }
    }
}

fn bounded_output(file: &mut fs::File, limit: u64) -> Result<Vec<u8>> {
    file.seek(SeekFrom::Start(0)).map_err(|_| NETWORK)?;
    let mut output = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut output)
        .map_err(|_| NETWORK)?;
    if output.len() as u64 > limit {
        return Err(NETWORK);
    }
    Ok(output)
}

#[test]
fn github_reads_repository_metadata_and_saves_only_registered_local_mappings() {
    let fixture = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(fixture.path()).unwrap();
    let app = base.join("profile");
    let projects = base.join("projects");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&projects).unwrap();
    let workspace = Workspace::new(app.clone(), projects);
    let project = workspace
        .create_project(&json!({"name":"项目样本"}))
        .unwrap();
    let local = format!("content:{}", project["project"]["id"].as_str().unwrap());
    let old = json!({"localProjectId":"content:prior","repositoryId":3,"fullName":"sample/previous",
        "url":"https://github.com/sample/previous","updatedAt":"2026-11-18T10:00:00.000Z"});
    fs::write(app.join(MAPPING_FILE), json!([old]).to_string()).unwrap();
    assert_eq!(
        mappings(&app, &workspace).unwrap()["mappings"],
        json!([old])
    );
    let status = status(|args| {
        assert_eq!(args, ["--version"]);
        Ok(Output {
            success: true,
            stdout: b"gh version 2.71.0".to_vec(),
            stderr: Vec::new(),
        })
    })
    .unwrap();
    assert_eq!(
        status,
        json!({"available":true,"version":"2.71.0","authentication":"unknown"})
    );

    let mut service = State::default();
    let mut request = json!({"localProjectId":local,"repositoryId":7,"fullName":"sample/course"});
    let verify = |args: &[&str]| {
        assert_eq!(
            &args[..5],
            ["api", "--hostname", "github.com", "--method", "GET"]
        );
        let repository = match args[5] {
            "repos/sample/course" => json!({"id":7,"fullName":"sample/course"}),
            "repos/sample/new-course" => json!({"id":8,"fullName":"sample/new-course"}),
            _ => panic!("unexpected repository"),
        };
        Ok(Output {
            success: true,
            stdout: repository.to_string().into_bytes(),
            stderr: Vec::new(),
        })
    };
    assert!(service
        .save(&app, &workspace, &request, |_| panic!("unexpected lookup"))
        .is_err());
    let rows = service
        .repositories(1, |args| {
            assert_eq!(
                args[..6],
                [
                    "api",
                    "--hostname",
                    "github.com",
                    "--method",
                    "GET",
                    "user/repos?per_page=30&page=1&sort=updated"
                ]
            );
            Ok(Output {
                success: true,
                stdout: json!([{"id":7,"name":"course","fullName":"sample/course",
            "description":null,"visibility":"private","unrelated":"private fixture input"},
            {"id":8,"name":"new-course","fullName":"sample/new-course","description":null,"visibility":"private"}])
                .to_string()
                .into_bytes(),
                stderr: Vec::new(),
            })
        })
        .unwrap();
    assert_eq!(
        rows["repositories"][0]["url"],
        "https://github.com/sample/course"
    );
    assert!(rows["repositories"][0].get("unrelated").is_none());
    assert!(rows["nextPage"].is_null());
    request["localProjectId"] = "content:unregistered".into();
    assert_eq!(
        service
            .save(&app, &workspace, &request, verify)
            .unwrap_err()
            .1,
        "UNREGISTERED_PROJECT"
    );
    request["localProjectId"] = local.into();
    assert!(service
        .save(&app, &workspace, &request, |_| Ok(Output {
            success: false,
            stdout: Vec::new(),
            stderr: Vec::new(),
        }))
        .is_err());
    let stored = service.save(&app, &workspace, &request, verify).unwrap();
    assert_eq!(stored["mappings"][0], old);
    assert_eq!(stored["mappings"][1]["repositoryId"], 7);
    assert_eq!(mappings(&app, &workspace).unwrap(), stored);
    let mut replacement = request.clone();
    replacement["repositoryId"] = 8.into();
    replacement["fullName"] = "sample/new-course".into();
    assert_eq!(
        service
            .save(&app, &workspace, &replacement, verify)
            .unwrap_err()
            .1,
        "MAPPING_CHANGED"
    );
    replacement["expectedMapping"] = stored["mappings"][1].clone();
    let saved = service
        .save(&app, &workspace, &replacement, verify)
        .unwrap();
    assert_eq!(saved["mappings"][1]["repositoryId"], 8);
    assert_eq!(
        service
            .save(&app, &workspace, &replacement, verify)
            .unwrap_err()
            .1,
        "MAPPING_CHANGED"
    );
    #[cfg(target_os = "macos")]
    {
        let root = app_directory(&app).unwrap();
        let path = app.join("race-mapping.json");
        fs::write(&path, b"prior").unwrap();
        let replaced = write_record_checked_with_limit(
            &root,
            "race-mapping.json",
            b"new",
            Some(b"prior"),
            1024,
            || {
                let overlapping = app.join("overlapping.json");
                fs::write(&overlapping, b"overlapping")?;
                fs::rename(overlapping, &path)
            },
        );
        assert_eq!(replaced.unwrap_err().kind(), io::ErrorKind::WouldBlock);
        assert_eq!(fs::read(path).unwrap(), b"overlapping");
    }
    let failure = service
        .repositories(1, |_| {
            Ok(Output {
                success: false,
                stdout: Vec::new(),
                stderr: b"HTTP 401 private fixture diagnostic".to_vec(),
            })
        })
        .unwrap_err();
    assert_eq!(failure.1, "AUTH_REQUIRED");
    assert!(!failure.2.contains("private fixture diagnostic"));
    assert!(service.save(&app, &workspace, &request, verify).is_err());
    assert!(requested_page(&"/api/github/repositories?page=1&page=2".parse().unwrap()).is_err());
}
