use super::{
    commit, metadata_path, repository_scope, Directory, GitOutput, MutationPlan, CHANGED, OUTCOME,
};
use crate::file_identity::{identify, Identity};
use crate::workspace::read_scoped_bytes;
use cap_fs_ext::OpenOptionsFollowExt;
use cap_std::{
    ambient_authority,
    fs::{Dir, File, OpenOptions},
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    fs,
    io::{ErrorKind, Write},
    path::{Component, Path},
};

const MAX_INDEX: u64 = 32 * 1024 * 1024;
const FILE_LIMIT: usize = 200;
const STAGED_CHANGES: &[&str] = &[
    "diff",
    "--cached",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "-z",
    "--",
];

#[derive(PartialEq, Eq)]
pub(super) struct Commit {
    message: String,
    paths: BTreeSet<String>,
    stage: BTreeSet<String>,
    gitlinks: BTreeMap<String, String>,
    reference: String,
    original_tree: Option<String>,
    index_digest: Option<[u8; 32]>,
    author: [String; 2],
}

impl Commit {
    pub(super) fn description(&self, cwd: &Path, current: &str) -> String {
        format!(
            "工作目录　{}\n提交到　{}\n提交说明　{}\n文件　{} 个\n{}",
            cwd.display(),
            current,
            self.message,
            self.paths.len(),
            self.paths
                .iter()
                .map(|path| match self.gitlinks.get(path) {
                    Some(change) => format!("子模块引用　{path}　{change}"),
                    None => path.clone(),
                })
                .collect::<Vec<_>>()
                .join("\n")
        )
    }
}

pub(super) fn prepare(
    directory: &Directory,
    head: &str,
    message: &str,
    git: &impl Fn(&[&str]) -> Result<GitOutput, Box<dyn Error>>,
) -> Result<Commit, Box<dyn Error>> {
    let metadata = metadata_path(directory);
    let dir = Dir::open_ambient_dir(&metadata, ambient_authority())?;
    require_ordinary_index(&dir)?;

    let reference = git(&["symbolic-ref", "--quiet", "HEAD"])?;
    let reference = match reference.code {
        Some(0) => reference.stdout.trim_end_matches(['\r', '\n']).to_owned(),
        Some(1) if !head.is_empty() => "HEAD".into(),
        _ => return Err(CHANGED.into()),
    };
    if reference != "HEAD"
        && (!reference.starts_with("refs/heads/") || reference.chars().any(char::is_control))
    {
        return Err(CHANGED.into());
    }
    if head.is_empty() {
        let has_head = git(&["rev-parse", "--verify", "--quiet", &reference])?;
        if has_head.code != Some(1) {
            return Err(CHANGED.into());
        }
    }
    let original_tree = if head.is_empty() {
        None
    } else {
        let value = git(&["rev-parse", "--verify", "HEAD^{tree}"])?;
        Some(
            value
                .success
                .then(|| commit(&value.stdout))
                .flatten()
                .ok_or(CHANGED)?
                .to_owned(),
        )
    };

    let unmerged = git(&["ls-files", "--unmerged", "-z"])?;
    if !unmerged.success || !unmerged.stdout.is_empty() {
        return Err("请先处理 Git 中尚未解决的冲突".into());
    }
    let signing = git(&["config", "--bool", "--get", "commit.gpgsign"])?;
    let signing_disabled = if signing.code == Some(1) {
        global_value(directory, "commit.gpgsign", true)?.is_none_or(|entry| entry.trim() == "false")
    } else {
        signing.success && signing.stdout.trim() == "false"
    };
    if !signing_disabled {
        return Err("仓库启用了签名提交，请使用 Git 完成签名".into());
    }
    let read_paths = |args: &[&str]| -> Result<BTreeSet<String>, Box<dyn Error>> {
        let output = git(args)?;
        if !output.success {
            return Err(CHANGED.into());
        }
        output
            .stdout
            .split_terminator('\0')
            .map(|path| {
                if !valid_path(path) {
                    return Err("提交清单包含受保护或无法安全读取的路径".into());
                }
                Ok(path.to_owned())
            })
            .collect()
    };
    let mut stage = read_paths(&[
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
        "-z",
        "--",
    ])?;
    stage.extend(read_paths(&[
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
    ])?);
    let staged = git(STAGED_CHANGES)?;
    if !staged.success {
        return Err(CHANGED.into());
    }
    let StagedChanges {
        mut paths,
        gitlinks,
    } = staged_changes(&staged.stdout)?;
    if stage.iter().any(|path| gitlinks.contains_key(path)) {
        return Err("请先在 Git 中处理子模块路径的工作区改动".into());
    }
    paths.extend(stage.iter().cloned());
    if paths.is_empty() {
        return Err("暂无可提交的改动".into());
    }
    if paths.len() > FILE_LIMIT {
        return Err("一次确认最多显示 200 个文件，请分批提交".into());
    }
    Ok(Commit {
        message: message.into(),
        paths,
        stage,
        gitlinks,
        reference,
        original_tree,
        index_digest: hash_index(read_scoped_bytes(&dir, "index", MAX_INDEX)?.as_deref()),
        author: [
            author_value(directory, git, "user.name")?,
            author_value(directory, git, "user.email")?,
        ],
    })
}

struct StagedChanges {
    paths: BTreeSet<String>,
    gitlinks: BTreeMap<String, String>,
}

fn staged_changes(raw: &str) -> Result<StagedChanges, Box<dyn Error>> {
    let mut changes = StagedChanges {
        paths: BTreeSet::new(),
        gitlinks: BTreeMap::new(),
    };
    let mut entries = raw.split_terminator('\0');
    while let Some(metadata) = entries.next() {
        let path = entries.next().ok_or(CHANGED)?;
        if !valid_path(path) {
            return Err("提交清单包含受保护或无法安全读取的路径".into());
        }
        let fields = metadata
            .strip_prefix(':')
            .ok_or(CHANGED)?
            .split_ascii_whitespace()
            .collect::<Vec<_>>();
        let [old_mode, new_mode, _, new_oid, status] = fields.as_slice() else {
            return Err(CHANGED.into());
        };
        if !matches!(*status, "A" | "D" | "M" | "T") || !changes.paths.insert(path.to_owned()) {
            return Err(CHANGED.into());
        }
        if *old_mode == "160000" || *new_mode == "160000" {
            let display = if *new_mode == "160000" {
                *new_oid
            } else {
                "移除引用"
            };
            changes.gitlinks.insert(path.to_owned(), display.to_owned());
        }
    }
    Ok(changes)
}

fn require_ordinary_index(dir: &Dir) -> Result<(), Box<dyn Error>> {
    for path in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
        "index.lock",
    ] {
        if !dir
            .symlink_metadata(path)
            .is_err_and(|error| error.kind() == ErrorKind::NotFound)
        {
            return Err("Git 正在处理另一项操作，请先在 Git 中完成".into());
        }
    }
    Ok(())
}

fn author_value(
    directory: &Directory,
    git: &impl Fn(&[&str]) -> Result<GitOutput, Box<dyn Error>>,
    key: &str,
) -> Result<String, Box<dyn Error>> {
    let local = git(&["config", "--get", key])?;
    if local.success {
        return author_text(&local.stdout);
    }
    if local.code != Some(1) {
        return Err("提交作者设置暂不可读取".into());
    }
    let global =
        global_value(directory, key, false)?.ok_or("请先在 Git 中设置提交作者姓名和邮箱")?;
    author_text(&global)
}

fn global_value(
    directory: &Directory,
    key: &str,
    boolean: bool,
) -> Result<Option<String>, Box<dyn Error>> {
    let home = crate::profile::system_home()?;
    let file = home.join(".gitconfig");
    if dunce::canonicalize(&file).ok().as_ref() != Some(&file) || !file.is_file() {
        return Ok(None);
    }
    let executable = super::executable().ok_or("未找到系统 Git")?;
    let path = file.to_str().ok_or("Git 作者配置路径无效")?;
    let mut args = vec!["config", "--no-includes", "--file", path];
    if boolean {
        args.push("--bool");
    }
    args.extend(["--get", key]);
    let info = super::run(&executable, &directory.cwd, &args, &[])?;
    match info.code {
        Some(0) => Ok(Some(info.stdout)),
        Some(1) => Ok(None),
        _ => Err("Git 用户配置暂不可读取".into()),
    }
}

fn author_text(value: &str) -> Result<String, Box<dyn Error>> {
    let value = value.trim();
    if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
        return Err("Git 提交作者格式无效".into());
    }
    Ok(value.into())
}

pub(super) fn valid_path(path: &str) -> bool {
    if path.is_empty() || path.ends_with('/') || path.chars().any(char::is_control) {
        return false;
    }
    Path::new(path).components().all(|component| {
        let Component::Normal(name) = component else {
            return false;
        };
        let Some(name) = name.to_str() else {
            return false;
        };
        let name = name.to_ascii_lowercase();
        !name.starts_with(".env")
            && !name.contains("credentials")
            && !name.contains("secrets")
            && !name.ends_with(".pem")
            && !name.ends_with(".key")
            && !matches!(
                name.as_str(),
                ".git"
                    | ".ssh"
                    | ".codex"
                    | ".claude"
                    | ".npmrc"
                    | "auth.json"
                    | "token"
                    | "id_rsa"
                    | "id_ed25519"
            )
    })
}

pub(super) fn apply(
    plan: &MutationPlan,
    operation: &Commit,
    flags: &[String],
) -> Result<String, Box<dyn Error>> {
    let cwd = &plan.directory.cwd;
    let metadata = metadata_path(&plan.directory);
    if repository_scope(&plan.directory)?.as_ref() != Some(&plan.scope) {
        return Err(CHANGED.into());
    }
    let dir = Dir::open_ambient_dir(&metadata, ambient_authority())?;
    require_ordinary_index(&dir)?;
    let original = read_scoped_bytes(&dir, "index", MAX_INDEX)?;
    if hash_index(original.as_deref()) != operation.index_digest {
        return Err(CHANGED.into());
    }

    let mut lock = IndexLock::acquire(dir)?;
    if !lock.original_matches(original.as_deref())? {
        return Err(CHANGED.into());
    }
    let temporary = tempfile::tempdir()?;
    let index = temporary.path().join("index");
    if let Some(bytes) = original.as_deref() {
        fs::write(&index, bytes)?;
    }
    let git = |args: &[&str],
               temporary_index: bool,
               identity: bool|
     -> Result<GitOutput, Box<dyn Error>> {
        if repository_scope(&plan.directory)?.as_ref() != Some(&plan.scope) {
            return Err(CHANGED.into());
        }
        let mut cmd = super::git_command(&plan.executable, cwd, args, flags)?;
        if temporary_index {
            cmd.env("GIT_INDEX_FILE", &index);
        }
        if identity {
            for (key, value) in [
                ("GIT_AUTHOR_NAME", &operation.author[0]),
                ("GIT_COMMITTER_NAME", &operation.author[0]),
                ("GIT_AUTHOR_EMAIL", &operation.author[1]),
                ("GIT_COMMITTER_EMAIL", &operation.author[1]),
            ] {
                cmd.env(key, value);
            }
        }
        super::super::run_command(cmd)
    };
    let checked = |args: &[&str], temporary_index, identity| -> Result<String, Box<dyn Error>> {
        let result = git(args, temporary_index, identity)?;
        if !result.success {
            return Err("提交未能完成，原工作文件保留".into());
        }
        Ok(result.stdout)
    };
    if original.is_none() {
        if plan.head.is_empty() {
            checked(&["read-tree", "--empty"], true, false)?;
        } else {
            checked(&["read-tree", &plan.head], true, false)?;
        }
    }
    if !operation.stage.is_empty() {
        let mut args = vec!["add", "-A", "--"];
        args.extend(operation.stage.iter().map(String::as_str));
        checked(&args, true, false)?;
    }
    let staged = staged_changes(&checked(STAGED_CHANGES, true, false)?)?;
    if staged.paths != operation.paths || staged.gitlinks != operation.gitlinks {
        return Err("最终提交清单与确认时不同，请刷新".into());
    }
    let tree = checked(&["write-tree"], true, false)?;
    let tree = commit(&tree).ok_or(OUTCOME)?;
    if operation.original_tree.as_deref() == Some(tree) {
        return Err("暂无可提交的改动".into());
    }
    let current = git(
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "-uall",
            "--ignore-submodules=all",
        ],
        false,
        false,
    )?;
    if !current.success
        || super::fingerprint(cwd, &current.stdout, |args| git(args, false, false))?
            != plan.status_hash
        || !lock.original_matches(original.as_deref())?
    {
        return Err(CHANGED.into());
    }
    let mut args = vec![
        "commit-tree",
        tree,
        "--no-gpg-sign",
        "-m",
        &operation.message,
    ];
    if !plan.head.is_empty() {
        args.extend(["-p", &plan.head]);
    }
    let new = checked(&args, true, true)?;
    let new = commit(&new).ok_or(OUTCOME)?;
    let staged = fs::read(&index)?;
    if staged.len() as u64 > MAX_INDEX {
        return Err("暂存区超过大小限制".into());
    }
    lock.file.write_all(&staged)?;
    lock.file.sync_all()?;
    if !lock.original_matches(original.as_deref())? {
        return Err(CHANGED.into());
    }
    let old = if plan.head.is_empty() {
        "0".repeat(new.len())
    } else {
        plan.head.clone()
    };
    if !same_reference(&git, &operation.reference)? {
        return Err(CHANGED.into());
    }
    checked(
        &[
            "update-ref",
            "--no-deref",
            "-m",
            &operation.message,
            &operation.reference,
            new,
            &old,
        ],
        false,
        false,
    )?;
    let short = &new[..8];
    if !same_reference(&git, &operation.reference).unwrap_or(false) {
        return Ok(format!("已提交 {short}，当前分支已变化，暂存区保留"));
    }
    match lock.install(original.as_deref()) {
        Ok(()) => Ok(format!("已提交 {short}")),
        Err(_) => Ok(format!("已提交 {short}，暂存区尚未同步，请刷新核对")),
    }
}

fn same_reference(
    git: &impl Fn(&[&str], bool, bool) -> Result<GitOutput, Box<dyn Error>>,
    reference: &str,
) -> Result<bool, Box<dyn Error>> {
    let current = git(&["symbolic-ref", "--quiet", "HEAD"], false, false)?;
    Ok(if reference == "HEAD" {
        current.code == Some(1)
    } else {
        current.success && current.stdout.trim() == reference
    })
}

fn hash_index(bytes: Option<&[u8]>) -> Option<[u8; 32]> {
    bytes.map(|bytes| Sha256::digest(bytes).into())
}

struct IndexLock {
    dir: Dir,
    file: File,
    identity: Identity,
    installed: bool,
}

impl IndexLock {
    fn acquire(dir: Dir) -> Result<Self, Box<dyn Error>> {
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(cap_fs_ext::FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = dir
            .open_with("index.lock", &options)
            .map_err(|_| "暂存区正在被其他 Git 操作使用")?;
        let identity = identify(&file.try_clone()?.into_std())?;
        Ok(Self {
            dir,
            file,
            identity,
            installed: false,
        })
    }

    fn original_matches(&self, expected: Option<&[u8]>) -> Result<bool, Box<dyn Error>> {
        Ok(read_scoped_bytes(&self.dir, "index", MAX_INDEX)?.as_deref() == expected)
    }

    fn owns_name(&self) -> bool {
        let mut options = OpenOptions::new();
        options.read(true).follow(cap_fs_ext::FollowSymlinks::No);
        self.dir
            .open_with("index.lock", &options)
            .ok()
            .and_then(|file| identify(&file.into_std()).ok())
            .as_ref()
            == Some(&self.identity)
    }

    fn install(&mut self, expected: Option<&[u8]>) -> Result<(), Box<dyn Error>> {
        if !self.owns_name() || !self.original_matches(expected)? {
            return Err(CHANGED.into());
        }
        self.dir.rename("index.lock", &self.dir, "index")?;
        self.installed = true;
        Ok(())
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        if !self.installed && self.owns_name() {
            let _ = self.dir.remove_file("index.lock");
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
fn workspace_environment_commit_publishes_only_confirmed_files_and_keeps_the_index_on_rejection() {
    use serde_json::json;

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let repo = root.join("repo");
    let app = root.join("app");
    let projects = root.join("projects");
    for path in [&repo, &app, &projects] {
        fs::create_dir(path).unwrap();
    }
    let git = super::super::executable().unwrap();
    let command = |args: &[&str]| super::super::run(&git, &repo, args, &[]).unwrap();
    assert!(command(&["init", "-b", "main"]).success);
    for (key, value) in [
        ("user.name", "Fixture"),
        ("user.email", "fixture@example.invalid"),
        ("commit.gpgsign", "false"),
    ] {
        assert!(command(&["config", "--local", key, value]).success);
    }
    assert!(!valid_path(".env.fixture"));
    let workspace = crate::workspace::Workspace::new(app, projects);
    let input =
        crate::workspace::DirectoryInput::parse(&json!({"cwd":repo,"name":"提交样本"}), true)
            .unwrap();
    workspace.update_directory(input, true).ok().unwrap();
    let proposal = json!({"cwd":repo,"action":"commit","message":"提交样本"});
    fs::write(repo.join("first.txt"), b"initial").unwrap();
    let first = super::prepare(&workspace, &proposal).unwrap();
    assert!(first.description().contains("first.txt"));
    let result = super::apply(&workspace, first).unwrap();
    assert_eq!(result["changedFiles"], 0);
    assert!(result["workspaceNotice"]
        .as_str()
        .unwrap()
        .starts_with("已提交 "));
    assert_eq!(command(&["show", "HEAD:first.txt"]).stdout, "initial");
    let first_head = command(&["rev-parse", "HEAD"]).stdout;

    fs::write(repo.join("first.txt"), b"staged content").unwrap();
    assert!(command(&["add", "--", "first.txt"]).success);
    fs::write(repo.join("new.txt"), b"new content").unwrap();
    let before = fs::read(repo.join(".git/index")).unwrap();
    let stale = super::prepare(&workspace, &proposal).unwrap();
    fs::write(repo.join("new.txt"), b"new changed").unwrap();
    assert!(super::apply(&workspace, stale).is_err());
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), before);
    assert_eq!(command(&["rev-parse", "HEAD"]).stdout, first_head);
    let second = super::prepare(&workspace, &proposal).unwrap();
    assert!(second.description().contains("new.txt"));
    assert!(second.description().contains("first.txt"));
    let result = super::apply(&workspace, second).unwrap();
    assert_eq!(result["changedFiles"], 0);
    assert_eq!(command(&["rev-parse", "HEAD^"]).stdout, first_head);
    assert_eq!(command(&["show", "HEAD:new.txt"]).stdout, "new changed");
    assert_eq!(
        command(&["show", "HEAD:first.txt"]).stdout,
        "staged content"
    );
    assert!(command(&["status", "--porcelain"]).stdout.is_empty());
    assert!(
        command(&[
            "update-index",
            "--add",
            "--cacheinfo",
            "160000",
            first_head.trim(),
            "embedded-sample",
        ])
        .success
    );
    let reference = super::prepare(&workspace, &proposal).unwrap();
    assert!(reference
        .description()
        .contains("子模块引用　embedded-sample"));
    super::apply(&workspace, reference).unwrap();
    let tree_entry = command(&["ls-tree", "HEAD", "embedded-sample"]).stdout;
    assert!(tree_entry.starts_with(&format!("160000 commit {}", first_head.trim())));
    assert!(!repo.join(".git/index.lock").exists());
}
