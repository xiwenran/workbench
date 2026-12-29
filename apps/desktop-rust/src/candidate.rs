use std::error::Error;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

const CANDIDATE_PROFILE: &str = "com.xili.contentworkbench.tauri-candidate";

pub(crate) fn launch(check_profile: Option<PathBuf>) -> Result<(), Box<dyn Error>> {
    launch_bundle(check_profile, false)
}

pub(crate) fn launch_headless_bridge() -> Result<(), Box<dyn Error>> {
    let (resources, renderer) = bundled_renderer_context()?;
    if production_bundle(&resources)? {
        return crate::native_window::run_production_headless(resources, renderer);
    }
    let profile = profile_parent()?.join(CANDIDATE_PROFILE);
    let args = [resources, renderer, profile]
        .map(OsString::from)
        .into_iter();
    crate::native_window::run_headless_bridge(args, Some("candidate"))
}

fn bundled_renderer_context() -> Result<(PathBuf, PathBuf), Box<dyn Error>> {
    let exe = std::env::current_exe()?;
    let resources = bundled_resources(&exe, cfg!(target_os = "macos"))?;
    let renderer = resources.join("renderer");
    let is_react = renderer.join("index.html").is_file() && renderer.join("assets").is_dir();
    let is_wasm = ["index.html", "loader.js", "workbench.css", "workbench.wasm"]
        .iter()
        .all(|file| renderer.join(file).is_file());
    if !is_react && !is_wasm {
        return Err("候选应用的界面文件不完整".into());
    }
    Ok((resources, renderer))
}

fn launch_bundle(check_profile: Option<PathBuf>, share_background: bool) -> Result<(), Box<dyn Error>> {
    let (resources, renderer) = bundled_renderer_context()?;
    if launch_production(
        &resources,
        check_profile.is_some(),
        share_background,
        cfg!(target_os = "macos"),
    )? {
        return crate::native_window::run_production(resources, renderer, share_background);
    }
    let check = check_profile.is_some();
    let profile = match check_profile {
        Some(profile) => profile,
        None => profile_parent()?.join(CANDIDATE_PROFILE),
    };
    let args = [resources, renderer, profile]
        .map(OsString::from)
        .into_iter();
    crate::native_window::run(args, check, (!check).then_some("candidate"))
}

fn launch_production(
    resources: &Path,
    check: bool,
    share_background: bool,
    macos: bool,
) -> Result<bool, Box<dyn Error>> {
    let production = !check && production_bundle(resources)?;
    if share_background && (!macos || !production) {
        return Err("微信分享后台接收需要 macOS 正式版工作台".into());
    }
    Ok(production)
}

fn production_bundle(resources: &Path) -> Result<bool, Box<dyn Error>> {
    let info: serde_json::Value =
        serde_json::from_slice(&std::fs::read(resources.join("candidate.json"))?)?;
    match info.get("channel") {
        None => Ok(false),
        Some(channel) if channel == "candidate" => Ok(false),
        Some(channel) if channel == "production" => Ok(true),
        _ => Err("工作台安装通道无效".into()),
    }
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
    let parent = Some(crate::profile::system_home()?.join("Library/Application Support"));
    #[cfg(target_os = "windows")]
    let parent = Some(crate::profile::windows_known_folder(
        &windows_sys::Win32::UI::Shell::FOLDERID_LocalAppData,
    )?);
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

    #[test]
    fn only_the_explicit_production_channel_opens_the_old_profile() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = dir.path().join("candidate.json");
        for contents in [r#"{}"#, r#"{"channel":"candidate"}"#] {
            std::fs::write(&manifest, contents).unwrap();
            assert!(!production_bundle(dir.path()).unwrap());
        }
        std::fs::write(&manifest, r#"{"channel":"production"}"#).unwrap();
        assert!(production_bundle(dir.path()).unwrap());
        std::fs::write(&manifest, r#"{"channel":"invalid"}"#).unwrap();
        assert!(production_bundle(dir.path()).is_err());
    }

    #[test]
    fn only_the_macos_production_bundle_accepts_wechat_background_launch() {
        let root = tempfile::tempdir().unwrap();
        let manifest = root.path().join("candidate.json");
        std::fs::write(&manifest, r#"{"channel":"candidate"}"#).unwrap();
        assert!(!launch_production(root.path(), false, false, true).unwrap());
        assert!(launch_production(root.path(), false, true, true).is_err());
        std::fs::write(&manifest, r#"{"channel":"production"}"#).unwrap();
        assert!(launch_production(root.path(), false, true, true).unwrap());
        assert!(launch_production(root.path(), false, true, false).is_err());
        assert!(launch_production(root.path(), true, true, true).is_err());
        assert!(!launch_production(root.path(), true, false, true).unwrap());
    }
}
