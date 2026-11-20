use super::{
    public_web::research::{collect_media, display_url, youtube_id, WorkMedia},
    research_control::Control,
    research_media,
};
use crate::workspace::{
    research::{
        downloads::{works_id, IMAGE_LIMIT, VIDEO_LIMIT},
        LinkRun,
    },
    Workspace,
};
use serde_json::json;
use std::{collections::HashSet, error::Error, path::Path, sync::Arc};
use tauri::Url;

const BATCH_LIMIT: u64 = 2 * 1024 * 1024 * 1024;

pub(super) fn run(
    mut run: LinkRun,
    workspace: &Workspace,
    resources: &Path,
    urls: Vec<Url>,
    control: &Arc<Control>,
) -> Result<(), Box<dyn Error>> {
    let mut inputs = HashSet::new();
    let mut identities = HashSet::new();
    let mut total_bytes = 0u64;
    let count = urls.len();
    run.job["downloads"] = json!(urls.iter().enumerate().map(|(index, url)| json!({
        "index":index,"title":format!("作品 {}",index + 1),"url":display_url(url),"status":"pending","files":[],
    })).collect::<Vec<_>>());
    run.job["title"] = json!("批量下载");
    run.checkpoint(workspace)?;
    for (index, link) in urls.iter().enumerate() {
        let row = &mut run.job["downloads"][index];
        if control.stopping() {
            row["status"] = json!("failed");
            row["error"] = json!("下载已停止，尚未处理此项");
            continue;
        }
        if !inputs.insert(link.as_str()) {
            row["status"] = json!("duplicate");
            continue;
        }
        row["status"] = json!("downloading");
        run.job["message"] = json!(format!("正在处理第 {}／{count} 条作品", index + 1));
        run.checkpoint(workspace)?;
        let result = if let Some(id) = youtube_id(link) {
            let row = &mut run.job["downloads"][index];
            row["platform"] = json!("youtube");
            row["noteId"] = json!(id);
            row["kind"] = json!("video");
            if identities.insert(format!("youtube:{id}")) {
                download_youtube(
                    &mut run,
                    workspace,
                    resources,
                    index,
                    &id,
                    &mut total_bytes,
                    control,
                )
            } else {
                row["status"] = json!("duplicate");
                Ok(())
            }
        } else {
            download_row(
                &mut run,
                workspace,
                index,
                link,
                &mut identities,
                &mut total_bytes,
                control,
            )
        };
        if let Err(error) = result {
            let row = &mut run.job["downloads"][index];
            let saved = row["files"]
                .as_array()
                .is_some_and(|files| !files.is_empty());
            row["status"] = json!(if saved { "partial" } else { "failed" });
            row["error"] = json!(error.to_string().chars().take(300).collect::<String>());
        }
        run.checkpoint(workspace)?;
    }
    let rows = run.job["downloads"].as_array().ok_or("批次记录不可用")?;
    let saved = rows
        .iter()
        .filter(|row| row["status"] == "downloaded")
        .count();
    let failed = rows
        .iter()
        .filter(|row| matches!(row["status"].as_str(), Some("failed" | "partial")))
        .count();
    let repeated = rows
        .iter()
        .filter(|row| row["status"] == "duplicate")
        .count();
    let any = rows.iter().any(|row| {
        row["files"]
            .as_array()
            .is_some_and(|files| !files.is_empty())
    });
    let status = if control.stopping() {
        "cancelled"
    } else if failed == 0 {
        "complete"
    } else if any {
        "partial"
    } else {
        "failed"
    };
    run.job["status"] = json!(status);
    run.job["title"] = json!(format!("批量下载 · 完整保存 {saved} 条"));
    run.job["message"] = json!(format!(
        "已保存 {saved} 条，跳过重复 {repeated} 条，未完整保存 {failed} 条。"
    ));
    run.job["warnings"] = json!(["保存分享页返回的媒体。部分视频画质可能低于原片。"]);
    run.save_materials(workspace)?;
    run.checkpoint(workspace)
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn download_youtube(
    run: &mut LinkRun,
    workspace: &Workspace,
    resources: &Path,
    index: usize,
    id: &str,
    total: &mut u64,
    control: &Control,
) -> Result<(), Box<dyn Error>> {
    use super::research_youtube::{collect, RESERVATION};
    run.checkpoint(workspace)?;
    let (article, files, bytes) = run.save_youtube_download(
        workspace,
        id,
        RESERVATION,
        BATCH_LIMIT - *total,
        || control.stopping(),
        |stage| {
            let mut article = collect(resources, stage, id, control)?;
            let files = std::mem::take(&mut article.files);
            Ok((article, files))
        },
    )?;
    *total += bytes;
    let row = &mut run.job["downloads"][index];
    row["title"] = json!(article.title);
    row["expectedFiles"] = json!(files.len());
    row["files"] = json!(files);
    row["status"] = json!("downloaded");
    let item = json!({"platform":"youtube","noteId":id,"url":row["url"],"title":article.title,
        "author":article.author,"text":article.description,"kind":"video","comments":[]});
    run.job["items"]
        .as_array_mut()
        .ok_or("批次作品记录不可用")?
        .push(item);
    Ok(())
}

#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
fn download_youtube(
    _: &mut LinkRun,
    _: &Workspace,
    _: &Path,
    _: usize,
    _: &str,
    _: &mut u64,
    _: &Control,
) -> Result<(), Box<dyn Error>> {
    Err("当前平台尚未随包提供 YouTube 隔离下载组件".into())
}

fn download_row(
    run: &mut LinkRun,
    workspace: &Workspace,
    index: usize,
    link: &Url,
    identities: &mut HashSet<String>,
    total: &mut u64,
    control: &Arc<Control>,
) -> Result<(), Box<dyn Error>> {
    let (
        observed,
        body,
        WorkMedia {
            platform,
            id,
            video,
            urls,
        },
    ) = collect_media(link, Arc::clone(control))?;
    if !works_id(platform, &id) || urls.is_empty() || urls.len() > 50 {
        return Err("作品媒体列表缺失或归属无法核对".into());
    }
    let row = &mut run.job["downloads"][index];
    row["title"] = observed["item"]["title"].clone();
    row["url"] = observed["target"].clone();
    row["platform"] = json!(platform);
    row["noteId"] = json!(id);
    row["kind"] = json!(if video { "video" } else { "images" });
    if !identities.insert(format!("{platform}:{id}")) {
        row["status"] = json!("duplicate");
        return Ok(());
    }
    row["expectedFiles"] = json!(urls.len());
    let evidence = run.save_evidence(workspace, &observed, &body)?;
    run.job["evidencePath"] = json!(evidence);
    drop(body);
    let mut item = observed["item"].clone();
    if let Some(text) = item["text"].as_str() {
        item["text"] = json!(text.chars().take(100_000).collect::<String>());
    }
    if let Some(comments) = item["comments"].as_array_mut() {
        while serde_json::to_vec(comments)?.len() > 256 * 1024 {
            comments.truncate(comments.len() / 2);
        }
    }
    run.job["items"]
        .as_array_mut()
        .ok_or("批次作品记录不可用")?
        .push(item);
    run.checkpoint(workspace)?;
    let limit = if video { VIDEO_LIMIT } else { IMAGE_LIMIT };
    for (file_index, url) in urls.iter().enumerate() {
        if control.stopping() {
            return Err("下载已停止".into());
        }
        if total.saturating_add(limit) > BATCH_LIMIT {
            return Err("本批达到 2 GiB 容量上限，已完成的文件保留".into());
        }
        let file =
            run.save_download(workspace, platform, &id, file_index + 1, video, |output| {
                research_media::download(url, video, output, control)
            })?;
        *total += file["bytes"].as_u64().ok_or("保存的文件没有大小回执")?;
        let row = &mut run.job["downloads"][index];
        row["files"]
            .as_array_mut()
            .ok_or("下载记录不可用")?
            .push(file);
        run.checkpoint(workspace)?;
    }
    run.job["downloads"][index]["status"] = json!("downloaded");
    Ok(())
}
