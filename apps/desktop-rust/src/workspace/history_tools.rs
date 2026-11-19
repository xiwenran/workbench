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

pub(crate) struct Target {
    project: String,
    path: PathBuf,
    root: Dir,
    identity: Identity,
}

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
        ingest::create(&stage, &name, bytes)?;
        let file = identify(&open_file(&stage, Path::new(&name))?)?;
        if !trash::current_directory(&path, &identity)
            || !trash::current_directory(&path.join(&stage_name), &staged_id)
        {
            return Err("工具结果目录已变化".into());
        }
        ingest::move_record(&stage, &destination, &name)?;
        let current = open_file(&destination, Path::new(&name))
            .and_then(|output| identify(&output))
            .ok();
        if !trash::current_directory(&path, &identity) || current.as_ref() != Some(&file) {
            if current.as_ref() == Some(&file) {
                ingest::move_record(&destination, &stage, &name)?;
                let candidate = open_file(&stage, Path::new(&name))
                    .and_then(|opened| identify(&opened))
                    .ok();
                if candidate.as_ref() == Some(&file) {
                    stage.remove_file(&name)?;
                } else if ingest::move_record(&stage, &destination, &name).is_err() {
                    let location =
                        stage_location(&stage).unwrap_or_else(|| PathBuf::from(&stage_name));
                    return Err(format!(
                        "原位置已被占用，文件保留在 {}",
                        location.join(&name).display()
                    )
                    .into());
                }
            }
            let _ = stage.remove_open_dir();
            return Err("结果目录已变化，请核对项目文件".into());
        }
        let _ = stage.remove_open_dir();
        Ok(json!({"outputPath":path.join(&name),"fileName":name,
            "projectId":self.project,"id":format!("text-tool::{tool}::{name}")}))
    }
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
