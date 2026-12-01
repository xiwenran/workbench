use std::error::Error;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

const CANDIDATE_PROFILE: &str = "com.xili.contentworkbench.tauri-candidate";

pub(crate) fn launch(check_profile: Option<PathBuf>) -> Result<(), Box<dyn Error>> {
    let exe = std::env::current_exe()?;
    let resources = bundled_resources(&exe, cfg!(target_os = "macos"))?;
    let renderer = resources.join("renderer");
    for file in ["index.html", "loader.js", "workbench.css", "workbench.wasm"] {
        if !renderer.join(file).is_file() {
            return Err("候选应用的界面文件不完整".into());
        }
    }
    let check = check_profile.is_some();
    let profile = match check_profile {
        Some(profile) => profile,
        None => profile_parent()?.join(CANDIDATE_PROFILE),
    };
    let args = [resources, renderer, profile]
        .map(OsString::from)
        .into_iter();
    crate::native_window::run(args, check)
}

fn bundled_resources(exe: &Path, macos: bool) -> Result<PathBuf, Box<dyn Error>> {
    let parent = exe.parent().ok_or("候选应用缺少执行目录")?;
    if macos {
        let contents = parent
            .parent()
            .filter(|path| path.file_name().is_some_and(|name| name == "Contents"))
            .ok_or("请从完整的候选应用启动，开发目录请使用 --native")?;
        if parent.file_name().is_none_or(|name| name != "MacOS") {
            return Err("候选应用目录无效".into());
        }
        Ok(contents.join("Resources"))
    } else {
        Ok(parent.join("resources"))
    }
}

fn profile_parent() -> Result<PathBuf, Box<dyn Error>> {
    #[cfg(target_os = "macos")]
    let parent = std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join("Library/Application Support"));
    #[cfg(target_os = "windows")]
    let parent = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let parent: Option<PathBuf> = None;
    parent
        .filter(|path| path.is_absolute() && path.is_dir())
        .ok_or("候选应用的用户资料目录不可用".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_candidate_resources_relative_to_the_executable() {
        let mac = Path::new("工作台候选.app/Contents/MacOS/workbench-desktop");
        assert_eq!(
            bundled_resources(mac, true).unwrap(),
            Path::new("工作台候选.app/Contents/Resources")
        );
        let windows = Path::new("工作台候选/workbench-desktop.exe");
        assert_eq!(
            bundled_resources(windows, false).unwrap(),
            Path::new("工作台候选/resources")
        );
        assert!(bundled_resources(Path::new("target/release/workbench-desktop"), true).is_err());
    }
}
