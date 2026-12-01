use super::*;
use std::{fs::OpenOptions, process::Command};

const OCCUPIED: Failure = (StatusCode::CONFLICT, "视频项目占用待核对，请先结束原任务");

pub(super) struct OwnedLock {
    path: PathBuf,
    identity: Identity,
}

impl Drop for OwnedLock {
    fn drop(&mut self) {
        if open_read_only(&self.path)
            .and_then(|file| identify(&file))
            .ok()
            .as_ref()
            == Some(&self.identity)
            && fs::remove_file(&self.path).is_err()
        {
            eprintln!("视频占用释放失败");
        }
    }
}

pub(super) fn acquire(root: &Path) -> Result<OwnedLock, Failure> {
    acquire_named(root, ".write-lock")
}

pub(super) fn execution(root: &Path) -> Result<OwnedLock, Failure> {
    acquire_named(root, ".execution-lock")
}

fn acquire_named(root: &Path, name: &str) -> Result<OwnedLock, Failure> {
    let path = root.join(name);
    let host = hostname()?;
    for _ in 0..2 {
        match create(&path) {
            Ok((lock, mut file)) => {
                let owner = json!({"pid":std::process::id(),"host":host,"nonce":Uuid::new_v4().to_string()});
                serde_json::to_writer(&mut file, &owner).map_err(|_| WRITE_FAILED)?;
                file.sync_all().map_err(|_| WRITE_FAILED)?;
                return Ok(lock);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let (_guard, _file) =
                    create(&root.join(format!("{name}.recovery"))).map_err(|_| OCCUPIED)?;
                let owner = match open_file(root, name) {
                    Ok(file) => file,
                    Err(MISSING) => continue,
                    Err(_) => return Err(OCCUPIED),
                };
                let identity = identify(&owner).map_err(|_| OCCUPIED)?;
                let data: Value = serde_json::from_reader(io::BufReader::new(owner.take(8192)))
                    .map_err(|_| OCCUPIED)?;
                let pid = data["pid"]
                    .as_u64()
                    .filter(|pid| (1..=i32::MAX as u64).contains(pid))
                    .ok_or(OCCUPIED)? as u32;
                let current_host = data["host"].as_str().ok_or(OCCUPIED)?;
                let same_host = current_host == host
                    || (cfg!(windows) && current_host.eq_ignore_ascii_case(&host));
                if !same_host || !crate::conversations::recovery::process_exited(pid) {
                    return Err(OCCUPIED);
                }
                let current = open_file(root, name)
                    .and_then(|file| identify(&file).map_err(file_error))
                    .map_err(|_| OCCUPIED)?;
                if current != identity || fs::remove_file(&path).is_err() {
                    return Err(OCCUPIED);
                }
            }
            Err(_) => return Err(WRITE_FAILED),
        }
    }
    Err(OCCUPIED)
}

fn create(path: &Path) -> io::Result<(OwnedLock, File)> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    let identity = identify(&file)?;
    Ok((
        OwnedLock {
            path: path.into(),
            identity,
        },
        file,
    ))
}

fn hostname() -> Result<String, Failure> {
    #[cfg(unix)]
    let mut command = Command::new("/bin/hostname");
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot").ok_or(WRITE_FAILED)?;
        let mut command = Command::new(PathBuf::from(root).join("System32/hostname.exe"));
        command.creation_flags(0x08000000);
        command
    };
    let output = command.output().map_err(|_| WRITE_FAILED)?;
    if !output.status.success() {
        return Err(WRITE_FAILED);
    }
    let host = std::str::from_utf8(&output.stdout)
        .map_err(|_| WRITE_FAILED)?
        .trim();
    if host.is_empty() {
        return Err(WRITE_FAILED);
    }
    Ok(host.to_owned())
}

pub(super) fn assert_legacy_render_settled(root: &Path) -> Result<(), Failure> {
    let path = root.join("renders");
    match open_directory(&path) {
        Err(MISSING) => return Ok(()),
        result => result?,
    }
    let host = hostname()?;
    for file in fs::read_dir(&path).map_err(file_error)? {
        let file = file.map_err(file_error)?;
        let Some(name) = file
            .file_name()
            .into_string()
            .ok()
            .filter(|name| name.starts_with("active-") && name.ends_with(".json"))
        else {
            continue;
        };
        let data: Value =
            serde_json::from_reader(open_file(&path, &name)?.take(8192)).map_err(|_| OCCUPIED)?;
        let pid = data["pid"]
            .as_u64()
            .filter(|pid| (1..=i32::MAX as u64).contains(pid))
            .ok_or(OCCUPIED)? as u32;
        if data["host"].as_str() != Some(host.as_str())
            || !crate::conversations::recovery::process_exited(pid)
        {
            return Err(OCCUPIED);
        }
    }
    Ok(())
}
