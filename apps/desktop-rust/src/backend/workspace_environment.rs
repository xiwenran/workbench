use crate::{
    file_identity::identify,
    workspace::{read_scoped_bytes, Workspace},
};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use hyper::{header, Method, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    error::Error,
    fs,
    io::{ErrorKind, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const STATUS_PATH: &str = "/api/workspace/environment";
const GIT_ERROR: &str = "Git 工作目录状态暂不可读取";
const MAX_OUTPUT: u64 = 2 * 1024 * 1024;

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
) -> Result<Option<PathBuf>, Box<dyn Error>> {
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
    let allowed = directories["directories"]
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
        .any(|path| path == cwd);
    if allowed {
        return Ok(Some(cwd));
    }
    let bound = workspace
        .registered_business_paths()?
        .iter()
        .any(|path| dunce::canonicalize(path).is_ok_and(|actual| actual == cwd));
    Ok(bound.then_some(cwd))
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

fn snapshot(cwd: &Path) -> Result<Value, Box<dyn Error>> {
    let Some(scope) = repository_scope(cwd)? else {
        return Ok(
            json!({"cwd":cwd,"git":false,"changedFiles":0,"insertions":0,"deletions":0,
            "files":[],"branch":"","detached":false,"upstream":"","ahead":0,"behind":0,"branches":[],"worktrees":[],"primaryWorktree":""}),
        );
    };
    let path = executable().ok_or("未找到系统 Git，请安装后刷新")?;
    let git = |args: &[&str], flags: &[String]| -> Result<GitOutput, Box<dyn Error>> {
        if repository_scope(cwd)?.as_ref() != Some(&scope) {
            return Err("Git 仓库读取范围已变化，请刷新".into());
        }
        let result = run(&path, cwd, args, flags)?;
        if repository_scope(cwd)?.as_ref() != Some(&scope) {
            return Err("Git 仓库读取范围已变化，请刷新".into());
        }
        Ok(result)
    };
    let root = git(&["rev-parse", "--show-toplevel"], &[])?;
    if !root.success {
        if root.stderr.contains("not a git repository") {
            return Ok(
                json!({"cwd":cwd,"git":false,"changedFiles":0,"insertions":0,"deletions":0,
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
    Ok(view)
}

#[derive(PartialEq, Eq)]
struct RepoScope {
    device: u64,
    inode: u64,
    config: Option<Vec<u8>>,
    worktree_config: Option<Vec<u8>>,
}

fn repository_scope(cwd: &Path) -> Result<Option<RepoScope>, Box<dyn Error>> {
    if dunce::canonicalize(cwd).ok().as_deref() != Some(cwd) {
        return Err("工作目录已变化，请刷新".into());
    }
    let dir = Dir::open_ambient_dir(cwd, ambient_authority())?;
    match dir.symlink_metadata(".git") {
        Ok(info) if info.is_dir() => (),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        _ => return Err("请从已登记的主工作树查看这份 Git 仓库".into()),
    }
    let meta = dir.open_dir_nofollow(".git")?;
    if !meta
        .symlink_metadata("commondir")
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        return Err("Git 公共目录在登记范围之外".into());
    }
    for name in ["HEAD", "index", "packed-refs", "shallow"] {
        match meta.symlink_metadata(name) {
            Ok(info) if info.is_file() => (),
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            _ => return Err("Git 元数据指向其他位置".into()),
        }
    }
    let objects = meta.open_dir_nofollow("objects")?;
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
    let config = scoped_config(&meta, "config")?;
    let worktree_config = scoped_config(&meta, "config.worktree")?;
    let identity = identify(&meta.into_std_file())?;
    Ok(Some(RepoScope {
        device: identity.device,
        inode: identity.inode,
        config,
        worktree_config,
    }))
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
    let mut stdout = tempfile::tempfile()?;
    let mut stderr = tempfile::tempfile()?;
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
    let mut child = command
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
        .env("GIT_ALLOW_PROTOCOL", "")
        .stdin(Stdio::null())
        .stdout(stdout.try_clone()?)
        .stderr(stderr.try_clone()?)
        .spawn()?;
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Ok(GitOutput {
                    stdout: limited(&mut stdout)?,
                    stderr: limited(&mut stderr)?,
                    success: status.success(),
                    code: status.code(),
                })
            }
            Ok(None)
                if Instant::now() < until
                    && [&stdout, &stderr]
                        .iter()
                        .all(|file| file.metadata().is_ok_and(|meta| meta.len() <= MAX_OUTPUT)) =>
            {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Git 读取超时或返回内容超过上限".into());
            }
        }
    }
}

fn limited(file: &mut fs::File) -> Result<String, Box<dyn Error>> {
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    file.take(MAX_OUTPUT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_OUTPUT {
        return Err("Git 读取结果超过上限".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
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
    let input =
        crate::workspace::DirectoryInput::parse(&json!({"cwd":repo,"name":"样本"}), true).unwrap();
    workspace.update_directory(input, true).ok().unwrap();
    let registered = authorized_directory(&workspace, &repo).unwrap().unwrap();
    let data = snapshot(&registered).unwrap();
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
    assert!(snapshot(&worktree).is_err());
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
