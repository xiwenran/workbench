use super::super::{error, json_response, Backend, Body};
use super::{feishu::ProjectAnchor, import_confirm::legacy_writer_idle};
use crate::conversations::is_thread_id;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

mod project;
use project::{Backup, Target};

const MAX_DOCUMENT_BYTES: usize = 128 * 1024 * 1024;
const PREVIEW_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_PREVIEWS: usize = 4;

#[derive(Default)]
pub(crate) struct ZhifaBackupPreviews {
    inner: Mutex<HashMap<String, Staged>>,
}

struct Staged {
    project_id: String,
    created_at: Instant,
    backup: Backup,
    workspace_id: crate::file_identity::Identity,
    signature: Value,
}

pub(crate) fn route(method: &Method, path: &str) -> bool {
    matches!(
        (method, path),
        (&Method::GET | &Method::POST, "/api/zhifa/backups/export")
            | (&Method::POST, "/api/zhifa/backups/preview" | "/api/zhifa/backups/restore")
    )
}

type Reply = Result<Value, (StatusCode, String)>;

fn bad(message: impl Into<String>) -> (StatusCode, String) {
    (StatusCode::BAD_REQUEST, message.into())
}

fn conflict(message: String) -> (StatusCode, String) {
    (StatusCode::CONFLICT, message)
}

pub(crate) async fn handle(
    backend: Arc<Backend>,
    method: Method,
    path: String,
    query: Option<String>,
    body: Incoming,
) -> Response<Body> {
    let input = if method == Method::GET {
        let project = query
            .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
            .and_then(|url| url.query_pairs().find(|(key, _)| key == "projectId").map(|(_, value)| value.into_owned()));
        json!({"projectId": project})
    } else {
        let limit = if path.ends_with("/preview") { MAX_DOCUMENT_BYTES + 4096 } else { 64 * 1024 };
        let Ok(bytes) = Limited::new(body, limit).collect().await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "排期备份请求过大");
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes.to_bytes()) else {
            return error(StatusCode::BAD_REQUEST, "排期备份请求必须是有效 JSON");
        };
        value
    };
    let reply = tokio::task::spawn_blocking(move || execute(&backend, &path, input)).await;
    match reply {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "排期备份操作未完成"),
    }
}

fn execute(backend: &Backend, path: &str, mut input: Value) -> Reply {
    let project_id = input["projectId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or_else(|| bad("缺少有效的发布工作区编号"))?
        .to_owned();
    let owner = ProjectAnchor::open(backend, &project_id)?;
    let current = || {
        if backend.closing.load(Ordering::Acquire) || !owner.current(backend, &project_id) {
            return Err("原发布工作区已变化或正在关闭，请重新选择项目".into());
        }
        Ok(())
    };
    current().map_err(conflict)?;
    let target = Target::open(&owner, &backend.engine.app_data, &project_id).map_err(conflict)?;
    match path {
        "/api/zhifa/backups/export" => {
            let snapshot = target.export().map_err(conflict)?;
            current().map_err(conflict)?;
            Ok(snapshot)
        }
        "/api/zhifa/backups/preview" => {
            let payload = if input.get("backup").is_some() { input["backup"].take() } else { input };
            let backup = Backup::parse(payload).map_err(bad)?;
            let report = target.inspect(&backup).map_err(bad)?;
            current().map_err(conflict)?;

            let mut previews = backend.zhifa_backups.inner.lock()
                .map_err(|_| conflict("排期备份预览状态不可用".into()))?;
            previews.retain(|_, plan| plan.created_at.elapsed() < PREVIEW_TTL);
            let expires_at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default()
                .saturating_add(PREVIEW_TTL).as_millis() as u64;
            let id = uuid::Uuid::new_v4().to_string();
            let view = report.view(&backup, &id, expires_at);
            if report.blockers.is_empty() {
                if previews.len() >= MAX_PREVIEWS {
                    return Err(conflict("恢复预览过多，请稍后重试".into()));
                }
                previews.insert(id, Staged {
                    project_id: project_id.clone(),
                    created_at: Instant::now(),
                    workspace_id: target.identity,
                    signature: report.signature,
                    backup,
                });
            }
            Ok(view)
        }
        "/api/zhifa/backups/restore" => {
            if input["confirm"] != true && input["confirmed"] != true || input["otherInstancesClosed"] != true {
                return Err(bad("请确认恢复内容并退出其他工作台版本"));
            }
            let id = input["previewId"].as_str().ok_or_else(|| bad("缺少备份预览编号"))?;
            let mut previews = backend.zhifa_backups.inner.lock()
                .map_err(|_| conflict("排期备份恢复状态不可用".into()))?;
            let staged = previews.get(id).filter(|staged| {
                staged.project_id == project_id
                    && staged.workspace_id == target.identity
                    && staged.created_at.elapsed() < PREVIEW_TTL
            }).ok_or_else(|| conflict("恢复预览已过期或不属于当前工作区，请重新预览".into()))?;
            let _import_gate = backend.publishing_import_jobs.hold_idle().map_err(conflict)?;
            let _worker = target.worker_lock().map_err(conflict)?;
            let _workspace = target.workspace_lock().map_err(conflict)?;
            let ready = || {
                current()?;
                target.current()?;
                legacy_writer_idle(backend)?;
                if backend.workspace.publishing_schedule()?["schedule"]["isMasterPublisher"] != false {
                    return Err("请先关闭发布主机，再重新恢复项目备份".into());
                }
                Ok(())
            };
            ready().map_err(conflict)?;
            let report = target.inspect(&staged.backup).map_err(conflict)?;
            if report.signature != staged.signature || !report.blockers.is_empty() {
                return Err(conflict("项目文件或共享发布状态已变化，请重新预览".into()));
            }
            let _ = previews.remove(id);
            target.apply(report, ready).map_err(conflict)
        }
        _ => Err((StatusCode::NOT_FOUND, "未找到对应的排期备份接口".into())),
    }
}
