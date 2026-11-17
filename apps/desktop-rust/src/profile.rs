use std::error::Error;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const PROFILE_ID: &str = "workbench-tauri-candidate-v1\n";

pub fn isolated_profile(profile: PathBuf) -> Result<(PathBuf, File), Box<dyn Error>> {
    let parent = profile
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or("应提供独立配置的完整路径")?;
    let leaf = profile.file_name().ok_or("独立配置目录无效")?;
    let profile = dunce::canonicalize(parent)?.join(leaf);
    let marker = profile.join(".tauri-candidate");
    match fs::symlink_metadata(&profile) {
        Ok(metadata) if !metadata.is_dir() || dunce::canonicalize(&profile)? != profile => {
            return Err("独立配置目录不能指向其他位置".into())
        }
        Ok(_) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&profile)?;
            private_file()
                .write(true)
                .create_new(true)
                .open(&marker)?
                .write_all(PROFILE_ID.as_bytes())?;
        }
        Err(error) => return Err(error.into()),
    }
    if !fs::symlink_metadata(&marker)?.is_file() || dunce::canonicalize(&marker)? != marker {
        return Err("独立配置标识无效".into());
    }
    let mut identity = String::new();
    private_file()
        .read(true)
        .open(&marker)?
        .take(PROFILE_ID.len() as u64 + 1)
        .read_to_string(&mut identity)?;
    if identity != PROFILE_ID {
        return Err("只能使用工作台 Tauri 候选的独立配置目录".into());
    }
    let lock = private_file()
        .write(true)
        .create(true)
        .truncate(false)
        .open(profile.join(".active"))?;
    if !lock.metadata()?.is_file() {
        return Err("独立配置锁无效".into());
    }
    lock.try_lock()
        .map_err(|_| "此候选配置已由另一个进程使用")?;
    Ok((profile, lock))
}

fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    options
}

pub fn safe_subdir(profile: &Path, name: &str) -> Result<PathBuf, Box<dyn Error>> {
    let folder = dunce::canonicalize(profile)?.join(name);
    fs::create_dir_all(&folder)?;
    if dunce::canonicalize(&folder)? != folder {
        return Err("候选数据目录不能指向其他位置".into());
    }
    Ok(folder)
}
