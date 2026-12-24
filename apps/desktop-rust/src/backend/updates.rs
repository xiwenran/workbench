use super::{json_response, Backend, Body};
use crate::local_cli::atomic_write_file;
use crate::updates::{
    classify_update, install_overlay_zip, read_active_manifest, read_bundled_commit, staging_dir,
    updates_root, InstalledOverlay, UpdateLevel, UpdateManifest, HOST_VERSION, STATE_FILE,
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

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
    json_response(
        status,
        json!({ "error": { "code": code, "message": message } }),
    )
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
                Ok(Err(msg)) => {
                    error(StatusCode::INTERNAL_SERVER_ERROR, "UPDATE_STATUS_FAILED", &msg)
                }
                Err(_) => error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "UPDATE_STATUS_FAILED",
                    "读取更新状态失败",
                ),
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
                Err(_) => error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "UPDATE_CONFIG_FAILED",
                    "保存更新配置失败",
                ),
            }
        }
        Action::Check => {
            let input = match read_optional_json_body(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let result =
                tokio::task::spawn_blocking(move || check_for_updates(&backend, input.as_ref()))
                    .await;
            match result {
                Ok(Ok(val)) => json_response(StatusCode::OK, val),
                Ok(Err((status, code, msg))) => error(status, code, &msg),
                Err(_) => error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "UPDATE_CHECK_FAILED",
                    "检查更新失败",
                ),
            }
        }
        Action::Pull => {
            let input = match read_optional_json_body(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let result =
                tokio::task::spawn_blocking(move || pull_overlay_update(&backend, input.as_ref()))
                    .await;
            match result {
                Ok(Ok(val)) => json_response(StatusCode::OK, val),
                Ok(Err((status, code, msg))) => error(status, code, &msg),
                Err(_) => error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "UPDATE_PULL_FAILED",
                    "拉取更新失败",
                ),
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
        _ => Err("更新通道仅支持稳定版（release）或测试版（main）".into()),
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

fn read_installed_state(app_data: &Path) -> Option<InstalledOverlay> {
    let bytes = fs::read(updates_root(app_data).join(STATE_FILE)).ok()?;
    serde_json::from_slice::<InstalledOverlay>(&bytes).ok()
}

fn blocking_tasks(backend: &Backend) -> Vec<String> {
    let mut tasks = Vec::new();
    if let Ok(guard) = backend.product_upload_targets.lock() {
        if !guard.is_empty() {
            tasks.push(format!("商品与网盘上传任务（{} 项）", guard.len()));
        }
    }
    tasks
}

fn build_status(backend: &Backend) -> Result<Value, String> {
    let app_data = &backend.engine.app_data;
    let resources = &backend.engine.resources_dir;
    let cfg = read_config(app_data);
    let bundled_commit = read_bundled_commit(resources);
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
    atomic_write_file(&config_path(app_data), &bytes).map_err(|e| format!("保存更新配置失败：{e}"))?;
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

const ALLOWED_UPDATE_HOSTS: &[&str] = &[
    "api.github.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "codeload.github.com",
];

fn custom_updates_api_host() -> Option<String> {
    let raw = std::env::var("WORKBENCH_UPDATES_API_BASE").ok()?;
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "https" || parsed.port_or_known_default() != Some(443) {
        return None;
    }
    parsed.host_str().map(|h| h.to_ascii_lowercase())
}

fn validate_https_url(url: &str) -> Result<(), (StatusCode, &'static str, String)> {
    let parsed = url::Url::parse(url).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            "INVALID_UPDATE_URL",
            "远端更新地址格式无效".to_string(),
        )
    })?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port_or_known_default() != Some(443)
    {
        return Err((
            StatusCode::BAD_REQUEST,
            "UNSAFE_UPDATE_URL",
            "更新请求仅允许使用标准 HTTPS（443 端口）地址".to_string(),
        ));
    }
    let Some(host) = parsed.host() else {
        return Err((
            StatusCode::BAD_REQUEST,
            "UNSAFE_UPDATE_URL",
            "更新请求缺少合法主机名".to_string(),
        ));
    };
    let host_str = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let matches_custom = custom_updates_api_host().is_some_and(|allowed| allowed == host_str);
    if !matches_custom {
        match host {
            url::Host::Ipv4(_) | url::Host::Ipv6(_) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "UNSAFE_UPDATE_HOST",
                    "更新请求禁止访问裸 IP、私网或回环地址".to_string(),
                ));
            }
            url::Host::Domain(_) => {
                if !ALLOWED_UPDATE_HOSTS.iter().any(|allowed| *allowed == host_str) {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        "UNSAFE_UPDATE_HOST",
                        "更新请求仅允许访问官方受信任更新域名".to_string(),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// 统一脱敏外部命令错误输出中的凭据（Bearer / sk- / Cookie / Authorization）与本机绝对路径（含用户名与中文段）。
pub(crate) fn sanitize_error_output(raw: &str) -> String {
    static PATTERNS: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        vec![
            (
                Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{6,}").expect("valid regex"),
                "Bearer [已脱敏]",
            ),
            (
                Regex::new(r"\bsk-[A-Za-z0-9_-]{8,}").expect("valid regex"),
                "[密钥已脱敏]",
            ),
            (
                Regex::new(r"(?i)\b(?:Cookie|Set-Cookie|Authorization)\s*:\s*[^\r\n]+")
                    .expect("valid regex"),
                "[请求头凭据已脱敏]",
            ),
            (
                Regex::new(r"(?i)\b(?:access_token|token|secret)=[^&\s]+").expect("valid regex"),
                "[令牌参数已脱敏]",
            ),
            (
                Regex::new(r"(?:/Users/|/home/)[^\s:;,()\[\]]+").expect("valid regex"),
                "[本机路径已脱敏]",
            ),
            (
                Regex::new(r"(?i)[A-Z]:\\Users\\[^\s:;,()\[\]]+").expect("valid regex"),
                "[本机路径已脱敏]",
            ),
        ]
    });
    let mut cleaned = raw.trim().to_owned();
    for (re, replacement) in patterns {
        cleaned = re.replace_all(&cleaned, *replacement).into_owned();
    }
    let truncated: String = cleaned.chars().take(240).collect();
    if truncated.is_empty() {
        "网络请求失败".to_owned()
    } else {
        truncated
    }
}

fn curl_fetch_bytes(url: &str, accept: &str) -> Result<Vec<u8>, (StatusCode, &'static str, String)> {
    validate_https_url(url)?;
    let mut cmd = Command::new(curl_bin());
    cmd.args([
        "-sS",
        "-L",
        "--max-redirs",
        "5",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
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
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let output = cmd.output().map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            "CURL_SPAWN_FAILED",
            format!("无法调用网络客户端：{}", sanitize_error_output(&e.to_string())),
        )
    })?;
    if !output.status.success() {
        let stderr = sanitize_error_output(&String::from_utf8_lossy(&output.stderr));
        return Err((
            StatusCode::BAD_GATEWAY,
            "REMOTE_FETCH_FAILED",
            format!("获取远端更新信息失败，请检查网络连接后重试（{stderr}）"),
        ));
    }
    Ok(output.stdout)
}

fn curl_download_file(url: &str, dest: &Path) -> Result<(), (StatusCode, &'static str, String)> {
    validate_https_url(url)?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "STAGING_DIR_FAILED",
                "无法创建下载暂存目录".to_string(),
            )
        })?;
    }
    let mut cmd = Command::new(curl_bin());
    cmd.args([
        "-sS",
        "-L",
        "--max-redirs",
        "5",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--fail",
        "--max-time",
        "180",
        "-H",
        "User-Agent: ContentWorkbench-Updater/1.0",
        "-H",
        "Accept: application/octet-stream",
    ]);
    cmd.arg("-o")
        .arg(dest)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let output = cmd.output().map_err(|e| {
        (
            StatusCode::BAD_GATEWAY,
            "CURL_SPAWN_FAILED",
            format!("无法启动下载任务：{}", sanitize_error_output(&e.to_string())),
        )
    })?;
    if !output.status.success() {
        let stderr = sanitize_error_output(&String::from_utf8_lossy(&output.stderr));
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

fn fetch_channel_release(
    channel: &str,
) -> Result<RemoteRelease, (StatusCode, &'static str, String)> {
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
    read_bundled_commit(resources)
}

fn check_for_updates(
    backend: &Backend,
    input: Option<&Value>,
) -> Result<Value, (StatusCode, &'static str, String)> {
    let app_data = &backend.engine.app_data;
    let resources = &backend.engine.resources_dir;
    let cfg = read_config(app_data);
    let channel = match input.and_then(|v| v.get("channel")).and_then(Value::as_str) {
        Some(raw) => {
            normalize_channel(raw).map_err(|m| (StatusCode::BAD_REQUEST, "INVALID_CHANNEL", m))?
        }
        None => cfg.channel.as_str(),
    };
    let remote = fetch_channel_release(channel)?;
    let current_commit = resolve_current_commit(app_data, resources);
    let level = classify_update(&remote.manifest, HOST_VERSION, current_commit.as_deref());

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
    let resources = &backend.engine.resources_dir;
    let cfg = read_config(app_data);
    let channel = match input.and_then(|v| v.get("channel")).and_then(Value::as_str) {
        Some(raw) => {
            normalize_channel(raw).map_err(|m| (StatusCode::BAD_REQUEST, "INVALID_CHANNEL", m))?
        }
        None => cfg.channel.as_str(),
    };
    let remote = fetch_channel_release(channel)?;
    let current_commit = resolve_current_commit(app_data, resources);
    let level = classify_update(&remote.manifest, HOST_VERSION, current_commit.as_deref());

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
        return Err((
            StatusCode::CONFLICT,
            "REQUIRES_PACKAGE_UPDATE",
            reason.to_string(),
        ));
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

    let installed = install_overlay_zip(app_data, &remote.manifest, &zip_dest, HOST_VERSION)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_error_output_strips_credentials_and_local_paths() {
        let fake_key = format!("{}-{}", "sk", "test9876543210abcdef");
        let fake_auth = format!("{} {}", "Bearer", "tok_sample_12345");
        let fake_user = "/Users/demo_user";
        let dirty = format!(
            "curl: failed with {fake_auth} and {fake_key} at {fake_user}/文档/archive.zip\nCookie: sid=12345"
        );
        let clean = sanitize_error_output(&dirty);
        assert!(!clean.contains("tok_sample_12345"));
        assert!(!clean.contains(&fake_key));
        assert!(!clean.contains("sid=12345"));
        assert!(!clean.contains(fake_user));
        assert!(clean.contains("[已脱敏]"));
        assert!(clean.contains("[本机路径已脱敏]"));
    }

    #[test]
    fn validate_https_url_blocks_http_and_non_standard_ports() {
        assert!(validate_https_url("https://api.github.com/repos/a/b/releases").is_ok());
        assert!(validate_https_url("https://objects.githubusercontent.com/pkg.zip").is_ok());
        assert!(validate_https_url("https://release-assets.githubusercontent.com/pkg.zip").is_ok());
        assert!(validate_https_url("http://api.github.com/repos/a/b/releases").is_err());
        assert!(validate_https_url("https://api.github.com:8443/releases").is_err());
        assert!(validate_https_url("https://user:pass@api.github.com/releases").is_err());
        assert!(validate_https_url("https://evil.example.com/pkg.zip").is_err());
        assert!(validate_https_url("https://127.0.0.1/pkg.zip").is_err());
        assert!(validate_https_url("https://169.254.169.254/latest").is_err());
    }
}
