#[cfg(target_os = "macos")]
mod mac {
    use std::{
        fs,
        path::{Path, PathBuf},
        process::Command,
    };

    #[derive(PartialEq, Eq)]
    pub(in crate::backend::publishing::bitbrowser) struct Window {
        pub(in crate::backend::publishing::bitbrowser) pid: u32,
        pub(in crate::backend::publishing::bitbrowser) port: u16,
        pub(in crate::backend::publishing::bitbrowser) target: String,
    }

    pub(in crate::backend::publishing::bitbrowser) fn lookup(
        profile: &str,
    ) -> Result<Option<Window>, String> {
        let home = std::env::var_os("HOME")
            .filter(|value| Path::new(value).is_absolute())
            .ok_or("无法核对比特原窗口的本机目录")?;
        let base = PathBuf::from(home).join("Library/Application Support/BitBrowser");
        let expected = base.join("BrowserCache").join(profile);
        let raw = Command::new("/bin/ps")
            .args(["-ww", "-axo", "pid=,comm="])
            .output()
            .map_err(|_| "无法核对原比特窗口进程")?;
        if !raw.status.success() || raw.stdout.len() > 2 * 1024 * 1024 {
            return Err("无法核对原比特窗口进程".into());
        }
        let rows = String::from_utf8(raw.stdout).map_err(|_| "原比特窗口进程列表格式无效")?;
        let mut matched = None;
        for row in rows.lines() {
            let Some((pid, executable)) = row.trim().split_once(char::is_whitespace) else {
                continue;
            };
            let executable = executable.trim();
            if !executable.ends_with("/BitBrowser") {
                continue;
            }
            let pid: u32 = pid.parse().map_err(|_| "比特窗口进程号无效")?;
            let Some(args) = command_line(pid)? else {
                continue;
            };
            let Some(directory) = argument(&args, "--user-data-dir=") else {
                continue;
            };
            if Path::new(directory)
                .file_name()
                .and_then(|name| name.to_str())
                != Some(profile)
            {
                continue;
            }
            if Path::new(directory) != expected
                || fs::canonicalize(&expected).ok().as_ref() != Some(&expected)
                || !Path::new(executable).starts_with(base.join("Chrome-bin"))
                || !executable.ends_with("/BitBrowser.app/Contents/MacOS/BitBrowser")
                || matched.is_some()
            {
                return Err("比特原窗口进程归属不一致，已暂停启动".into());
            }
            matched = Some((pid, args));
        }
        let Some((pid, args)) = matched else {
            return Ok(None);
        };
        let active = expected.join("DevToolsActivePort");
        if !fs::symlink_metadata(&active).is_ok_and(|meta| meta.is_file() && meta.len() <= 1024)
            || fs::canonicalize(&active).ok().as_ref() != Some(&active)
        {
            return Err("比特原窗口在运行，调试端口尚未就绪".into());
        }
        let contents = fs::read_to_string(&active).map_err(|_| "比特原窗口调试端口无法读取")?;
        let rows = contents.trim().lines().collect::<Vec<_>>();
        if rows.len() != 2 {
            return Err("比特原窗口调试地址无效".into());
        }
        let port = rows[0]
            .parse::<u16>()
            .ok()
            .filter(|port| *port > 0)
            .ok_or("比特原窗口调试端口无效")?;
        let target = rows[1];
        if !target
            .strip_prefix("/devtools/browser/")
            .is_some_and(super::super::client::valid_id)
        {
            return Err("比特原窗口调试目标无效".into());
        }
        let output = Command::new("/usr/sbin/lsof")
            .args([
                "-nP",
                "-a",
                "-p",
                &pid.to_string(),
                &format!("-iTCP:{port}"),
                "-sTCP:LISTEN",
                "-F",
                "pn",
            ])
            .output()
            .map_err(|_| "比特原窗口的调试监听无法核对")?;
        let socket = String::from_utf8(output.stdout).map_err(|_| "比特窗口调试监听格式无效")?;
        if !output.status.success()
            || !socket
                .lines()
                .any(|line| line == format!("n127.0.0.1:{port}"))
            || socket
                .lines()
                .filter(|line| line.starts_with('p'))
                .collect::<Vec<_>>()
                != [format!("p{pid}")]
            || command_line(pid)?.as_ref() != Some(&args)
            || fs::read_to_string(&active).ok().as_deref() != Some(&contents)
        {
            return Err("比特原窗口调试地址在读取期间已变化".into());
        }
        Ok(Some(Window {
            pid,
            port,
            target: target.into(),
        }))
    }

    fn argument<'a>(args: &'a str, name: &str) -> Option<&'a str> {
        args.split(" --")
            .skip(1)
            .find_map(|arg| arg.strip_prefix(name.strip_prefix("--")?))
            .map(str::trim)
            .map(|arg| arg.trim_matches('"'))
    }

    pub(super) fn command_line(pid: u32) -> Result<Option<String>, String> {
        let output = Command::new("/bin/ps")
            .args(["-ww", "-p", &pid.to_string(), "-o", "args="])
            .output()
            .map_err(|_| "无法核对比特窗口进程")?;
        if output.status.code() == Some(1) && output.stdout.is_empty() {
            return Ok(None);
        }
        if !output.status.success() || output.stdout.len() > 65_536 {
            return Err("比特窗口进程信息不可核对".into());
        }
        let output = String::from_utf8(output.stdout).map_err(|_| "比特窗口进程参数格式无效")?;
        Ok(Some(output))
    }
}

#[cfg(target_os = "macos")]
pub(super) use mac::lookup as find_window;

pub(super) fn owns(pid: u32, marker: &str) -> Result<bool, String> {
    let Some(line) = command_line(pid)? else {
        return Ok(false);
    };
    Ok(line
        .split_ascii_whitespace()
        .any(|part| part.trim_matches('"') == marker))
}

#[cfg(target_os = "macos")]
fn command_line(pid: u32) -> Result<Option<String>, String> {
    mac::command_line(pid)
}

#[cfg(windows)]
fn command_line(pid: u32) -> Result<Option<String>, String> {
    use std::{
        ffi::OsString,
        os::windows::{ffi::OsStringExt, process::CommandExt},
        path::PathBuf,
        process::Command,
    };
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut system = [0u16; 32768];
    let size = unsafe { GetSystemDirectoryW(system.as_mut_ptr(), system.len() as u32) } as usize;
    if size == 0 || size >= system.len() {
        return Err("无法核对 Windows 系统进程查询工具".into());
    }
    let exe = PathBuf::from(OsString::from_wide(&system[..size]))
        .join("WindowsPowerShell/v1.0/powershell.exe");
    let query = format!(
        "$ErrorActionPreference = 'Stop'; $item = Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}'; if ($null -ne $item) {{ [Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write($item.CommandLine) }}"
    );
    let result = Command::new(exe)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &query,
        ])
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|_| "无法查询比特窗口进程参数")?;
    if !result.status.success() || result.stdout.len() > 65_536 {
        return Err("比特窗口进程参数不可核对".into());
    }
    if result.stdout.is_empty() {
        return Ok(None);
    }
    String::from_utf8(result.stdout)
        .map(Some)
        .map_err(|_| "比特窗口进程参数编码无效".into())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn command_line(_pid: u32) -> Result<Option<String>, String> {
    Err("当前平台无法核对比特窗口进程身份".into())
}
