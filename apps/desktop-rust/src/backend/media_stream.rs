use super::Body;
use crate::file_identity::{identify, open_read_only};
use http_body_util::{BodyExt, Empty, StreamBody};
use hyper::{
    body::{Bytes, Frame},
    header::{self, HeaderValue},
    Response, StatusCode,
};
use std::{
    fs::{self, File},
    io::{self, Seek, SeekFrom},
    path::Path,
};
use tokio::io::AsyncReadExt;

type Failure = (StatusCode, &'static str);
const MISSING: Failure = (StatusCode::NOT_FOUND, "媒体文件不存在");
const UNSAFE: Failure = (StatusCode::BAD_REQUEST, "媒体文件路径无效");
const UNAVAILABLE: Failure = (StatusCode::INTERNAL_SERVER_ERROR, "媒体文件暂不可读取");

fn file_error(error: io::Error) -> Failure {
    match error.kind() {
        io::ErrorKind::NotFound => MISSING,
        io::ErrorKind::PermissionDenied => UNSAFE,
        _ => UNAVAILABLE,
    }
}

fn open_file(root: &Path, relative: &str) -> Result<File, Failure> {
    let mut path = root.to_owned();
    for segment in relative.split(|c| c == '/' || (cfg!(windows) && c == '\\')) {
        let name = segment.to_ascii_lowercase();
        if segment.is_empty()
            || matches!(name.as_str(), "." | ".." | ".git" | ".ssh" | "auth.json")
            || name.starts_with(".env")
            || name.contains("credentials")
            || name.contains("secrets")
            || segment.contains(['\\', ':', '\0'])
        {
            return Err(UNSAFE);
        }
        path.push(segment);
    }
    let checked = || -> Result<File, Failure> {
        if !fs::symlink_metadata(&path).map_err(file_error)?.is_file()
            || dunce::canonicalize(&path).map_err(file_error)? != path
        {
            return Err(UNSAFE);
        }
        open_read_only(&path).map_err(file_error)
    };
    let file = checked()?;
    let actual = identify(&file).map_err(file_error)?;
    if actual.links == 0
        || !file.metadata().map_err(file_error)?.is_file()
        || identify(&checked()?).map_err(file_error)? != actual
    {
        return Err(UNSAFE);
    }
    Ok(file)
}

struct Media {
    file: File,
    mime: &'static str,
    size: u64,
    range: Result<Option<(u64, u64)>, ()>,
}

pub(super) fn scoped_mp4(
    root: &Path,
    relative: &str,
    range: Option<&str>,
) -> Result<Response<Body>, String> {
    scoped_media(root, relative, "video/mp4", range)
}

pub(super) fn scoped_media(
    root: &Path,
    relative: &str,
    mime: &'static str,
    range: Option<&str>,
) -> Result<Response<Body>, String> {
    let file = open_file(root, relative).map_err(|(_, message)| message.to_owned())?;
    open_media(file, mime, range)
}

pub(super) fn open_media(
    file: File,
    mime: &'static str,
    range: Option<&str>,
) -> Result<Response<Body>, String> {
    Ok(Media::prepare(file, mime, range)
        .map_err(|(_, message)| message.to_owned())?
        .response(false))
}

impl Media {
    fn prepare(mut file: File, mime: &'static str, range: Option<&str>) -> Result<Self, Failure> {
        let size = file.metadata().map_err(file_error)?.len();
        let range = range.map(|value| byte_range(value, size)).transpose();
        if let Ok(Some((start, _))) = range {
            file.seek(SeekFrom::Start(start)).map_err(file_error)?;
        }
        Ok(Self {
            file,
            mime,
            size,
            range,
        })
    }

    fn response(self, head: bool) -> Response<Body> {
        let (status, length, content_range) = match self.range {
            Err(()) => (
                StatusCode::RANGE_NOT_SATISFIABLE,
                0,
                Some(format!("bytes */{}", self.size)),
            ),
            Ok(Some((start, end))) => (
                StatusCode::PARTIAL_CONTENT,
                end - start + 1,
                Some(format!("bytes {start}-{end}/{}", self.size)),
            ),
            Ok(None) => (StatusCode::OK, self.size, None),
        };
        let body = if head || length == 0 {
            Empty::new().boxed_unsync()
        } else {
            let file = tokio::fs::File::from_std(self.file);
            let stream =
                futures_util::stream::unfold((file, length), |(mut file, remaining)| async move {
                    if remaining == 0 {
                        return None;
                    }
                    let mut bytes = vec![0; remaining.min(128 * 1024) as usize];
                    match file.read(&mut bytes).await {
                        Ok(read) if read > 0 => {
                            bytes.truncate(read);
                            Some((
                                Ok(Frame::data(Bytes::from(bytes))),
                                (file, remaining - read as u64),
                            ))
                        }
                        _ => {
                            eprintln!("媒体文件读取中断");
                            None
                        }
                    }
                });
            StreamBody::new(stream).boxed_unsync()
        };
        let mut response = Response::new(body);
        *response.status_mut() = status;
        let headers = response.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(self.mime));
        headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        headers.insert(header::CONTENT_LENGTH, length.into());
        if let Some(range) = content_range {
            headers.insert(header::CONTENT_RANGE, range.parse().expect("numeric range"));
        }
        response
    }
}

pub(super) fn byte_range(value: &str, size: u64) -> Result<(u64, u64), ()> {
    let (first, last) = value
        .strip_prefix("bytes=")
        .and_then(|value| value.split_once('-'))
        .ok_or(())?;
    let parse = |value: &str| {
        if value.bytes().all(|byte| byte.is_ascii_digit()) {
            value.parse::<u64>().ok()
        } else {
            None
        }
    };
    let end = size.checked_sub(1).ok_or(())?;
    if first.is_empty() {
        let suffix = parse(last).filter(|length| *length != 0).ok_or(())?;
        return Ok((size.saturating_sub(suffix), end));
    }
    let start = parse(first).filter(|start| *start <= end).ok_or(())?;
    let last = if last.is_empty() {
        end
    } else {
        parse(last).ok_or(())?.min(end)
    };
    (start <= last).then_some((start, last)).ok_or(())
}

pub(super) fn file_response(
    file: File,
    size: u64,
    name: &str,
    mime: Option<&'static str>,
    download: bool,
) -> Response<Body> {
    let file = tokio::fs::File::from_std(file);
    let stream = futures_util::stream::unfold((file, size), |(mut file, remaining)| async move {
        if remaining == 0 {
            return None;
        }
        let mut buffer = vec![0; remaining.min(128 * 1024) as usize];
        let read = file
            .read(&mut buffer)
            .await
            .ok()
            .filter(|read| *read != 0)?;
        buffer.truncate(read);
        Some((
            Ok(Frame::data(Bytes::from(buffer))),
            (file, remaining - read as u64),
        ))
    });
    let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
    let headers = response.headers_mut();
    let attachment = download || mime.is_none();
    let mime = if attachment {
        "application/octet-stream"
    } else {
        mime.unwrap_or("application/octet-stream")
    };
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    if attachment {
        let filename =
            percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
        if let Ok(value) =
            HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{filename}"))
        {
            headers.insert(header::CONTENT_DISPOSITION, value);
        }
    }
    response
}
