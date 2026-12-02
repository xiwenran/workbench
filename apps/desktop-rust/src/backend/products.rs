use super::{error, json_response, response, Backend, Body};
use crate::{conversations::is_thread_id, file_identity::identify};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode, Uri};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
    sync::Arc,
};
use time::{macros::format_description, OffsetDateTime};
use uuid::Uuid;
mod conversation;
mod netdisk;
mod qianfan;
mod promotion;
pub(crate) use qianfan::{compatible_sku_snapshot, SkuValue};
mod share;
mod source;
pub(crate) use source::draft_delivery_digest;
pub(crate) use source::price_fen as product_price_fen;
mod tool;
mod upload;
pub(super) use tool::bind as bind_conversation_tool;
pub(super) use tool::bind_legacy as bind_legacy_conversation_tool;
pub(super) use tool::{bind_legacy_wechat, bind_wechat};
pub(crate) use tool::spec as conversation_tool_spec;
pub(super) use upload::Board as ProductUploadDrafts;
#[cfg(test)]
pub(super) use upload::{seed_directory_fixture, DirectoryFixture};
pub(super) mod settings;

const PREFIX: &str = "/api/xiaohongshu-products/";
const TEMPLATES: &[(&str, &str)] = &[
    ("blue-orange", "蓝白＋亮橙"),
    ("purple-yellow", "紫白＋亮黄"),
    ("teal-coral", "青绿＋珊瑚橙"),
    ("college", "蓝黄学院 · 大字卡片"),
    ("college-panel", "蓝黄学院 · 信息面板"),
    ("college-note", "蓝黄学院 · 便签拼贴"),
    ("editorial", "黑白杂志"),
];
const MAX_IMAGE: u64 = 20 * 1024 * 1024;
const DIRECTORIES: &[&str] = &["主图", "详情图", "规格图"];

pub(super) enum Action {
    Workspace(String),
    Preview(String),
    Add,
    Trash(String),
    Batch,
    ListConversations(String, Option<String>),
    StartConversation,
    UploadAccount(String),
    DirectoryAccount(String),
    DirectoryBatches(String),
    DirectoryPreview(String, String, Method),
    UploadFile,
    UploadDrafts(String),
    ConfirmUpload,
    Share,
    ProductSource,
    DownloadProductSource,
    CheckProductDelivery,
    PrepareProductDraft,
    OpenProductDraftEditor,
    UploadProductDraftImages,
    SaveProductDraft,
    ReadSavedProductDraft,
    ProductSnapshot,
    ProductPrice,
    ProductPromotion,
}

pub(super) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    let path = uri.path().strip_prefix(PREFIX)?;
    match (method, path) {
        (&Method::GET, "workspace") => {
            let project = tauri::Url::parse(&format!("http://localhost{uri}"))
                .ok()?
                .query_pairs()
                .find(|(key, _)| key == "projectId")
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default();
            Some(Action::Workspace(project))
        }
        (&Method::POST, "templates") => Some(Action::Add),
        (&Method::POST, "batches") => Some(Action::Batch),
        (&Method::POST, "drive/upload") => Some(Action::UploadFile),
        (&Method::GET | &Method::POST | &Method::DELETE, path)
            if uri.query().is_none() && path.starts_with("drive/upload/preview/") => {
            let (thread, turn) = path.strip_prefix("drive/upload/preview/")?.split_once('/')?;
            if !is_thread_id(thread) || turn.contains('/') || !crate::conversations::process::valid_turn_id(turn) {
                return None;
            }
            Some(Action::DirectoryPreview(thread.into(), turn.into(), method.clone()))
        }
        (&Method::POST, "drive/upload/approve") => Some(Action::ConfirmUpload),
        (&Method::POST, "drive/share") => Some(Action::Share),
        (&Method::POST, "feishu/source") => Some(Action::ProductSource),
        (&Method::POST, "feishu/source/download") => Some(Action::DownloadProductSource),
        (&Method::POST, "feishu/source/delivery") => Some(Action::CheckProductDelivery),
        (&Method::POST, "feishu/source/draft") => Some(Action::PrepareProductDraft),
        (&Method::POST, "feishu/source/draft-editor") => Some(Action::OpenProductDraftEditor),
        (&Method::POST, "feishu/source/draft-images") => Some(Action::UploadProductDraftImages),
        (&Method::POST, "feishu/source/draft-save") => Some(Action::SaveProductDraft),
        (&Method::POST, "feishu/source/draft-readback") => Some(Action::ReadSavedProductDraft),
        (&Method::POST, "qianfan/snapshot") => Some(Action::ProductSnapshot),
        (&Method::POST, "qianfan/price") => Some(Action::ProductPrice),
        (&Method::POST, "qianfan/promotion") => Some(Action::ProductPromotion),
        (
            &Method::GET,
            "drive/upload/account" | "drive/upload/drafts" | "drive/upload/directory-account" | "drive/upload/batches",
        ) => {
            let url = tauri::Url::parse(&format!("http://localhost{uri}")).ok()?;
            let (_, project) = url.query_pairs().find(|(key, _)| key == "projectId")?;
            Some(if path.ends_with("/directory-account") {
                Action::DirectoryAccount(project.into_owned())
            } else if path.ends_with("/batches") {
                Action::DirectoryBatches(project.into_owned())
            } else if path.ends_with("/account") {
                Action::UploadAccount(project.into_owned())
            } else {
                Action::UploadDrafts(project.into_owned())
            })
        }
        (&Method::POST, "conversations") => Some(Action::StartConversation),
        (&Method::GET, "conversations") => {
            let url = tauri::Url::parse(&format!("http://localhost{uri}")).ok()?;
            let values: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
            Some(Action::ListConversations(
                values.get("projectId")?.clone(),
                values.get("cursor").cloned(),
            ))
        }
        (&Method::GET, _) => {
            let id = path.strip_prefix("templates/")?.strip_suffix("/preview")?;
            (custom_id(id) || TEMPLATES.iter().any(|(name, _)| *name == id))
                .then(|| Action::Preview(id.into()))
        }
        (&Method::POST, _) => {
            let id = path.strip_prefix("templates/")?.strip_suffix("/trash")?;
            custom_id(id).then(|| Action::Trash(id.into()))
        }
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Add {
    project_id: String,
    name: String,
    reference_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    project_id: String,
    product_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProductSource {
    project_id: String,
    source: source::Input,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfirmedProductSource {
    project_id: String,
    source: source::Input,
    source_revision: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProductDelivery {
    project_id: String,
    source: source::Input,
    source_revision: String,
    share_table_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrepareProductDraft {
    project_id: String,
    source: source::Input,
    source_revision: String,
    draft: source::DraftRequest,
    plan_revision: Option<String>,
    confirmed: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase",deny_unknown_fields)]
struct ReadSavedProductDraft {
    project_id:String,
    plan_revision:String,
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    request: Request<Incoming>,
) -> Response<Body> {
    let body = if matches!(
        action,
        Action::Add
            | Action::Batch
            | Action::StartConversation
            | Action::UploadFile
            | Action::DirectoryPreview(_, _, Method::POST)
            | Action::ConfirmUpload
            | Action::Share
            | Action::ProductSource
            | Action::DownloadProductSource
            | Action::CheckProductDelivery
            | Action::PrepareProductDraft
            | Action::OpenProductDraftEditor
            | Action::UploadProductDraftImages
            | Action::SaveProductDraft
            | Action::ReadSavedProductDraft
            | Action::ProductSnapshot
            | Action::ProductPrice
            | Action::ProductPromotion
    ) {
        match Limited::new(request.into_body(), 32768).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => return error(StatusCode::BAD_REQUEST, "商品请求格式无效"),
        }
    } else {
        Default::default()
    };
    let result = tokio::task::spawn_blocking(move || -> Result<Response<Body>, String> {
        let app = &backend.engine.app_data;
        let resources = backend.engine.runtime.resources();
        match action {
            Action::ProductPromotion => {
                let input=serde_json::from_slice(&body).map_err(|_|"千帆特价请求无效")?;
                Ok(json_response(StatusCode::OK,promotion::handle(&backend,input)?))
            }
            Action::ReadSavedProductDraft => {
                let input:ReadSavedProductDraft=serde_json::from_slice(&body).map_err(|_|"千帆草稿回查请求无效")?;
                Ok(json_response(StatusCode::OK,source::readback_draft(
                    &backend,&input.project_id,&input.plan_revision,
                )?))
            }
            Action::PrepareProductDraft | Action::OpenProductDraftEditor | Action::UploadProductDraftImages
            | Action::SaveProductDraft => {
                let input: PrepareProductDraft = serde_json::from_slice(&body)
                    .map_err(|_| "千帆草稿准备请求无效")?;
                let operation = match action {
                    Action::PrepareProductDraft if input.plan_revision.is_none() => source::DraftOperation::Prepare,
                    Action::OpenProductDraftEditor => source::DraftOperation::Editor,
                    Action::UploadProductDraftImages => source::DraftOperation::Images,
                    Action::SaveProductDraft if input.confirmed == Some(true) => source::DraftOperation::Save,
                    _ => return Err("请选择已核对的草稿清单并明确操作".into()),
                };
                let editor_revision = if matches!(operation,source::DraftOperation::Prepare) {
                    None
                } else {
                    Some(input.plan_revision.as_deref().ok_or("请选择已核对的草稿清单")?)
                };
                Ok(json_response(StatusCode::OK, source::prepare_draft(
                    &backend, &input.project_id, input.source, &input.source_revision, input.draft, editor_revision,
                    operation,
                )?))
            }
            Action::CheckProductDelivery => {
                let input: ProductDelivery = serde_json::from_slice(&body)
                    .map_err(|_| "飞书发货核对请求无效")?;
                Ok(json_response(StatusCode::OK, source::check_delivery(
                    &backend, &input.project_id, input.source, &input.source_revision, &input.share_table_id,
                )?))
            }
            Action::DownloadProductSource => {
                let input: ConfirmedProductSource = serde_json::from_slice(&body)
                    .map_err(|_| "飞书图片下载请求无效")?;
                Ok(json_response(StatusCode::OK, source::download(
                    &backend, &input.project_id, input.source, &input.source_revision,
                )?))
            }
            Action::ProductSource => {
                let input: ProductSource = serde_json::from_slice(&body).map_err(|_| "商品资料读取参数无效")?;
                Ok(json_response(
                    StatusCode::OK,
                    source::read(&backend, &input.project_id, input.source, &|| Ok(()))?,
                ))
            }
            Action::ProductPrice => {
                let input = serde_json::from_slice(&body).map_err(|_| "千帆价格请求无效")?;
                Ok(json_response(
                    StatusCode::OK,
                    qianfan::price_action(&backend, input, &|| Ok(()))?,
                ))
            }
            Action::ProductSnapshot => {
                let input = serde_json::from_slice(&body).map_err(|_| "千帆商品读取参数无效")?;
                Ok(json_response(
                    StatusCode::OK,
                    qianfan::read(&backend, input, &|| Ok(()))?,
                ))
            }
            Action::Share => {
                let input = serde_json::from_slice(&body).map_err(|_| "分享请求格式无效")?;
                Ok(json_response(
                    StatusCode::OK,
                    share::handle(&backend, input)?,
                ))
            }
            Action::DirectoryAccount(project) => Ok(json_response(
                StatusCode::OK,
                upload::directory_account(&backend, &project)?,
            )),
            Action::DirectoryBatches(project) => Ok(json_response(
                StatusCode::OK,
                upload::directory_active_batches(&backend, &project)?,
            )),
            Action::UploadDrafts(project) => Ok(json_response(
                StatusCode::OK,
                upload::drafts(&backend, &project)?,
            )),
            Action::ConfirmUpload => {
                let input =
                    serde_json::from_slice(&body).map_err(|_| "上传草稿确认请求格式无效")?;
                Ok(json_response(
                    StatusCode::OK,
                    upload::approve(&backend, input)?,
                ))
            }
            Action::UploadAccount(project) => Ok(json_response(
                StatusCode::OK,
                upload::account(&backend, &project)?,
            )),
            Action::DirectoryPreview(thread, turn, method) => {
                let value = match method {
                    Method::POST => upload::confirm_directory_preview(&backend, &thread, &turn,
                        serde_json::from_slice(&body).map_err(|_| "目录确认参数无效")?)?,
                    Method::DELETE => upload::dismiss_directory_preview(&backend, &thread, &turn)?,
                    _ => upload::directory_chat_preview(&backend, &thread, &turn)?,
                };
                Ok(json_response(StatusCode::OK, value))
            }
            Action::UploadFile => {
                let mut value: Value =
                    serde_json::from_slice(&body).map_err(|_| "商品上传请求格式无效")?;
                let result = if value["mode"] == "directory" {
                    value
                        .as_object_mut()
                        .ok_or("目录上传请求格式无效")?
                        .remove("mode");
                    let input =
                        serde_json::from_value(value).map_err(|_| "目录上传请求格式无效")?;
                    upload::directory_action(&backend, input)?
                } else {
                    let input =
                        serde_json::from_value(value).map_err(|_| "商品上传请求格式无效")?;
                    upload::upload(&backend, input)?
                };
                Ok(json_response(StatusCode::OK, result))
            }
            Action::StartConversation => {
                let input = serde_json::from_slice(&body).map_err(|_| "商品会话请求格式无效")?;
                Ok(json_response(
                    StatusCode::CREATED,
                    conversation::start(&backend, input)?,
                ))
            }
            Action::ListConversations(project, cursor) => Ok(json_response(
                StatusCode::OK,
                conversation::list(&backend, &project, cursor)?,
            )),
            Action::Workspace(project) => {
                let (path, root) = project_directory(&backend, &project)?;
                let groups = catalog(resources, app)?;
                directory_current(&path, &root)?;
                if product_path(&backend, &project)? != path {
                    return Err("商品工作区已变化，请刷新".into());
                }
                Ok(json_response(
                    StatusCode::OK,
                    json!({
                        "projectId":project,"templates":groups,"outputDirectory":path.join("商品")
                    }),
                ))
            }
            Action::Preview(id) => {
                let file = preview(resources, app, &id)?;
                let mut reply = response(StatusCode::OK, file.kind.mime(), file.bytes);
                reply.headers_mut().insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static("private, no-store"),
                );
                reply.headers_mut().insert(
                    header::X_CONTENT_TYPE_OPTIONS,
                    header::HeaderValue::from_static("nosniff"),
                );
                Ok(reply)
            }
            Action::Add => {
                let add: Add = serde_json::from_slice(&body).map_err(|_| "商品模板请求格式无效")?;
                let (path, root) = project_directory(&backend, &add.project_id)?;
                let ensure_scope = || product_scope(&backend, &add.project_id, &path, &root);
                let result = add_template(app, &path, &root, &add, ensure_scope)?;
                Ok(json_response(StatusCode::CREATED, json!(result)))
            }
            Action::Trash(id) => {
                trash_template(app, &id)?;
                Ok(json_response(StatusCode::OK, json!({"trashed":true})))
            }
            Action::Batch => {
                let input: Batch =
                    serde_json::from_slice(&body).map_err(|_| "商品批次请求格式无效")?;
                let (path, root) = project_directory(&backend, &input.project_id)?;
                let ensure_scope = || product_scope(&backend, &input.project_id, &path, &root);
                Ok(json_response(
                    StatusCode::CREATED,
                    create_batch(&path, &root, &input.product_name, ensure_scope)?,
                ))
            }
        }
    })
    .await;
    match result {
        Ok(Ok(reply)) => reply,
        Ok(Err(detail)) => error(StatusCode::BAD_REQUEST, &detail),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "商品工作区操作未完成"),
    }
}

fn product_path(backend: &Backend, id: &str) -> Result<PathBuf, String> {
    if !is_thread_id(id) {
        return Err("商品工作区编号无效".into());
    }
    let registered = backend
        .workspace
        .registered_business("products", id)
        .map_err(|_| "商品工作区归属无法核对")?
        .ok_or("商品工作区未登记")?;
    let path = registered["path"]
        .as_str()
        .ok_or("商品工作区路径无法读取")?;
    if backend
        .workspace
        .projects()
        .map_err(|_| "项目目录无法核对")?
        .iter()
        .any(|entry| entry["id"] == id && entry["path"] != path)
    {
        return Err("项目与商品工作区编号冲突".into());
    }
    Ok(path.into())
}

fn project_directory(backend: &Backend, id: &str) -> Result<(PathBuf, Dir), String> {
    let path = product_path(backend, id)?;
    let root = ambient(&path)?;
    directory_current(&path, &root)?;
    Ok((path, root))
}

fn product_scope(backend: &Backend, id: &str, path: &Path, root: &Dir) -> Result<(), String> {
    if product_path(backend, id)? != path {
        return Err("原商品工作区已变化".into());
    }
    directory_current(path, root)
}

pub(super) fn ambient(path: &Path) -> Result<Dir, String> {
    Dir::open_ambient_dir(path, ambient_authority()).map_err(|_| "商品资料目录无法读取".into())
}

pub(super) fn directory_current(path: &Path, dir: &Dir) -> Result<(), String> {
    let file = dir
        .try_clone()
        .map_err(|_| "商品资料目录无法核对")?
        .into_std_file();
    if !identify(&file).is_ok_and(|id| super::rongjing::export_directory_is_current(path, &id)) {
        return Err("商品资料目录已变化，请重新选择".into());
    }
    Ok(())
}

pub(super) fn child(dir: &Dir, name: &str) -> Result<Option<Dir>, String> {
    match dir.open_dir_nofollow(name) {
        Ok(child) => Ok(Some(child)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err("商品资料目录无法读取或包含非预期链接".into()),
    }
}

pub(super) fn ensure_dir(dir: &Dir, name: &str) -> Result<Dir, String> {
    match dir.create_dir(name) {
        Ok(()) => (),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err("无法创建商品资料目录".into()),
    }
    child(dir, name)?.ok_or_else(|| "商品资料目录在创建后已变化".into())
}

fn library(app: &Path, create: bool) -> Result<Option<Dir>, String> {
    let root = ambient(app)?;
    directory_current(app, &root)?;
    if create {
        return ensure_dir(&ensure_dir(&root, "product-workspace")?, "templates").map(Some);
    }
    match child(&root, "product-workspace")? {
        Some(dir) => child(&dir, "templates"),
        None => Ok(None),
    }
}

fn builtin_library(resources: &Path) -> Result<Dir, String> {
    let root = ambient(resources)?;
    child(&root, "product-templates")?.ok_or_else(|| "随包商品模板资源缺失".into())
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum ImageKind {
    Png,
    Jpg,
    Webp,
}
impl ImageKind {
    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpg => "jpg",
            Self::Webp => "webp",
        }
    }
    fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpg => "image/jpeg",
            Self::Webp => "image/webp",
        }
    }
    fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        match bytes {
            b if b.starts_with(b"\x89PNG\r\n\x1a\n") => Ok(Self::Png),
            [0xff, 0xd8, 0xff, ..] => Ok(Self::Jpg),
            [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Ok(Self::Webp),
            _ => Err("请选择 PNG、JPEG 或 WebP 图片".into()),
        }
    }
}

struct Image {
    kind: ImageKind,
    bytes: Vec<u8>,
}

#[derive(Deserialize, Serialize)]
struct Registration {
    name: String,
    extension: ImageKind,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Template {
    id: String,
    name: String,
    preview_url: String,
    reference_path: PathBuf,
    custom: bool,
}

#[derive(Serialize)]
struct Group {
    #[serde(flatten)]
    first: Template,
    images: Vec<Template>,
}

fn template(id: &str, name: &str, path: PathBuf, custom: bool) -> Template {
    Template {
        id: id.into(),
        name: name.into(),
        reference_path: path,
        custom,
        preview_url: format!("{PREFIX}templates/{id}/preview"),
    }
}

fn custom_id(id: &str) -> bool {
    id.strip_prefix("custom-").is_some_and(|suffix| {
        is_thread_id(suffix)
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    })
}

pub(super) fn metadata(dir: &Dir, name: &str, limit: u64) -> Result<std::fs::File, String> {
    metadata_between(dir, name, 1, limit)
}

fn metadata_between(
    dir: &Dir,
    name: &str,
    minimum: u64,
    limit: u64,
) -> Result<std::fs::File, String> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = dir
        .open_with(name, &options)
        .map_err(|_| "商品资料文件无法读取")?
        .into_std();
    let meta = file.metadata().map_err(|_| "商品资料文件无法核对")?;
    let id = identify(&file).map_err(|_| "商品资料文件无法核对")?;
    if !meta.is_file() || id.links != 1 || !(minimum..=limit).contains(&meta.len()) {
        return Err("商品资料文件格式或大小无效".into());
    }
    Ok(file)
}

pub(super) fn read_limited(dir: &Dir, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let file = metadata(dir, name, limit)?;
    let initial = file.metadata().map_err(|_| "商品资料文件无法核对")?;
    let mut bytes = Vec::with_capacity(initial.len() as usize);
    (&file)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "商品资料文件无法读取")?;
    let after = file.metadata().map_err(|_| "商品资料文件无法核对")?;
    let current = metadata(dir, name, limit)?;
    if bytes.len() as u64 != initial.len()
        || after.len() != initial.len()
        || initial.modified().ok() != after.modified().ok()
        || identify(&current).ok() != identify(&file).ok()
    {
        return Err("商品资料文件在读取时发生变化".into());
    }
    Ok(bytes)
}

fn registration(folder: &Dir) -> Result<Registration, String> {
    let value: Registration =
        serde_json::from_slice(&read_limited(folder, "template.json", 32768)?)
            .map_err(|_| "商品模板登记损坏")?;
    if value.name.trim().is_empty() || value.name.contains(char::is_control) {
        return Err("商品模板名称无效".into());
    }
    Ok(value)
}

fn catalog(resources: &Path, app: &Path) -> Result<Vec<Group>, String> {
    let root = builtin_library(resources)?;
    let mut entries = Vec::new();
    for (id, name) in TEMPLATES {
        let image = format!("{id}.png");
        metadata(&root, &image, MAX_IMAGE)?;
        entries.push(template(
            id,
            name,
            resources.join("product-templates").join(image),
            false,
        ));
    }
    if let Some(root) = library(app, false)? {
        let mut ids = Vec::new();
        for entry in root.entries().map_err(|_| "商品模板库无法读取")? {
            let entry = entry.map_err(|_| "商品模板库条目无法读取")?;
            if let Some(id) = entry.file_name().to_str().filter(|id| custom_id(id)) {
                ids.push(id.to_owned());
            }
        }
        ids.sort();
        for id in ids {
            let folder = child(&root, &id)?.ok_or("商品模板目录已变化")?;
            let item = registration(&folder)?;
            let image = format!("reference.{}", item.extension.extension());
            metadata(&folder, &image, MAX_IMAGE)?;
            let path = app
                .join("product-workspace/templates")
                .join(&id)
                .join(image);
            entries.push(template(&id, &item.name, path, true));
        }
    }
    let mut groups: Vec<Group> = Vec::new();
    for item in entries {
        let group_name = item.name.split('·').next().unwrap_or_default().trim();
        if let Some(group) = groups
            .iter_mut()
            .find(|group| group.first.name == group_name)
        {
            group.first.custom &= item.custom;
            group.images.push(item);
        } else {
            let mut first = item.clone();
            first.name = group_name.into();
            groups.push(Group {
                first,
                images: vec![item],
            });
        }
    }
    Ok(groups)
}

fn preview(resources: &Path, app: &Path, id: &str) -> Result<Image, String> {
    let (folder, name, expected) = if custom_id(id) {
        let root = library(app, false)?.ok_or("商品模板不存在")?;
        let folder = child(&root, id)?.ok_or("商品模板不存在")?;
        let item = registration(&folder)?;
        (
            folder,
            format!("reference.{}", item.extension.extension()),
            item.extension,
        )
    } else if TEMPLATES.iter().any(|(name, _)| *name == id) {
        (
            builtin_library(resources)?,
            format!("{id}.png"),
            ImageKind::Png,
        )
    } else {
        return Err("商品模板不存在".into());
    };
    let bytes = read_limited(&folder, &name, MAX_IMAGE)?;
    let kind = ImageKind::from_bytes(&bytes)?;
    if kind != expected {
        return Err("商品模板图片与登记格式不符".into());
    }
    Ok(Image { bytes, kind })
}

fn source_parent(path: &Path, root: &Dir, source: &str) -> Result<(Dir, String, PathBuf), String> {
    let source = Path::new(source);
    let relative = if source.is_absolute() {
        source
            .strip_prefix(path)
            .map_err(|_| "源文件须在当前商品工作区内")?
    } else {
        source
    };
    let parts = relative
        .components()
        .map(|part| match part {
            Component::Normal(name) => name.to_str().filter(|name| !name.starts_with('.')),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .ok_or("源文件须在当前商品工作区内")?;
    let (name, parents) = parts.split_last().ok_or("源文件路径无效")?;
    let mut folder = root.try_clone().map_err(|_| "商品工作区无法读取")?;
    for parent in parents {
        folder = child(&folder, parent)?.ok_or("找不到源文件目录")?;
    }
    Ok((folder, (*name).into(), path.join(relative)))
}

fn source_image(path: &Path, root: &Dir, source: &str) -> Result<Image, String> {
    let (folder, name, _) = source_parent(path, root, source)?;
    let bytes = read_limited(&folder, &name, MAX_IMAGE)?;
    Ok(Image {
        kind: ImageKind::from_bytes(&bytes)?,
        bytes,
    })
}

fn add_template(
    app: &Path,
    project: &Path,
    root: &Dir,
    input: &Add,
    current: impl Fn() -> Result<(), String>,
) -> Result<Template, String> {
    let name = input.name.trim();
    if name.is_empty() || name.encode_utf16().count() > 80 || name.contains(char::is_control) {
        return Err("模板名称须为非空文字，最多 80 字".into());
    }
    let image = source_image(project, root, &input.reference_path)?;
    current()?;
    let library = library(app, true)?.ok_or("商品模板库无法创建")?;
    let uuid = Uuid::new_v4();
    let id = format!("custom-{uuid}");
    let staging = format!(".pending-{uuid}");
    let filename = format!("reference.{}", image.kind.extension());
    library
        .create_dir(&staging)
        .map_err(|_| "商品模板暂存目录无法创建")?;
    let result = (|| {
        let folder = child(&library, &staging)?.ok_or("商品模板暂存目录已变化")?;
        let value = Registration {
            name: name.into(),
            extension: image.kind,
        };
        let registry = serde_json::to_vec(&value).map_err(|_| "商品模板登记无法写入")?;
        write_new(&folder, &filename, &image.bytes)?;
        write_new(&folder, "template.json", &registry)?;
        current()?;
        directory_current(&app.join("product-workspace/templates"), &library)?;
        library
            .rename(&staging, &library, &id)
            .map_err(|_| "商品模板无法登记")?;
        Ok(template(
            &id,
            name,
            app.join("product-workspace/templates")
                .join(&id)
                .join(filename),
            true,
        ))
    })();
    if result.is_err() {
        library
            .remove_dir_all(&staging)
            .map_err(|_| "商品模板残留待核对，未登记为正式模板")?;
    }
    result
}

pub(super) fn write_new(dir: &Dir, name: &str, bytes: &[u8]) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    let mut file = dir
        .open_with(name, &options)
        .map_err(|_| "商品模板文件无法创建")?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "商品模板文件无法保存".into())
}

fn trash_template(app: &Path, id: &str) -> Result<(), String> {
    if !custom_id(id) {
        return Err("只能删除自建模板".into());
    }
    let library = library(app, false)?.ok_or("商品模板不存在")?;
    let folder = child(&library, id)?.ok_or("商品模板不存在或已删除")?;
    registration(&folder)?;
    let trash = ensure_dir(&library, ".trash")?;
    directory_current(&app.join("product-workspace/templates"), &library)?;
    let revised = format!(
        "{id}-{}",
        OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000
    );
    library
        .rename(id, &trash, revised)
        .map_err(|_| "商品模板未能移入模板回收区".into())
}

fn create_batch(
    project: &Path,
    root: &Dir,
    name: &str,
    current: impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let name = name.trim();
    let reserved = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if name.is_empty()
        || name.encode_utf16().count() > 100
        || name == "."
        || name.ends_with('.')
        || name
            .chars()
            .any(|ch| ch.is_control() || "\\/:*?\"<>|".contains(ch))
        || matches!(reserved.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (reserved.len() == 4
            && (reserved.starts_with("COM") || reserved.starts_with("LPT"))
            && reserved.as_bytes()[3].is_ascii_digit())
    {
        return Err("商品名称不能包含系统保留字符或名称".into());
    }
    current()?;
    let products = ensure_dir(root, "商品")?;
    let product = ensure_dir(&products, name)?;
    let timestamp = OffsetDateTime::now_utc()
        .format(format_description!(
            "[year]-[month]-[day]T[hour]-[minute]-[second]-[subsecond digits:3]Z"
        ))
        .map_err(|_| "商品批次时间无法确定")?;
    let uuid = Uuid::new_v4();
    let batch = format!("{timestamp}-{uuid}");
    let temp = format!(".pending-{uuid}");
    product
        .create_dir(&temp)
        .map_err(|_| "商品批次暂存目录无法创建")?;
    let parent = project.join("商品").join(name);
    let result = (|| {
        let folder = child(&product, &temp)?.ok_or("商品批次暂存目录已变化")?;
        for name in DIRECTORIES {
            folder
                .create_dir(name)
                .map_err(|_| "商品批次分类目录无法创建")?;
        }
        current()?;
        directory_current(&parent, &product)?;
        product
            .rename(&temp, &product, &batch)
            .map_err(|_| "商品批次目录无法保存")?;
        let destination = parent.join(batch);
        let rows = DIRECTORIES
            .iter()
            .map(|key| ((*key).to_owned(), json!(destination.join(key))))
            .collect::<serde_json::Map<_, _>>();
        Ok(json!({"batchDirectory":destination,"directories":rows}))
    })();
    if result.is_err() {
        product
            .remove_dir_all(&temp)
            .map_err(|_| "商品批次暂存目录残留，未生成正式目录")?;
    }
    result
}

#[cfg(test)]
#[test]
fn products_preserve_old_template_names_preview_bytes_and_batch_structure() {
    use std::fs;
    use std::io::Cursor;

    let fixture = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(fixture.path()).unwrap();
    let assets = base.join("assets");
    let app = base.join("app");
    let project = base.join("project");
    fs::create_dir_all(assets.join("product-templates")).unwrap();
    fs::create_dir(&app).unwrap();
    fs::create_dir(&project).unwrap();
    let mut buffer = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(2, 2)
        .write_to(&mut buffer, image::ImageFormat::Png)
        .unwrap();
    let image = buffer.into_inner();
    for (id, _) in TEMPLATES {
        fs::write(
            assets.join("product-templates").join(format!("{id}.png")),
            &image,
        )
        .unwrap();
    }
    let legacy =
        app.join("product-workspace/templates/custom-00000000-0000-4000-8000-000000000001");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(
        legacy.join("template.json"),
        br#"{"name":"Old template","extension":"png"}"#,
    )
    .unwrap();
    fs::write(legacy.join("reference.png"), &image).unwrap();
    let result = catalog(&assets, &app).unwrap();
    assert_eq!(result.len(), 6);
    assert_eq!(result[3].first.name, "蓝黄学院");
    assert_eq!(result[3].images.len(), 3);
    assert_eq!(
        preview(&assets, &app, &result[5].first.id).unwrap().bytes,
        image
    );
    assert_eq!(preview(&assets, &app, "college-note").unwrap().bytes, image);
    assert!(trash_template(&app, "college-note").is_err());

    fs::write(project.join("参考图.png"), &image).unwrap();
    let root = ambient(&project).unwrap();
    let add = Add {
        project_id: String::new(),
        name: "参考图".into(),
        reference_path: "参考图.png".into(),
    };
    let item = add_template(&app, &project, &root, &add, || Ok(())).unwrap();
    assert_eq!(preview(&assets, &app, &item.id).unwrap().bytes, image);
    trash_template(&app, &item.id).unwrap();
    assert!(preview(&assets, &app, &item.id).is_err());
    assert_eq!(fs::read(project.join("参考图.png")).unwrap(), image);
    assert!(source_image(&project, &root, "../outside.png").is_err());
    let batch = create_batch(&project, &root, "数学课件", || Ok(())).unwrap();
    for name in DIRECTORIES {
        assert!(Path::new(batch["directories"][name].as_str().unwrap()).is_dir());
    }
    assert!(create_batch(&project, &root, "..", || Ok(())).is_err());
}

#[cfg(test)]
#[test]
fn directory_preview_route_accepts_non_uuid_turn_ids() {
    let thread = "11111111-1111-4111-8111-111111111111";
    let ok_uri: Uri = format!("{PREFIX}drive/upload/preview/{thread}/turn_42").parse().unwrap();
    assert!(matches!(
        route(&Method::GET, &ok_uri),
        Some(Action::DirectoryPreview(t, turn, Method::GET)) if t == thread && turn == "turn_42"
    ));
    let numeric_uri: Uri = format!("{PREFIX}drive/upload/preview/{thread}/0").parse().unwrap();
    assert!(matches!(
        route(&Method::POST, &numeric_uri),
        Some(Action::DirectoryPreview(_, turn, Method::POST)) if turn == "0"
    ));
    let bad_uri: Uri = format!("{PREFIX}drive/upload/preview/{thread}/a/b").parse().unwrap();
    assert!(route(&Method::GET, &bad_uri).is_none());
}
