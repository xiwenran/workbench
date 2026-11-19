use std::error::Error;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const PROFILE_ID: &str = "workbench-tauri-candidate-v1\n";

pub(crate) struct ProductionProfile {
    pub home: PathBuf,
    pub app_data: PathBuf,
    pub codex_home: PathBuf,
    pub projects: PathBuf,
    pub webview: PathBuf,
    pub lock: File,
}

pub(crate) fn production_profile(home: PathBuf) -> Result<ProductionProfile, Box<dyn Error>> {
    let home = existing_directory(home)?;
    let app_data = existing_directory(home.join(".config/content-workbench"))?;
    let codex_home = existing_directory(app_data.join("codex"))?;
    existing_directory(app_data.join("state"))?;
    let user_data = existing_directory(home.join("Library/Application Support/工作台"))?;
    let lock = private_file()
        .write(true)
        .create(true)
        .truncate(false)
        .open(user_data.join(".native-workbench.lock"))?;
    if !lock.metadata()?.is_file() {
        return Err("工作台正式版配置锁无效".into());
    }
    lock.try_lock().map_err(|_| "工作台正式版已在运行")?;
    let webview = safe_subdir(&user_data, "native-webview")?;
    let projects = home.join("Documents/内容工作台");
    Ok(ProductionProfile { home, app_data, codex_home, projects, webview, lock })
}

fn existing_directory(path: PathBuf) -> Result<PathBuf, Box<dyn Error>> {
    let metadata = fs::symlink_metadata(&path)?;
    if !metadata.is_dir() || dunce::canonicalize(&path)? != path {
        return Err(format!("工作台原目录无效：{}", path.display()).into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err("工作台原目录的归属不匹配".into());
        }
    }
    Ok(path)
}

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

#[cfg(test)]
#[test]
fn production_profile_reuses_the_old_workbench_and_locks_one_process() {
    let fixture = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(fixture.path()).unwrap();
    let data = home.join(".config/content-workbench");
    let old_user_data = home.join("Library/Application Support/工作台");
    fs::create_dir_all(data.join("codex/sessions")).unwrap();
    fs::create_dir_all(data.join("state")).unwrap();
    fs::create_dir_all(&old_user_data).unwrap();
    fs::write(data.join("state/settings.json"), b"{}").unwrap();
    assert!(production_profile(home.join("missing")).is_err());

    let profile = production_profile(home.clone()).unwrap();
    assert_eq!(profile.app_data, data);
    assert_eq!(profile.codex_home, data.join("codex"));
    assert_eq!(profile.projects, home.join("Documents/内容工作台"));
    assert_eq!(profile.webview, old_user_data.join("native-webview"));
    assert_eq!(fs::read(data.join("state/settings.json")).unwrap(), b"{}");
    assert!(production_profile(home.clone()).is_err());
    drop(profile);
    assert!(production_profile(home).is_ok());
}
