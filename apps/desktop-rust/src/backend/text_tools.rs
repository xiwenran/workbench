use super::{error, json_response, public_web, Backend, Body};
use crate::workspace::history::tools::Target;
use http_body_util::{BodyDataStream, BodyExt, Limited};
use hyper::{body::Incoming, header, Request, Response, StatusCode};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use pulldown_cmark::{html, Event, Options, Parser, Tag};
use serde_json::{json, Value};
use std::{io::Cursor, sync::Arc};

const DOC_LIMIT: usize = 2 * 1024 * 1024;
const IMAGE_LIMIT: u64 = 24 * 1024 * 1024;

#[path = "text_tools_native.rs"]
mod native;

#[derive(Clone, Copy)]
pub(super) enum Tool {
    Translate,
    Format,
    Html,
    Web,
    Youtube,
    Compress,
}

pub(super) fn route(path: &str) -> Option<(&str, Tool)> {
    let (project, tool) = path
        .strip_prefix("/api/projects/")?
        .split_once("/text-tools/")?;
    if !crate::conversations::is_thread_id(project) {
        return None;
    }
    Some((
        project,
        match tool {
            "translate" => Tool::Translate,
            "format" => Tool::Format,
            "markdown-to-html" => Tool::Html,
            "url-to-markdown" => Tool::Web,
            "youtube-transcript" => Tool::Youtube,
            "compress-image" => Tool::Compress,
            _ => return None,
        },
    ))
}

enum Input {
    Json(Value),
    Picture {
        data: hyper::body::Bytes,
        name: String,
        dimension: u32,
    },
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    project: String,
    tool: Tool,
    request: Request<Incoming>,
) -> Response<Body> {
    let input = if matches!(tool, Tool::Compress) {
        match image_input(request).await {
            Ok(input) => input,
            Err(message) => return error(StatusCode::BAD_REQUEST, &message),
        }
    } else {
        let body = match Limited::new(request.into_body(), DOC_LIMIT * 6 + 4096)
            .collect()
            .await
        {
            Ok(body) => body.to_bytes(),
            Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "文字工具请求过大"),
        };
        let value = match serde_json::from_slice::<Value>(&body) {
            Ok(value) => value,
            Err(_) => return error(StatusCode::BAD_REQUEST, "文字工具请求格式无效"),
        };
        Input::Json(value)
    };
    match tokio::task::spawn_blocking(move || run(&backend, &project, tool, input)).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "文字工具运行未完成"),
    }
}

async fn image_input(request: Request<Incoming>) -> Result<Input, String> {
    let boundary = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| multer::parse_boundary(value).ok())
        .filter(|boundary| !boundary.is_empty() && boundary.len() <= 70)
        .ok_or("请选择图片文件")?;
    let limits = multer::Constraints::new()
        .allowed_fields(vec!["file", "maxDimension"])
        .size_limit(
            multer::SizeLimit::new()
                .whole_stream(IMAGE_LIMIT + 4096)
                .per_field(32)
                .for_field("file", IMAGE_LIMIT),
        );
    let mut form = multer::Multipart::with_constraints(
        BodyDataStream::new(request.into_body()),
        boundary,
        limits,
    );
    let mut picture = None;
    let mut dimension = None;
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|_| "图片文件超过 24 MiB 或上传不完整")?
    {
        match field.name() {
            Some("file") if picture.is_none() => {
                let name = field.file_name().ok_or("请选择图片文件")?.to_owned();
                let data = field
                    .bytes()
                    .await
                    .map_err(|_| "图片文件超过 24 MiB 或上传不完整")?;
                picture = Some((name, data));
            }
            Some("maxDimension") if dimension.is_none() => {
                let text = field.text().await.map_err(|_| "图片尺寸参数无效")?;
                dimension = Some(
                    text.parse::<u32>()
                        .ok()
                        .filter(|value| (1..=16384).contains(value))
                        .ok_or("图片长边必须为 1 到 16384 的整数")?,
                );
            }
            _ => return Err("图片上传表单无效".into()),
        }
    }
    let (name, data) = picture.ok_or("请选择图片文件")?;
    Ok(Input::Picture {
        data,
        name,
        dimension: dimension.unwrap_or(1200),
    })
}

fn run(backend: &Backend, project: &str, tool: Tool, input: Input) -> Result<Value, String> {
    let target = Target::open(&backend.workspace, project).map_err(|error| error.to_string())?;
    let (category, prefix, extension, bytes, fields) = match (tool, input) {
        (Tool::Translate | Tool::Format, Input::Json(input)) => {
            let task = native::Task::parse(tool, &input)?;
            let category = task.category();
            let written = native::run(backend, task)?;
            (
                category,
                category.into(),
                "md",
                format!("{}\n", written.text).into_bytes(),
                json!({"text":written.text,"nativeThreadId":written.thread,"nativeTurnId":written.turn}),
            )
        }
        (Tool::Html, Input::Json(input)) => {
            let markdown = input["markdown"]
                .as_str()
                .filter(|text| !text.trim().is_empty() && text.len() <= DOC_LIMIT)
                .ok_or("请输入 2 MiB 以内的 Markdown 正文")?;
            let html = standalone_html(markdown);
            if html.len() > 8 * 1024 * 1024 {
                return Err("转换后的 HTML 超过 8 MiB，请分段转换".into());
            }
            (
                "html",
                "page".into(),
                "html",
                html.as_bytes().to_vec(),
                json!({"html":html}),
            )
        }
        (Tool::Web, Input::Json(input)) => {
            let response = public_web::load(&json!({"type":"url","url":input["url"]}))?;
            let markdown = response["content"].as_str().ok_or("网页缺少可读取的正文")?;
            (
                "url-to-markdown",
                "page".into(),
                "md",
                format!("{markdown}\n").into_bytes(),
                json!({"markdown":markdown}),
            )
        }
        (Tool::Youtube, Input::Json(input)) => {
            let response = public_web::load(&json!({"type":"youtube","url":input["url"]}))?;
            let document = response["content"]
                .as_str()
                .ok_or("视频缺少可读取的公开字幕")?;
            let (title, text) = document
                .strip_prefix("# ")
                .and_then(|body| body.split_once("\n\n"))
                .unwrap_or(("", document));
            (
                "youtube",
                "subtitle".into(),
                "md",
                format!("{document}\n").into_bytes(),
                json!({"text":text, "title":title}),
            )
        }
        (
            Tool::Compress,
            Input::Picture {
                data,
                name,
                dimension,
            },
        ) => {
            let (bytes, extension) = compress(&data, dimension)?;
            let original = std::path::Path::new(&name)
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or("图片");
            let prefix: String = original
                .chars()
                .take(48)
                .map(|character| {
                    if character.is_alphanumeric() || matches!(character, '-' | '_') {
                        character
                    } else {
                        '_'
                    }
                })
                .collect();
            let field = json!({"originalSize":data.len(), "compressedSize":bytes.len()});
            (
                "images",
                format!("{prefix}-compressed"),
                extension,
                bytes,
                field,
            )
        }
        _ => return Err("文字工具输入类型不符".into()),
    };
    let _guard = backend
        .native_mutation
        .lock()
        .map_err(|_| "项目结果暂不可保存")?;
    let mut output = target
        .save(&backend.workspace, category, &prefix, extension, &bytes)
        .map_err(|error| error.to_string())?;
    output
        .as_object_mut()
        .ok_or("工具结果格式无效")?
        .extend(fields.as_object().ok_or("工具结果显示格式无效")?.clone());
    Ok(output)
}

fn standalone_html(text: &str) -> String {
    let body = markdown_body(text);
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES;
    let events = Parser::new_ext(body, options).map(|event| match event {
        Event::Html(value) | Event::InlineHtml(value) => Event::Text(value),
        Event::Start(Tag::Link {
            link_type,
            dest_url,
            title,
            id,
        }) if !safe_url(&dest_url, false) => Event::Start(Tag::Link {
            link_type,
            dest_url: "#".into(),
            title,
            id,
        }),
        Event::Start(Tag::Image {
            link_type,
            dest_url,
            title,
            id,
        }) if !safe_url(&dest_url, true) => Event::Start(Tag::Image {
            link_type,
            dest_url: "data:,".into(),
            title,
            id,
        }),
        event => event,
    });
    let mut rendered = String::new();
    html::push_html(&mut rendered, events);
    let title = body
        .lines()
        .find_map(|line| line.strip_prefix("# "))
        .unwrap_or("工作台文稿")
        .trim()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: http: data: file:">
<title>{title}</title>
<style>body{{font:17px/1.8 system-ui,sans-serif;color:#24292f;background:#f6f7f8;margin:0;padding:24px}}main{{max-width:800px;margin:auto;background:#fff;padding:32px;overflow-wrap:anywhere}}img{{max-width:100%;height:auto}}pre,table{{max-width:100%;overflow:auto}}pre{{background:#f6f7f8;padding:12px}}table{{border-collapse:collapse}}th,td{{border:1px solid #d8dee4;padding:6px 10px}}blockquote{{padding-left:1rem;margin-left:0;border-left:3px solid #d8dee4}}</style></head>
<body><main>{rendered}</main></body></html>"#
    )
}

fn markdown_body(text: &str) -> &str {
    let text = text.trim_start_matches('\u{feff}');
    let mut lines = text.split_inclusive('\n');
    let Some(first) = lines.next().filter(|line| line.trim_end() == "---") else {
        return text;
    };
    let mut bytes = first.len();
    for line in lines {
        bytes += line.len();
        if matches!(line.trim_end(), "---" | "...") {
            return &text[bytes..];
        }
    }
    text
}

fn safe_url(value: &str, image: bool) -> bool {
    let value = value.trim();
    if value.chars().any(char::is_control) || value.contains('\\') || value.starts_with("//") {
        return false;
    }
    match tauri::Url::parse(value) {
        Ok(url) => {
            (matches!(url.scheme(), "http" | "https") || (!image && url.scheme() == "mailto"))
                && url.username().is_empty()
                && url.password().is_none()
        }
        Err(_) => !value.contains(':') && !value.starts_with('/'),
    }
}

fn compress(data: &[u8], dimension: u32) -> Result<(Vec<u8>, &'static str), String> {
    let input = image::guess_format(data).map_err(|_| "图片格式无法识别")?;
    let (format, extension) = match input {
        ImageFormat::Png => (input, "png"),
        ImageFormat::Jpeg => (input, "jpg"),
        ImageFormat::WebP => (input, "webp"),
        ImageFormat::Bmp => (ImageFormat::Png, "png"),
        ImageFormat::Tiff => (ImageFormat::Png, "png"),
        _ => return Err("请选择 PNG、JPEG、WebP、BMP 或 TIFF 图片".into()),
    };
    let mut decoder = ImageReader::with_format(Cursor::new(data), input)
        .into_decoder()
        .map_err(|_| "图片尺寸无法读取")?;
    let (width, height) = decoder.dimensions();
    crate::media::check_image_size(width, height)?;
    let orientation = decoder.orientation().map_err(|_| "图片方向信息无法读取")?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| "图片无法解码")?;
    image.apply_orientation(orientation);
    let downscale = width.max(height) > dimension;
    let image = if downscale {
        image.thumbnail(dimension, dimension)
    } else {
        image
    };
    let mut output = Cursor::new(Vec::new());
    if format == ImageFormat::Jpeg {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 85)
            .encode_image(&image)
            .map_err(|_| "压缩图片无法编码")?;
    } else {
        image
            .write_to(&mut output, format)
            .map_err(|_| "压缩图片无法编码")?;
    }
    let bytes = output.into_inner();
    if !downscale && input == format && bytes.len() >= data.len() {
        return Ok((data.to_vec(), extension));
    }
    Ok((bytes, extension))
}

#[cfg(test)]
#[test]
fn text_tools_save_legacy_artifacts_without_changing_project_text() {
    use crate::workspace::{history, Workspace};
    use std::{fs, path::Path};

    let html = standalone_html("---\ntitle: 前言\n---\n# 文档 & 验收\n\n<table><script>alert(1)</script></table>\n\n[链接](javascript:alert%281%29)\n\n| 列 |\n| --- |\n| 行 |");
    assert!(html.contains("文档 &amp; 验收") && html.contains("<table>"));
    assert!(html.contains("&lt;script&gt;") && !html.contains("<script>"));
    assert!(!html.contains("href=\"javascript:"));

    let mut raw = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        80,
        40,
        image::Rgba([10, 20, 30, 128]),
    ))
    .write_to(&mut raw, ImageFormat::Png)
    .unwrap();
    let (bytes, extension) = compress(raw.get_ref(), 40).unwrap();
    assert_eq!(extension, "png");
    let image = image::load_from_memory(&bytes).unwrap().into_rgba8();
    assert_eq!(image.dimensions(), (40, 20));
    assert_eq!(image.get_pixel(0, 0)[3], 128);

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let data = crate::profile::safe_subdir(&root, "appData").unwrap();
    let workspace = Workspace::new(data, projects);
    let project = workspace
        .create_project(&json!({"name":"工具样本"}))
        .unwrap();
    let id = project["project"]["id"].as_str().unwrap();
    let path = Path::new(project["project"]["path"].as_str().unwrap());
    fs::write(path.join("content/normalized.md"), "当前正文").unwrap();
    let target = Target::open(&workspace, id).unwrap();
    let saved = target
        .save(&workspace, "html", "page", "html", html.as_bytes())
        .unwrap();
    let artifact = saved["id"].as_str().unwrap();
    assert_eq!(
        history::detail(&workspace, id, artifact).unwrap()["text"],
        html
    );
    let image = target
        .save(
            &workspace,
            "images",
            "fixture-compressed",
            extension,
            &bytes,
        )
        .unwrap();
    assert!(
        history::detail(&workspace, id, image["id"].as_str().unwrap()).unwrap()["item"]["files"][0]
            ["image"]
            == true
    );
    assert_eq!(
        fs::read_to_string(path.join("content/normalized.md")).unwrap(),
        "当前正文"
    );
}
