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

pub(crate) fn production_profile() -> Result<ProductionProfile, Box<dyn Error>> {
    open_production_profile(system_legacy_paths()?)
}

struct LegacyPaths {
    home: PathBuf,
    app_data: PathBuf,
    user_data: PathBuf,
    projects: PathBuf,
}

fn system_legacy_paths() -> Result<LegacyPaths, Box<dyn Error>> {
    let home = system_home()?;
    #[cfg(target_os = "macos")]
    let (system_app_data, documents) = (
        home.join("Library/Application Support"),
        home.join("Documents"),
    );
    #[cfg(target_os = "linux")]
    let (system_app_data, documents) = (home.join(".config"), home.join("Documents"));
    #[cfg(windows)]
    let (system_app_data, documents) = {
        use windows_sys::Win32::UI::Shell::{FOLDERID_Documents, FOLDERID_RoamingAppData};
        (
            windows_known_folder(&FOLDERID_RoamingAppData)?,
            windows_known_folder(&FOLDERID_Documents)?,
        )
    };
    Ok(legacy_paths(
        home,
        system_app_data,
        documents,
        cfg!(target_os = "macos"),
    ))
}

fn legacy_paths(
    home: PathBuf,
    system_app_data: PathBuf,
    documents: PathBuf,
    macos: bool,
) -> LegacyPaths {
    let app_data = if macos {
        home.join(".config/content-workbench")
    } else {
        system_app_data.join("content-workbench")
    };
    LegacyPaths {
        home,
        app_data,
        user_data: system_app_data.join("工作台"),
        projects: documents.join("内容工作台"),
    }
}

fn open_production_profile(paths: LegacyPaths) -> Result<ProductionProfile, Box<dyn Error>> {
    let home = existing_directory(paths.home)?;
    let app_data = ensure_production_directory(paths.app_data)?;
    let codex_home = safe_subdir(&app_data, "codex")?;
    safe_subdir(&app_data, "state")?;
    let user_data = ensure_production_directory(paths.user_data)?;
    let lock = lock_production_profile(&user_data)?;
    let webview = safe_subdir(&user_data, "native-webview")?;
    Ok(ProductionProfile {
        home,
        app_data,
        codex_home,
        projects: paths.projects,
        webview,
        lock,
    })
}

fn ensure_production_directory(path: PathBuf) -> Result<PathBuf, Box<dyn Error>> {
    match fs::symlink_metadata(&path) {
        Ok(_) => existing_directory(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let expected = canonical_future(&path)?;
            fs::create_dir_all(&path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o700));
            }
            let verified = existing_directory(path)?;
            if verified != expected {
                return Err("工作台数据目录指向了异常位置".into());
            }
            Ok(verified)
        }
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn system_home() -> Result<PathBuf, Box<dyn Error>> {
    #[cfg(unix)]
    {
        use std::{ffi::CStr, os::unix::ffi::OsStrExt, ptr};
        let mut record = std::mem::MaybeUninit::<libc::passwd>::uninit();
        let mut result = ptr::null_mut();
        let mut storage = vec![0u8; 64 * 1024];
        let status = unsafe {
            libc::getpwuid_r(
                libc::geteuid(),
                record.as_mut_ptr(),
                storage.as_mut_ptr().cast(),
                storage.len(),
                &mut result,
            )
        };
        if status != 0 || result.is_null() || unsafe { (*result).pw_dir }.is_null() {
            return Err("系统用户目录不可用".into());
        }
        let home = unsafe { CStr::from_ptr((*result).pw_dir) }.to_bytes();
        existing_directory(dunce::canonicalize(Path::new(
            std::ffi::OsStr::from_bytes(home),
        ))?)
    }
    #[cfg(windows)]
    {
        existing_directory(windows_known_folder(
            &windows_sys::Win32::UI::Shell::FOLDERID_Profile,
        )?)
    }
}

#[cfg(not(windows))]
fn lock_production_profile(user_data: &Path) -> Result<File, Box<dyn Error>> {
    let lock = private_file()
        .write(true)
        .create(true)
        .truncate(false)
        .open(user_data.join(".native-workbench.lock"))?;
    if !lock.metadata()?.is_file() {
        return Err("工作台正式版配置锁无效".into());
    }
    lock.try_lock().map_err(|_| "工作台正式版已在运行")?;
    Ok(lock)
}

#[cfg(windows)]
fn lock_production_profile(user_data: &Path) -> Result<File, Box<dyn Error>> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_DELETE_ON_CLOSE, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    // Chromium's Windows ProcessSingleton holds this same file while Electron is open.
    let lock = OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(user_data.join("lockfile"))
        .map_err(|_| "无法取得旧版工作台的独占锁，请先退出原工作台并核对锁状态")?;
    Ok(lock)
}

#[cfg(windows)]
pub(crate) fn windows_known_folder(
    id: &windows_sys::core::GUID,
) -> Result<PathBuf, Box<dyn Error>> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr};
    use windows_sys::Win32::{
        System::Com::CoTaskMemFree,
        UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DONT_VERIFY},
    };

    let mut directory = ptr::null_mut();
    let status = unsafe {
        SHGetKnownFolderPath(
            id,
            KF_FLAG_DONT_VERIFY as u32,
            ptr::null_mut(),
            &mut directory,
        )
    };
    if directory.is_null() {
        return Err("Windows 系统用户目录不可用".into());
    }
    let result = if status < 0 {
        Err("Windows 系统用户目录不可用")
    } else {
        let mut length = 0;
        while length < 32768 && unsafe { *directory.add(length) } != 0 {
            length += 1;
        }
        if length == 32768 {
            Err("Windows 系统用户目录无效")
        } else {
            let value =
                unsafe { OsString::from_wide(std::slice::from_raw_parts(directory, length)) };
            Ok(PathBuf::from(value))
        }
    };
    unsafe { CoTaskMemFree(directory.cast()) };
    let path = result?;
    Ok(canonical_future(&path)?)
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
    open_isolated_profile(profile, &system_legacy_paths()?)
}

fn canonical_future(path: &Path) -> io::Result<PathBuf> {
    match dunce::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let parent = path
                .parent()
                .ok_or_else(|| io::Error::other("原工作台目录无效"))?;
            let name = path
                .file_name()
                .ok_or_else(|| io::Error::other("原工作台目录无效"))?;
            Ok(canonical_future(parent)?.join(name))
        }
        Err(error) => Err(error),
    }
}

fn overlaps(left: &Path, right: &Path) -> bool {
    left.components().zip(right.components()).all(|(a, b)| {
        a.as_os_str().to_string_lossy().to_lowercase()
            == b.as_os_str().to_string_lossy().to_lowercase()
    })
}

fn open_isolated_profile(
    profile: PathBuf,
    legacy: &LegacyPaths,
) -> Result<(PathBuf, File), Box<dyn Error>> {
    if !profile.is_absolute() {
        return Err("应提供独立配置的完整路径".into());
    }
    let parent = profile
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or("应提供独立配置的完整路径")?;
    let leaf = profile.file_name().ok_or("独立配置目录无效")?;
    #[cfg(windows)]
    if leaf.to_string_lossy().ends_with(['.', ' ']) {
        return Err("Windows 隔离目录名不能以点或空格结尾".into());
    }
    let canonical = dunce::canonicalize(parent)?.join(leaf);
    for production in [&legacy.app_data, &legacy.user_data, &legacy.projects] {
        let resolved = canonical_future(production)?;
        if [&profile, &canonical]
            .into_iter()
            .any(|path| overlaps(path, production) || overlaps(path, &resolved))
        {
            return Err("隔离配置目录与原工作台数据目录重叠".into());
        }
    }
    let profile = canonical;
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
    for macos in [true, false] {
        let fixture = tempfile::tempdir().unwrap();
        let home = dunce::canonicalize(fixture.path()).unwrap();
        let system_data = home.join(if macos {
            "Library/Application Support"
        } else {
            "AppData/Roaming"
        });
        let documents = home.join(if macos {
            "Documents"
        } else {
            "Redirected/Docs"
        });
        let data = if macos {
            home.join(".config/content-workbench")
        } else {
            system_data.join("content-workbench")
        };
        let user_data = system_data.join("工作台");
        let open = || {
            open_production_profile(legacy_paths(
                home.clone(),
                system_data.clone(),
                documents.clone(),
                macos,
            ))
        };
        fs::create_dir_all(&system_data).unwrap();
        fs::create_dir_all(data.join("codex/sessions")).unwrap();
        fs::create_dir_all(data.join("state")).unwrap();
        fs::create_dir_all(&user_data).unwrap();
        fs::write(data.join("state/settings.json"), b"{}").unwrap();
        let profile = open().unwrap();
        assert_eq!(profile.app_data, data);
        assert_eq!(profile.codex_home, data.join("codex"));
        assert_eq!(profile.projects, documents.join("内容工作台"));
        assert_eq!(profile.webview, user_data.join("native-webview"));
        assert_eq!(fs::read(data.join("state/settings.json")).unwrap(), b"{}");
        assert!(open().is_err());
        drop(profile);
        assert!(open().is_ok());
    }
}

#[cfg(test)]
#[test]
fn production_profile_bootstraps_fresh_install_without_codex_dir() {
    for macos in [true, false] {
        let fixture = tempfile::tempdir().unwrap();
        let home = dunce::canonicalize(fixture.path()).unwrap();
        let system_data = home.join(if macos {
            "Library/Application Support"
        } else {
            "AppData/Roaming"
        });
        let documents = home.join("Documents");
        fs::create_dir_all(&system_data).unwrap();
        let paths = legacy_paths(home.clone(), system_data.clone(), documents.clone(), macos);
        let expected_app_data = paths.app_data.clone();
        assert!(!expected_app_data.exists());
        let profile = open_production_profile(paths).unwrap();
        assert_eq!(profile.app_data, expected_app_data);
        assert!(profile.app_data.join("state").is_dir());
        assert!(profile.codex_home.is_dir());
        assert!(profile.webview.is_dir());
    }
}

#[cfg(test)]
#[test]
fn production_profile_rejects_candidate_overlap_before_creating_files() {
    let fixture = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(fixture.path()).unwrap();
    let system = home.join("Roaming");
    let documents = home.join("Redirected/Docs");
    let legacy = legacy_paths(home.clone(), system.clone(), documents, false);
    fs::create_dir_all(&system).unwrap();
    #[cfg(windows)]
    for name in ["content-workbench.", "content-workbench "] {
        assert!(open_isolated_profile(system.join(name), &legacy).is_err());
        assert!(!legacy.app_data.exists());
    }
    for root in [&legacy.app_data, &legacy.user_data, &legacy.projects] {
        fs::create_dir_all(root).unwrap();
        let child = root.join("candidate");
        assert!(open_isolated_profile(child.clone(), &legacy).is_err());
        assert!(!child.exists());
        assert!(open_isolated_profile(root.clone(), &legacy).is_err());
    }
    assert!(open_isolated_profile(system.clone(), &legacy).is_err());
    assert!(!system.join(".tauri-candidate").exists());
    assert!(overlaps(
        &legacy.app_data,
        &system.join("CONTENT-WORKBENCH/check")
    ));
    #[cfg(unix)]
    {
        let alias = home.join("alias");
        std::os::unix::fs::symlink(&legacy.projects, &alias).unwrap();
        assert!(open_isolated_profile(alias.join("candidate"), &legacy).is_err());
        assert!(!legacy.projects.join("candidate").exists());
    }
    let (candidate, _) = open_isolated_profile(home.join("isolated"), &legacy).unwrap();
    assert!(candidate.join(".tauri-candidate").is_file());
}

#[cfg(all(test, windows))]
#[test]
fn production_profile_holds_the_legacy_windows_lockfile() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_DELETE_ON_CLOSE, FILE_SHARE_READ};

    let fixture = tempfile::tempdir().unwrap();
    let lock = fixture.path().join("lockfile");
    let chromium = || {
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
            .open(&lock)
    };
    let old = chromium().unwrap();
    assert!(lock_production_profile(fixture.path()).is_err());
    drop(old);
    let new = lock_production_profile(fixture.path()).unwrap();
    assert!(chromium().is_err());
    drop(new);
    assert!(!lock.exists());
    assert!(chromium().is_ok());
}
