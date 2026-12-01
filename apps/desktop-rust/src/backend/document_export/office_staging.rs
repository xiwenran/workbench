use super::{preserve_quarantine, MAX_BYTES};
use crate::backend::rongjing::export_directory_is_current;
use crate::file_identity::{identify, Identity};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, DirBuilder, DirBuilderExt, OpenOptions, OpenOptionsExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::CString;
use std::fs::File;
use std::io::{self, ErrorKind, Read, Seek, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Once;
use std::time::{Duration, SystemTime};
use uuid::Uuid;

const ROOT: &str = "融景Office中转";
const RUN_PREFIX: &str = "workbench-office-";
const MANIFEST: &str = "manifest.json";
const EXPIRY: Duration = Duration::from_secs(24 * 60 * 60);
const MANIFEST_LIMIT: u64 = 4096;
static CHECK_EXPIRED: Once = Once::new();

pub(super) fn convert_powerpoint(
    source: &Path,
    pdf: &Path,
    convert: impl FnOnce(&Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("无法找到 macOS 文稿目录")?;
    let documents = Directory::open(&home.join("Documents"), false)
        .map_err(|err| format!("无法打开 macOS 文稿目录：{err}"))?;
    documents
        .create_child(ROOT)
        .or_else(|err| {
            if err.kind() == ErrorKind::AlreadyExists {
                Ok(())
            } else {
                Err(err)
            }
        })
        .map_err(|err| format!("无法建立 Office 中转目录：{err}"))?;
    let root = documents
        .child(ROOT)
        .map_err(|err| format!("Office 中转目录不可用：{err}"))?;
    CHECK_EXPIRED.call_once(|| {
        for error in root.clean_expired(SystemTime::now()) {
            eprintln!("Office 中转检查：{error}");
        }
    });
    root.convert(source, pdf, convert)
}

struct Directory {
    path: PathBuf,
    dir: Dir,
    identity: Identity,
}

impl Directory {
    fn open(path: &Path, private: bool) -> io::Result<Self> {
        let dir = Dir::open_ambient_dir(path, ambient_authority())?;
        Self::checked(path.to_owned(), dir, private)
    }

    fn checked(path: PathBuf, dir: Dir, private: bool) -> io::Result<Self> {
        let file = dir.try_clone()?.into_std_file();
        let metadata = file.metadata()?;
        let identity = identify(&file)?;
        if !metadata.is_dir()
            || metadata.uid() != unsafe { libc::geteuid() }
            || (private && metadata.mode() & 0o777 != 0o700)
            || !export_directory_is_current(&path, &identity)
        {
            return Err(io::Error::other("目录身份或权限不符"));
        }
        Ok(Self {
            path,
            dir,
            identity,
        })
    }

    fn current(&self) -> io::Result<()> {
        if export_directory_is_current(&self.path, &self.identity) {
            Ok(())
        } else {
            Err(io::Error::other("中转目录已变化"))
        }
    }

    fn child(&self, name: &str) -> io::Result<Self> {
        self.current()?;
        Self::checked(
            self.path.join(name),
            self.dir.open_dir_nofollow(name)?,
            true,
        )
    }

    fn create_child(&self, name: &str) -> io::Result<()> {
        self.current()?;
        self.dir
            .create_dir_with(name, DirBuilder::new().mode(0o700))
    }

    fn file(&self, name: &str, create: bool) -> io::Result<File> {
        self.current()?;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .follow(FollowSymlinks::No)
            .custom_flags(libc::O_NONBLOCK);
        if create {
            options.write(true).create_new(true).mode(0o600);
        }
        let file = self.dir.open_with(name, &options)?.into_std();
        Stamp::of(&file)?;
        Ok(file)
    }

    fn convert(
        &self,
        source: &Path,
        destination: &Path,
        invoke: impl FnOnce(&Path, &Path) -> Result<(), String>,
    ) -> Result<(), String> {
        let id = Uuid::new_v4().simple().to_string();
        let name = format!("{RUN_PREFIX}{id}");
        self.create_child(&name)
            .map_err(|err| format!("无法准备 Office 中转：{err}"))?;
        let run = self
            .child(&name)
            .map_err(|err| format!("无法打开 Office 中转：{err}"))?;
        let mut manifest = run
            .file(MANIFEST, true)
            .map_err(|err| format!("无法登记中转副本：{err}"))?;
        try_lock(&manifest).map_err(|err| format!("无法锁定 Office 中转：{err}"))?;
        let mut receipt = Receipt {
            version: 1,
            id,
            input: None,
            pdf: None,
        };
        let result =
            run.convert_registered(source, destination, &mut receipt, &mut manifest, invoke);
        let cleanup = run.cleanup(&receipt, &manifest);
        match (result, cleanup) {
            (Ok(()), Ok(())) => Ok(()),
            (Err(error), Ok(())) => Err(error),
            (Ok(()), Err(err)) => Err(format!("已生成 PDF，部分中转副本需保留检查：{err}")),
            (Err(error), Err(err)) => Err(format!("{error}；部分中转副本需保留检查：{err}")),
        }
    }

    fn convert_registered(
        &self,
        source: &Path,
        destination: &Path,
        receipt: &mut Receipt,
        manifest: &mut File,
        invoke: impl FnOnce(&Path, &Path) -> Result<(), String>,
    ) -> Result<(), String> {
        let input_name = receipt.input_name();
        let pdf_id = Uuid::new_v4().simple().to_string();
        let pdf_name = receipt.pdf_name(&pdf_id);
        let mut original = File::open(source).map_err(|err| err.to_string())?;
        let mut input = self
            .file(&input_name, true)
            .map_err(|err| err.to_string())?;
        let copied = copy_hash(&mut original, &mut input);
        receipt.input = Some(Stamp::of(&input).map_err(|err| err.to_string())?);
        write_receipt(manifest, receipt).map_err(|err| err.to_string())?;
        let (source_hash, size) = copied.map_err(|err| err.to_string())?;
        preserve_quarantine(&original, &input)?;
        input.sync_all().map_err(|err| err.to_string())?;
        let mut reading = self
            .file(&input_name, false)
            .map_err(|err| err.to_string())?;
        let staged = Stamp::of(&reading).map_err(|err| err.to_string())?;
        let (staged_hash, staged_size) =
            copy_hash(&mut reading, &mut io::sink()).map_err(|err| err.to_string())?;
        if staged.size != size
            || staged_size != size
            || source_hash != staged_hash
            || !receipt.input.as_ref().is_some_and(|stamp| stamp == &staged)
            || self
                .file(&input_name, false)
                .and_then(|file| Stamp::of(&file))
                .ok()
                .as_ref()
                != Some(&staged)
        {
            return Err("PowerPoint 中转副本核对失败".into());
        }
        self.current().map_err(|err| err.to_string())?;
        if !matches!(self.dir.symlink_metadata(&pdf_name), Err(err) if err.kind() == ErrorKind::NotFound)
        {
            return Err("中转 PDF 路径已被占用".into());
        }
        let started = SystemTime::now();
        invoke(&self.path.join(&input_name), &self.path.join(&pdf_name))?;
        let mut pdf = self
            .file(&pdf_name, false)
            .map_err(|err| format!("Office PDF 无法核对：{err}"))?;
        let created = pdf
            .metadata()
            .and_then(|metadata| metadata.created())
            .map_err(|_| "无法核对 Office PDF 的创建时间")?;
        if created < started {
            return Err("Office PDF 已存在，已保留原文件".into());
        }
        let expected = Stamp::of(&pdf).map_err(|err| err.to_string())?;
        if expected.size == 0 || expected.size > MAX_BYTES {
            return Err("Office PDF 大小无效".into());
        }
        let mut header = [0; 5];
        pdf.read_exact(&mut header).map_err(|err| err.to_string())?;
        if &header != b"%PDF-" {
            return Err("Office 生成的文件不是 PDF".into());
        }
        pdf.rewind().map_err(|err| err.to_string())?;
        receipt.pdf = Some(PdfRecord {
            id: pdf_id,
            stamp: expected,
        });
        write_receipt(manifest, receipt).map_err(|err| err.to_string())?;
        let expected = &receipt.pdf.as_ref().ok_or("PDF 中转登记缺失")?.stamp;
        let mut final_copy = File::create_new(destination).map_err(|err| err.to_string())?;
        let size = io::copy(&mut (&mut pdf).take(MAX_BYTES + 1), &mut final_copy)
            .map_err(|err| err.to_string())?;
        if size != expected.size || Stamp::of(&pdf).ok().as_ref() != Some(expected) {
            return Err("Office PDF 在读取期间发生变化".into());
        }
        Ok(())
    }

    fn clean_expired(&self, now: SystemTime) -> Vec<String> {
        let entries = match self.dir.entries() {
            Ok(entries) => entries,
            Err(err) => return vec![err.to_string()],
        };
        entries
            .filter_map(|entry| {
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(err) => return Some(err.to_string()),
                };
                let name = entry.file_name();
                let name = name.to_str()?;
                let id = name.strip_prefix(RUN_PREFIX)?;
                if !manifest_id(id) {
                    return None;
                }
                let result = (|| -> io::Result<()> {
                    let run = self.child(name)?;
                    let mut manifest = run.file(MANIFEST, false)?;
                    try_lock(&manifest)?;
                    let age = now
                        .duration_since(manifest.metadata()?.modified()?)
                        .unwrap_or_default();
                    if age <= EXPIRY {
                        return Ok(());
                    }
                    let before = Stamp::of(&manifest)?;
                    let mut bytes = Vec::new();
                    (&mut manifest)
                        .take(MANIFEST_LIMIT + 1)
                        .read_to_end(&mut bytes)?;
                    if bytes.len() as u64 > MANIFEST_LIMIT || Stamp::of(&manifest)? != before {
                        return Err(io::Error::other("中转登记读取期间发生变化"));
                    }
                    let receipt: Receipt = serde_json::from_slice(&bytes)?;
                    if receipt.version != 1 || receipt.id != id {
                        return Err(io::Error::other("中转登记归属无效"));
                    }
                    run.cleanup(&receipt, &manifest)
                })();
                match result {
                    Ok(()) => None,
                    Err(err)
                        if err.kind() == ErrorKind::WouldBlock
                            || err.kind() == ErrorKind::NotFound =>
                    {
                        None
                    }
                    Err(err) => Some(format!("{name}：{err}")),
                }
            })
            .collect()
    }

    fn cleanup(&self, receipt: &Receipt, manifest: &File) -> io::Result<()> {
        if let Some(pdf) = &receipt.pdf {
            if !manifest_id(&pdf.id) {
                return Err(io::Error::other("中转 PDF 登记无效"));
            }
            self.remove_recorded(&receipt.pdf_name(&pdf.id), &pdf.stamp)?;
        }
        if let Some(input) = &receipt.input {
            self.remove_recorded(&receipt.input_name(), input)?;
        }
        for entry in self.dir.entries()? {
            if entry?.file_name() != MANIFEST {
                return Err(io::Error::other("目录还有未登记文件"));
            }
        }
        self.remove_recorded(MANIFEST, &Stamp::of(manifest)?)?;
        self.current()?;
        self.dir.try_clone()?.remove_open_dir()
    }

    fn remove_recorded(&self, name: &str, expected: &Stamp) -> io::Result<()> {
        let current = match self.file(name, false) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
        };
        if Stamp::of(&current)? != *expected {
            return Err(io::Error::other("中转文件身份已变化"));
        }
        let quarantine = format!(".discard-{}", Uuid::new_v4().simple());
        rename_exclusive(&self.dir, name, &quarantine)?;
        let observed = self
            .file(&quarantine, false)
            .and_then(|file| Stamp::of(&file));
        if observed.is_ok_and(|stamp| stamp == *expected) && self.current().is_ok() {
            self.dir.remove_file(&quarantine)
        } else {
            let _ = rename_exclusive(&self.dir, &quarantine, name);
            Err(io::Error::other("中转文件隔离后身份已变化"))
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    version: u8,
    id: String,
    input: Option<Stamp>,
    pdf: Option<PdfRecord>,
}

impl Receipt {
    fn input_name(&self) -> String {
        format!("{}{}.pptx", RUN_PREFIX, self.id)
    }
    fn pdf_name(&self, pdf_id: &str) -> String {
        format!("{RUN_PREFIX}{}-{pdf_id}.pdf", self.id)
    }
}

#[derive(Deserialize, Serialize)]
struct PdfRecord {
    id: String,
    stamp: Stamp,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct Stamp {
    device: u64,
    inode: u64,
    size: u64,
    mtime: i64,
    mtime_ns: i64,
}

impl Stamp {
    fn of(file: &File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err(io::Error::other("中转文件类型或归属无效"));
        }
        Ok(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.len(),
            mtime: metadata.mtime(),
            mtime_ns: metadata.mtime_nsec(),
        })
    }
}

fn try_lock(file: &File) -> io::Result<()> {
    let status = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn manifest_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn write_receipt(file: &mut File, receipt: &Receipt) -> io::Result<()> {
    file.rewind()?;
    serde_json::to_writer(&mut *file, receipt)?;
    let length = file.stream_position()?;
    file.set_len(length)?;
    file.sync_all()
}

fn copy_hash(from: &mut File, to: &mut impl Write) -> io::Result<([u8; 32], u64)> {
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let read = from.read(&mut buffer)?;
        if read == 0 {
            return Ok((hash.finalize().into(), size));
        }
        size += read as u64;
        if size > MAX_BYTES {
            return Err(io::Error::other("Office 中转文件超出大小限制"));
        }
        let bytes = &buffer[..read];
        hash.update(bytes);
        to.write_all(bytes)?;
    }
}

fn rename_exclusive(dir: &Dir, source: &str, destination: &str) -> io::Result<()> {
    let source = CString::new(source)?;
    let destination = CString::new(destination)?;
    let fd = dir.as_raw_fd();
    let status = unsafe {
        libc::renameatx_np(
            fd,
            source.as_ptr(),
            fd,
            destination.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(test)]
#[test]
fn powerpoint_staging_uses_private_root_and_only_cleans_recorded_files() {
    let fixture = tempfile::tempdir().unwrap();
    let local = dunce::canonicalize(fixture.path()).unwrap();
    let parent = Directory::open(&local, false).unwrap();
    parent.create_child(ROOT).unwrap();
    let root = parent.child(ROOT).unwrap();
    let external = local.join("original.pptx");
    let output = local.join("result.pdf");
    std::fs::write(&external, b"selected file").unwrap();
    root.convert(&external, &output, |source, pdf| {
        assert_eq!(source.parent(), pdf.parent());
        assert_eq!(source.parent().unwrap().parent(), Some(root.path.as_path()));
        assert_eq!(std::fs::read(source).unwrap(), b"selected file");
        std::fs::write(pdf, b"%PDF-1.4 synthetic").unwrap();
        Ok(())
    })
    .unwrap();
    assert_eq!(std::fs::read(&external).unwrap(), b"selected file");
    assert_eq!(std::fs::read(&output).unwrap(), b"%PDF-1.4 synthetic");
    assert_eq!(root.dir.entries().unwrap().count(), 0);

    let mut unrelated = None;
    let failed = root.convert(&external, &output, |_, pdf| {
        std::fs::write(pdf, b"%PDF-1.4 user file").unwrap();
        unrelated = Some(pdf.to_owned());
        Err("Office 转换失败".into())
    });
    assert!(failed.is_err());
    let unrelated = unrelated.unwrap();
    assert_eq!(std::fs::read(&unrelated).unwrap(), b"%PDF-1.4 user file");

    let id = Uuid::new_v4().simple().to_string();
    let name = format!("{RUN_PREFIX}{id}");
    root.create_child(&name).unwrap();
    let stale = root.child(&name).unwrap();
    let mut manifest = stale.file(MANIFEST, true).unwrap();
    try_lock(&manifest).unwrap();
    let mut receipt = Receipt {
        version: 1,
        id,
        input: None,
        pdf: None,
    };
    let mut input = stale.file(&receipt.input_name(), true).unwrap();
    input.write_all(b"stale copy").unwrap();
    receipt.input = Some(Stamp::of(&input).unwrap());
    write_receipt(&mut manifest, &receipt).unwrap();
    let future = SystemTime::now() + EXPIRY + Duration::from_secs(1);
    assert_eq!(root.clean_expired(future).len(), 1);
    assert!(stale.file(&receipt.input_name(), false).is_ok());
    assert_eq!(std::fs::read(&unrelated).unwrap(), b"%PDF-1.4 user file");
    drop(manifest);
    std::fs::write(stale.path.join("other.txt"), b"do not delete").unwrap();
    assert_eq!(root.clean_expired(future).len(), 2);
    assert_eq!(
        std::fs::read(stale.path.join("other.txt")).unwrap(),
        b"do not delete"
    );
    assert!(stale.file(&receipt.input_name(), false).is_err());
}
