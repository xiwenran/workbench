use super::{decode, Backend, RESPONSE_LIMIT, STANDARD};
use crate::{
    backend::rongjing::{self, Action, CleanPreviewAccess},
    conversations::is_thread_id,
    file_identity::{identify, open_read_only},
};
use base64::Engine as _;
use hyper::body::Bytes;
use serde_json::{json, Map, Value};
use std::{
    io::Read,
    path::Path,
    sync::{atomic::Ordering, Arc},
};

const MAX_IMAGE: u64 = 20 * 1024 * 1024;
const MAX_PREVIEW_RESPONSE: usize = (RESPONSE_LIMIT - 4096) / 4 * 3;

pub(super) fn requires_confirmation(command: &str) -> bool {
    matches!(
        command,
        "notes:template-save" | "notes:collage-save" | "notes:common-text-save"
    )
}

pub(super) fn allowed_fields(
    command: &str,
    input: &Map<String, Value>,
) -> Option<&'static [&'static str]> {
    Some(match command {
        "notes:templates"
        | "notes:collage-templates"
        | "notes:backends"
        | "notes:common-texts"
        | "notes:music"
        | "notes:history" => &[],
        "notes:source" | "notes:background" => &["file"],
        "notes:cover" => &["sources", "title", "subtitle"],
        "notes:bg-prompt" => &[
            "target",
            "device",
            "scene",
            "greenscreen",
            "decor",
            "light",
            "angle",
            "extra",
            "aspectRatio",
        ],
        "notes:template-detect" => &["backgroundId", "templateKey", "templateType"],
        "notes:template-save" => &["key", "template"],
        "notes:collage-save" => &["name", "template"],
        "notes:common-text-save" => &["texts"],
        "notes:template-preview" => &[
            "backgroundId",
            "templateKey",
            "templateType",
            "sourceBackgroundId",
            "points",
            "fit",
        ],
        "notes:preview" if input.get("kind").and_then(Value::as_str) == Some("dewatermark") => {
            &["kind", "source", "strength"]
        }
        "notes:preview-status" | "notes:preview-release" => &["previewId"],
        "notes:preview-file" => &["previewId", "variant"],
        "notes:asset" => &["file", "kind"],
        "notes:batch" => &[
            "groups",
            "format",
            "fit",
            "maxWidth",
            "realismEnabled",
            "realismStrength",
            "diversify",
            "outputDirectory",
        ],
        "notes:operation" => match input.get("kind").and_then(Value::as_str) {
            Some("ai-background") => &[
                "kind",
                "target",
                "device",
                "scene",
                "greenscreen",
                "decor",
                "light",
                "angle",
                "extra",
                "aspectRatio",
                "count",
                "outputDirectory",
            ],
            Some("office") => &[
                "kind",
                "assetIds",
                "documentType",
                "maxPages",
                "backend",
                "outputDirectory",
            ],
            Some("collage") => &[
                "kind",
                "sources",
                "template",
                "format",
                "diversify",
                "backgroundId",
                "backgroundBlur",
                "outputDirectory",
            ],
            Some("dewatermark") => &["kind", "sources", "strength", "format", "outputDirectory"],
            Some("video") => &[
                "kind",
                "assetIds",
                "templateKeys",
                "maxWidth",
                "realismEnabled",
                "realismStrength",
                "outputDirectory",
            ],
            Some("page-video") => &[
                "kind",
                "groups",
                "holdSeconds",
                "turnSeconds",
                "fps",
                "direction",
                "maxWidth",
                "realismEnabled",
                "realismStrength",
                "musicMode",
                "musicIds",
                "musicVolume",
                "outputDirectory",
            ],
            _ => return None,
        },
        "notes:job" | "notes:cancel" => &["jobId"],
        "notes:export" => &["jobId", "directory"],
        _ => return None,
    })
}

pub(super) async fn run(
    backend: Arc<Backend>,
    project: &str,
    command: &str,
    input: Map<String, Value>,
) -> Result<Value, String> {
    if command == "notes:bg-prompt" {
        return rongjing::notes_background_prompt(input);
    }
    if requires_confirmation(command) {
        let (action, body) = shared_settings(command, input)?;
        return call(backend, action, body, false).await;
    }
    if command == "notes:asset" {
        let kind = input.get("kind").and_then(Value::as_str);
        if !matches!(kind, Some("office" | "video")) {
            return Err("当前制作命令接受 office 或 video 资料".into());
        }
        let target = selected_path(&input, "file")?.to_owned();
        let project = project.to_owned();
        let is_video = kind == Some("video");
        return tokio::task::spawn_blocking(move || {
            if is_video {
                rongjing::register_video_asset(&backend, &project, &target)
            } else {
                rongjing::register_office_asset(&backend, &project, &target)
            }
        })
        .await
        .map_err(|_| "资料登记结果未确认，请核对当前工作区")?;
    }
    let job_id = || {
        input
            .get("jobId")
            .and_then(Value::as_str)
            .filter(|id| is_thread_id(id))
            .map(str::to_owned)
            .ok_or_else(|| "融景任务编号无效".to_owned())
    };
    if command == "notes:export" {
        let job = job_id()?;
        let target = selected_path(&input, "directory")?.to_owned();
        let status = call(
            Arc::clone(&backend),
            Action::Job(project.into(), job.clone()),
            Bytes::new(),
            false,
        )
        .await?;
        if status["status"] != "completed" {
            return Err("请等待融景任务完成后再导出".into());
        }
        let project = project.to_owned();
        return tokio::task::spawn_blocking(move || {
            rongjing::export(&backend, &project, &job, &target)
        })
        .await
        .map_err(|_| "成品导出结果未确认，请核对保存目录")?;
    }
    if matches!(command, "notes:batch" | "notes:operation") {
        let project = project.to_owned();
        return tokio::task::spawn_blocking(move || {
            rongjing::start_notes(&backend, &project, input)
        })
        .await
        .map_err(|_| "制作任务提交结果未确认，请查询 history 中的原任务")?;
    }
    if command == "notes:template-preview" {
        let input = Value::Object(input);
        let body = serde_json::to_vec(&input).map_err(|_| "预览参数无法编码")?;
        if body.len() > 16 * 1024 {
            return Err("模板预览参数过大".into());
        }
        let (id, image) = tokio::task::spawn_blocking(move || {
            rongjing::template_preview_for_cli(&backend, &input, MAX_PREVIEW_RESPONSE)
        })
        .await
        .map_err(|_| "模板预览未完成")??;
        return Ok(
            json!({"previewId":id,"previewUrl":format!("/api/rongjing/previews/{id}"),
            "contentType":"image/png","base64":STANDARD.encode(image)}),
        );
    }
    if command == "notes:cover" {
        let line = |field| {
            input
                .get(field)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| {
                    !text.is_empty()
                        && text.encode_utf16().count() <= 100
                        && !text.chars().any(char::is_control)
                })
                .map(str::to_owned)
                .ok_or("双页封面需提供课名和配套说明，每行最多 100 字")
        };
        let title = line("title")?;
        let subtitle = line("subtitle")?;
        let sources = input
            .get("sources")
            .and_then(Value::as_array)
            .filter(|sources| {
                sources.len() == 2
                    && sources.iter().all(|source| {
                        source.as_object().is_some_and(|fields| fields.len() == 1)
                            && source["sourceId"].as_str().is_some_and(|id| !id.is_empty())
                    })
            })
            .cloned()
            .ok_or("双页封面需提供两个已登记的图片来源编号")?;
        let project = project.to_owned();
        let (image, source, template) = tokio::task::spawn_blocking(move || {
            rongjing::notes_cover(
                &backend,
                &project,
                &sources,
                &title,
                &subtitle,
                MAX_PREVIEW_RESPONSE,
            )
        })
        .await
        .map_err(|_| "双页封面生成未完成")??;
        let saved = decode(source).await?;
        if saved["width"] != 1920 || saved["height"] != 2560 || !saved["sourceId"].is_string() {
            return Err("双页封面的输出尺寸或来源编号无效".into());
        }
        return Ok(
            json!({"sourceId":saved["sourceId"],"width":saved["width"],"height":saved["height"],
            "template":template,"contentType":"image/png","base64":STANDARD.encode(image)}),
        );
    }
    if matches!(
        command,
        "notes:preview-status" | "notes:preview-file" | "notes:preview-release"
    ) {
        let id = input
            .get("previewId")
            .and_then(Value::as_str)
            .filter(|id| is_thread_id(id))
            .ok_or("图片预览编号无效")?
            .to_owned();
        let action = match command {
            "notes:preview-status" => CleanPreviewAccess::Status,
            "notes:preview-release" => CleanPreviewAccess::Release,
            _ => {
                let original = match input.get("variant") {
                    None => false,
                    Some(value) if value == "original" => true,
                    Some(value) if value == "processed" => false,
                    _ => return Err("请选择 original 或 processed 预览版本".into()),
                };
                CleanPreviewAccess::Image {
                    original,
                    limit: MAX_PREVIEW_RESPONSE,
                }
            }
        };
        let project = project.to_owned();
        let (record, image) = tokio::task::spawn_blocking(move || {
            rongjing::access_clean_preview(&backend, &project, &id, action)
        })
        .await
        .map_err(|_| "图片预览操作未确认")??;
        return Ok(match image {
            None => record,
            Some(bytes) => json!({"contentType":"image/png","base64":STANDARD.encode(bytes)}),
        });
    }
    let action = match command {
        "notes:templates" => Action::Templates,
        "notes:collage-templates" => Action::CollageTemplates,
        "notes:backends" => Action::OfficeBackends,
        "notes:common-texts" => Action::CollageTexts,
        "notes:music" => Action::Music,
        "notes:history" => Action::History(project.into()),
        "notes:source" => Action::Upload(project.into()),
        "notes:background" => Action::UploadBackground,
        "notes:template-detect" => Action::DetectTemplate,
        "notes:preview" => Action::StartMediaPreview(project.into()),
        "notes:job" => Action::Job(project.into(), job_id()?),
        "notes:cancel" => Action::Cancel(project.into(), job_id()?),
        _ => return Err("工作台制作命令不支持此操作".into()),
    };
    if matches!(command, "notes:source" | "notes:background") {
        let target = selected_path(&input, "file")?.to_owned();
        let reply = tokio::task::spawn_blocking(move || {
            let content = selected_image(&target)?;
            rongjing::execute(&backend, action, content, true, None, false)
        })
        .await
        .map_err(|_| "图片导入结果未确认，请核对当前工作区")??;
        return decode(reply).await;
    }
    let body = serde_json::to_vec(&input).map_err(|_| "制作命令参数无法编码")?;
    if matches!(command, "notes:template-detect" | "notes:preview") && body.len() > 16 * 1024 {
        return Err("图片识别或预览参数过大".into());
    }
    call(backend, action, Bytes::from(body), false).await
}

async fn call(
    backend: Arc<Backend>,
    action: Action,
    body: Bytes,
    binary: bool,
) -> Result<Value, String> {
    let response = tokio::task::spawn_blocking(move || {
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        rongjing::execute(&backend, action, body, binary, None, false)
    })
    .await
    .map_err(|_| "制作命令结果未确认，请查询原任务")??;
    decode(response).await
}

fn shared_settings(command: &str, input: Map<String, Value>) -> Result<(Action, Bytes), String> {
    let label = |key| {
        input
            .get(key)
            .and_then(Value::as_str)
            .filter(|name| {
                name.encode_utf16().count() <= 1500
                    && !name.trim().is_empty()
                    && !name.chars().any(char::is_control)
            })
            .map(str::to_owned)
            .ok_or("制作模板名称或编号无效")
    };
    let template = || {
        input
            .get("template")
            .filter(|value| value.is_object())
            .cloned()
            .ok_or("制作模板参数无效")
    };
    let (action, value, limit) = match command {
        "notes:template-save" => {
            let action = if input.contains_key("key") {
                Action::UpdateTemplate(label("key")?)
            } else {
                Action::CreateTemplate
            };
            (action, template()?, 16 * 1024)
        }
        "notes:collage-save" => (
            Action::SaveCollageTemplate(label("name")?),
            json!({"template":template()?}),
            16 * 1024,
        ),
        "notes:common-text-save" => (Action::SaveCollageTexts, Value::Object(input), 32 * 1024),
        _ => return Err("工作台制作命令不支持此操作".into()),
    };
    let data = serde_json::to_vec(&value).map_err(|_| "制作设置无法编码")?;
    if data.len() > limit {
        return Err("制作设置超过保存大小限制".into());
    }
    Ok((action, Bytes::from(data)))
}

fn selected_path<'a>(input: &'a Map<String, Value>, key: &str) -> Result<&'a Path, String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| {
            !value.trim().is_empty()
                && value.encode_utf16().count() <= 1500
                && !value.chars().any(char::is_control)
        })
        .map(Path::new)
        .filter(|value| value.is_absolute())
        .ok_or_else(|| "请选择素材文件或导出目录的绝对路径".into())
}

fn selected_image(path: &Path) -> Result<Bytes, String> {
    let resolved = dunce::canonicalize(path).map_err(|_| "选定图片不可读取")?;
    if !resolved
        .extension()
        .and_then(|text| text.to_str())
        .is_some_and(|text| matches!(text.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg"))
    {
        return Err("请选择 PNG 或 JPEG 图片".into());
    }
    let mut file = open_read_only(&resolved).map_err(|_| "选定图片不可读取")?;
    let identity = identify(&file).map_err(|_| "选定图片身份无法核对")?;
    let before = file.metadata().map_err(|_| "选定图片无法核对")?;
    if !before.is_file() || !(1..=MAX_IMAGE).contains(&before.len()) {
        return Err("单张图片须为 1 字节至 20 MiB 的普通文件".into());
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_IMAGE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "选定图片不可读取")?;
    let after = file.metadata().map_err(|_| "选定图片无法复核")?;
    let current = dunce::canonicalize(path)
        .ok()
        .filter(|now| now == &resolved)
        .and_then(|now| open_read_only(&now).ok())
        .and_then(|file| identify(&file).ok());
    if bytes.len() as u64 != before.len()
        || after.len() != before.len()
        || before.modified().ok() != after.modified().ok()
        || current.as_ref() != Some(&identity)
    {
        return Err("读取期间图片已变化，请重新选择".into());
    }
    Ok(Bytes::from(bytes))
}

#[cfg(test)]
#[test]
#[ignore = "requires the pinned Codex resources"]
fn publishing_notes_cli_runs_image_workflow_in_registered_root() {
    use super::{
        super::{Engine, Server},
        dispatch, Command,
    };
    use crate::codex::Runtime;
    use serde_json::json;
    use std::{io::Write, net::TcpStream};
    use std::{fs, path::PathBuf, sync::Mutex, time::Duration};

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let create = |name| crate::profile::safe_subdir(&root, name).unwrap();
    let app_data = create("appData");
    let texts_file = app_data.join("rongjing/preferences/collage-texts.json");
    let selected_project_root = create("registered-projects");
    let renderer = create("renderer");
    fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
    fs::write(renderer.join("workbench.wasm"), []).unwrap();
    let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
    let engine = Engine {
        runtime: Runtime::load(&resources).unwrap(),
        codex_home: crate::profile::safe_subdir(&app_data, "codex").unwrap(),
        home: create("home"),
        app_data,
        connection: Mutex::new(None),
    };
    let server =
        Server::start_at(renderer, engine, selected_project_root.clone(), false, None).unwrap();
    let project =
        server.backend.workspace.bootstrap().unwrap()["businessWorkspaces"]["rongjing"].clone();
    let source_path = root.join("fixture.png");
    image::RgbImage::from_pixel(16, 12, image::Rgb([40, 80, 120]))
        .save(&source_path)
        .unwrap();
    let second_page = root.join("second.png");
    image::RgbImage::from_pixel(16, 12, image::Rgb([198, 101, 47]))
        .save(&second_page)
        .unwrap();
    let project_visuals = Path::new(project["path"].as_str().unwrap()).join("visuals");
    fs::create_dir_all(&project_visuals).unwrap();
    let artifact_id = "visual:tuyan-cover::1700000000001";
    fs::copy(
        &source_path,
        project_visuals.join("tuyan-cover-1700000000001-0.png"),
    )
    .unwrap();
    fs::copy(
        &second_page,
        project_visuals.join("tuyan-cover-1700000000001-1.png"),
    )
    .unwrap();
    let legacy_rongjing = "rongjing::1700000000003";
    fs::copy(
        &source_path,
        project_visuals.join("rongjing-1700000000003-17711059.png"),
    )
    .unwrap();
    let text_tool = project_visuals.with_file_name("text-tools").join("format");
    fs::create_dir_all(&text_tool).unwrap();
    fs::copy(&source_path, text_tool.join(".private.png")).unwrap();
    let output = create("export");
    let document = root.join("资料.pptx");
    fs::write(&document, b"isolated office registration fixture").unwrap();
    let template_background = root.join("background.png");
    let corners = [
        [117.0, 96.0],
        [507.0, 112.0],
        [492.0, 316.0],
        [108.0, 305.0],
    ];
    image::RgbImage::from_fn(640, 480, |x, y| {
        let inside = (0..4).all(|index| {
            let [a, b] = corners[index];
            let [c, d] = corners[(index + 1) % 4];
            (c - a) * (f64::from(y) - b) >= (d - b) * (f64::from(x) - a)
        });
        image::Rgb(if inside {
            [28, 30, 33]
        } else {
            [156, 138, 118]
        })
    })
    .save(&template_background)
    .unwrap();
    let request = |command: &str, input: Value, project_id: Option<String>, confirmed| {
        dispatch(
            Arc::clone(&server.backend),
            Command {
                command: command.to_owned(),
                project_id,
                input: Some(input.as_object().unwrap().clone()),
                confirmed,
            },
        )
    };
    let call = |command: &str, input: Value, project_id| request(command, input, project_id, None);
    let save = |command: &str, input: Value| request(command, input, None, Some(true));
    let task = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    task.block_on(async {
        let context = call("notes:context", json!({}), None).await.unwrap();
        assert_eq!(context["project"]["id"], project["id"]);
        assert!(call("notes:history", json!({}), Some(uuid::Uuid::new_v4().to_string())).await.is_err());
        assert!(call("notes:collage-templates", json!({}), None).await.is_ok());
        let prompt = call("notes:bg-prompt", json!({}), None).await.unwrap();
        assert_eq!(prompt["prompt"], concat!(
            "生成一张用于课件透视合成的实拍背景照片，画面比例 3:4。\n",
            "场景：桌面显示器。设备或主体：普通黑框台式显示器或日常办公笔记本电脑。环境：普通教师工位或家里书桌暗调素墙近景。\n",
            "装饰：不遮挡屏幕四角的安全位置点缀日常小摆件（如后方虚化绿萝水杯、边框角落极小贴纸、转轴前迷你盲盒小手办或桌沿纸盒）。光线：室内柔和偏暗自然弱光或顶灯，屏幕通透清晰。拍摄角度：保留自然实拍角度变化（10°–20°轻侧拍、微俯近拍或轻偏角轮换），横向16:9屏幕居中偏上、四边黑框完整露出四角。\n",
            "手机原相机室内弱光直拍颗粒质感，拒绝商业棚拍打光；近景实拍构图，横向屏幕宽度占整图 85%–95%，位置居中偏上，四边黑色屏幕外框完整闭合留出墙面边距（笔记本自然露出下半截真实键盘，小摆件仅放在屏幕外框之外、后方虚化或转轴下沿，不遮挡内屏四角），确保手机竖屏阅读正文清晰。\n",
            "主体屏幕处于开机点亮状态，显示平整纯净的浅灰白空白发光画面（无文字、无图标、无状态栏、无绿幕），完整露出四个角且与黑色外框分界清晰，适合之后自动识角与嵌入课件图片。\n",
            "真实自然的材质与空间光影，主体显示区域清晰。"
        ));
        let adjusted = call("notes:bg-prompt", json!({"greenscreen":false,"aspectRatio":"16:9","extra":"  保留窗边自然光  "}), None).await.unwrap();
        let adjusted = adjusted["prompt"].as_str().unwrap();
        assert!(adjusted.contains("画面比例 16:9") && adjusted.ends_with("保留窗边自然光") && !adjusted.contains("纯净的绿色"));
        assert!(call("notes:operation", json!({"kind":"ai-background","count":0}), None).await.unwrap_err().contains("张数"));
        assert!(server.backend.engine.connection.lock().unwrap().is_none());
        let background = call("notes:background", json!({"file":template_background}), None).await.unwrap();
        let sample = call("notes:background", json!({"file":source_path}), None).await.unwrap();
        let detected = call("notes:template-detect", json!({"backgroundId":background["backgroundId"],"templateType":"screen"}), None).await.unwrap();
        assert_eq!(detected["points"].as_array().unwrap().len(), 4);
        let template = json!({"name":"模板样例","category":"隔离检查","templateType":"screen",
            "backgroundId":background["backgroundId"],"points":detected["points"]});
        assert!(call("notes:template-save", json!({"template":template}), None).await.unwrap_err().contains("--confirm"));
        let created = save("notes:template-save", json!({"template":template})).await.unwrap();
        let key = &created["template"]["key"];
        let mut changed = template;
        changed["name"] = json!("改名样例");
        changed["expectedRevision"] = json!("stale");
        assert!(save("notes:template-save", json!({"key":key,"template":changed})).await.unwrap_err().contains("已更新"));
        changed["expectedRevision"] = created["template"]["revision"].clone();
        let revised = save("notes:template-save", json!({"key":key,"template":changed})).await.unwrap();
        assert_eq!(revised["template"]["name"], "改名样例");
        let origin = server.origin();
        let host = origin.strip_prefix("http://").unwrap();
        let request = |method: &str, path: &str, headers: &str, body: &str| {
            let mut socket = TcpStream::connect(host).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            write!(socket, "{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}", body.len()).unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).unwrap();
            response
        };
        let post = |path: &str, headers: &str, body: &str| request("POST", path, headers, body);
        let project_id = project["id"].as_str().unwrap();
        let project_route = format!("/api/projects/{project_id}/rongjing");
        let compose = format!("{project_route}/compose");
        let mut parameters = json!({"artifactId":"tuyan-cover::1700000000001","imageIndex":2,"templateKey":key});
        assert!(post(&compose, "", &parameters.to_string()).starts_with("HTTP/1.1 401"));
        let exchange = post("/_desktop/session", &format!("x-tuyan-launch: {}\r\n", server.launch_code), "");
        let cookie = exchange.lines().find_map(|line| line.strip_prefix("set-cookie: "))
            .unwrap().split(';').next().unwrap();
        let headers = format!("Cookie: {cookie}\r\n");
        let templates = format!("{project_route}/templates");
        let list = request("GET", &templates, &headers, "");
        assert!(list.starts_with("HTTP/1.1 200") && list.contains("改名样例"), "{list}");
        let mut legacy_template = json!({"name":"项目背景模板","templateType":"screen",
            "backgroundId":background["backgroundId"],"points":detected["points"]});
        assert!(post(&templates, &headers, &legacy_template.to_string()).starts_with("HTTP/1.1 400"));
        let image_bytes = fs::read(&template_background).unwrap();
        let data = json!({"data":format!("data:image/png;base64,{}", STANDARD.encode(&image_bytes))});
        let uploaded = post(&format!("{project_route}/backgrounds"), &headers, &data.to_string());
        assert!(uploaded.starts_with("HTTP/1.1 200"), "{uploaded}");
        let uploaded: Value = serde_json::from_str(uploaded.split_once("\r\n\r\n").unwrap().1).unwrap();
        let name = uploaded["backgroundId"].as_str().unwrap();
        let saved_background = project_visuals.with_file_name(".rongjing").join("backgrounds").join(name);
        assert_eq!(fs::read(saved_background).unwrap(), image_bytes);
        legacy_template["backgroundId"] = uploaded["backgroundId"].clone();
        let created = post(&templates, &headers, &legacy_template.to_string());
        assert!(created.starts_with("HTTP/1.1 200"), "{created}");
        let created: Value = serde_json::from_str(created.split_once("\r\n\r\n").unwrap().1).unwrap();
        parameters["templateKey"] = created["template"]["key"].clone();
        assert!(post(&compose, &headers, &parameters.to_string()).starts_with("HTTP/1.1 400"));
        parameters["imageIndex"] = 0.into();
        let action = rongjing::route(&hyper::Method::POST, &compose).unwrap();
        let Action::ComposeArtifact(_, stop) = &action else { panic!("legacy compose route") };
        assert!(stop.request_stop());
        let before = fs::read_dir(&project_visuals).unwrap().count();
        let cancelled = rongjing::execute(&server.backend, action, Bytes::from(parameters.to_string()), false, None, false);
        assert_eq!(cancelled.err().as_deref(), Some("单张合成已取消"));
        assert_eq!(fs::read_dir(&project_visuals).unwrap().count(), before);
        let response = post(&compose, &headers, &parameters.to_string());
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        let single: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
        let composed_path = Path::new(single["imagePath"].as_str().unwrap());
        let number = single["artifactId"].as_str().unwrap().strip_prefix("rongjing::").unwrap();
        assert_eq!(composed_path.parent(), Some(project_visuals.as_path()));
        assert!(composed_path.file_name().unwrap().to_str().unwrap().starts_with(&format!("rongjing-{number}-")));
        let composed = image::open(composed_path).unwrap().into_rgb8();
        assert_eq!(composed.dimensions(), (640, 480));
        assert_eq!(composed.get_pixel(320, 200).0, [40, 80, 120]);
        let texts = json!({"texts":[" 标题 ","标题","说明"]});
        assert!(call("notes:common-text-save", texts.clone(), None).await.is_err());
        let saved = save("notes:common-text-save", texts.clone()).await.unwrap();
        assert_eq!(saved["texts"], json!(["标题","说明"]));
        assert_eq!(call("notes:common-texts", json!({}), None).await.unwrap(), saved);
        fs::write(&texts_file, b"damaged setting fixture").unwrap();
        assert!(save("notes:common-text-save", texts).await.is_err());
        assert_eq!(fs::read(&texts_file).unwrap(), b"damaged setting fixture");
        let preview = call("notes:template-preview", json!({"backgroundId":background["backgroundId"],"sourceBackgroundId":sample["backgroundId"],
            "templateType":"screen","points":detected["points"],"fit":"stretch"}), None).await.unwrap();
        assert!(preview["previewId"].as_str().is_some_and(is_thread_id));
        assert_eq!(preview["contentType"], "image/png");
        let data = STANDARD.decode(preview["base64"].as_str().unwrap()).unwrap();
        let image = image::load_from_memory(&data).unwrap().into_rgb8();
        assert_eq!(image.dimensions(), (640, 480));
        assert_eq!(image.get_pixel(320, 200).0, [40, 80, 120]);
        assert!(call("notes:template-preview", json!({"previewId":preview["previewId"]}), None).await.is_err());
        let asset = call("notes:asset", json!({"file":document,"kind":"office"}), None).await.unwrap();
        assert_eq!(asset["name"], "资料.pptx");
        assert_eq!(asset["bytes"], b"isolated office registration fixture".len());
        assert!(asset["assetId"].as_str().unwrap().ends_with(".pptx"));
        let legacy_id = "10111213-1415-4617-8819-202122232425.pptx";
        let legacy_root = Path::new(project["path"].as_str().unwrap()).join(".rongjing/assets");
        fs::create_dir_all(&legacy_root).unwrap();
        fs::write(legacy_root.join(legacy_id), b"office fixture").unwrap();
        fs::write(legacy_root.join(format!("{legacy_id}.json")), json!({"assetId":legacy_id,"kind":"office","name":"原件.pptx","bytes":14}).to_string()).unwrap();
        assert!(call("notes:operation", json!({"kind":"office","assetIds":[legacy_id],
            "documentType":"word","maxPages":20,"backend":"auto"}), None).await.unwrap_err().contains("扩展名"));
        assert!(call("notes:operation", json!({"kind":"office","assetIds":[asset["assetId"]],
            "documentType":"word","maxPages":20,"backend":"auto"}), None).await.unwrap_err().contains("扩展名"));
        assert!(call("notes:operation", json!({"kind":"office","assetIds":[uuid::Uuid::new_v4().to_string()],
            "documentType":"ppt","maxPages":20,"backend":"auto"}), None).await.unwrap_err().contains("未在当前"));
        let media = call("notes:source", json!({"file":source_path}), None).await.unwrap();
        assert_eq!(media["width"], 16);
        assert!(call("notes:preview-release", json!({"previewId":preview["previewId"]}), None).await.is_err());
        let comparison = call("notes:preview", json!({"kind":"dewatermark","source":{"sourceId":media["sourceId"]},"strength":"medium"}), None).await.unwrap();
        let preview_id = comparison["previewId"].clone();
        let view = call("notes:preview-status", json!({"previewId":preview_id}), None).await.unwrap();
        assert_eq!(view["status"], "completed");
        assert_eq!(view["kind"], "dewatermark");
        let request_image = |variant| call("notes:preview-file", json!({"previewId":preview_id,"variant":variant}), None);
        let decode_preview = |reply: Value| {
            assert_eq!(reply["contentType"], "image/png");
            image::load_from_memory(&STANDARD.decode(reply["base64"].as_str().unwrap()).unwrap()).unwrap().into_rgb8()
        };
        let reference = decode_preview(request_image("original").await.unwrap());
        let processed = decode_preview(request_image("processed").await.unwrap());
        assert_eq!(reference.dimensions(), (16,12));
        assert_eq!(reference.get_pixel(0,0).0, [40,80,120]);
        assert_eq!(processed.dimensions(), (16,12));
        assert_ne!(processed, reference);
        assert_eq!(call("notes:preview-release", json!({"previewId":preview_id}), None).await.unwrap()["released"], true);
        assert!(request_image("processed").await.is_err());
        let from_history = call("notes:preview", json!({"kind":"dewatermark","source":{"artifactId":artifact_id,"imageIndex":1},"strength":"low"}), None).await.unwrap();
        let original = call("notes:preview-file", json!({"previewId":from_history["previewId"],"variant":"original"}), None).await.unwrap();
        assert_eq!(decode_preview(original).get_pixel(0, 0).0, [198, 101, 47]);
        assert!(call("notes:preview", json!({"kind":"dewatermark","source":{"artifactId":artifact_id,"imageIndex":2},"strength":"low"}), None).await.is_err());
        assert!(call("notes:preview", json!({"kind":"dewatermark","source":{"artifactId":"text-tool::format::.private.png","imageIndex":0},"strength":"low"}), None).await.is_err());
        let second = call("notes:source", json!({"file":second_page}), None).await.unwrap();
        let cover = call("notes:cover", json!({"sources":[{"sourceId":media["sourceId"]},{"sourceId":second["sourceId"]}],
            "title":"古诗词课件","subtitle":"教学设计＋逐字稿"}), None).await.unwrap();
        assert_eq!(cover["template"], "教师课件双页封面");
        assert!(cover["sourceId"].is_string());
        let bytes = STANDARD.decode(cover["base64"].as_str().unwrap()).unwrap();
        let picture = image::load_from_memory(&bytes).unwrap().into_rgb8();
        assert_eq!(picture.dimensions(), (1920, 2560));
        assert_eq!(picture.get_pixel(960, 500).0, [40, 80, 120]);
        assert_eq!(picture.get_pixel(960, 2050).0, [198, 101, 47]);
        for band in [1080..1275, 1275..1470] {
            let mut yellow = 0;
            let mut ink = 0;
            for y in band {
                for x in 500..1420 {
                    match picture.get_pixel(x, y).0 {
                        [255, 255, 0] => yellow += 1,
                        [8, 8, 8] => ink += 1,
                        _ => (),
                    }
                }
            }
            assert!(yellow > 1000 && ink > 100, "yellow={yellow}, ink={ink}");
        }
        let options = json!({"kind":"collage","sources":[{"sourceId":media["sourceId"]}],"format":"PNG",
            "template":{"layout":"hero","rows":1,"cols":2,"gap":4,"padding":6,"outputWidth":100,"outputHeight":132,"cellAspectRatio":0,"backgroundColor":"#fff"}});
        let mut collage = options["template"].clone();
        collage["name"] = json!("拼图预设");
        let collage_save = json!({"name":"拼图预设","template":collage});
        assert!(call("notes:collage-save", collage_save.clone(), None).await.is_err());
        assert_eq!(save("notes:collage-save", collage_save).await.unwrap()["ok"], true);
        let library = call("notes:collage-templates", json!({}), None).await.unwrap();
        assert!(library["templates"].as_array().unwrap().iter().any(|preset| preset["name"] == "拼图预设"));
        let wait = |job: Value| tokio::time::timeout(Duration::from_secs(10), async move {
            loop {
                let status = call("notes:job", job.clone(), None).await.unwrap();
                if status["status"] != "running" { break status; }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        });
        let started = call("notes:operation", options.clone(), None).await.unwrap();
        let completed = wait(json!({"jobId":started["id"]})).await.unwrap();
        assert_eq!(completed["status"], "completed", "{completed}");
        let saved = call("notes:export", json!({"jobId":started["id"],"directory":output}), None).await.unwrap();
        let file = PathBuf::from(saved["files"][0].as_str().unwrap());
        assert_eq!(saved["count"], 1);
        assert!(file.starts_with(&output));
        assert!(file.is_file());
        assert!(Path::new(project["path"].as_str().unwrap()).starts_with(selected_project_root));
        let original = Path::new(project["path"].as_str().unwrap()).join(completed["results"][0]["imagePath"].as_str().unwrap());
        assert_eq!(fs::read(&file).unwrap(), fs::read(original).unwrap());

        let unrelated = output.join("existing.txt");
        fs::write(&unrelated, "already there").unwrap();
        let mut direct = options;
        direct["sources"] = json!([{"artifactId":legacy_rongjing,"imageIndex":0}]);
        direct["outputDirectory"] = json!(output);
        let started = call("notes:operation", direct, None).await.unwrap();
        assert_eq!(started["status"], "running");
        let finished = wait(json!({"jobId":started["id"]})).await.unwrap();
        assert_eq!(finished["status"], "completed", "{finished}");
        assert_eq!(finished["outputDirectory"], started["plannedOutputDirectory"]);
        let requested = json!({"jobId":started["id"],"directory":output});
        let directories = fs::read_dir(&output).unwrap().count();
        let listed = call("notes:export", requested.clone(), None).await.unwrap();
        assert_eq!(fs::read_dir(&output).unwrap().count(), directories);
        let exported = PathBuf::from(listed["files"][0].as_str().unwrap());
        let actual = Path::new(finished["outputDirectory"].as_str().unwrap()).join(finished["results"][0]["imagePath"].as_str().unwrap());
        assert_eq!(exported, actual);
        assert_eq!(fs::read(&exported).unwrap(), fs::read(&file).unwrap());
        assert_eq!(fs::read_to_string(unrelated).unwrap(), "already there");
        let persisted = Path::new(project["path"].as_str().unwrap()).join(".rongjing/job-history")
            .join(format!("{}.json", started["id"].as_str().unwrap()));
        let history: Value = serde_json::from_slice(&fs::read(persisted).unwrap()).unwrap();
        assert_eq!(history["outputIdentity"], finished["outputIdentity"]);
        assert_eq!(finished["projectVisualsCleaned"], json!(true));
        let project_copy_rel = finished["results"][0]["projectImagePath"].as_str().unwrap();
        assert!(!Path::new(project["path"].as_str().unwrap()).join(project_copy_rel).exists());
        let from_job = call("notes:preview", json!({"kind":"dewatermark","source":{"artifactId":finished["results"][0]["artifactId"],"imageIndex":0},"strength":"low"}), None).await.unwrap();
        let original = call("notes:preview-file", json!({"previewId":from_job["previewId"],"variant":"original"}), None).await.unwrap();
        assert_eq!(decode_preview(original).dimensions(), (100,132));
        let modified = fs::metadata(&exported).unwrap().modified().unwrap();
        let mut replaced = fs::read(&file).unwrap();
        replaced[0] ^= 1;
        fs::write(&exported, replaced).unwrap();
        fs::File::options().write(true).open(&exported).unwrap()
            .set_times(fs::FileTimes::new().set_modified(modified)).unwrap();
        assert!(call("notes:export", requested, None).await.unwrap_err().contains("已变化"));
        assert!(call("notes:preview", json!({"kind":"dewatermark","source":{"artifactId":finished["results"][0]["artifactId"],"imageIndex":0},"strength":"low"}), None).await.is_err());
    });
}

#[test]
fn notes_cli_allows_video_and_page_video_operations() {
    let video = json!({"kind": "video"}).as_object().unwrap().clone();
    let video_fields = allowed_fields("notes:operation", &video).unwrap();
    assert!(video_fields.contains(&"assetIds"));
    assert!(video_fields.contains(&"templateKeys"));
    assert!(video_fields.contains(&"maxWidth"));
    assert!(video_fields.contains(&"realismEnabled"));
    assert!(video_fields.contains(&"realismStrength"));

    let page_video = json!({"kind": "page-video"}).as_object().unwrap().clone();
    let pv_fields = allowed_fields("notes:operation", &page_video).unwrap();
    assert!(pv_fields.contains(&"groups"));
    assert!(pv_fields.contains(&"musicMode"));
    assert!(pv_fields.contains(&"musicIds"));
    assert!(pv_fields.contains(&"musicVolume"));
}
