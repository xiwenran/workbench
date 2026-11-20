use super::{
    authorized_directory, executable, git_command, repository_scope, run, snapshot, Directory,
    GitOutput, RepoScope,
};
use crate::{
    file_identity::{identify, open_read_only},
    workspace::Workspace,
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    error::Error,
    fs,
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

const CHANGED: &str = "Git 工作目录或目标分支已变化，请刷新后重新确认";
const OUTCOME: &str = "Git 操作未确认完成，请刷新工作目录核对结果";
#[path = "workspace_commit.rs"]
mod local_commit;
#[path = "workspace_push.rs"]
mod upstream_push;
#[path = "workspace_worktree_remove.rs"]
mod worktree_remove;

#[derive(PartialEq, Eq)]
enum Action {
    Switch {
        commit: String,
    },
    Create {
        path: PathBuf,
        parent_id: (u64, u64),
    },
    Commit(local_commit::Commit),
    Push(upstream_push::Push),
    Remove(worktree_remove::Removal),
}

#[derive(PartialEq, Eq)]
pub(crate) struct MutationPlan {
    directory: Directory,
    executable: PathBuf,
    scope: RepoScope,
    branch: String,
    head: String,
    current: String,
    files: usize,
    status_hash: [u8; 32],
    action: Action,
}

impl MutationPlan {
    pub(crate) fn source_directory(&self) -> &Path {
        &self.directory.cwd
    }

    pub(crate) fn description(&self) -> String {
        match &self.action {
            Action::Switch { .. } => format!(
                "工作目录　{}\n当前分支　{}\n目标分支　{}\n本地变更　{} 个文件",
                self.directory.cwd.display(),
                self.current,
                self.branch,
                self.files
            ),
            Action::Create { path, .. } => format!(
                "新工作树目录　{}\n新分支　{}\n起始提交　{}",
                path.display(),
                self.branch,
                self.head
            ),
            Action::Commit(ref operation) => {
                operation.description(&self.directory.cwd, &self.current)
            }
            Action::Push(operation) => operation.description(&self.directory.cwd, &self.current),
            Action::Remove(operation) => operation.description(),
        }
    }

    pub(crate) fn removal_detail(&self) -> Option<String> {
        match &self.action {
            Action::Remove(operation) => operation.unsafe_to_discard(),
            _ => None,
        }
    }
}

pub(crate) fn prepare(
    workspace: &Workspace,
    input: &Value,
) -> Result<MutationPlan, Box<dyn Error>> {
    let verb = input["action"]
        .as_str()
        .filter(|key| {
            matches!(
                *key,
                "switch" | "createWorktree" | "commit" | "push" | "removeWorktree"
            )
        })
        .ok_or("Git 操作无效")?;
    let count = if verb == "push" { 2 } else { 3 };
    if !input
        .as_object()
        .is_some_and(|fields| fields.len() == count)
    {
        return Err("Git 操作参数无效".into());
    }
    let branch = if verb == "commit" {
        input["message"]
            .as_str()
            .map(str::trim)
            .filter(|message| {
                !message.is_empty()
                    && message.chars().count() <= 200
                    && !message.chars().any(char::is_control)
            })
            .ok_or("请填写 1 至 200 字的提交说明")?
    } else if verb == "push" {
        ""
    } else if verb == "removeWorktree" {
        input["target"]
            .as_str()
            .filter(|path| {
                path.len() <= 4096
                    && !path.chars().any(char::is_control)
                    && Path::new(path).is_absolute()
            })
            .ok_or("工作树路径无效")?
    } else {
        input["branch"]
            .as_str()
            .filter(|name| branch_name(name, verb == "createWorktree"))
            .ok_or("分支或工作树名称无效")?
    };
    let cwd = input["cwd"]
        .as_str()
        .filter(|path| path.len() <= 4096 && !path.chars().any(char::is_control))
        .map(Path::new)
        .ok_or("工作目录无效")?;
    prepare_for(workspace, cwd, verb, branch)
}

fn prepare_for(
    workspace: &Workspace,
    cwd: &Path,
    verb: &str,
    branch: &str,
) -> Result<MutationPlan, Box<dyn Error>> {
    let directory = authorized_directory(workspace, cwd)?.ok_or("请先登记这个工作目录")?;
    let scope = repository_scope(&directory)?.ok_or("此目录暂无 Git 仓库")?;
    let executable = executable().ok_or("未找到系统 Git")?;
    let git = |args: &[&str]| {
        if repository_scope(&directory)?.as_ref() != Some(&scope) {
            return Err(CHANGED.into());
        }
        run(&executable, &directory.cwd, args, &[])
    };
    let top = git(&["rev-parse", "--show-toplevel"])?;
    if !top.success
        || dunce::canonicalize(top.stdout.trim_end_matches(['\r', '\n']))
            .ok()
            .as_ref()
            != Some(&directory.cwd)
    {
        return Err(CHANGED.into());
    }
    let filters = git(&[
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        r"^filter\..*\.(clean|process|smudge)$",
    ])?;
    if verb != "push" && (filters.code != Some(1) || !filters.stdout.is_empty()) {
        return Err("此仓库配置了文件过滤器，请在 Git 中执行此操作".into());
    }

    let head = git(&["rev-parse", "--verify", "HEAD^{commit}"])?;
    let head = head
        .success
        .then(|| commit(&head.stdout))
        .flatten()
        .or(matches!(verb, "commit" | "removeWorktree").then_some(""))
        .ok_or("当前工作树没有可用提交")?
        .to_owned();
    let raw_state = git(&[
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "-uall",
        "--ignore-submodules=all",
    ])?;
    if !raw_state.success {
        return Err("Git 工作目录状态暂不可读取".into());
    }
    let parsed = super::porcelain(&raw_state.stdout)?;
    let current = if parsed["detached"] == true {
        "分离 HEAD"
    } else {
        parsed["branch"]
            .as_str()
            .filter(|name| !name.is_empty())
            .ok_or(CHANGED)?
    }
    .to_owned();

    let action = if verb == "commit" {
        Action::Commit(local_commit::prepare(&directory, &head, branch, &git)?)
    } else if verb == "push" {
        Action::Push(upstream_push::prepare(&head, &git)?)
    } else if verb == "removeWorktree" {
        Action::Remove(worktree_remove::prepare(
            workspace,
            &directory,
            &executable,
            Path::new(branch),
        )?)
    } else if verb == "switch" {
        let reference = format!("refs/heads/{branch}");
        let result = git(&["show-ref", "--verify", "--hash", &reference])?;
        if current == branch {
            return Err("当前已在此分支".into());
        }
        let target = result
            .success
            .then(|| commit(&result.stdout))
            .flatten()
            .ok_or("只能切换到已有的本地分支")?;
        Action::Switch {
            commit: target.into(),
        }
    } else {
        let reference = format!("refs/heads/{branch}");
        let result = git(&["show-ref", "--verify", "--hash", &reference])?;
        if result.success {
            return Err("同名分支已存在".into());
        }
        let primary = directory
            .link
            .as_ref()
            .map(|link| &link.primary)
            .unwrap_or(&directory.cwd);
        let parent = primary.parent().ok_or("无法定位主工作树的上级目录")?;
        let destination = parent.join(branch);
        if !fs::symlink_metadata(&destination)
            .is_err_and(|error| error.kind() == ErrorKind::NotFound)
        {
            return Err("工作树目标位置已被占用".into());
        }
        Action::Create {
            path: destination,
            parent_id: directory_id(parent)?,
        }
    };
    if repository_scope(&directory)?.as_ref() != Some(&scope) {
        return Err(CHANGED.into());
    }
    let reference_only = matches!(verb, "push" | "removeWorktree");
    let status_hash = if reference_only {
        [0; 32]
    } else {
        fingerprint(&directory.cwd, &raw_state.stdout, git)?
    };
    Ok(MutationPlan {
        directory,
        executable,
        scope,
        branch: branch.into(),
        head,
        current,
        files: if reference_only {
            0
        } else {
            parsed["changedFiles"].as_u64().unwrap_or(0) as usize
        },
        status_hash,
        action,
    })
}

pub(crate) fn apply(workspace: &Workspace, plan: MutationPlan) -> Result<Value, Box<dyn Error>> {
    let verb = match plan.action {
        Action::Switch { .. } => "switch",
        Action::Create { .. } => "createWorktree",
        Action::Commit(_) => "commit",
        Action::Push(_) => "push",
        Action::Remove(_) => "removeWorktree",
    };
    if prepare_for(workspace, &plan.directory.cwd, verb, &plan.branch)? != plan {
        return Err(CHANGED.into());
    }
    let empty_hooks = tempfile::tempdir()?;
    let hooks_path = dunce::canonicalize(empty_hooks.path())?;
    let cwd = &plan.directory.cwd;
    let metadata = metadata_path(&plan.directory);
    let flags = vec![
        format!("--git-dir={}", metadata.display()),
        format!("--work-tree={}", cwd.display()),
        "--literal-pathspecs".into(),
        "-c".into(),
        format!("core.hooksPath={}", hooks_path.display()),
        "-c".into(),
        "submodule.recurse=false".into(),
    ];
    let checked = |args: &[&str]| -> Result<super::GitOutput, Box<dyn Error>> {
        if repository_scope(&plan.directory)?.as_ref() != Some(&plan.scope) {
            return Err(CHANGED.into());
        }
        let outcome = run(&plan.executable, cwd, args, &flags)?;
        if !outcome.success {
            return Err(OUTCOME.into());
        }
        Ok(outcome)
    };
    let message = match &plan.action {
        Action::Switch { commit: expected } => {
            if repository_scope(&plan.directory)?.as_ref() != Some(&plan.scope) {
                return Err(CHANGED.into());
            }
            let _lock =
                RefTransaction::begin(&plan.executable, cwd, &flags, &plan.branch, expected)?;
            checked(&[
                "checkout",
                "--no-overwrite-ignore",
                "--no-guess",
                "--no-recurse-submodules",
                &plan.branch,
                "--",
            ])?;
            let head = checked(&["rev-parse", "--verify", "HEAD^{commit}"])?;
            let branch = checked(&["symbolic-ref", "--quiet", "--short", "HEAD"])?;
            if !head.success
                || !branch.success
                || commit(&head.stdout) != Some(expected.as_str())
                || branch.stdout.trim() != plan.branch
            {
                return Err(OUTCOME.into());
            }
            "已切换分支".to_owned()
        }
        Action::Create { path, parent_id } => {
            let parent = path.parent().ok_or(OUTCOME)?;
            if directory_id(parent)? != *parent_id {
                return Err(CHANGED.into());
            }
            let target = path.to_str().ok_or("工作树目录名称无法使用")?;
            fs::create_dir(path).map_err(|_| "工作树目标位置已被占用或无法创建")?;
            let target_id = directory_id(path)?;
            if directory_id(parent)? != *parent_id || fs::read_dir(path)?.next().is_some() {
                return Err(CHANGED.into());
            }
            checked(&[
                "worktree",
                "add",
                "-b",
                &plan.branch,
                "--",
                target,
                &plan.head,
            ])?;
            if directory_id(path)? != target_id {
                return Err(OUTCOME.into());
            }
            let related = authorized_directory(workspace, path)?.ok_or(OUTCOME)?;
            let related_scope = repository_scope(&related)?.ok_or(OUTCOME)?;
            let head = run(
                &plan.executable,
                path,
                &["rev-parse", "--verify", "HEAD^{commit}"],
                &[],
            )?;
            if repository_scope(&related)?.as_ref() != Some(&related_scope) {
                return Err(OUTCOME.into());
            }
            let branch = run(
                &plan.executable,
                path,
                &["symbolic-ref", "--quiet", "--short", "HEAD"],
                &[],
            )?;
            if !head.success
                || !branch.success
                || commit(&head.stdout) != Some(plan.head.as_str())
                || branch.stdout.trim() != plan.branch
            {
                return Err(OUTCOME.into());
            }
            "已创建工作树".to_owned()
        }
        Action::Commit(operation) => local_commit::apply(&plan, operation, &flags)?,
        Action::Push(operation) => upstream_push::apply(&plan, operation, &checked)?,
        Action::Remove(operation) => worktree_remove::apply(workspace, operation)?,
    };
    let mut result = snapshot(&plan.directory).map_err(|_| OUTCOME)?;
    result["workspaceNotice"] = message.into();
    Ok(result)
}

fn metadata_path(directory: &Directory) -> PathBuf {
    match &directory.link {
        Some(link) => link.primary.join(".git/worktrees").join(&link.name),
        None => directory.cwd.join(".git"),
    }
}

fn branch_name(value: &str, directory_name: bool) -> bool {
    let limit = if directory_name { 64 } else { 81 };
    value.len() <= limit
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'-' | b'_' | b'.')
                || (!directory_name && byte == b'/')
        })
        && !value.contains("..")
        && !value.ends_with(['.', '/'])
}

fn commit(value: &str) -> Option<&str> {
    let value = value.strip_suffix('\n')?.trim_end_matches('\r');
    ((value.len() == 40 || value.len() == 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some(value)
}

struct RefTransaction(Child);

impl RefTransaction {
    fn begin(
        executable: &Path,
        directory: &Path,
        flags: &[String],
        branch: &str,
        commit: &str,
    ) -> Result<Self, Box<dyn Error>> {
        let mut held = Self(
            git_command(executable, directory, &["update-ref", "--stdin"], flags)?
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?,
        );
        let stdout = held.0.stdout.take().ok_or(CHANGED)?;
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout.take(1024))
                .lines()
                .map_while(Result::ok)
            {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let input = held.0.stdin.as_mut().ok_or(CHANGED)?;
        write!(
            input,
            "start\noption no-deref\nverify refs/heads/{branch} {commit}\nprepare\n"
        )?;
        input.flush()?;
        let wait = Duration::from_secs(3);
        if rx.recv_timeout(wait).as_deref() != Ok("start: ok")
            || rx.recv_timeout(wait).as_deref() != Ok("prepare: ok")
        {
            return Err(CHANGED.into());
        }
        Ok(held)
    }
}

impl Drop for RefTransaction {
    fn drop(&mut self) {
        // EOF aborts the uncommitted verify transaction and releases Git's lock.
        drop(self.0.stdin.take());
        let until = Instant::now() + Duration::from_secs(3);
        while Instant::now() < until {
            match self.0.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                Err(_) => break,
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn fingerprint(
    cwd: &Path,
    state: &str,
    git: impl Fn(&[&str]) -> Result<GitOutput, Box<dyn Error>>,
) -> Result<[u8; 32], Box<dyn Error>> {
    let mut digest = Sha256::new();
    digest.update(state.as_bytes());
    for cached in [false, true] {
        let mut args = vec![
            "diff",
            "--binary",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=all",
        ];
        if cached {
            args.push("--cached");
        }
        args.push("--");
        let changes = git(&args)?;
        if !changes.success {
            return Err(CHANGED.into());
        }
        digest.update(changes.stdout_digest);
    }
    let untracked = git(&["ls-files", "--others", "--exclude-standard", "-z"])?;
    if !untracked.success {
        return Err(CHANGED.into());
    }
    let root = Dir::open_ambient_dir(cwd, ambient_authority())?;
    let mut remaining = 512 * 1024 * 1024u64;
    for path in untracked.stdout.split_terminator('\0') {
        let path = Path::new(path);
        if !path
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        {
            return Err(CHANGED.into());
        }
        let name = path.file_name().ok_or(CHANGED)?;
        let folder = path
            .parent()
            .ok_or(CHANGED)?
            .iter()
            .try_fold(root.try_clone()?, |dir, part| dir.open_dir_nofollow(part))?;
        let info = folder.symlink_metadata(name)?;
        if info.is_symlink() {
            digest.update(Sha256::digest(
                folder.read_link(name)?.as_os_str().as_encoded_bytes(),
            ));
            continue;
        }
        if !info.is_file() {
            return Err(CHANGED.into());
        }
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let input = folder.open_with(name, &options)?;
        let length = input.metadata()?.len();
        if length > remaining {
            return Err("未跟踪文件过多，无法核对 Git 操作前的内容".into());
        }
        let mut file_hash = Sha256::new();
        let size = std::io::copy(&mut input.take(length + 1), &mut file_hash)?;
        if size != length {
            return Err(CHANGED.into());
        }
        remaining -= size;
        digest.update(file_hash.finalize());
    }
    Ok(digest.finalize().into())
}

fn directory_id(path: &Path) -> Result<(u64, u64), Box<dyn Error>> {
    if dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return Err(CHANGED.into());
    }
    let file = open_read_only(path)?;
    if !file.metadata()?.is_dir() {
        return Err(CHANGED.into());
    }
    let id = identify(&file)?;
    Ok((id.device, id.inode))
}

#[cfg(target_os = "macos")]
#[test]
fn workspace_environment_writes_only_the_confirmed_branch_and_preserves_ignored_files() {
    let root = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(root.path()).unwrap();
    let repo = root.join("repo");
    let app = root.join("app");
    let projects = root.join("projects");
    for path in [&repo, &app, &projects] {
        fs::create_dir(path).unwrap();
    }
    let exe = executable().unwrap();
    let fixture = |args: &[&str]| {
        let flags = [
            "-c".to_owned(),
            "user.name=Fixture".to_owned(),
            "-c".to_owned(),
            "user.email=fixture@example.invalid".to_owned(),
        ];
        let result = run(&exe, &repo, args, &flags).unwrap();
        assert!(result.success, "{}", result.stderr);
    };
    fixture(&["init", "-b", "main"]);
    fs::write(repo.join(".gitignore"), b"keep.txt\n").unwrap();
    fs::write(repo.join("notes.txt"), b"main").unwrap();
    fixture(&["add", "--", ".gitignore", "notes.txt"]);
    fixture(&["commit", "-m", "base"]);
    fixture(&["checkout", "-b", "feature"]);
    fs::write(repo.join("keep.txt"), b"tracked on feature").unwrap();
    fixture(&["add", "-f", "--", "keep.txt"]);
    fixture(&["commit", "-m", "feature"]);
    fixture(&["checkout", "main"]);
    fs::write(repo.join("keep.txt"), b"keep ignored content").unwrap();

    let workspace = Workspace::new(app, projects);
    let input =
        crate::workspace::DirectoryInput::parse(&json!({"cwd":repo,"name":"样本"}), true).unwrap();
    workspace.update_directory(input, true).ok().unwrap();
    let select = |action, branch| json!({"cwd":repo,"action":action,"branch":branch});
    let switch = prepare(&workspace, &select("switch", "feature")).unwrap();
    assert!(switch.description().contains("目标分支　feature"));
    assert!(apply(&workspace, switch).is_err());
    assert_eq!(
        fs::read(repo.join("keep.txt")).unwrap(),
        b"keep ignored content"
    );
    assert_eq!(
        snapshot(&authorized_directory(&workspace, &repo).unwrap().unwrap()).unwrap()["branch"],
        "main"
    );
    fs::rename(repo.join("keep.txt"), root.join("kept.fixture")).unwrap();
    fs::write(repo.join("notes.txt"), b"change A").unwrap();
    let stale_content = prepare(&workspace, &select("switch", "feature")).unwrap();
    fs::write(repo.join("notes.txt"), b"change B").unwrap();
    assert!(apply(&workspace, stale_content).is_err());

    let stale = prepare(&workspace, &select("switch", "feature")).unwrap();
    fs::write(repo.join("new.txt"), b"created after confirmation").unwrap();
    assert!(apply(&workspace, stale).is_err());
    let switch = prepare(&workspace, &select("switch", "feature")).unwrap();
    let result = apply(&workspace, switch).unwrap();
    assert_eq!(result["branch"], "feature");
    assert_eq!(fs::read(repo.join("notes.txt")).unwrap(), b"change B");
    assert_eq!(
        fs::read(repo.join("new.txt")).unwrap(),
        b"created after confirmation"
    );

    let create = prepare(&workspace, &select("createWorktree", "separate")).unwrap();
    let target = root.join("separate");
    assert!(create.description().contains(target.to_str().unwrap()));
    let status = apply(&workspace, create).unwrap();
    assert!(status["worktrees"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["branch"] == "separate"));
    assert_eq!(
        fs::read(target.join("keep.txt")).unwrap(),
        b"tracked on feature"
    );
    assert!(prepare(&workspace, &select("createWorktree", "separate")).is_err());
}
