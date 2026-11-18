use super::{error, state_json, Backend, Body};
use crate::workspace::history;
use http_body_util::{BodyExt, StreamBody};
use hyper::{
    body::{Bytes, Frame},
    header::{self, HeaderValue},
    Response, StatusCode, Uri,
};
use std::{collections::HashMap, sync::Arc};
use tokio::io::AsyncReadExt;

pub(super) async fn handle(backend: Arc<Backend>, uri: &Uri) -> Response<Body> {
    if uri.path() == "/api/history" {
        return state_json(backend, |backend| history::list(&backend.workspace)).await;
    }
    let Some(query) = uri
        .query()
        .and_then(|query| tauri::Url::parse(&format!("http://localhost/?{query}")).ok())
    else {
        return error(StatusCode::BAD_REQUEST, "缺少创作记录编号");
    };
    let mut fields: HashMap<_, _> = query.query_pairs().into_owned().collect();
    let (Some(project), Some(id)) = (fields.remove("projectId"), fields.remove("id")) else {
        return error(StatusCode::BAD_REQUEST, "缺少创作记录编号");
    };
    if !crate::conversations::is_thread_id(&project) || id.is_empty() || id.len() > 4096 {
        return error(StatusCode::BAD_REQUEST, "创作记录编号无效");
    }
    if uri.path() == "/api/history/detail" {
        return state_json(backend, move |backend| {
            history::detail(&backend.workspace, &project, &id)
        })
        .await;
    }
    let Some(name) = fields.remove("name") else {
        return error(StatusCode::BAD_REQUEST, "缺少成品文件名");
    };
    let download = fields.get("download").is_some_and(|value| value == "1");
    match tokio::task::spawn_blocking(move || {
        let (file, mime) = history::file(&backend.workspace, &project, &id, &name)
            .map_err(|error| error.to_string())?;
        let size = file.metadata().map_err(|error| error.to_string())?.len();
        Ok::<_, String>((file, size, name, mime))
    })
    .await
    {
        Ok(Ok((file, size, name, mime))) => file_response(file, size, &name, mime, download),
        Ok(Err(message)) => error(StatusCode::NOT_FOUND, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "成品文件不可读取"),
    }
}

fn file_response(
    file: std::fs::File,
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
