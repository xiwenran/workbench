use super::{ingest, open_file, trash, writes, Workspace};
use crate::file_identity::{identify, Identity};
use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use serde_json::{json, Value};
use std::{
    error::Error,
    io,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[allow(dead_code)]
pub(crate) struct Target {
    project: String,
    path: PathBuf,
    root: Dir,
    identity: Identity,
}

#[allow(dead_code)]
impl Target {
    pub(crate) fn open(workspace: &Workspace, project: &str) -> Result<Self, Box<dyn Error>> {
        let (_, path, root) = ingest::project_directory(workspace, project)?;
        let identity = directory_id(&root)?;
        Ok(Self {
            project: project.into(),
            path,
            root,
            identity,
        })
    }

    pub(crate) fn save(
        &self,
        workspace: &Workspace,
        tool: &str,
        prefix: &str,
        extension: &str,
        bytes: &[u8],
    ) -> Result<Value, Box<dyn Error>> {
        let (_, registered, _) = ingest::project_directory(workspace, &self.project)?;
        if registered != self.path || !trash::current_directory(&self.path, &self.identity) {
            return Err("项目目录已变化，请重新运行工具".into());
        }
        let root = writes::ensure_dir(&self.root, "text-tools")?;
        let destination = writes::ensure_dir(&root, tool)?;
        let path = self.path.join("text-tools").join(tool);
        let identity = directory_id(&destination)?;
        if !trash::current_directory(&path, &identity) {
            return Err("工具结果目录已变化".into());
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
        let mut stamp = now;
        let name = loop {
            let name = format!("{prefix}-{stamp}.{extension}");
            match destination.symlink_metadata(&name) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => break name,
                Err(error) => return Err(error.into()),
                Ok(_) => stamp += 1,
            }
        };
        write_scoped_new(
            &destination,
            &path,
            &name,
            bytes,
            || {
                if trash::current_directory(&path, &identity) {
                    Ok(())
                } else {
                    Err(io::Error::other("工具结果目录已变化"))
                }
            },
            || Ok(()),
        )?;
        Ok(json!({"outputPath":path.join(&name),"fileName":name,
            "projectId":self.project,"id":format!("text-tool::{tool}::{name}")}))
    }
}

pub(crate) fn write_scoped_new(
    destination: &Dir,
    path: &Path,
    name: &str,
    bytes: &[u8],
    verify: impl Fn() -> io::Result<()>,
    commit: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    write_scoped_file(
        destination,
        path,
        name,
        bytes,
        verify,
        commit,
        ingest::create,
    )
    .map(|_| ())
}

#[allow(dead_code)]
pub(crate) fn write_scoped_private(
    destination: &Dir,
    path: &Path,
    name: &str,
    bytes: &[u8],
    verify: impl Fn() -> io::Result<()>,
) -> io::Result<Identity> {
    write_scoped_file(
        destination,
        path,
        name,
        bytes,
        verify,
        || Ok(()),
        ingest::create_private,
    )
}

fn write_scoped_file(
    destination: &Dir,
    path: &Path,
    name: &str,
    bytes: &[u8],
    verify: impl Fn() -> io::Result<()>,
    commit: impl FnOnce() -> io::Result<()>,
    create: fn(&Dir, &str, &[u8]) -> io::Result<()>,
) -> io::Result<Identity> {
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
        if !trash::current_directory(&path.join(&stage_name), &staged_id) {
            return Err(io::Error::other("结果暂存目录已变化"));
        }
        commit()?;
        ingest::move_record(&stage, destination, name)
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
            ingest::move_record(destination, &stage, name)?;
            let candidate = open_file(&stage, Path::new(name))
                .and_then(|opened| identify(&opened))
                .ok();
            if candidate.as_ref() == Some(&file) {
                remove_staged_file(&stage, name, &file)?;
                return Err(io::Error::other("结果目录已变化，本次文件已撤回"));
            } else if ingest::move_record(&stage, destination, name).is_err() {
                let location = stage_location(&stage).unwrap_or_else(|| PathBuf::from(&stage_name));
                return Err(io::Error::other(format!(
                    "原位置已被占用，文件保留在 {}",
                    location.join(&name).display()
                )));
            }
        }
        let _ = stage.remove_open_dir();
        return Err(io::Error::other("结果目录已变化，请核对项目文件"));
    }
    let _ = stage.remove_open_dir();
    Ok(file)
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
            if trash::current_directory(&original, &identity) {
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

fn directory_id(dir: &Dir) -> io::Result<Identity> {
    identify(&dir.try_clone()?.into_std_file())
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
