use crate::{
    file_identity::identify,
    workspace::{read_scoped_bytes, Workspace},
};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use hyper::{header, Method, Response, StatusCode, Uri};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    error::Error,
    fs,
    io::{ErrorKind, Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const STATUS_PATH: &str = "/api/workspace/environment";
const GIT_ERROR: &str = "Git 工作目录状态暂不可读取";
const MAX_OUTPUT: u64 = 2 * 1024 * 1024;
const DIRECTORY_OPEN_PLATFORM: Option<&str> = if cfg!(windows) {
    Some("windows")
} else if cfg!(target_os = "macos") {
    Some("macos")
} else {
    None
};
#[path = "workspace_git_write.rs"]
mod write;
pub(crate) use write::{apply, prepare, MutationPlan};

pub(super) struct ConversationWorktree {
    source: Directory,
    source_scope: RepoScope,
    target: Directory,
    target_scope: RepoScope,
    target_identity: crate::file_identity::Identity,
}

impl ConversationWorktree {
    pub(super) fn cwd(&self) -> &Path {
        &self.target.cwd
    }

    pub(super) fn identity(&self) -> &crate::file_identity::Identity {
        &self.target_identity
    }

    pub(super) fn verify(&self) -> Result<(), String> {
        if !crate::file_identity::matches_directory(self.cwd(), &self.target_identity)
            || repository_scope(&self.source).ok().flatten().as_ref() != Some(&self.source_scope)
            || repository_scope(&self.target).ok().flatten().as_ref() != Some(&self.target_scope)
        {
            return Err("工作树已变化，请重新选择".into());
        }
        Ok(())
    }
}

pub(super) fn conversation_worktree(
    workspace: &Workspace,
    from: &str,
    target: &str,
) -> Result<ConversationWorktree, String> {
    let invalid = "只能从已登记的 Git 目录选择同仓库的其他工作树";
    let resolve = |path: &str| {
        if path.len() > 4096 || path.chars().any(char::is_control) {
            return Err(invalid);
        }
        authorized_directory(workspace, Path::new(path))
            .map_err(|_| invalid)?
            .ok_or(invalid)
    };
    let source = resolve(from)?;
    let target = resolve(target)?;
    let primary = |directory: &Directory| {
        directory
            .link
            .as_ref()
            .map(|link| link.primary.clone())
            .unwrap_or_else(|| directory.cwd.clone())
    };
    if source.cwd == target.cwd || primary(&source) != primary(&target) {
        return Err(invalid.into());
    }
    let scope = |directory: &Directory| {
        repository_scope(directory)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| invalid.to_owned())
    };
    let source_scope = scope(&source)?;
    let target_scope = scope(&target)?;
    let target_identity = crate::file_identity::open_read_only(&target.cwd)
        .and_then(|file| identify(&file))
        .map_err(|_| "目标工作树暂不可用")?;
    Ok(ConversationWorktree {
        source,
        source_scope,
        target,
        target_scope,
        target_identity,
    })
}

pub(super) fn open_directory(workspace: &Workspace, cwd: &str, target: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        if target != "explorer" {
            return Err("打开方式无效".into());
        }
        return open_verified_directory(workspace, cwd, open_in_explorer);
    }
    #[cfg(target_os = "macos")]
    return open_directory_with(workspace, cwd, target, |path, flag, app| {
        let mut command = Command::new("/usr/bin/open");
        command.current_dir("/").args([flag, app]).arg(path);
        match run_command_with_timeout(command, Duration::from_secs(10)) {
            Ok(result) if result.success => Ok(()),
            _ => Err("未能打开目录，请确认相应应用已安装".into()),
        }
    });
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (workspace, cwd, target);
        Err("当前平台不支持从工作台打开目录".into())
    }
}

#[cfg(windows)]
fn open_in_explorer(path: &Path) -> Result<(), String> {
    use std::{
        os::windows::ffi::OsStrExt,
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE},
        UI::Shell::ShellExecuteW,
    };
    let folder: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let verb: Vec<u16> = "explore".encode_utf16().chain([0]).collect();
    // Shell handlers may require an initialized COM apartment on the blocking worker.
    let init = unsafe {
        CoInitializeEx(null(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32)
    };
    if init < 0 {
        return Err("无法连接 Windows 文件资源管理器".into());
    }
    let result = unsafe {
        let result = ShellExecuteW(null_mut(), verb.as_ptr(), folder.as_ptr(), null(), null(), 1);
        CoUninitialize();
        result
    };
    if result as isize <= 32 {
        return Err("Windows 文件资源管理器未能打开此目录".into());
    }
    Ok(())
}

pub(super) fn reveal_path(workspace: &Workspace, raw: &str) -> Result<(), String> {
    #[cfg(any(windows, target_os = "macos"))]
    return reveal_path_with(workspace, raw, |path| {
        #[cfg(target_os = "macos")]
        let mut command = {
            let mut command = Command::new("/usr/bin/open");
            command.arg("-R").arg(path);
            command
        };
        #[cfg(windows)]
        let mut command = {
            let mut command = Command::new("explorer.exe");
            command.arg(format!("/select,{}", path.display()));
            command
        };
        #[cfg(target_os = "macos")]
        command.current_dir("/");
        match run_command_with_timeout(command, Duration::from_secs(10)) {
            Ok(result) if result.success => Ok(()),
            _ => Err("文件管理器未能定位此项目".into()),
        }
    });
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (workspace, raw);
        Err("当前平台不支持定位文件或文件夹".into())
    }
}

#[cfg(any(test, windows, target_os = "macos"))]
fn reveal_path_with(
    workspace: &Workspace,
    raw: &str,
    reveal: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let requested = Path::new(raw);
    if !requested.is_absolute() || raw.len() > 4096 || raw.chars().any(char::is_control) {
        return Err("文件路径无效".into());
    }
    let path = dunce::canonicalize(requested).map_err(|_| "找不到要定位的文件或文件夹")?;
    let file = crate::file_identity::open_read_only(&path).map_err(|_| "无法核对要定位的路径")?;
    let original = identify(&file).map_err(|_| "无法核对要定位的路径")?;
    let mut approved_root = None;
    for root in path.ancestors().filter(|path| path.is_dir()) {
        if authorized_directory(workspace, root).map_err(|_| "无法核对项目目录")?.is_some() {
            approved_root = Some(root);
            break;
        }
    }
    let root = approved_root.ok_or("只能定位已登记工作目录中的文件或文件夹")?;
    open_verified_directory(workspace, root.to_str().ok_or("工作目录格式无效")?, |current| {
        if !path.starts_with(current)
            || !crate::file_identity::open_read_only(&path).and_then(|file| identify(&file))
                .is_ok_and(|observed| observed == original)
        {
            return Err("要定位的路径已变化，请重新选择".into());
        }
        reveal(&path)
    })
}

#[cfg(any(test, target_os = "macos"))]
fn open_directory_with(
    workspace: &Workspace,
    cwd: &str,
    target: &str,
    launch: impl FnOnce(&Path, &str, &str) -> Result<(), String>,
) -> Result<(), String> {
    let (flag, app) = match target {
        "cursor" => ("-a", "Cursor"),
        "vscode" => ("-a", "Visual Studio Code"),
        "terminal" => ("-b", "com.apple.Terminal"),
        "finder" => ("-b", "com.apple.finder"),
        _ => return Err("打开方式无效".into()),
    };
    open_verified_directory(workspace, cwd, |path| launch(path, flag, app))
}

#[cfg(any(test, windows, target_os = "macos"))]
fn open_verified_directory(
    workspace: &Workspace,
    cwd: &str,
    launch: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    if cwd.len() > 4096 || cwd.chars().any(char::is_control) {
        return Err("工作目录参数无效".into());
    }
    let directory = authorized_directory(workspace, Path::new(cwd))
        .map_err(|_| "无法核对这个工作目录")?
        .ok_or("请先登记这个工作目录")?;
    let root = Dir::open_ambient_dir(&directory.cwd, ambient_authority())
        .map_err(|_| "工作目录暂不可用")?;
    let identity = identify(
        &root
            .try_clone()
            .map_err(|_| "工作目录暂不可用")?
            .into_std_file(),
    )
    .map_err(|_| "工作目录暂不可用")?;
    if let Some(link) = directory.link.as_ref() {
        linked_metadata(&root, &directory.cwd, link)
            .map_err(|_| "关联工作树与主仓的记录已变化，请刷新")?;
    }
    if !crate::file_identity::matches_directory(&directory.cwd, &identity) {
        return Err("工作目录已变化，请刷新".into());
    }
    launch(&directory.cwd)
}

pub(super) fn route(method: &Method, path: &str) -> bool {
    method == Method::GET && path == STATUS_PATH
}

pub(super) async fn handle(
    backend: std::sync::Arc<super::Backend>,
    uri: &Uri,
) -> Response<super::Body> {
    let parsed = tauri::Url::parse(&format!("http://localhost{uri}")).ok();
    let mut query = parsed
        .as_ref()
        .into_iter()
        .flat_map(tauri::Url::query_pairs);
    let cwd = query
        .next()
        .filter(|(key, value)| key == "cwd" && value.len() <= 4096 && !value.contains('\0'));
    if query.next().is_some() || cwd.is_none() {
        return reply(StatusCode::BAD_REQUEST, json!({"error":"工作目录参数无效"}));
    }
    let (_, cwd) = cwd.unwrap();
    let path = PathBuf::from(cwd.into_owned());
    tokio::task::spawn_blocking(move || {
        let result = authorized_directory(&backend.workspace, &path);
        match result {
            Ok(Some(cwd)) => match snapshot(&cwd) {
                Ok(data) => reply(StatusCode::OK, data),
                Err(error) => reply(
                    StatusCode::SERVICE_UNAVAILABLE,
                    json!({"error":error.to_string()}),
                ),
            },
            Ok(None) => reply(
                StatusCode::FORBIDDEN,
                json!({"error":"请先登记这个工作目录"}),
            ),
            Err(_) => reply(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error":"工作目录登记暂不可读取"}),
            ),
        }
    })
    .await
    .unwrap_or_else(|_| {
        reply(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":GIT_ERROR}),
        )
    })
}

fn reply(code: StatusCode, value: Value) -> Response<super::Body> {
    let mut response = super::json_response(code, value);
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

fn authorized_directory(
    workspace: &Workspace,
    candidate: &Path,
) -> Result<Option<Directory>, Box<dyn Error>> {
    if !candidate.is_absolute() {
        return Ok(None);
    }
    let Ok(cwd) = dunce::canonicalize(candidate) else {
        return Ok(None);
    };
    if !cwd.is_dir() {
        return Ok(None);
    }
    let directories = workspace.directories()?;
    let projects = workspace.projects()?;
    let mut roots: HashSet<_> = directories["directories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["status"] == "available")
        .filter_map(|row| row["cwd"].as_str())
        .chain(
            projects
                .iter()
                .filter(|row| row["status"] != "missing")
                .filter_map(|row| row["path"].as_str()),
        )
        .filter_map(|path| dunce::canonicalize(path).ok())
        .collect();
    roots.extend(
        workspace
            .registered_business_paths()?
            .iter()
            .filter_map(|path| dunce::canonicalize(path).ok()),
    );
    if roots.contains(&cwd)
        && !fs::symlink_metadata(cwd.join(".git")).is_ok_and(|info| info.is_file())
    {
        return Ok(Some(Directory { cwd, link: None }));
    }
    let mut found = None;
    for primary in roots {
        if primary == cwd {
            continue;
        }
        if let Some(name) = worktree_registration(&primary, &cwd)? {
            if found.is_some() {
                return Err("有多个仓库登记了同一个关联工作树".into());
            }
            found = Some(Linked { primary, name });
        }
    }
    Ok(found.map(|link| Directory {
        cwd,
        link: Some(link),
    }))
}

#[derive(PartialEq, Eq)]
struct Directory {
    cwd: PathBuf,
    link: Option<Linked>,
}

#[derive(PartialEq, Eq)]
struct Linked {
    primary: PathBuf,
    name: String,
}

fn worktree_registration(primary: &Path, cwd: &Path) -> Result<Option<String>, Box<dyn Error>> {
    let root = Dir::open_ambient_dir(primary, ambient_authority())?;
    let Ok(main) = root.open_dir_nofollow(".git") else {
        return Ok(None);
    };
    if !main
        .symlink_metadata("commondir")
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        return Ok(None);
    }
    let Ok(trees) = main.open_dir_nofollow("worktrees") else {
        return Ok(None);
    };
    for entry in trees.entries()? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let row = trees.open_dir_nofollow(&name)?;
        let Ok(Some(raw)) = read_scoped_bytes(&row, "gitdir", 4096) else {
            continue;
        };
        let metadata = primary.join(".git/worktrees").join(&name);
        if marker_path(&metadata, &raw, "").is_ok_and(|path| path == cwd.join(".git")) {
            return Ok(Some(name));
        }
    }
    Ok(None)
}

fn marker_path(base: &Path, data: &[u8], prefix: &str) -> Result<PathBuf, Box<dyn Error>> {
    let name = std::str::from_utf8(data)?.trim_end_matches(['\r', '\n']);
    let name = name
        .strip_prefix(prefix)
        .filter(|name| !name.is_empty() && !name.chars().any(char::is_control))
        .ok_or("Git 工作树关联格式有误")?;
    let combined = base.join(name);
    if !combined.is_absolute() {
        return Err("Git 工作树路径无效".into());
    }
    let mut canonical = PathBuf::new();
    for part in combined.components() {
        match part {
            Component::CurDir => (),
            Component::ParentDir => {
                if !canonical.pop() {
                    return Err("Git 工作树路径无效".into());
                }
            }
            other => canonical.push(other.as_os_str()),
        }
    }
    Ok(canonical)
}

fn executable() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    return Path::new("/usr/bin/git")
        .is_file()
        .then(|| PathBuf::from("/usr/bin/git"));
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86};
        return [&FOLDERID_ProgramFiles, &FOLDERID_ProgramFilesX86]
            .into_iter()
            .find_map(|folder| {
                let path = crate::profile::windows_known_folder(folder)
                    .ok()?
                    .join("Git/cmd/git.exe");
                let actual = dunce::canonicalize(&path).ok()?;
                (actual.is_file()
                    && actual
                        .to_string_lossy()
                        .eq_ignore_ascii_case(&path.to_string_lossy()))
                .then_some(actual)
            });
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    None
}

fn snapshot(directory: &Directory) -> Result<Value, Box<dyn Error>> {
    let cwd = directory.cwd.as_path();
    let Some(scope) = repository_scope(directory)? else {
        return Ok(
            json!({"cwd":cwd,"git":false,"canOpenDirectory":DIRECTORY_OPEN_PLATFORM.is_some(),"directoryOpenPlatform":DIRECTORY_OPEN_PLATFORM,"changedFiles":0,"insertions":0,"deletions":0,
            "files":[],"branch":"","detached":false,"upstream":"","ahead":0,"behind":0,"branches":[],"worktrees":[],"primaryWorktree":""}),
        );
    };
    let path = executable().ok_or("未找到系统 Git，请安装后刷新")?;
    let git = |args: &[&str], flags: &[String]| -> Result<GitOutput, Box<dyn Error>> {
        if repository_scope(directory)?.as_ref() != Some(&scope) {
            return Err("Git 仓库读取范围已变化，请刷新".into());
        }
        let result = run(&path, cwd, args, flags)?;
        if repository_scope(directory)?.as_ref() != Some(&scope) {
            return Err("Git 仓库读取范围已变化，请刷新".into());
        }
        Ok(result)
    };
    let root = git(&["rev-parse", "--show-toplevel"], &[])?;
    if !root.success {
        if root.stderr.contains("not a git repository") {
            return Ok(
                json!({"cwd":cwd,"git":false,"canOpenDirectory":DIRECTORY_OPEN_PLATFORM.is_some(),"directoryOpenPlatform":DIRECTORY_OPEN_PLATFORM,"changedFiles":0,"insertions":0,"deletions":0,
                "files":[],"branch":"","detached":false,"upstream":"","ahead":0,"behind":0,"branches":[],"worktrees":[],"primaryWorktree":""}),
            );
        }
        return Err(GIT_ERROR.into());
    }
    let top = dunce::canonicalize(root.stdout.trim_end_matches(['\r', '\n']))?;
    if top != cwd {
        return Err("请在工作台登记 Git 仓库根目录后查看状态".into());
    }
    let config = git(
        &[
            "config",
            "--null",
            "--name-only",
            "--get-regexp",
            r"^filter\..*\.(clean|smudge|process|required)$",
        ],
        &[],
    )?;
    if config.code != Some(0) && config.code != Some(1) {
        return Err(GIT_ERROR.into());
    }
    let mut disabled = Vec::new();
    let mut drivers = HashSet::new();
    for key in config.stdout.split_terminator('\0') {
        let (driver, _) = key
            .strip_prefix("filter.")
            .and_then(|key| key.rsplit_once('.'))
            .ok_or(GIT_ERROR)?;
        if driver.is_empty()
            || !driver
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err("Git 文件过滤器名称无法安全读取".into());
        }
        if drivers.insert(driver) {
            for (name, value) in [
                ("clean", ""),
                ("smudge", ""),
                ("process", ""),
                ("required", "false"),
            ] {
                disabled.extend(["-c".into(), format!("filter.{driver}.{name}={value}")]);
            }
        }
    }
    let checked = |args: &[&str]| -> Result<String, Box<dyn Error>> {
        let result = git(args, &disabled)?;
        if !result.success {
            return Err(GIT_ERROR.into());
        }
        Ok(result.stdout)
    };
    let state = checked(&[
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "-uall",
        "--ignore-submodules=all",
    ])?;
    let mut view = porcelain(&state)?;
    let ordinary = checked(&[
        "diff",
        "--shortstat",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
        "--",
    ])?;
    let cached = checked(&[
        "diff",
        "--cached",
        "--shortstat",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
        "--",
    ])?;
    let counts = |word| statistic(&ordinary, word) + statistic(&cached, word);
    view["insertions"] = counts("insertion").into();
    view["deletions"] = counts("deletion").into();
    view["branches"] =
        json!(
            checked(&["for-each-ref", "--format=%(refname:short)", "refs/heads"])?
                .lines()
                .collect::<Vec<_>>()
        );
    let trees = checked(&["worktree", "list", "--porcelain", "-z"])?;
    let worktrees = worktrees(&trees, cwd);
    view["primaryWorktree"] = worktrees
        .first()
        .map(|tree| tree["path"].clone())
        .unwrap_or(json!(""));
    view["worktrees"] = json!(worktrees);
    view["cwd"] = json!(cwd);
    view["git"] = true.into();
    view["canOpenDirectory"] = DIRECTORY_OPEN_PLATFORM.is_some().into();
    view["directoryOpenPlatform"] = json!(DIRECTORY_OPEN_PLATFORM);
    Ok(view)
}

#[derive(PartialEq, Eq)]
struct RepoScope {
    common_id: (u64, u64),
    local_id: (u64, u64),
    config: Option<Vec<u8>>,
    primary_config: Option<Vec<u8>>,
    worktree_config: Option<Vec<u8>>,
}

fn repository_scope(directory: &Directory) -> Result<Option<RepoScope>, Box<dyn Error>> {
    let cwd = directory.cwd.as_path();
    if dunce::canonicalize(cwd).ok().as_deref() != Some(cwd) {
        return Err("工作目录已变化，请刷新".into());
    }
    let dir = Dir::open_ambient_dir(cwd, ambient_authority())?;
    let (common, local) = if let Some(link) = &directory.link {
        linked_metadata(&dir, cwd, link)?
    } else {
        match dir.symlink_metadata(".git") {
            Ok(info) if info.is_dir() => (),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            _ => return Err("无法确认 Git 工作树归属".into()),
        }
        let meta = dir.open_dir_nofollow(".git")?;
        (meta.try_clone()?, meta)
    };
    if !common
        .symlink_metadata("commondir")
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        return Err("Git 公共目录在登记范围之外".into());
    }
    for name in ["HEAD", "index", "packed-refs", "shallow"] {
        for dir in [&common, &local] {
            require_regular_if_present(dir, name)?;
        }
    }
    match common.open_dir_nofollow("worktrees") {
        Ok(trees) => {
            for entry in trees.entries()? {
                let entry = entry?;
                if !entry.file_type()?.is_dir() {
                    return Err("Git 工作树登记指向其他位置".into());
                }
                let row = trees.open_dir_nofollow(entry.file_name())?;
                for label in ["gitdir", "HEAD", "locked"] {
                    require_regular_if_present(&row, label)?;
                }
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => (),
        Err(_) => return Err("Git 工作树登记不可安全读取".into()),
    }
    let objects = common.open_dir_nofollow("objects")?;
    if let Ok(info) = objects.open_dir_nofollow("info") {
        for name in ["alternates", "http-alternates"] {
            if !info
                .symlink_metadata(name)
                .is_err_and(|error| error.kind() == ErrorKind::NotFound)
            {
                return Err("Git 仓库引用了其他对象目录".into());
            }
        }
    } else if !objects
        .symlink_metadata("info")
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        return Err("Git 对象目录指向其他位置".into());
    }
    let config = scoped_config(&common, "config")?;
    let primary_config = if directory.link.is_some() {
        scoped_config(&common, "config.worktree")?
    } else {
        None
    };
    let worktree_config = scoped_config(&local, "config.worktree")?;
    let common_id = identify(&common.into_std_file())?;
    let local_id = identify(&local.into_std_file())?;
    Ok(Some(RepoScope {
        common_id: (common_id.device, common_id.inode),
        local_id: (local_id.device, local_id.inode),
        config,
        primary_config,
        worktree_config,
    }))
}

fn require_regular_if_present(dir: &Dir, name: &str) -> Result<(), Box<dyn Error>> {
    match dir.symlink_metadata(name) {
        Ok(info) if info.is_file() => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        _ => Err("Git 元数据指向其他位置".into()),
    }
}

fn linked_metadata(tree: &Dir, cwd: &Path, link: &Linked) -> Result<(Dir, Dir), Box<dyn Error>> {
    let error = "关联工作树与已登记主仓的双向记录不一致";
    if dunce::canonicalize(&link.primary).ok().as_ref() != Some(&link.primary) {
        return Err(error.into());
    }
    let main = Dir::open_ambient_dir(&link.primary, ambient_authority())?;
    let common = main.open_dir_nofollow(".git")?;
    let trees = common.open_dir_nofollow("worktrees")?;
    let local = trees.open_dir_nofollow(&link.name)?;
    let meta_path = link.primary.join(".git/worktrees").join(&link.name);
    let forward = read_scoped_bytes(tree, ".git", 4096)?.ok_or(error)?;
    let backward = read_scoped_bytes(&local, "gitdir", 4096)?.ok_or(error)?;
    let shared = read_scoped_bytes(&local, "commondir", 4096)?.ok_or(error)?;
    if marker_path(cwd, &forward, "gitdir: ")? != meta_path
        || marker_path(&meta_path, &backward, "")? != cwd.join(".git")
        || marker_path(&meta_path, &shared, "")? != link.primary.join(".git")
    {
        return Err(error.into());
    }
    Ok((common, local))
}

fn scoped_config(meta: &Dir, name: &str) -> Result<Option<Vec<u8>>, Box<dyn Error>> {
    let config = read_scoped_bytes(meta, name, 1024 * 1024)?;
    if let Some(raw) = config.as_deref() {
        let data = std::str::from_utf8(raw).map_err(|_| "Git 本地配置编码不受支持")?;
        let data = data.strip_prefix('\u{feff}').unwrap_or(data);
        let includes = data.lines().any(|line| {
            line.trim_start().strip_prefix('[').is_some_and(|section| {
                let key = section
                    .trim_start()
                    .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '-')
                    .next()
                    .unwrap_or_default();
                key.eq_ignore_ascii_case("include") || key.eq_ignore_ascii_case("includeif")
            })
        });
        if includes || data.contains("\\\n") || data.contains("\\\r\n") || data.contains('\0') {
            return Err("Git 本地配置包含外部引用或续行，暂不可查看状态".into());
        }
    }
    Ok(config)
}

fn porcelain(output: &str) -> Result<Value, Box<dyn Error>> {
    let (mut branch, mut upstream) = ("", "");
    let (mut ahead, mut behind) = (0, 0);
    let mut files = Vec::new();
    let mut total = 0;
    let mut entries = output.split_terminator('\0');
    while let Some(entry) = entries.next() {
        if let Some(value) = entry.strip_prefix("# branch.head ") {
            branch = value;
            continue;
        }
        if let Some(value) = entry.strip_prefix("# branch.upstream ") {
            upstream = value.strip_prefix("origin/").unwrap_or(value);
            continue;
        }
        if let Some(value) = entry.strip_prefix("# branch.ab ") {
            let (a, b) = value.split_once(' ').ok_or(GIT_ERROR)?;
            ahead = a.strip_prefix('+').ok_or(GIT_ERROR)?.parse::<u64>()?;
            behind = b.strip_prefix('-').ok_or(GIT_ERROR)?.parse::<u64>()?;
            continue;
        }
        if entry.starts_with('#') {
            continue;
        }
        let (change, path) = match entry.as_bytes().first() {
            Some(b'?') => ("??", entry.strip_prefix("? ").ok_or(GIT_ERROR)?),
            Some(kind @ (b'1' | b'2' | b'u')) => {
                let fields = match kind {
                    b'1' => 9,
                    b'2' => 10,
                    _ => 11,
                };
                let mut pieces = entry.splitn(fields, ' ');
                pieces.next();
                let change = pieces.next().ok_or(GIT_ERROR)?;
                let path = pieces.nth(fields - 3).ok_or(GIT_ERROR)?;
                if *kind == b'2' && entries.next().is_none() {
                    return Err(GIT_ERROR.into());
                }
                (change, path)
            }
            _ => return Err(GIT_ERROR.into()),
        };
        total += 1;
        if files.len() < 200 {
            files.push(json!({"path":path,"status":change.replace('.', "")}));
        }
    }
    let detached = branch == "(detached)";
    Ok(
        json!({"changedFiles":total,"files":files,"branch":if detached {""}else{branch},
        "upstream":upstream,"ahead":ahead,"behind":behind,"detached":detached}),
    )
}

fn statistic(output: &str, key: &str) -> u64 {
    output
        .split(',')
        .find_map(|line| {
            let (count, description) = line.trim().split_once(' ')?;
            description
                .starts_with(key)
                .then(|| count.parse().ok())
                .flatten()
        })
        .unwrap_or(0)
}

fn worktrees(output: &str, cwd: &Path) -> Vec<Value> {
    output.split("\0\0").filter_map(|entry| {
        let mut tree = entry.split_terminator('\0');
        let path = tree.next()?.strip_prefix("worktree ")?;
        let mut branch = "";
        let mut detached = false;
        for line in tree {
            if let Some(value) = line.strip_prefix("branch refs/heads/") { branch = value; }
            detached |= line == "detached";
        }
        let current = dunce::canonicalize(path).is_ok_and(|path| path == cwd);
        Some(json!({"path":path,"branch":if detached {"DETACHED"}else{branch},"detached":detached,"current":current}))
    }).collect()
}

struct GitOutput {
    stdout: String,
    stdout_digest: [u8; 32],
    stderr: String,
    success: bool,
    code: Option<i32>,
}

fn run(
    binary: &Path,
    cwd: &Path,
    args: &[&str],
    flags: &[String],
) -> Result<GitOutput, Box<dyn Error>> {
    run_command(git_command(binary, cwd, args, flags)?)
}

fn run_command(command: Command) -> Result<GitOutput, Box<dyn Error>> {
    run_command_with_timeout(command, Duration::from_secs(15))
}

fn run_command_with_timeout(
    mut command: Command,
    wait: Duration,
) -> Result<GitOutput, Box<dyn Error>> {
    let mut stdout = tempfile::tempfile()?;
    let mut stderr = tempfile::tempfile()?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(stdout.try_clone()?)
        .stderr(stderr.try_clone()?)
        .spawn()?;
    let until = Instant::now() + wait;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let raw = limited(&mut stdout)?;
                return Ok(GitOutput {
                    stdout_digest: Sha256::digest(&raw).into(),
                    stdout: String::from_utf8_lossy(&raw).into_owned(),
                    stderr: String::from_utf8_lossy(&limited(&mut stderr)?).into_owned(),
                    success: status.success(),
                    code: status.code(),
                });
            }
            Ok(None)
                if Instant::now() < until
                    && [&stdout, &stderr]
                        .iter()
                        .all(|file| file.metadata().is_ok_and(|meta| meta.len() <= MAX_OUTPUT)) =>
            {
                std::thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Git 读取超时或返回内容超过上限".into());
            }
        }
    }
}

fn git_command(
    binary: &Path,
    cwd: &Path,
    args: &[&str],
    flags: &[String],
) -> Result<Command, Box<dyn Error>> {
    let mut command = Command::new(binary);
    command.env_clear();
    if let Some(parent) = cwd.parent() {
        command.env("GIT_CEILING_DIRECTORIES", std::env::join_paths([parent])?);
    }
    for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
        .current_dir(cwd)
        .args([
            "--no-pager",
            "--no-replace-objects",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
        ])
        .args(flags)
        .args(args)
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "");
    Ok(command)
}

fn limited(file: &mut fs::File) -> Result<Vec<u8>, Box<dyn Error>> {
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    file.take(MAX_OUTPUT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_OUTPUT {
        return Err("Git 读取结果超过上限".into());
    }
    Ok(bytes)
}

#[cfg(target_os = "macos")]
#[test]
fn workspace_environment_reads_registered_git_status_with_exact_file_names_and_worktrees() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let repo = root.join("repo");
    let app = root.join("app");
    let projects = root.join("projects");
    for path in [&repo, &app, &projects] {
        fs::create_dir(path).unwrap();
    }
    let git = executable().unwrap();
    let command = |args: &[&str]| {
        let flags = [
            "-c".to_owned(),
            "user.name=Fixture".to_owned(),
            "-c".to_owned(),
            "user.email=fixture@example.invalid".to_owned(),
        ];
        let output = run(&git, &repo, args, &flags).unwrap();
        assert!(output.success, "{}", output.stderr);
    };
    command(&["init", "-b", "main"]);
    fs::write(repo.join("notes file.txt"), b"original\n").unwrap();
    command(&["add", "--", "notes file.txt"]);
    command(&["commit", "-m", "fixture"]);
    let worktree = root.join("second");
    command(&[
        "worktree",
        "add",
        "-b",
        "feature",
        worktree.to_str().unwrap(),
    ]);
    fs::write(repo.join("notes file.txt"), b"original\nnew line\n").unwrap();
    fs::write(repo.join("未跟踪.txt"), b"fixture").unwrap();
    let workspace = Workspace::new(app.clone(), projects);
    assert!(authorized_directory(&workspace, &repo).unwrap().is_none());
    assert!(
        open_directory_with(&workspace, repo.to_str().unwrap(), "finder", |_, _, _| {
            panic!("unregistered directory must stay closed")
        })
        .is_err()
    );
    let input =
        crate::workspace::DirectoryInput::parse(&json!({"cwd":repo,"name":"样本"}), true).unwrap();
    workspace.update_directory(input, true).ok().unwrap();
    reveal_path_with(&workspace, repo.join("notes file.txt").to_str().unwrap(), |path| {
        assert_eq!(path, repo.join("notes file.txt"));
        Ok(())
    }).unwrap();
    let outside = root.join("outside.txt");
    fs::write(&outside, b"other fixture").unwrap();
    assert!(reveal_path_with(&workspace, outside.to_str().unwrap(), |_| {
        panic!("unregistered file must stay out of scope")
    }).is_err());
    let registered = authorized_directory(&workspace, &repo).unwrap().unwrap();
    let data = snapshot(&registered).unwrap();
    assert_eq!(data["canOpenDirectory"], true);
    assert!(
        open_directory_with(&workspace, repo.to_str().unwrap(), "-a", |_, _, _| {
            panic!("unknown target must stay closed")
        })
        .is_err()
    );
    assert_eq!(data["branch"], "main");
    assert_eq!(data["insertions"], 1);
    assert_eq!(data["changedFiles"], 2);
    assert!(data["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["path"] == "notes file.txt"));
    assert!(data["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["path"] == "未跟踪.txt"));
    assert_eq!(data["worktrees"].as_array().unwrap().len(), 2);
    assert!(data["worktrees"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["branch"] == "feature"));
    assert!(!app.join("business-workspaces.json").exists());
    let linked = authorized_directory(&workspace, &worktree)
        .unwrap()
        .unwrap();
    let main_path = repo.to_str().unwrap();
    let linked_path = worktree.to_str().unwrap();
    let selection = conversation_worktree(&workspace, main_path, linked_path).unwrap();
    assert_eq!(selection.cwd(), worktree);
    assert_eq!(
        conversation_worktree(&workspace, linked_path, main_path)
            .unwrap()
            .cwd(),
        repo
    );
    assert!(conversation_worktree(&workspace, main_path, main_path).is_err());
    assert!(conversation_worktree(&workspace, main_path, app.to_str().unwrap()).is_err());
    let displaced = root.join("replaced-fixture");
    let checks = std::cell::Cell::new(0);
    let worktree_input =
        crate::workspace::DirectoryInput::parse(&json!({"cwd":worktree}), false).unwrap();
    let result = workspace.register_worktree_directory(worktree_input, &|| {
        checks.set(checks.get() + 1);
        if checks.get() == 2 {
            fs::rename(&worktree, &displaced).unwrap();
            fs::create_dir(&worktree).unwrap();
        }
        selection.verify()
    });
    assert!(result.is_err());
    assert_eq!(checks.get(), 2);
    let directories = workspace.directories().unwrap();
    assert!(!directories["directories"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["cwd"] == json!(worktree)));
    fs::remove_dir(&worktree).unwrap();
    fs::rename(&displaced, &worktree).unwrap();
    open_directory_with(
        &workspace,
        worktree.to_str().unwrap(),
        "terminal",
        |path, flag, app| {
            assert_eq!(path, worktree);
            assert_eq!((flag, app), ("-b", "com.apple.Terminal"));
            Ok(())
        },
    )
    .unwrap();
    let status = snapshot(&linked).unwrap();
    assert_eq!(status["branch"], "feature");
    assert_eq!(status["primaryWorktree"], json!(repo));
    assert!(status["worktrees"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["branch"] == "feature" && row["current"] == true));
    assert_eq!(
        marker_path(&repo.join(".git/worktrees/second"), b"../../..\n", "").unwrap(),
        repo
    );
    let recorded = repo.join(".git/worktrees/second/gitdir");
    fs::rename(&recorded, root.join("backlink.fixture")).unwrap();
    assert!(conversation_worktree(&workspace, main_path, linked_path).is_err());
    assert!(snapshot(&linked).is_err());
    assert!(authorized_directory(&workspace, &worktree)
        .unwrap()
        .is_none());
    assert!(open_directory_with(
        &workspace,
        worktree.to_str().unwrap(),
        "finder",
        |_, _, _| { panic!("broken worktree registration must stay closed") }
    )
    .is_err());
    let config = repo.join(".git/config");
    let before = fs::read_to_string(&config).unwrap();
    fs::write(
        &config,
        format!("{before}\n[includeIf \"gitdir:example\"]\n\tpath = ../external.fixture\n"),
    )
    .unwrap();
    let rejected = snapshot(&registered).unwrap_err().to_string();
    assert!(rejected.contains("外部引用"));
}
