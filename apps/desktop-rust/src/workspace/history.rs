use super::Workspace;
use crate::file_identity::identify;
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    error::Error,
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[path = "history_write.rs"]
pub(super) mod writes;
pub(crate) use writes::{confirm, save_reply};
#[path = "history_trash.rs"]
pub(super) mod trash;
pub(crate) use trash::{trash_item, trash_preview};
#[path = "history_ingest.rs"]
pub(crate) mod ingest;
#[path = "history_tools.rs"]
pub(crate) mod tools;
#[path = "history_project_reference.rs"]
pub(crate) mod project_reference;
#[path = "visual_history_write.rs"]
mod visual_writes;
pub(crate) use visual_writes::save_generated;

const MAX_METADATA: u64 = 2 * 1024 * 1024;
const MAX_TEXT_PREVIEW: u64 = 4 * 1024 * 1024;

struct Source {
    id: String,
    name: String,
    root: PathBuf,
    #[cfg(target_os = "macos")]
    registered_root: PathBuf,
}

#[derive(Default)]
struct VisualFiles {
    images: Vec<PathBuf>,
    slides: Vec<PathBuf>,
}

struct Item {
    id: String,
    title: String,
    tool: String,
    kind: &'static str,
    confirmed: bool,
    timestamp: u64,
    files: Vec<PathBuf>,
    origin: Option<Value>,
}

pub(crate) fn list(workspace: &Workspace) -> Result<Value, Box<dyn Error>> {
    let (sources, mut errors) = sources(workspace)?;
    let mut items = Vec::new();
    for source in sources {
        match read_source(&source) {
            Ok((_, records)) => {
                items.extend(records.into_iter().map(|item| summary(&source, &item)))
            }
            Err(error) => errors.push(format!("{}：{error}", source.name)),
        }
    }
    items.sort_by_key(|item| std::cmp::Reverse(item["timestamp"].as_u64()));
    Ok(json!({"items":items, "errors":errors}))
}

pub(crate) fn detail(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<Value, Box<dyn Error>> {
    let (source, root, item) = find(workspace, project, id)?;
    let text = if item.kind == "text" {
        let file = open_file(&root, &item.files[0])?;
        if file.metadata()?.len() > MAX_TEXT_PREVIEW {
            return Ok(
                json!({"item":summary(&source, &item), "previewError":"正文较大，可下载查看。"}),
            );
        }
        Some(String::from_utf8_lossy(&read_limited(file, MAX_TEXT_PREVIEW)?).into_owned())
    } else {
        None
    };
    Ok(json!({"item":summary(&source, &item), "text":text}))
}

pub(crate) fn file(
    workspace: &Workspace,
    project: &str,
    id: &str,
    name: &str,
) -> Result<(File, Option<&'static str>), Box<dyn Error>> {
    let (_, root, path) = file_in_record(workspace, project, id, name)?;
    Ok((open_file(&root, &path)?, image_mime(&path)))
}

fn file_in_record(
    workspace: &Workspace,
    project: &str,
    id: &str,
    name: &str,
) -> Result<(Source, Dir, PathBuf), Box<dyn Error>> {
    let (source, root, item) = find(workspace, project, id)?;
    let path = item
        .files
        .into_iter()
        .find(|path| path.file_name().and_then(|part| part.to_str()) == Some(name))
        .ok_or("成品文件不存在")?;
    Ok((source, root, path))
}

#[cfg(target_os = "macos")]
pub(crate) fn reveal_file(
    workspace: &Workspace,
    project: &str,
    id: &str,
    name: &str,
    reveal: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<(), Box<dyn Error>> {
    use crate::file_identity::{matches_directory, open_read_only};
    let (source, root, relative) = file_in_record(workspace, project, id, name)?;
    if source.registered_root != source.root {
        return Err("创作记录的登记目录已移位，请重新打开项目".into());
    }
    let root_identity = identify(&root.try_clone()?.into_std_file())?;
    let file = open_file(&root, &relative)?;
    let identity = identify(&file)?;
    let path = source.root.join(relative);
    let attachment = json!({"type":"mention","name":name,"path":path});
    let verified = crate::conversations::attachments::request_items(std::slice::from_ref(&attachment))?;
    if verified[0]["path"] != attachment["path"] || !matches_directory(&source.root, &root_identity)
        || identify(&open_read_only(&path)?)? != identity
    {
        return Err("成品文件位置已变化，请刷新后重试".into());
    }
    reveal(&path)?;
    Ok(())
}

pub(crate) fn publishing_images(root: &Dir, artifact: &str) -> io::Result<Vec<PathBuf>> {
    let paths = publishing_image_names(root, artifact, &[])?;
    for image in &paths { open_file(root, image)?; }
    Ok(paths)
}

/// Resolve the same ordered artifact inventory during a backup preview, before its files exist.
pub(crate) fn publishing_image_names(root: &Dir, artifact: &str, incoming: &[&Path]) -> io::Result<Vec<PathBuf>> {
    let names = |directory: &Path| -> io::Result<Vec<String>> {
        let mut names = entries(root, directory, false)?;
        names.extend(incoming.iter().filter(|file| file.parent() == Some(directory))
            .filter_map(|file| file.file_name()?.to_str())
            .filter(|name| visible_entry_name(name)).map(str::to_owned));
        names.sort();
        names.dedup();
        Ok(names)
    };
    let paths = if let Some(text) = artifact.strip_prefix("text-tool::") {
        let (tool, name) = text.split_once("::").ok_or_else(invalid_artifact)?;
        let segment = |value: &str| {
            let mut components = Path::new(value).components();
            matches!(components.next(), Some(std::path::Component::Normal(_)))
                && components.next().is_none()
                && !value.contains(['/', '\\', ':'])
        };
        if !segment(tool) || !segment(name) || !visible_entry_name(tool) || !visible_entry_name(name) {
            return Err(invalid_artifact());
        }
        let tools = Path::new("text-tools");
        let directory = tools.join(tool);
        if !entries(root, tools, true)?.iter().any(|entry| entry == tool)
            && !incoming.iter().any(|file| file.parent() == Some(directory.as_path())) {
            return Err(invalid_artifact());
        }
        if !names(&directory)?.iter().any(|entry| entry == name) {
            return Err(invalid_artifact());
        }
        vec![directory.join(name)]
    } else {
        let (tool, timestamp) = artifact
            .strip_prefix("visual:").unwrap_or(artifact).rsplit_once("::")
            .ok_or_else(invalid_artifact)?;
        let timestamp = parse_timestamp(timestamp).ok_or_else(invalid_artifact)?;
        let folder = Path::new("visuals");
        names(folder)?.into_iter()
            .filter(|name| visual_key(name) == Some((tool, timestamp)))
            .map(|name| folder.join(name)).collect()
    };
    let images = paths.into_iter().filter(|path| image_mime(path).is_some()).collect::<Vec<_>>();
    if images.is_empty() {
        return Err(invalid_artifact());
    }
    Ok(images)
}

pub(crate) fn publishing_image(root: &Dir, artifact: &str, index: usize) -> io::Result<(PathBuf, File)> {
    let paths = publishing_images(root, artifact)?;
    let path = paths.get(index).ok_or_else(invalid_artifact)?;
    Ok((path.clone(), open_file(root, path)?))
}

fn invalid_artifact() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "请选择当前项目的图片作品")
}

pub(crate) fn continuation(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<(PathBuf, Value), Box<dyn Error>> {
    let (source, root, item) = find(workspace, project, id)?;
    if item.id.starts_with("visual:") {
        return Err("这份图片创作记录需要从它原来的工具继续编辑".into());
    }
    let file = item.files.first().ok_or("成品文件不可用")?;
    open_file(&root, file)?;
    let name = file
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("成品文件名无效")?;
    let mode = match image_mime(file) {
        Some("image/png" | "image/jpeg" | "image/webp") => "localImage",
        _ => "mention",
    };
    let attachment = json!({"type":mode,"name":name,"path":source.root.join(file)});
    let verified =
        crate::conversations::attachments::request_items(std::slice::from_ref(&attachment))?;
    if verified[0]["path"] != attachment["path"] {
        return Err("成品文件位置已变化，请重新打开记录".into());
    }
    Ok((source.root, attachment))
}

pub(crate) struct VisualOrigin {
    pub project: String,
    pub cwd: PathBuf,
    pub item: Value,
    pub settings: Option<Value>,
    pub settings_notice: Option<&'static str>,
    pub attachments: Vec<Value>,
}

pub(crate) fn visual_origin(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<VisualOrigin, Box<dyn Error>> {
    let (source, root, item) = find(workspace, project, id)?;
    if !item.id.starts_with("visual:") {
        return Err("该记录不属于图片创作".into());
    }
    crate::visual::catalog(&item.tool)?;
    let path = PathBuf::from("visuals").join(format!("edit-{}-{}.json", item.tool, item.timestamp));
    let (settings, settings_notice) = match open_file(&root, &path) {
        Ok(file) => {
            let bytes = read_limited(file, MAX_METADATA)?;
            let previous = serde_json::from_slice::<Value>(&bytes)
                .ok()
                .filter(|meta| {
                    meta["schemaVersion"] == 1
                        && meta["projectId"] == source.id
                        && meta["skillName"] == item.tool
                })
                .and_then(|meta| crate::visual::settings(&meta).ok());
            if previous.is_some() {
                (previous, None)
            } else {
                (None, Some("旧参数无法恢复，请重新选择创作参数。"))
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            (None, Some("旧记录只保存了成品，请重新选择创作参数。"))
        }
        Err(error) => return Err(error.into()),
    };
    let mut attachments = Vec::new();
    for path in &item.files {
        open_file(&root, path)?;
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("原素材文件名无效")?;
        let media = matches!(
            image_mime(path),
            Some("image/png" | "image/jpeg" | "image/webp")
        );
        attachments.push(json!({"type": if media { "localImage" } else { "mention" },"path":source.root.join(path),"name":name}));
    }
    let verified = crate::conversations::attachments::request_items(&attachments)?;
    if verified
        .iter()
        .zip(&attachments)
        .any(|(verified, item)| verified["path"] != item["path"])
    {
        return Err("原成品文件位置已变化".into());
    }
    let entry = summary(&source, &item);
    Ok(VisualOrigin {
        project: source.id,
        cwd: source.root,
        item: entry,
        settings,
        settings_notice,
        attachments,
    })
}

pub(crate) fn visual_work_directory(
    workspace: &Workspace,
) -> Result<(String, PathBuf), Box<dyn Error>> {
    let project = workspace.business(&workspace.projects()?)?["creation"]["id"]
        .as_str()
        .ok_or("内容创作目录不可用")?
        .to_owned();
    let (sources, _) = sources(workspace)?;
    let source = sources
        .into_iter()
        .find(|source| source.id == project)
        .ok_or("内容创作目录不可用")?;
    Ok((source.id, source.root))
}

pub(crate) fn visual_text(cwd: &Path) -> Result<String, Box<dyn Error>> {
    let root = Dir::open_ambient_dir(cwd, ambient_authority())?;
    ingest::check_committed(&root)?;
    let file = open_file(&root, Path::new("content/normalized.md"))
        .map_err(|_| "项目没有可读的当前正文，请粘贴参考正文")?;
    Ok(String::from_utf8(read_limited(file, MAX_TEXT_PREVIEW)?)?)
}

fn summary(source: &Source, item: &Item) -> Value {
    let files: Vec<_> = item.files.iter().map(|path| {
        json!({"name":path.file_name().and_then(|name| name.to_str()), "image":image_mime(path).is_some()})
    }).collect();
    let mut value = json!({"id":item.id, "title":item.title, "kind":item.kind, "tool":item.tool,
        "projectId":source.id, "projectName":source.name, "timestamp":item.timestamp,
        "status": if item.confirmed { "confirmed" } else { "draft" }, "files":files});
    if let Some(origin) = &item.origin { value["source"] = origin.clone(); }
    value
}

fn reply_origin(meta: &Value) -> Option<Value> {
    let source = &meta["source"];
    let mut origin = serde_json::Map::new();
    for key in ["threadId", "turnId", "itemId"] {
        let id = source[key].as_str().filter(|id| !id.is_empty() && id.chars().count() <= 500)?;
        origin.insert(key.into(), id.into());
    }
    let mut context = serde_json::Map::new();
    for key in ["routeId", "sourceFileSha256", "mapFingerprint", "targetZoneSha256"] {
        if let Some(hash) = source["hostSyncContext"][key].as_str().filter(|hash| hash.len() == 64
            && hash.bytes().all(|byte| byte.is_ascii_hexdigit())) {
            context.insert(key.into(), hash.into());
        }
    }
    if context.len() == 4 { origin.insert("hostSyncContext".into(), Value::Object(context)); }
    Some(Value::Object(origin))
}

fn sources(workspace: &Workspace) -> Result<(Vec<Source>, Vec<String>), Box<dyn Error>> {
    let projects = workspace.projects()?;
    let (business, errors) = match workspace.business(&projects) {
        Ok(business) => (business, Vec::new()),
        Err(error) => (Value::Null, vec![format!("业务资料：{error}")]),
    };
    let rongjing = business["rongjing"]["path"]
        .as_str()
        .and_then(|path| dunce::canonicalize(path).ok());
    let mut seen = HashSet::new();
    let sources = business
        .as_object()
        .into_iter()
        .flat_map(|map| map.values())
        .chain(projects.iter())
        .filter(|item| item["status"] != "missing")
        .filter_map(|item| {
            let id = item["id"]
                .as_str()
                .filter(|id| crate::conversations::is_thread_id(id))?;
            let path = Path::new(item["path"].as_str()?);
            if !path.is_absolute() {
                return None;
            }
            let root = dunce::canonicalize(path).ok()?;
            if rongjing.as_ref() == Some(&root) || !seen.insert(root.clone()) {
                return None;
            }
            Some(Source {
                id: id.to_owned(),
                name: item["name"].as_str().unwrap_or(id).to_owned(),
                root,
                #[cfg(target_os = "macos")]
                registered_root: path.to_owned(),
            })
        })
        .collect();
    Ok((sources, errors))
}

fn find(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<(Source, Dir, Item), Box<dyn Error>> {
    find_in_source(find_source(workspace, project)?, id)
}

fn find_source(workspace: &Workspace, project: &str) -> Result<Source, Box<dyn Error>> {
    let (sources, _) = sources(workspace)?;
    sources.into_iter()
        .find(|source| source.id == project)
        .ok_or_else(|| "创作记录项目不可用".into())
}

fn find_in_source(source: Source, id: &str) -> Result<(Source, Dir, Item), Box<dyn Error>> {
    let (root, records) = read_source(&source)?;
    let item = records
        .into_iter()
        .find(|row| row.id == id)
        .ok_or("内容不存在或不属于当前项目")?;
    Ok((source, root, item))
}

fn read_source(source: &Source) -> Result<(Dir, Vec<Item>), Box<dyn Error>> {
    let root = Dir::open_ambient_dir(&source.root, ambient_authority())?;
    let status_path = Path::new("content/status.json");
    let status = match open_file(&root, status_path) {
        Ok(file) => {
            let value: Value = serde_json::from_slice(&read_limited(file, MAX_METADATA)?)?;
            if !value.is_object() {
                return Err("成品确认记录格式无效".into());
            }
            value
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Value::Null,
        Err(error) => return Err(error.into()),
    };
    let mut items = Vec::new();
    let normalized = PathBuf::from("content/normalized.md");
    if let Some(timestamp) = modified(&root, &normalized)? {
        items.push(Item {
            id: "normalized".into(),
            title: "当前正文".into(),
            tool: "导入正文".into(),
            kind: "text",
            confirmed: false,
            timestamp,
            files: vec![normalized],
            origin: None,
        });
    }
    let saved = Path::new("content/items");
    for name in entries(&root, saved, false)? {
        let Some(id) = name
            .strip_suffix(".json")
            .filter(|id| crate::conversations::is_thread_id(id))
        else {
            continue;
        };
        let text = saved.join(format!("{id}.md"));
        if modified(&root, &text)?.is_none() {
            continue;
        }
        let meta = open_file(&root, &saved.join(&name))
            .and_then(|file| read_limited(file, MAX_METADATA))?;
        let Ok(meta) = serde_json::from_slice::<Value>(&meta) else {
            continue;
        };
        let (Some(title), Some(timestamp)) = (meta["title"].as_str(), meta["createdAt"].as_u64())
        else {
            continue;
        };
        if meta["id"] == id {
            items.push(Item {
                id: id.into(),
                title: title.into(),
                tool: "创作会话".into(),
                kind: "text",
                confirmed: meta["status"] == "confirmed",
                timestamp,
                files: vec![text],
                origin: reply_origin(&meta),
            });
        }
    }
    let visuals = Path::new("visuals");
    let mut groups = BTreeMap::<(String, u64), VisualFiles>::new();
    for name in entries(&root, visuals, false)? {
        let path = visuals.join(&name);
        let slides = extension(&path) == "pptx";
        if !slides && image_mime(&path).is_none() {
            continue;
        }
        let group = if slides {
            name.rsplit_once('.')
                .and_then(|(stem, _)| stem.rsplit_once('-'))
                .and_then(|(skill, time)| parse_timestamp(time).map(|time| (skill, time)))
                .or_else(|| visual_key(&name))
        } else {
            visual_key(&name)
        };
        let Some((skill, timestamp)) = group else {
            continue;
        };
        if skill == "rongjing" {
            continue;
        }
        let group = groups.entry((skill.to_owned(), timestamp)).or_default();
        if slides {
            group.slides.push(path);
        } else {
            group.images.push(path);
        }
    }
    for ((tool, timestamp), mut files) in groups {
        let kind = if files.slides.is_empty() {
            "image"
        } else {
            "pptx"
        };
        files.images.append(&mut files.slides);
        items.push(Item {
            id: format!("visual:{tool}::{timestamp}"),
            title: tool.clone(),
            tool,
            kind,
            confirmed: false,
            timestamp,
            files: files.images,
            origin: None,
        });
    }
    let tools = Path::new("text-tools");
    for tool in entries(&root, tools, true)? {
        let directory = tools.join(&tool);
        for name in entries(&root, &directory, false)? {
            let path = directory.join(&name);
            let Some(timestamp) = modified(&root, &path)? else {
                continue;
            };
            let timestamp = name
                .rsplit_once('.')
                .and_then(|(stem, _)| stem.rsplit_once('-'))
                .and_then(|(_, value)| parse_timestamp(value))
                .unwrap_or(timestamp);
            let kind = if image_mime(&path).is_some() {
                "image"
            } else {
                "text"
            };
            let title = if matches!(extension(&path).as_str(), "md" | "txt" | "html") {
                name.rsplit_once('.')
                    .map_or(name.as_str(), |(stem, _)| stem)
            } else {
                &name
            };
            items.push(Item {
                id: format!("text-tool::{tool}::{name}"),
                title: title.replace(['-', '_'], " "),
                tool: tool.clone(),
                kind,
                confirmed: false,
                timestamp,
                files: vec![path],
                origin: None,
            });
        }
    }
    for item in &mut items {
        item.confirmed |= status[&item.id] == "confirmed";
    }
    Ok((root, items))
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn image_mime(path: &Path) -> Option<&'static str> {
    match extension(path).as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn parse_timestamp(value: &str) -> Option<u64> {
    (value.len() >= 10 && value.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| value.parse().ok())
        .flatten()
}

fn visual_key(name: &str) -> Option<(&str, u64)> {
    let (stem, _) = name.rsplit_once('.')?;
    let (head, suffix) = stem.rsplit_once('-')?;
    if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let (skill, time) = head.rsplit_once('-')?;
    Some((skill, parse_timestamp(time)?))
}

pub(super) fn directory(root: &Dir, path: &Path) -> io::Result<Dir> {
    path.iter().try_fold(root.try_clone()?, |dir, segment| {
        dir.open_dir_nofollow(segment)
    })
}

fn visible_entry_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.starts_with('.') && !name.contains(['\\', ':'])
        && !lower.contains("credentials") && !lower.contains("secrets")
        && !matches!(lower.as_str(), "auth.json" | "token.json" | "tokens.json")
        && !lower.ends_with(".key") && !lower.ends_with(".pem")
}

fn entries(root: &Dir, path: &Path, folders: bool) -> io::Result<Vec<String>> {
    let dir = match directory(root, path) {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut names = Vec::new();
    for entry in dir.entries()? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if (folders && kind.is_dir()) || (!folders && kind.is_file()) {
            if let Ok(name) = entry.file_name().into_string() {
                if visible_entry_name(&name) {
                    names.push(name);
                }
            }
        }
    }
    names.sort();
    Ok(names)
}

pub(crate) fn open_file(root: &Dir, path: &Path) -> io::Result<File> {
    let dir = directory(
        root,
        path.parent()
            .ok_or_else(|| io::Error::other("成品路径无效"))?,
    )?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = dir
        .open_with(
            path.file_name()
                .ok_or_else(|| io::Error::other("成品文件名无效"))?,
            &options,
        )?
        .into_std();
    if !file.metadata()?.is_file() || identify(&file)?.links != 1 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "成品文件类型不支持",
        ));
    }
    Ok(file)
}

fn modified(root: &Dir, path: &Path) -> io::Result<Option<u64>> {
    match open_file(root, path) {
        Ok(file) => Ok(Some(
            file.metadata()?
                .modified()?
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn read_limited(file: File, limit: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::Error::other("记录文件过大"));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn history_reads_existing_project_content_and_visual_groups() {
        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
        let data = crate::profile::safe_subdir(&root, "appData").unwrap();
        let workspace = Workspace::new(data, projects);
        let created = workspace.create_project(&json!({"name":"课堂"})).unwrap();
        let project = &created["project"];
        let id = project["id"].as_str().unwrap();
        let path = Path::new(project["path"].as_str().unwrap());
        let content_id = "72ebf703-6106-4e2d-bf54-d79421bd0f9e";
        let visual_id = "visual:tuyan-cover::1700000000001";
        fs::write(path.join("content/normalized.md"), "导入正文").unwrap();
        fs::create_dir(path.join("content/items")).unwrap();
        fs::write(
            path.join(format!("content/items/{content_id}.md")),
            "第 1 讲",
        )
        .unwrap();
        fs::write(path.join(format!("content/items/{content_id}.json")),
            json!({"id":content_id,"title":"课堂笔记","createdAt":1700000000000_u64,"status":"confirmed"}).to_string()).unwrap();
        fs::write(
            path.join("content/status.json"),
            json!({visual_id:"confirmed"}).to_string(),
        )
        .unwrap();
        let name = "tuyan-cover-1700000000001-0.png";
        let cover = image::RgbImage::new(1, 1);
        fs::create_dir(path.join("visuals")).unwrap();
        cover.save(path.join("visuals").join(name)).unwrap();
        cover
            .save(path.join("visuals/tuyan-cover-1700000000001-1.png"))
            .unwrap();
        fs::create_dir_all(path.join("text-tools/format")).unwrap();
        fs::write(
            path.join("text-tools/format/课堂-1700000000002.md"),
            "整理稿",
        )
        .unwrap();
        let summary = list(&workspace).unwrap();
        let records = summary["items"].as_array().unwrap();
        assert_eq!(records.len(), 4);
        let visual = records.iter().find(|item| item["id"] == visual_id).unwrap();
        assert_eq!(visual["status"], "confirmed");
        assert_eq!(visual["files"].as_array().unwrap().len(), 2);
        assert_eq!(
            detail(&workspace, id, content_id).unwrap()["text"],
            "第 1 讲"
        );
        let (mut file, mime) = super::file(&workspace, id, visual_id, name).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert_eq!(mime, Some("image/png"));
        assert_eq!(bytes, fs::read(path.join("visuals").join(name)).unwrap());
        assert!(super::file(&workspace, id, visual_id, "../content/status.json").is_err());
        let written = save_reply(
            &workspace,
            Some(id),
            "fixture-thread",
            "fixture-turn",
            "fixture-message",
            "# 新成品\n\n完整正文",
        )
        .unwrap();
        let written_id = written["item"]["id"].as_str().unwrap();
        let md = path.join(format!("content/items/{written_id}.md"));
        let meta = path.join(format!("content/items/{written_id}.json"));
        assert_eq!(fs::read_to_string(&md).unwrap(), "# 新成品\n\n完整正文");
        let original: Value = serde_json::from_slice(&fs::read(&meta).unwrap()).unwrap();
        assert_eq!(original["source"]["itemId"], "fixture-message");
        assert_eq!(
            confirm(&workspace, id, written_id).unwrap()["item"]["status"],
            "confirmed"
        );
        assert_eq!(
            save_reply(
                &workspace,
                Some(id),
                "fixture-thread",
                "fixture-turn",
                "fixture-message",
                "改后的回复"
            )
            .unwrap()["item"]["id"],
            written_id
        );
        assert_eq!(fs::read_to_string(&md).unwrap(), "# 新成品\n\n完整正文");
        assert_eq!(
            confirm(&workspace, id, "normalized").unwrap()["item"]["status"],
            "confirmed"
        );
        let states: Value =
            serde_json::from_slice(&fs::read(path.join("content/status.json")).unwrap()).unwrap();
        assert_eq!(states[visual_id], "confirmed");
        assert_eq!(states["normalized"], "confirmed");
    }
}
