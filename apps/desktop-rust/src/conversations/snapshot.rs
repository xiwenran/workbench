use super::{
    clipboard_file::MAX_BYTES,
    preview::{denied, image_mime, SelectedImages},
};
use crate::file_identity::{identify, matches_directory, open_read_only};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions, OpenOptionsExt};
use image::{ImageFormat, ImageReader, Limits};
use serde_json::{json, Value};
use std::{
    error::Error,
    io::{Cursor, ErrorKind, Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

static CAPTURING: AtomicBool = AtomicBool::new(false);

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SnapshotWindow {
    pub id: u32,
    pub pid: u32,
    pub name: String,
}

pub(crate) fn windows() -> Result<Vec<SnapshotWindow>, Box<dyn Error>> {
    use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType};
    use objc2_core_graphics::*;
    if !unsafe { CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() } {
        return Err("请允许工作台使用系统屏幕录制权限，再选择应用窗口".into());
    }
    let entries = CGWindowListCopyWindowInfo(
        CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements, 0
    ).ok_or("未取得应用窗口列表")?;
    // This API returns an array of CoreFoundation dictionaries with string keys.
    let entries = unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(entries) };
    Ok(entries.iter().filter_map(|value| {
        let row = value.downcast::<CFDictionary>().ok()?;
        let row = unsafe { CFRetained::cast_unchecked::<CFDictionary<CFString, CFType>>(row) };
        let get = |key: &CFString| row.get(key);
        let number = |key| get(key)?.downcast::<CFNumber>().ok()?.as_i64();
        let string = |key| get(key)?.downcast::<CFString>().ok().map(|text| text.to_string());
        let (id, pid, layer, owner, title) = unsafe { (
            u32::try_from(number(kCGWindowNumber)?).ok()?,
            u32::try_from(number(kCGWindowOwnerPID)?).ok()?,
            number(kCGWindowLayer)?,
            string(kCGWindowOwnerName)?,
            string(kCGWindowName).filter(|name| !name.trim().is_empty()),
        ) };
        if layer != 0 || !matches!(id, 1..) || pid == std::process::id() || owner.trim().is_empty() {
            return None;
        }
        let name = title.map_or(owner.clone(), |title| format!("{owner} — {title}"));
        Some(SnapshotWindow { id, pid, name: name.chars().filter(|ch| !ch.is_control()).take(180).collect() })
    }).take(120).collect())
}

pub(crate) fn capture(choice: Option<SnapshotWindow>) -> Result<Option<Vec<u8>>, Box<dyn Error>> {
    struct Selection;
    impl Drop for Selection {
        fn drop(&mut self) {
            CAPTURING.store(false, Ordering::Release);
        }
    }
    if CAPTURING.swap(true, Ordering::AcqRel) {
        return Err("请先完成当前窗口选择".into());
    }
    let _selection = Selection;
    if !unsafe { CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() } {
        return Err("请允许工作台使用系统屏幕录制权限，再选择应用窗口".into());
    }
    let temp = tempfile::Builder::new()
        .prefix("workbench-snapshot-")
        .tempdir()?;
    let path = temp.path().join("snapshot.png");
    let mut command = Command::new("/usr/sbin/screencapture");
    if let Some(choice) = &choice {
        if !windows()?.iter().any(|window| window.id == choice.id && window.pid == choice.pid) {
            return Err("窗口已关闭或已变化，请重新选择".into());
        }
        command.args(["-l", &choice.id.to_string()]);
    } else {
        command.args(["-i", "-w"]);
    }
    let mut picker = command.args(["-o", "-x", "-t", "png"])
        .arg(&path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(120);
    let status = loop {
        if let Some(status) = picker.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = picker.kill();
            picker.wait()?;
            return Err("窗口选择超时，请重新打开应用快照".into());
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    if let Some(choice) = &choice {
        if !windows()?.iter().any(|window| window.id == choice.id && window.pid == choice.pid) {
            return Err("窗口在读取快照时关闭或变化，请重新选择".into());
        }
    }
    let input = match open_read_only(&path) {
        Ok(input) if input.metadata()?.is_file() && status.success() => input,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        _ => return Err("应用快照未完整生成".into()),
    };
    let mut bytes = Vec::new();
    input.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    preview(&bytes).map(Some)
}

fn preview(bytes: &[u8]) -> Result<Vec<u8>, Box<dyn Error>> {
    if bytes.len() > MAX_BYTES || image_mime(bytes) != Some("image/png") {
        return Err("应用快照格式无效或超过 25 MiB".into());
    }
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let mut png = Cursor::new(Vec::new());
    reader
        .decode()?
        .thumbnail(1280, 900)
        .write_to(&mut png, ImageFormat::Png)?;
    Ok(png.into_inner())
}

pub(crate) fn save(
    path: &Path,
    bytes: &[u8],
    thread: &str,
    draft_owner: Option<&str>,
    images: &SelectedImages,
) -> Result<Value, Box<dyn Error>> {
    if bytes.len() > MAX_BYTES || image_mime(bytes) != Some("image/png") {
        return Err("请选择有效的 PNG 图片".into());
    }
    if !path.is_absolute()
        || path.to_str().is_none_or(denied)
        || !path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
    {
        return Err("请选择可用的 PNG 图片保存路径".into());
    }
    let folder = dunce::canonicalize(path.parent().ok_or("图片保存目录无效")?)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("图片文件名无效")?;
    let target = folder.join(name);
    if target.to_str().is_none_or(denied) {
        return Err("所选图片目录属于受保护资料".into());
    }
    let dir = open_read_only(&folder)?;
    let identity = identify(&dir)?;
    if !dir.metadata()?.is_dir() || !matches_directory(&folder, &identity) {
        return Err("图片保存目录已变化".into());
    }
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .mode(0o600)
        .follow(FollowSymlinks::No);
    let mut file = Dir::from_std_file(dir).open_with(name, &options)?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "图片未完整保存，请检查刚选择的文件")?;
    if !matches_directory(&folder, &identity) {
        return Err("图片保存目录已变化，图片未加入草稿".into());
    }
    let token = images
        .issue_for_composer(thread, draft_owner, &target)
        .ok()
        .map(|token| token.to_string());
    Ok(json!({"type":"localImage","path":target,"name":name,"previewToken":token}))
}

#[test]
fn snapshot_keeps_the_selected_png_and_never_replaces_an_existing_file() {
    let mut source = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(1600, 1000)
        .write_to(&mut source, ImageFormat::Png)
        .unwrap();
    let png = preview(source.get_ref()).unwrap();
    let image = image::load_from_memory(&png).unwrap();
    assert_eq!((image.width(), image.height()), (1280, 800));
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    let images = SelectedImages::open(&root);
    let output = root.join("窗口截图.png");
    let thread = "00000000-0000-4000-8000-000000000001";
    let attachment = save(&output, &png, thread, None, &images).unwrap();
    assert_eq!(attachment["type"], "localImage");
    assert!(save(&output, &png, thread, None, &images).is_err());
    assert_eq!(std::fs::read(output).unwrap(), png);
    let draft_path = root.join("草稿.png");
    let owner = "new:/fixture";
    let draft = save(&draft_path, &png, "", Some(owner), &images).unwrap();
    let token = draft["previewToken"].as_str().unwrap();
    let restarted = SelectedImages::open(&root);
    assert!(restarted.read_draft(owner, token).is_ok());
    assert_eq!(images.issue_for_composer("", Some(owner), &draft_path).unwrap().to_string(), token);
    assert!(images.read_draft(owner, token).is_ok());
    assert!(restarted.read_draft("new:other", token).is_err());
    assert!(images.read(thread, token).is_err());
    assert!(images.read_path(thread, draft_path.to_str().unwrap()).unwrap().is_none());
    assert!(images.adopt_sent_draft_image(thread, "new:other", token, &draft_path).is_err());
    images.adopt_sent_draft_image(thread, owner, token, &draft_path).unwrap();
    assert!(images.read_path(thread, draft_path.to_str().unwrap()).unwrap().is_some());
    assert!(images.read_draft(owner, token).is_err());
    let canceled = images.issue_for_composer("", Some(owner), &draft_path).unwrap().to_string();
    images.discard_draft(owner, &canceled).unwrap();
    assert!(images.adopt_sent_draft_image(thread, owner, &canceled, &draft_path).is_err());
    assert!(images.read_path(thread, draft_path.to_str().unwrap()).unwrap().is_some());
}
