#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod backend;
mod candidate;
mod conversation_text;
mod conversations;
mod file_identity;
mod local_cli;
mod media;
mod model_choice;
mod native_commands;
mod native_dialog;
mod native_window;
mod profile;
mod updates;
mod workspace;

use std::error::Error;
use std::path::PathBuf;

fn run() -> Result<(), Box<dyn Error>> {
    let mut args = std::env::args_os().skip(1).peekable();
    if args.peek().is_none() {
        return candidate::launch(None);
    }
    if args.next_if(|arg| arg == "--check-bundle").is_some() {
        let profile = args
            .next()
            .map(PathBuf::from)
            .ok_or("用法：--check-bundle <独立试验配置目录>")?;
        if args.next().is_some() {
            return Err("启动参数数量无效".into());
        }
        return candidate::launch(Some(profile));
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
    if args.next_if(|arg| arg == "--mcp-baidu-netdisk").is_some() {
        return backend::netdisk_mcp_bridge::command(args);
    }
    if args.next_if(|arg| arg == "--netdisk-upload").is_some() {
        return backend::netdisk_upload_cli::command(args);
    }
    Err("请选择 --native、--check-window、--check-bundle、--compose-screen、--mcp-baidu-netdisk 或 --netdisk-upload".into())
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn main() {
    if let Err(error) = run() {
        eprintln!("工作台无法启动：{error}");
        std::process::exit(1);
    }
}
