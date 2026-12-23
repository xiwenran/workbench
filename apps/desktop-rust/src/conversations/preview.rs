use super::index::links;
use crate::backend::Engine;
use crate::file_identity::{identify, matches_directory, open_read_only};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::error::Error;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex},
};

const MAX_SELECTIONS: usize = 512;
const MAX_GALLERY_IMAGES: usize = 100;
const MAX_DIRECTORY_ITEMS: usize = 100;
const MAX_GALLERY_ENTRIES: usize = 2048;

#[derive(Clone)]
pub struct SelectedImages {
    path: PathBuf,
    grants: Arc<Mutex<Option<VecDeque<SelectedImage>>>>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct SelectedImage {
    token: String,
    thread: String,
    path: PathBuf,
    identity: crate::file_identity::Identity,
    digest: [u8; 32],
}

impl SelectedImages {
    pub fn open(app_data: &Path) -> Self {
        Self {
            path: app_data.join("conversation-image-selections.json"),
            grants: Arc::new(Mutex::new(None)),
        }
    }

    fn load(&self, grants: &mut Option<VecDeque<SelectedImage>>) -> Result<(), Box<dyn Error>> {
        if grants.is_some() {
            return Ok(());
        }
        match std::fs::symlink_metadata(&self.path) {
            Ok(metadata) if metadata.is_file() && dunce::canonicalize(&self.path)? == self.path => {
                let file = open_read_only(&self.path)?;
                let mut bytes = Vec::new();
                file.take(32 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
                if bytes.len() > 32 * 1024 * 1024 {
                    return Err("图片选择记录过大".into());
                }
                let entries: VecDeque<SelectedImage> = serde_json::from_slice(&bytes)?;
                if entries.len() > MAX_SELECTIONS {
                    return Err("图片选择记录数超出预期".into());
                }
                *grants = Some(entries);
            }
            Ok(_) => return Err("图片选择记录路径无效".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                *grants = Some(VecDeque::new())
            }
            Err(error) => return Err(error.into()),
        }
        Ok(())
    }

    pub fn issue(&self, thread: &str, path: &Path) -> Result<uuid::Uuid, Box<dyn Error>> {
        if !super::is_thread_id(thread) {
            return Err("附件会话编号无效".into());
        }
        self.issue_selection(thread, path)
    }

    pub(crate) fn issue_for_composer(&self, thread: &str, draft_owner: Option<&str>, path: &Path) -> Result<uuid::Uuid, Box<dyn Error>> {
        if thread.is_empty() { self.issue_selection(&Self::draft_scope(draft_owner.unwrap_or_default())?, path) }
        else { self.issue(thread, path) }
    }

    fn draft_scope(owner: &str) -> Result<String, Box<dyn Error>> {
        if !owner.starts_with("new:") || owner.len() > 4096 || owner.chars().any(char::is_control) {
            return Err("草稿归属无效".into());
        }
        Ok(format!("draft:{:x}", Sha256::digest(owner.as_bytes())))
    }

    fn issue_selection(&self, thread: &str, path: &Path) -> Result<uuid::Uuid, Box<dyn Error>> {
        if !path.is_absolute()
            || path.to_str().is_none_or(denied)
            || dunce::canonicalize(path)? != path
        {
            return Err("图片路径不可预览".into());
        }
        let identity = identify(&open_read_only(path)?)?;
        let preview = read_selected_image(path, &identity)?;
        let Preview::Image { bytes, .. } = preview else {
            return Err("所选文件不是图片".into());
        };
        let token = uuid::Uuid::new_v4();
        let grant = SelectedImage {
            token: token.to_string(),
            thread: thread.to_owned(),
            path: path.to_owned(),
            identity,
            digest: Sha256::digest(bytes).into(),
        };
        Ok(uuid::Uuid::parse_str(&self.save_grant(grant, None)?)?)
    }

    fn save_grant(&self, mut grant: SelectedImage, moved: Option<(&str, &str)>) -> Result<String, Box<dyn Error>> {
        let mut slot = self.grants.lock().map_err(|_| "附件预览状态不可用")?;
        self.load(&mut slot)?;
        let mut next = slot.as_ref().expect("loaded image selections").clone();
        if let Some((scope, token)) = moved {
            if !next.iter().any(|old| old.thread == scope && old.token == token && old.path == grant.path) {
                return Err("草稿图片选择已经撤销".into());
            }
        }
        if grant.thread.starts_with("draft:") {
            if let Some(previous) = next.iter().find(|old| old.thread == grant.thread && old.path == grant.path) {
                grant.token = previous.token.clone();
            }
        }
        next.retain(|old| (old.thread != grant.thread || old.path != grant.path)
            && !moved.is_some_and(|(scope, token)| old.thread == scope && old.token == token));
        if next.len() >= MAX_SELECTIONS {
            next.pop_front();
        }
        let token = grant.token.clone();
        next.push_back(grant);
        crate::workspace::write_json(&self.path, &json!(next))?;
        *slot = Some(next);
        Ok(token)
    }

    pub(crate) fn adopt_sent_draft_image(&self, thread: &str, owner: &str, token: &str, path: &Path) -> Result<(), Box<dyn Error>> {
        if !super::is_thread_id(thread) { return Err("附件会话编号无效".into()); }
        let scope = Self::draft_scope(owner)?;
        let token = uuid::Uuid::parse_str(token)?.to_string();
        if let Some(mut selected) = self.find(&scope, |grant| grant.path == path && grant.token == token)? {
            Self::read_grant(&selected)?;
            selected.thread = thread.to_owned();
            selected.token = uuid::Uuid::new_v4().to_string();
            self.save_grant(selected, Some((&scope, &token)))?;
        } else {
            return Err("未找到本次选择的草稿图片".into());
        }
        Ok(())
    }

    pub(crate) fn read_draft(&self, owner: &str, token: &str) -> Result<Preview, Box<dyn Error>> {
        self.read(&Self::draft_scope(owner)?, token)
    }

    pub(crate) fn discard_draft(&self, owner: &str, token: &str) -> Result<(), Box<dyn Error>> {
        let scope = Self::draft_scope(owner)?;
        let token = uuid::Uuid::parse_str(token)?.to_string();
        let mut slot = self.grants.lock().map_err(|_| "附件预览状态不可用")?;
        self.load(&mut slot)?;
        let mut next = slot.as_ref().expect("loaded image selections").clone();
        let count = next.len();
        next.retain(|grant| grant.thread != scope || grant.token != token);
        if count != next.len() {
            crate::workspace::write_json(&self.path, &json!(next))?;
            *slot = Some(next);
        }
        Ok(())
    }

    pub fn read(&self, thread: &str, token: &str) -> Result<Preview, Box<dyn Error>> {
        let token = uuid::Uuid::parse_str(token)?.to_string();
        let grant = self
            .find(thread, |grant| grant.token == token)?
            .ok_or("图片不属于当前会话或选择已失效")?;
        Self::read_grant(&grant)
    }

    pub fn read_path(&self, thread: &str, path: &str) -> Result<Option<Preview>, Box<dyn Error>> {
        self.find(thread, |grant| grant.path == Path::new(path))?
            .as_ref()
            .map(Self::read_grant)
            .transpose()
    }

    fn find(
        &self,
        thread: &str,
        selector: impl Fn(&SelectedImage) -> bool,
    ) -> Result<Option<SelectedImage>, Box<dyn Error>> {
        let mut slot = self.grants.lock().map_err(|_| "附件预览状态不可用")?;
        self.load(&mut slot)?;
        Ok(slot
            .as_ref()
            .expect("loaded image selections")
            .iter()
            .find(|grant| grant.thread == thread && selector(grant))
            .cloned())
    }

    fn read_grant(grant: &SelectedImage) -> Result<Preview, Box<dyn Error>> {
        let preview = read_selected_image(&grant.path, &grant.identity)?;
        let Preview::Image { ref bytes, .. } = preview else {
            return Err("所选文件不是图片".into());
        };
        let observed: [u8; 32] = Sha256::digest(bytes).into();
        if observed != grant.digest {
            return Err("图片内容已变化，请重新选择。".into());
        }
        Ok(preview)
    }
}

pub fn get_selected(
    engine: &Engine,
    images: &SelectedImages,
    thread: &str,
    token: &str,
) -> Result<Preview, Box<dyn Error>> {
    if !links(engine)?.contains_key(thread) {
        return Err("此会话没有可确认的项目目录。".into());
    }
    images.read(thread, token)
}

pub fn get_with_selection(
    engine: &Engine,
    images: &SelectedImages,
    thread: &str,
    path: &str,
) -> Result<Preview, Box<dyn Error>> {
    let scoped_error = match get(engine, thread, path) {
        Ok(preview) => return Ok(preview),
        Err(error) => error,
    };
    if !links(engine)?.contains_key(thread) {
        return Err(scoped_error);
    }
    images.read_path(thread, path)?.ok_or(scoped_error)
}

pub(super) fn read_selected_image(
    path: &Path,
    expected: &crate::file_identity::Identity,
) -> Result<Preview, Box<dyn Error>> {
    let input = path.to_str().ok_or("图片路径无效")?;
    if denied(input) {
        return Err("图片路径不可预览".into());
    }
    let parent = path.parent().and_then(Path::to_str).ok_or("图片目录无效")?;
    if dunce::canonicalize(path)? != path || &identify(&open_read_only(path)?)? != expected {
        return Err("图片位置或身份已变化，请重新选择。".into());
    }
    let preview = read(parent, input)?;
    if &identify(&open_read_only(path)?)? != expected {
        return Err("图片身份已变化，请重新选择。".into());
    }
    Ok(preview)
}

pub enum Preview {
    Image { mime: &'static str, bytes: Vec<u8> },
    Text(Value),
    Gallery(Value),
}

pub fn get(engine: &Engine, thread_id: &str, input: &str) -> Result<Preview, Box<dyn Error>> {
    let link = links(engine)?
        .remove(thread_id)
        .ok_or("此会话没有可确认的项目目录。")?;
    let cwd = link["cwd"].as_str().ok_or("此会话没有可确认的项目目录。")?;
    let root = dunce::canonicalize(cwd)?;
    if let Some(record) = super::index::read_thread_record(&engine.app_data, thread_id)? {
        let claimed_cwd = record["thread"]["cwd"]
            .as_str()
            .ok_or("会话目录归属不一致。")?;
        if record["thread"]["id"].as_str() != Some(thread_id)
            || dunce::canonicalize(claimed_cwd)? != root
        {
            return Err("会话目录归属不一致。".into());
        }
    }
    read_preview(cwd, input, true)
}

fn read(cwd: &str, input: &str) -> Result<Preview, Box<dyn Error>> {
    read_preview(cwd, input, false)
}

fn read_preview(cwd: &str, input: &str, allow_gallery: bool) -> Result<Preview, Box<dyn Error>> {
    if !Path::new(input).is_absolute()
        || input.encode_utf16().count() > 8192
        || input.chars().any(|value| (value as u32) < 32)
        || denied(input)
    {
        return Err("此文件路径不允许预览。".into());
    }
    let root = dunce::canonicalize(cwd)?;
    let actual = dunce::canonicalize(input)?;
    if actual == root || !actual.starts_with(&root) || actual.to_str().is_none_or(denied) {
        return Err("只能预览当前会话项目中的文件。".into());
    }
    let mut file = open_read_only(&actual)?;
    let metadata = file.metadata()?;
    let identity = identify(&file)?;
    if metadata.is_dir() && allow_gallery {
        let directory = Dir::from_std_file(file);
        let gallery = gallery(&directory, &actual, input)?;
        if dunce::canonicalize(input)? != actual || dunce::canonicalize(cwd)? != root
            || !matches_directory(&actual, &identity)
        {
            return Err("文件夹位置已变化，请重新选择。".into());
        }
        return Ok(Preview::Gallery(gallery));
    }
    if !metadata.is_file() || identity.links != 1 {
        return Err("只支持普通文件。".into());
    }
    let mut header = Vec::with_capacity(12);
    file.by_ref().take(12).read_to_end(&mut header)?;
    let mime = image_mime(&header);
    let limit = if mime.is_some() {
        50 * 1024 * 1024
    } else {
        512 * 1024
    };
    if metadata.len() > limit {
        return Err(if mime.is_some() {
            "图片超过 50 MB，请在本机查看。"
        } else {
            "文本超过 512 KB，请在本机编辑器中查看。"
        }
        .into());
    }
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(metadata.len() + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != metadata.len() {
        return Err("文件读取期间发生变化，请重试。".into());
    }
    if dunce::canonicalize(input)? != actual || dunce::canonicalize(cwd)? != root {
        return Err("文件位置已变化，请重新选择。".into());
    }
    let current = open_read_only(&actual)?;
    let current_metadata = current.metadata()?;
    if identify(&current)? != identity
        || metadata.modified()? != current_metadata.modified()?
        || metadata.len() != current_metadata.len()
    {
        return Err("文件读取期间发生变化，请重试。".into());
    }
    if let Some(mime) = mime {
        return Ok(Preview::Image { mime, bytes });
    }
    let text = std::str::from_utf8(&bytes)
        .ok()
        .filter(|value| !value.contains('\0'))
        .ok_or("此文件不是支持的图片或 UTF-8 文本。")?;
    let content = text.strip_prefix('\u{feff}').unwrap_or(text);
    let extension = Path::new(input)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    Ok(Preview::Text(
        json!({"path":input,"content":content,"language":extension,"truncated":false}),
    ))
}

fn gallery(directory: &Dir, actual: &Path, input: &str) -> Result<Value, Box<dyn Error>> {
    let mut images = Vec::new();
    let mut items = Vec::new();
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    for (index, entry) in directory.entries()?.enumerate() {
        if index >= MAX_GALLERY_ENTRIES {
            return Err("文件夹项目过多，暂无法预览。".into());
        }
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with('.') || name.chars().any(char::is_control) || denied(name) {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_symlink() || !(kind.is_dir() || kind.is_file()) {
            continue;
        }
        let path = actual.join(name);
        if path.to_str().is_none_or(|value| value.encode_utf16().count() > 8192)
            || dunce::canonicalize(&path).ok().as_deref() != Some(path.as_path())
        {
            continue;
        }
        items.push((!kind.is_dir(), name.to_owned()));
        if !kind.is_file() || !matches!(
                Path::new(name).extension().and_then(|value| value.to_str())
                    .map(str::to_ascii_lowercase).as_deref(),
                Some("png" | "jpg" | "jpeg" | "webp" | "gif")
            ) {
            continue;
        }
        let Ok(file) = directory.open_with(name, &options).map(cap_std::fs::File::into_std) else { continue };
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.len() > 50 * 1024 * 1024
            || identify(&file)?.links != 1
        {
            continue;
        }
        let mut header = Vec::with_capacity(12);
        file.take(12).read_to_end(&mut header)?;
        if image_mime(&header).is_some() {
            images.push((name.to_owned(), path));
        }
    }
    images.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    let total = images.len();
    let images: Vec<_> = images.into_iter().take(MAX_GALLERY_IMAGES)
        .map(|(name, path)| json!({"name":name,"path":path})).collect();
    items.sort_unstable();
    let item_total = items.len();
    let entries: Vec<_> = items.into_iter().take(MAX_DIRECTORY_ITEMS)
        .map(|(file, name)| json!({"name":name,"kind":if file {"file"} else {"directory"}})).collect();
    Ok(json!({"path":input,"images":images,"total":total,"entries":entries,"entryTotal":item_total}))
}

#[test]
fn directory_preview_lists_visible_folders_and_files_without_following_links() {
    let workspace = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(workspace.path()).unwrap();
    let folder = root.join("资料");
    std::fs::create_dir_all(folder.join("课件")).unwrap();
    std::fs::write(folder.join("核对说明.md"), "# 原始标题").unwrap();
    std::fs::write(folder.join("示例.pptx"), "教学资料样本").unwrap();
    std::fs::write(folder.join(".env.example"), "fixture").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&root, folder.join("目录快捷方式")).unwrap();
    let Preview::Gallery(data) = read_preview(root.to_str().unwrap(), folder.to_str().unwrap(), true).unwrap() else {
        panic!("文件夹应返回目录预览");
    };
    assert_eq!(data["entries"], json!([
        {"name":"课件","kind":"directory"},
        {"name":"核对说明.md","kind":"file"},
        {"name":"示例.pptx","kind":"file"}
    ]));
    assert_eq!(data["entryTotal"], 3);
    assert_eq!(data["images"], json!([]));
}

pub(super) fn denied(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".key")
        || lower.ends_with(".pem")
        || lower.split(['/', '\\']).any(|part| {
            if matches!(
                part,
                ".." | ".ssh" | ".git" | ".aws" | ".codex" | ".claude" | "auth.json"
            ) || part.starts_with(".env")
                || part.contains("credentials")
                || part.contains("secrets")
            {
                return true;
            }
            let stem = part.strip_suffix(".json").unwrap_or(part);
            [
                "", "access", "access_", "access-", "refresh", "refresh_", "refresh-",
            ]
            .iter()
            .any(|prefix| {
                stem.strip_prefix(prefix)
                    .is_some_and(|suffix| matches!(suffix, "token" | "tokens"))
            })
        })
}

pub(crate) fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[255, 216, 255]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}
