use super::preview::{denied, image_mime, SelectedImages};
use crate::file_identity::{identify, matches_directory, open_read_only, Identity};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use image::{ImageFormat, ImageReader};
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    error::Error,
    io::{Cursor, ErrorKind, Write},
    path::{Path, PathBuf},
};

pub(crate) const MAX_BYTES: usize = 25 * 1024 * 1024;

pub(crate) struct Root {
    dir: Dir,
    identity: Identity,
    path: PathBuf,
}

impl Root {
    pub(crate) fn open(path: &Path) -> Result<Self, Box<dyn Error>> {
        let file = open_read_only(path)?;
        let identity = identify(&file)?;
        if !file.metadata()?.is_dir() || !matches_directory(path, &identity) {
            return Err("会话剪贴板的应用资料目录不符".into());
        }
        Ok(Self {
            dir: Dir::from_std_file(file),
            identity,
            path: path.to_owned(),
        })
    }

    fn check(&self) -> Result<(), Box<dyn Error>> {
        if !matches_directory(&self.path, &self.identity) {
            return Err("会话剪贴板的应用资料目录已变化".into());
        }
        Ok(())
    }

    pub(crate) fn preview(&self, filename: &str) -> Result<super::preview::Preview, Box<dyn Error>> {
        let (id, extension) = filename.split_once('.').ok_or("剪贴板图片编号无效")?;
        if uuid::Uuid::parse_str(id).ok().map(|id| id.to_string()).as_deref() != Some(id)
            || !matches!(extension, "png" | "jpg" | "jpeg" | "webp" | "gif")
        {
            return Err("剪贴板图片编号无效".into());
        }
        self.check()?;
        let folder = self.path.join("conversation-clipboard");
        let directory = self.dir.open_dir_nofollow("conversation-clipboard")?;
        let folder_identity = identify(&directory.try_clone()?.into_std_file())?;
        if !matches_directory(&folder, &folder_identity) {
            return Err("会话剪贴板目录已变化".into());
        }
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = directory.open_with(filename, &options)?.into_std();
        if !file.metadata()?.is_file() {
            return Err("剪贴板图片暂不可预览".into());
        }
        let preview = super::preview::read_selected_image(&folder.join(filename), &identify(&file)?)?;
        self.check()?;
        if !matches_directory(&folder, &folder_identity) {
            return Err("会话剪贴板目录已变化".into());
        }
        Ok(preview)
    }
}

pub(crate) fn save(
    root: &Root,
    images: &SelectedImages,
    thread: &str,
    name: &str,
    mime: &str,
    bytes: Vec<u8>,
) -> Result<Value, Box<dyn Error>> {
    let (extension, image, bytes) = content(name, mime, &bytes)?;
    root.check()?;
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    const FOLDER: &str = "conversation-clipboard";
    match root.dir.create_dir_with(FOLDER, &builder) {
        Ok(()) => (),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error.into()),
    }
    let directory = root.dir.open_dir_nofollow(FOLDER)?;
    let folder = root.path.join(FOLDER);
    let identity = identify(&directory.try_clone()?.into_std_file())?;
    root.check()?;
    if !matches_directory(&folder, &identity) {
        return Err("会话剪贴板目录已变化".into());
    }
    let filename = format!("{}.{}", uuid::Uuid::new_v4(), extension);
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = directory.open_with(&filename, &options)?;
    let owned = identify(&file.try_clone()?.into_std())?;
    let result = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = result {
        // Only discard the partial file created for this import.
        let mut read = OpenOptions::new();
        read.read(true).follow(FollowSymlinks::No);
        if directory
            .open_with(&filename, &read)
            .and_then(|file| identify(&file.into_std()))
            .ok()
            == Some(owned)
        {
            let _ = directory.remove_file(&filename);
        }
        return Err(error.into());
    }
    root.check()?;
    if !matches_directory(&folder, &identity) {
        return Err("会话剪贴板目录已变化，未附加文件".into());
    }
    let path = folder.join(filename);
    let kind = if image { "localImage" } else { "mention" };
    let mut attachment = json!({"type":kind,"path":path,"name":name});
    if image {
        if let Ok(token) = images.issue(thread, &path) {
            attachment["previewToken"] = json!(token.to_string());
        }
    }
    Ok(attachment)
}

fn content<'a>(
    name: &'a str,
    mime: &str,
    bytes: &'a [u8],
) -> Result<(String, bool, Cow<'a, [u8]>), Box<dyn Error>> {
    if name.trim().is_empty()
        || name.chars().count() > 180
        || name == "."
        || name
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | ':'))
        || denied(name)
    {
        return Err("剪贴板文件名无效或属于受保护资料".into());
    }
    if mime.len() > 120 || bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err("剪贴板文件为空或超过 25 MiB".into());
    }
    let original = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if let Some(format) = image_mime(bytes).and_then(|mime| mime.strip_prefix("image/")) {
        return Ok((
            if format == "jpeg" { "jpg" } else { format }.into(),
            true,
            Cow::Borrowed(bytes),
        ));
    }
    let mime = mime.to_ascii_lowercase();
    if mime.starts_with("image/")
        || matches!(
            original.as_str(),
            "tiff" | "tif" | "bmp" | "heic" | "png" | "jpeg" | "jpg" | "webp" | "gif"
        )
    {
        let format = match image::guess_format(bytes) {
            Ok(format @ (ImageFormat::Tiff | ImageFormat::Bmp)) => format,
            _ => return Err("剪贴板图片格式无法读取，请先转换为 PNG".into()),
        };
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(8192);
        limits.max_image_height = Some(8192);
        limits.max_alloc = Some(128 * 1024 * 1024);
        reader.limits(limits);
        let mut png = Cursor::new(Vec::new());
        reader.decode()?.write_to(&mut png, ImageFormat::Png)?;
        if png.get_ref().len() > MAX_BYTES {
            return Err("转换后的剪贴板图片超过 25 MiB".into());
        }
        return Ok(("png".into(), true, Cow::Owned(png.into_inner())));
    }
    let extension = match mime.as_str() {
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "text/csv" => "csv",
        "application/json" => "json",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        _ if !original.is_empty()
            && original.len() <= 16
            && original.bytes().all(|byte| byte.is_ascii_alphanumeric()) =>
        {
            &original
        }
        _ => "bin",
    };
    Ok((extension.into(), false, Cow::Borrowed(bytes)))
}

#[test]
fn clipboard_import_uses_safe_file_names_and_uses_the_real_image_signature() {
    assert!(content("../账单.txt", "text/plain", b"note").is_err());
    assert!(content(".env.local", "text/plain", b"note").is_err());
    assert!(content("伪造.png", "image/png", b"note").is_err());
    assert!(content("空.txt", "", b"").is_err());
    assert_eq!(
        content("附录.pdf", "application/pdf", b"note").unwrap().0,
        "pdf"
    );
    let (extension, image, _) = content("截图", "", b"\x89PNG\r\n\x1a\n").unwrap();
    assert_eq!((extension.as_str(), image), ("png", true));
}

#[test]
fn clipboard_preview_reopens_saved_image() {
    let profile = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(profile.path()).unwrap();
    let root = Root::open(&path).unwrap();
    let images = SelectedImages::open(&path);
    let png = b"\x89PNG\r\n\x1a\n".to_vec();
    let saved = save(&root, &images, "", "截图.png", "image/png", png.clone()).unwrap();
    let filename = Path::new(saved["path"].as_str().unwrap()).file_name().unwrap().to_str().unwrap();
    let super::preview::Preview::Image { mime, bytes } = root.preview(filename).unwrap() else {
        panic!("已保存的截图应返回图片预览");
    };
    assert_eq!(mime, "image/png");
    assert_eq!(bytes, png);
    assert!(root.preview("不存在.png").is_err());
}

#[test]
fn imported_draft_image_can_be_previewed_again_without_access_to_other_files() {
    let fixture = tempfile::tempdir().unwrap();
    let directory = dunce::canonicalize(fixture.path()).unwrap();
    let images = SelectedImages::open(&directory);
    let mut png = Cursor::new(Vec::new());
    image::RgbaImage::new(1, 1).write_to(&mut png, ImageFormat::Png).unwrap();
    let png = png.into_inner();
    let root = Root::open(&directory).unwrap();
    let imported = save(&root, &images, "", "草稿.png", "image/png", png.clone()).unwrap();
    assert!(imported.get("previewToken").is_none());
    let filename = Path::new(imported["path"].as_str().unwrap()).file_name().unwrap().to_str().unwrap();
    let reopened = Root::open(&directory).unwrap();
    assert!(matches!(reopened.preview(filename).unwrap(), super::preview::Preview::Image { bytes, .. } if bytes == png));
    assert!(reopened.preview("../草稿.png").is_err());
    assert!(reopened.preview("ordinary.png").is_err());
    #[cfg(unix)]
    {
        let link = format!("{}.png", uuid::Uuid::new_v4());
        std::os::unix::fs::symlink(imported["path"].as_str().unwrap(), directory.join("conversation-clipboard").join(&link)).unwrap();
        assert!(reopened.preview(&link).is_err());
    }
}

#[test]
fn saved_clipboard_file_can_be_read_back_without_replacing_an_earlier_import() {
    let fixture = tempfile::tempdir().unwrap();
    let fixture = dunce::canonicalize(fixture.path()).unwrap();
    let source = fixture.join("app");
    std::fs::create_dir(&source).unwrap();
    let images = SelectedImages::open(&source);
    let thread = "00000000-0000-4000-8000-000000000001";
    let root = Root::open(&source).unwrap();
    let first = save(
        &root,
        &images,
        thread,
        "文稿.txt",
        "text/plain",
        b"first".to_vec(),
    )
    .unwrap();
    let second = save(
        &root,
        &images,
        thread,
        "文稿.txt",
        "text/plain",
        b"second".to_vec(),
    )
    .unwrap();
    assert_eq!(first["type"], "mention");
    assert_ne!(first["path"], second["path"]);
    assert_eq!(
        std::fs::read(first["path"].as_str().unwrap()).unwrap(),
        b"first"
    );
    assert_eq!(
        std::fs::read(second["path"].as_str().unwrap()).unwrap(),
        b"second"
    );
    std::fs::rename(&source, fixture.join("original-app")).unwrap();
    std::fs::create_dir(&source).unwrap();
    assert!(save(
        &root,
        &images,
        thread,
        "文稿.txt",
        "text/plain",
        b"third".to_vec()
    )
    .is_err());
    assert!(!source.join("conversation-clipboard").exists());
}
