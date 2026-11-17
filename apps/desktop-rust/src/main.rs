#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod backend;
mod codex;
mod conversations;
mod file_identity;
mod media;
mod native_window;
mod profile;
mod workspace;

use std::error::Error;
use std::path::PathBuf;

fn run() -> Result<(), Box<dyn Error>> {
    let mut args = std::env::args_os().skip(1).peekable();
    if args.next_if(|arg| arg == "--check-codex").is_some() {
        return check_codex(args);
    }
    if args.next_if(|arg| arg == "--native").is_some() {
        return native_window::run(args, false);
    }
    if args.next_if(|arg| arg == "--check-window").is_some() {
        return native_window::run(args, true);
    }
    if args.next_if(|arg| arg == "--compose-screen").is_some() {
        return media::compose_screen_command(args);
    }
    if args.next_if(|arg| arg == "--assemble-video").is_some() {
        return media::video::assemble_command(args);
    }
    Err(
        "请选择 --native、--check-window、--check-codex、--compose-screen 或 --assemble-video"
            .into(),
    )
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn check_codex(mut args: impl Iterator<Item = std::ffi::OsString>) -> Result<(), Box<dyn Error>> {
    let (Some(resources), Some(profile)) = (args.next(), args.next()) else {
        return Err("用法：--check-codex <资源目录> <独立试验配置目录> [旧会话 UUID]".into());
    };
    let thread = args
        .next()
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
