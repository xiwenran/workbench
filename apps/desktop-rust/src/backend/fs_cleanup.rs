#![cfg(target_os = "macos")]

use crate::file_identity::Identity;
use objc2::rc::Retained;
use objc2_foundation::{NSFileManager, NSString, NSURL};
use std::{os::unix::fs::MetadataExt, path::PathBuf};

pub(crate) fn file_reference(identity: &Identity) -> Result<Retained<NSURL>, String> {
    recycle_reference(identity, false)
}

pub(crate) fn recycle_reference(
    identity: &Identity,
    directory: bool,
) -> Result<Retained<NSURL>, String> {
    let by_id = format!("/.vol/{}/{}", identity.device, identity.inode);
    let meta =
        std::fs::metadata(&by_id).map_err(|_| "此磁盘无法按文件身份移入废纸篓，原文件保留")?;
    if !(if directory { meta.is_dir() } else { meta.is_file() })
        || meta.dev() != identity.device
        || meta.ino() != identity.inode
    {
        return Err("文件身份无法确认，原文件保留".into());
    }
    let id_url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&by_id), directory);
    id_url
        .fileReferenceURL()
        .filter(|url| url.isFileReferenceURL())
        .ok_or_else(|| "系统无法绑定文件引用，原文件保留".into())
}

pub(crate) fn resolved_path(url: &NSURL) -> Option<PathBuf> {
    Some(PathBuf::from(url.filePathURL()?.path()?.to_string()))
}

pub(crate) fn system_recycle(reference: &NSURL) -> Result<(), String> {
    let mut destination = None;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(reference, Some(&mut destination))
        .map_err(|_| "移入废纸篓的结果待核对")?;
    let destination = destination.as_deref().and_then(resolved_path);
    if destination.is_none() || resolved_path(reference) != destination {
        return Err("废纸篓未返回文件位置，请核对移动结果".into());
    }
    Ok(())
}
