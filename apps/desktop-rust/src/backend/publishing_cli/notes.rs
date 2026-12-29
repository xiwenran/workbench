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
        "notes:music-import" => &["file", "assetId", "assetIds"],
        "notes:bg-prompt" => &[
            "scene",
            "device",
            "style",
            "lighting",
            "angle",
            "aspectRatio",
            "surface",
            "notes",
        ],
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
                "assignments",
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
    if requires_confirmation(command) {
        let (action, body) = shared_settings(command, input)?;
        return call(backend, action, body, false).await;
    }
    if command == "notes:asset" {
        let kind = input.get("kind").and_then(Value::as_str);
        if !matches!(kind, Some("office" | "video" | "audio")) {
            return Err("当前制作命令接受 office、video 或 audio 资料".into());
        }
        let target = selected_path(&input, "file")?.to_owned();
        let project = project.to_owned();
        let asset_kind = kind.unwrap_or_default().to_owned();
        return tokio::task::spawn_blocking(move || match asset_kind.as_str() {
            "video" => rongjing::register_video_asset(&backend, &project, &target),
            "audio" => rongjing::register_audio_asset(&backend, &project, &target),
            _ => rongjing::register_office_asset(&backend, &project, &target),
        })
        .await
        .map_err(|_| "资料登记结果未确认，请核对当前工作区")?;
    }
    if command == "notes:music-import" {
        if input.get("file").is_some() {
            let target = selected_path(&input, "file")?.to_owned();
            let project = project.to_owned();
            return tokio::task::spawn_blocking(move || {
                rongjing::register_audio_asset(&backend, &project, &target)
            })
            .await
            .map_err(|_| "配乐入库结果未确认，请查询 music 确认音乐库状态")?;
        }
        let mut ids = Vec::new();
        if let Some(single) = input.get("assetId").and_then(Value::as_str) {
            ids.push(single.to_owned());
        }
        if let Some(list) = input.get("assetIds").and_then(Value::as_array) {
            for item in list {
                let id = item
                    .as_str()
                    .ok_or_else(|| "assetIds 须为字符串数组".to_owned())?;
                ids.push(id.to_owned());
            }
        }
        if ids.is_empty() {
            return Err("配乐入库须提供 file 绝对路径或已导入的 assetId / assetIds".into());
        }
        let music_root = backend.engine.app_data.join("rongjing");
        return tokio::task::spawn_blocking(move || rongjing::verify_music_tracks(&music_root, &ids))
            .await
            .map_err(|_| "配乐入库核对未确认，请查询 music 确认音乐库状态")?;
    }
    if command == "notes:bg-prompt" {
        return Ok(build_background_prompt(&input));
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

fn build_background_prompt(input: &Map<String, Value>) -> Value {
    let pick = |key: &str, default: &str| -> String {
        input
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 300)
            .unwrap_or(default)
            .to_owned()
    };
    let scene = pick("scene", "书桌学习或办公桌面");
    let device = pick("device", "平板电脑或笔记本电脑");
    let style = pick("style", "自然写实实拍");
    let lighting = pick("lighting", "柔和自然窗光，轻微环境反射");
    let angle = pick("angle", "轻微俯拍正面近景");
    let aspect_ratio = pick("aspectRatio", "3:4");
    let surface = pick("surface", "浅色原木桌面");
    let notes = pick("notes", "");

    let mut segments = vec![
        format!("真实手机近拍摄影，{style}风格，{aspect_ratio} 竖构图"),
        format!("场景：{scene}，放置在{surface}上"),
        format!("主体：{device}占据画面约 70%–85%，屏幕区域完整清晰、无遮挡，显示纯白或浅灰留白屏幕以便后续贴合内容"),
        format!("机位与光线：{angle}，{lighting}，自然景深与真实屏幕玻璃质感，无文字水印"),
    ];
    if !notes.is_empty() {
        segments.push(format!("补充要求：{notes}"));
    }
    json!({
        "prompt": segments.join("；"),
        "negativePrompt": "文字, 水印, 商标, 畸变屏幕边框, 过度磨皮, 3D 塑料渲染感, 手指遮挡屏幕区域",
        "params": {
            "scene": scene,
            "device": device,
            "style": style,
            "lighting": lighting,
            "angle": angle,
            "aspectRatio": aspect_ratio,
            "surface": surface,
            "notes": notes,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_cli_allows_video_and_page_video_operations() {
        let video = json!({"kind": "video"}).as_object().unwrap().clone();
        let video_fields = allowed_fields("notes:operation", &video).unwrap();
        assert!(video_fields.contains(&"assetIds"));
        assert!(video_fields.contains(&"templateKeys"));
        assert!(video_fields.contains(&"assignments"));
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

    #[test]
    fn notes_cli_registers_audio_asset_music_import_and_bg_prompt_contracts() {
        let empty = Map::new();
        let asset_fields = allowed_fields("notes:asset", &empty).unwrap();
        assert!(asset_fields.contains(&"file"));
        assert!(asset_fields.contains(&"kind"));

        let music_import_fields = allowed_fields("notes:music-import", &empty).unwrap();
        assert!(music_import_fields.contains(&"file"));
        assert!(music_import_fields.contains(&"assetId"));
        assert!(music_import_fields.contains(&"assetIds"));

        let bg_fields = allowed_fields("notes:bg-prompt", &empty).unwrap();
        assert!(bg_fields.contains(&"scene"));
        assert!(bg_fields.contains(&"device"));
        assert!(bg_fields.contains(&"aspectRatio"));

        let input = json!({"scene": "咖啡馆木桌", "device": "iPad Pro", "aspectRatio": "3:4"})
            .as_object()
            .unwrap()
            .clone();
        let generated = build_background_prompt(&input);
        let prompt = generated["prompt"].as_str().unwrap();
        assert!(prompt.contains("咖啡馆木桌"));
        assert!(prompt.contains("iPad Pro"));
        assert!(generated["negativePrompt"].as_str().unwrap().contains("水印"));
    }

    #[test]
    fn prove_video_file_produces_valid_source_proof_for_mp4() {
        let dir = tempfile::tempdir().unwrap();
        let mp4 = dir.path().join("sample.mp4");
        std::fs::write(&mp4, b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom").unwrap();
        let proof = crate::backend::rongjing::prove_video_file(&mp4).unwrap();
        assert_eq!(proof.stamp.1, 24);
        let serialized = serde_json::to_value(&proof).unwrap();
        let restored: crate::backend::rongjing::ExportImageProof =
            serde_json::from_value(serialized).unwrap();
        assert_eq!(restored, proof);

        let bad = dir.path().join("not-mp4.mp4");
        std::fs::write(&bad, b"not-a-valid-mp4-header").unwrap();
        assert!(crate::backend::rongjing::prove_video_file(&bad).is_err());
    }
}
