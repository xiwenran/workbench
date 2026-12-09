#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod account;
mod backend;
mod candidate;
mod codex;
mod conversation_text;
mod research_material;
mod conversations;
mod file_identity;
mod media;
#[cfg(target_os = "macos")]
mod mobile_control;
#[cfg(target_os = "macos")]
mod mobile_ui;
mod model_choice;
mod native_commands;
mod native_window;
mod profile;
mod updates;
mod workspace;
mod visual;
mod visual_catalog;
mod visual_output;
mod visual_previews;

use std::error::Error;
use std::path::PathBuf;

fn run() -> Result<(), Box<dyn Error>> {
    let mut args = std::env::args_os().skip(1).peekable();
    if args.peek().is_none() {
        return candidate::launch(None);
    }
    #[cfg(target_os = "macos")]
    if args.next_if(|arg| arg == "--wechat-import-background").is_some() {
        if args.next().is_some() {
            return Err("微信分享后台启动参数无效".into());
        }
        return candidate::launch_wechat_background();
    }
    #[cfg(target_os = "macos")]
    if args.next_if(|arg| arg == "--mobile-ui-reader").is_some() {
        return mobile_ui::command(args);
    }
    #[cfg(target_os = "macos")]
    if args.next_if(|arg| arg == "--mobile-control").is_some() {
        return mobile_control::command(args);
    }
    if args.next_if(|arg| arg == "--check-bundle").is_some() {
        let profile = args.next().map(PathBuf::from).ok_or("用法：--check-bundle <独立试验配置目录>")?;
        if args.next().is_some() {
            return Err("启动参数数量无效".into());
        }
        return candidate::launch(Some(profile));
    }
    if args.next_if(|arg| arg == "--check-codex").is_some() {
        return check_codex(args);
    }
    if args.next_if(|arg| arg == "--native").is_some() {
        return native_window::run(args, false, Some("development"));
    }
    if args.next_if(|arg| arg == "--check-window").is_some() {
        return native_window::run(args, true, None);
    }
    if args.next_if(|arg| arg == "--compose-screen").is_some() {
        return media::compose_screen_command(args);
    }
    if args.next_if(|arg| arg == "--prepare-visual-previews").is_some() {
        return visual_previews::command(args);
    }
    if args.next_if(|arg| arg == "--assemble-video").is_some() {
        return media::video::assemble_command(args);
    }
    if args.next_if(|arg| arg == "--render-handdraw").is_some() {
        return media::video::handdraw::render_command(args);
    }
    if args.next_if(|arg| arg == "--mcp-baidu-netdisk").is_some() {
        return backend::netdisk_mcp_bridge::command(args);
    }
    if args.next_if(|arg| arg == "--netdisk-upload").is_some() {
        return backend::netdisk_upload_cli::command(args);
    }
    Err(
        "请选择 --native、--check-window、--check-codex、--compose-screen、--prepare-visual-previews、--assemble-video、--render-handdraw、--mcp-baidu-netdisk 或 --netdisk-upload".into(),
    )
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn check_codex(mut args: impl Iterator<Item = std::ffi::OsString>) -> Result<(), Box<dyn Error>> {
    let (Some(resources), Some(profile)) = (args.next(), args.next()) else {
        return Err("用法：--check-codex <资源目录> <独立试验配置目录> [旧会话 UUID|--models]".into());
    };
    let option = args.next();
    let models = option.as_ref().is_some_and(|option| option == "--models");
    let thread = option.filter(|_| !models)
        .map(|value| value.into_string())
        .transpose()
        .map_err(|_| "会话 ID 无效")?;
    if args.next().is_some() {
        return Err("启动参数数量无效".into());
    }
    let (profile, _profile_lock) = profile::isolated_profile(PathBuf::from(profile))?;
    let runtime = codex::Runtime::load(&PathBuf::from(resources))?;
    let app_data = profile::safe_subdir(&profile, "appData")?;
    let codex_home = profile::safe_subdir(&app_data, "codex")?;
    let home = profile::safe_subdir(&profile, "home")?;
    let app_server = runtime.connect(&codex_home, &home)?;
    let account = app_server.request("account/read", serde_json::json!({"refreshToken": false}))?;
    let mut evidence = serde_json::json!({
        "engineVersion": runtime.version(), "enginePid": app_server.pid(),
        "accountPresent": account["account"].is_object(),
        "requiresOpenaiAuth": account["requiresOpenaiAuth"],
    });
    if models {
        evidence["models"] = account::models_from_server(&app_server)?;
    }
    if let Some(thread) = thread {
        let data = app_server.request(
            "thread/read",
            serde_json::json!({"threadId": thread, "includeTurns": true}),
        )?;
        let turns = data["thread"]["turns"]
            .as_array()
            .ok_or("引擎未返回会话历史")?;
        let items = turns
            .iter()
            .flat_map(|turn| turn["items"].as_array().into_iter().flatten());
        let mut item_counts = std::collections::BTreeMap::new();
        let mut content_counts = std::collections::BTreeMap::new();
        for item in items {
            if let Some(kind) = item["type"].as_str() {
                *item_counts.entry(kind.to_owned()).or_insert(0usize) += 1;
            }
            for part in item["content"].as_array().into_iter().flatten() {
                if let Some(kind) = part["type"].as_str() {
                    *content_counts.entry(kind.to_owned()).or_insert(0usize) += 1;
                }
            }
        }
        evidence["thread"] = serde_json::json!({"turnCount": turns.len(), "itemTypes": item_counts, "userContentTypes": content_counts});
    }
    println!("{}", serde_json::to_string_pretty(&evidence)?);
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("工作台无法启动：{error}");
        std::process::exit(1);
    }
}
