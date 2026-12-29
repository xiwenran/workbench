use crate::backend::{Engine, Server};
use crate::native_commands::TrustedOrigin;
use crate::profile;
use std::error::Error;
use std::ffi::OsString;
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

static HEADLESS_SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_headless_shutdown_signal(_: libc::c_int) {
    HEADLESS_SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
}
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

#[path = "native_command_acl.rs"]
mod native_command_acl;

enum WindowMode {
    Interactive,
    ShareBackground,
    Verify { attachment: bool },
}

pub fn run(
    mut args: impl Iterator<Item = OsString>,
    check: bool,
    cli_channel: Option<&'static str>,
) -> Result<(), Box<dyn Error>> {
    let (Some(resources), Some(renderer), Some(profile)) = (args.next(), args.next(), args.next())
    else {
        return Err("用法：--native <资源目录> <界面构建目录> <独立试验配置目录>".into());
    };
    let with_attachment = match (check, args.next()) {
        (_, None) => false,
        (true, Some(flag)) if flag == "--with-attachment" => true,
        _ => return Err("启动参数无效".into()),
    };
    if args.next().is_some() {
        return Err("启动参数数量无效".into());
    }
    let (profile, profile_lock) = profile::isolated_profile(PathBuf::from(profile))?;
    let server = start_isolated_server(
        &profile,
        PathBuf::from(resources),
        PathBuf::from(renderer),
        cli_channel,
    )?;
    let mode = if check {
        WindowMode::Verify {
            attachment: with_attachment,
        }
    } else {
        WindowMode::Interactive
    };
    run_window(server, profile.join("webview"), profile_lock, mode)
}

pub fn run_headless_bridge(
    mut args: impl Iterator<Item = OsString>,
    cli_channel: Option<&'static str>,
) -> Result<(), Box<dyn Error>> {
    let (Some(first), Some(second)) = (args.next(), args.next()) else {
        return Err("用法：--headless-bridge <资源目录> [界面构建目录] <独立试验配置目录>".into());
    };
    let (resources_dir, renderer_opt, profile_arg) = match args.next() {
        None => (PathBuf::from(first), None, PathBuf::from(second)),
        Some(third) => {
            if args.next().is_some() {
                return Err("启动参数数量无效".into());
            }
            (
                PathBuf::from(first),
                Some(PathBuf::from(second)),
                PathBuf::from(third),
            )
        }
    };
    let (profile, profile_lock) = profile::isolated_profile(profile_arg)?;
    let data = profile::safe_subdir(&profile, "appData")?;
    let projects = profile::safe_subdir(&profile, "projects")?;
    ensure_headless_workspace(&data, &projects, &resources_dir)?;
    let renderer_dir = match renderer_opt {
        Some(dir) => dir,
        None => {
            let dir = data.join("headless-renderer");
            std::fs::create_dir_all(&dir)?;
            std::fs::write(
                dir.join("index.html"),
                "<!doctype html><title>headless</title>",
            )?;
            dir
        }
    };
    let server = start_isolated_server(&profile, resources_dir, renderer_dir, cli_channel)?;
    wait_headless_shutdown(server, profile_lock)
}

fn ensure_headless_workspace(
    app_data: &std::path::Path,
    projects: &std::path::Path,
    resources: &std::path::Path,
) -> Result<(), Box<dyn Error>> {
    let boot = crate::workspace::Workspace::new(app_data.to_path_buf(), projects.to_path_buf())
        .bootstrap_with_resources(Some(resources))?;
    if let Some(err) = boot["businessWorkspaceError"].as_str() {
        return Err(err.into());
    }
    Ok(())
}

fn start_isolated_server(
    profile: &std::path::Path,
    resources_dir: PathBuf,
    renderer_dir: PathBuf,
    cli_channel: Option<&'static str>,
) -> Result<Server, Box<dyn Error>> {
    let data = profile::safe_subdir(profile, "appData")?;
    let engine = Engine::new(
        resources_dir,
        data.clone(),
        profile::safe_subdir(&data, "codex")?,
        profile::safe_subdir(profile, "home")?,
    );
    Server::start_with_cli(renderer_dir.canonicalize()?, engine, cli_channel)
}

pub(crate) fn run_production_headless(
    resources: PathBuf,
    renderer: PathBuf,
) -> Result<(), Box<dyn Error>> {
    let (server, _webview, profile_lock) = start_production_server(resources, renderer, true)?;
    wait_headless_shutdown(server, profile_lock)
}

pub(crate) fn run_production(
    resources: PathBuf,
    renderer: PathBuf,
    share_background: bool,
) -> Result<(), Box<dyn Error>> {
    let (server, webview, profile_lock) = start_production_server(resources, renderer, false)?;
    let mode = if share_background {
        WindowMode::ShareBackground
    } else {
        WindowMode::Interactive
    };
    run_window(server, webview, profile_lock, mode)
}

fn start_production_server(
    resources: PathBuf,
    renderer: PathBuf,
    init_workspace: bool,
) -> Result<(Server, PathBuf, File), Box<dyn Error>> {
    let profile = profile::production_profile()?;
    if init_workspace {
        ensure_headless_workspace(&profile.app_data, &profile.projects, &resources)?;
    }
    let active_renderer =
        crate::updates::resolve_renderer_dir(&profile.app_data, &renderer, &resources);
    let engine = Engine::new(
        resources,
        profile.app_data,
        profile.codex_home,
        profile.home,
    );
    let server = Server::start_production(active_renderer.canonicalize()?, engine, profile.projects)?;
    Ok((server, profile.webview, profile.lock))
}

fn wait_headless_shutdown(server: Server, _profile_lock: File) -> Result<(), Box<dyn Error>> {
    HEADLESS_SHUTDOWN_REQUESTED.store(false, Ordering::SeqCst);
    #[cfg(unix)]
    unsafe {
        libc::signal(
            libc::SIGINT,
            handle_headless_shutdown_signal as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGTERM,
            handle_headless_shutdown_signal as *const () as libc::sighandler_t,
        );
    }
    println!("WORKBENCH_HEADLESS_BRIDGE_READY {}", server.origin());
    let _ = std::io::stdout().flush();
    while !HEADLESS_SHUTDOWN_REQUESTED.load(Ordering::Acquire) {
        std::thread::sleep(Duration::from_millis(200));
    }
    drop(server);
    Ok(())
}

fn run_window(
    server: Server,
    webview: PathBuf,
    profile_lock: File,
    mode: WindowMode,
) -> Result<(), Box<dyn Error>> {
    let check = matches!(mode, WindowMode::Verify { .. });
    let with_attachment = matches!(mode, WindowMode::Verify { attachment: true });
    let share_background = matches!(mode, WindowMode::ShareBackground);
    let verified_requests = server.window_check(with_attachment);
    let mut launch = Url::parse(&server.origin())?;
    let origin_url = launch.clone();
    launch.set_fragment(Some(&format!("workbench-launch={}", server.launch_code)));
    let origin = launch.origin();
    let visible_origin = origin.clone();
    let app = tauri::Builder::default()
        .manage(Mutex::new(Some(server)))
        .manage(profile_lock)
        .manage(TrustedOrigin(origin_url.clone()))
        .manage(crate::native_commands::DocumentRuns::default())
        .invoke_handler(tauri::generate_handler![
            crate::native_commands::workbench_pick_directory,
            crate::native_commands::workbench_pick_rongjing_output,
            crate::native_commands::workbench_rongjing_output,
            crate::native_commands::workbench_start_rongjing_operation,
            crate::native_commands::workbench_reveal_rongjing_output,
            crate::native_commands::workbench_start_rongjing_batch,
            crate::native_commands::workbench_open_workspace_directory,
            crate::native_commands::workbench_open_external_link,
            crate::native_commands::workbench_import_rongjing_presentation,
            crate::native_commands::workbench_feishu_settings,
            crate::native_commands::workbench_yixiaoer_settings,
            crate::native_commands::workbench_product_settings,
            crate::native_commands::workbench_path_exists,
            crate::native_commands::workbench_select_input
        ])
        .setup(move |app| {
            let mut capability = tauri::ipc::CapabilityBuilder::new("workbench-files")
                .window("workbench")
                .remote(format!("{}/*", origin_url.origin().ascii_serialization()));
            for command in native_command_acl::COMMANDS {
                capability = capability.permission(format!("allow-{}", command.replace('_', "-")));
            }
            app.add_capability(capability)?;
            let builder = WebviewWindowBuilder::new(app, "workbench", WebviewUrl::External(launch))
                .disable_drag_drop_handler()
                .title("业务工作台")
                .inner_size(1360.0, 900.0)
                .min_inner_size(1000.0, 680.0)
                .visible(!share_background)
                .focused(!share_background)
                .incognito(true)
                .data_directory(webview);
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true);
            let window = builder
                .on_navigation(move |url| url.origin() == origin)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_page_load(move |_window, page| {
                    if page.event() == PageLoadEvent::Finished
                        && page.url().origin() == visible_origin
                    {
                        println!(
                            "TUYAN_NATIVE_PAGE_READY {}",
                            visible_origin.ascii_serialization()
                        );
                    }
                })
                .build()?;
            #[cfg(target_os = "macos")]
            let _ = window.with_webview(|platform| unsafe {
                unlock_macos_promotion_120hz(platform.inner());
            });
            if check {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let deadline = Instant::now() + Duration::from_secs(35);
                    while !verified_requests() && Instant::now() < deadline {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    let confirmed = verified_requests();
                    if confirmed {
                        println!("TUYAN_NATIVE_WINDOW_VERIFIED");
                        if with_attachment {
                            println!("TUYAN_NATIVE_ATTACHMENT_VERIFIED");
                        }
                    } else {
                        eprintln!("WebView 未回读工作区启动状态");
                    }
                    handle.exit(if confirmed { 0 } else { 1 });
                });
            }
            Ok(())
        })
        .build(crate::app_context())?;
    let exit_code = app.run_return(move |handle, event| match event {
        RunEvent::Exit => {
            if let Ok(mut guard) = handle.state::<Mutex<Option<Server>>>().lock() {
                guard.take();
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } if share_background => {
            if let Some(window) = handle.get_webview_window("workbench") {
                if window.show().and_then(|_| window.set_focus()).is_err() {
                    eprintln!("工作台窗口暂不可打开");
                }
            }
        }
        _ => (),
    });
    if exit_code == 0 {
        Ok(())
    } else {
        Err(format!("本地窗口检查结束，返回码 {exit_code}").into())
    }
}

#[cfg(target_os = "macos")]
unsafe fn unlock_macos_promotion_120hz(webview_ptr: *mut std::ffi::c_void) {
    use objc2::{
        msg_send,
        rc::autoreleasepool,
        runtime::{AnyClass, AnyObject, Bool},
        sel,
    };
    use std::ffi::{c_char, CStr};

    if webview_ptr.is_null() {
        return;
    }
    autoreleasepool(|_| {
        let webview = webview_ptr as *mut AnyObject;
        let has_config: Bool = msg_send![webview, respondsToSelector: sel!(configuration)];
        if !has_config.as_bool() {
            return;
        }
        let config: *mut AnyObject = msg_send![webview, configuration];
        if config.is_null() {
            return;
        }
        let prefs: *mut AnyObject = msg_send![config, preferences];
        if prefs.is_null() {
            return;
        }
        let can_set: Bool = msg_send![prefs, respondsToSelector: sel!(_setEnabled:forFeature:)];
        if !can_set.as_bool() {
            return;
        }
        let prefs_cls: *const AnyClass = msg_send![prefs, class];
        if prefs_cls.is_null() {
            return;
        }
        let has_cls_features: Bool = msg_send![prefs_cls, respondsToSelector: sel!(_features)];
        if !has_cls_features.as_bool() {
            return;
        }
        let features: *mut AnyObject = msg_send![prefs_cls, _features];
        if features.is_null() {
            return;
        }
        let count: usize = msg_send![features, count];
        for idx in 0..count {
            let feature: *mut AnyObject = msg_send![features, objectAtIndex: idx];
            if feature.is_null() {
                continue;
            }
            let has_key: Bool = msg_send![feature, respondsToSelector: sel!(key)];
            if !has_key.as_bool() {
                continue;
            }
            let key_obj: *mut AnyObject = msg_send![feature, key];
            if key_obj.is_null() {
                continue;
            }
            let utf8: *const c_char = msg_send![key_obj, UTF8String];
            if utf8.is_null() {
                continue;
            }
            if let Ok(key) = CStr::from_ptr(utf8).to_str() {
                if key == "PreferPageRenderingUpdatesNear60FPS"
                    || key == "PreferPageRenderingUpdatesNear60FPSEnabled"
                {
                    let _: () = msg_send![prefs, _setEnabled: Bool::NO, forFeature: feature];
                    break;
                }
            }
        }
    });
}
