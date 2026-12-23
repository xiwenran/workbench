use super::*;
use crate::file_identity::Identity;
use sha2::{Digest, Sha256};
use std::io::Write;

const MAX_INPUT: u64 = 2 * 1024 * 1024;
#[allow(dead_code)]
pub(crate) const REQUEST_LIMIT: usize = MAX_INPUT as usize * 6 + 4096;

fn projects(workspace: &Workspace) -> Result<Vec<Value>, Box<dyn Error>> {
    let mut projects = workspace.projects()?;
    let business = workspace.business(&projects)?;
    let creation = &business["creation"];
    if creation["id"].is_string() {
        projects.retain(|project| project["id"] != creation["id"]);
        projects.insert(0, creation.clone());
    }
    projects.retain(|project| project["status"] != "missing");
    Ok(projects)
}

#[allow(dead_code)]
pub(crate) fn choices(workspace: &Workspace) -> Result<Value, Box<dyn Error>> {
    let items: Vec<_> = projects(workspace)?
        .into_iter()
        .map(|project| json!({"id":project["id"],"name":project["name"]}))
        .collect();
    Ok(json!({"projects":items}))
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct Version {
    identity: Identity,
    sha256: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PendingDocument {
    parent: Identity,
    before: Option<Version>,
    staged: Option<Version>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Journal {
    project: String,
    archive: Identity,
    previous: Identity,
    next: Identity,
    documents: Vec<PendingDocument>,
}

struct Archive {
    path: PathBuf,
    dir: Dir,
    previous: Dir,
    next: Dir,
}

impl Archive {
    fn open(dir: Dir, path: PathBuf) -> Result<Self, Box<dyn Error>> {
        let previous = dir.open_dir_nofollow("previous")?;
        let next = dir.open_dir_nofollow("next")?;
        Ok(Self {
            path,
            dir,
            previous,
            next,
        })
    }

    fn verify(&self, journal: &Journal) -> Result<(), Box<dyn Error>> {
        for (dir, path, id) in [
            (&self.dir, self.path.clone(), &journal.archive),
            (
                &self.previous,
                self.path.join("previous"),
                &journal.previous,
            ),
            (&self.next, self.path.join("next"), &journal.next),
        ] {
            let actual = directory_id(dir)?;
            if actual.device != id.device
                || actual.inode != id.inode
                || !trash::current_directory(&path, id)
            {
                return Err("正文恢复目录已变化".into());
            }
        }
        Ok(())
    }
}

fn directory_id(dir: &Dir) -> io::Result<Identity> {
    identify(&dir.try_clone()?.into_std_file())
}

fn version(dir: &Dir, name: &str) -> Result<Option<Version>, Box<dyn Error>> {
    let file = match open_file(dir, Path::new(name)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let identity = identify(&file)?;
    let digest = Sha256::digest(read_limited(file, MAX_TEXT_PREVIEW)?);
    Ok(Some(Version {
        identity,
        sha256: format!("{digest:x}"),
    }))
}

struct Document {
    parent: Dir,
    path: PathBuf,
    id: Identity,
    name: &'static str,
    before: Option<Version>,
    next: Option<String>,
    staged: Option<Version>,
    old_moved: bool,
    new_moved: bool,
}

impl Document {
    fn new(
        root: &Dir,
        path: &Path,
        folder: &str,
        name: &'static str,
        next: Option<String>,
    ) -> Result<Self, Box<dyn Error>> {
        let parent = root.open_dir_nofollow(folder)?;
        let id = identify(&parent.try_clone()?.into_std_file())?;
        let path = path.join(folder);
        if !trash::current_directory(&path, &id) {
            return Err("项目正文目录已变化".into());
        }
        let before = version(&parent, name)?;
        Ok(Self {
            parent,
            path,
            id,
            name,
            before,
            next,
            staged: None,
            old_moved: false,
            new_moved: false,
        })
    }

    fn verify(&self) -> Result<(), Box<dyn Error>> {
        if !trash::current_directory(&self.path, &self.id)
            || version(&self.parent, self.name)? != self.before
        {
            return Err("项目正文或目录已变化，请重新预览".into());
        }
        Ok(())
    }

    fn stage(&mut self, next: &Dir) -> Result<(), Box<dyn Error>> {
        if let Some(contents) = &self.next {
            create(next, self.name, contents.as_bytes())?;
            self.staged = Some(version(next, self.name)?.ok_or("新正文尚未暂存")?);
        }
        Ok(())
    }

    fn install(&mut self, previous: &Dir, next: &Dir) -> Result<(), Box<dyn Error>> {
        self.verify()?;
        if self.before.is_some() {
            move_record(&self.parent, previous, self.name)?;
            self.old_moved = true;
            if version(previous, self.name)? != self.before {
                return Err("原正文在保存时发生变化".into());
            }
        }
        if self.staged.is_some() {
            move_record(next, &self.parent, self.name)?;
            self.new_moved = true;
        }
        if version(&self.parent, self.name)? != self.staged {
            return Err("新正文回读不一致".into());
        }
        Ok(())
    }

    fn rollback(&self, previous: &Dir, next: &Dir) -> Result<(), Box<dyn Error>> {
        if self.new_moved {
            if version(&self.parent, self.name)? != self.staged {
                return Err("正文在恢复前又被修改".into());
            }
            move_record(&self.parent, next, self.name)?;
        }
        if self.old_moved {
            move_record(previous, &self.parent, self.name)?;
        }
        Ok(())
    }

    fn pending(&self) -> PendingDocument {
        PendingDocument {
            parent: self.id.clone(),
            before: self.before.clone(),
            staged: self.staged.clone(),
        }
    }

    fn recovery_steps(
        &self,
        archive: &Archive,
        record: &PendingDocument,
    ) -> Result<(bool, bool), Box<dyn Error>> {
        if !trash::current_directory(&self.path, &record.parent) {
            return Err("待恢复的项目正文目录已变化".into());
        }
        let current = version(&self.parent, self.name)?;
        let previous = version(&archive.previous, self.name)?;
        let next = version(&archive.next, self.name)?;
        let put_new_back = record.staged.is_some() && current == record.staged;
        let valid_stage = if put_new_back {
            next.is_none()
        } else {
            next == record.staged
        };
        if !valid_stage {
            return Err("暂存正文已变化".into());
        }
        if !put_new_back && current == record.before && previous.is_none() {
            return Ok((false, false));
        }
        if (put_new_back || current.is_none()) && previous == record.before {
            return Ok((put_new_back, previous.is_some()));
        }
        Err("当前正文已变化，需要人工核对上一版".into())
    }
}

fn pending_archives(sources: &Dir) -> Result<Vec<(std::ffi::OsString, Dir)>, Box<dyn Error>> {
    let root = match sources.open_dir_nofollow(".imports") {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut pending = Vec::new();
    for entry in root.entries()? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let dir = root.open_dir_nofollow(&name)?;
        if version(&dir, "finished")?.is_none() && version(&dir, "import.json")?.is_some() {
            pending.push((name, dir));
        }
    }
    Ok(pending)
}

pub(super) fn check_committed(root: &Dir) -> Result<(), Box<dyn Error>> {
    let sources = match root.open_dir_nofollow("sources") {
        Ok(sources) => sources,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if !pending_archives(&sources)?.is_empty() {
        return Err("上一轮正文导入待恢复，请打开「导入正文」核对。".into());
    }
    Ok(())
}

fn recover_pending(project: &str, root: &Dir, path: &Path) -> Result<bool, Box<dyn Error>> {
    let subdir = path.join("sources/.imports");
    let mut recovered = false;
    let sources = root.open_dir_nofollow("sources")?;
    for (name, dir) in pending_archives(&sources)? {
        let file = open_file(&dir, Path::new("import.json"))?;
        let archived_path = subdir.join(name);
        let journal: Journal = serde_json::from_slice(&read_limited(file, MAX_METADATA)?)?;
        let archive = Archive::open(dir, archived_path)?;
        archive.verify(&journal)?;
        if journal.project != project || !matches!(journal.documents.len(), 2 | 3) {
            return Err("待恢复正文的项目归属不符".into());
        }
        let restore = (|| -> Result<(), Box<dyn Error>> {
            let mut documents = vec![
                Document::new(root, path, "sources", "source.md", None)?,
                Document::new(root, path, "content", "normalized.md", None)?,
            ];
            if journal.documents.len() == 3 {
                documents.push(Document::new(root, path, "sources", "source.url", None)?);
            }
            for (document, record) in documents.iter().zip(&journal.documents) {
                document.recovery_steps(&archive, record)?;
            }
            for (document, record) in documents.iter().zip(&journal.documents).rev() {
                archive.verify(&journal)?;
                let (put_new_back, restore_old) = document.recovery_steps(&archive, record)?;
                if put_new_back {
                    move_record(&document.parent, &archive.next, document.name)?;
                    if version(&archive.next, document.name)? != record.staged {
                        let _ = move_record(&archive.next, &document.parent, document.name);
                        return Err("待恢复正文在移动时发生变化".into());
                    }
                }
                if restore_old {
                    move_record(&archive.previous, &document.parent, document.name)?;
                    if version(&document.parent, document.name)? != record.before {
                        return Err("上一版回读不一致".into());
                    }
                }
            }
            archive.verify(&journal)?;
            create(&archive.dir, "finished", b"recovered\n")?;
            Ok(())
        })();
        if restore.is_err() {
            archive.verify(&journal)?;
            return Err(format!(
                "上一次导入需要核对。原有内容和本次输入在 {}",
                archive.path.display()
            )
            .into());
        }
        recovered = true;
    }
    Ok(recovered)
}

pub(in crate::workspace) fn project_directory(
    workspace: &Workspace,
    id: &str,
) -> Result<(Value, PathBuf, Dir), Box<dyn Error>> {
    let project = projects(workspace)?
        .into_iter()
        .find(|project| project["id"] == id)
        .ok_or("目标项目不可用")?;
    let path = project["path"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or("项目目录不可用")?
        .to_owned();
    if dunce::canonicalize(&path)? != path {
        return Err("项目登记路径已变化，请重新登记项目".into());
    }
    let root = Dir::open_ambient_dir(&path, ambient_authority())?;
    let manifest: Value = serde_json::from_slice(&read_limited(
        open_file(&root, Path::new("project.json"))?,
        MAX_METADATA,
    )?)?;
    if manifest["id"] != id
        || manifest["path"]
            .as_str()
            .is_some_and(|saved| Path::new(saved) != path)
    {
        return Err("目标项目登记与目录身份不符".into());
    }
    Ok((project, path, root))
}

pub(crate) fn recover(workspace: &Workspace, project: &str) -> Result<Value, Box<dyn Error>> {
    let (_, path, root) = project_directory(workspace, project)?;
    Ok(json!({"recovered":recover_pending(project, &root, &path)?}))
}

struct Plan {
    project: Value,
    documents: Vec<Document>,
    revision: String,
}

impl Plan {
    fn from_input(workspace: &Workspace, id: &str, input: &Value) -> Result<Self, Box<dyn Error>> {
        let source = match input["type"].as_str() {
            Some("text" | "markdown") => None,
            Some("url" | "x" | "youtube") => Some(validate_source_url(&input["sourceUrl"])?),
            _ => return Err("请选择文本、文件或公开链接".into()),
        };
        let raw = input["content"].as_str().ok_or("正文格式无效")?.trim();
        if raw.is_empty() || raw.len() as u64 > MAX_INPUT || raw.contains('\0') {
            return Err("请输入 2 MiB 以内的非空正文".into());
        }
        let (project, path, root) = project_directory(workspace, id)?;
        let name = project["name"].as_str().unwrap_or_default();
        recover_pending(id, &root, &path)?;
        let mut documents = vec![
            Document::new(
                &root,
                &path,
                "sources",
                "source.md",
                Some(format!("{raw}\n")),
            )?,
            Document::new(
                &root,
                &path,
                "content",
                "normalized.md",
                Some(normalize(raw, name)),
            )?,
        ];
        let provenance = Document::new(
            &root,
            &path,
            "sources",
            "source.url",
            source.map(|url| format!("{url}\n")),
        )?;
        if provenance.before.is_some() || provenance.next.is_some() {
            documents.push(provenance);
        }
        let fingerprint = json!({
            "project":id,
            "root":identify(&root.try_clone()?.into_std_file())?,
            "paths":documents.iter().map(|d| json!({"dir":d.id,"before":d.before,"next":d.next})).collect::<Vec<_>>(),
        });
        let revision = format!("{:x}", Sha256::digest(serde_json::to_vec(&fingerprint)?));
        Ok(Self {
            project,
            documents,
            revision,
        })
    }
}

fn validate_source_url(input: &Value) -> Result<tauri::Url, Box<dyn Error>> {
    let text = input
        .as_str()
        .filter(|url| url.len() <= 4096)
        .ok_or("原链接格式无效")?;
    let url = tauri::Url::parse(text)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("原链接必须是公开网页地址".into());
    }
    Ok(url)
}

pub(crate) fn preview(
    workspace: &Workspace,
    project: &str,
    input: &Value,
) -> Result<Value, Box<dyn Error>> {
    let plan = Plan::from_input(workspace, project, input)?;
    Ok(
        json!({"projectId":project,"projectName":plan.project["name"],"revision":plan.revision,
        "body":plan.documents[1].next,"replacing":plan.documents.iter().any(|document| document.before.is_some())}),
    )
}

pub(crate) fn apply(
    workspace: &Workspace,
    project: &str,
    input: &Value,
) -> Result<Value, Box<dyn Error>> {
    if input["confirm"] != true || !input.is_object() {
        return Err("请先确认导入正文".into());
    }
    let mut plan = Plan::from_input(workspace, project, input)?;
    if input["revision"] != plan.revision {
        return Err("正文或预览内容已变化，请重新预览".into());
    }
    let sources = &plan.documents[0];
    sources.verify()?;
    let local = writes::ensure_dir(&sources.parent, ".imports")?;
    let slot = uuid::Uuid::new_v4().simple().to_string();
    local.create_dir(&slot)?;
    let archive = local.open_dir_nofollow(&slot)?;
    let location = sources.path.join(".imports").join(&slot);
    writes::ensure_dir(&archive, "previous")?;
    writes::ensure_dir(&archive, "next")?;
    let archive = Archive::open(archive, location)?;
    for document in &mut plan.documents {
        document.stage(&archive.next)?;
    }
    let journal = Journal {
        project: project.to_owned(),
        archive: directory_id(&archive.dir)?,
        previous: directory_id(&archive.previous)?,
        next: directory_id(&archive.next)?,
        documents: plan.documents.iter().map(Document::pending).collect(),
    };
    archive.verify(&journal)?;
    create(&archive.next, "import.json", &serde_json::to_vec(&journal)?)?;
    archive.verify(&journal)?;
    move_record(&archive.next, &archive.dir, "import.json")?;
    #[cfg(target_os = "macos")]
    for dir in [&archive.next, &archive.dir, &local] {
        dir.try_clone()?.into_std_file().sync_all()?;
    }
    let installed = (|| -> Result<(), Box<dyn Error>> {
        for document in &mut plan.documents {
            archive.verify(&journal)?;
            document.install(&archive.previous, &archive.next)?;
        }
        for document in &plan.documents {
            if !trash::current_directory(&document.path, &document.id)
                || version(&document.parent, document.name)? != document.staged
            {
                return Err("正文保存位置或内容已变化".into());
            }
        }
        Ok(())
    })();
    if let Err(error) = installed {
        let rollback: Vec<_> = plan
            .documents
            .iter()
            .rev()
            .map(|document| document.rollback(&archive.previous, &archive.next))
            .filter_map(Result::err)
            .collect();
        archive.verify(&journal)?;
        if !rollback.is_empty() {
            return Err(format!(
                "保存未完成。原有内容和本次输入可在 {} 核对",
                archive.path.display()
            )
            .into());
        }
        create(&archive.dir, "finished", b"restored\n")?;
        return Err(error);
    }
    archive.verify(&journal)?;
    create(&archive.dir, "finished", b"saved\n")?;
    archive.verify(&journal)?;
    Ok(json!({"projectId":project,
        "sourcePath":plan.documents[0].path.join("source.md"),
        "normalizedPath":plan.documents[1].path.join("normalized.md"),
        "sourceMarkdown":plan.documents[0].next.as_deref().ok_or("正文未取得")?.trim_end(),
        "backupDirectory":plan.documents.iter().any(|document| document.before.is_some()).then(|| archive.path.join("previous"))}))
}

pub(super) fn create(dir: &Dir, name: &str, data: &[u8]) -> io::Result<()> {
    create_with_mode(dir, name, data, false)
}

#[allow(dead_code)]
pub(super) fn create_private(dir: &Dir, name: &str, data: &[u8]) -> io::Result<()> {
    create_with_mode(dir, name, data, true)
}

fn create_with_mode(dir: &Dir, name: &str, data: &[u8], private: bool) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    if private {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    let mut file = dir.open_with(name, &options)?;
    file.write_all(data)?;
    file.sync_all()
}

pub(in crate::workspace) fn move_record(from: &Dir, to: &Dir, name: &str) -> io::Result<()> {
    move_record_as(from, to, name, name)
}

#[cfg(target_os = "macos")]
pub(in crate::workspace) fn move_record_as(from: &Dir, to: &Dir, name: &str, destination: &str) -> io::Result<()> {
    crate::file_identity::rename_relative_noclobber_to(from, to, std::ffi::OsStr::new(name), std::ffi::OsStr::new(destination))
}

#[cfg(windows)]
pub(in crate::workspace) fn move_record_as(from: &Dir, to: &Dir, name: &str, destination: &str) -> io::Result<()> {
    use cap_std::fs::OpenOptionsExt;
    let mut options = OpenOptions::new();
    options
        .read(true)
        .follow(FollowSymlinks::No)
        .access_mode(0x8000_0000 | 0x0001_0000);
    let file = from.open_with(name, &options)?.into_std();
    crate::file_identity::rename_open_noclobber(&file, to, std::ffi::OsStr::new(destination))
}

fn heading(line: &str) -> Option<&str> {
    let size = line.bytes().take_while(|byte| *byte == b'#').count();
    let title = &line[size..];
    if (1..=6).contains(&size) && title.starts_with(char::is_whitespace) {
        Some(title.trim())
    } else {
        None
    }
}

fn normalize(raw: &str, project: &str) -> String {
    let title = raw
        .lines()
        .find_map(heading)
        .filter(|title| !title.is_empty())
        .unwrap_or("Untitled");
    let summary = raw
        .lines()
        .flat_map(|line| heading(line).unwrap_or(line).split_whitespace())
        .take(80)
        .flat_map(|word| word.chars().chain(std::iter::once(' ')))
        .take(80)
        .collect::<String>();
    let summary = summary.trim_end();
    let slug = super::super::projects::slug(project);
    let first = raw.lines().next().unwrap_or_default();
    let body = if heading(first).is_some() {
        format!("# {title}{}", &raw[first.len()..])
    } else {
        format!("# {title}\n\n{raw}")
    };
    format!("---\ntitle: {title}\nslug: {slug}\nsummary: {summary}\n---\n\n{body}\n")
}

#[cfg(test)]
#[test]
fn link_import_persists_provenance_and_preserves_legacy_text_recovery() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let data = crate::profile::safe_subdir(&root, "appData").unwrap();
    let workspace = Workspace::new(data, projects);
    let created = workspace
        .create_project(&json!({"name":"课堂笔记"}))
        .unwrap();
    let project = created["project"]["id"].as_str().unwrap();
    let project_path = Path::new(created["project"]["path"].as_str().unwrap());
    let source = project_path.join("sources/source.md");
    let normalized = project_path.join("content/normalized.md");
    let draft = json!({"type":"markdown","content":"## 第一课\n\n正文"});
    let first = preview(&workspace, project, &draft).unwrap();
    assert_eq!(
        first["body"],
        "---\ntitle: 第一课\nslug: 课堂笔记\nsummary: 第一课 正文\n---\n\n# 第一课\n\n正文\n"
    );
    assert_eq!(first["replacing"], false);
    let activate = |content: &Value, planned: &Value| json!({"type":content["type"],"content":content["content"],"revision":planned["revision"],"confirm":true});
    apply(&workspace, project, &activate(&draft, &first)).unwrap();
    assert_eq!(
        std::fs::read_to_string(&source).unwrap(),
        "## 第一课\n\n正文\n"
    );
    assert_eq!(
        std::fs::read_to_string(&normalized).unwrap(),
        first["body"].as_str().unwrap()
    );
    assert_eq!(
        super::visual_text(project_path).unwrap(),
        first["body"].as_str().unwrap()
    );
    let next = json!({"type":"text","content":"第二份正文"});
    let plan = preview(&workspace, project, &next).unwrap();
    std::fs::write(&normalized, "另一次真实编辑").unwrap();
    assert!(apply(&workspace, project, &activate(&next, &plan)).is_err());
    assert_eq!(
        std::fs::read_to_string(&normalized).unwrap(),
        "另一次真实编辑"
    );
    let plan = preview(&workspace, project, &next).unwrap();
    let result = apply(&workspace, project, &activate(&next, &plan)).unwrap();
    let saved = Path::new(result["backupDirectory"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(saved.join("normalized.md")).unwrap(),
        "另一次真实编辑"
    );
    assert_eq!(
        std::fs::read_to_string(saved.join("source.md")).unwrap(),
        "## 第一课\n\n正文\n"
    );
    assert_eq!(
        std::fs::read_to_string(&normalized).unwrap(),
        plan["body"].as_str().unwrap()
    );

    let mut interrupted = Plan::from_input(
        &workspace,
        project,
        &json!({"type":"text","content":"中断时未完成的正文"}),
    )
    .unwrap();
    let local = interrupted.documents[0]
        .parent
        .open_dir_nofollow(".imports")
        .unwrap();
    local.create_dir("interrupted").unwrap();
    let dir = local.open_dir_nofollow("interrupted").unwrap();
    dir.create_dir("previous").unwrap();
    dir.create_dir("next").unwrap();
    let archive = Archive::open(dir, project_path.join("sources/.imports/interrupted")).unwrap();
    for document in &mut interrupted.documents {
        document.stage(&archive.next).unwrap();
    }
    let journal = Journal {
        project: project.to_owned(),
        archive: directory_id(&archive.dir).unwrap(),
        previous: directory_id(&archive.previous).unwrap(),
        next: directory_id(&archive.next).unwrap(),
        documents: vec![
            interrupted.documents[0].pending(),
            interrupted.documents[1].pending(),
        ],
    };
    create(
        &archive.dir,
        "import.json",
        &serde_json::to_vec(&journal).unwrap(),
    )
    .unwrap();
    interrupted.documents[0]
        .install(&archive.previous, &archive.next)
        .unwrap();
    move_record(
        &interrupted.documents[1].parent,
        &archive.previous,
        "normalized.md",
    )
    .unwrap();
    assert!(!normalized.exists());
    assert!(super::visual_text(project_path)
        .unwrap_err()
        .to_string()
        .contains("待恢复"));
    assert_eq!(recover(&workspace, project).unwrap()["recovered"], true);
    assert_eq!(std::fs::read_to_string(&source).unwrap(), "第二份正文\n");
    assert_eq!(
        std::fs::read_to_string(&normalized).unwrap(),
        plan["body"].as_str().unwrap()
    );
    assert_eq!(recover(&workspace, project).unwrap()["recovered"], false);
    let linked = json!({"type":"url","content":"# 公开网页\n\n可编辑引用","sourceUrl":"https://example.com/article"});
    let proposal = preview(&workspace, project, &linked).unwrap();
    apply(
        &workspace,
        project,
        &json!({
            "type":linked["type"], "content":linked["content"], "sourceUrl":linked["sourceUrl"],
            "revision":proposal["revision"], "confirm":true,
        }),
    )
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(project_path.join("sources/source.url")).unwrap(),
        "https://example.com/article\n"
    );
    assert!(super::visual_text(project_path)
        .unwrap()
        .contains("可编辑引用"));
    let local = json!({"type":"text","content":"本地替换"});
    let proposal = preview(&workspace, project, &local).unwrap();
    let result = apply(&workspace, project, &activate(&local, &proposal)).unwrap();
    assert!(!project_path.join("sources/source.url").exists());
    let previous = Path::new(result["backupDirectory"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(previous.join("source.url")).unwrap(),
        "https://example.com/article\n"
    );
}
