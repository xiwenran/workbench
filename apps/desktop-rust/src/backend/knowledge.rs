use super::{error, json_response, response, Backend, Body};
use crate::workspace::knowledge::{self, ConnectionChange};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, header::{self, HeaderValue}, Response, StatusCode, Uri};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc};

pub(super) enum Update { Activate, Revoke, Sort, UsageRules, Reference, EditPreview, EditConfirm, SaveDraft, Annotate, Reading, BrowseAttachments, PreviewAttachment, ConfirmAttachment, ReconcileAttachment }

pub(super) async fn update(backend: Arc<Backend>, operation: Update, body: Incoming) -> Response<Body> {
    let limit = match &operation {
        Update::EditPreview | Update::SaveDraft => 8 * 1024 * 1024,
        Update::Reference | Update::Annotate => 256 * 1024,
        Update::PreviewAttachment => 64 * 1024,
        Update::UsageRules => 128 * 1024,
        _ => 8 * 1024,
    };
    let body = match Limited::new(body, limit).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "知识库设置请求过大"),
    };
    let value: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "知识库设置必须是有效 JSON"),
    };
    let result = tokio::task::spawn_blocking(move || {
        let _guard = backend.native_mutation.lock().map_err(|_| "知识库设置暂不可写")?;
        let app_data = &backend.engine.app_data;
        let fields = value.as_object().ok_or("知识库设置必须是对象")?;
        match operation {
            Update::SaveDraft => knowledge::drafts::save(app_data, &value),
            Update::UsageRules => knowledge::save_usage_rules(app_data, &value),
            Update::Annotate => knowledge::notes::update(app_data, &value),
            Update::Reading => knowledge::reading::update(app_data, &value),
            Update::BrowseAttachments => knowledge::attachments::browse(&backend.workspace, app_data, &value),
            Update::PreviewAttachment => backend.knowledge_attachment_previews.lock()
                .map_err(|_| "附件预览暂不可用")?.prepare(&backend.workspace, app_data, &value),
            Update::ConfirmAttachment => backend.knowledge_attachment_previews.lock()
                .map_err(|_| "附件预览暂不可用")?.confirm(&backend.workspace, app_data, &value),
            Update::ReconcileAttachment => knowledge::attachments::reconcile(app_data, &value),
            Update::EditPreview | Update::EditConfirm => {
                let mut editor = backend.knowledge_editor.lock().map_err(|_| "知识库编辑暂不可用")?;
                if matches!(operation, Update::EditPreview) { editor.preview(app_data,&value) }
                else { editor.confirm(app_data,&value) }
            }
            Update::Reference => knowledge::create_draft(&backend.engine, &backend.workspace, &value),
            Update::Sort if fields.len() == 1 => {
                knowledge::save_sort_order(app_data, value["order"].as_str().ok_or("排序方式无效")?)
            }
            Update::Activate | Update::Revoke if fields.len() == 2 => {
                let id = value["id"].as_str().ok_or("知识库编号无效")?;
                let scope = value["scope"].as_str().ok_or("知识库授权范围无效")?;
                let change = if matches!(operation, Update::Activate) { ConnectionChange::Activate } else { ConnectionChange::Revoke };
                knowledge::change_connection(app_data, id, scope, change)
            }
            _ => Err("知识库设置参数无效".into()),
        }
    }).await;
    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "知识库设置暂不可写"),
    }
}

pub(super) async fn handle(backend: Arc<Backend>, uri: &Uri) -> Response<Body> {
    let path = uri.path().to_owned();
    let mut fields = HashMap::new();
    if let Some(query) = uri.query() {
        let Ok(url) = tauri::Url::parse(&format!("http://localhost/?{query}")) else {
            return error(StatusCode::BAD_REQUEST, "知识库参数无效");
        };
        for (name, value) in url.query_pairs() {
            if fields.insert(name.into_owned(), value.into_owned()).is_some() {
                return error(StatusCode::BAD_REQUEST, "知识库参数重复");
            }
        }
    }
    if path == "/api/knowledge/libraries" && !fields.is_empty() {
        return error(StatusCode::BAD_REQUEST, "知识库清单不需要额外参数");
    }
    let result = tokio::task::spawn_blocking(move || {
        let app_data = &backend.engine.app_data;
        if path == "/api/knowledge/libraries" {
            return knowledge::libraries(app_data).map(|rows| json_response(StatusCode::OK, rows));
        }
        if path == "/api/knowledge/usage-rules" {
            if fields.keys().any(|name| name != "source") {
                return Err("知识库规则参数无效".into());
            }
            return knowledge::usage_rules(app_data, fields.get("source").map_or("obsidian", String::as_str))
                .map(|rules| json_response(StatusCode::OK, serde_json::json!({"rules":rules})));
        }
        let read = |name: &str| fields.get(name).map(String::as_str).filter(|value| !value.is_empty()).ok_or("知识库参数不完整");
        let (id, scope) = (read("libraryId")?, read("scope")?);
        match path.as_str() {
            "/api/knowledge/directory" => knowledge::list(app_data, id, scope, read("path")?, read("order")?, fields.get("cursor").map(String::as_str))
                .map(|page| json_response(StatusCode::OK, page)),
            "/api/knowledge/read" => knowledge::read_with_annotations(app_data, id, scope, read("path")?).map(|page| json_response(StatusCode::OK, page)),
            "/api/knowledge/editor/draft" if fields.len() == 3 => knowledge::drafts::load(app_data, id, scope, read("path")?)
                .map(|draft| json_response(StatusCode::OK, draft)),
            "/api/knowledge/attachments/download" if fields.len() == 3 => {
                let file = read("path")?;
                let (mime, bytes) = knowledge::attachment(app_data, id, scope, file)?;
                let name = file.rsplit('/').next().unwrap_or(file);
                let name = percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
                let filename = HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{name}"))
                    .map_err(|_| "附件文件名无效")?;
                let digest = format!("\"{:x}\"", Sha256::digest(&bytes));
                let etag = HeaderValue::from_str(&digest).map_err(|_| "附件摘要无效")?;
                let mut result = response(StatusCode::OK, mime, bytes);
                let headers = result.headers_mut();
                headers.insert(header::CONTENT_DISPOSITION, filename);
                headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox"));
                headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
                headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                headers.insert(header::ETAG, etag);
                Ok(result)
            }
            "/api/knowledge/search" => knowledge::search(app_data,id,scope,read("q")?).map(|rows| json_response(StatusCode::OK, rows)),
            "/api/knowledge/resolve" => knowledge::resolve_wiki(app_data, id, scope, read("document")?, read("wiki")?, false)
                .map(|path| json_response(StatusCode::OK, serde_json::json!({"path":path}))),
            "/api/knowledge/asset" => {
                let name = if fields.contains_key("wiki") {
                    knowledge::resolve_wiki(app_data,id,scope,read("document")?,read("wiki")?,true)?
                } else { read("path")?.to_owned() };
                knowledge::asset(app_data, id, scope, &name).map(|(mime, bytes)| {
                let mut image = response(StatusCode::OK, mime, bytes);
                image.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox"));
                image
                })
            }
            _ => Err("知识库入口不可用".into()),
        }
    }).await;
    match result {
        Ok(Ok(value)) => value,
        Ok(Err(message)) => error(StatusCode::FORBIDDEN, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "知识库暂不可读取"),
    }
}
