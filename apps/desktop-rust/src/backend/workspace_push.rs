use super::{commit, local_commit, repository_scope, GitOutput, MutationPlan, CHANGED};
use std::{error::Error, fs, path::Path, time::Duration};

const LIMIT: &str = "201";
const TARGET_CHANGED: &str = "远端上游已变化，请先在 Git 中获取最新状态，再重新确认";
const UNKNOWN: &str = "推送结果待核对，请先核对远端分支再重试";

#[derive(PartialEq, Eq)]
pub(super) struct Push {
    source: String,
    remote: String,
    url: String,
    reference: String,
    tracking: String,
    base: String,
    commits: Vec<String>,
}

impl Push {
    pub(super) fn description(&self, cwd: &Path, current: &str) -> String {
        format!(
            "工作目录　{}\n当前分支　{current}\n远端　{}（{}）\n上游分支　{}\n待推送　{} 个提交\n{}",
            cwd.display(), self.remote, self.url, self.reference, self.commits.len(),
            self.commits.iter().map(|id| &id[..12]).collect::<Vec<_>>().join(" ")
        )
    }
}

pub(super) fn prepare(
    head: &str,
    git: &impl Fn(&[&str]) -> Result<GitOutput, Box<dyn Error>>,
) -> Result<Push, Box<dyn Error>> {
    let output = git(&["symbolic-ref", "--quiet", "HEAD"])?;
    let branch = output.stdout.trim_end_matches(['\r', '\n']);
    if !output.success || !valid_ref(branch, "refs/heads/") {
        return Err("请先切换到已有上游的本地分支".into());
    }
    let result = git(&[
        "for-each-ref",
        "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)",
        branch,
    ])?;
    let parts = result
        .stdout
        .trim_end_matches(['\r', '\n'])
        .split('\0')
        .collect::<Vec<_>>();
    let [name, remote, reference, tracking] = parts.as_slice() else {
        return Err("当前分支需要已配置的远端上游".into());
    };
    if !result.success
        || *name != branch
        || remote.is_empty()
        || *remote == "."
        || remote.starts_with('-')
        || remote.chars().any(char::is_control)
        || !valid_ref(reference, "refs/heads/")
        || !valid_ref(tracking, "refs/remotes/")
        || !git(&["check-ref-format", reference])?.success
        || !git(&["check-ref-format", tracking])?.success
    {
        return Err("当前分支需要已配置的远端上游".into());
    }
    let url = git(&["remote", "get-url", "--push", "--all", "--", remote])?;
    let address = url.stdout.trim_end_matches(['\r', '\n']);
    if !url.success || !allowed_address(address) {
        return Err("远端需要单一 HTTPS 或 SSH 推送地址，地址中不能含密码".into());
    }
    let tracking_kind = git(&["symbolic-ref", "--quiet", tracking])?;
    if tracking_kind.code != Some(1) {
        return Err(TARGET_CHANGED.into());
    }
    let base = git(&["rev-parse", "--verify", tracking])?;
    let base = base
        .success
        .then(|| commit(&base.stdout))
        .flatten()
        .ok_or(TARGET_CHANGED)?;
    if git(&["merge-base", "--is-ancestor", base, head])?.code != Some(0) {
        return Err(TARGET_CHANGED.into());
    }
    let span = format!("{base}..{head}");
    let result = git(&["rev-list", "--max-count", LIMIT, &span, "--"])?;
    let commits = result
        .stdout
        .split_inclusive('\n')
        .map(|line| commit(line).map(str::to_owned))
        .collect::<Option<Vec<_>>>()
        .filter(|rows| result.success && rows.len() < 201)
        .ok_or("待推送提交过多或无法读取，请在 Git 中核对")?;
    if commits.is_empty() {
        return Err("当前分支没有待推送的提交".into());
    }
    Ok(Push {
        source: branch.into(),
        remote: (*remote).into(),
        url: address.into(),
        reference: (*reference).into(),
        tracking: (*tracking).into(),
        base: base.into(),
        commits,
    })
}

fn valid_ref(reference: &str, prefix: &str) -> bool {
    reference.len() <= 512
        && reference
            .strip_prefix(prefix)
            .is_some_and(|name| !name.is_empty())
        && !reference
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
}

fn allowed_address(address: &str) -> bool {
    if address.is_empty()
        || address.len() > 2048
        || address.chars().any(|c| c.is_whitespace() || c.is_control())
        || address.contains(['\\', '?', '#', '%'])
    {
        return false;
    }
    if let Ok(url) = tauri::Url::parse(address) {
        if address.starts_with("https://") || address.starts_with("ssh://") {
            return url.host_str().is_some_and(|host| !host.starts_with('-'))
                && url.path().len() > 1
                && url.password().is_none()
                && if url.scheme() == "https" {
                    url.username().is_empty()
                } else {
                    valid_user(url.username())
                };
        }
        #[cfg(test)]
        if url.scheme() == "file" {
            return url
                .to_file_path()
                .ok()
                .zip(dunce::canonicalize(std::env::temp_dir()).ok())
                .is_some_and(|(path, temporary)| path.starts_with(temporary));
        }
    }
    // The common Git SSH syntax keeps the path relative to the remote user.
    let (user, location) = address.split_once('@').unwrap_or(("", address));
    valid_user(user)
        && location.split_once(':').is_some_and(|(host, path)| {
            !host.is_empty()
                && !host.starts_with('-')
                && host
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
                && !path.is_empty()
                && !path.starts_with('-')
                && !path.contains(['@', ':'])
        })
}

fn valid_user(user: &str) -> bool {
    !user.starts_with('-')
        && user
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}

pub(super) fn apply(
    plan: &MutationPlan,
    operation: &Push,
    local: &impl Fn(&[&str]) -> Result<GitOutput, Box<dyn Error>>,
) -> Result<String, Box<dyn Error>> {
    let temporary = tempfile::tempdir()?;
    let root = dunce::canonicalize(temporary.path())?;
    let metadata = plan
        .directory
        .link
        .as_ref()
        .map(|link| &link.primary)
        .unwrap_or(&plan.directory.cwd)
        .join(".git");
    let objects = metadata.join("objects");
    let safe = |args: &[&str], use_objects: bool| {
        let mut command = super::super::git_command(&plan.executable, &root, args, &[])?;
        if use_objects {
            command.env("GIT_DIR", &root);
        }
        super::super::run_command(command)
    };
    let hash = if plan.head.len() == 64 {
        "--object-format=sha256"
    } else {
        "--object-format=sha1"
    };
    if !safe(&["init", "--bare", "--quiet", "--template=", hash], false)?.success {
        return Err("无法准备独立的 Git 推送环境".into());
    }
    let path = objects
        .to_str()
        .filter(|path| !path.contains(['\n', '\r']))
        .ok_or(CHANGED)?;
    fs::write(root.join("objects/info/alternates"), format!("{path}\n"))?;
    let span = format!("{}..{}", operation.base, plan.head);
    scan(&span, &|args| safe(args, true))?;
    if repository_scope(&plan.directory)?.as_ref() != Some(&plan.scope)
        || local(&["symbolic-ref", "--quiet", "HEAD"])?
            .stdout
            .trim_end_matches(['\r', '\n'])
            != operation.source
        || commit(&local(&["rev-parse", "--verify", &operation.source])?.stdout)
            != Some(plan.head.as_str())
        || commit(&local(&["rev-parse", "--verify", &operation.tracking])?.stdout)
            != Some(operation.base.as_str())
    {
        return Err(CHANGED.into());
    }
    let hooks = root.join("hooks");
    fs::create_dir_all(&hooks)?;
    let hook = hooks.join("pre-push");
    fs::write(
        &hook,
        concat!(
            "#!/bin/sh\n",
            "IFS=' ' read -r source actual target previous || exit 0\n",
            "[ \"$actual\" = \"$WORKBENCH_PUSH_HEAD\" ] && ",
            "[ \"$target\" = \"$WORKBENCH_PUSH_REF\" ] && ",
            "[ \"$previous\" = \"$WORKBENCH_PUSH_BASE\" ] && ",
            "! IFS= read -r extra || { echo WORKBENCH_PUSH_TARGET_CHANGED >&2; exit 1; }\n"
        ),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o700))?;
    }
    let refspec = format!("{}:{}", plan.head, operation.reference);
    let args = [
        "-c",
        "http.followRedirects=false",
        "-c",
        "credential.useHttpPath=true",
        "push",
        "--porcelain",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "--signed=false",
        "--",
        &operation.url,
        &refspec,
    ];
    let transport = if operation.url.starts_with("https://") {
        "https"
    } else {
        "ssh"
    };
    #[cfg(test)]
    let transport = if operation.url.starts_with("file://") {
        "file"
    } else {
        transport
    };
    let mut command = super::super::git_command(&plan.executable, &root, &args, &[])?;
    command
        .env("GIT_DIR", &root)
        .env("GIT_ALLOW_PROTOCOL", transport)
        .env("WORKBENCH_PUSH_HEAD", &plan.head)
        .env("WORKBENCH_PUSH_REF", &operation.reference)
        .env("WORKBENCH_PUSH_BASE", &operation.base);
    if transport != "file" {
        configure_transport(&mut command, &plan.executable, transport, &operation.url)?;
    }
    let pushed = super::super::run_command_with_timeout(command, Duration::from_secs(60))
        .map_err(|_| UNKNOWN)?;
    if !pushed.success {
        if pushed
            .stderr
            .lines()
            .any(|line| line == "WORKBENCH_PUSH_TARGET_CHANGED")
        {
            return Err(TARGET_CHANGED.into());
        }
        if pushed
            .stdout
            .lines()
            .any(|line| line.starts_with("!\t") && line.contains("[rejected]"))
        {
            return Err(TARGET_CHANGED.into());
        }
        return Err(UNKNOWN.into());
    }
    if !pushed.stdout.lines().any(|line| {
        let mut fields = line.split('\t');
        matches!(fields.next(), Some(" " | "=")) && fields.next() == Some(&refspec)
    }) {
        return Err(UNKNOWN.into());
    }
    let synced = local(&[
        "update-ref",
        "--no-deref",
        &operation.tracking,
        &plan.head,
        &operation.base,
    ]);
    if synced.is_err() {
        return Ok("远端已确认，本地上游状态待刷新".into());
    }
    Ok(format!(
        "已推送到 {} 的 {}",
        operation.remote,
        operation.reference.trim_start_matches("refs/heads/")
    ))
}

fn configure_transport(
    command: &mut std::process::Command,
    executable: &Path,
    transport: &str,
    url: &str,
) -> Result<(), Box<dyn Error>> {
    let user_dir = crate::profile::system_home()?;
    #[cfg(target_os = "macos")]
    {
        let _ = executable;
        command
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("HOME", &user_dir);
    }
    #[cfg(windows)]
    {
        let installation = executable.parent().and_then(Path::parent).ok_or(CHANGED)?;
        command
            .env(
                "PATH",
                std::env::join_paths([
                    installation.join("mingw64/bin"),
                    installation.join("usr/bin"),
                    installation.join("cmd"),
                ])?,
            )
            .env("HOME", &user_dir)
            .env("USERPROFILE", &user_dir);
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = (&user_dir, executable);
    if transport == "ssh" {
        if let Some(socket) = std::env::var_os("SSH_AUTH_SOCK") {
            command.env("SSH_AUTH_SOCK", socket);
        }
        command.env(
            "GIT_SSH_COMMAND",
            "ssh -F none -o BatchMode=yes -o StrictHostKeyChecking=yes",
        );
    } else {
        #[cfg(target_os = "macos")]
        let helper = "!f() { test \"$1\" != get || git credential-osxkeychain get; }; f";
        #[cfg(windows)]
        let helper = "!f() { test \"$1\" != get || git credential-manager get; }; f";
        #[cfg(not(any(target_os = "macos", windows)))]
        let helper = "";
        command
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "credential.helper")
            .env("GIT_CONFIG_VALUE_0", helper)
            .env("GCM_INTERACTIVE", "never");
        if tauri::Url::parse(url).is_ok_and(|parsed| parsed.host_str() == Some("github.com")) {
            if let Some(gh) = super::super::super::github::executable() {
                command.env("GIT_CONFIG_COUNT", "2")
                    .env("GIT_CONFIG_KEY_1", "credential.https://github.com.helper")
                    .env("GIT_CONFIG_VALUE_1", "!f() { test \"$1\" != get || \"$WORKBENCH_PUSH_GH\" auth git-credential get; }; f")
                    .env("WORKBENCH_PUSH_GH", gh)
                    .env("GH_PROMPT_DISABLED", "1");
            }
        }
    }
    Ok(())
}

fn scan(
    span: &str,
    git: &impl Fn(&[&str]) -> Result<GitOutput, Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    let files = git(&[
        "log",
        "--format=",
        "--name-only",
        "--no-renames",
        "--diff-merges=separate",
        "-z",
        span,
        "--",
    ])?;
    if !files.success
        || files
            .stdout
            .split_terminator('\0')
            .filter(|path| !path.is_empty())
            .any(|path| !local_commit::valid_path(path))
    {
        return Err("待推送提交包含受保护路径或文件清单无法读取".into());
    }
    let content = git(&[
        "log",
        "--format=fuller",
        "--patch",
        "--text",
        "--no-renames",
        "--diff-merges=separate",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        span,
        "--",
    ])?;
    let sensitive = regex::Regex::new(concat!(
        r"(?i)(?:/",
        r"Users/|[a-z]:\\Users\\|",
        r"\b(?:sk-|cli_)[a-z0-9_-]{12,}|\bBearer[ \t]+[a-z0-9._-]{12,}|",
        r"\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[a-z0-9_-]{12,}|",
        r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|",
        r#"\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password)["']?\s*[=:]\s*["']?[a-z0-9_+/.=-]{12,}|"#,
        r"://[^/\s:@]+:[^/\s@]+@|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----)"
    ))?;
    if !content.success || sensitive.is_match(&content.stdout) {
        return Err("待推送提交包含疑似凭据或本机路径，或内容超出可核对范围".into());
    }
    if content.stdout.lines().any(|line| {
        line.strip_prefix([' ', '+']) == Some("version https://git-lfs.github.com/spec/v1")
    }) {
        return Err("待推送提交包含 Git LFS 文件，请使用配置了 Git LFS 的 Git 推送".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[test]
fn workspace_environment_push_updates_only_the_confirmed_existing_upstream() {
    use serde_json::json;

    let temporary = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temporary.path()).unwrap();
    let repo = root.join("repo");
    let remote = root.join("remote.git");
    let app = root.join("app");
    let projects = root.join("projects");
    for dir in [&repo, &remote, &app, &projects] {
        fs::create_dir(dir).unwrap();
    }
    let executable = super::super::executable().unwrap();
    let git = |cwd: &Path, args: &[&str]| {
        let mut command = super::super::git_command(&executable, cwd, args, &[]).unwrap();
        command.env("GIT_ALLOW_PROTOCOL", "file");
        super::super::run_command(command).unwrap()
    };
    let checked = |cwd: &Path, args: &[&str]| {
        let result = git(cwd, args);
        assert!(result.success, "{args:?} 停止于 {}", result.stderr);
        result.stdout.trim().to_owned()
    };
    let url = tauri::Url::from_directory_path(&remote).unwrap();
    checked(&remote, &["init", "--bare", "-b", "main"]);
    checked(&repo, &["init", "-b", "main"]);
    checked(&repo, &["config", "user.name", "Fixture"]);
    checked(&repo, &["config", "user.email", "fixture@example.invalid"]);
    checked(&repo, &["config", "commit.gpgsign", "false"]);
    checked(&repo, &["remote", "add", "origin", url.as_str()]);
    fs::write(repo.join("readme.txt"), b"base\n").unwrap();
    checked(&repo, &["add", "readme.txt"]);
    checked(&repo, &["commit", "-m", "base"]);
    let base = checked(&repo, &["rev-parse", "HEAD"]);
    checked(&repo, &["push", "-u", "origin", "main"]);
    fs::write(repo.join("readme.txt"), b"new content\n").unwrap();
    checked(&repo, &["commit", "-am", "to upstream"]);
    let head = checked(&repo, &["rev-parse", "HEAD"]);

    let workspace = crate::workspace::Workspace::new(app, projects);
    let input =
        crate::workspace::DirectoryInput::parse(&json!({"cwd":repo,"name":"推送样本"}), true)
            .unwrap();
    workspace.update_directory(input, true).ok().unwrap();
    let proposal = json!({"cwd":repo,"action":"push"});
    let plan = super::prepare(&workspace, &proposal).unwrap();
    assert!(plan.description().contains("上游分支　refs/heads/main"));
    assert!(plan.description().contains(&head[..12]));
    assert_eq!(checked(&remote, &["rev-parse", "refs/heads/main"]), base);
    // Simulate disappearance after confirmation. The push must not re-create it.
    checked(&remote, &["update-ref", "-d", "refs/heads/main", &base]);
    let error = super::apply(&workspace, plan).unwrap_err();
    assert_eq!(error.to_string(), TARGET_CHANGED);
    assert!(!git(&remote, &["rev-parse", "--verify", "refs/heads/main"]).success);
    checked(&remote, &["update-ref", "refs/heads/main", &base]);

    let plan = super::prepare(&workspace, &proposal).unwrap();
    let reply = super::apply(&workspace, plan).unwrap();
    assert_eq!(reply["ahead"], 0);
    assert_eq!(reply["workspaceNotice"], "已推送到 origin 的 main");
    assert_eq!(checked(&remote, &["rev-parse", "refs/heads/main"]), head);
    assert_eq!(
        checked(&repo, &["rev-parse", "refs/remotes/origin/main"]),
        head
    );

    let samples = [
        ["gh", "p_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"].concat(),
        ["{\"password\":\"", "abcdefghijklmnop", "\"}"].concat(),
        ["password: ", "abcdefghijklmnop"].concat(),
    ];
    for sample in samples {
        fs::write(repo.join("readme.txt"), sample).unwrap();
        checked(&repo, &["commit", "-am", "sensitive fixture"]);
        let plan = super::prepare(&workspace, &proposal).unwrap();
        let error = super::apply(&workspace, plan).unwrap_err();
        assert!(error.to_string().contains("疑似凭据"));
        assert_eq!(checked(&remote, &["rev-parse", "refs/heads/main"]), head);
        checked(&repo, &["update-ref", "refs/heads/main", &head]);
    }
}
