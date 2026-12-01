use super::{error, json_response, Backend, Body};
use crate::file_identity::{identify, open_read_only};
use crate::workspace::knowledge::{self, SelectedRoot};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};

const SOURCE_PATH: &str = "skills/obsidian-capture/SKILL.md";
const SOURCE: &str =
    include_str!("../../../../resources/echo-workflow-sources/skills/obsidian-capture/SKILL.md");
const SELECTION_LIFETIME: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub(crate) struct Selections(Option<Selection>);

struct Selection {
    id: String,
    selected_at: Instant,
    parent: SelectedRoot,
    preview_hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlanInput {
    selection_id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateInput {
    selection_id: String,
    name: String,
    expected_preview_hash: String,
}

struct Plan {
    target: PathBuf,
    directories: Vec<String>,
    files: Vec<(&'static str, String)>,
    source_hash: String,
    preview: Value,
}

#[derive(Debug)]
struct Failure {
    message: String,
    target: Option<PathBuf>,
    partial: Vec<PathBuf>,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self {
            message,
            target: None,
            partial: Vec::new(),
        }
    }
}

impl Selections {
    pub(crate) fn select(&mut self, path: PathBuf) -> Result<Value, String> {
        let path = dunce::canonicalize(path).map_err(|_| "选择的父目录不可用")?;
        let parent = SelectedRoot::new(path)?;
        let id = uuid::Uuid::new_v4().to_string();
        let result = json!({"path":parent.path(),"selectionId":id});
        self.0 = Some(Selection {
            id,
            selected_at: Instant::now(),
            parent,
            preview_hash: None,
        });
        Ok(result)
    }

    fn selected(&mut self, id: &str) -> Result<&mut Selection, String> {
        self.0
            .as_mut()
            .filter(|entry| entry.id == id && entry.selected_at.elapsed() <= SELECTION_LIFETIME)
            .ok_or_else(|| "父目录选择已变化或过期，请重新选择".into())
    }

    fn plan(&mut self, app_data: &Path, input: PlanInput) -> Result<Value, String> {
        let entry = self.selected(&input.selection_id)?;
        entry.preview_hash = None;
        let plan = prepare(entry, app_data, &input.name)?;
        entry.preview_hash = plan.preview["previewHash"].as_str().map(str::to_owned);
        Ok(plan.preview)
    }

    fn create(&mut self, app_data: &Path, input: CreateInput) -> Result<Value, Failure> {
        let entry = self.selected(&input.selection_id)?;
        if entry.preview_hash.take().as_deref() != Some(input.expected_preview_hash.as_str()) {
            return Err("创建前请重新预览并确认".to_owned().into());
        }
        let plan = prepare(entry, app_data, &input.name)?;
        if plan.preview["previewHash"] != input.expected_preview_hash {
            return Err("目标或预览已变化，请重新预览并确认".to_owned().into());
        }
        create(entry, &plan, &input.name)
    }
}

pub(super) async fn handle(backend: Arc<Backend>, request: Request<Incoming>) -> Response<Body> {
    let create = request.uri().path() == "/api/knowledge/initialize/create";
    if request.method() != Method::POST || request.uri().query().is_some() {
        return error(
            StatusCode::BAD_REQUEST,
            "新库请求须使用 POST，且无需查询参数",
        );
    }
    let Ok(body) = Limited::new(request.into_body(), 8 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "新库请求过大");
    };
    let body = body.to_bytes();
    let result = tokio::task::spawn_blocking(move || -> Result<Value, Failure> {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "新知识库暂不可用".to_owned())?;
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭，新知识库操作已取消".to_owned().into());
        }
        let mut entries = backend
            .knowledge_initialization
            .lock()
            .map_err(|_| "新知识库目录选择暂不可用".to_owned())?;
        let app_data = &backend.engine.app_data;
        let invalid = |_| "新库请求需要原生目录选择、名称，创建时还需确认预览摘要".to_owned();
        if create {
            entries.create(app_data, serde_json::from_slice(&body).map_err(invalid)?)
        } else {
            entries
                .plan(app_data, serde_json::from_slice(&body).map_err(invalid)?)
                .map_err(Into::into)
        }
    })
    .await;
    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(failure)) => json_response(
            StatusCode::CONFLICT,
            json!({
                "error":failure.message,"target":failure.target,"partialCreatedPaths":failure.partial
            }),
        ),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "新知识库操作未完成"),
    }
}

fn parent_is_available(app_data: &Path, parent: &Path) -> Result<(), String> {
    let mut protected = knowledge::protected_roots(app_data)?;
    protected.push(app_data.to_owned());
    let protected_identities = protected
        .iter()
        .filter_map(|root| open_read_only(root).and_then(|file| identify(&file)).ok())
        .collect::<Vec<_>>();
    for ancestor in parent.ancestors() {
        let identity = open_read_only(ancestor)
            .and_then(|file| identify(&file))
            .map_err(|_| "无法核对父目录安全边界")?;
        if protected.iter().any(|root| root == ancestor)
            || protected_identities
                .iter()
                .any(|root| (root.device, root.inode) == (identity.device, identity.inode))
        {
            return Err("请在现有知识库和工作台配置目录之外选择父目录".into());
        }
        match fs::symlink_metadata(ancestor.join(".obsidian")) {
            Ok(_) => return Err("请选择现有 Obsidian 知识库之外的父目录".into()),
            Err(cause) if cause.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err("无法确认父目录是否属于已有 Obsidian 知识库".into()),
        }
    }
    Ok(())
}

fn prepare(entry: &Selection, app_data: &Path, name: &str) -> Result<Plan, String> {
    let name = segment(name)?;
    let parent = entry.parent.reopen()?;
    parent_is_available(app_data, entry.parent.path())?;
    match parent.symlink_metadata(name) {
        Ok(_) => return Err("目标目录已存在，不能覆盖或合并".into()),
        Err(cause) if cause.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err("无法检查新知识库目标目录".into()),
    }
    let target = entry.parent.path().join(name);
    let (directories, frontmatter, update) = templates()?;
    let source_hash = format!("{:x}", Sha256::digest(SOURCE));
    let source_version = format!("obsidian-capture@sha256:{source_hash}");
    let files = vec![
        ("README.md", format!("# 基础知识库\n\n本库包含基础目录与空白模板。\n\n使用流程：资料进入 → 选择分类与关联页面 → 预览草稿 → 确认保存 → 搜索引用与巡检。\n\n规则来源版本：{source_version}\n\n下一步：连接本库并选择允许读取的目录，按业务流程创建第一条记录。\n")),
        ("_templates/通用记录.md", format!("{frontmatter}\n\n# <标题>\n\n<正文>\n")),
        ("_templates/项目更新.md", format!("{frontmatter}\n\n{update}\n")),
    ];
    let entries: Vec<_> = files
        .iter()
        .map(|(path, content)| json!({"path":path,"content":content}))
        .collect();
    let mut preview = json!({
        "target":target,"directories":directories,"files":entries,"sourcePath":SOURCE_PATH,
        "sourceHash":source_hash,"sourceVersion":source_version
    });
    preview["previewHash"] = format!(
        "{:x}",
        Sha256::digest(json!([entry.id, preview]).to_string())
    )
    .into();
    Ok(Plan {
        target,
        directories,
        files,
        source_hash,
        preview,
    })
}

fn create(entry: &Selection, plan: &Plan, name: &str) -> Result<Value, Failure> {
    let mut partial = Vec::new();
    let write = (|| -> io::Result<()> {
        let parent = entry.parent.reopen().map_err(io::Error::other)?;
        parent.create_dir(name)?;
        partial.push(plan.target.clone());
        let root = parent.open_dir_nofollow(name)?;
        let mut directories: HashMap<&str, Dir> = HashMap::new();
        directories.insert(".", root);
        for relative in &plan.directories {
            let (prefix, basename) = split(relative);
            let original = directories
                .get(prefix)
                .ok_or_else(|| io::Error::other("预览缺少父目录"))?;
            verify_directory(entry, name, prefix, original)?;
            original.create_dir(basename)?;
            partial.push(plan.target.join(relative));
            let opened = original.open_dir_nofollow(basename)?;
            directories.insert(relative, opened);
        }
        let mut written = Vec::new();
        for (relative, content) in &plan.files {
            let (prefix, basename) = split(relative);
            let original = directories
                .get(prefix)
                .ok_or_else(|| io::Error::other("预览缺少父目录"))?;
            verify_directory(entry, name, prefix, original)?;
            let mut options = OpenOptions::new();
            options
                .write(true)
                .create_new(true)
                .follow(FollowSymlinks::No);
            let mut file = original.open_with(basename, &options)?;
            partial.push(plan.target.join(relative));
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
            let identity = identify(&file.into_std())?;
            written.push((prefix, basename, content, identity));
        }
        for (relative, original) in &directories {
            verify_directory(entry, name, relative, original)?;
        }
        for (prefix, basename, content, identity) in written {
            let mut options = OpenOptions::new();
            options.read(true).follow(FollowSymlinks::No);
            #[cfg(unix)]
            {
                use cap_std::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NONBLOCK);
            }
            let file = directories[prefix]
                .open_with(basename, &options)?
                .into_std();
            let metadata = file.metadata()?;
            if !metadata.is_file()
                || identify(&file)? != identity
                || metadata.len() != content.len() as u64
            {
                return Err(io::Error::other("创建后的文件已变化"));
            }
            let mut current = Vec::with_capacity(content.len());
            file.take(content.len() as u64 + 1)
                .read_to_end(&mut current)?;
            if current != content.as_bytes() {
                return Err(io::Error::other("创建后的文件内容与预览不一致"));
            }
        }
        Ok(())
    })();
    if let Err(cause) = write {
        let message = if cause.kind() == io::ErrorKind::AlreadyExists {
            "预览中的目录或文件已存在，创建中止".into()
        } else {
            format!("基础知识库创建中止（{cause}）")
        };
        return Err(Failure {
            message,
            target: Some(plan.target.clone()),
            partial,
        });
    }
    let files: Vec<_> = plan.files.iter().map(|(path, _)| path).collect();
    Ok(
        json!({"target":plan.target,"createdDirectories":plan.directories,
        "createdFiles":files,"sourceHash":plan.source_hash}),
    )
}

fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or((".", path))
}

fn verify_directory(entry: &Selection, name: &str, prefix: &str, original: &Dir) -> io::Result<()> {
    let parent = entry.parent.reopen().map_err(io::Error::other)?;
    let mut current = parent.open_dir_nofollow(name)?;
    if prefix != "." {
        for component in prefix.split('/') {
            current = current.open_dir_nofollow(component)?;
        }
    }
    let current = identify(&current.into_std_file())?;
    let original = identify(&original.try_clone()?.into_std_file())?;
    if (current.device, current.inode) != (original.device, original.inode) {
        return Err(io::Error::other("创建期间目录发生变化"));
    }
    Ok(())
}

fn segment(name: &str) -> Result<&str, String> {
    let reserved = name.split('.').next().unwrap_or("").to_ascii_lowercase();
    if name.is_empty()
        || name.encode_utf16().count() > 100
        || name.starts_with('.')
        || name.starts_with(char::is_whitespace)
        || name.ends_with(char::is_whitespace)
        || name.ends_with('.')
        || name
            .chars()
            .any(|ch| ch.is_control() || "/\\<>:\"|?*".contains(ch))
        || matches!(
            reserved.as_str(),
            "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
        )
        || ["com", "lpt"].into_iter().any(|prefix| {
            reserved.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
    {
        return Err("知识库名称必须是单段合法目录名".into());
    }
    Ok(name)
}

fn template_block(start: &str, end: &str, fence: &str) -> Result<&'static str, String> {
    let section = SOURCE
        .split_once(start)
        .and_then(|(_, following)| following.split_once(end))
        .map(|(section, _)| section)
        .ok_or("知识库模板章节缺失")?;
    section
        .split_once(fence)
        .and_then(|(_, code)| code.split_once("\n```"))
        .map(|(code, _)| code)
        .filter(|code| !code.is_empty())
        .ok_or_else(|| "知识库模板正文缺失".into())
}

fn templates() -> Result<(Vec<String>, &'static str, &'static str), String> {
    let layout = template_block("## 目录结构\n", "## Step 1：识别记录类型\n", "```\n")?;
    let mut paths = BTreeSet::new();
    let mut parent = "";
    for line in layout.lines() {
        let (label, description) = line.split_once('→').ok_or("知识库目录规则格式无效")?;
        let label = label
            .trim_end()
            .strip_suffix('/')
            .ok_or("知识库目录规则格式无效")?;
        let relative = if let Some(child) = label.strip_prefix("  ") {
            if parent.is_empty() {
                return Err("知识库目录规则缺少父目录".into());
            }
            format!("{parent}/{}", segment(child)?)
        } else {
            let folder = label
                .strip_suffix("/{项目名}")
                .filter(|base| *base == "项目")
                .unwrap_or(label);
            parent = segment(folder)?;
            parent.to_owned()
        };
        if !paths.insert(relative.clone()) {
            return Err("知识库目录规则含重复路径".into());
        }
        if let Some((_, rest)) = description.split_once('（') {
            if let Some((children, _)) = rest
                .split_once('）')
                .filter(|(content, _)| content.contains("/ + "))
            {
                for child in children.split(" + ") {
                    let name = child.strip_suffix('/').ok_or("知识库子目录规则格式无效")?;
                    paths.insert(format!("{relative}/{}", segment(name)?));
                }
            }
        }
    }
    if !paths.contains("_templates")
        || !SOURCE
            .lines()
            .any(|line| line.starts_with("| standard-doc |") && line.contains("| `规范`"))
    {
        return Err("知识库基础目录规则缺失".into());
    }
    paths.insert("规范".to_owned());
    let mut directories: Vec<_> = paths.into_iter().collect();
    directories.sort_by_key(|path| path.matches('/').count());
    let frontmatter = template_block(
        "### 2a — Frontmatter\n",
        "### 2b — 正文（按类型）\n",
        "```yaml\n",
    )?;
    let update = template_block(
        "**project-update**：\n",
        "**project-pitfall**",
        "```markdown\n",
    )?;
    Ok((directories, frontmatter, update))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let scratch = tempfile::Builder::new().prefix("workbench-initialize-").tempdir().unwrap();
        let root = dunce::canonicalize(scratch.path()).unwrap();
        let app_data = root.join("profile");
        let parent = root.join("destination");
        fs::create_dir(&app_data).unwrap();
        fs::create_dir(&parent).unwrap();
        (scratch, app_data, parent)
    }

    fn select(state: &mut Selections, path: &Path) -> String {
        state.select(path.to_owned()).unwrap()["selectionId"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn preview(
        state: &mut Selections,
        app_data: &Path,
        selection: &str,
        name: &str,
    ) -> Result<Value, String> {
        state.plan(
            app_data,
            PlanInput {
                selection_id: selection.to_owned(),
                name: name.to_owned(),
            },
        )
    }

    fn confirm(
        state: &mut Selections,
        app_data: &Path,
        selection: &str,
        name: &str,
        hash: &str,
    ) -> Result<Value, Failure> {
        state.create(
            app_data,
            CreateInput {
                selection_id: selection.to_owned(),
                name: name.to_owned(),
                expected_preview_hash: hash.to_owned(),
            },
        )
    }

    #[test]
    fn new_library_requires_a_fresh_preview_and_creates_its_listed_files() {
        let (_scratch, profile, parent) = fixture();
        let mut state = Selections::default();
        let name = "测试知识库";
        let target = parent.join(name);

        assert!(
            serde_json::from_value::<PlanInput>(json!({"parentDirectory":parent,"name":name}))
                .is_err()
        );
        assert!(preview(&mut state, &profile, "unselected", name).is_err());
        let selection = select(&mut state, &parent);
        for invalid in ["../其他目录", "隔壁/新库", "C:\\新库", "NUL.txt"] {
            assert!(preview(&mut state, &profile, &selection, invalid).is_err());
        }
        assert!(confirm(&mut state, &profile, &selection, name, "unpreviewed").is_err());
        let plan = preview(&mut state, &profile, &selection, name).unwrap();
        let hash = plan["previewHash"].as_str().unwrap();
        assert!(!target.exists());
        assert!(confirm(&mut state, &profile, &selection, "另一个库", hash).is_err());
        assert!(confirm(&mut state, &profile, &selection, name, hash).is_err());
        preview(&mut state, &profile, &selection, name).unwrap();

        let output = confirm(&mut state, &profile, &selection, name, hash).unwrap();
        assert_eq!(output["target"], plan["target"]);
        assert_eq!(output["createdDirectories"], plan["directories"]);
        assert_eq!(output["sourceHash"], plan["sourceHash"]);
        for file in plan["files"].as_array().unwrap() {
            let actual = fs::read_to_string(target.join(file["path"].as_str().unwrap())).unwrap();
            assert_eq!(actual, file["content"].as_str().unwrap());
        }
        assert!(target.join("分享/已发布").is_dir());
        assert!(target.join("来源资料/小红书商品").is_dir());
        assert!(!profile.join("knowledge-library.json").exists());
        assert!(preview(&mut state, &profile, &selection, name).is_err());

        let next = select(&mut state, &parent);
        assert_ne!(selection, next);
        assert!(preview(&mut state, &profile, &selection, "另一库").is_err());
    }

    #[test]
    fn swapped_parent_existing_targets_and_existing_vaults_cannot_be_written() {
        let (_scratch, profile, parent) = fixture();
        let mut state = Selections::default();
        let name = "新库";
        let selection = select(&mut state, &parent);
        let plan = preview(&mut state, &profile, &selection, name).unwrap();
        let hash = plan["previewHash"].as_str().unwrap();
        let target = parent.join(name);
        fs::create_dir(&target).unwrap();
        fs::write(target.join("README.md"), "原有资料").unwrap();
        assert!(confirm(&mut state, &profile, &selection, name, hash).is_err());
        assert_eq!(
            fs::read_to_string(target.join("README.md")).unwrap(),
            "原有资料"
        );

        let plan = preview(&mut state, &profile, &selection, "另一个库").unwrap();
        let hash = plan["previewHash"].as_str().unwrap();
        fs::rename(&parent, parent.with_file_name("previous")).unwrap();
        fs::create_dir(&parent).unwrap();
        assert!(confirm(&mut state, &profile, &selection, "另一个库", hash).is_err());
        assert!(!parent.join("另一个库").exists());

        let library = parent.join("existing-library");
        let inside = library.join("有授权的目录");
        fs::create_dir_all(&inside).unwrap();
        knowledge::register(
            &profile,
            &SelectedRoot::new(library.clone()).unwrap(),
            &[inside.clone()],
        )
        .unwrap();
        let selection = select(&mut state, &inside);
        assert!(preview(&mut state, &profile, &selection, name).is_err());
        assert!(!inside.join(name).exists());

        fs::create_dir(parent.join(".obsidian")).unwrap();
        let selection = select(&mut state, &parent);
        assert!(preview(&mut state, &profile, &selection, name).is_err());
    }
}
