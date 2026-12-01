use super::index::links;
use crate::backend::Engine;
use crate::file_identity::{identify, open_read_only};
use serde_json::{json, Value};
use std::error::Error;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

pub enum Preview {
    Image { mime: &'static str, bytes: Vec<u8> },
    Text(Value),
}

pub fn get(engine: &Engine, thread_id: &str, input: &str) -> Result<Preview, Box<dyn Error>> {
    let link = links(engine)?
        .remove(thread_id)
        .ok_or("此会话没有可确认的项目目录。")?;
    let cwd = link["cwd"].as_str().ok_or("此会话没有可确认的项目目录。")?;
    let thread = engine.request(
        "thread/read",
        json!({"threadId":thread_id,"includeTurns":false}),
    )?;
    let root = dunce::canonicalize(cwd)?;
    let claimed_cwd = thread["thread"]["cwd"]
        .as_str()
        .ok_or("会话目录归属不一致。")?;
    if thread["thread"]["id"].as_str() != Some(thread_id)
        || dunce::canonicalize(claimed_cwd)? != root
    {
        return Err("会话目录归属不一致。".into());
    }
    read(cwd, input)
}

fn read(cwd: &str, input: &str) -> Result<Preview, Box<dyn Error>> {
    if !Path::new(input).is_absolute()
        || input.encode_utf16().count() > 8192
        || input.chars().any(|value| (value as u32) < 32)
        || denied(input)
    {
        return Err("此文件路径不允许预览。".into());
    }
    let root = dunce::canonicalize(cwd)?;
    let actual = dunce::canonicalize(input)?;
    if actual == root || !actual.starts_with(&root) || actual.to_str().is_none_or(denied) {
        return Err("只能预览当前会话项目中的文件。".into());
    }
    let mut file = open_read_only(&actual)?;
    let metadata = file.metadata()?;
    let identity = identify(&file)?;
    if !metadata.is_file() || identity.links != 1 {
        return Err("只支持普通文件。".into());
    }
    let mut header = Vec::with_capacity(12);
    file.by_ref().take(12).read_to_end(&mut header)?;
    let mime = image_mime(&header);
    let limit = if mime.is_some() {
        50 * 1024 * 1024
    } else {
        512 * 1024
    };
    if metadata.len() > limit {
        return Err(if mime.is_some() {
            "图片超过 50 MB，请在本机查看。"
        } else {
            "文本超过 512 KB，请在本机编辑器中查看。"
        }
        .into());
    }
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(metadata.len() + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != metadata.len() {
        return Err("文件读取期间发生变化，请重试。".into());
    }
    if dunce::canonicalize(input)? != actual || dunce::canonicalize(cwd)? != root {
        return Err("文件位置已变化，请重新选择。".into());
    }
    let current = open_read_only(&actual)?;
    let current_metadata = current.metadata()?;
    if identify(&current)? != identity
        || metadata.modified()? != current_metadata.modified()?
        || metadata.len() != current_metadata.len()
    {
        return Err("文件读取期间发生变化，请重试。".into());
    }
    if let Some(mime) = mime {
        return Ok(Preview::Image { mime, bytes });
    }
    let text = std::str::from_utf8(&bytes)
        .ok()
        .filter(|value| !value.contains('\0'))
        .ok_or("此文件不是支持的图片或 UTF-8 文本。")?;
    let content = text.strip_prefix('\u{feff}').unwrap_or(text);
    let extension = Path::new(input)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    Ok(Preview::Text(
        json!({"path":input,"content":content,"language":extension,"truncated":false}),
    ))
}

fn denied(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".key")
        || lower.ends_with(".pem")
        || lower.split(['/', '\\']).any(|part| {
            if matches!(
                part,
                ".." | ".ssh" | ".git" | ".aws" | ".codex" | ".claude" | "auth.json"
            ) || part.starts_with(".env")
                || part.contains("credentials")
                || part.contains("secrets")
            {
                return true;
            }
            let stem = part.strip_suffix(".json").unwrap_or(part);
            [
                "", "access", "access_", "access-", "refresh", "refresh_", "refresh-",
            ]
            .iter()
            .any(|prefix| {
                stem.strip_prefix(prefix)
                    .is_some_and(|suffix| matches!(suffix, "token" | "tokens"))
            })
        })
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[255, 216, 255]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}
