use super::{digest, identify, read_bounded, same_parent, Page, Preview, Reader, MAX_TEXT};
use std::{
    ffi::c_void,
    fs::{File, OpenOptions},
    io::{Seek, SeekFrom, Write},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::FromRawHandle,
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
    Storage::FileSystem::{
        GetDriveTypeW, GetVolumeInformationW, GetVolumePathNameW, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    },
};

// Keep the same NTFS transaction boundary used by the previous editor.
#[link(name = "ktmw32")]
extern "system" {
    fn CreateTransaction(
        attributes: *mut c_void,
        uow: *mut c_void,
        options: u32,
        level: u32,
        flags: u32,
        timeout: u32,
        description: *const u16,
    ) -> HANDLE;
    fn CommitTransaction(transaction: HANDLE) -> i32;
    fn RollbackTransaction(transaction: HANDLE) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileTransactedW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *mut c_void,
        disposition: u32,
        flags: u32,
        template: HANDLE,
        transaction: HANDLE,
        miniversion: *mut u16,
        extended: *mut c_void,
    ) -> HANDLE;
}

pub(super) fn replace(
    reader: &Reader,
    original: &Page<'_>,
    preview: &Preview,
    guard: &dyn Fn() -> Result<(), String>,
) -> Result<(), String> {
    let target = reader.library.root.join(&preview.path);
    let parent = target.parent().ok_or("缺少知识页所在目录")?;
    let mut pins = Vec::<File>::new();
    let mut chain: Vec<_> = parent.ancestors().filter(|path| path.has_root()).collect();
    chain.reverse();
    for path in chain {
        pins.push(pin(path)?);
    }
    let parent_id = identify(pins.last().ok_or("无法保护知识页所在目录")?)
        .map_err(|_| "知识库目录身份不可读")?;
    if !same_parent(&parent_id, &original.parent_identity) {
        return Err("知识页目录已变化，请重新预览".into());
    }
    supports_transaction(parent)?;
    let path = wide(&target);
    // These arguments request a private local transaction with non-inheritable handles.
    let transaction = unsafe { CreateTransaction(null_mut(), null_mut(), 0, 0, 0, 12_000, null()) };
    if transaction == INVALID_HANDLE_VALUE || transaction.is_null() {
        return Err("无法启动 Windows 安全保存事务".into());
    }
    let result = (|| -> Result<(), String> {
        // Deny writes and deletion by other handles while checking and writing this file.
        let handle = unsafe {
            CreateFileTransactedW(
                path.as_ptr(),
                0xC000_0000,
                FILE_SHARE_READ,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
                transaction,
                null_mut(),
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return Err("Windows 无法安全打开原文".into());
        }
        let mut opened = unsafe { File::from_raw_handle(handle) };
        let info = opened.metadata().map_err(|_| "无法读取原文身份")?;
        if !info.is_file()
            || info.file_attributes() & (0x400 | 0x4000) != 0
            || identify(&opened).ok().as_ref() != Some(&preview.target)
        {
            return Err("原文身份已变化或文件卷不支持安全编辑".into());
        }
        let current = opened
            .try_clone()
            .and_then(|file| read_bounded(file, MAX_TEXT))
            .map_err(|_| "无法核对原文")?;
        if digest(&current) != preview.before {
            return Err("原文已变，请重新预览".into());
        }
        opened
            .seek(SeekFrom::Start(0))
            .and_then(|_| opened.write_all(preview.contents.as_bytes()))
            .and_then(|_| opened.set_len(preview.contents.len() as u64))
            .and_then(|_| opened.sync_all())
            .map_err(|_| "Windows 安全事务写入失败")?;
        drop(opened);
        guard()?;
        if unsafe { CommitTransaction(transaction) } == 0 {
            return Err("Windows 正文保存事务未能提交".into());
        }
        Ok(())
    })();
    let rolled_back = result.is_ok() || unsafe { RollbackTransaction(transaction) } != 0;
    unsafe { CloseHandle(transaction) };
    if !rolled_back {
        return Err("Windows 文件事务结果未确认，请核对原文和恢复副本".into());
    }
    result
}

pub(in crate::workspace::knowledge) fn pin_attachment(
    path: &Path,
) -> Result<(Vec<File>, File), String> {
    let parent = path.parent().ok_or("缺少附件目录")?;
    let mut chain: Vec<_> = parent.ancestors().filter(|item| item.has_root()).collect();
    chain.reverse();
    let directories = chain.into_iter().map(pin).collect::<Result<Vec<_>, _>>()?;
    let opened = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "无法保护已复制附件")?;
    let info = opened.metadata().map_err(|_| "无法读取已复制附件的身份")?;
    if !info.is_file() || info.file_attributes() & 0x400 != 0 {
        return Err("已复制附件类型已变化".into());
    }
    Ok((directories, opened))
}

fn pin(path: &Path) -> Result<File, String> {
    let dir = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "无法保护知识页的父目录")?;
    let metadata = dir.metadata().map_err(|_| "无法核对知识页的父目录")?;
    if !metadata.is_dir() || metadata.file_attributes() & 0x400 != 0 {
        return Err("知识页所在目录包含重解析点".into());
    }
    Ok(dir)
}

fn supports_transaction(path: &Path) -> Result<(), String> {
    let mut volume = vec![0_u16; 32768];
    let absolute = wide(path);
    if unsafe { GetVolumePathNameW(absolute.as_ptr(), volume.as_mut_ptr(), volume.len() as u32) }
        == 0
    {
        return Err("无法确认知识库所在卷".into());
    }
    let mut filesystem = [0_u16; 32];
    let mut flags = 0_u32;
    let checked = unsafe {
        GetVolumeInformationW(
            volume.as_ptr(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            filesystem.as_mut_ptr(),
            filesystem.len() as u32,
        )
    };
    let end = filesystem
        .iter()
        .position(|value| *value == 0)
        .unwrap_or(filesystem.len());
    let ntfs = String::from_utf16_lossy(&filesystem[..end]).eq_ignore_ascii_case("NTFS");
    let local = matches!(unsafe { GetDriveTypeW(volume.as_ptr()) }, 2 | 3);
    if checked == 0 || !ntfs || !local || flags & 0x0020_0000 == 0 {
        return Err("Windows 安全保存需要支持事务的本地 NTFS 卷".into());
    }
    Ok(())
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}
