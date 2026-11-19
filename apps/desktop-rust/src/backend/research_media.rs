use super::{public_web, publishing};
use crate::workspace::research::downloads::{
    signature_matches, MediaProof, IMAGE_LIMIT, VIDEO_LIMIT,
};
use sha2::{Digest, Sha256};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::Url;

const VIDEO_HOSTS: &[&str] = &["xhscdn.com", "douyinvod.com", "amemv.com", "zjcdn.com"];
const IMAGE_HOSTS: &[&str] = &[
    "xhscdn.com",
    "douyinpic.com",
    "byteimg.com",
    "ibyteimg.com",
    "pstatp.com",
];

fn media_url(value: &str, video: bool) -> Result<Url, String> {
    if value.len() > 8192 {
        return Err("媒体地址过长".into());
    }
    let value = if value.starts_with("//") {
        format!("https:{value}")
    } else {
        value.to_owned()
    };
    let mut url = Url::parse(&value).map_err(|_| "媒体地址无法识别")?;
    if url.scheme() == "http" {
        url.set_scheme("https").map_err(|_| "媒体地址无法识别")?;
    }
    let host = url.host_str().ok_or("媒体地址缺少域名")?;
    let allowed = if video { VIDEO_HOSTS } else { IMAGE_HOSTS };
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    let official = video
        && (path == "/aweme/v1/play"
            && matches!(
                host,
                "www.iesdouyin.com" | "aweme.snssdk.com" | "www.douyin.com"
            )
            || path == "/aweme/v1/playwm"
                && matches!(host, "www.iesdouyin.com" | "aweme.snssdk.com"));
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || (!official
            && !allowed.iter().any(|domain| {
                host == *domain
                    || host
                        .strip_suffix(*domain)
                        .is_some_and(|head| head.ends_with('.'))
            }))
    {
        return Err("媒体来源尚未支持，未开始下载".into());
    }
    url.set_fragment(None);
    Ok(url)
}

enum Reply {
    Redirect(String),
    Saved(MediaProof),
}

pub(super) fn download(
    value: &str,
    video: bool,
    output: &mut dyn Write,
    closing: &AtomicBool,
) -> Result<MediaProof, String> {
    let mut url = media_url(value, video)?;
    for _ in 0..=3 {
        if closing.load(Ordering::Acquire) {
            return Err("下载已停止".into());
        }
        match transfer(&url, video, output, closing)? {
            Reply::Redirect(location) => {
                let target = url.join(&location).map_err(|_| "媒体跳转地址无效")?;
                url = media_url(target.as_str(), video)?;
            }
            Reply::Saved(result) => return Ok(result),
        }
    }
    Err("媒体跳转次数过多".into())
}

fn transfer(
    url: &Url,
    video: bool,
    output: &mut dyn Write,
    closing: &AtomicBool,
) -> Result<Reply, String> {
    let limit = if video { VIDEO_LIMIT } else { IMAGE_LIMIT };
    let mut command = publishing::system_command("GET", if video { "7200" } else { "900" })?;
    public_web::research_proxy(&mut command, if video { "video/mp4" } else { "image/*" });
    command.args([
        "--include",
        "--suppress-connect-headers",
        "--speed-limit",
        "1",
        "--speed-time",
        "90",
        "--max-filesize",
        &limit.to_string(),
        "--globoff",
    ]);
    let config = format!(
        "url = {}\n",
        serde_json::to_string(url.as_str()).map_err(|_| "媒体地址不能提交")?
    );
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动研究媒体读取程序")?;
    let result = (|| {
        child
            .stdin
            .take()
            .ok_or("媒体地址不能提交")?
            .write_all(config.as_bytes())
            .map_err(|_| "媒体地址不能提交")?;
        let mut stream = BufReader::new(child.stdout.take().ok_or("媒体响应无法读取")?);
        let headers = headers(&mut stream)?;
        if matches!(headers.status, 301 | 302 | 303 | 307 | 308) {
            return headers
                .location
                .map(Reply::Redirect)
                .ok_or_else(|| "媒体跳转缺少目标".to_owned());
        }
        if headers.status != 200
            || !headers
                .mime
                .starts_with(if video { "video/" } else { "image/" })
            || headers.encoded
        {
            return Err(format!("来源未返回可下载媒体（HTTP {}）", headers.status));
        }
        if headers
            .size
            .is_some_and(|size| !(12..=limit).contains(&size))
        {
            return Err("媒体大小无效或超过单文件限制".into());
        }
        meter(&mut stream, output, video, headers.size, closing).map(Reply::Saved)
    })();
    if !matches!(&result, Ok(Reply::Saved(_))) {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|_| "媒体下载进程退出状态未确认")?;
    if matches!(&result, Ok(Reply::Saved(_))) && !status.success() {
        return Err("媒体传输中断，文件未保存".into());
    }
    result
}

struct Headers {
    status: u16,
    mime: String,
    location: Option<String>,
    size: Option<u64>,
    encoded: bool,
}

fn headers(stream: &mut impl BufRead) -> Result<Headers, String> {
    let mut bounded = stream.take(32 * 1024);
    let mut line = String::new();
    bounded
        .read_line(&mut line)
        .map_err(|_| "媒体响应头无法读取")?;
    let status = line
        .split_ascii_whitespace()
        .nth(1)
        .filter(|_| line.starts_with("HTTP/1."))
        .and_then(|text| text.parse().ok())
        .ok_or("研究代理或媒体来源未返回有效响应")?;
    let mut result = Headers {
        status,
        mime: String::new(),
        location: None,
        size: None,
        encoded: false,
    };
    loop {
        line.clear();
        let read = bounded
            .read_line(&mut line)
            .map_err(|_| "媒体响应头无法读取")?;
        if read == 0 {
            return Err("媒体响应头不完整或过长".into());
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return Ok(result);
        }
        let (name, value) = line.split_once(':').ok_or("媒体响应头格式无效")?;
        let value = value.trim();
        match name.to_ascii_lowercase().as_str() {
            "content-type" => result.mime = value.to_ascii_lowercase(),
            "location" if result.location.is_none() => result.location = Some(value.to_owned()),
            "content-length" if result.size.is_none() => {
                result.size = Some(value.parse().map_err(|_| "媒体长度无法读取")?)
            }
            "content-encoding" => result.encoded |= !value.eq_ignore_ascii_case("identity"),
            "location" | "content-length" => return Err("媒体响应标头重复".into()),
            _ => (),
        }
    }
}

fn meter(
    stream: &mut impl Read,
    output: &mut dyn Write,
    video: bool,
    size: Option<u64>,
    closing: &AtomicBool,
) -> Result<MediaProof, String> {
    let limit = size.unwrap_or(if video { VIDEO_LIMIT } else { IMAGE_LIMIT });
    let mut buffer = [0; 64 * 1024];
    let mut prefix = Vec::with_capacity(16);
    let mut bytes = 0u64;
    let mut hash = Sha256::new();
    loop {
        if closing.load(Ordering::Acquire) {
            return Err("下载已停止".into());
        }
        let length = stream.read(&mut buffer).map_err(|_| "媒体读取中断")?;
        if length == 0 {
            break;
        }
        bytes += length as u64;
        if bytes > limit {
            return Err("媒体文件超过本次大小限制".into());
        }
        let chunk = &buffer[..length];
        prefix.extend_from_slice(&chunk[..chunk.len().min(16 - prefix.len())]);
        output
            .write_all(chunk)
            .map_err(|_| "媒体暂存失败，请检查磁盘空间")?;
        hash.update(chunk);
    }
    if bytes < 12 || size.is_some_and(|size| size != bytes) {
        return Err("媒体文件未下载完整".into());
    }
    let formats: &[(&str, &str)] = if video {
        &[("mp4", "video/mp4")]
    } else {
        &[
            ("jpg", "image/jpeg"),
            ("png", "image/png"),
            ("webp", "image/webp"),
            ("avif", "image/avif"),
        ]
    };
    let (extension, mime) = formats
        .iter()
        .find(|(_, mime)| signature_matches(&prefix, mime))
        .ok_or("下载内容与媒体类型不一致")?;
    Ok(MediaProof {
        extension,
        mime,
        bytes,
        sha256: format!("{:x}", hash.finalize()),
    })
}

#[cfg(test)]
#[test]
fn research_media_stream_checks_redirect_rules_length_and_format() {
    use std::io::Cursor;
    assert!(media_url("//static.xhscdn.com/object", false).is_ok());
    assert!(media_url("https://xhscdn.com.unrelated.test/file", false).is_err());
    assert!(media_url("https://www.douyin.com/aweme/v1/playwm?id=one", true).is_err());
    let body = b"\xff\xd8\xff\xe0fixture image payload";
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: image/jpeg\r\n\r\n",
        body.len()
    );
    let mut bytes = response.into_bytes();
    bytes.extend_from_slice(body);
    let mut stream = Cursor::new(bytes);
    let header = headers(&mut stream).unwrap();
    let mut output = Vec::new();
    let closing = AtomicBool::new(false);
    let saved = meter(&mut stream, &mut output, false, header.size, &closing).unwrap();
    assert_eq!(output, body);
    assert_eq!(saved.extension, "jpg");
    assert!(meter(
        &mut Cursor::new(body),
        &mut Vec::new(),
        false,
        Some(body.len() as u64 + 1),
        &closing
    )
    .is_err());
    assert!(meter(
        &mut Cursor::new(b"<html>Denied</html>"),
        &mut Vec::new(),
        false,
        None,
        &closing
    )
    .is_err());
}
