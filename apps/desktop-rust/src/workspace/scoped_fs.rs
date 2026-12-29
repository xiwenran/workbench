use crate::file_identity::{identify, open_read_only, Identity};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use std::{
    fs::File,
    io::{self, Write},
    path::{Path, PathBuf},
};

pub(crate) fn open_file(root: &Dir, path: &Path) -> io::Result<File> {
    let dir = directory(
        root,
        path.parent()
            .ok_or_else(|| io::Error::other("成品路径无效"))?,
    )?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = dir
        .open_with(
            path.file_name()
                .ok_or_else(|| io::Error::other("成品文件名无效"))?,
            &options,
        )?
        .into_std();
    if !file.metadata()?.is_file() || identify(&file)?.links != 1 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "成品文件类型不支持",
        ));
    }
    Ok(file)
}

pub(in crate::workspace) fn current_directory(path: &Path, identity: &Identity) -> bool {
    dunce::canonicalize(path).ok().as_deref() == Some(path)
        && open_read_only(path)
            .and_then(|file| identify(&file))
            .is_ok_and(|actual| actual.device == identity.device && actual.inode == identity.inode)
}

pub(in crate::workspace) fn move_record(from: &Dir, to: &Dir, name: &str) -> io::Result<()> {
    move_record_as(from, to, name, name)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn move_record_as(from: &Dir, to: &Dir, name: &str, destination: &str) -> io::Result<()> {
    crate::file_identity::rename_relative_noclobber_to(
        from,
        to,
        std::ffi::OsStr::new(name),
        std::ffi::OsStr::new(destination),
    )
}

#[cfg(windows)]
fn move_record_as(from: &Dir, to: &Dir, name: &str, destination: &str) -> io::Result<()> {
    use cap_std::fs::OpenOptionsExt;
    let mut options = OpenOptions::new();
    options
        .read(true)
        .follow(FollowSymlinks::No)
        .access_mode(0x8000_0000 | 0x0001_0000);
    let file = from.open_with(name, &options)?.into_std();
    crate::file_identity::rename_open_noclobber(&file, to, std::ffi::OsStr::new(destination))
}

pub(crate) fn publishing_images(root: &Dir, artifact: &str) -> io::Result<Vec<PathBuf>> {
    let paths = publishing_image_names(root, artifact, &[])?;
    for image in &paths {
        open_file(root, image)?;
    }
    Ok(paths)
}

/// Resolve the same ordered artifact inventory during a backup preview, before its files exist.
pub(crate) fn publishing_image_names(
    root: &Dir,
    artifact: &str,
    incoming: &[&Path],
) -> io::Result<Vec<PathBuf>> {
    let names = |directory: &Path| -> io::Result<Vec<String>> {
        let mut names = entries(root, directory, false)?;
        names.extend(
            incoming
                .iter()
                .filter(|file| file.parent() == Some(directory))
                .filter_map(|file| file.file_name()?.to_str())
                .filter(|name| visible_entry_name(name))
                .map(str::to_owned),
        );
        names.sort();
        names.dedup();
        Ok(names)
    };
    let paths = if let Some(text) = artifact.strip_prefix("text-tool::") {
        let (tool, name) = text.split_once("::").ok_or_else(invalid_artifact)?;
        let segment = |value: &str| {
            let mut components = Path::new(value).components();
            matches!(components.next(), Some(std::path::Component::Normal(_)))
                && components.next().is_none()
                && !value.contains(['/', '\\', ':'])
        };
        if !segment(tool) || !segment(name) || !visible_entry_name(tool) || !visible_entry_name(name)
        {
            return Err(invalid_artifact());
        }
        let tools = Path::new("text-tools");
        let directory = tools.join(tool);
        if !entries(root, tools, true)?.iter().any(|entry| entry == tool)
            && !incoming
                .iter()
                .any(|file| file.parent() == Some(directory.as_path()))
        {
            return Err(invalid_artifact());
        }
        if !names(&directory)?.iter().any(|entry| entry == name) {
            return Err(invalid_artifact());
        }
        vec![directory.join(name)]
    } else {
        let (tool, timestamp) = artifact
            .strip_prefix("visual:")
            .unwrap_or(artifact)
            .rsplit_once("::")
            .ok_or_else(invalid_artifact)?;
        let timestamp = parse_timestamp(timestamp).ok_or_else(invalid_artifact)?;
        let folder = Path::new("visuals");
        names(folder)?
            .into_iter()
            .filter(|name| visual_key(name) == Some((tool, timestamp)))
            .map(|name| folder.join(name))
            .collect()
    };
    let images = paths
        .into_iter()
        .filter(|path| image_mime(path).is_some())
        .collect::<Vec<_>>();
    if images.is_empty() {
        return Err(invalid_artifact());
    }
    Ok(images)
}

pub(crate) fn publishing_image(
    root: &Dir,
    artifact: &str,
    index: usize,
) -> io::Result<(PathBuf, File)> {
    let paths = publishing_images(root, artifact)?;
    let path = paths.get(index).ok_or_else(invalid_artifact)?;
    Ok((path.clone(), open_file(root, path)?))
}

pub(crate) fn write_scoped_new(
    destination: &Dir,
    path: &Path,
    name: &str,
    bytes: &[u8],
    verify: impl Fn() -> io::Result<()>,
    commit: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let stage_name = format!(".tool-{}", uuid::Uuid::new_v4().simple());
    #[cfg(unix)]
    {
        use cap_std::fs::{DirBuilder, DirBuilderExt};
        destination.create_dir_with(&stage_name, DirBuilder::new().mode(0o700))?;
    }
    #[cfg(not(unix))]
    destination.create_dir(&stage_name)?;
    let stage = destination.open_dir_nofollow(&stage_name)?;
    let staged_id = directory_id(&stage)?;
    create(&stage, name, bytes)?;
    let file = identify(&open_file(&stage, Path::new(name))?)?;
    let publish = (|| {
        verify()?;
        if !current_directory(&path.join(&stage_name), &staged_id) {
            return Err(io::Error::other("结果暂存目录已变化"));
        }
        commit()?;
        move_record(&stage, destination, name)
    })();
    if let Err(error) = publish {
        remove_staged_file(&stage, name, &file)?;
        return Err(error);
    }
    let current = open_file(destination, Path::new(name))
        .and_then(|output| identify(&output))
        .ok();
    if verify().is_err() || current.as_ref() != Some(&file) {
        if current.as_ref() == Some(&file) {
            move_record(destination, &stage, name)?;
            let candidate = open_file(&stage, Path::new(name))
                .and_then(|opened| identify(&opened))
                .ok();
            if candidate.as_ref() == Some(&file) {
                remove_staged_file(&stage, name, &file)?;
                return Err(io::Error::other("结果目录已变化，本次文件已撤回"));
            } else if move_record(&stage, destination, name).is_err() {
                let location = stage_location(&stage).unwrap_or_else(|| PathBuf::from(&stage_name));
                return Err(io::Error::other(format!(
                    "原位置已被占用，文件保留在 {}",
                    location.join(name).display()
                )));
            }
        }
        let _ = stage.remove_open_dir();
        return Err(io::Error::other("结果目录已变化，请核对项目文件"));
    }
    let _ = stage.remove_open_dir();
    Ok(())
}

fn create(dir: &Dir, name: &str, data: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    let mut file = dir.open_with(name, &options)?;
    file.write_all(data)?;
    file.sync_all()
}

fn remove_staged_file(stage: &Dir, name: &str, expected: &Identity) -> io::Result<()> {
    let actual = identify(&open_file(stage, Path::new(name))?)?;
    if &actual != expected {
        return Err(io::Error::other("暂存文件已变化，请核对项目文件"));
    }
    stage.remove_file(name)?;
    let _ = stage.try_clone()?.remove_open_dir();
    Ok(())
}

fn directory(root: &Dir, path: &Path) -> io::Result<Dir> {
    path.iter().try_fold(root.try_clone()?, |dir, segment| {
        dir.open_dir_nofollow(segment)
    })
}

fn directory_id(dir: &Dir) -> io::Result<Identity> {
    identify(&dir.try_clone()?.into_std_file())
}

fn visible_entry_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.starts_with('.')
        && !name.contains(['\\', ':'])
        && !lower.contains("credentials")
        && !lower.contains("secrets")
        && !matches!(lower.as_str(), "auth.json" | "token.json" | "tokens.json")
        && !lower.ends_with(".key")
        && !lower.ends_with(".pem")
}

fn entries(root: &Dir, path: &Path, folders: bool) -> io::Result<Vec<String>> {
    let dir = match directory(root, path) {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut names = Vec::new();
    for entry in dir.entries()? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if (folders && kind.is_dir()) || (!folders && kind.is_file()) {
            if let Ok(name) = entry.file_name().into_string() {
                if visible_entry_name(&name) {
                    names.push(name);
                }
            }
        }
    }
    names.sort();
    Ok(names)
}

fn image_mime(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn parse_timestamp(value: &str) -> Option<u64> {
    (value.len() >= 10 && value.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| value.parse().ok())
        .flatten()
}

fn visual_key(name: &str) -> Option<(&str, u64)> {
    let (stem, _) = name.rsplit_once('.')?;
    let (head, suffix) = stem.rsplit_once('-')?;
    if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let (skill, time) = head.rsplit_once('-')?;
    Some((skill, parse_timestamp(time)?))
}

fn invalid_artifact() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "请选择当前项目的图片作品")
}

fn stage_location(dir: &Dir) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
        let file = dir.try_clone().ok()?.into_std_file();
        let mut buffer = [0u8; libc::PATH_MAX as usize];
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buffer.as_mut_ptr()) } == 0 {
            let end = buffer.iter().position(|byte| *byte == 0)?;
            if end > 0 {
                return Some(PathBuf::from(std::ffi::OsStr::from_bytes(&buffer[..end])));
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = dir;
    None
}

#[cfg(test)]
#[test]
fn scoped_new_file_is_withdrawn_if_its_directory_moves_during_commit() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let original = root.join("source-project/backgrounds");
    let moved = root.join("other-project/backgrounds");
    std::fs::create_dir_all(&original).unwrap();
    std::fs::create_dir_all(moved.parent().unwrap()).unwrap();
    std::fs::write(original.join("existing.png"), b"existing").unwrap();
    let dir = Dir::open_ambient_dir(&original, cap_std::ambient_authority()).unwrap();
    let identity = directory_id(&dir).unwrap();
    let result = write_scoped_new(
        &dir,
        &original,
        "generated.png",
        b"new file",
        || {
            if current_directory(&original, &identity) {
                Ok(())
            } else {
                Err(io::Error::other("项目目录已变化"))
            }
        },
        || std::fs::rename(&original, &moved),
    );
    assert!(result.unwrap_err().to_string().contains("已撤回"));
    assert_eq!(
        std::fs::read(moved.join("existing.png")).unwrap(),
        b"existing"
    );
    assert!(!moved.join("generated.png").exists());
}
