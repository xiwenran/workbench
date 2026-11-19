use super::{
    directory, directory_identity, drafts, file, read_bounded, registry, Reader, MAX_IMAGE,
    MAX_TEXT,
};
use crate::{
    file_identity::{identify, Identity},
    workspace::{history::ingest::project_directory, Workspace},
};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MAX_DIRECTORY_ENTRIES: usize = 2_000;
const PREVIEW_LIFETIME: Duration = Duration::from_secs(600);

#[derive(Default)]
pub(crate) struct Previews(HashMap<String, PreviewIdentity>);

struct PreviewIdentity {
    expires: Instant,
    expires_at: u64,
    id: uuid::Uuid,
    input: Value,
    hash: String,
}

struct CapturedAttachment {
    reader: Reader,
    destination: Dir,
    bytes: Vec<u8>,
    details: Value,
    key: String,
    page_id: Identity,
    page_parent: Identity,
}

#[path = "knowledge_attachment_commit.rs"]
mod commit;
pub(crate) use commit::reconcile;

pub(super) fn relative(path: &str, directory: bool) -> Result<&str, String> {
    if directory && path == "." {
        return Ok(path);
    }
    if path.is_empty() || path.len() > 4096 || !path.split('/').all(safe_name) {
        return Err("请选择项目内普通资料或已授权的附件目录".into());
    }
    Ok(path)
}

fn sensitive(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    name.starts_with('.')
        || ["credentials", "secrets", "password", "token", "config"]
            .iter()
            .any(|value| lower.contains(value))
        || matches!(
            lower.as_str(),
            "node_modules" | "agents.md" | "claude.md" | "skill.md"
        )
}

fn safe_name(name: &str) -> bool {
    super::safe_part(name)
        && !sensitive(name)
        && !name.ends_with(|ch: char| ch == '.' || ch.is_whitespace())
        && !name
            .chars()
            .any(|ch| ch.is_control() || "<>:\"|?*\\".contains(ch))
}

fn material(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, suffix)| {
        matches!(
            suffix.to_ascii_lowercase().as_str(),
            "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "pdf"
                | "docx"
                | "pptx"
                | "xlsx"
                | "txt"
                | "md"
        )
    })
}

fn entries(opened: &Dir, parent: &str, source: bool) -> Result<Vec<Value>, String> {
    let mut all = Vec::new();
    let scan = opened.entries().map_err(|_| "附件目录不可读取")?;
    for (index, entry) in scan.enumerate() {
        if index >= MAX_DIRECTORY_ENTRIES {
            return Err("当前目录文件过多，请选择更小的附件目录".into());
        }
        let entry = entry.map_err(|_| "附件目录不可读取")?;
        let kind = entry.file_type().map_err(|_| "附件类型不可读取")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !safe_name(&name) || !(kind.is_dir() || (source && kind.is_file() && material(&name))) {
            continue;
        }
        let path = if parent == "." {
            name.clone()
        } else {
            format!("{parent}/{name}")
        };
        // Open candidate directories through the same no-follow rule used by the next browse.
        if kind.is_dir() && directory(opened, &name).is_err() {
            continue;
        }
        all.push((
            name.clone(),
            json!({"name":name, "path":path,
            "type":if kind.is_dir() { "directory" } else { "file" }}),
        ));
    }
    all.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(all.into_iter().map(|(_, entry)| entry).collect())
}

pub(crate) fn browse(
    workspace: &Workspace,
    app_data: &Path,
    input: &Value,
) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.len() == 3) {
        return Err("附件目录参数无效".into());
    }
    let field = |name| {
        input[name]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or("附件目录参数不完整")
    };
    let id = field("projectId")?;
    let source = relative(field("sourceDirectory")?, true)?;
    let target = relative(field("directory")?, true)?;
    let active = registry(app_data)?;
    let library = active
        .libraries
        .iter()
        .find(|library| active.active.as_ref() == Some(&library.id))
        .ok_or("请先连接知识库")?;
    let reader = Reader::open(app_data, &library.id, &library.scope)?;
    let (project_path, project) = source_project(workspace, id)?;
    let opened_source = directory(&project, source).map_err(|_| "项目附件目录不可读取")?;
    let opened_target = reader
        .directory(target)
        .map_err(|_| "知识库目标目录未获授权或不可读取")?;
    let source_entries = entries(&opened_source, source, true)?;
    let target_entries = entries(&opened_target, target, false)?;
    let (current_path, current_project) = source_project(workspace, id)?;
    if project_path != current_path
        || !same_directory(&project, &current_project)
        || !directory(&current_project, source)
            .is_ok_and(|dir| same_directory(&dir, &opened_source))
        || !reader
            .directory(target)
            .is_ok_and(|dir| same_directory(&dir, &opened_target))
    {
        return Err("附件目录已变化，请重新选择".into());
    }
    reader.unchanged(app_data)?;
    if registry(app_data)?.active.as_deref() != Some(library.id.as_str()) {
        return Err("当前知识库已切换，请重新选择".into());
    }
    Ok(
        json!({"entries":source_entries,"directories":target_entries,
        "sourceDirectory":source,"directory":target,"allowedDirectories":library.allowed}),
    )
}

fn source_project(workspace: &Workspace, id: &str) -> Result<(PathBuf, Dir), String> {
    let (_, project_path, project) =
        project_directory(workspace, id).map_err(|_| "已登记的来源项目不可读取")?;
    if project_path.components().any(|component| {
        matches!(component, Component::Normal(name) if name.to_str().is_none_or(sensitive))
    }) {
        return Err("来源项目目录不可用于附件挑选".into());
    }
    Ok((project_path, project))
}

fn page_context(app_data: &Path, reader: &Reader, path: &str) -> Result<Value, String> {
    let state = drafts::legacy_state(&drafts::open_app(app_data)?, reader, path)?;
    Ok(context_from_state(reader, path, &state))
}

pub(super) fn context_from_state(reader: &Reader, path: &str, state: &Value) -> Value {
    if state.is_null() {
        json!({"documentId":drafts::document_key(reader,path),"libraryId":reader.library.id})
    } else {
        json!({"documentId":state["documentId"],"libraryId":state["libraryId"]})
    }
}

impl Previews {
    pub(crate) fn prepare(
        &mut self,
        workspace: &Workspace,
        app_data: &Path,
        input: &Value,
    ) -> Result<Value, String> {
        let CapturedAttachment { details, key, .. } = Self::capture(workspace, app_data, input)?;
        let now = Instant::now();
        self.0.retain(|_, preview| preview.expires > now);
        if !self.0.contains_key(&key) {
            if self.0.len() >= 32 {
                return Err("待确认附件过多，请稍后重新预览".into());
            }
            let expires = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "系统时间不可用")?
                + PREVIEW_LIFETIME;
            let id = uuid::Uuid::new_v4();
            let expires_at = expires.as_millis() as u64;
            let hash = digest(json!([key, id, expires_at]).to_string().as_bytes());
            self.0.insert(
                key.clone(),
                PreviewIdentity {
                    expires: now + PREVIEW_LIFETIME,
                    expires_at,
                    id,
                    input: input.clone(),
                    hash,
                },
            );
        }
        let identity = self.0.get(&key).ok_or("附件预览暂不可用")?;
        let mut preview = details;
        preview["previewId"] = json!(identity.id);
        preview["expiresAt"] = json!(identity.expires_at);
        preview["previewHash"] = json!(identity.hash);
        Ok(preview)
    }

    fn capture(
        workspace: &Workspace,
        app_data: &Path,
        input: &Value,
    ) -> Result<CapturedAttachment, String> {
        if !input.as_object().is_some_and(|fields| fields.len() == 7) {
            return Err("附件预览参数无效".into());
        }
        let field = |name| {
            input[name]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or("附件预览参数不完整")
        };
        let id = field("projectId")?;
        let source = relative(field("sourcePath")?, false)?;
        let target = relative(field("directory")?, true)?;
        let path = relative(field("pagePath")?, false)?;
        let expected = field("expectedPageSha256")?;
        if !material(source) || !path.to_ascii_lowercase().ends_with(".md") {
            return Err("请选择项目资料和目标 Markdown 知识页".into());
        }
        let active = registry(app_data)?;
        let library = active
            .libraries
            .iter()
            .find(|library| active.active.as_ref() == Some(&library.id))
            .ok_or("请先连接知识库")?;
        let reader = Reader::open(app_data, &library.id, &library.scope)?;
        let context = page_context(app_data, &reader, path)?;
        if context["documentId"] != field("expectedDocumentId")?
            || context["libraryId"] != field("expectedLibraryId")?
        {
            return Err("知识页归属已变化，请重新打开知识页".into());
        }
        let draft = drafts::load(app_data, &library.id, &library.scope, path)?;
        if draft["content"].is_string() {
            return Err("知识页有编辑草稿，请先处理草稿再添加附件".into());
        }
        let original = super::edit::page(&reader, path)?;
        let page_id = original.identity;
        let page_parent = original.parent_identity;
        if digest(original.text.as_bytes()) != expected {
            return Err("知识页已变化，请重新打开".into());
        }
        let original = original.text;

        let (project_path, project) = source_project(workspace, id)?;
        let (parent, name) = source.rsplit_once('/').unwrap_or((".", source));
        let source_parent = directory(&project, parent).map_err(|_| "项目附件目录不可读取")?;
        let source_file = file(&source_parent, name).map_err(|_| "项目附件不可安全读取")?;
        let source_id = identify(&source_file).map_err(|_| "项目附件身份不可读")?;
        let source_meta = source_file.metadata().map_err(|_| "项目附件不可读取")?;
        let modified = source_meta.modified().map_err(|_| "项目附件版本不可读取")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if source_meta.permissions().mode() & 0o111 != 0 {
                return Err("请选择普通资料或图片".into());
            }
        }
        let (limit, mime) = source_kind(name)?;
        let bytes = read_bounded(source_file, limit).map_err(|error| error.to_string())?;
        validate_material(name, &bytes, mime)?;
        let source_sha = digest(&bytes);
        let source_size = bytes.len();

        let destination = reader.directory(target).map_err(|_| "目标目录不可读取")?;
        match destination.symlink_metadata(name) {
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            Ok(_) => return Err("目标目录已有同名附件，请选择其他名称".into()),
            Err(_) => return Err("目标附件位置不可读取".into()),
        }
        let target_path = if target == "." {
            name.to_owned()
        } else {
            format!("{target}/{name}")
        };
        let reference = markdown_reference(path, &target_path, name, mime.is_some());
        let newline = if original.contains("\r\n") && !original.replace("\r\n", "").contains('\n') {
            "\r\n"
        } else {
            "\n"
        };
        let contents = format!("{original}{newline}{newline}{reference}{newline}");
        if contents.len() as u64 > MAX_TEXT {
            return Err("添加引用后正文超过 1 MiB".into());
        }

        let (current_path, current_project) = source_project(workspace, id)?;
        let current_parent =
            directory(&current_project, parent).map_err(|_| "项目附件目录已变化")?;
        let current_file = file(&current_parent, name).map_err(|_| "项目附件已变化")?;
        let current_page = super::edit::page(&reader, path)?;
        let current_destination = reader.directory(target).map_err(|_| "目标目录已变化")?;
        if project_path != current_path
            || !same_directory(&project, &current_project)
            || !same_directory(&source_parent, &current_parent)
            || identify(&current_file).ok().as_ref() != Some(&source_id)
            || !current_file.metadata().is_ok_and(|meta| {
                meta.len() == source_size as u64 && meta.modified().ok() == Some(modified)
            })
            || !same_directory(&destination, &current_destination)
            || current_page.identity != page_id
            || (
                current_page.parent_identity.device,
                current_page.parent_identity.inode,
            ) != (page_parent.device, page_parent.inode)
            || digest(current_page.text.as_bytes()) != expected
        {
            return Err("附件、目标目录或知识页已变化，请重新选择".into());
        }
        if !current_destination
            .symlink_metadata(name)
            .is_err_and(|error| error.kind() == ErrorKind::NotFound)
            || page_context(app_data, &reader, path)? != context
            || drafts::load(app_data, &library.id, &library.scope, path)?["version"]
                != draft["version"]
        {
            return Err("目标附件位置或知识页已变化，请重新预览".into());
        }
        reader.unchanged(app_data)?;
        if registry(app_data)?.active.as_deref() != Some(library.id.as_str()) {
            return Err("当前知识库已切换，请重新选择".into());
        }
        let details = json!({"libraryRoot":library.root,"projectName":project_path.file_name().and_then(|name|name.to_str()),
            "projectId":id,"sourcePath":source,"sourceSha256":source_sha,"bytes":source_size,
            "targetPath":target_path,"pagePath":path,"pageSha256":expected,"reference":reference,"content":contents});
        let bindings = json!([
            input,
            details,
            library.scope,
            source_id,
            page_id,
            page_parent,
            directory_identity(&project).map_err(|_| "项目身份不可读")?,
            directory_identity(&source_parent).map_err(|_| "项目附件目录身份不可读")?,
            directory_identity(&destination).map_err(|_| "目标目录身份不可读")?
        ]);
        Ok(CapturedAttachment {
            reader,
            destination,
            bytes,
            details,
            key: digest(bindings.to_string().as_bytes()),
            page_id,
            page_parent,
        })
    }
}

fn source_kind(name: &str) -> Result<(u64, Option<&'static str>), String> {
    let extension = name
        .rsplit_once('.')
        .ok_or("附件格式无效")?
        .1
        .to_ascii_lowercase();
    Ok(match extension.as_str() {
        "png" => (MAX_IMAGE, Some("image/png")),
        "jpg" | "jpeg" => (MAX_IMAGE, Some("image/jpeg")),
        "gif" => (MAX_IMAGE, Some("image/gif")),
        "webp" => (MAX_IMAGE, Some("image/webp")),
        "md" => (MAX_TEXT, None),
        _ => (32 * 1024 * 1024, None),
    })
}

fn validate_material(name: &str, bytes: &[u8], mime: Option<&str>) -> Result<(), String> {
    if bytes.split(|&byte| byte == b'\n').any(|line| {
        const MARKER: &[u8] = b"-----BEGIN ";
        const SSH: &[u8] = b"-----BEGIN OPENSSH";
        const KEY: &[u8] = b"PRIVATE KEY";
        line.windows(SSH.len()).any(|segment| segment == SSH)
            || line
                .windows(MARKER.len())
                .position(|segment| segment == MARKER)
                .is_some_and(|start| {
                    line[start + MARKER.len()..]
                        .windows(KEY.len())
                        .any(|segment| segment == KEY)
                })
    }) {
        return Err("请选择普通资料或图片".into());
    }
    let extension = name
        .rsplit_once('.')
        .ok_or("附件格式无效")?
        .1
        .to_ascii_lowercase();
    let valid = match mime {
        Some(mime) => crate::conversations::preview::image_mime(bytes) == Some(mime),
        None => match extension.as_str() {
            "pdf" => bytes.starts_with(b"%PDF-"),
            "docx" | "pptx" | "xlsx" => bytes.starts_with(b"PK\x03\x04"),
            "md" | "txt" => {
                std::str::from_utf8(bytes).is_ok()
                    && !bytes.contains(&0)
                    && ![b"#!".as_slice(), b"MZ", b"\x7fELF"]
                        .iter()
                        .any(|prefix| bytes.starts_with(prefix))
            }
            _ => false,
        },
    };
    if !valid {
        return Err("附件内容与格式不匹配".into());
    }
    Ok(())
}

fn markdown_reference(page: &str, target: &str, label: &str, image: bool) -> String {
    const SEGMENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    let parent: Vec<_> = page
        .rsplit_once('/')
        .map(|(parent, _)| parent.split('/').collect())
        .unwrap_or_default();
    let target: Vec<_> = target.split('/').collect();
    let common = parent
        .iter()
        .zip(&target)
        .take_while(|(left, right)| left == right)
        .count();
    let link = std::iter::repeat_n("..".to_owned(), parent.len() - common)
        .chain(
            target[common..]
                .iter()
                .map(|part| percent_encoding::utf8_percent_encode(part, SEGMENT).to_string()),
        )
        .collect::<Vec<_>>()
        .join("/");
    let label = label.replace('[', "\\[").replace(']', "\\]");
    format!("{}[{label}]({link})", if image { "!" } else { "" })
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn same_directory(left: &Dir, right: &Dir) -> bool {
    matches!((directory_identity(left), directory_identity(right)), (Ok(left), Ok(right))
        if (left.device, left.inode) == (right.device, right.inode))
}
