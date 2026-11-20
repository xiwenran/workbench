use super::{
    authorized_directory, commit, metadata_path, repository_scope, run, Directory, RepoScope,
    CHANGED,
};
use crate::file_identity::{identify, matches_directory, Identity};
use crate::workspace::Workspace;
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use std::{
    error::Error,
    ffi::OsStr,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

const TREE: &str = "工作目录";
const ADMIN: &str = "Git 暂存记录";
const GUIDE: &str = "恢复位置.txt";

#[derive(PartialEq, Eq)]
pub(super) struct Removal {
    source: Directory,
    target: Directory,
    scope: RepoScope,
    worktree: Identity,
    metadata: Identity,
    head: String,
    branch: Option<String>,
    changes: [u8; 32],
    dirty: bool,
    executable: PathBuf,
}

impl Removal {
    pub(super) fn description(&self) -> String {
        format!(
            "移除工作树　{}\n分支　{}\n当前提交　{}\n文件和 Git 暂存记录将移入回收目录。",
            self.target.cwd.display(),
            self.branch.as_deref().unwrap_or("分离 HEAD"),
            &self.head[..12]
        )
    }

    pub(super) fn unsafe_to_discard(&self) -> Option<String> {
        (self.dirty || self.branch.is_none()).then(|| format!(
            "工作树　{}\n这里有未提交或忽略的文件、子模块，或使用了分离 HEAD。回收后此目录会从 Git 工作树列表移除。",
            self.target.cwd.display()))
    }
}

fn primary(directory: &Directory) -> &Path {
    directory
        .link
        .as_ref()
        .map(|link| link.primary.as_path())
        .unwrap_or(&directory.cwd)
}

pub(super) fn prepare(
    workspace: &Workspace,
    source: &Directory,
    executable: &Path,
    path: &Path,
) -> Result<Removal, Box<dyn Error>> {
    if path == primary(source)
        || source.cwd.starts_with(path)
        || path.starts_with(primary(source).join(".git"))
    {
        return Err("当前工作树、主工作树及 Git 数据目录受保护".into());
    }
    let target = authorized_directory(workspace, path)?
        .filter(|directory| {
            directory.cwd == path
                && directory
                    .link
                    .as_ref()
                    .is_some_and(|link| link.primary == primary(source))
        })
        .ok_or("只能移除当前仓库中已登记的关联工作树")?;
    let scope = repository_scope(&target)?.ok_or(CHANGED)?;
    let meta = metadata_path(&target);
    let checkout = open_dir(path)?;
    let admin = open_dir(&meta)?;
    for name in [
        "locked",
        "index.lock",
        "HEAD.lock",
        "REVERT_HEAD",
        "CHERRY_PICK_HEAD",
        "MERGE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
    ] {
        if !admin
            .symlink_metadata(name)
            .is_err_and(|error| error.kind() == ErrorKind::NotFound)
        {
            return Err("工作树已锁定或有 Git 操作进行中，请先在 Git 中处理".into());
        }
    }
    let flags = vec![
        format!("--git-dir={}", meta.display()),
        format!("--work-tree={}", path.display()),
    ];
    let git = |args: &[&str]| run(executable, path, args, &flags);
    let filters = git(&[
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        r"^filter\..*\.(clean|process|smudge)$",
    ])?;
    if filters.code != Some(1) || !filters.stdout.is_empty() {
        return Err("工作树有自定义文件过滤器，请使用 Git 工具处理".into());
    }
    let head = git(&["rev-parse", "--verify", "HEAD^{commit}"])?;
    let head = head
        .success
        .then(|| commit(&head.stdout))
        .flatten()
        .ok_or(CHANGED)?
        .to_owned();
    let branch = git(&["symbolic-ref", "--quiet", "--short", "HEAD"])?;
    let branch = match branch.code {
        Some(0) => Some(branch.stdout.trim_end_matches(['\r', '\n']).to_owned()),
        Some(1) => None,
        _ => return Err(CHANGED.into()),
    };
    if branch
        .as_ref()
        .is_some_and(|name| name.is_empty() || name.chars().any(char::is_control))
    {
        return Err(CHANGED.into());
    }
    let status = git(&[
        "status",
        "--porcelain=v2",
        "-z",
        "--ignored=matching",
        "-unormal",
        "--ignore-submodules=all",
    ])?;
    let index = git(&["ls-files", "--stage", "-z"])?;
    if !status.success || !index.success || repository_scope(&target)?.as_ref() != Some(&scope) {
        return Err(CHANGED.into());
    }
    let has_submodule = index
        .stdout
        .split_terminator('\0')
        .any(|row| row.starts_with("160000 "));
    Ok(Removal {
        source: Directory {
            cwd: source.cwd.clone(),
            link: source.link.as_ref().map(|link| super::super::Linked {
                primary: link.primary.clone(),
                name: link.name.clone(),
            }),
        },
        target,
        scope,
        worktree: id(&checkout)?,
        metadata: id(&admin)?,
        head,
        branch,
        changes: status.stdout_digest,
        dirty: !status.stdout.is_empty() || has_submodule,
        executable: executable.into(),
    })
}

pub(super) fn apply(workspace: &Workspace, removal: &Removal) -> Result<String, Box<dyn Error>> {
    move_to_recovery(workspace, removal, recycle)
}

fn move_to_recovery(
    workspace: &Workspace,
    removal: &Removal,
    recycle: impl FnOnce(&Path, &Identity) -> Result<String, Box<dyn Error>>,
) -> Result<String, Box<dyn Error>> {
    let checkout = &removal.target.cwd;
    let metadata = metadata_path(&removal.target);
    let checkout_parent = open_dir(checkout.parent().ok_or(CHANGED)?)?;
    let admin_parent = open_dir(metadata.parent().ok_or(CHANGED)?)?;
    let checkout_name = checkout.file_name().ok_or(CHANGED)?;
    let admin_name = metadata.file_name().ok_or(CHANGED)?;
    let anchor = primary(&removal.source).parent().ok_or(CHANGED)?;
    let (anchor_dir, base) = recovery_root(anchor)?;
    let device = id(&anchor_dir)?.device;
    if removal.worktree.device != device || removal.metadata.device != device {
        return Err("工作树、Git 暂存记录和回收目录须在同一磁盘".into());
    }
    if prepare(workspace, &removal.source, &removal.executable, checkout)? != *removal {
        return Err(CHANGED.into());
    }
    let slot = format!("工作树-{}", uuid::Uuid::new_v4().simple());
    let mut builder = cap_std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    anchor_dir.create_dir_with(&slot, &builder)?;
    let stage = anchor_dir.open_dir_nofollow(&slot)?;
    let path = base.join(&slot);
    let stage_id = id(&stage)?;
    let result = (|| {
        if !matches_directory(&path, &stage_id)
            || !matches_directory(checkout, &removal.worktree)
            || !matches_directory(&metadata, &removal.metadata)
        {
            return Err(CHANGED.into());
        }
        let mut guide = stage.open_with(
            GUIDE,
            cap_std::fs::OpenOptions::new().write(true).create_new(true),
        )?;
        writeln!(
            guide,
            "请在原位置空闲且主仓仍可用时，分别放回这两个目录。\n{TREE}\n{}\n\n{ADMIN}\n{}",
            checkout.display(),
            metadata.display()
        )?;
        guide.sync_all()?;
        drop(guide);
        rename(
            &checkout_parent,
            checkout_name,
            &stage,
            OsStr::new(TREE),
            &removal.worktree,
        )?;
        rename(
            &admin_parent,
            admin_name,
            &stage,
            OsStr::new(ADMIN),
            &removal.metadata,
        )?;
        if !matches_directory(&path, &stage_id) {
            return Err(CHANGED.into());
        }
        recycle(&path, &stage_id)
    })();
    if result.is_ok() {
        return result;
    }
    if !matches_directory(&path, &stage_id) {
        return Err("回收结果待核对，请检查系统废纸篓和原工作树位置".into());
    }
    let restored_admin = restore(&stage, ADMIN, &admin_parent, admin_name, &removal.metadata);
    let restored_tree = restore(
        &stage,
        TREE,
        &checkout_parent,
        checkout_name,
        &removal.worktree,
    );
    if restored_admin.is_err() || restored_tree.is_err() {
        return Err(format!("回收未完成，无法自动放回的目录保留在 {}", path.display()).into());
    }
    let _ = stage.remove_file(GUIDE);
    let _ = stage.remove_open_dir();
    result
}

fn open_dir(path: &Path) -> std::io::Result<Dir> {
    if dunce::canonicalize(path).as_deref().ok() != Some(path) {
        return Err(std::io::Error::other(CHANGED));
    }
    Dir::open_ambient_dir(path, ambient_authority())
}

fn id(dir: &Dir) -> std::io::Result<Identity> {
    identify(&dir.try_clone()?.into_std_file())
}

fn restore(
    stage: &Dir,
    saved: &str,
    parent: &Dir,
    name: &OsStr,
    expected: &Identity,
) -> std::io::Result<()> {
    match stage.symlink_metadata(saved) {
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if id(&parent.open_dir_nofollow(name)?)? == *expected {
                Ok(())
            } else {
                Err(std::io::Error::other(CHANGED))
            }
        }
        Ok(_) => rename(stage, OsStr::new(saved), parent, name, expected),
        Err(error) => Err(error),
    }
}

fn rename(
    source: &Dir,
    name: &OsStr,
    target: &Dir,
    new_name: &OsStr,
    expected: &Identity,
) -> std::io::Result<()> {
    let actual = source.open_dir_nofollow(name)?;
    if id(&actual)? != *expected {
        return Err(std::io::Error::other(CHANGED));
    }
    #[cfg(target_os = "macos")]
    crate::file_identity::rename_relative_noclobber_to(source, target, name, new_name)?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            ReOpenFile, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        let existing = actual.into_std_file();
        let raw = unsafe {
            ReOpenFile(
                existing.as_raw_handle(),
                0x0001_0000,
                FILE_SHARE_DELETE | FILE_SHARE_READ | FILE_SHARE_WRITE,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            )
        };
        if raw == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let file = unsafe { std::fs::File::from_raw_handle(raw) };
        crate::file_identity::rename_open_noclobber(&file, target, new_name)?;
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    return Err(std::io::Error::other("当前平台暂不支持工作树回收"));
    #[cfg(any(target_os = "macos", windows))]
    if id(&target.open_dir_nofollow(new_name)?)? == *expected {
        Ok(())
    } else {
        Err(std::io::Error::other(CHANGED))
    }
}

fn recovery_root(anchor: &Path) -> Result<(Dir, PathBuf), Box<dyn Error>> {
    let dir = open_dir(anchor)?;
    #[cfg(windows)]
    {
        match dir.create_dir(".Trash") {
            Ok(()) => (),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.into()),
        }
        Ok((dir.open_dir_nofollow(".Trash")?, anchor.join(".Trash")))
    }
    #[cfg(not(windows))]
    Ok((dir, anchor.into()))
}

#[cfg(target_os = "macos")]
fn recycle(path: &Path, identity: &Identity) -> Result<String, Box<dyn Error>> {
    use crate::backend::mobile_douyin::cleanup::{
        recycle_reference, resolved_path, system_recycle,
    };
    objc2::rc::autoreleasepool(|_| {
        let reference =
            recycle_reference(identity, true).map_err(|_| "系统无法绑定工作树回收目录")?;
        if resolved_path(&reference).as_deref() != Some(path) {
            return Err(CHANGED.into());
        }
        system_recycle(&reference).map_err(|_| "系统废纸篓未确认回收结果")?;
        Ok(format!(
            "工作树已移入废纸篓（{}）",
            path.file_name().ok_or(CHANGED)?.to_string_lossy()
        ))
    })
}

#[cfg(windows)]
fn recycle(path: &Path, _: &Identity) -> Result<String, Box<dyn Error>> {
    Ok(format!("工作树已移入回收目录 {}", path.display()))
}

#[cfg(not(any(target_os = "macos", windows)))]
fn recycle(_: &Path, _: &Identity) -> Result<String, Box<dyn Error>> {
    Err("当前平台暂不支持工作树回收".into())
}

#[cfg(target_os = "macos")]
#[test]
fn workspace_environment_removal_preserves_files_and_index_and_rolls_back_a_failed_recycle() {
    use serde_json::json;
    use std::fs;

    let temporary = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temporary.path()).unwrap();
    let repo = root.join("repo");
    let tree = root.join("linked");
    let app = root.join("app");
    let projects = root.join("projects");
    for directory in [&repo, &app, &projects] {
        fs::create_dir(directory).unwrap();
    }
    let exe = super::super::executable().unwrap();
    let git = |cwd: &Path, args: &[&str]| {
        let flags = vec![
            "-c".to_owned(),
            "user.name=Fixture".to_owned(),
            "-c".to_owned(),
            "user.email=fixture@example.invalid".to_owned(),
        ];
        let output = run(&exe, cwd, args, &flags).unwrap();
        assert!(output.success, "{}", output.stderr);
        output.stdout
    };
    git(&repo, &["init", "-b", "main"]);
    fs::write(repo.join("notes.txt"), b"base\n").unwrap();
    git(&repo, &["add", "notes.txt"]);
    git(&repo, &["commit", "-m", "fixture"]);
    git(
        &repo,
        &["worktree", "add", "-b", "linked", tree.to_str().unwrap()],
    );
    let meta = repo.join(".git/worktrees/linked");
    let workspace = Workspace::new(app, projects);
    let directory =
        crate::workspace::DirectoryInput::parse(&json!({"cwd":repo,"name":"移除样本"}), true)
            .unwrap();
    workspace.update_directory(directory, true).ok().unwrap();
    let source = authorized_directory(&workspace, &repo).unwrap().unwrap();
    assert!(prepare(&workspace, &source, &exe, &repo).is_err());
    let proposal = json!({"cwd":repo,"action":"removeWorktree","target":tree});
    let clean = super::prepare(&workspace, &proposal).unwrap();
    assert!(clean.removal_detail().is_none());
    let oid = git(&tree, &["rev-parse", "HEAD"]);
    git(
        &tree,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            "160000",
            oid.trim(),
            "example-module",
        ],
    );
    assert!(super::prepare(&workspace, &proposal)
        .unwrap()
        .removal_detail()
        .is_some());
    git(&tree, &["update-index", "--force-remove", "example-module"]);
    fs::write(tree.join("notes.txt"), b"staged\n").unwrap();
    git(&tree, &["add", "notes.txt"]);
    fs::write(tree.join("notes.txt"), b"unstaged\n").unwrap();
    fs::write(tree.join("scratch.txt"), b"untracked\n").unwrap();
    assert!(super::apply(&workspace, clean).is_err());
    let dirty = super::prepare(&workspace, &proposal).unwrap();
    assert!(dirty.removal_detail().is_some());
    let super::Action::Remove(operation) = dirty.action else {
        panic!("expected removal")
    };
    let original_index = fs::read(meta.join("index")).unwrap();
    let failure = move_to_recovery(&workspace, &operation, |path, _| {
        assert!(path.join(TREE).join("scratch.txt").exists());
        Err("fixture recycle stopped".into())
    });
    assert_eq!(failure.unwrap_err().to_string(), "fixture recycle stopped");
    assert_eq!(fs::read(meta.join("index")).unwrap(), original_index);
    assert_eq!(fs::read(tree.join("notes.txt")).unwrap(), b"unstaged\n");
    let recovered = root.join("recovery-fixture");
    move_to_recovery(&workspace, &operation, |path, _| {
        fs::rename(path, &recovered)?;
        Ok("回收测试完成".into())
    })
    .unwrap();
    assert_eq!(
        fs::read(recovered.join(ADMIN).join("index")).unwrap(),
        original_index
    );
    assert_eq!(
        fs::read(recovered.join(TREE).join("scratch.txt")).unwrap(),
        b"untracked\n"
    );
    assert!(recovered.join(GUIDE).is_file());
    assert!(!tree.exists() && !meta.exists());
    assert!(!git(&repo, &["worktree", "list", "--porcelain"]).contains(tree.to_str().unwrap()));
    assert!(
        git(&repo, &["show-ref", "--verify", "refs/heads/linked"]).contains("refs/heads/linked")
    );
}
