use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Identity {
    pub device: u64,
    pub inode: u64,
    pub links: u64,
}

pub(crate) fn export_directory_is_current(path: &Path, expected: &Identity) -> bool {
    dunce::canonicalize(path).ok().as_deref() == Some(path)
        && open_read_only(path)
            .and_then(|file| identify(&file))
            .is_ok_and(|actual| actual.device == expected.device && actual.inode == expected.inode)
}

pub(crate) fn matches_directory(path: &Path, expected: &Identity) -> bool {
    dunce::canonicalize(path).ok().as_deref() == Some(path)
        && open_read_only(path)
            .and_then(|file| {
                if !file.metadata()?.is_dir() {
                    return Ok(false);
                }
                let actual = identify(&file)?;
                Ok(actual.device == expected.device && actual.inode == expected.inode)
            })
            .unwrap_or(false)
}

pub fn open_read_only(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

#[cfg(unix)]
pub fn identify(file: &File) -> io::Result<Identity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok(Identity {
        device: metadata.dev(),
        inode: metadata.ino(),
        links: metadata.nlink(),
    })
}

#[cfg(windows)]
pub(crate) fn rename_open_noclobber(
    file: &File,
    target: &cap_std::fs::Dir,
    name: &std::ffi::OsStr,
) -> io::Result<()> {
    use std::{
        ffi::c_void,
        os::windows::{ffi::OsStrExt, io::AsRawHandle},
    };
    use windows_sys::Win32::Storage::FileSystem::{FileRenameInfo, SetFileInformationByHandle};

    #[repr(C)]
    struct RenameInfo {
        flags: u32,
        root: *mut c_void,
        byte_length: u32,
        filename: [u16; 260],
    }
    let target = target.try_clone()?.into_std_file();
    let name: Vec<_> = name.encode_wide().collect();
    if name.is_empty() || name.len() >= 260 {
        return Err(io::Error::other("文件名称长度无效"));
    }
    let mut rename = RenameInfo {
        flags: 0,
        root: target.as_raw_handle(),
        byte_length: (name.len() * 2) as u32,
        filename: [0; 260],
    };
    rename.filename[..name.len()].copy_from_slice(&name);
    let code = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfo,
            (&rename as *const RenameInfo).cast(),
            std::mem::size_of::<RenameInfo>() as u32,
        )
    };
    if code == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn rename_relative_noclobber(
    source: &cap_std::fs::Dir,
    target: &cap_std::fs::Dir,
    leaf: &std::ffi::OsStr,
) -> io::Result<()> {
    rename_relative_noclobber_to(source, target, leaf, leaf)
}

#[cfg(target_os = "macos")]
pub(crate) fn rename_relative_noclobber_to(
    source: &cap_std::fs::Dir,
    target: &cap_std::fs::Dir,
    leaf: &std::ffi::OsStr,
    destination: &std::ffi::OsStr,
) -> io::Result<()> {
    use std::{
        ffi::CString,
        os::{fd::AsRawFd, unix::ffi::OsStrExt},
    };
    let name = CString::new(leaf.as_bytes())?;
    let destination = CString::new(destination.as_bytes())?;
    let code = unsafe {
        libc::renameatx_np(
            source.as_raw_fd(),
            name.as_ptr(),
            target.as_raw_fd(),
            destination.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn rename_relative_noclobber_to(
    source: &cap_std::fs::Dir,
    target: &cap_std::fs::Dir,
    leaf: &std::ffi::OsStr,
    destination: &std::ffi::OsStr,
) -> io::Result<()> {
    use std::{
        ffi::CString,
        os::{fd::AsRawFd, unix::ffi::OsStrExt},
    };
    let name = CString::new(leaf.as_bytes())?;
    let destination = CString::new(destination.as_bytes())?;
    let code = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            source.as_raw_fd(),
            name.as_ptr(),
            target.as_raw_fd(),
            destination.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn sync_directory(dir: &cap_std::fs::Dir) -> io::Result<()> {
    use std::os::fd::{AsRawFd, FromRawFd};
    // Linux 上 cap_std::fs::Dir 默认以 O_PATH 打开，直接对 O_PATH fd 调用 fsync 会返回 EBADF；
    // 通过 openat(dirfd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC) 基于同一目录锚点重开可读 fd 再 sync_all，
    // 兼顾零路径 TOCTOU 与目录项真正落盘。
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            c".".as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let opened = unsafe { File::from_raw_fd(fd) };
    opened.sync_all()
}

#[cfg(all(unix, not(target_os = "linux")))]
pub(crate) fn sync_directory(dir: &cap_std::fs::Dir) -> io::Result<()> {
    dir.try_clone()?.into_std_file().sync_all()
}

#[cfg(not(unix))]
pub(crate) fn sync_directory(_dir: &cap_std::fs::Dir) -> io::Result<()> {
    Ok(())
}

#[cfg(windows)]
pub fn identify(file: &File) -> io::Result<Identity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    Ok(Identity {
        device: u64::from(info.dwVolumeSerialNumber),
        inode: u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow),
        links: u64::from(info.nNumberOfLinks),
    })
}

#[cfg(test)]
#[test]
fn sync_directory_succeeds_on_real_directory() {
    let temp = tempfile::tempdir().unwrap();
    let dir = cap_std::fs::Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
    sync_directory(&dir).unwrap();
}
