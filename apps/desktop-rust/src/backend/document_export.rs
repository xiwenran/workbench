use super::rongjing::{copy_export_image, export_directory_is_current, ExportImageProof};
use crate::file_identity::{identify, open_read_only, Identity};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[path = "document_export/conversion.rs"]
mod conversion;
#[path = "document_export/office_package.rs"]
mod office_package;
#[cfg(target_os = "macos")]
#[path = "document_export/macos.rs"]
mod platform;
pub(crate) use conversion::Converter;
#[cfg(windows)]
#[path = "document_export/windows.rs"]
mod platform;

const MAX_BYTES: u64 = 512 * 1024 * 1024;
pub(crate) const CANCELLED: &str = "已停止资料处理";

#[derive(Default)]
pub(crate) struct StopToken(AtomicU8);

impl StopToken {
    const RUNNING: u8 = 0;
    const STOPPED: u8 = 1;
    const COMMITTED: u8 = 2;

    pub(crate) fn request_stop(&self) -> bool {
        matches!(
            self.0.compare_exchange(
                Self::RUNNING,
                Self::STOPPED,
                Ordering::AcqRel,
                Ordering::Acquire
            ),
            Ok(_) | Err(Self::STOPPED)
        )
    }

    pub(crate) fn is_requested(&self) -> bool {
        self.0.load(Ordering::Acquire) == Self::STOPPED
    }

    pub(crate) fn commit(&self) -> Result<(), String> {
        self.0
            .compare_exchange(
                Self::RUNNING,
                Self::COMMITTED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .map(|_| ())
            .map_err(|_| CANCELLED.into())
    }
}

pub(crate) fn check_running(stop: &StopToken) -> Result<(), String> {
    if stop.is_requested() {
        return Err(CANCELLED.into());
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(crate) enum Format {
    Pdf,
    PowerPoint,
    Word,
}

impl Format {
    pub(crate) fn from_selection(value: &str) -> Result<Self, String> {
        match value {
            "pdf" => Ok(Self::Pdf),
            "ppt" => Ok(Self::PowerPoint),
            "word" => Ok(Self::Word),
            _ => Err("资料类型无效".into()),
        }
    }

    pub(crate) fn extensions(self) -> &'static [&'static str] {
        match self {
            Self::Pdf => &["pdf"],
            Self::PowerPoint => &["ppt", "pptx"],
            Self::Word => &["doc", "docx"],
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Export {
    directory: String,
    count: usize,
    documents: usize,
    failures: Vec<ExportFailure>,
    cancelled: bool,
    #[serde(skip)]
    pub(crate) pages: Vec<ExportedPage>,
}

pub(crate) struct ExportedPage {
    pub(crate) source_index: usize,
    pub(crate) relative: PathBuf,
    pub(super) proof: ExportImageProof,
}

impl Export {
    pub(crate) fn stopped() -> Self {
        Self {
            directory: String::new(),
            count: 0,
            documents: 0,
            failures: Vec::new(),
            cancelled: true,
            pages: Vec::new(),
        }
    }

    pub(crate) fn directory(&self) -> &Path {
        Path::new(&self.directory)
    }
    pub(crate) fn has_failures(&self) -> bool {
        !self.failures.is_empty()
    }
}

#[derive(Serialize)]
struct ExportFailure {
    name: String,
    reason: String,
}

pub(crate) fn folder_documents(
    folder: &Path,
    format: Format,
) -> Result<Vec<SelectedDocument>, String> {
    let path = dunce::canonicalize(folder).map_err(|_| "资料目录不可读取")?;
    let dir = Dir::open_ambient_dir(&path, ambient_authority()).map_err(|_| "资料目录不可读取")?;
    let root = Arc::new(SelectedFolder {
        identity: identity(&dir)?,
        path,
        dir,
    });
    let mut documents = Vec::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(relative) = pending.pop() {
        let directory = root
            .directory(&relative)
            .map_err(|_| "资料目录无法读取或已变化")?;
        for entry in directory.entries().map_err(|_| "资料目录不可读取")? {
            let entry = entry.map_err(|_| "资料目录不可读取")?;
            let name = entry.file_name();
            let displayed = name.to_string_lossy();
            if displayed.starts_with('.') || displayed.starts_with("~$") {
                continue;
            }
            let kind = entry.file_type().map_err(|_| "资料类型不可读取")?;
            let item = relative.join(&name);
            if kind.is_dir() {
                pending.push(item);
            } else if kind.is_file() && extension(&item, format).is_ok() {
                let path = root.path.join(item);
                let file = folder_file(&directory, &name).map_err(|_| "无法打开所选资料")?;
                documents.push(SelectedDocument::capture(
                    path,
                    file,
                    Some(Arc::clone(&root)),
                )?);
            }
        }
    }
    if !root.is_current() {
        return Err("资料目录已变化，请重新选择".into());
    }
    documents
        .sort_by_cached_key(|document| (document_order(&document.path), document.path.clone()));
    Ok(documents)
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum PathPart {
    Number(usize, String),
    Text(String),
}

fn document_order(path: &Path) -> Vec<PathPart> {
    let name = path.to_string_lossy().to_lowercase();
    name.as_bytes()
        .chunk_by(|a, b| a.is_ascii_digit() == b.is_ascii_digit())
        .map(|part| {
            let text = String::from_utf8_lossy(part);
            if part[0].is_ascii_digit() {
                let digits = text.trim_start_matches('0');
                PathPart::Number(digits.len(), digits.to_owned())
            } else {
                PathPart::Text(text.into_owned())
            }
        })
        .collect()
}

struct SelectedFolder {
    path: PathBuf,
    dir: Dir,
    identity: Identity,
}

impl SelectedFolder {
    fn is_current(&self) -> bool {
        export_directory_is_current(&self.path, &self.identity)
    }

    fn directory(&self, relative: &Path) -> io::Result<Dir> {
        if !self.is_current() {
            return Err(io::Error::other("资料目录已变化"));
        }
        let mut directory = self.dir.try_clone()?;
        for component in relative.components() {
            let std::path::Component::Normal(name) = component else {
                return Err(io::Error::other("资料子目录无效"));
            };
            directory = directory.open_dir_nofollow(name)?;
        }
        Ok(directory)
    }

    fn file(&self, path: &Path) -> io::Result<File> {
        let relative = path.strip_prefix(&self.path).map_err(io::Error::other)?;
        let (Some(parent), Some(name)) = (relative.parent(), relative.file_name()) else {
            return Err(io::Error::other("资料文件名无效"));
        };
        folder_file(&self.directory(parent)?, name)
    }
}

fn folder_file(directory: &Dir, name: &OsStr) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    directory
        .open_with(name, &options)
        .map(|file| file.into_std())
}

enum SelectedAccess {
    File(File),
    Folder(Arc<SelectedFolder>),
}

pub(crate) struct SelectedDocument {
    path: PathBuf,
    original_name: Option<String>,
    access: SelectedAccess,
    metadata: Metadata,
    identity: Identity,
    expected_snapshot: Option<DocumentSnapshot>,
    #[cfg(target_os = "macos")]
    unknown_download_origin: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct DocumentSnapshot {
    pub(crate) bytes: u64,
    digest: [u8; 32],
    #[cfg(target_os = "macos")]
    quarantine: Option<Vec<u8>>,
}

impl DocumentSnapshot {
    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn quarantine_marker(&self) -> Option<&[u8]> {
        self.quarantine.as_deref()
    }

    pub(crate) fn digest_hex(&self) -> String {
        format!("{:x}", sha2::digest::Output::<Sha256>::from(self.digest))
    }
    pub(crate) fn inspect(file: &mut File, format: Format) -> Result<Self, String> {
        let size = file.metadata().map_err(|_| "资料大小不可核对")?.len();
        if !(1..=MAX_BYTES).contains(&size) {
            return Err("资料应为 512 MiB 以内的非空文件".into());
        }
        #[cfg(target_os = "macos")]
        let quarantine = if matches!(format, Format::Pdf) {
            None
        } else {
            platform::quarantine(file)?
        };
        file.rewind().map_err(|_| "资料内容无法读取")?;
        let (bytes, digest) = copy_with_digest((&mut *file).take(MAX_BYTES + 1), io::sink())
            .map_err(|_| "资料内容无法核对")?;
        if bytes != size {
            return Err("资料大小已变化".into());
        }
        #[cfg(target_os = "macos")]
        if !matches!(format, Format::Pdf) && platform::quarantine(file)? != quarantine {
            return Err("资料的 macOS 下载来源标记已变化".into());
        }
        #[cfg(not(target_os = "macos"))]
        let _ = format;
        file.rewind().map_err(|_| "资料内容无法读取")?;
        Ok(Self {
            bytes,
            digest,
            #[cfg(target_os = "macos")]
            quarantine,
        })
    }
}

pub(super) fn copy_with_digest(
    mut source: impl Read,
    mut target: impl Write,
) -> io::Result<(u64, [u8; 32])> {
    let mut buffer = [0; 32 * 1024];
    let mut digest = Sha256::new();
    let mut copied = 0;
    loop {
        let count = source.read(&mut buffer)?;
        if count == 0 {
            return Ok((copied, digest.finalize().into()));
        }
        target.write_all(&buffer[..count])?;
        digest.update(&buffer[..count]);
        copied += count as u64;
    }
}

pub(crate) fn select_documents(
    paths: Vec<PathBuf>,
    format: Format,
) -> Result<Vec<SelectedDocument>, String> {
    paths
        .into_iter()
        .map(|path| {
            extension(&path, format)?;
            let file = open_read_only(&path).map_err(|_| "无法打开所选资料")?;
            SelectedDocument::capture(path, file, None)
        })
        .collect()
}

impl SelectedDocument {
    pub(crate) fn from_opened(
        path: PathBuf,
        format: Format,
        file: File,
        expected: DocumentSnapshot,
    ) -> Result<Self, String> {
        extension(&path, format)?;
        let mut selected = Self::capture(path, file, None)?;
        selected.expected_snapshot = Some(expected);
        Ok(selected)
    }

    pub(crate) fn keep_name(mut self, name: String) -> Self {
        self.original_name = Some(name);
        self
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn unknown_download_origin(mut self) -> Self {
        self.unknown_download_origin = true;
        self
    }

    fn capture(
        path: PathBuf,
        file: File,
        folder: Option<Arc<SelectedFolder>>,
    ) -> Result<Self, String> {
        let metadata = file.metadata().map_err(|_| "无法核对所选资料")?;
        let identity = identify(&file).map_err(|_| "无法核对所选资料")?;
        if !metadata.is_file() {
            return Err("请选择普通资料文件".into());
        }
        let access = match folder {
            Some(folder) => SelectedAccess::Folder(folder),
            None => SelectedAccess::File(file),
        };
        Ok(Self {
            path,
            original_name: None,
            access,
            metadata,
            identity,
            expected_snapshot: None,
            #[cfg(target_os = "macos")]
            unknown_download_origin: false,
        })
    }

    fn current(&self) -> Result<File, String> {
        let file = match &self.access {
            SelectedAccess::File(_) => open_read_only(&self.path),
            SelectedAccess::Folder(folder) => folder.file(&self.path),
        }
        .map_err(|_| "所选资料已变化，请重新选择")?;
        let same = identify(&file).ok().as_ref() == Some(&self.identity)
            && file.metadata().is_ok_and(|after| {
                after.len() == self.metadata.len()
                    && after.modified().ok() == self.metadata.modified().ok()
            });
        if !same {
            return Err("所选资料已变化，请重新选择".into());
        }
        Ok(file)
    }

    fn display_name(&self) -> String {
        if let Some(name) = &self.original_name {
            return name.clone();
        }
        let name = match &self.access {
            SelectedAccess::Folder(folder) => self.path.strip_prefix(&folder.path).ok(),
            SelectedAccess::File(_) => self.path.file_name().map(Path::new),
        };
        name.map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    pub(crate) fn copy_snapshot(
        &self,
        destination: &Path,
        format: Format,
    ) -> Result<DocumentSnapshot, String> {
        if !(1..=MAX_BYTES).contains(&self.metadata.len()) {
            return Err("资料应为 512 MiB 以内的非空文件".into());
        }
        let current = self.current()?;
        let mut input = match &self.access {
            SelectedAccess::File(file) => file.try_clone().map_err(|_| "无法读取所选资料")?,
            SelectedAccess::Folder(_) => current,
        };
        #[cfg(target_os = "macos")]
        let quarantine = if matches!(format, Format::Pdf) {
            None
        } else {
            platform::quarantine(&input)?
        };
        let mut copy = File::create_new(destination).map_err(|_| "无法暂存资料")?;
        let (copied, digest) = copy_with_digest((&mut input).take(MAX_BYTES + 1), &mut copy)
            .map_err(|_| "无法暂存资料")?;
        if copied != self.metadata.len() || self.current().is_err() {
            return Err("读取期间资料已变化，请重新选择".into());
        }
        #[cfg(target_os = "macos")]
        if !matches!(format, Format::Pdf) {
            if platform::quarantine(&input)? != quarantine {
                return Err("读取期间 macOS 下载来源标记已变化".into());
            }
            let mark = quarantine.as_deref().or_else(|| {
                self.unknown_download_origin
                    .then_some(b"0081;00000000;Content Workbench;".as_slice())
            });
            platform::apply_quarantine(&copy, mark)?;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = format;
        let observed = DocumentSnapshot {
            bytes: copied,
            digest,
            #[cfg(target_os = "macos")]
            quarantine,
        };
        if self
            .expected_snapshot
            .as_ref()
            .is_some_and(|expected| expected != &observed)
        {
            return Err("资料副本内容或下载来源标记已变化，请重新导入".into());
        }
        Ok(observed)
    }
}

pub(crate) fn export(
    sources: Vec<SelectedDocument>,
    format: Format,
    max_pages: u32,
    directory: &Path,
    converter: Converter,
    stop: &StopToken,
) -> Result<Export, String> {
    if check_running(stop).is_err() {
        return Ok(Export::stopped());
    }
    if sources.is_empty() {
        return Err("所选位置没有该类型的资料".into());
    }
    if !(1..=500).contains(&max_pages) {
        return Err("每份资料请选择导出 1 至 500 页".into());
    }
    let directory = dunce::canonicalize(directory).map_err(|_| "保存目录不可用")?;
    let selected =
        Dir::open_ambient_dir(&directory, ambient_authority()).map_err(|_| "保存目录不可用")?;
    let selected_id = identity(&selected)?;
    if !export_directory_is_current(&directory, &selected_id) {
        return Err("保存目录已变化".into());
    }
    let conversion = conversion::Plan::resolve(format, converter)?;

    let scratch = tempfile::Builder::new()
        .prefix("workbench-document-")
        .tempdir()
        .map_err(|_| "无法创建资料中转目录")?;
    let scratch_path = dunce::canonicalize(scratch.path()).map_err(|_| "资料中转目录不可用")?;
    let name = format!("资料页图-{}", Uuid::new_v4().simple());
    let result_path = directory.join(&name);
    let displayed_path = result_path.to_str().ok_or("保存目录名称无法显示")?;
    let output_current = |target: Option<&(Dir, Identity)>| {
        export_directory_is_current(&directory, &selected_id)
            && target.is_none_or(|(_, id)| export_directory_is_current(&result_path, id))
    };
    let mut destination: Option<(Dir, Identity)> = None;
    let mut failures = Vec::new();
    let mut cancelled = false;
    let mut documents = 0;
    let mut pages = Vec::new();
    for (index, source) in sources.into_iter().enumerate() {
        if check_running(stop).is_err() {
            cancelled = true;
            break;
        }
        let display = source.display_name();
        let work = tempfile::tempdir_in(&scratch_path).map_err(|_| "无法创建资料中转目录")?;
        let prepared = prepare(
            source,
            format,
            max_pages,
            work.path(),
            index,
            &conversion,
            stop,
        );
        if check_running(stop).is_err() {
            cancelled = true;
            break;
        }
        let item = match prepared {
            Ok(item) => item,
            Err(reason) => {
                failures.push(ExportFailure {
                    name: display,
                    reason,
                });
                continue;
            }
        };
        if !output_current(destination.as_ref()) {
            return Err("保存目录已变化".into());
        }
        if check_running(stop).is_err() {
            cancelled = true;
            break;
        }
        if destination.is_none() {
            selected
                .create_dir(&name)
                .map_err(|_| "无法建立页图保存目录")?;
            let target = selected
                .open_dir_nofollow(&name)
                .map_err(|_| "保存目录已变化")?;
            let target_id = identity(&target)?;
            destination = Some((target, target_id));
        }
        let (target, _) = destination.as_ref().ok_or("页图保存目录不可用")?;
        if !output_current(destination.as_ref()) {
            return Err("保存目录已变化".into());
        }
        let saved = save_document(&item, index, target, &result_path, stop, &mut pages);
        if !output_current(destination.as_ref()) {
            return Err("保存目录已变化".into());
        }
        match saved {
            Ok(()) => documents += 1,
            Err(reason) if reason == CANCELLED => {
                cancelled = true;
                break;
            }
            Err(reason) => failures.push(ExportFailure {
                name: display,
                reason,
            }),
        }
    }
    if !output_current(destination.as_ref()) {
        return Err("保存目录已变化，无法确认页图位置".into());
    }
    if stop.commit().is_err() {
        cancelled = true;
    }
    if documents == 0 && !cancelled {
        let first = failures.first().ok_or("资料导出未完成")?;
        let output = if destination.is_some() {
            format!("。已写入的页图可在 {displayed_path} 查看")
        } else {
            String::new()
        };
        return Err(format!(
            "{} 份资料未完成。{}（{}）{output}",
            failures.len(),
            first.name,
            first.reason
        ));
    }
    Ok(Export {
        directory: if destination.is_some() {
            displayed_path.into()
        } else {
            String::new()
        },
        count: pages.len(),
        documents,
        failures,
        cancelled,
        pages,
    })
}

fn save_document(
    item: &Prepared,
    source_index: usize,
    destination: &Dir,
    path: &Path,
    stop: &StopToken,
    pages: &mut Vec<ExportedPage>,
) -> Result<(), String> {
    check_running(stop)?;
    destination
        .create_dir(&item.name)
        .map_err(|_| "无法建立单份资料目录")?;
    let group = destination
        .open_dir_nofollow(&item.name)
        .map_err(|_| "保存目录已变化")?;
    let group_path = path.join(&item.name);
    let expected = identity(&group)?;
    let from = Dir::open_ambient_dir(&item.pages, ambient_authority())
        .map_err(|_| "无法读取已生成的页图")?;
    for page in 1..=item.count {
        if !export_directory_is_current(&group_path, &expected) {
            return Err("单份资料的保存目录已变化".into());
        }
        check_running(stop)?;
        let name = format!("{page}.png");
        let proof = copy_export_image(&from, Path::new(&name), &group, OsStr::new(&name))?;
        pages.push(ExportedPage {
            source_index,
            relative: Path::new(&item.name).join(name),
            proof,
        });
    }
    if !export_directory_is_current(&group_path, &expected) {
        return Err("单份资料的保存目录已变化".into());
    }
    Ok(())
}

struct Prepared {
    name: String,
    pages: PathBuf,
    count: u32,
}

pub(crate) fn with_presentation_pages<T>(
    path: PathBuf,
    limit: u32,
    stop: &StopToken,
    receive: impl FnOnce(&Path, u32, &str) -> Result<T, String>,
) -> Result<T, String> {
    check_running(stop)?;
    let name = path
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or("PPT 文件名无法读取")?
        .to_owned();
    let format = Format::PowerPoint;
    let source = select_documents(vec![path], format)?
        .pop()
        .ok_or("请选择 PPT")?;
    let scratch = tempfile::Builder::new()
        .prefix("workbench-presentation-")
        .tempdir()
        .map_err(|_| "无法创建资料中转目录")?;
    let root = dunce::canonicalize(scratch.path()).map_err(|_| "资料中转目录不可用")?;
    // Render one extra page to distinguish a deck at the limit from a truncated deck.
    let conversion = conversion::Plan::resolve(format, Converter::Auto)?;
    let prepared = prepare(source, format, limit + 1, &root, 0, &conversion, stop)?;
    if prepared.count > limit {
        return Err(format!(
            "拼图每次最多导入 {limit} 页，请拆分 PPT 后再导入。"
        ));
    }
    check_running(stop)?;
    receive(&prepared.pages, prepared.count, &name)
}

fn prepare(
    source: SelectedDocument,
    format: Format,
    max_pages: u32,
    scratch: &Path,
    index: usize,
    conversion: &conversion::Plan,
    stop: &StopToken,
) -> Result<Prepared, String> {
    check_running(stop)?;
    let stage = scratch.join(format!("document-{index}"));
    let pages = stage.join("pages");
    fs::create_dir_all(&pages).map_err(|_| "无法准备中转目录")?;
    let extension = extension(&source.path, format)?;
    let staged = stage.join(format!("rongjing-{}.{extension}", Uuid::new_v4().simple()));
    source.copy_snapshot(&staged, format)?;
    check_running(stop)?;
    let pdf = match format {
        Format::Pdf => staged,
        _ => conversion.convert(&staged, &stage, format, stop)?,
    };
    check_running(stop)?;
    let pdf_metadata = fs::symlink_metadata(&pdf).map_err(|_| "Office 未生成 PDF")?;
    if !pdf_metadata.is_file() || pdf_metadata.len() == 0 || pdf_metadata.len() > MAX_BYTES {
        return Err("生成的 PDF 文件大小或类型无效".into());
    }
    let count = platform::render_pdf(&pdf, &pages, max_pages, stop)?;
    if count == 0 || count > max_pages {
        return Err("PDF 页数无效".into());
    }
    let stem = source
        .original_name
        .as_deref()
        .map(Path::new)
        .unwrap_or(&source.path)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy();
    let stem: String = stem
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '-'
            } else {
                c
            }
        })
        .take(55)
        .collect();
    let stem = stem.trim_matches([' ', '.']);
    let name = format!(
        "{:02}-{}",
        index + 1,
        if stem.is_empty() { "资料" } else { stem }
    );
    Ok(Prepared { name, pages, count })
}

pub(super) fn office_backends() -> Result<Vec<&'static str>, String> {
    conversion::available()
}

fn extension(path: &Path, format: Format) -> Result<String, String> {
    path.extension()
        .and_then(OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .filter(|value| format.extensions().contains(&value.as_str()))
        .ok_or_else(|| "资料类型与所选格式不符".into())
}

fn identity(dir: &Dir) -> Result<Identity, String> {
    dir.try_clone()
        .and_then(|dir| identify(&dir.into_std_file()))
        .map_err(|_| "保存目录无法核对".into())
}

fn run_tool(command: Command, task: &str, timeout: Duration) -> Result<String, String> {
    run_command(command, task, timeout, None)
}

fn run_command(
    mut command: Command,
    task: &str,
    timeout: Duration,
    stop: Option<&StopToken>,
) -> Result<String, String> {
    if let Some(stop) = stop {
        check_running(stop)?;
    }
    let mut stdout = tempfile::tempfile().map_err(|_| "无法保存转换回执")?;
    let mut stderr = tempfile::tempfile().map_err(|_| "无法保存转换回执")?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(stdout.try_clone().map_err(|_| "无法保存转换回执")?)
        .stderr(stderr.try_clone().map_err(|_| "无法保存转换回执")?)
        .spawn()
        .map_err(|_| format!("无法启动{task}"))?;
    let deadline = Instant::now() + timeout;
    let output = |file: &mut File| -> String {
        use std::io::{Seek, SeekFrom};
        let mut buffer = Vec::new();
        if file.seek(SeekFrom::Start(0)).is_ok() {
            let _ = file.take(4096).read_to_end(&mut buffer);
        }
        String::from_utf8_lossy(&buffer).trim().to_owned()
    };
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(output(&mut stdout)),
            Ok(Some(status)) => {
                let detail = output(&mut stderr);
                return Err(if detail.is_empty() {
                    format!("{task}失败（{status}）")
                } else {
                    format!("{task}失败。{detail}")
                });
            }
            Ok(None) if stop.is_some_and(StopToken::is_requested) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CANCELLED.into());
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(70)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{task}未完成"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_pages_preserve_order_size_and_source() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("样例.PDF");
        let pdf = sample_pdf();
        fs::write(&input, &pdf).unwrap();
        let output = temp.path().join("output");
        fs::create_dir(&output).unwrap();
        let export_pages = |limit| {
            let sources = select_documents(vec![input.clone()], Format::Pdf).unwrap();
            export(
                sources,
                Format::Pdf,
                limit,
                &output,
                Converter::Auto,
                &StopToken::default(),
            )
            .unwrap()
        };
        let result = export_pages(2);
        let group = Path::new(&result.directory).join("01-样例");
        let first = image::open(group.join("1.png")).unwrap().into_rgb8();
        let second = image::open(group.join("2.png")).unwrap().into_rgb8();
        assert_eq!((result.documents, result.count), (1, 2));
        assert_eq!(first.dimensions(), (240, 160));
        assert_eq!(second.dimensions(), (120, 200));
        let upper = first.get_pixel(30, 25).0;
        let lower = first.get_pixel(30, 125).0;
        assert!(
            upper[0] > upper[2] && lower[2] > lower[0],
            "{upper:?} {lower:?}"
        );
        assert!(second.get_pixel(60, 100).0[1] > 200 && second.get_pixel(60, 100).0[0] < 30);
        assert_eq!(fs::read(&input).unwrap(), pdf);
        let copied = temp.path().join("checked");
        fs::create_dir(&copied).unwrap();
        let root = Dir::open_ambient_dir(result.directory(), ambient_authority()).unwrap();
        let checked = Dir::open_ambient_dir(&copied, ambient_authority()).unwrap();
        let page = &result.pages[0];
        let copy = |name: &str| {
            crate::backend::rongjing::copy_verified_export_image(
                &root,
                &page.relative,
                &checked,
                OsStr::new(name),
                &page.proof,
            )
        };
        assert_eq!(page.source_index, 0);
        copy("verified.png").unwrap();
        let rendered = result.directory().join(&page.relative);
        let mut original = fs::read(&rendered).unwrap();
        assert_eq!(fs::read(copied.join("verified.png")).unwrap(), original);
        let modified = fs::metadata(&rendered).unwrap().modified().unwrap();
        original[0] ^= 1;
        fs::write(&rendered, &original).unwrap();
        File::options()
            .write(true)
            .open(rendered)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(modified))
            .unwrap();
        assert!(copy("changed.png").is_err());
        assert!(!copied.join("changed.png").exists());
        #[cfg(target_os = "macos")]
        {
            let source = temp.path().join("original.pptx");
            fs::write(&source, b"fixture only, not opened by Office").unwrap();
            let open = |path: &Path| File::options().read(true).write(true).open(path).unwrap();
            platform::apply_quarantine(&open(&source), Some(b"0081;00000001;Fixture;")).unwrap();
            let local = temp.path().join("registered.pptx");
            let original = select_documents(vec![source], Format::PowerPoint)
                .unwrap()
                .pop()
                .unwrap();
            let witness = original.copy_snapshot(&local, Format::PowerPoint).unwrap();
            assert_eq!(
                platform::quarantine(&open(&local)).unwrap().as_deref(),
                Some(b"0081;00000001;Fixture;".as_slice())
            );
            platform::apply_quarantine(&open(&local), Some(b"0081;00000002;Fixture;")).unwrap();
            let selected = SelectedDocument::from_opened(
                local.clone(),
                Format::PowerPoint,
                open(&local),
                witness,
            )
            .unwrap();
            assert!(selected
                .copy_snapshot(&temp.path().join("refused.pptx"), Format::PowerPoint)
                .is_err());
        }
        let capped = export_pages(1);
        assert_eq!(capped.count, 1);
        assert_ne!(result.directory, capped.directory);
        let sources = select_documents(vec![input.clone()], Format::Pdf).unwrap();
        fs::rename(&input, temp.path().join("previous.pdf")).unwrap();
        fs::write(&input, &pdf).unwrap();
        let error = export(
            sources,
            Format::Pdf,
            1,
            &output,
            Converter::Auto,
            &StopToken::default(),
        )
        .err()
        .unwrap();
        assert!(error.contains("所选资料已变化"), "{error}");
    }

    #[test]
    fn document_folder_export_includes_subfolders_in_numeric_order_and_reports_failed_files() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("input");
        let nested = input.join("课件");
        let output = temp.path().join("output");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir(&output).unwrap();
        let pdf = sample_pdf();
        fs::write(nested.join("第2讲.pdf"), &pdf).unwrap();
        fs::write(nested.join("第3讲.pdf"), b"").unwrap();
        fs::write(nested.join("第10讲.PDF"), &pdf).unwrap();
        let hidden = input.join(".隐藏");
        fs::create_dir(&hidden).unwrap();
        fs::write(hidden.join("不导出.pdf"), &pdf).unwrap();
        #[cfg(unix)]
        {
            let outside = temp.path().join("outside");
            fs::create_dir(&outside).unwrap();
            fs::write(outside.join("外部资料.pdf"), &pdf).unwrap();
            std::os::unix::fs::symlink(&outside, input.join("链接")).unwrap();
        }
        let sources = folder_documents(&input, Format::Pdf).unwrap();
        let names: Vec<_> = sources
            .iter()
            .map(|source| {
                source
                    .path
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(names, ["第2讲.pdf", "第3讲.pdf", "第10讲.PDF"]);
        let result = export(
            sources,
            Format::Pdf,
            1,
            &output,
            Converter::Auto,
            &StopToken::default(),
        )
        .unwrap();
        assert_eq!(
            (result.documents, result.count, result.failures.len()),
            (2, 2, 1)
        );
        assert!(result.failures[0].name.ends_with("第3讲.pdf"));
        let published = Path::new(&result.directory);
        assert!(published.join("01-第2讲/1.png").is_file());
        assert!(published.join("03-第10讲/1.png").is_file());
        assert_eq!(fs::read(nested.join("第10讲.PDF")).unwrap(), pdf);

        #[cfg(unix)]
        {
            let planned = folder_documents(&input, Format::Pdf).unwrap();
            let relocated = temp.path().join("relocated");
            fs::rename(&nested, &relocated).unwrap();
            std::os::unix::fs::symlink(&relocated, &nested).unwrap();
            assert!(planned[0].current().is_err());
        }
    }

    #[test]
    fn document_stop_preserves_written_pages_and_skips_new_output() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("资料.pdf");
        fs::write(&input, sample_pdf()).unwrap();
        let sources = || select_documents(vec![input.clone()], Format::Pdf).unwrap();
        let output = temp.path().join("output");
        fs::create_dir(&output).unwrap();
        let completed = StopToken::default();
        let complete = export(
            sources(),
            Format::Pdf,
            1,
            &output,
            Converter::Auto,
            &completed,
        )
        .unwrap();
        assert!(!complete.cancelled);
        assert!(!completed.request_stop());
        let stop = StopToken::default();
        assert!(stop.request_stop());
        let stopped = export(sources(), Format::Pdf, 2, &output, Converter::Auto, &stop).unwrap();
        assert!(stopped.cancelled);
        assert_eq!((stopped.documents, stopped.count), (0, 0));
        assert!(stopped.directory.is_empty());
        assert_eq!(fs::read_dir(&output).unwrap().count(), 1);
        assert!(Path::new(&complete.directory)
            .join("01-资料/1.png")
            .is_file());
        let pending = temp.path().join("pending");
        fs::create_dir(&pending).unwrap();
        assert_eq!(
            platform::render_pdf(&input, &pending, 2, &stop).unwrap_err(),
            CANCELLED
        );
        assert_eq!(fs::read_dir(pending).unwrap().count(), 0);
        let directory = Path::new(&complete.directory);
        let anchor = Dir::open_ambient_dir(directory, ambient_authority()).unwrap();
        let item = Prepared {
            name: "写入中".into(),
            pages: directory.join("01-资料"),
            count: 2,
        };
        let mut written = Vec::new();
        assert!(save_document(
            &item,
            0,
            &anchor,
            directory,
            &StopToken::default(),
            &mut written
        )
        .is_err());
        assert_eq!(written.len(), 1);
        assert!(directory.join("写入中/1.png").is_file());
    }

    fn sample_pdf() -> Vec<u8> {
        let stream = |contents: &str| {
            format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                contents.len(),
                contents
            )
        };
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".into(),
            "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".into(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] /Resources <<>> /Contents 4 0 R >>".into(),
            stream("1 0 0 rg 0 40 120 40 re f\n0 0 1 rg 0 0 120 40 re f"),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] /CropBox [10 10 110 70] /Rotate 90 /Resources <<>> /Contents 6 0 R >>".into(),
            stream("0 1 0 rg 0 0 120 80 re f"),
        ];
        let mut pdf = String::from("%PDF-1.4\n");
        let mut offsets = Vec::new();
        for (index, object) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.push_str(&format!("{} 0 obj\n{}\nendobj\n", index + 1, object));
        }
        let xref = pdf.len();
        pdf.push_str("xref\n0 7\n0000000000 65535 f \n");
        for offset in offsets {
            pdf.push_str(&format!("{offset:010} 00000 n \n"));
        }
        pdf.push_str(&format!(
            "trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
        ));
        pdf.into_bytes()
    }
}
