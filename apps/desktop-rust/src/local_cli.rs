use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const CACHE_TTL: Duration = Duration::from_secs(300);
const PREFS_FILE: &str = "local-cli-preferences.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CliId {
    Codex,
    Agy,
    Grok,
}

impl CliId {
    pub(crate) const ALL: [Self; 3] = [Self::Codex, Self::Agy, Self::Grok];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Agy => "agy",
            Self::Grok => "grok",
        }
    }

    pub(crate) fn from_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "codex" => Some(Self::Codex),
            "agy" => Some(Self::Agy),
            "grok" => Some(Self::Grok),
            _ => None,
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Agy => "Antigravity (AGY)",
            Self::Grok => "Grok",
        }
    }

    pub(crate) fn login_command(self) -> &'static str {
        match self {
            Self::Codex => "codex login",
            Self::Agy => "agy login",
            Self::Grok => "grok login",
        }
    }

    pub(crate) fn skills_dir(self, home: &Path) -> PathBuf {
        match self {
            Self::Codex => home.join(".codex").join("skills"),
            Self::Agy => home.join(".gemini").join("config").join("skills"),
            Self::Grok => home.join(".grok").join("skills"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliModelInfo {
    pub(crate) id: String,
    pub(crate) label: String,
    #[serde(default)]
    pub(crate) default_effort: Option<String>,
    #[serde(default)]
    pub(crate) efforts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliPermissionOption {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) description: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct TurnOverrides {
    pub(crate) permission_mode: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<String>,
}

pub(crate) fn validate_model_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 || trimmed.starts_with('-') {
        return None;
    }
    if trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '/'))
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

pub(crate) fn validate_effort(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if matches!(
        trimmed.as_str(),
        "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    ) {
        Some(trimmed)
    } else {
        None
    }
}

pub(crate) fn validate_session_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.starts_with('-') {
        return None;
    }
    if trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':'))
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

pub(crate) fn normalize_permission_mode(cli: CliId, raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        return None;
    }
    match cli {
        CliId::Codex => match trimmed {
            "read-only" | "plan" => Some("read-only"),
            "workspace-write" => Some("workspace-write"),
            "approve-for-me" => Some("approve-for-me"),
            _ => None,
        },
        CliId::Agy => match trimmed {
            "plan" => Some("plan"),
            "accept-edits" => Some("accept-edits"),
            "auto" => Some("auto"),
            _ => None,
        },
        CliId::Grok => match trimmed {
            "plan" => Some("plan"),
            "acceptEdits" | "accept-edits" => Some("acceptEdits"),
            "auto" => Some("auto"),
            "dontAsk" => Some("dontAsk"),
            "always-approve" => Some("always-approve"),
            _ => None,
        },
    }
}

pub(crate) fn native_permission_modes(cli: CliId) -> Vec<CliPermissionOption> {
    let default_item = CliPermissionOption {
        id: String::new(),
        label: "跟随 CLI 默认权限".into(),
        description: "不附加覆盖参数，直接沿用本机官方 CLI 配置文件的权限策略。".into(),
    };
    match cli {
        CliId::Codex => vec![
            default_item,
            CliPermissionOption {
                id: "read-only".into(),
                label: "read-only（只读沙箱）".into(),
                description: "Codex 原生只读沙箱，仅分析与规划，不修改磁盘文件。".into(),
            },
            CliPermissionOption {
                id: "workspace-write".into(),
                label: "workspace-write（工作区可写）".into(),
                description: "Codex 原生工作区沙箱，允许在当前项目目录内读写文件。".into(),
            },
            CliPermissionOption {
                id: "approve-for-me".into(),
                label: "approve-for-me（自动审批）".into(),
                description: "Codex 原生自动审查模式，配合工作区沙箱自动处理审批。".into(),
            },
        ],
        CliId::Agy => vec![
            default_item,
            CliPermissionOption {
                id: "plan".into(),
                label: "plan（只读规划）".into(),
                description: "AGY 原生 --mode plan，仅分析与制定方案。".into(),
            },
            CliPermissionOption {
                id: "accept-edits".into(),
                label: "accept-edits（接受文件编辑）".into(),
                description: "AGY 原生 --mode accept-edits，自动接受文件编辑操作。".into(),
            },
            CliPermissionOption {
                id: "auto".into(),
                label: "auto（自动执行）".into(),
                description: "AGY 原生 --mode auto，在工作区内自动推进任务。".into(),
            },
        ],
        CliId::Grok => vec![
            default_item,
            CliPermissionOption {
                id: "plan".into(),
                label: "plan（只读规划）".into(),
                description: "Grok 原生 --permission-mode plan，仅只读分析与规划。".into(),
            },
            CliPermissionOption {
                id: "acceptEdits".into(),
                label: "acceptEdits（接受文件编辑）".into(),
                description: "Grok 原生 --permission-mode acceptEdits，自动放行文件修改。".into(),
            },
            CliPermissionOption {
                id: "auto".into(),
                label: "auto（自动审批）".into(),
                description: "Grok 原生 --permission-mode auto，按安全规则自动执行。".into(),
            },
            CliPermissionOption {
                id: "always-approve".into(),
                label: "always-approve（全部放行）".into(),
                description: "Grok 原生 --always-approve，自动批准所有工具执行。".into(),
            },
        ],
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ClientStatus {
    Ready,
    NeedsLogin,
    NotInstalled,
    ProbeTimeout,
}

impl ClientStatus {
    #[allow(dead_code)]
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::NeedsLogin => "needs_login",
            Self::NotInstalled => "not_installed",
            Self::ProbeTimeout => "probe_timeout",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientInfo {
    pub(crate) id: CliId,
    pub(crate) label: String,
    pub(crate) status: ClientStatus,
    pub(crate) version: Option<String>,
    pub(crate) executable: Option<String>,
    pub(crate) login_command: String,
    pub(crate) skills_dir: String,
    pub(crate) detail: String,
    #[serde(default)]
    pub(crate) default_model: Option<String>,
    #[serde(default)]
    pub(crate) models: Vec<CliModelInfo>,
    #[serde(default)]
    pub(crate) permission_modes: Vec<CliPermissionOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preferences {
    #[serde(default)]
    pub(crate) active_cli: Option<CliId>,
}

#[derive(Default)]
pub(crate) struct LocalCliState {
    cache: Mutex<Option<(Instant, Vec<ClientInfo>)>>,
}

impl LocalCliState {
    pub(crate) fn snapshot(&self, app_data: &Path, home: &Path, refresh: bool) -> Value {
        let clients = self.probe_all(home, refresh);
        let prefs = read_preferences(app_data);
        let active = resolve_active_cli(prefs.active_cli, &clients);
        json!({
            "ok": true,
            "activeCli": active.map(CliId::as_str),
            "clients": clients,
        })
    }

    pub(crate) fn health(&self, app_data: &Path, home: &Path) -> Value {
        let clients = self.probe_all(home, false);
        let prefs = read_preferences(app_data);
        let ready_count = clients
            .iter()
            .filter(|c| c.status == ClientStatus::Ready)
            .count();
        let installed_count = clients
            .iter()
            .filter(|c| c.status != ClientStatus::NotInstalled)
            .count();
        let active = resolve_active_cli(prefs.active_cli, &clients);
        json!({
            "ok": true,
            "available": ready_count > 0,
            "readyCount": ready_count,
            "installedCount": installed_count,
            "activeCli": active.map(CliId::as_str),
        })
    }

    pub(crate) fn probe_all(&self, home: &Path, refresh: bool) -> Vec<ClientInfo> {
        if !refresh {
            if let Ok(guard) = self.cache.lock() {
                if let Some((at, cached)) = guard.as_ref() {
                    if at.elapsed() < CACHE_TTL {
                        return cached.clone();
                    }
                }
            }
        }
        let fresh: Vec<ClientInfo> = std::thread::scope(|scope| {
            let handles: Vec<_> = CliId::ALL
                .into_iter()
                .map(|id| scope.spawn(move || probe_client(id, home)))
                .collect();
            handles
                .into_iter()
                .filter_map(|handle| handle.join().ok())
                .collect()
        });
        if let Ok(mut guard) = self.cache.lock() {
            *guard = Some((Instant::now(), fresh.clone()));
        }
        fresh
    }

    pub(crate) fn mark_needs_login(&self, cli: CliId) {
        if let Ok(mut guard) = self.cache.lock() {
            if let Some((_, clients)) = guard.as_mut() {
                if let Some(entry) = clients.iter_mut().find(|c| c.id == cli) {
                    entry.status = ClientStatus::NeedsLogin;
                    entry.detail = format!(
                        "已检测到本机 {}，当前尚未登录账号。请完成官方登录后继续对话。",
                        cli.label()
                    );
                }
            }
        }
    }

    pub(crate) fn select(
        &self,
        app_data: &Path,
        home: &Path,
        cli: Option<CliId>,
    ) -> Result<Value, String> {
        let mut prefs = read_preferences(app_data);
        if let Some(selected) = cli {
            prefs.active_cli = Some(selected);
        }
        write_preferences(app_data, &prefs)?;
        Ok(self.snapshot(app_data, home, false))
    }

    pub(crate) fn resolve_for_turn(
        &self,
        app_data: &Path,
        home: &Path,
        requested_cli: Option<CliId>,
    ) -> Result<ClientInfo, (u16, &'static str, String)> {
        let clients = self.probe_all(home, false);
        let prefs = read_preferences(app_data);
        let target_id = requested_cli
            .or_else(|| resolve_active_cli(prefs.active_cli, &clients))
            .ok_or_else(|| {
                (
                    400,
                    "CLI_NOT_INSTALLED",
                    "未检测到已安装的官方 CLI（Codex、Antigravity 或 Grok），请先安装并登录后继续。"
                        .to_owned(),
                )
            })?;
        let client = clients
            .into_iter()
            .find(|c| c.id == target_id)
            .ok_or_else(|| {
                (
                    400,
                    "CLI_NOT_INSTALLED",
                    format!("未检测到本机 {}，请先安装后再使用。", target_id.label()),
                )
            })?;
        match client.status {
            ClientStatus::Ready => Ok(client),
            ClientStatus::NeedsLogin => Err((
                401,
                "CLI_NEEDS_LOGIN",
                format!(
                    "已检测到本机 {}，当前尚未登录账号。请完成官方登录后继续对话。",
                    client.label
                ),
            )),
            ClientStatus::NotInstalled => Err((
                400,
                "CLI_NOT_INSTALLED",
                format!("未检测到本机 {}，请先安装后再使用。", client.label),
            )),
            ClientStatus::ProbeTimeout => {
                // 超时场景放行尝试执行，如遇未登录会在流式阶段转为 CLI_NEEDS_LOGIN
                if client.executable.is_some() {
                    Ok(client)
                } else {
                    Err((
                        504,
                        "CLI_PROBE_TIMEOUT",
                        format!("{} 状态检查超时，请点击「重新检查状态」后重试。", client.label),
                    ))
                }
            }
        }
    }
}

pub(crate) fn resolve_active_cli(
    saved: Option<CliId>,
    clients: &[ClientInfo],
) -> Option<CliId> {
    if let Some(saved_id) = saved {
        if clients
            .iter()
            .any(|c| c.id == saved_id && c.status != ClientStatus::NotInstalled)
        {
            return Some(saved_id);
        }
    }
    if let Some(first_ready) = clients.iter().find(|c| c.status == ClientStatus::Ready) {
        return Some(first_ready.id);
    }
    clients
        .iter()
        .find(|c| c.status != ClientStatus::NotInstalled)
        .map(|c| c.id)
}

pub(crate) fn read_preferences(app_data: &Path) -> Preferences {
    let path = app_data.join(PREFS_FILE);
    std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Preferences>(&bytes).ok())
        .unwrap_or_default()
}

pub(crate) fn write_preferences(app_data: &Path, prefs: &Preferences) -> Result<(), String> {
    std::fs::create_dir_all(app_data).map_err(|_| "无法创建应用数据目录")?;
    let path = app_data.join(PREFS_FILE);
    let bytes = serde_json::to_vec_pretty(prefs).map_err(|_| "CLI 偏好序列化失败")?;
    atomic_write_file(&path, &bytes).map_err(|_| "保存 CLI 偏好失败".to_owned())
}

pub(crate) fn atomic_write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("目标文件缺少父目录"))?;
    std::fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tmp
            .as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

pub(crate) fn user_home_for_cli(fallback: &Path) -> PathBuf {
    #[cfg(unix)]
    {
        if let Ok(home) = std::env::var("HOME") {
            let candidate = PathBuf::from(home);
            if candidate.is_absolute() && candidate.is_dir() {
                return candidate;
            }
        }
    }
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let candidate = PathBuf::from(profile);
            if candidate.is_absolute() && candidate.is_dir() {
                return candidate;
            }
        }
    }
    fallback.to_path_buf()
}

fn search_directories(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_unique = |dir: PathBuf| {
        if !dir.is_absolute() {
            return;
        }
        if dir == Path::new(".") || dir.as_os_str().is_empty() {
            return;
        }
        if !dirs.iter().any(|existing| existing == &dir) {
            dirs.push(dir);
        }
    };

    #[cfg(not(windows))]
    {
        push_unique(home.join(".local/bin"));
        push_unique(home.join(".grok/bin"));
        push_unique(home.join(".gemini/antigravity-cli/bin"));
        push_unique(home.join(".local/libexec"));
        push_unique(PathBuf::from("/opt/homebrew/bin"));
        push_unique(PathBuf::from("/usr/local/bin"));
        push_unique(home.join(".npm-global/bin"));
        push_unique(home.join(".cargo/bin"));

        let nvm_root = home.join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(&nvm_root) {
            let mut versions: Vec<(Vec<u64>, PathBuf)> = entries
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    let bin = e.path().join("bin");
                    if !bin.is_dir() {
                        return None;
                    }
                    let key = parse_version_key(&name);
                    Some((key, bin))
                })
                .collect();
            versions.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, bin) in versions {
                push_unique(bin);
            }
        }
    }

    #[cfg(windows)]
    {
        push_unique(home.join(".local\\bin"));
        push_unique(home.join(".grok\\bin"));
        push_unique(home.join(".gemini\\antigravity-cli\\bin"));
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            push_unique(PathBuf::from(local_app_data).join("Programs\\Antigravity\\bin"));
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            push_unique(PathBuf::from(app_data).join("npm"));
        }
        push_unique(home.join(".cargo\\bin"));
    }

    if let Ok(path_var) = std::env::var("PATH") {
        for seg in std::env::split_paths(&path_var) {
            if seg.is_absolute() {
                push_unique(seg);
            }
        }
    }
    dirs
}

fn parse_version_key(name: &str) -> Vec<u64> {
    name.trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

fn is_valid_executable(candidate: &Path) -> Option<PathBuf> {
    if !candidate.is_absolute() {
        return None;
    }
    if candidate.components().any(|c| matches!(c, std::path::Component::CurDir)) {
        return None;
    }
    let resolved = dunce::canonicalize(candidate).ok()?;
    let meta = std::fs::metadata(&resolved).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(resolved)
}

pub(crate) fn find_executable_in_dirs(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if name.is_empty()
        || name.contains(['/', '\\', '\0'])
        || name == "."
        || name == ".."
    {
        return None;
    }
    #[cfg(windows)]
    let names = [
        format!("{name}.exe"),
        format!("{name}.cmd"),
        format!("{name}.bat"),
        name.to_owned(),
    ];
    #[cfg(not(windows))]
    let names = [name.to_owned()];

    for dir in dirs {
        if !dir.is_absolute() {
            continue;
        }
        for candidate_name in &names {
            let path = dir.join(candidate_name);
            if let Some(resolved) = is_valid_executable(&path) {
                return Some(resolved);
            }
        }
    }
    None
}

pub(crate) fn find_cli_executable(cli: CliId, home: &Path) -> Option<PathBuf> {
    let dirs = search_directories(home);
    find_executable_in_dirs(cli.as_str(), &dirs)
}

const ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "GIT_SSH_COMMAND",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "CODEX_HOME",
    "GEMINI_CONFIG_DIR",
    "GROK_HOME",
];

pub(crate) fn safe_cli_env(home: &Path) -> HashMap<String, String> {
    let mut env = HashMap::new();
    for &key in ENV_ALLOWLIST {
        if let Ok(val) = std::env::var(key) {
            if !val.is_empty() {
                env.insert(key.to_owned(), val);
            }
        }
    }
    env.insert("TERM".to_owned(), "dumb".to_owned());
    let dirs = search_directories(home);
    if let Ok(joined) = std::env::join_paths(&dirs) {
        env.insert("PATH".to_owned(), joined.to_string_lossy().into_owned());
    }
    env
}

pub(crate) fn apply_safe_env(cmd: &mut Command, home: &Path) {
    cmd.env_clear();
    for (k, v) in safe_cli_env(home) {
        cmd.env(k, v);
    }
}

enum ProbeOutcome {
    Finished { success: bool, output: String },
    Timeout,
    #[allow(dead_code)]
    SpawnFailed(String),
}

fn run_with_timeout(exe: &Path, args: &[&str], home: &Path, limit: Duration) -> ProbeOutcome {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    apply_safe_env(&mut cmd, home);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => return ProbeOutcome::SpawnFailed(err.to_string()),
    };
    wait_child_with_timeout(&mut child, limit)
}

fn wait_child_with_timeout(child: &mut Child, limit: Duration) -> ProbeOutcome {
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut combined = Vec::new();
                if let Some(mut out) = child.stdout.take() {
                    let _ = std::io::Read::read_to_end(&mut out, &mut combined);
                }
                if let Some(mut err) = child.stderr.take() {
                    let _ = std::io::Read::read_to_end(&mut err, &mut combined);
                }
                return ProbeOutcome::Finished {
                    success: status.success(),
                    output: String::from_utf8_lossy(&combined).trim().to_owned(),
                };
            }
            Ok(None) => {
                if start.elapsed() >= limit {
                    let _ = child.kill();
                    let _ = child.wait();
                    return ProbeOutcome::Timeout;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return ProbeOutcome::SpawnFailed(err.to_string());
            }
        }
    }
}

pub(crate) fn classify_login_probe(cli: CliId, success: bool, output: &str) -> ClientStatus {
    let lower = output.to_ascii_lowercase();
    let unauthenticated = lower.contains("not logged in")
        || lower.contains("not signed in")
        || lower.contains("not authenticated")
        || lower.contains("unauthenticated")
        || lower.contains("login required")
        || lower.contains("please login")
        || lower.contains("please sign in");
    match cli {
        CliId::Codex => {
            if success && !unauthenticated {
                ClientStatus::Ready
            } else {
                ClientStatus::NeedsLogin
            }
        }
        CliId::Agy => {
            if success && !unauthenticated {
                ClientStatus::Ready
            } else {
                ClientStatus::NeedsLogin
            }
        }
        CliId::Grok => {
            if !success || unauthenticated {
                return ClientStatus::NeedsLogin;
            }
            let has_login_or_models = lower.contains("logged in")
                || lower.contains("available models")
                || output
                    .lines()
                    .any(|line| {
                        let t = line.trim();
                        t.starts_with("* ") || t.starts_with("- ")
                    });
            if has_login_or_models {
                ClientStatus::Ready
            } else {
                ClientStatus::NeedsLogin
            }
        }
    }
}

fn format_codex_model_label(slug: &str) -> String {
    slug.split('-')
        .map(|part| {
            if part.eq_ignore_ascii_case("gpt") {
                "GPT".to_owned()
            } else if part.eq_ignore_ascii_case("mini")
                || part.eq_ignore_ascii_case("nano")
                || part.eq_ignore_ascii_case("pro")
                || part.eq_ignore_ascii_case("codex")
                || part.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            {
                let mut chars = part.chars();
                match chars.next() {
                    Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                    None => String::new(),
                }
            } else {
                part.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("-")
}

fn discover_codex_models(home: &Path) -> (Option<String>, Vec<CliModelInfo>) {
    let codex_dir = std::env::var("CODEX_HOME")
        .ok()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_dir())
        .unwrap_or_else(|| home.join(".codex"));

    let mut cfg_model: Option<String> = None;
    let mut cfg_effort: Option<String> = None;
    if let Ok(raw_cfg) = std::fs::read_to_string(codex_dir.join("config.toml")) {
        if let Ok(table) = raw_cfg.parse::<toml::Table>() {
            cfg_model = table
                .get("model")
                .and_then(toml::Value::as_str)
                .and_then(validate_model_id);
            cfg_effort = table
                .get("model_reasoning_effort")
                .and_then(toml::Value::as_str)
                .and_then(validate_effort);
        }
    }

    let mut models: Vec<CliModelInfo> = Vec::new();
    let default_efforts = || {
        vec![
            "low".to_owned(),
            "medium".to_owned(),
            "high".to_owned(),
            "xhigh".to_owned(),
        ]
    };

    if let Some(ref m) = cfg_model {
        models.push(CliModelInfo {
            id: m.clone(),
            label: format_codex_model_label(m),
            default_effort: cfg_effort.clone().or_else(|| Some("medium".into())),
            efforts: default_efforts(),
        });
    }

    if let Ok(bytes) = std::fs::read(codex_dir.join("models_cache.json")) {
        if let Ok(cache) = serde_json::from_slice::<Value>(&bytes) {
            if let Some(arr) = cache.get("models").and_then(Value::as_array) {
                for entry in arr {
                    let vis = entry["visibility"].as_str().unwrap_or("list");
                    let Some(slug) = entry["slug"].as_str().and_then(validate_model_id) else {
                        continue;
                    };
                    if vis == "hide" && cfg_model.as_deref() != Some(slug.as_str()) {
                        continue;
                    }
                    let label = entry["display_name"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(&slug)
                        .to_owned();
                    let efforts: Vec<String> = entry["supported_reasoning_levels"]
                        .as_array()
                        .map(|levels| {
                            levels
                                .iter()
                                .filter_map(|item| item["effort"].as_str().and_then(validate_effort))
                                .collect()
                        })
                        .filter(|v: &Vec<String>| !v.is_empty())
                        .unwrap_or_else(default_efforts);
                    let default_effort = entry["default_reasoning_level"]
                        .as_str()
                        .and_then(validate_effort)
                        .or_else(|| cfg_effort.clone())
                        .or_else(|| Some("medium".into()));
                    if let Some(existing) = models.iter_mut().find(|item| item.id == slug) {
                        existing.label = label;
                        existing.default_effort = default_effort;
                        existing.efforts = efforts;
                    } else {
                        models.push(CliModelInfo {
                            id: slug,
                            label,
                            default_effort,
                            efforts,
                        });
                    }
                }
            }
        }
    }

    if models.is_empty() {
        for (id, label) in [
            ("gpt-5.4", "GPT-5.4"),
            ("gpt-5.3-codex", "GPT-5.3 Codex"),
            ("gpt-5.4-mini", "GPT-5.4 Mini"),
        ] {
            models.push(CliModelInfo {
                id: id.into(),
                label: label.into(),
                default_effort: Some("medium".into()),
                efforts: default_efforts(),
            });
        }
    }

    (cfg_model, models)
}

fn discover_agy_models(
    exe: Option<&Path>,
    status: ClientStatus,
    home: &Path,
) -> (Option<String>, Vec<CliModelInfo>) {
    let settings_path = home
        .join(".gemini")
        .join("antigravity-cli")
        .join("settings.json");
    let mut default_model: Option<String> = None;
    if let Ok(bytes) = std::fs::read(&settings_path) {
        if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
            default_model = val["model"]
                .as_str()
                .or_else(|| val.pointer("/agent/model").and_then(Value::as_str))
                .and_then(validate_model_id);
        }
    }
    let efforts = vec![
        "low".to_owned(),
        "medium".to_owned(),
        "high".to_owned(),
        "xhigh".to_owned(),
    ];
    let mut models: Vec<CliModelInfo> = Vec::new();
    if status == ClientStatus::Ready {
        if let Some(agy_exe) = exe {
            if let ProbeOutcome::Finished {
                success: true,
                output,
            } = run_with_timeout(agy_exe, &["models"], home, PROBE_TIMEOUT)
            {
                for line in output.lines() {
                    let trimmed = line.trim().trim_start_matches(['*', '-']).trim();
                    if trimmed.is_empty()
                        || trimmed.starts_with("Available")
                        || trimmed.starts_with("Default")
                        || trimmed.starts_with("Model")
                        || trimmed.starts_with("─")
                        || trimmed.starts_with("=")
                    {
                        continue;
                    }
                    let token = trimmed.split_whitespace().next().unwrap_or("");
                    if let Some(id) = validate_model_id(token) {
                        if (id.starts_with("gemini-") || id.starts_with("claude-"))
                            && !models.iter().any(|m| m.id == id)
                        {
                            models.push(CliModelInfo {
                                id: id.clone(),
                                label: id,
                                default_effort: None,
                                efforts: efforts.clone(),
                            });
                        }
                    }
                }
            }
        }
    }
    if models.is_empty() {
        let presets = [
            ("gemini-4-neon-high", "Gemini Neon (High)"),
            ("gemini-4-neon-medium", "Gemini Neon (Medium)"),
            ("gemini-4-carbon-high", "Gemini Carbon (High)"),
            ("gemini-4-carbon-medium", "Gemini Carbon (Medium)"),
            ("gemini-helium-high", "Gemini Helium (High)"),
            ("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
            ("claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"),
            ("claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
        ];
        models = presets
            .into_iter()
            .map(|(id, label)| CliModelInfo {
                id: id.into(),
                label: label.into(),
                default_effort: None,
                efforts: efforts.clone(),
            })
            .collect();
    }
    if let Some(ref def) = default_model {
        if !models.iter().any(|m| &m.id == def) {
            models.insert(
                0,
                CliModelInfo {
                    id: def.clone(),
                    label: def.clone(),
                    default_effort: None,
                    efforts,
                },
            );
        }
    }
    (default_model, models)
}

fn parse_grok_models_output(home: &Path, probe_output: Option<&str>) -> (Option<String>, Vec<CliModelInfo>) {
    let mut default_model: Option<String> = None;
    let mut models: Vec<CliModelInfo> = Vec::new();
    let efforts = vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()];

    if let Ok(raw_cfg) = std::fs::read_to_string(home.join(".grok").join("config.toml")) {
        if let Ok(table) = raw_cfg.parse::<toml::Table>() {
            default_model = table
                .get("model")
                .and_then(toml::Value::as_str)
                .and_then(validate_model_id);
        }
    }

    if let Some(text) = probe_output {
        for line in text.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("Default model:") {
                if let Some(id) = validate_model_id(rest) {
                    default_model = Some(id);
                }
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("* ").or_else(|| trimmed.strip_prefix("- ")) {
                let token = rest.split_whitespace().next().unwrap_or("");
                if let Some(id) = validate_model_id(token) {
                    if !models.iter().any(|m| m.id == id) {
                        models.push(CliModelInfo {
                            id: id.clone(),
                            label: id,
                            default_effort: Some("medium".into()),
                            efforts: efforts.clone(),
                        });
                    }
                }
            }
        }
    }

    if let Some(ref def) = default_model {
        if !models.iter().any(|m| &m.id == def) {
            models.insert(
                0,
                CliModelInfo {
                    id: def.clone(),
                    label: def.clone(),
                    default_effort: Some("medium".into()),
                    efforts: efforts.clone(),
                },
            );
        }
    }

    if models.is_empty() {
        for id in ["grok-4.7", "grok-4.6", "grok-4.5"] {
            models.push(CliModelInfo {
                id: id.into(),
                label: id.into(),
                default_effort: Some("medium".into()),
                efforts: efforts.clone(),
            });
        }
    }
    (default_model, models)
}

fn probe_client(cli: CliId, home: &Path) -> ClientInfo {
    let skills_dir = cli.skills_dir(home).display().to_string();
    let permission_modes = native_permission_modes(cli);
    let Some(exe) = find_cli_executable(cli, home) else {
        return ClientInfo {
            id: cli,
            label: cli.label().to_owned(),
            status: ClientStatus::NotInstalled,
            version: None,
            executable: None,
            login_command: cli.login_command().to_owned(),
            skills_dir,
            detail: format!("未检测到本机 {}", cli.label()),
            default_model: None,
            models: Vec::new(),
            permission_modes,
        };
    };

    let version = match run_with_timeout(&exe, &["--version"], home, PROBE_TIMEOUT) {
        ProbeOutcome::Finished { success: true, output } => output
            .lines()
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(80).collect()),
        _ => None,
    };

    let probe_args: &[&str] = match cli {
        CliId::Codex => &["login", "status"],
        CliId::Agy => &["login", "--status"],
        CliId::Grok => &["models"],
    };

    let mut grok_output: Option<String> = None;
    let (status, detail) = match run_with_timeout(&exe, probe_args, home, PROBE_TIMEOUT) {
        ProbeOutcome::Finished { success, output } => {
            let st = classify_login_probe(cli, success, &output);
            if cli == CliId::Grok {
                grok_output = Some(output);
            }
            let msg = match st {
                ClientStatus::Ready => format!("{} 已就绪", cli.label()),
                ClientStatus::NeedsLogin => format!(
                    "已检测到本机 {}，当前尚未登录账号。请完成官方登录后继续对话。",
                    cli.label()
                ),
                ClientStatus::NotInstalled => format!("未检测到本机 {}", cli.label()),
                ClientStatus::ProbeTimeout => "状态检查超时，可点击重试".to_owned(),
            };
            (st, msg)
        }
        ProbeOutcome::Timeout => (
            ClientStatus::ProbeTimeout,
            "状态检查超时，可点击重试".to_owned(),
        ),
        ProbeOutcome::SpawnFailed(_) => (
            ClientStatus::NeedsLogin,
            format!("无法检测 {} 登录状态，请在终端完成登录检查。", cli.label()),
        ),
    };

    let (default_model, models) = match cli {
        CliId::Codex => discover_codex_models(home),
        CliId::Agy => discover_agy_models(Some(&exe), status, home),
        CliId::Grok => parse_grok_models_output(home, grok_output.as_deref()),
    };

    ClientInfo {
        id: cli,
        label: cli.label().to_owned(),
        status,
        version,
        executable: Some(exe.display().to_string()),
        login_command: cli.login_command().to_owned(),
        skills_dir,
        detail,
        default_model,
        models,
        permission_modes,
    }
}

/// 仅接受枚举 CliId，查找本机已校验绝对路径可执行文件，零用户输入拼接安全拉起终端执行 `<exe> login`。
pub(crate) fn open_login_terminal(cli: CliId, app_data: &Path, home: &Path) -> Result<Value, String> {
    let exe = find_cli_executable(cli, home)
        .ok_or_else(|| format!("未检测到本机 {}，请先安装后再尝试登录。", cli.label()))?;
    let exe_str = exe
        .to_str()
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        .ok_or("本机 CLI 路径无效")?;

    #[cfg(target_os = "macos")]
    {
        let tmp_dir = app_data.join("tmp");
        std::fs::create_dir_all(&tmp_dir).map_err(|_| "无法创建临时启动目录")?;
        let script_path = tmp_dir.join(format!("login-{}.command", cli.as_str()));
        let escaped = exe_str.replace('\'', "'\\''");
        let content = format!("#!/bin/sh\nexec '{}' login\n", escaped);
        atomic_write_file(&script_path, content.as_bytes()).map_err(|_| "无法写入终端登录脚本")?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "无法设置终端登录脚本权限")?;
        let status = Command::new("/usr/bin/open")
            .args(["-a", "Terminal"])
            .arg(&script_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| "无法打开系统终端")?;
        if !status.success() {
            return Err("系统终端未能启动，请复制命令后手动执行。".into());
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = app_data;
        let mut launcher = Command::new("cmd.exe");
        launcher
            .args([
                "/c",
                "start",
                "",
                "cmd.exe",
                "/k",
                "call \"%WB_LOGIN_EXE%\" login",
            ])
            .env("WB_LOGIN_EXE", exe_str)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000); // CREATE_NO_WINDOW for outer launcher; `start` opens visible console
        let status = launcher.status().map_err(|_| "无法打开系统终端")?;
        if !status.success() {
            return Err("系统终端未能启动，请复制命令后手动执行。".into());
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app_data, exe_str);
        return Err("当前平台请复制登录命令并在终端中手动执行。".into());
    }

    let summary = format!("已在系统终端中启动 {} 登录流程。", cli.label());
    Ok(json!({
        "ok": true,
        "cli": cli.as_str(),
        "loginCommand": cli.login_command(),
        "detail": summary,
        "message": summary,
    }))
}

pub(crate) fn build_turn_command(
    cli: CliId,
    exe: &Path,
    cwd: &Path,
    overrides: &TurnOverrides,
    cli_session_id: Option<&str>,
    home: &Path,
) -> Command {
    let mut cmd = Command::new(exe);
    cmd.current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    apply_safe_env(&mut cmd, home);

    let perm = overrides
        .permission_mode
        .as_deref()
        .and_then(|raw| normalize_permission_mode(cli, raw));
    let model = overrides.model.as_deref().and_then(validate_model_id);
    let effort = overrides.effort.as_deref().and_then(validate_effort);
    let validated_resume = cli_session_id.and_then(validate_session_id);
    let resuming = validated_resume.as_deref();

    match cli {
        CliId::Codex => {
            cmd.arg("exec");
            if let Some(session_id) = resuming {
                cmd.arg("resume").arg(session_id);
            }
            cmd.arg("--json").arg("--skip-git-repo-check");
            // 默认零附加权限参数，原样沿用本机 ~/.codex/config.toml；
            // 若用户显式选了单会话原生档位，续聊走 `codex exec resume` 兼容的 `-c` 键。
            if let Some(p) = perm {
                if resuming.is_some() {
                    match p {
                        "read-only" => {
                            cmd.args(["-c", "sandbox_mode=\"read-only\""]);
                        }
                        "workspace-write" => {
                            cmd.args(["-c", "sandbox_mode=\"workspace-write\""]);
                        }
                        "approve-for-me" => {
                            cmd.args([
                                "-c",
                                "sandbox_mode=\"workspace-write\"",
                                "-c",
                                "approvals_reviewer=\"auto_review\"",
                            ]);
                        }
                        _ => {}
                    }
                } else {
                    match p {
                        "read-only" => {
                            cmd.args(["--sandbox", "read-only"]);
                        }
                        "workspace-write" => {
                            cmd.args(["--sandbox", "workspace-write"]);
                        }
                        "approve-for-me" => {
                            cmd.arg("--approve-for-me");
                        }
                        _ => {}
                    }
                }
            }
            if let Some(ref m) = model {
                cmd.args(["-m", m.as_str()]);
            }
            if let Some(ref e) = effort {
                cmd.arg("-c")
                    .arg(format!("model_reasoning_effort=\"{e}\""));
            }
            cmd.arg("-");
        }
        CliId::Agy => {
            cmd.args([
                "--print",
                "--no-server",
                "--input-format",
                "text",
                "--output-format",
                "stream-json",
            ]);
            if let Some(p) = perm {
                cmd.args(["--mode", p]);
            }
            if let Some(ref m) = model {
                cmd.args(["--model", m.as_str()]);
            }
            if let Some(ref e) = effort {
                cmd.args(["--effort", e.as_str()]);
            }
            if let Some(session_id) = resuming {
                cmd.args(["--conversation", session_id]);
            }
        }
        CliId::Grok => {
            cmd.args(["-p", "--output-format", "stream-json", "--cwd"])
                .arg(cwd);
            if let Some(p) = perm {
                if p == "always-approve" {
                    cmd.arg("--always-approve");
                } else {
                    cmd.args(["--permission-mode", p]);
                }
            }
            if let Some(ref m) = model {
                cmd.args(["-m", m.as_str()]);
            }
            if let Some(ref e) = effort {
                cmd.args(["--reasoning-effort", e.as_str()]);
            }
            if let Some(session_id) = resuming {
                cmd.args(["--resume", session_id]);
            }
        }
    }
    cmd
}

#[derive(Debug, Default)]
pub(crate) struct ParsedStreamEvent {
    pub(crate) session_id: Option<String>,
    pub(crate) delta: Option<String>,
    pub(crate) final_text: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) needs_login: bool,
}

pub(crate) fn looks_like_auth_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("not logged in")
        || lower.contains("not signed in")
        || lower.contains("not authenticated")
        || lower.contains("unauthenticated")
        || lower.contains("authentication failed")
        || lower.contains("unauthorized")
        || lower.contains("401")
        || lower.contains("login required")
}

pub(crate) fn parse_stream_line(cli: CliId, line: &str) -> ParsedStreamEvent {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return ParsedStreamEvent::default();
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        let mut ev = ParsedStreamEvent::default();
        if looks_like_auth_error(trimmed) {
            ev.needs_login = true;
            ev.error = Some(format!(
                "{} 登录状态已失效，请重新登录后继续。",
                cli.label()
            ));
        }
        return ev;
    };

    let mut ev = ParsedStreamEvent::default();

    // 提取三端通用 session/thread/conversation ID
    for ptr in [
        "/thread_id",
        "/threadId",
        "/session_id",
        "/sessionId",
        "/conversation_id",
        "/conversationId",
        "/thread/id",
    ] {
        if let Some(id) = val.pointer(ptr).and_then(Value::as_str).and_then(validate_session_id) {
            ev.session_id = Some(id);
            break;
        }
    }

    let kind = val["type"].as_str().unwrap_or("");
    match kind {
        "error" | "turn.failed" => {
            let msg = val["message"]
                .as_str()
                .or_else(|| val.pointer("/error/message").and_then(Value::as_str))
                .or_else(|| val["error"].as_str())
                .unwrap_or("执行失败");
            ev.needs_login = looks_like_auth_error(msg);
            ev.error = Some(msg.to_owned());
        }
        "item.completed" | "item.updated" => {
            if let Some(item) = val.get("item") {
                let item_type = item["type"].as_str().unwrap_or("");
                if matches!(item_type, "agent_message" | "agentMessage" | "message") {
                    if let Some(text) = item["text"].as_str().filter(|s| !s.is_empty()) {
                        ev.final_text = Some(text.to_owned());
                    }
                }
            }
        }
        "item.delta" | "agent_message.delta" | "content_block_delta" | "text" => {
            let delta = val["data"]
                .as_str()
                .or_else(|| val["delta"].as_str())
                .or_else(|| val.pointer("/delta/text").and_then(Value::as_str))
                .or_else(|| val["text"].as_str());
            if let Some(d) = delta.filter(|s| !s.is_empty()) {
                ev.delta = Some(d.to_owned());
            }
        }
        "thinking" | "reasoning" | "system" | "user" | "tool_call" | "tool_use" | "tool_result"
        | "retry" | "turn.started" | "thread.started" | "turn.completed" => {}
        "assistant" => {
            if let Some(text) = val["text"]
                .as_str()
                .or_else(|| val.pointer("/message/content").and_then(Value::as_str))
            {
                if !text.is_empty() {
                    ev.final_text = Some(text.to_owned());
                }
            } else if let Some(blocks) = val.pointer("/message/content").and_then(Value::as_array) {
                let joined: String = blocks
                    .iter()
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("");
                if !joined.is_empty() {
                    ev.final_text = Some(joined);
                }
            }
        }
        "result" => {
            if val["is_error"].as_bool() == Some(true) {
                let msg = val["result"].as_str().unwrap_or("执行失败");
                ev.needs_login = looks_like_auth_error(msg);
                ev.error = Some(msg.to_owned());
            } else if let Some(text) = val["result"].as_str().filter(|s| !s.is_empty()) {
                ev.final_text = Some(text.to_owned());
            }
        }
        _ => {
            if let Some(delta) = val["delta"].as_str().filter(|s| !s.is_empty()) {
                ev.delta = Some(delta.to_owned());
            } else if let Some(text) = val["text"].as_str().filter(|s| !s.is_empty()) {
                ev.delta = Some(text.to_owned());
            }
        }
    }
    ev
}

pub(crate) fn open_in_browser(verified: &tauri::Url) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if Command::new("/usr/bin/open")
            .arg(verified.as_str())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
        {
            return Ok(());
        }
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let action = [111, 112, 101, 110, 0];
        let url: Vec<u16> = verified.as_str().encode_utf16().chain([0]).collect();
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                action.as_ptr(),
                url.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        };
        if result as isize > 32 {
            return Ok(());
        }
    }
    Err("无法打开默认浏览器，请检查系统浏览器设置".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grok_login_probe_distinguishes_unauthenticated_zero_exit() {
        let unauth = "You are not authenticated.\n\nDefault model: grok-4.6\nAvailable models:\n  * grok-4.6 (default)";
        assert_eq!(
            classify_login_probe(CliId::Grok, true, unauth),
            ClientStatus::NeedsLogin
        );
        let authed = "You are logged in with grok.com.\n\nDefault model: grok-4.7\nAvailable models:\n  * grok-4.7 (default)";
        assert_eq!(
            classify_login_probe(CliId::Grok, true, authed),
            ClientStatus::Ready
        );
        assert_eq!(
            classify_login_probe(CliId::Codex, true, "Logged in using ChatGPT"),
            ClientStatus::Ready
        );
        assert_eq!(
            classify_login_probe(CliId::Codex, false, "Not logged in"),
            ClientStatus::NeedsLogin
        );
        assert_eq!(
            classify_login_probe(CliId::Agy, false, "Error: not signed in; run 'agy login'"),
            ClientStatus::NeedsLogin
        );
    }

    #[test]
    fn executable_finder_rejects_relative_and_dot_paths() {
        assert!(find_executable_in_dirs("codex", &[PathBuf::from(".")]).is_none());
        assert!(find_executable_in_dirs("./codex", &[PathBuf::from("/usr/bin")]).is_none());
        assert!(find_executable_in_dirs("../codex", &[PathBuf::from("/usr/bin")]).is_none());
    }

    #[test]
    fn safe_cli_env_excludes_sensitive_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let env = safe_cli_env(dir.path());
        assert_eq!(env.get("TERM").map(String::as_str), Some("dumb"));
        assert!(!env.contains_key("WORKBENCH_BRIDGE_TOKEN"));
        assert!(!env.contains_key("GEMINI_BRIDGE_TOKEN"));
        assert!(!env.contains_key("DEEPSEEK_API_KEY"));
    }

    #[test]
    fn preferences_round_trip_and_auto_selects_first_ready() {
        let dir = tempfile::tempdir().unwrap();
        let saved = Preferences {
            active_cli: Some(CliId::Agy),
        };
        write_preferences(dir.path(), &saved).unwrap();
        let loaded = read_preferences(dir.path());
        assert_eq!(loaded.active_cli, Some(CliId::Agy));

        let clients = vec![
            ClientInfo {
                id: CliId::Codex,
                label: "Codex".into(),
                status: ClientStatus::NeedsLogin,
                version: None,
                executable: Some("/usr/local/bin/codex".into()),
                login_command: "codex login".into(),
                skills_dir: "/tmp/.codex/skills".into(),
                detail: String::new(),
                default_model: None,
                models: Vec::new(),
                permission_modes: Vec::new(),
            },
            ClientInfo {
                id: CliId::Grok,
                label: "Grok".into(),
                status: ClientStatus::Ready,
                version: Some("grok 1.0".into()),
                executable: Some("/usr/local/bin/grok".into()),
                login_command: "grok login".into(),
                skills_dir: "/tmp/.grok/skills".into(),
                detail: String::new(),
                default_model: None,
                models: Vec::new(),
                permission_modes: Vec::new(),
            },
        ];
        assert_eq!(resolve_active_cli(None, &clients), Some(CliId::Grok));
        assert_eq!(
            resolve_active_cli(Some(CliId::Codex), &clients),
            Some(CliId::Codex)
        );
    }

    #[test]
    fn stream_line_parser_extracts_session_and_ignores_thinking() {
        let codex_started = r#"{"type":"thread.started","thread_id":"thr-123"}"#;
        let started_ev = parse_stream_line(CliId::Codex, codex_started);
        assert_eq!(started_ev.session_id.as_deref(), Some("thr-123"));
        assert!(started_ev.delta.is_none());

        let grok_thinking = r#"{"type":"thinking","subtype":"delta","text":"内部思考不应混入正文","session_id":"grok-1"}"#;
        let think_ev = parse_stream_line(CliId::Grok, grok_thinking);
        assert_eq!(think_ev.session_id.as_deref(), Some("grok-1"));
        assert!(think_ev.delta.is_none());
        assert!(think_ev.final_text.is_none());

        let grok_text = r#"{"type":"text","data":"正式回复片段"}"#;
        assert_eq!(
            parse_stream_line(CliId::Grok, grok_text).delta.as_deref(),
            Some("正式回复片段")
        );

        let codex_done = r#"{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"已完成分析"}}"#;
        assert_eq!(
            parse_stream_line(CliId::Codex, codex_done).final_text.as_deref(),
            Some("已完成分析")
        );
        let auth_err = r#"{"type":"error","message":"401 Unauthorized: not logged in"}"#;
        let parsed = parse_stream_line(CliId::Agy, auth_err);
        assert!(parsed.needs_login);
        assert!(parsed.error.is_some());
    }

    #[test]
    fn build_turn_command_defaults_to_native_cli_config_and_supports_resume() {
        let home = tempfile::tempdir().unwrap();
        let default_cmd = build_turn_command(
            CliId::Codex,
            Path::new("/usr/local/bin/codex"),
            home.path(),
            &TurnOverrides::default(),
            Some("11111111-1111-1111-1111-111111111111"),
            home.path(),
        );
        let args: Vec<String> = default_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            vec![
                "exec",
                "resume",
                "11111111-1111-1111-1111-111111111111",
                "--json",
                "--skip-git-repo-check",
                "-"
            ]
        );

        let override_cmd = build_turn_command(
            CliId::Codex,
            Path::new("/usr/local/bin/codex"),
            home.path(),
            &TurnOverrides {
                permission_mode: Some("read-only".into()),
                model: Some("gpt-5.4".into()),
                effort: Some("high".into()),
            },
            Some("11111111-1111-1111-1111-111111111111"),
            home.path(),
        );
        let override_args: Vec<String> = override_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(!override_args.contains(&"--sandbox".to_owned()));
        assert!(override_args.contains(&"sandbox_mode=\"read-only\"".to_owned()));
        assert!(override_args.contains(&"-m".to_owned()));
        assert!(override_args.contains(&"gpt-5.4".to_owned()));
        assert!(override_args.contains(&"model_reasoning_effort=\"high\"".to_owned()));

        assert!(validate_session_id("--malicious-flag").is_none());
        assert!(validate_session_id("-c").is_none());
        assert_eq!(
            validate_session_id("01a2a8bc-f118-7511-a915-b16f5fac08dd").as_deref(),
            Some("01a2a8bc-f118-7511-a915-b16f5fac08dd")
        );
        assert!(ENV_ALLOWLIST.contains(&"SYSTEMROOT"));
        assert!(ENV_ALLOWLIST.contains(&"COMSPEC"));
    }
}
