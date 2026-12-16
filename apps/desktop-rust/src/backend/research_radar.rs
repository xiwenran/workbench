use super::{error, json_response, state_json, Backend, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, TryLockError},
};

const RADAR_REL_DIR: &str = "Documents/内容工作台/业务资料/选题监控";
const SYNC_SCRIPT_REL: &str = "teacher/tools/yizhuan_radar_sync.py";
const LAUNCHD_PLIST_REL: &str = "Library/LaunchAgents/com.xili.yizhuan-radar-sync.plist";
const MAX_JSON_BYTES: u64 = 16 * 1024 * 1024;

pub(super) enum Action {
    View,
    Refresh,
}

pub(super) fn route(method: &Method, path: &str) -> Option<Action> {
    match (method, path) {
        (&Method::GET, "/api/research/radar-dashboard") => Some(Action::View),
        (&Method::POST, "/api/research/radar-dashboard/refresh") => Some(Action::Refresh),
        _ => None,
    }
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    if matches!(action, Action::View) {
        return state_json(backend, |backend| {
            let refreshing = match backend.radar_refresh.try_lock() {
                Ok(_) => false,
                Err(TryLockError::WouldBlock) => true,
                Err(TryLockError::Poisoned(_)) => return Err("选题监控刷新状态暂时不可用".into()),
            };
            read_snapshot(&backend.engine.home, refreshing).map_err(Into::into)
        })
        .await;
    }

    let bytes = match Limited::new(body, 4 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "刷新参数超出大小限制"),
    };
    if !bytes.is_empty() {
        let input: Value = match serde_json::from_slice(&bytes) {
            Ok(input) => input,
            Err(_) => return error(StatusCode::BAD_REQUEST, "刷新参数无效"),
        };
        if !input.as_object().is_some_and(serde_json::Map::is_empty) {
            return error(StatusCode::BAD_REQUEST, "刷新参数无效");
        }
    }

    match tokio::task::spawn_blocking(move || {
        let _guard = backend
            .radar_refresh
            .try_lock()
            .map_err(|_| (StatusCode::CONFLICT, "选题监控正在刷新，请稍候查看".to_string()))?;
        run_refresh(&backend.engine.home)
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "选题监控刷新任务异常中止"),
    }
}

fn radar_dir(home: &Path) -> PathBuf {
    home.join(RADAR_REL_DIR)
}

fn sync_script_path(home: &Path) -> PathBuf {
    home.join(SYNC_SCRIPT_REL)
}

fn schedule_info(home: &Path) -> Value {
    let plist = home.join(LAUNCHD_PLIST_REL);
    let Ok(content) = fs::read_to_string(&plist) else {
        return json!({ "configured": false, "label": "未配置定时采集" });
    };
    let hour = extract_plist_int(&content, "Hour");
    let minute = extract_plist_int(&content, "Minute");
    let label = match (hour, minute) {
        (Some(h), Some(m)) => format!("每日 {:02}:{:02} 自动", h, m),
        _ => "每日定时自动".to_string(),
    };
    json!({ "configured": true, "label": label })
}

fn extract_plist_int(content: &str, key: &str) -> Option<u32> {
    let tag = format!("<key>{key}</key>");
    let rest = content.split_once(&tag)?.1;
    let after_int = rest.split_once("<integer>")?.1;
    let raw = after_int.split_once("</integer>")?.0.trim();
    raw.parse::<u32>().ok()
}

fn read_json_file(path: &Path) -> Result<Option<Value>, String> {
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("无法访问 {}: {}", path.display(), err)),
    };
    if meta.len() > MAX_JSON_BYTES {
        return Err(format!("文件过大，超过读取限制：{}", path.display()));
    }
    let text = fs::read_to_string(path)
        .map_err(|err| format!("读取 {} 失败：{}", path.display(), err))?;
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|err| format!("解析 {} 失败：{}", path.display(), err))?;
    Ok(Some(parsed))
}

pub(crate) fn read_snapshot(home: &Path, refreshing: bool) -> Result<Value, String> {
    let dir = radar_dir(home);
    let dashboard_path = dir.join("aggregated-dashboard.json");
    let run_state_path = dir.join("state/run-state.json");
    let hot_topics_path = dir.join("douyin-hot-topics.json");
    let script_available = sync_script_path(home).is_file();
    let schedule = schedule_info(home);

    let dashboard = read_json_file(&dashboard_path)?;
    let run_state = read_json_file(&run_state_path)?;
    let hot_topics = read_json_file(&hot_topics_path)?;

    Ok(json!({
        "available": dashboard.is_some(),
        "refreshing": refreshing,
        "dataDir": dir.display().to_string(),
        "scriptAvailable": script_available,
        "schedule": schedule,
        "dashboard": dashboard,
        "runState": run_state,
        "hotTopics": hot_topics,
    }))
}

fn resolve_python() -> &'static str {
    const PY313: &str = "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3";
    if Path::new(PY313).is_file() {
        PY313
    } else {
        "python3"
    }
}

fn build_exec_path(home: &Path) -> String {
    let mut parts = vec![
        home.join(".local/bin").display().to_string(),
        "/opt/homebrew/bin".to_string(),
        "/Library/Frameworks/Python.framework/Versions/3.13/bin".to_string(),
        "/usr/local/bin".to_string(),
        "/usr/bin".to_string(),
        "/bin".to_string(),
    ];
    if let Ok(existing) = std::env::var("PATH") {
        for segment in existing.split(':').filter(|s| !s.is_empty()) {
            if !parts.iter().any(|p| p == segment) {
                parts.push(segment.to_string());
            }
        }
    }
    parts.join(":")
}

fn run_refresh(home: &Path) -> Result<Value, (StatusCode, String)> {
    let script = sync_script_path(home);
    if !script.is_file() {
        return Err((
            StatusCode::PRECONDITION_FAILED,
            format!("未找到易撰选题同步脚本：{}", script.display()),
        ));
    }

    let before_run_at = read_json_file(&radar_dir(home).join("state/run-state.json"))
        .ok()
        .flatten()
        .and_then(|v| v.get("last_run_at").and_then(Value::as_str).map(str::to_owned));

    let output = Command::new(resolve_python())
        .arg(&script)
        .args(["fetch", "--trigger", "user_initiated"])
        .env("HOME", home)
        .env("PATH", build_exec_path(home))
        .env("PYTHONUTF8", "1")
        .output()
        .map_err(|err| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("启动选题采集脚本失败：{err}"),
            )
        })?;

    let snapshot = read_snapshot(home, false)
        .map_err(|err| (StatusCode::INTERNAL_SERVER_ERROR, err))?;

    if output.status.success() {
        return Ok(snapshot);
    }

    let after_run_at = snapshot
        .pointer("/runState/last_run_at")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if after_run_at.is_some() && after_run_at != before_run_at {
        // 本轮已真实落盘（例如部分关键词瞬断失败但其余平台已更新），返回最新快照让前端展示真实异常明细
        return Ok(snapshot);
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("退出码 {:?}", output.status.code())
    };
    Err((
        StatusCode::BAD_GATEWAY,
        format!("选题采集未完成：{detail}"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn routes_match_only_radar_dashboard_endpoints() {
        assert!(matches!(
            route(&Method::GET, "/api/research/radar-dashboard"),
            Some(Action::View)
        ));
        assert!(matches!(
            route(&Method::POST, "/api/research/radar-dashboard/refresh"),
            Some(Action::Refresh)
        ));
        assert!(route(&Method::POST, "/api/research/radar-dashboard").is_none());
        assert!(route(&Method::GET, "/api/research/topics").is_none());
    }

    #[test]
    fn read_snapshot_reports_unavailable_honestly_when_missing() {
        let dir = tempdir().unwrap();
        let snap = read_snapshot(dir.path(), false).unwrap();
        assert_eq!(snap["available"], false);
        assert_eq!(snap["refreshing"], false);
        assert_eq!(snap["scriptAvailable"], false);
        assert_eq!(snap["schedule"]["configured"], false);
        assert!(snap["dashboard"].is_null());
    }

    #[test]
    fn read_snapshot_loads_dashboard_run_state_hot_topics_and_schedule() {
        let dir = tempdir().unwrap();
        let radar = radar_dir(dir.path());
        fs::create_dir_all(radar.join("state")).unwrap();
        fs::create_dir_all(dir.path().join("Library/LaunchAgents")).unwrap();
        fs::create_dir_all(dir.path().join("teacher/tools")).unwrap();
        fs::write(sync_script_path(dir.path()), "#!/usr/bin/env python3\n").unwrap();
        fs::write(
            dir.path().join(LAUNCHD_PLIST_REL),
            "<dict><key>Hour</key><integer>8</integer><key>Minute</key><integer>30</integer></dict>",
        )
        .unwrap();
        fs::write(
            radar.join("aggregated-dashboard.json"),
            r#"{"schemaVersion":1,"updatedAt":"2026-12-16 16:30","tracks":{"teacher":{"label":"教师资料"}}}"#,
        )
        .unwrap();
        fs::write(
            radar.join("state/run-state.json"),
            r#"{"status":"failed","errors":["wechat[teacher:测试词]: fetch failed"]}"#,
        )
        .unwrap();
        fs::write(
            radar.join("douyin-hot-topics.json"),
            r#"{"total":1,"items":[{"rank":1,"title":"测试热榜","hot":1000}]}"#,
        )
        .unwrap();

        let snap = read_snapshot(dir.path(), true).unwrap();
        assert_eq!(snap["available"], true);
        assert_eq!(snap["refreshing"], true);
        assert_eq!(snap["scriptAvailable"], true);
        assert_eq!(snap["schedule"]["configured"], true);
        assert_eq!(snap["schedule"]["label"], "每日 08:30 自动");
        assert_eq!(snap["dashboard"]["updatedAt"], "2026-12-16 16:30");
        assert_eq!(snap["runState"]["status"], "failed");
        assert_eq!(snap["hotTopics"]["total"], 1);
    }

    #[test]
    fn read_snapshot_errors_on_corrupted_json() {
        let dir = tempdir().unwrap();
        let radar = radar_dir(dir.path());
        fs::create_dir_all(&radar).unwrap();
        fs::write(radar.join("aggregated-dashboard.json"), "{not-json").unwrap();
        let err = read_snapshot(dir.path(), false).unwrap_err();
        assert!(err.contains("解析"));
    }
}
