use super::super::{error, json_response, Backend, Body};
use super::publishing_root;
use base64::Engine as _;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_BACKUP_BYTES: usize = 32 * 1024 * 1024;
const PREVIEW_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub(crate) struct ZhifaBackupPreviews {
    inner: Mutex<HashMap<String, StagedRestore>>,
}

struct StagedRestore {
    project_id: String,
    created_at: Instant,
    files: BTreeMap<String, Vec<u8>>,
}

fn valid_relative_zhifa_path(rel: &str) -> bool {
    if rel.is_empty() || rel.len() > 512 || rel.contains('\\') || rel.contains('\0') {
        return false;
    }
    if !rel.starts_with(".zhifa/") {
        return false;
    }
    let path = Path::new(rel);
    if path.is_absolute() {
        return false;
    }
    path.components()
        .all(|c| matches!(c, Component::Normal(_)))
}

fn collect_zhifa_files(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>, total: &mut usize) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    let meta = fs::symlink_metadata(dir).map_err(|e| format!("无法读取发布目录：{e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("发布配置目录包含异常链接".into());
    }
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("无法遍历发布目录：{e}"))?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let p = entry.path();
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            collect_zhifa_files(root, &p, out, total)?;
        } else if ft.is_file() {
            let rel = p
                .strip_prefix(root)
                .map_err(|_| "文件路径计算失败".to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            if !valid_relative_zhifa_path(&rel) {
                continue;
            }
            let bytes = fs::read(&p).map_err(|e| format!("读取备份文件失败：{e}"))?;
            *total = total.saturating_add(bytes.len());
            if *total > MAX_BACKUP_BYTES {
                return Err("排期备份大小超过 32 MB 限制".into());
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            out.insert(rel, encoded);
        }
    }
    Ok(())
}

pub(crate) fn export_snapshot(root: &Path, project_id: &str) -> Result<Value, String> {
    let mut files = BTreeMap::new();
    let mut total = 0usize;
    collect_zhifa_files(root, &root.join(".zhifa"), &mut files, &mut total)?;
    Ok(json!({
        "format": "tuyan.zhifa.backup",
        "version": 1,
        "projectId": project_id,
        "exportedAt": time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default(),
        "fileCount": files.len(),
        "projectFiles": files,
    }))
}

pub(crate) fn parse_backup(input: &Value) -> Result<BTreeMap<String, Vec<u8>>, String> {
    if input["format"].as_str() != Some("tuyan.zhifa.backup") || input["version"].as_u64() != Some(1) {
        return Err("不是有效的排期备份文件（需要 tuyan.zhifa.backup v1 格式）".into());
    }
    let Some(map) = input["projectFiles"].as_object() else {
        return Err("备份文件缺少 projectFiles 内容".into());
    };
    let mut decoded = BTreeMap::new();
    let mut total = 0usize;
    for (rel, val) in map {
        if !valid_relative_zhifa_path(rel) {
            return Err(format!("备份包含不允许的路径：{rel}"));
        }
        let encoded = val.as_str().ok_or_else(|| "备份文件编码格式错误".to_string())?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| "备份文件 Base64 解码失败".to_string())?;
        total = total.saturating_add(bytes.len());
        if total > MAX_BACKUP_BYTES {
            return Err("备份文件过大，拒绝恢复".into());
        }
        decoded.insert(rel.clone(), bytes);
    }
    Ok(decoded)
}

pub(crate) fn apply_backup(root: &Path, files: &BTreeMap<String, Vec<u8>>) -> Result<usize, String> {
    let mut written = 0usize;
    for (rel, bytes) in files {
        if !valid_relative_zhifa_path(rel) {
            return Err(format!("非法恢复路径：{rel}"));
        }
        let target: PathBuf = root.join(rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建恢复目录：{e}"))?;
        }
        if target.exists() {
            if let Ok(meta) = fs::symlink_metadata(&target) {
                if meta.file_type().is_symlink() {
                    return Err("目标路径存在符号链接，已停止恢复".into());
                }
            }
        }
        let tmp = target.with_extension("restore.tmp");
        fs::write(&tmp, bytes).map_err(|e| format!("写入恢复文件失败：{e}"))?;
        fs::rename(&tmp, &target).map_err(|e| format!("替换恢复文件失败：{e}"))?;
        written += 1;
    }
    Ok(written)
}

pub(crate) fn route(method: &Method, path: &str) -> bool {
    matches!(
        (method, path),
        (&Method::GET, "/api/zhifa/backups/export")
            | (&Method::POST, "/api/zhifa/backups/preview")
            | (&Method::POST, "/api/zhifa/backups/restore")
    )
}

pub(crate) async fn handle(
    backend: Arc<Backend>,
    method: Method,
    path: String,
    query: Option<String>,
    body: Incoming,
) -> Response<Body> {
    match (method, path.as_str()) {
        (Method::GET, "/api/zhifa/backups/export") => {
            let project_id = query
                .and_then(|q| tauri::Url::parse(&format!("http://127.0.0.1/?{q}")).ok())
                .and_then(|u| {
                    u.query_pairs()
                        .find(|(k, _)| k == "projectId")
                        .map(|(_, v)| v.into_owned())
                })
                .unwrap_or_default();
            if project_id.is_empty() {
                return error(StatusCode::BAD_REQUEST, "缺少发布工作区编号 projectId");
            }
            let result = tokio::task::spawn_blocking(move || {
                let root = publishing_root(&backend, &project_id)?;
                export_snapshot(&root, &project_id).map_err(|msg| (StatusCode::BAD_REQUEST, msg))
            })
            .await;
            match result {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err((code, msg))) => error(code, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "导出排期备份失败"),
            }
        }
        (Method::POST, "/api/zhifa/backups/preview") => {
            let bytes = match Limited::new(body, MAX_BACKUP_BYTES).collect().await {
                Ok(b) => b.to_bytes(),
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "备份文件过大"),
            };
            let input: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(_) => return error(StatusCode::BAD_REQUEST, "备份内容必须是有效 JSON"),
            };
            let project_id = input["projectId"].as_str().unwrap_or("").to_string();
            let backup_payload = if input.get("backup").is_some() {
                input["backup"].clone()
            } else {
                input.clone()
            };
            let result = tokio::task::spawn_blocking(move || {
                let _root = publishing_root(&backend, &project_id)?;
                let files = parse_backup(&backup_payload).map_err(|msg| (StatusCode::BAD_REQUEST, msg))?;
                let drafts = files.keys().filter(|k| k.starts_with(".zhifa/drafts/")).count();
                let plans = files.keys().filter(|k| k.starts_with(".zhifa/plans/")).count();
                let preview_id = uuid::Uuid::new_v4().to_string();
                let file_count = files.len();
                let mut guard = backend
                    .zhifa_backups
                    .inner
                    .lock()
                    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "备份预览状态不可用".into()))?;
                guard.retain(|_, v| v.created_at.elapsed() < PREVIEW_TTL);
                guard.insert(
                    preview_id.clone(),
                    StagedRestore {
                        project_id: project_id.clone(),
                        created_at: Instant::now(),
                        files,
                    },
                );
                Ok::<_, (StatusCode, String)>(json!({
                    "previewId": preview_id,
                    "files": file_count,
                    "drafts": drafts,
                    "plans": plans,
                    "warnings": if file_count == 0 {
                        vec!["备份文件中没有可恢复的排期或草稿记录"]
                    } else {
                        vec!["恢复将覆盖同名草稿与排期配置文件，建议先导出当前备份"]
                    }
                }))
            })
            .await;
            match result {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err((code, msg))) => error(code, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "预览排期备份失败"),
            }
        }
        (Method::POST, "/api/zhifa/backups/restore") => {
            let bytes = match Limited::new(body, 64 * 1024).collect().await {
                Ok(b) => b.to_bytes(),
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "请求体过大"),
            };
            let input: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(_) => return error(StatusCode::BAD_REQUEST, "请求体必须是有效 JSON"),
            };
            let project_id = input["projectId"].as_str().unwrap_or("").to_string();
            let preview_id = input["previewId"].as_str().unwrap_or("").to_string();
            let confirmed = input["confirmed"].as_bool().unwrap_or(false);
            if !confirmed {
                return error(StatusCode::BAD_REQUEST, "请勾选确认后再恢复排期备份");
            }
            let result = tokio::task::spawn_blocking(move || {
                let root = publishing_root(&backend, &project_id)?;
                let staged = {
                    let mut guard = backend
                        .zhifa_backups
                        .inner
                        .lock()
                        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "备份恢复状态不可用".into()))?;
                    guard.remove(&preview_id)
                }
                .ok_or_else(|| (StatusCode::NOT_FOUND, "预览记录已过期或不存在，请重新选择备份文件".into()))?;
                if staged.project_id != project_id || staged.created_at.elapsed() >= PREVIEW_TTL {
                    return Err((StatusCode::CONFLICT, "预览与当前发布工作区不匹配或已过期".into()));
                }
                let restored = apply_backup(&root, &staged.files)
                    .map_err(|msg| (StatusCode::INTERNAL_SERVER_ERROR, msg))?;
                Ok::<_, (StatusCode, String)>(json!({
                    "ok": true,
                    "restoredFiles": restored,
                }))
            })
            .await;
            match result {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err((code, msg))) => error(code, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "恢复排期备份失败"),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "未找到对应的排期备份接口"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_parse_and_apply_roundtrip_and_rejects_traversal() {
        let src = tempfile::tempdir().unwrap();
        let zhifa = src.path().join(".zhifa/drafts");
        fs::create_dir_all(&zhifa).unwrap();
        fs::write(zhifa.join("draft-1.json"), r#"{"title":"测试草稿"}"#).unwrap();

        let snap = export_snapshot(src.path(), "proj-1").unwrap();
        assert_eq!(snap["format"], "tuyan.zhifa.backup");
        assert_eq!(snap["fileCount"], 1);

        let files = parse_backup(&snap).unwrap();
        assert_eq!(files.len(), 1);

        let dst = tempfile::tempdir().unwrap();
        let count = apply_backup(dst.path(), &files).unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            fs::read_to_string(dst.path().join(".zhifa/drafts/draft-1.json")).unwrap(),
            r#"{"title":"测试草稿"}"#
        );

        let bad = json!({
            "format": "tuyan.zhifa.backup",
            "version": 1,
            "projectFiles": { "../escape.json": "e30=" }
        });
        assert!(parse_backup(&bad).is_err());
    }
}
