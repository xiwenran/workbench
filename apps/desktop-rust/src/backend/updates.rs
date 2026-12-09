use super::{json_response, Backend, Body};
use crate::updates::{
    classify_update, install_overlay_zip, read_active_manifest, read_bundled_metadata,
    staging_dir, updates_root, InstalledOverlay, UpdateLevel, UpdateManifest, HOST_VERSION,
    STATE_FILE,
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

const CONFIG_FILE: &str = "config.json";
const DEFAULT_RELEASES_API: &str =
    "https://api.github.com/repos/xiwenran/workbench-runtime-components/releases";
const STABLE_TAG_PREFIX: &str = "workbench-v";
const BETA_TAG: &str = "workbench-beta-latest";
const MANIFEST_ASSET_NAME: &str = "manifest.json";
const MAX_BODY_BYTES: usize = 32 * 1024;

#[derive(Default)]
pub(super) struct UpdateState {
    busy: Mutex<()>,
    pending_restart: Mutex<Option<InstalledOverlay>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateConfig {
    channel: String,
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self {
            channel: "release".to_string(),
        }
    }
}

fn error(status: StatusCode, code: &str, message: &str) -> Response<Body> {
    json_response(status, json!({ "error": { "code": code, "message": message } }))
}

pub(super) enum Action {
    Status,
    SaveConfig,
    Check,
    Pull,
}

pub(super) fn route(method: &Method, path: &str) -> Option<Action> {
    match (method, path) {
        (&Method::GET, "/api/updates/status") => Some(Action::Status),
        (&Method::PUT, "/api/updates/config") => Some(Action::SaveConfig),
        (&Method::POST, "/api/updates/check") => Some(Action::Check),
        (&Method::POST, "/api/updates/pull") => Some(Action::Pull),
        _ => None,
    }
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    match action {
        Action::Status => {
            let result = tokio::task::spawn_blocking(move || build_status(&backend)).await;
            match result {
                Ok(Ok(val)) => json_response(StatusCode::OK, val),
                Ok(Err(msg)) => error(StatusCode::INTERNAL_SERVER_ERROR, "UPDATE_STATUS_FAILED", &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "UPDATE_STATUS_FAILED", "读取更新状态失败"),
            }
        }
        Action::SaveConfig => {
            let input = match read_json_body(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let result = tokio::task::spawn_blocking(move || save_config(&backend, &input)).await;
            match result {
                Ok(Ok(val)) => json_response(StatusCode::OK, val),
                Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, "INVALID_UPDATE_CONFIG", &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "UPDATE_CONFIG_FAILED", "保存更新配置失败"),
            }
        }
        Action::Check => {
            let input = match read_optional_json_body(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let result = tokio::task::spawn_blocking(move || check_for_updates(&backend, input.as_ref())).await;
            match result {
                Ok(Ok(val)) => json_response(StatusCode::OK, val),
                Ok(Err((status, code, msg))) => error(status, code, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "UPDATE_CHECK_FAILED", "检查更新失败"),
            }
        }
        Action::Pull => {
            let input = match read_optional_json_body(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let result = tokio::task::spawn_blocking(move || pull_overlay_update(&backend, input.as_ref())).await;
            match result {
                Ok(Ok(val)) => json_response(StatusCode::OK, val),
                Ok(Err((status, code, msg))) => error(status, code, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "UPDATE_PULL_FAILED", "拉取更新失败"),
            }
        }
    }
}

async fn read_json_body(body: Incoming) -> Result<Value, Response<Body>> {
    let bytes = Limited::new(body, MAX_BODY_BYTES)
        .collect()
        .await
        .map_err(|_| error(StatusCode::BAD_REQUEST, "INVALID_BODY", "请求内容无效或过大"))?
        .to_bytes();
    serde_json::from_slice(&bytes)
        .map_err(|_| error(StatusCode::BAD_REQUEST, "INVALID_JSON", "请求数据不是有效的 JSON"))
}

async fn read_optional_json_body(body: Incoming) -> Result<Option<Value>, Response<Body>> {
    let bytes = Limited::new(body, MAX_BODY_BYTES)
        .collect()
        .await
        .map_err(|_| error(StatusCode::BAD_REQUEST, "INVALID_BODY", "请求内容无效或过大"))?
        .to_bytes();
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(None);
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| error(StatusCode::BAD_REQUEST, "INVALID_JSON", "请求数据不是有效的 JSON"))
}

fn normalize_channel(raw: &str) -> Result<&'static str, String> {
    match raw.trim() {
        "release" => Ok("release"),
        "main" => Ok("main"),
        _ => Err("更新通道只能选择稳定版（release）或测试版（main）".into()),
    }
}

fn config_path(app_data: &Path) -> PathBuf {
    updates_root(app_data).join(CONFIG_FILE)
}

fn read_config(app_data: &Path) -> UpdateConfig {
    fs::read(config_path(app_data))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<UpdateConfig>(&bytes).ok())
        .filter(|cfg| cfg.channel == "release" || cfg.channel == "main")
        .unwrap_or_default()
}

fn write_private_file(path: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建更新目录：{e}"))?;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut f = fs::File::create(&tmp).map_err(|e| format!("写入文件失败：{e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = f.set_permissions(fs::Permissions::from_mode(0o600));
        }
        f.write_all(content).map_err(|e| format!("写入文件内容失败：{e}"))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("保存文件失败：{e}"))
}

fn read_installed_state(app_data: &Path) -> Option<InstalledOverlay> {
    let bytes = fs::read(updates_root(app_data).join(STATE_FILE)).ok()?;
    serde_json::from_slice::<InstalledOverlay>(&bytes).ok()
}

fn blocking_tasks(backend: &Backend) -> Vec<String> {
    let mut tasks = Vec::new();
    if let Ok(guard) = backend.video_tasks.lock() {
        if !guard.is_empty() {
            tasks.push(format!("视频渲染任务（{} 项）", guard.len()));
        }
    }
    if let Ok(guard) = backend.product_upload_targets.lock() {
        if !guard.is_empty() {
            tasks.push(format!("商品/网盘上传任务（{} 项）", guard.len()));
        }
    }
    if let Ok(guard) = backend.visual_pending.lock() {
        if !guard.is_empty() {
            tasks.push(format!("视觉生成任务（{} 项）", guard.len()));
        }
    }
    if let Ok(guard) = backend.research_pending.lock() {
        if guard.is_some() {
            tasks.push("内容雷达采集任务".to_string());
        }
    }
    tasks
}

fn build_status(backend: &Backend) -> Result<Value, String> {
    let app_data = &backend.engine.app_data;
    let resources = backend.engine.runtime.resources();
    let cfg = read_config(app_data);
    let (bundled_commit, bundled_codex) = read_bundled_metadata(resources);
    let active_manifest = read_active_manifest(app_data);
    let installed_state = read_installed_state(app_data);
    let pending_restart = backend
        .updates
        .pending_restart
        .lock()
        .ok()
        .and_then(|g| g.clone());
    let blockers = blocking_tasks(backend);

    Ok(json!({
        "hostVersion": HOST_VERSION,
        "bundledCommit": bundled_commit,
        "bundledCodex": bundled_codex,
        "channel": cfg.channel,
        "activeOverlay": active_manifest.as_ref().map(|m| json!({
            "version": m.version,
            "commit": m.commit,
            "channel": m.channel,
            "installedAt": installed_state.as_ref().map(|s| s.installed_at.as_str()).unwrap_or("")
        })),
        "pendingRestart": pending_restart,
        "canRestartNow": blockers.is_empty(),
        "blockingTasks": blockers,
    }))
}

fn save_config(backend: &Backend, input: &Value) -> Result<Value, String> {
    let app_data = &backend.engine.app_data;
    let mut cfg = read_config(app_data);
    if let Some(ch) = input.get("channel").and_then(Value::as_str) {
        cfg.channel = normalize_channel(ch)?.to_string();
    }
    let bytes = serde_json::to_vec_pretty(&cfg).map_err(|e| format!("序列化更新配置失败：{e}"))?;
    write_private_file(&config_path(app_data), &bytes)?;
    build_status(backend)
}

fn curl_bin() -> &'static str {
    if Path::new("/usr/bin/curl").is_file() {
        "/usr/bin/curl"
    } else {
        "curl"
    }
}

fn releases_api_base() -> String {
    std::env::var("WORKBENCH_UPDATES_API_BASE")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASES_API.to_string())
}

fn curl_fetch_bytes(url: &str, accept: &str) -> Result<Vec<u8>, (StatusCode, &'static str, String)> {
    let mut cmd = Command::new(curl_bin());
    cmd.args([
        "-sS",
        "-L",
        "--fail-with-body",
        "--max-time",
        "45",
        "-H",
        "User-Agent: ContentWorkbench-Updater/1.0",
        "-H",
        &format!("Accept: {accept}"),
    ]);
    cmd.arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = cmd.output().map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            "CURL_SPAWN_FAILED",
            format!("无法调用网络客户端：{e}"),
        )
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err((
            StatusCode::BAD_GATEWAY,
            "REMOTE_FETCH_FAILED",
            format!("获取远端更新信息失败，请检查网络连接后重试（{stderr}）"),
        ));
    }
    Ok(output.stdout)
}

fn curl_download_file(url: &str, dest: &Path) -> Result<(), (StatusCode, &'static str, String)> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "STAGING_DIR_FAILED",
                format!("无法创建下载暂存目录：{e}"),
            )
        })?;
    }
    let mut cmd = Command::new(curl_bin());
    cmd.args([
        "-sS",
        "-L",
        "--fail",
        "--max-time",
        "180",
        "-H",
        "User-Agent: ContentWorkbench-Updater/1.0",
        "-H",
        "Accept: application/octet-stream",
    ]);
    cmd.arg("-o").arg(dest).arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let output = cmd.output().map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            "CURL_SPAWN_FAILED",
            format!("无法启动下载任务：{e}"),
        )
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err((
            StatusCode::BAD_GATEWAY,
            "DOWNLOAD_FAILED",
            format!("下载增量更新包失败：{stderr}"),
        ));
    }
    Ok(())
}

struct RemoteRelease {
    tag: String,
    html_url: String,
    manifest: UpdateManifest,
    assets: Vec<(String, String)>,
}

fn fetch_channel_release(channel: &str) -> Result<RemoteRelease, (StatusCode, &'static str, String)> {
    let base = releases_api_base();
    let list_url = format!("{base}?per_page=30");
    let raw = curl_fetch_bytes(&list_url, "application/vnd.github+json")?;
    let releases: Vec<Value> = serde_json::from_slice(&raw).map_err(|_| {
        (
            StatusCode::BAD_GATEWAY,
            "INVALID_RELEASE_LIST",
            "无法解析远端版本列表".to_string(),
        )
    })?;

    // 仅匹配工作台专属 Tag（workbench-v* / workbench-beta-latest），不误读 Echo 或旧组件 Release
    let target = releases.into_iter().find(|item| {
        if item["draft"].as_bool() == Some(true) {
            return false;
        }
        let prerelease = item["prerelease"].as_bool().unwrap_or(false);
        let tag = item["tag_name"].as_str().unwrap_or("");
        if channel == "main" {
            tag == BETA_TAG || (prerelease && tag.starts_with("workbench-beta-"))
        } else {
            !prerelease && tag.starts_with(STABLE_TAG_PREFIX)
        }
    });

    let Some(release) = target else {
        return Err((
            StatusCode::NOT_FOUND,
            "NO_RELEASE_FOUND",
            if channel == "main" {
                "测试通道暂无可用的预发布增量包".to_string()
            } else {
                "稳定通道暂无已发布的正式版本".to_string()
            },
        ));
    };

    let tag = release["tag_name"].as_str().unwrap_or("").to_string();
    let html_url = release["html_url"].as_str().unwrap_or("").to_string();
    let mut assets = Vec::new();
    let mut manifest_url = None;
    for asset in release["assets"].as_array().into_iter().flatten() {
        let name = asset["name"].as_str().unwrap_or("").to_string();
        let url = asset["browser_download_url"]
            .as_str()
            .or_else(|| asset["url"].as_str())
            .unwrap_or("")
            .to_string();
        if name == MANIFEST_ASSET_NAME && !url.is_empty() {
            manifest_url = Some(url.clone());
        }
        if !name.is_empty() && !url.is_empty() {
            assets.push((name, url));
        }
    }

    let manifest_url = manifest_url.ok_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            "MANIFEST_MISSING",
            format!("版本 {tag} 缺少 {MANIFEST_ASSET_NAME} 清单文件"),
        )
    })?;

    let manifest_bytes = curl_fetch_bytes(&manifest_url, "application/octet-stream")?;
    let manifest: UpdateManifest = serde_json::from_slice(&manifest_bytes).map_err(|_| {
        (
            StatusCode::BAD_GATEWAY,
            "INVALID_MANIFEST",
            format!("版本 {tag} 的更新清单格式无效"),
        )
    })?;

    Ok(RemoteRelease {
        tag,
        html_url,
        manifest,
        assets,
    })
}

fn resolve_current_commit(app_data: &Path, resources: &Path) -> Option<String> {
    if let Some(active) = read_active_manifest(app_data) {
        if !active.commit.trim().is_empty() {
            return Some(active.commit);
        }
    }
    read_bundled_metadata(resources).0
}

fn check_for_updates(
    backend: &Backend,
    input: Option<&Value>,
) -> Result<Value, (StatusCode, &'static str, String)> {
    let app_data = &backend.engine.app_data;
    let resources = backend.engine.runtime.resources();
    let cfg = read_config(app_data);
    let channel = match input.and_then(|v| v.get("channel")).and_then(Value::as_str) {
        Some(raw) => normalize_channel(raw).map_err(|m| (StatusCode::BAD_REQUEST, "INVALID_CHANNEL", m))?,
        None => cfg.channel.as_str(),
    };
    let remote = fetch_channel_release(channel)?;
    let (_, bundled_codex) = read_bundled_metadata(resources);
    let current_commit = resolve_current_commit(app_data, resources);
    let level = classify_update(
        &remote.manifest,
        HOST_VERSION,
        bundled_codex.as_deref(),
        current_commit.as_deref(),
    );

    Ok(json!({
        "channel": channel,
        "releaseTag": remote.tag,
        "releaseUrl": remote.html_url,
        "level": level.as_str(),
        "canPullOverlay": level == UpdateLevel::L1Overlay,
        "manifest": remote.manifest,
        "currentHostVersion": HOST_VERSION,
        "currentCommit": current_commit,
    }))
}

fn pull_overlay_update(
    backend: &Backend,
    input: Option<&Value>,
) -> Result<Value, (StatusCode, &'static str, String)> {
    let _guard = backend.updates.busy.try_lock().map_err(|_| {
        (
            StatusCode::CONFLICT,
            "UPDATE_IN_PROGRESS",
            "正在拉取更新，请稍候".to_string(),
        )
    })?;
    let app_data = &backend.engine.app_data;
    let resources = backend.engine.runtime.resources();
    let cfg = read_config(app_data);
    let channel = match input.and_then(|v| v.get("channel")).and_then(Value::as_str) {
        Some(raw) => normalize_channel(raw).map_err(|m| (StatusCode::BAD_REQUEST, "INVALID_CHANNEL", m))?,
        None => cfg.channel.as_str(),
    };
    let remote = fetch_channel_release(channel)?;
    let (_, bundled_codex) = read_bundled_metadata(resources);
    let current_commit = resolve_current_commit(app_data, resources);
    let level = classify_update(
        &remote.manifest,
        HOST_VERSION,
        bundled_codex.as_deref(),
        current_commit.as_deref(),
    );

    if level == UpdateLevel::UpToDate {
        return Err((
            StatusCode::CONFLICT,
            "ALREADY_UP_TO_DATE",
            "当前已是该通道最新版本，无需重复拉取".to_string(),
        ));
    }
    if level != UpdateLevel::L1Overlay {
        let reason = if level == UpdateLevel::L2Host {
            "该版本包含底层程序改动，请下载最新轻量宿主包或安装包更新"
        } else {
            "该版本包含底层运行环境升级，请下载完整安装包覆盖安装"
        };
        return Err((StatusCode::CONFLICT, "REQUIRES_PACKAGE_UPDATE", reason.to_string()));
    }

    let overlay = remote.manifest.overlay.as_ref().ok_or_else(|| {
        (
            StatusCode::BAD_GATEWAY,
            "OVERLAY_MISSING",
            "更新清单缺少轻量增量包信息".to_string(),
        )
    })?;
    let (_, asset_url) = remote
        .assets
        .iter()
        .find(|(name, _)| name == &overlay.file_name)
        .ok_or_else(|| {
            (
                StatusCode::BAD_GATEWAY,
                "OVERLAY_ASSET_MISSING",
                format!("远端版本缺少附件：{}", overlay.file_name),
            )
        })?;

    let zip_dest = staging_dir(app_data).join(&overlay.file_name);
    curl_download_file(asset_url, &zip_dest)?;

    let installed = install_overlay_zip(
        app_data,
        resources,
        &remote.manifest,
        &zip_dest,
        HOST_VERSION,
    )
    .map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, "OVERLAY_INSTALL_FAILED", e))?;
    let _ = fs::remove_file(&zip_dest);

    if let Ok(mut pending) = backend.updates.pending_restart.lock() {
        *pending = Some(installed.clone());
    }
    let blockers = blocking_tasks(backend);

    Ok(json!({
        "installed": installed,
        "restartRequired": true,
        "canRestartNow": blockers.is_empty(),
        "blockingTasks": blockers,
    }))
}
