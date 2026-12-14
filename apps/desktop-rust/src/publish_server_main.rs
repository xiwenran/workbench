#![allow(dead_code)]

mod file_identity;
mod media;
mod profile;
mod workspace;

mod conversations {
    pub fn is_thread_id(id: &str) -> bool {
        id.len() == 36
            && id.bytes().enumerate().all(|(index, byte)| {
                if [8, 13, 18, 23].contains(&index) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
    }
}

#[path = "backend/publish_server.rs"]
mod backend;

use std::error::Error;
use std::path::PathBuf;

fn main() {
    if let Err(error) = run() {
        eprintln!("无头发布服务无法启动：{error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let mut args = std::env::args().skip(1);
    let mut data_dir: Option<PathBuf> = None;
    let mut web_dist: Option<PathBuf> = None;
    let mut host = "127.0.0.1".to_owned();
    let mut port: u16 = 18769;
    let mut host_label = "cloud-publish".to_owned();
    let mut doctor = false;
    let mut issue_launch_url = false;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data-dir" => {
                let value = args.next().ok_or("缺少 --data-dir 参数值")?;
                data_dir = Some(PathBuf::from(value));
            }
            "--web-dist" => {
                let value = args.next().ok_or("缺少 --web-dist 参数值")?;
                web_dist = Some(PathBuf::from(value));
            }
            "--host" => {
                host = args.next().ok_or("缺少 --host 参数值")?;
            }
            "--port" => {
                let raw = args.next().ok_or("缺少 --port 参数值")?;
                port = raw
                    .parse::<u16>()
                    .ok()
                    .filter(|value| *value > 0)
                    .ok_or("--port 须为 1..=65535 的整数")?;
            }
            "--host-label" => {
                let label = args.next().ok_or("缺少 --host-label 参数值")?;
                if label.trim().is_empty() || label.len() > 64 {
                    return Err("--host-label 须为 1..=64 个非空字符".into());
                }
                host_label = label;
            }
            "--doctor" => {
                doctor = true;
            }
            "--issue-launch-url" => {
                issue_launch_url = true;
            }
            "--help" | "-h" => {
                print_usage();
                return Ok(());
            }
            other => {
                return Err(format!("不支持的参数：{other}（使用 --help 查看用法）").into());
            }
        }
    }

    if doctor && issue_launch_url {
        return Err("--doctor 与 --issue-launch-url 互斥，请分开执行".into());
    }
    let data_dir = data_dir.ok_or("必须通过 --data-dir 指定隔离数据目录")?;
    if issue_launch_url {
        let url = backend::request_launch_url(&data_dir)?;
        println!("{url}");
        return Ok(());
    }
    backend::validate_loopback_host(&host)?;
    if doctor {
        let report = backend::run_doctor(&data_dir, web_dist.as_deref(), &host, port, &host_label)?;
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }
    let web_dist = web_dist.ok_or("启动服务必须通过 --web-dist 指定前端静态目录")?;
    backend::serve(backend::ServeConfig {
        data_dir,
        web_dist,
        host,
        port,
        host_label,
    })
}

fn print_usage() {
    println!(
        "\
workbench-publish-server — 业务工作台无头发布服务（仅回环监听，通过 SSH 隧道访问）

用法：
  workbench-publish-server --data-dir <目录> --web-dist <前端目录> [--host 127.0.0.1] [--port 18769] [--host-label cloud-oracle]
  workbench-publish-server --doctor --data-dir <目录> [--web-dist <前端目录>] [--host 127.0.0.1] [--port 18769]
  workbench-publish-server --issue-launch-url --data-dir <目录>
"
    );
}
