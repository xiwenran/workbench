use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const CACHE_TTL: Duration = Duration::from_secs(30);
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ExecutionMode {
    #[default]
    Plan,
    Auto,
}

impl ExecutionMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Auto => "auto",
        }
    }

    pub(crate) fn from_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "plan" => Some(Self::Plan),
            "auto" => Some(Self::Auto),
            _ => None,
        }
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
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preferences {
    #[serde(default)]
    pub(crate) active_cli: Option<CliId>,
    #[serde(default)]
    pub(crate) execution_mode: ExecutionMode,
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
            "executionMode": prefs.execution_mode.as_str(),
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
            "executionMode": prefs.execution_mode.as_str(),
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
        let fresh: Vec<ClientInfo> = CliId::ALL
            .into_iter()
            .map(|id| probe_client(id, home))
            .collect();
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
        execution_mode: Option<ExecutionMode>,
    ) -> Result<Value, String> {
        let mut prefs = read_preferences(app_data);
        if let Some(selected) = cli {
            prefs.active_cli = Some(selected);
        }
        if let Some(mode) = execution_mode {
            prefs.execution_mode = mode;
        }
        write_preferences(app_data, &prefs)?;
        Ok(self.snapshot(app_data, home, false))
    }

    pub(crate) fn resolve_for_turn(
        &self,
        app_data: &Path,
        home: &Path,
        requested_cli: Option<CliId>,
        requested_mode: Option<ExecutionMode>,
    ) -> Result<(ClientInfo, ExecutionMode), (u16, &'static str, String)> {
        let clients = self.probe_all(home, false);
        let prefs = read_preferences(app_data);
        let mode = requested_mode.unwrap_or(prefs.execution_mode);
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
            ClientStatus::Ready => Ok((client, mode)),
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
                    Ok((client, mode))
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

fn probe_client(cli: CliId, home: &Path) -> ClientInfo {
    let skills_dir = cli.skills_dir(home).display().to_string();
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

    let (status, detail) = match run_with_timeout(&exe, probe_args, home, PROBE_TIMEOUT) {
        ProbeOutcome::Finished { success, output } => {
            let st = classify_login_probe(cli, success, &output);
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

    ClientInfo {
        id: cli,
        label: cli.label().to_owned(),
        status,
        version,
        executable: Some(exe.display().to_string()),
        login_command: cli.login_command().to_owned(),
        skills_dir,
        detail,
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
    mode: ExecutionMode,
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

    match cli {
        CliId::Codex => {
            cmd.arg("exec");
            if let Some(session_id) = cli_session_id.filter(|s| !s.trim().is_empty()) {
                cmd.arg("resume").arg(session_id);
            }
            cmd.arg("--json").arg("--skip-git-repo-check");
            match mode {
                ExecutionMode::Plan => {
                    cmd.args(["--sandbox", "read-only"]);
                }
                ExecutionMode::Auto => {
                    cmd.arg("--full-auto");
                }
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
                "--mode",
                mode.as_str(),
            ]);
            if let Some(session_id) = cli_session_id.filter(|s| !s.trim().is_empty()) {
                cmd.args(["--conversation", session_id]);
            }
        }
        CliId::Grok => {
            cmd.args(["-p", "--output-format", "stream-json", "--cwd"])
                .arg(cwd);
            match mode {
                ExecutionMode::Plan => {
                    cmd.args(["--sandbox", "enabled"]);
                }
                ExecutionMode::Auto => {
                    cmd.arg("--always-approve");
                }
            }
            if let Some(session_id) = cli_session_id.filter(|s| !s.trim().is_empty()) {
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
        if let Some(id) = val.pointer(ptr).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            ev.session_id = Some(id.to_owned());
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
        "item.delta" | "agent_message.delta" | "content_block_delta" => {
            let delta = val["delta"]
                .as_str()
                .or_else(|| val.pointer("/delta/text").and_then(Value::as_str))
                .or_else(|| val["text"].as_str());
            if let Some(d) = delta.filter(|s| !s.is_empty()) {
                ev.delta = Some(d.to_owned());
            }
        }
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
            execution_mode: ExecutionMode::Auto,
        };
        write_preferences(dir.path(), &saved).unwrap();
        let loaded = read_preferences(dir.path());
        assert_eq!(loaded.active_cli, Some(CliId::Agy));
        assert_eq!(loaded.execution_mode, ExecutionMode::Auto);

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
            },
        ];
        assert_eq!(resolve_active_cli(None, &clients), Some(CliId::Grok));
        assert_eq!(
            resolve_active_cli(Some(CliId::Codex), &clients),
            Some(CliId::Codex)
        );
    }

    #[test]
    fn stream_line_parser_extracts_session_and_deltas() {
        let codex_started = r#"{"type":"thread.started","thread_id":"thr-123"}"#;
        assert_eq!(
            parse_stream_line(CliId::Codex, codex_started).session_id.as_deref(),
            Some("thr-123")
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
}
