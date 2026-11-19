use super::{check_running, run_command, run_tool, Format, StopToken};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub(super) const POWERPOINT: &str = "ppt_com";
pub(super) const WORD: &str = "word_com";

pub(super) fn installed() -> Result<super::conversion::Installed, String> {
    let command = powershell(
        r#"
        [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
        $office = $null
        foreach ($folder in @('ProgramFiles', 'ProgramFilesX86')) {
            $root = [Environment]::GetFolderPath($folder)
            if ([string]::IsNullOrWhiteSpace($root)) { continue }
            $candidate = [IO.Path]::Combine($root, 'LibreOffice', 'program', 'soffice.com')
            if ([IO.File]::Exists($candidate)) { $office = $candidate; break }
        }
        @{
            powerpoint = Test-Path -LiteralPath 'Registry::HKEY_CLASSES_ROOT\PowerPoint.Application\CLSID'
            word = Test-Path -LiteralPath 'Registry::HKEY_CLASSES_ROOT\Word.Application\CLSID'
            libreoffice = $office
        } | ConvertTo-Json -Compress
    "#,
    )?;
    let value: serde_json::Value = serde_json::from_str(&run_tool(
        command,
        "检测资料转换软件",
        Duration::from_secs(8),
    )?)
    .map_err(|_| "无法识别本机资料转换软件")?;
    Ok(super::conversion::Installed {
        powerpoint: value["powerpoint"]
            .as_bool()
            .ok_or("PowerPoint 安装检测无效")?,
        word: value["word"].as_bool().ok_or("Word 安装检测无效")?,
        libreoffice: value["libreoffice"]
            .as_str()
            .map(PathBuf::from)
            .and_then(super::conversion::installed_executable),
    })
}

pub(super) fn convert_office(
    input: &Path,
    output: &Path,
    format: Format,
    stop: &StopToken,
) -> Result<(), String> {
    let application = match format {
        Format::PowerPoint => "PowerPoint",
        Format::Word => "Word",
        Format::Pdf => return Err("PDF 无需 Office 转换".into()),
    };
    let mut command = powershell(include_str!("office.ps1"))?;
    command
        .env("WORKBENCH_DOCUMENT_APP", application)
        .env("WORKBENCH_DOCUMENT_INPUT", input)
        .env("WORKBENCH_DOCUMENT_OUTPUT", output);
    check_running(stop)?;
    run_tool(
        command,
        &format!("{application} 导出 PDF"),
        Duration::from_secs(930),
    )
    .map(|_| ())
}

pub(super) fn render_pdf(
    input: &Path,
    destination: &Path,
    max_pages: u32,
    stop: &StopToken,
) -> Result<u32, String> {
    let mut command = powershell(include_str!("pdf.ps1"))?;
    command
        .env("WORKBENCH_DOCUMENT_INPUT", input)
        .env("WORKBENCH_DOCUMENT_OUTPUT", destination)
        .env("WORKBENCH_DOCUMENT_PAGES", max_pages.to_string());
    run_command(
        command,
        "PDF 页图生成",
        Duration::from_secs(930),
        Some(stop),
    )?
    .parse()
    .map_err(|_| "无法读取 PDF 导出页数".into())
}

fn powershell(script: &str) -> Result<Command, String> {
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut system = [0u16; 32768];
    let size = unsafe { GetSystemDirectoryW(system.as_mut_ptr(), system.len() as u32) } as usize;
    if size == 0 || size >= system.len() {
        return Err("Windows 系统目录不可用".into());
    }
    use std::os::windows::ffi::OsStringExt;
    let system = std::path::PathBuf::from(std::ffi::OsString::from_wide(&system[..size]));
    let encoded: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut command = Command::new(system.join(r"WindowsPowerShell\v1.0\powershell.exe"));
    command
        .creation_flags(0x08000000)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-EncodedCommand",
        ])
        .arg(STANDARD.encode(encoded));
    Ok(command)
}
