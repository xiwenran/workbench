use super::{backup, full_name, local_projects, positive_id, Failure, Output, Result};
use crate::{
    file_identity::{identify, Identity},
    workspace::{knowledge, Workspace},
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use hyper::StatusCode;
use icu_casemap::CaseMapper;
use icu_normalizer::ComposingNormalizer;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use regex::{bytes::Regex as BytesRegex, Regex};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};

pub(super) const MAX_FILES: usize = 5000;
pub(super) const MAX_TOTAL: u64 = 512 * 1024 * 1024;
pub(super) const MAX_FILE: u64 = 50 * 1024 * 1024;
const MAX_IGNORE: u64 = 128 * 1024;
const MAX_ENTRIES: usize = 20_000;
const MAX_RULES: usize = 2_000;
const MAX_PROJECTED_BLOBS: usize = 11_000;
const TARGET: Failure = Failure(
    StatusCode::CONFLICT,
    "BACKUP_TARGET_CHANGED",
    "无法确认目标仓库、分支或写入权限，请刷新关联后重试",
);
const SOURCE: Failure = Failure(
    StatusCode::CONFLICT,
    "BACKUP_SOURCE_CHANGED",
    "项目目录或文件无法读取，请确认本地文件后重新预览",
);
const PROTECTED: Failure = Failure(
    StatusCode::FORBIDDEN,
    "BACKUP_PROTECTED_DIRECTORY",
    "知识库与工作台内部数据目录不在项目备份范围内",
);
const METADATA: &str = "{id,repository:.full_name,url:.html_url,visibility,branch:.default_branch,push:.permissions.push,archived}";
pub(super) static EXCLUDED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)^(?:\.env(?:\..*)?|\.git|\.codex|\.claude|\.ssh|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|keys?|auth\.json|token(?:[.-].*)?|\.tmp|tmp|logs|sessions?|node_modules|cache|\.cache|\.ds_store|.*(?:credentials|secrets).*|.*\.(?:key|pem|p12|pfx|jks|keystore))$"
).expect("static file exclusion pattern")
});
pub(super) static SECRET: LazyLock<BytesRegex> = LazyLock::new(|| {
    BytesRegex::new(
    r#"(?i-u)(?:-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})|\bBearer\s+[A-Za-z0-9_.-]{16,}|(?:api[_-]?key|password|secret|(?:access|auth|refresh)[_-]?token|token)["']?\s*[=:]\s*["']?[^\s"']{8,}|https?://[^\s/@]+:[^\s/@]+@)"#
).expect("static content exclusion pattern")
});

pub(super) struct Plan {
    pub(super) response: Value,
    pub(super) tree: String,
    pub(super) known: HashSet<String>,
    root: PathBuf,
    identity: Identity,
}

pub(super) fn preview(
    app_data: &Path,
    workspace: &Workspace,
    input: &Value,
    mut invoke: impl FnMut(&[&str]) -> Result<Output>,
) -> Result<Plan> {
    let project = backup::project_id(input)?;
    let current_project = || {
        local_projects(workspace)?
            .into_iter()
            .find(|row| row["id"] == project)
            .ok_or(backup::INVALID)
    };
    let local = current_project()?;
    let mapping = backup::mapped_project(app_data, workspace, project)?;
    let repository = full_name(&mapping["fullName"]).ok_or(backup::INVALID)?;
    let expected = positive_id(&mapping["repositoryId"]).ok_or(backup::INVALID)?;
    let source = Path::new(local["path"].as_str().ok_or(SOURCE)?);
    let root = checked_root(app_data, workspace.project_storage_root(), project, source)?;
    let open = open_root(&root).map_err(|_| SOURCE)?;
    let identity = directory_identity(&open).map_err(|_| SOURCE)?;
    let remote = target(&mut invoke, repository, expected)?;
    let head = backup::hash(&remote["head"])?;
    let tree = backup::hash(&remote["tree"])?;

    let mut scan = Scan::default();
    scan.walk(&open, "", &mut Vec::new()).map_err(|_| SOURCE)?;

    let known = backup::api(
        &mut invoke,
        &format!("repos/{repository}/git/trees/{tree}?recursive=1"),
        &format!(
            r#"{{truncated,blobs:([.tree[]|select(.type=="blob")|.sha]|unique|.[:{}])}}"#,
            MAX_PROJECTED_BLOBS + 1
        ),
    )?;
    let blobs = known["blobs"].as_array().ok_or(TARGET)?;
    let exact = !known["truncated"].as_bool().ok_or(TARGET)? && blobs.len() <= MAX_PROJECTED_BLOBS;
    let known = blobs
        .iter()
        .map(backup::hash)
        .collect::<Result<HashSet<_>>>()?;
    let new_blobs = scan
        .files
        .iter()
        .map(|file| file.git_sha.as_str())
        .filter(|sha| !known.contains(sha))
        .collect::<HashSet<_>>()
        .len();
    let reused_blobs = scan
        .files
        .iter()
        .filter(|file| known.contains(file.git_sha.as_str()))
        .count();
    let known = scan
        .files
        .iter()
        .filter(|file| known.contains(file.git_sha.as_str()))
        .map(|file| file.git_sha.clone())
        .collect();

    if target(&mut invoke, repository, expected)? != remote
        || backup::mapped_project(app_data, workspace, project)? != mapping
        || current_project()? != local
    {
        return Err(TARGET);
    }
    if checked_root(app_data, workspace.project_storage_root(), project, source)? != root
        || directory_identity(&open_root(&root).map_err(|_| SOURCE)?).map_err(|_| SOURCE)?
            != identity
    {
        return Err(SOURCE);
    }

    let files: Vec<_> = scan
        .files
        .into_iter()
        .map(|file| {
            json!({
                "path":file.path,"bytes":file.bytes,"sha256":file.sha256
            })
        })
        .collect();
    let mut response = json!({
        "repositoryId":expected,"repository":repository,"visibility":remote["visibility"],
        "head":head,"branch":remote["branch"],
        "files":files,"totalBytes":scan.total,"excluded":scan.excluded,"blocked":scan.blocked,
    });
    let digest = format!("{:x}", Sha256::digest(response.to_string().as_bytes()));
    let id = uuid::Uuid::new_v4().to_string();
    let namespace = format!("{:x}", Sha256::digest(project.as_bytes()));
    response["projectId"] = project.into();
    response["projectName"] = local["name"].clone();
    response["prefix"] = format!("workbench-snapshots/{}/{id}", &namespace[..24]).into();
    response["id"] = id.into();
    response["digest"] = digest.into();
    response["budget"] =
        json!({"maxFiles":MAX_FILES,"maxTotalBytes":MAX_TOTAL,"maxFileBytes":MAX_FILE});
    response["requestEstimate"] = json!({"newBlobs":new_blobs,"reusedBlobs":reused_blobs,
        "writes":new_blobs+4,"readbacks":13,"exact":exact});
    Ok(Plan {
        response,
        tree: tree.into(),
        known,
        root,
        identity,
    })
}

pub(super) struct Frozen {
    data: File,
    pub(super) files: Vec<Value>,
}

impl Frozen {
    pub(super) fn rewind(&mut self) -> Result<()> {
        self.data.seek(SeekFrom::Start(0)).map_err(|_| SOURCE)?;
        Ok(())
    }

    pub(super) fn next(&mut self, index: usize) -> Result<Vec<u8>> {
        let row = &self.files[index];
        let mut bytes = vec![0; row["bytes"].as_u64().ok_or(SOURCE)? as usize];
        self.data.read_exact(&mut bytes).map_err(|_| SOURCE)?;
        if row["sha256"] != format!("{:x}", Sha256::digest(&bytes)) {
            return Err(SOURCE);
        }
        Ok(bytes)
    }
}

pub(super) fn freeze(
    app_data: &Path,
    workspace: &Workspace,
    approved: &Plan,
    mut invoke: impl FnMut(&[&str]) -> Result<Output>,
) -> Result<Frozen> {
    let project = approved.response["projectId"].as_str().ok_or(SOURCE)?;
    let checked = preview(
        app_data,
        workspace,
        &json!({"projectId":project}),
        &mut invoke,
    )?;
    if checked.response["digest"] != approved.response["digest"]
        || checked.response["projectName"] != approved.response["projectName"]
        || checked.root != approved.root
        || checked.identity != approved.identity
        || checked.tree != approved.tree
    {
        return Err(TARGET);
    }
    let dir = open_root(&checked.root).map_err(|_| SOURCE)?;
    if directory_identity(&dir).map_err(|_| SOURCE)? != approved.identity {
        return Err(SOURCE);
    }
    let mut data = tempfile::tempfile().map_err(|_| SOURCE)?;
    let mut files = checked.response["files"].as_array().ok_or(SOURCE)?.clone();
    for file in &mut files {
        let path = file["path"].as_str().ok_or(SOURCE)?;
        let mut parts = path.split('/').peekable();
        let mut parent = dir.try_clone().map_err(|_| SOURCE)?;
        let bytes = loop {
            let part = parts.next().filter(|part| safe_name(part)).ok_or(SOURCE)?;
            if parts.peek().is_none() {
                break read_file(&parent, part, MAX_FILE)
                    .map_err(|_| SOURCE)?
                    .ok_or(SOURCE)?;
            }
            parent = parent.open_dir_nofollow(part).map_err(|_| SOURCE)?;
        };
        if file["bytes"] != bytes.len() as u64
            || file["sha256"] != format!("{:x}", Sha256::digest(&bytes))
            || SECRET.is_match(&bytes)
            || binary(&bytes)
        {
            return Err(SOURCE);
        }
        data.write_all(&bytes).map_err(|_| SOURCE)?;
        file["gitSha"] = blob_oid(&bytes).into();
    }
    if directory_identity(&open_root(&checked.root).map_err(|_| SOURCE)?).map_err(|_| SOURCE)?
        != approved.identity
    {
        return Err(SOURCE);
    }
    Ok(Frozen { data, files })
}

pub(super) fn verify_target(
    app_data: &Path,
    workspace: &Workspace,
    plan: &Plan,
    head: &str,
    tree: &str,
    mut invoke: impl FnMut(&[&str]) -> Result<Output>,
) -> Result<()> {
    let project = plan.response["projectId"].as_str().ok_or(TARGET)?;
    let repository = full_name(&plan.response["repository"]).ok_or(TARGET)?;
    let expected = positive_id(&plan.response["repositoryId"]).ok_or(TARGET)?;
    let mapping = backup::mapped_project(app_data, workspace, project)?;
    let remote = target(&mut invoke, repository, expected)?;
    if mapping["repositoryId"] != expected
        || mapping["fullName"] != repository
        || remote["visibility"] != plan.response["visibility"]
        || remote["branch"] != plan.response["branch"]
        || remote["head"] != head
        || remote["tree"] != tree
    {
        return Err(TARGET);
    }
    Ok(())
}

pub(super) fn target(
    invoke: &mut impl FnMut(&[&str]) -> Result<Output>,
    repository: &str,
    expected: u64,
) -> Result<Value> {
    let mut remote = backup::api(invoke, &format!("repos/{repository}"), METADATA)?;
    if positive_id(&remote["id"]) != Some(expected)
        || full_name(&remote["repository"]) != Some(repository)
        || remote["url"] != format!("https://github.com/{repository}")
        || !matches!(
            remote["visibility"].as_str(),
            Some("public" | "private" | "internal")
        )
        || remote["push"] != true
        || remote["archived"] != false
    {
        return Err(TARGET);
    }
    let branch = remote["branch"]
        .as_str()
        .filter(|name| {
            !name.is_empty() && name.len() <= 1024 && !name.chars().any(char::is_control)
        })
        .ok_or(TARGET)?;
    let branch = utf8_percent_encode(branch, NON_ALPHANUMERIC);
    let commit = backup::api(
        invoke,
        &format!("repos/{repository}/commits/{branch}"),
        "{head:.sha,tree:.commit.tree.sha}",
    )?;
    remote["head"] = backup::hash(&commit["head"])?.into();
    remote["tree"] = backup::hash(&commit["tree"])?.into();
    Ok(remote)
}

fn checked_root(app_data: &Path, projects: &Path, project: &str, source: &Path) -> Result<PathBuf> {
    let root = dunce::canonicalize(source).map_err(|_| SOURCE)?;
    if !source.is_absolute() || root.parent().is_none()
        || root.components().chain(source.components()).any(|part| {
            matches!(part, Component::Normal(name) if name.to_str().is_none_or(|name| {
                (name.starts_with('.') && EXCLUDED.is_match(name)) || name.eq_ignore_ascii_case("PersonalWiki")
            }))
        })
        || project.to_ascii_lowercase().contains("knowledge")
        || project.to_ascii_lowercase().contains("vault")
    {
        return Err(PROTECTED);
    }
    let app = dunce::canonicalize(app_data).map_err(|_| SOURCE)?;
    if below(&app, &root)
        || (below(&root, &app)
            && !dunce::canonicalize(projects)
                .is_ok_and(|projects| projects != app && below(&root, &projects)))
    {
        return Err(PROTECTED);
    }
    for protected in knowledge::protected_roots(app_data).map_err(|_| PROTECTED)? {
        let protected = dunce::canonicalize(protected).map_err(|_| PROTECTED)?;
        if below(&root, &protected) || below(&protected, &root) {
            return Err(PROTECTED);
        }
    }
    Ok(root)
}

fn below(path: &Path, parent: &Path) -> bool {
    parent.components().count() <= path.components().count()
        && parent
            .components()
            .zip(path.components())
            .all(|(left, right)| {
                fold(&left.as_os_str().to_string_lossy())
                    == fold(&right.as_os_str().to_string_lossy())
            })
}

pub(super) fn open_root(path: &Path) -> io::Result<Dir> {
    let anchor = path
        .ancestors()
        .last()
        .ok_or_else(|| io::Error::other("missing project root"))?;
    let root = Dir::open_ambient_dir(anchor, ambient_authority())?;
    path.strip_prefix(anchor)
        .map_err(io::Error::other)?
        .iter()
        .try_fold(root, |dir, part| dir.open_dir_nofollow(part))
}

pub(super) fn directory_identity(dir: &Dir) -> io::Result<Identity> {
    let identity = identify(&dir.try_clone()?.into_std_file())?;
    Ok(Identity {
        links: 0,
        ..identity
    })
}

#[derive(Default)]
struct Scan {
    files: Vec<BackupFile>,
    excluded: Vec<String>,
    blocked: Vec<String>,
    names: HashSet<String>,
    total: u64,
    inspected: u64,
    entries: usize,
    exhausted: bool,
}

struct BackupFile {
    path: String,
    bytes: u64,
    sha256: String,
    git_sha: String,
}

impl Scan {
    fn walk(&mut self, dir: &Dir, prefix: &str, inherited: &mut Vec<IgnoreRule>) -> io::Result<()> {
        let start = inherited.len();
        let blocked_before = self.blocked.len();
        let ignore_path = relative(prefix, ".gitignore");
        match dir.symlink_metadata(".gitignore") {
            Ok(meta) if meta.is_file() => match read_file(dir, ".gitignore", MAX_IGNORE)? {
                Some(bytes) => {
                    if let Ok(lines) = std::str::from_utf8(&bytes) {
                        for (index, line) in lines.lines().enumerate() {
                            let rule = IgnoreRule::compile(prefix, line);
                            match rule {
                                Ok(Some(rule)) if inherited.len() < MAX_RULES => {
                                    inherited.push(rule)
                                }
                                Ok(None) => (),
                                _ => {
                                    self.blocked.push(format!(
                                        "{ignore_path}:{}（忽略规则暂不支持或超限）",
                                        index + 1
                                    ));
                                    break;
                                }
                            }
                        }
                    } else {
                        self.blocked
                            .push(format!("{ignore_path}（忽略规则不是 UTF-8）"));
                    }
                }
                None => self
                    .blocked
                    .push(format!("{ignore_path}（忽略规则文件大小或类型不受支持）")),
            },
            Ok(_) => self
                .blocked
                .push(format!("{ignore_path}（忽略规则必须是普通文件）")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        if self.blocked.len() != blocked_before {
            inherited.truncate(start);
            return Ok(());
        }

        let remaining = MAX_ENTRIES - self.entries;
        let mut entries = dir
            .entries()?
            .take(remaining + 1)
            .collect::<io::Result<Vec<_>>>()?;
        if entries.len() > remaining {
            self.blocked.push("目录条目超出单次扫描预算".into());
            self.exhausted = true;
            inherited.truncate(start);
            return Ok(());
        }
        self.entries += entries.len();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            if self.exhausted {
                break;
            }
            let leaf = entry.file_name();
            let Some(name) = leaf.to_str() else {
                self.blocked.push(format!(
                    "{}（文件名无法兼容另一平台）",
                    relative(prefix, &leaf.to_string_lossy())
                ));
                continue;
            };
            let path = relative(prefix, name);
            if !safe_name(name) || path.len() >= 1024 || !self.names.insert(fold(&path)) {
                self.blocked.push(format!("{path}（路径无效或文件名冲突）"));
                continue;
            }
            if EXCLUDED.is_match(name) {
                self.excluded.push(path);
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_symlink() {
                self.excluded.push(format!("{path}（链接）"));
                continue;
            }
            if inherited
                .iter()
                .rev()
                .find(|rule| rule.matches(&path, kind.is_dir()))
                .is_some_and(|rule| !rule.negated)
            {
                self.excluded.push(format!("{path}（.gitignore）"));
                continue;
            }
            if kind.is_dir() {
                let child = dir.open_dir_nofollow(&leaf)?;
                self.walk(&child, &path, inherited)?;
                if directory_identity(&child)?
                    != directory_identity(&dir.open_dir_nofollow(&leaf)?)?
                {
                    return Err(io::Error::other("source directory changed"));
                }
            } else if kind.is_file()
                && !name.rsplit_once('.').is_some_and(|(_, ext)| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "exe" | "com" | "app" | "msi" | "dll" | "dylib" | "so"
                    )
                })
            {
                self.inspect(dir, name, path)?;
            } else {
                self.blocked.push(format!("{path}（文件类型不受支持）"));
            }
        }
        inherited.truncate(start);
        Ok(())
    }

    fn inspect(&mut self, dir: &Dir, leaf: &str, path: String) -> io::Result<()> {
        if self.inspected >= MAX_TOTAL {
            self.blocked.push("已达到单次 512 MiB 扫描预算".into());
            self.exhausted = true;
            return Ok(());
        }
        let Some(bytes) = read_file(dir, leaf, MAX_FILE)? else {
            self.blocked
                .push(format!("{path}（硬链接、非常规文件或超出单文件 50 MiB）"));
            return Ok(());
        };
        self.inspected += bytes.len() as u64;
        if SECRET.is_match(&bytes) || binary(&bytes) {
            self.blocked
                .push(format!("{path}（疑似敏感内容或可执行文件）"));
            return Ok(());
        }
        let length = bytes.len() as u64;
        if self.files.len() == MAX_FILES || self.total + length > MAX_TOTAL {
            self.blocked
                .push("超过单次备份的 5000 文件或 512 MiB 预算".into());
            self.exhausted = true;
            return Ok(());
        }
        self.files.push(BackupFile {
            path,
            bytes: length,
            sha256: format!("{:x}", Sha256::digest(&bytes)),
            git_sha: blob_oid(&bytes),
        });
        self.total += length;
        Ok(())
    }
}

pub(super) fn blob_oid(bytes: &[u8]) -> String {
    let mut git = <Sha1 as sha1::Digest>::new();
    sha1::Digest::update(&mut git, format!("blob {}\0", bytes.len()));
    sha1::Digest::update(&mut git, bytes);
    sha1::Digest::finalize(git)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn relative(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        name.into()
    } else {
        format!("{prefix}/{name}")
    }
}

pub(super) fn fold(value: &str) -> String {
    let normalized = ComposingNormalizer::new_nfc().normalize(value);
    CaseMapper::new().fold_string(&normalized).into_owned()
}

pub(super) fn safe_name(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    !matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        && !stem
            .strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt"))
            .is_some_and(|index| {
                matches!(
                    index,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
}

pub(super) fn binary(bytes: &[u8]) -> bool {
    bytes.starts_with(b"MZ")
        || matches!(
            bytes.get(..4),
            Some(
                [0x7f, b'E', b'L', b'F']
                    | [0xfe, 0xed, 0xfa, 0xce | 0xcf]
                    | [0xce | 0xcf, 0xfa, 0xed, 0xfe]
                    | [0xca, 0xfe, 0xba, 0xbe | 0xbf]
                    | [0xbe | 0xbf, 0xba, 0xfe, 0xca]
            )
        )
}

fn read_file(dir: &Dir, name: &str, limit: u64) -> io::Result<Option<Vec<u8>>> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = dir.open_with(name, &options)?.into_std();
    let before = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if before.file_attributes() & 0x400 != 0 {
            return Ok(None);
        }
    }
    let identity = identify(&file)?;
    if !before.is_file() || before.len() > limit || identity.links != 1 {
        return Ok(None);
    }
    let mut content = Vec::new();
    (&file).take(limit + 1).read_to_end(&mut content)?;
    let after = file.metadata()?;
    let reopened = dir.open_with(name, &options)?.into_std();
    if before.len() != content.len() as u64
        || before.len() != after.len()
        || before.modified()? != after.modified()?
        || identify(&reopened)? != identity
    {
        return Err(io::Error::other("source file changed"));
    }
    Ok(Some(content))
}

struct IgnoreRule {
    base: String,
    pattern: Regex,
    negated: bool,
    directory: bool,
}

impl IgnoreRule {
    fn compile(base: &str, line: &str) -> std::result::Result<Option<Self>, ()> {
        let line = line.trim_end_matches(' ');
        if line.is_empty() || line.starts_with('#') {
            return Ok(None);
        }
        if line.contains(['\\', '[', ']']) {
            return Err(());
        }
        let negated = line.starts_with('!');
        let raw = line.strip_prefix('!').unwrap_or(line);
        let directory = raw.ends_with('/');
        let body = raw.strip_prefix('/').unwrap_or(raw);
        let body = body.strip_suffix('/').unwrap_or(body);
        if body.is_empty() {
            return Ok(None);
        }
        if body.len() > 1024
            || body
                .split('/')
                .any(|part| part.contains("**") && part != "**")
        {
            return Err(());
        }
        let anchored = raw.starts_with('/') || body.contains('/');
        let mut pattern = String::from(if anchored { "^" } else { "(?:^|/)" });
        let mut chars = body.chars().peekable();
        while let Some(ch) = chars.next() {
            match ch {
                '*' if chars.next_if_eq(&'*').is_some() => {
                    pattern.push_str(if chars.next_if_eq(&'/').is_some() {
                        "(?:.*/)?"
                    } else {
                        ".*"
                    });
                }
                '*' => pattern.push_str("[^/]*"),
                '?' => pattern.push_str("[^/]"),
                ch => pattern.push_str(&regex::escape(ch.encode_utf8(&mut [0; 4]))),
            }
        }
        pattern.push_str(r"\z");
        Ok(Some(Self {
            base: base.into(),
            pattern: Regex::new(&pattern).map_err(|_| ())?,
            negated,
            directory,
        }))
    }

    fn matches(&self, path: &str, is_directory: bool) -> bool {
        let local = if self.base.is_empty() {
            path
        } else if let Some(local) = path
            .strip_prefix(&self.base)
            .and_then(|rest| rest.strip_prefix('/'))
        {
            local
        } else {
            return false;
        };
        (!self.directory || is_directory) && self.pattern.is_match(local)
    }
}

#[test]
fn github_backup_preview_checks_registered_project_files_and_target_without_writes() {
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = root.join("app");
    let projects = root.join("projects");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&projects).unwrap();
    let workspace = Workspace::new(app.clone(), projects.clone());
    let created = workspace
        .create_project(&json!({"name":"备份预览样本"}))
        .unwrap();
    let row = &created["project"];
    let project = format!("content:{}", row["id"].as_str().unwrap());
    let directory = Path::new(row["path"].as_str().unwrap());
    fs::write(directory.join("note.txt"), b"hello\n").unwrap();
    fs::write(directory.join("ignored.txt"), b"ignored").unwrap();
    fs::write(directory.join(".gitignore"), b"/ignored.txt\n").unwrap();
    fs::write(directory.join("program.bin"), b"MZ\x01\x02").unwrap();
    fs::write(
        directory.join("example.txt"),
        ["password", "=dummy-placeholder"].concat(),
    )
    .unwrap();
    #[cfg(unix)]
    {
        fs::write(root.join("outside.txt"), b"outside project").unwrap();
        std::os::unix::fs::symlink(root.join("outside.txt"), directory.join("external.txt"))
            .unwrap();
        fs::hard_link(root.join("outside.txt"), directory.join("linked.txt")).unwrap();
    }
    fs::write(app.join("github-mappings.json"), json!([{"localProjectId":project,"repositoryId":9,
        "fullName":"sample/archive","url":"https://github.com/sample/archive","updatedAt":"2026-11-18T00:00:00Z"}]).to_string()).unwrap();
    let input = json!({"projectId":project});
    let commit = "a".repeat(40);
    let tree = "b".repeat(40);
    let tree_endpoint = format!("repos/sample/archive/git/trees/{tree}?recursive=1");
    let metadata = json!({"id":9,"repository":"sample/archive","url":"https://github.com/sample/archive",
        "visibility":"private","branch":"main","push":true,"archived":false});
    let mut calls = Vec::new();
    let result = preview(&app, &workspace, &input, |args| {
        assert_eq!(
            &args[..5],
            ["api", "--hostname", "github.com", "--method", "GET"]
        );
        calls.push(args[5].to_string());
        let value = match args[5] {
            "repos/sample/archive" => metadata.clone(),
            "repos/sample/archive/commits/main" => json!({"head":commit,"tree":tree}),
            url if url == tree_endpoint => {
                json!({"truncated":false,"blobs":["ce013625030ba8dba906f756967f9e9ca394464a"]})
            }
            _ => panic!("unexpected backup preview request"),
        };
        Ok(Output {
            success: true,
            stdout: value.to_string().into_bytes(),
            stderr: Vec::new(),
        })
    })
    .unwrap()
    .response;
    assert_eq!(calls.len(), 5);
    let files = result["files"].as_array().unwrap();
    assert_eq!(
        files
            .iter()
            .map(|file| file["path"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [".gitignore", "note.txt", "project.json"]
    );
    assert_eq!(
        files[1]["sha256"],
        format!("{:x}", Sha256::digest(b"hello\n"))
    );
    assert_eq!(result["requestEstimate"]["reusedBlobs"], 1);
    assert_eq!(result["requestEstimate"]["newBlobs"], 2);
    let excluded = result["excluded"].to_string();
    assert!(excluded.contains("ignored.txt"));
    let blocked = result["blocked"].to_string();
    assert!(blocked.contains("program.bin") && blocked.contains("example.txt"));
    #[cfg(unix)]
    assert!(excluded.contains("external.txt") && blocked.contains("linked.txt"));
    assert!(!result.to_string().contains("dummy-placeholder"));
    assert!(!app.join("project-backups").exists());

    fs::write(
        app.join("knowledge-library.json"),
        json!({
            "root":directory,"allowedDirectories":["."],"enabled":true,"readonly":true
        })
        .to_string(),
    )
    .unwrap();
    let error = preview(&app, &workspace, &input, |_| {
        panic!("protected source reached GitHub")
    })
    .err()
    .unwrap();
    assert_eq!(error.1, "BACKUP_PROTECTED_DIRECTORY");
}
