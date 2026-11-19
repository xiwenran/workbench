use crate::file_identity::{identify, Identity};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

const MAX_MEDIA_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone)]
pub(in crate::backend::publishing) struct ScanMedia {
    pub(in crate::backend::publishing) name: String,
    pub(in crate::backend::publishing) size: u64,
    relative: PathBuf,
    identity: Identity,
    modified: SystemTime,
    digest: [u8; 32],
    mime: &'static str,
}

impl ScanMedia {
    pub(super) fn mime(&self) -> Option<&'static str> {
        Some(self.mime)
    }

    pub(super) fn declared_upload(
        &self,
        files: &std::collections::HashMap<PathBuf, (usize, &str)>,
    ) -> bool {
        files.get(&self.relative).is_some_and(|(size, digest)| {
            let hex = b"0123456789abcdef";
            *size as u64 == self.size
                && digest.len() == 64
                && digest
                    .as_bytes()
                    .chunks_exact(2)
                    .zip(self.digest)
                    .all(|(text, byte)| {
                        text == [hex[(byte >> 4) as usize], hex[(byte & 15) as usize]]
                    })
        })
    }

    fn image(&self) -> bool {
        self.mime.starts_with("image/")
    }

    pub(super) fn open(&self, root: &Dir) -> Result<File, String> {
        let file = self.checked_file(root)?;
        let mut snapshot = tempfile::tempfile().map_err(|_| "无法暂存本次素材预览")?;
        if digest(file, self.size, Some(&mut snapshot))? != self.digest {
            return Err("素材自扫描后已变化，请重新扫描".into());
        }
        snapshot
            .seek(SeekFrom::Start(0))
            .map_err(|_| "暂存素材预览不可读取")?;
        Ok(snapshot)
    }

    fn checked_file(&self, root: &Dir) -> Result<File, String> {
        let (file, identity, size, modified) = open_relative(root, &self.relative)?;
        if self.identity != identity || self.size != size || self.modified != modified {
            return Err("素材自扫描后已变化，请重新扫描".into());
        }
        Ok(file)
    }

    pub(super) fn verify(&self, root: &Dir) -> Result<(), String> {
        if self.size == 0 || digest(self.checked_file(root)?, self.size, None)? != self.digest {
            return Err("素材为空或自扫描后已变化，请重新扫描".into());
        }
        Ok(())
    }

    pub(super) fn import_proof(&self) -> Value {
        json!({"name":self.name,"relativePath":self.relative,"size":self.size,
            "digest":self.sha256()})
    }

    pub(in crate::backend::publishing) fn sha256(&self) -> String {
        self.digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn read(
        root: &Dir,
        name: String,
        relative: PathBuf,
        mime: &'static str,
    ) -> Result<Self, String> {
        let (file, identity, size, modified) = open_relative(root, &relative)?;
        let digest = digest(file, size, None)?;
        Ok(Self {
            name,
            size,
            relative,
            identity,
            modified,
            digest,
            mime,
        })
    }

    fn response(
        &self,
        project: &str,
        source: &str,
        batch: &str,
        note: &str,
        index: usize,
    ) -> Result<Value, String> {
        let mut uri = tauri::Url::parse("http://127.0.0.1/api/zhifa/media")
            .map_err(|_| "素材预览地址无法生成")?;
        uri.query_pairs_mut()
            .append_pair("projectId", project)
            .append_pair("sourceId", source)
            .append_pair("scanId", batch)
            .append_pair("noteKey", note)
            .append_pair("kind", if self.image() { "image" } else { "video" })
            .append_pair("index", &index.to_string());
        let url = format!("{}?{}", uri.path(), uri.query().unwrap_or_default());
        Ok(json!({"name":self.name,"size":self.size,"url":url,"imageIndex":index}))
    }
}

fn digest(file: File, size: u64, mut snapshot: Option<&mut File>) -> Result<[u8; 32], String> {
    if size > MAX_MEDIA_BYTES {
        return Err("单个素材超过 512 MiB，请分批或调整素材".into());
    }
    let mut input = file.take(size + 1);
    let mut buffer = [0u8; 64 * 1024];
    let mut hash = Sha256::new();
    loop {
        let count = input.read(&mut buffer).map_err(|_| "素材内容无法读取")?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
        if let Some(output) = snapshot.as_deref_mut() {
            output
                .write_all(&buffer[..count])
                .map_err(|_| "素材预览暂存失败")?;
        }
    }
    if input.limit() != 1 {
        return Err("素材在读取期间已变化，请重新扫描".into());
    }
    Ok(hash.finalize().into())
}

fn open_relative(root: &Dir, relative: &Path) -> Result<(File, Identity, u64, SystemTime), String> {
    let parent = relative.parent().ok_or("素材路径无效")?;
    let directory = parent.iter().try_fold(
        root.try_clone().map_err(|_| "素材目录不可读取")?,
        |open, part| {
            open.open_dir_nofollow(part)
                .map_err(|_| "素材目录已变化，请重新扫描")
        },
    )?;
    let leaf = relative.file_name().ok_or("素材名称无效")?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = directory
        .open_with(leaf, &options)
        .map_err(|_| "素材文件已变化，请重新扫描")?
        .into_std();
    let metadata = file.metadata().map_err(|_| "素材文件不可读取")?;
    let identity = identify(&file).map_err(|_| "素材文件身份不可核对")?;
    let modified = metadata.modified().map_err(|_| "素材文件时间不可读取")?;
    if !metadata.is_file() || identity.links != 1 {
        return Err("素材必须是目录内独立的普通文件".into());
    }
    Ok((file, identity, metadata.len(), modified))
}

struct Directory {
    name: String,
    items: Vec<Item>,
}

enum Item {
    Directory(Directory),
    Media(ScanMedia),
    ArchivedMedia(String),
}

impl Item {
    fn name(&self) -> &str {
        match self {
            Self::Directory(entry) => &entry.name,
            Self::Media(entry) => &entry.name,
            Self::ArchivedMedia(name) => name,
        }
    }
}

impl Directory {
    fn folders(&self) -> impl Iterator<Item = &Directory> {
        self.items.iter().filter_map(|item| match item {
            Item::Directory(dir) => Some(dir),
            Item::Media(_) | Item::ArchivedMedia(_) => None,
        })
    }

    fn media(&self) -> impl Iterator<Item = &ScanMedia> {
        self.items.iter().filter_map(|item| match item {
            Item::Media(media) => Some(media),
            Item::Directory(_) | Item::ArchivedMedia(_) => None,
        })
    }

    fn layout_media(&self) -> impl Iterator<Item = &str> {
        self.items.iter().filter_map(|item| match item {
            Item::Media(file) => Some(file.name.as_str()),
            Item::ArchivedMedia(name) => Some(name.as_str()),
            Item::Directory(_) => None,
        })
    }

    fn within_note(&self) -> bool {
        self.layout_media().next().is_some()
            || self
                .folders()
                .any(|dir| dir.layout_media().next().is_some())
    }

    fn has_live_media(&self) -> bool {
        self.media().next().is_some() || self.folders().any(|dir| dir.media().next().is_some())
    }

    fn collect(&self, nested: bool) -> Vec<ScanMedia> {
        let mut data = Vec::new();
        for item in &self.items {
            match item {
                Item::Media(media) => data.push(media.clone()),
                Item::Directory(dir) if nested => data.extend(dir.media().cloned()),
                Item::Directory(_) | Item::ArchivedMedia(_) => (),
            }
        }
        data
    }

    fn remember_archived(&mut self, parts: &[&str]) {
        let Some((name, rest)) = parts.split_first() else {
            return;
        };
        let index = self.items.iter().position(|item| item.name() == *name);
        if rest.is_empty() {
            if index.is_none() {
                self.items.push(Item::ArchivedMedia((*name).into()));
            }
        } else {
            let index = index.unwrap_or_else(|| {
                self.items.push(Item::Directory(Directory {
                    name: (*name).into(),
                    items: Vec::new(),
                }));
                self.items.len() - 1
            });
            if let Item::Directory(folder) = &mut self.items[index] {
                folder.remember_archived(rest);
            }
        }
    }
}

pub(super) struct Group {
    pub(super) topic: String,
    pub(super) notes: Vec<Note>,
}

pub(super) struct Note {
    pub(super) key: String,
    pub(super) folder: String,
    pub(super) images: Vec<ScanMedia>,
    pub(super) videos: Vec<ScanMedia>,
    warnings: Vec<String>,
}

impl Group {
    pub(super) fn response(
        &self,
        project: &str,
        source: &str,
        batch: &str,
    ) -> Result<Value, String> {
        let mut notes = Vec::new();
        for note in &self.notes {
            let id = format!("{source}/{}", note.key);
            let media = |files: &[ScanMedia]| {
                files
                    .iter()
                    .enumerate()
                    .map(|(i, file)| file.response(project, source, batch, &id, i))
                    .collect::<Result<Vec<_>, _>>()
            };
            notes.push(
                json!({"sourceId":source,"scanId":batch,"noteKey":id,"topic":self.topic,"folderName":note.folder,
                "images":media(&note.images)?,"videos":media(&note.videos)?,
                "imageCount":note.images.len(),"videoCount":note.videos.len(),
                "hasVideo":!note.videos.is_empty(),"warnings":note.warnings}),
            );
        }
        Ok(json!({"sourceId":source,"topic":self.topic,"notes":notes}))
    }
}

pub(super) fn media_type(name: &str) -> Option<&'static str> {
    Some(
        match Path::new(name)
            .extension()?
            .to_str()?
            .to_ascii_lowercase()
            .as_str()
        {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "mp4" => "video/mp4",
            "mov" => "video/quicktime",
            "avi" => "video/x-msvideo",
            "mkv" => "video/x-matroska",
            _ => return None,
        },
    )
}

fn read_directory(
    root: &Dir,
    dir: &Dir,
    name: String,
    location: &Path,
    depth: usize,
    remaining: &mut usize,
) -> Result<Directory, String> {
    let mut items = Vec::new();
    for entry in dir.entries().map_err(|_| "素材目录不可读取")? {
        *remaining = remaining
            .checked_sub(1)
            .ok_or("素材目录项目过多，请分批扫描")?;
        let entry = entry.map_err(|_| "素材目录不可读取")?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "素材名称无法识别")?;
        if name.starts_with('.') || name.contains(['\\', '/']) || name.chars().any(char::is_control)
        {
            continue;
        }
        let kind = entry.file_type().map_err(|_| "素材目录在扫描期间变化")?;
        let path = location.join(&name);
        if kind.is_dir() && depth > 0 && name != super::upload::IMPORTS {
            let open = dir
                .open_dir_nofollow(&name)
                .map_err(|_| "素材子目录已变化，请重新扫描")?;
            items.push(Item::Directory(read_directory(
                root,
                &open,
                name,
                &path,
                depth - 1,
                remaining,
            )?));
        } else if kind.is_file() {
            if let Some(mime) = media_type(&name) {
                items.push(Item::Media(ScanMedia::read(root, name, path, mime)?));
            }
        }
    }
    items.sort_by(|a, b| entry_order(a.name(), b.name()));
    Ok(Directory { name, items })
}

fn rank(name: &str) -> Option<(u64, i64)> {
    let name = name.trim().replace('（', "(").replace('）', ")");
    if Path::new(&name)
        .extension()
        .and_then(|suffix| suffix.to_str())
        .is_some_and(|suffix| {
            !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
        })
    {
        return super::super::local::numeric_image_key(&format!("{name}.media"));
    }
    super::super::local::numeric_image_key(&name)
}

fn entry_order(left: &str, right: &str) -> Ordering {
    match (rank(left), rank(right)) {
        (Some(left), Some(right)) => left.cmp(&right),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => natural_order(left, right),
    }
}

fn natural_order(mut left: &str, mut right: &str) -> Ordering {
    while !left.is_empty() && !right.is_empty() {
        let left_len = left.bytes().take_while(u8::is_ascii_digit).count();
        let right_len = right.bytes().take_while(u8::is_ascii_digit).count();
        if left_len > 0 && right_len > 0 {
            let a = left[..left_len].trim_start_matches('0');
            let b = right[..right_len].trim_start_matches('0');
            let order = a.len().cmp(&b.len()).then_with(|| a.cmp(b));
            if order != Ordering::Equal {
                return order;
            }
            left = &left[left_len..];
            right = &right[right_len..];
        } else {
            let a = left.chars().next().unwrap();
            let b = right.chars().next().unwrap();
            let order = a.cmp(&b);
            if order != Ordering::Equal {
                return order;
            }
            left = &left[a.len_utf8()..];
            right = &right[b.len_utf8()..];
        }
    }
    left.len().cmp(&right.len())
}

fn cover(media: &ScanMedia) -> Option<u8> {
    cover_rank(&media.name)
}

fn cover_rank(name: &str) -> Option<u8> {
    if !media_type(name).is_some_and(|kind| kind.starts_with("image/")) {
        return None;
    }
    let stem = Path::new(name)
        .file_stem()?
        .to_str()?
        .trim()
        .to_lowercase()
        .replace('（', "(")
        .replace('）', ")");
    match stem.as_str() {
        "0" => Some(0),
        "cover" => Some(1),
        "封面" => Some(2),
        _ if rank(name).is_some_and(|(major, minor)| major == 0 && minor >= 0)
            && (stem.starts_with("0(") || stem.starts_with("0.")) =>
        {
            Some(3)
        }
        _ => None,
    }
}

fn note(
    folder: &Directory,
    key: String,
    nested: bool,
    prioritize: bool,
    covers: &[&ScanMedia],
) -> Note {
    let (mut images, videos): (Vec<_>, Vec<_>) = folder
        .collect(nested)
        .into_iter()
        .partition(ScanMedia::image);
    if prioritize {
        images.sort_by_key(|image| cover(image).unwrap_or(u8::MAX));
    }
    if let Some(shared) = covers
        .first()
        .filter(|_| images.iter().all(|image| cover(image).is_none()))
    {
        images.insert(0, (*shared).clone());
    }
    let warnings = if covers.len() > 1 {
        let names = covers
            .iter()
            .map(|file| file.name.as_str())
            .collect::<Vec<_>>()
            .join("、");
        vec![format!(
            "共享封面候选超过 1 个：{names}，已先使用 {}",
            covers[0].name
        )]
    } else {
        Vec::new()
    };
    Note {
        key,
        folder: folder.name.clone(),
        images,
        videos,
        warnings,
    }
}

fn grouped(root: &Directory) -> Result<Vec<Group>, String> {
    root.folders()
        .map(|group| {
            let folders: Vec<_> = group.folders().collect();
            let mut notes = Vec::new();
            if folders.is_empty() && group.media().next().is_some() {
                notes.push(note(
                    group,
                    format!("{0}/{0}", group.name),
                    false,
                    false,
                    &[],
                ));
            }
            for folder in folders {
                let children: Vec<_> = folder
                    .folders()
                    .filter(|child| child.within_note())
                    .collect();
                let mut covers: Vec<_> = folder
                    .media()
                    .filter(|media| cover(media).is_some())
                    .collect();
                covers.sort_by(|a, b| {
                    cover(a)
                        .cmp(&cover(b))
                        .then_with(|| entry_order(&a.name, &b.name))
                });
                if !children.is_empty() && folder.media().any(|media| cover(media).is_none()) {
                    return Err(format!(
                        "检测到混合素材结构：{}/{}，请明确每篇笔记的目录",
                        group.name, folder.name
                    ));
                }
                let is_topic = !children.is_empty()
                    && (folder.layout_media().any(|name| cover_rank(name).is_some())
                        || children.len() >= 2
                        || rank(&folder.name).is_none()
                            && children.iter().all(|child| rank(&child.name).is_some()));
                if is_topic {
                    notes.extend(
                        children
                            .into_iter()
                            .filter(|child| child.has_live_media())
                            .map(|child| {
                                note(
                                    child,
                                    format!("{}/{}/{}", group.name, folder.name, child.name),
                                    true,
                                    true,
                                    &covers,
                                )
                            }),
                    );
                } else {
                    notes.push(note(
                        folder,
                        format!("{}/{}", group.name, folder.name),
                        true,
                        true,
                        &[],
                    ));
                }
            }
            Ok(Group {
                topic: group.name.clone(),
                notes,
            })
        })
        .collect()
}

pub(super) fn scan(root: &Dir, label: &str, remaining: &mut usize) -> Result<Vec<Group>, String> {
    scan_with_layout(root, label, remaining, &[])
}

pub(super) fn scan_with_layout(
    root: &Dir,
    label: &str,
    remaining: &mut usize,
    archived: &[&str],
) -> Result<Vec<Group>, String> {
    let mut tree = read_directory(root, root, label.to_owned(), Path::new(""), 4, remaining)?;
    for path in archived {
        let parts: Vec<_> = path.split('/').collect();
        if parts.len() <= 5 {
            tree.remember_archived(&parts);
        }
    }
    let count = tree.folders().count();
    if count == 0 {
        return Ok(Vec::new());
    }
    let leaves = tree
        .folders()
        .filter(|dir| {
            dir.layout_media()
                .any(|name| media_type(name).is_some_and(|kind| kind.starts_with("image/")))
        })
        .count();
    let mut groups = if leaves * 5 >= count * 4 {
        let notes = tree
            .folders()
            .map(|dir| note(dir, format!("{label}/{}", dir.name), true, false, &[]))
            .collect();
        vec![Group {
            topic: label.into(),
            notes,
        }]
    } else {
        grouped(&tree)?
    };
    if !archived.is_empty() {
        for group in &mut groups {
            group
                .notes
                .retain(|note| !note.images.is_empty() || !note.videos.is_empty());
        }
        groups.retain(|group| !group.notes.is_empty());
    }
    Ok(groups)
}
