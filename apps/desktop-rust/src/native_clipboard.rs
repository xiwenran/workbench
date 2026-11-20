pub(super) fn validate(text: &str) -> Result<(), String> {
    if text.trim().is_empty() || text.len() > 4 * 1024 * 1024 || text.contains('\0') {
        return Err("复制内容须为 4 MiB 以内的有效文本".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn copy(text: &str) -> Result<(), String> {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    let failure = "无法将回复写入系统剪贴板";
    let mut child = Command::new("/usr/bin/pbcopy")
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| failure)?;
    let written = child
        .stdin
        .take()
        .is_some_and(|mut input| input.write_all(text.as_bytes()).is_ok());
    if !written {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|_| failure)?;
    if !written || !status.success() {
        return Err(failure.into());
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn copy(window: windows_sys::Win32::Foundation::HWND, text: &str) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::GlobalFree,
        System::{
            DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
        },
    };
    const CF_UNICODETEXT: u32 = 13;
    let failure = "无法将回复写入系统剪贴板";
    let text: Vec<u16> = text.encode_utf16().chain([0]).collect();
    // Windows takes ownership only after SetClipboardData succeeds.
    let handle = unsafe { GlobalAlloc(GMEM_MOVEABLE, std::mem::size_of_val(text.as_slice())) };
    if handle.is_null() {
        return Err(failure.into());
    }
    let copied = unsafe {
        let bytes = GlobalLock(handle).cast::<u16>();
        if bytes.is_null() {
            false
        } else {
            std::ptr::copy_nonoverlapping(text.as_ptr(), bytes, text.len());
            GlobalUnlock(handle);
            if OpenClipboard(window) == 0 {
                false
            } else {
                let copied =
                    EmptyClipboard() != 0 && !SetClipboardData(CF_UNICODETEXT, handle).is_null();
                CloseClipboard();
                copied
            }
        }
    };
    if !copied {
        unsafe { GlobalFree(handle) };
        return Err(failure.into());
    }
    Ok(())
}

#[test]
fn clipboard_validation_preserves_multilingual_text_and_rejects_invalid_payloads() {
    assert!(validate("多行\nJavaScript 😀\n").is_ok());
    assert!(validate("  ").is_err());
    assert!(validate("正文\0不能截断").is_err());
    assert!(validate(&"中".repeat(4 * 1024 * 1024 / 3 + 1)).is_err());
}
