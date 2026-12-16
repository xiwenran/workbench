use super::{error, json_response, state_json, Backend, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, TryLockError},
};

const RADAR_REL_DIR: &str = "Documents/内容工作台/业务资料/选题监控";
const BUNDLED_SYNC_SCRIPT_REL: &str = "agent-skills/topic-radar/scripts/yizhuan_radar_sync.py";
const LEGACY_SYNC_SCRIPT_REL: &str = "teacher/tools/yizhuan_radar_sync.py";
const LAUNCHD_PLIST_REL: &str = "Library/LaunchAgents/com.xili.yizhuan-radar-sync.plist";
const MAX_JSON_BYTES: u64 = 16 * 1024 * 1024;
const MAX_WORKS_LIMIT: usize = 200;

#[derive(Debug, Default, Clone)]
pub(super) struct WorksQuery {
    pub track: Option<String>,
    pub topic: Option<String>,
    pub platform: Option<String>,
    pub q: Option<String>,
    pub sort: String,
    pub limit: usize,
    pub offset: usize,
}

pub(super) enum Action {
    View,
    Refresh,
    Works(WorksQuery),
}

pub(super) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    let path = uri.path();
    match (method, path) {
        (&Method::GET, "/api/research/radar-dashboard") => Some(Action::View),
        (&Method::POST, "/api/research/radar-dashboard/refresh") => Some(Action::Refresh),
        (&Method::GET, "/api/research/radar-works") => Some(Action::Works(parse_works_query(uri))),
        _ => None,
    }
}

fn parse_works_query(uri: &Uri) -> WorksQuery {
    let mut query = WorksQuery {
        sort: "interaction".to_string(),
        limit: 60,
        ..WorksQuery::default()
    };
    let Ok(parsed) = url::Url::parse(&format!("http://localhost{uri}")) else {
        return query;
    };
    for (k, v) in parsed.query_pairs() {
        let val = v.trim();
        match k.as_ref() {
            "track" if !val.is_empty() && val != "all" => query.track = Some(val.to_string()),
            "topic" if !val.is_empty() && val != "all" => query.topic = Some(val.to_string()),
            "platform" if !val.is_empty() && val != "all" => query.platform = Some(val.to_string()),
            "q" if !val.is_empty() => query.q = Some(val.to_string()),
            "sort" if matches!(val, "interaction" | "date") => query.sort = val.to_string(),
            "limit" => {
                if let Ok(n) = val.parse::<usize>() {
                    query.limit = n.clamp(1, MAX_WORKS_LIMIT);
                }
            }
            "offset" => {
                if let Ok(n) = val.parse::<usize>() {
                    query.offset = n;
                }
            }
            _ => {}
        }
    }
    query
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
            let resources = backend.engine.runtime.resources();
            let dir = resolve_radar_dir(&backend.workspace, &backend.engine.home);
            read_snapshot_at(&dir, Some(resources), &backend.engine.home, refreshing).map_err(Into::into)
        })
        .await;
    }
    if let Action::Works(query) = action {
        return state_json(backend, move |backend| {
            let dir = resolve_radar_dir(&backend.workspace, &backend.engine.home);
            read_works_page_at(&dir, &query).map_err(Into::into)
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
        let resources = backend.engine.runtime.resources().to_path_buf();
        let dir = resolve_radar_dir(&backend.workspace, &backend.engine.home);
        run_refresh(&dir, Some(&resources), &backend.engine.home)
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

pub(super) fn resolve_radar_dir(workspace: &crate::workspace::Workspace, home: &Path) -> PathBuf {
    let default_dir = radar_dir(home);
    if let Ok(settings) = workspace.public_settings_view() {
        if let Some(root) = settings.get("projectRoot").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            let candidate = PathBuf::from(root).join("业务资料/选题监控");
            if candidate.join("aggregated-dashboard.json").is_file()
                || candidate.join("tracks.json").is_file()
                || !default_dir.exists()
            {
                return candidate;
            }
        }
    }
    default_dir
}

#[cfg(test)]
fn sync_script_path(home: &Path) -> PathBuf {
    resolve_sync_script(None, home)
}

pub(super) fn resolve_sync_script(resources: Option<&Path>, home: &Path) -> PathBuf {
    if let Some(res) = resources {
        let bundled = res.join(BUNDLED_SYNC_SCRIPT_REL);
        if bundled.is_file() {
            return bundled;
        }
    }
    home.join(LEGACY_SYNC_SCRIPT_REL)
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

#[cfg(test)]
pub(crate) fn read_snapshot(home: &Path, refreshing: bool) -> Result<Value, String> {
    read_snapshot_at(&radar_dir(home), None, home, refreshing)
}

fn read_snapshot_at(dir: &Path, resources: Option<&Path>, home: &Path, refreshing: bool) -> Result<Value, String> {
    let dashboard_path = dir.join("aggregated-dashboard.json");
    let run_state_path = dir.join("state/run-state.json");
    let hot_topics_path = dir.join("douyin-hot-topics.json");
    let script_available = resolve_sync_script(resources, home).is_file();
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

fn run_refresh(dir: &Path, resources: Option<&Path>, home: &Path) -> Result<Value, (StatusCode, String)> {
    let script = resolve_sync_script(resources, home);
    if !script.is_file() {
        return Err((
            StatusCode::PRECONDITION_FAILED,
            format!("未找到易撰选题同步脚本：{}", script.display()),
        ));
    }

    let before_run_at = read_json_file(&dir.join("state/run-state.json"))
        .ok()
        .flatten()
        .and_then(|v| v.get("last_run_at").and_then(Value::as_str).map(str::to_owned));

    let output = Command::new(resolve_python())
        .arg(&script)
        .args(["fetch", "--trigger", "user_initiated", "--data-dir"])
        .arg(dir)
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

    let snapshot = read_snapshot_at(dir, resources, home, false)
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

fn interaction_score(metrics: &Value) -> i64 {
    let likes = metrics["likes"].as_i64().unwrap_or(0);
    let favs = metrics["favorites"].as_i64().unwrap_or(0);
    let comments = metrics["comments"].as_i64().unwrap_or(0);
    let shares = metrics["shares"].as_i64().unwrap_or(0);
    let views = metrics["views"].as_i64().unwrap_or(0);
    let score = likes + favs * 2 + comments * 3 + shares * 2;
    if score == 0 && views > 0 {
        views
    } else {
        score
    }
}

fn normalized_date_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() == 10 && trimmed.chars().all(|c| c.is_ascii_digit()) {
        if let Ok(sec) = trimmed.parse::<i64>() {
            if let Ok(dt) = time::OffsetDateTime::from_unix_timestamp(sec) {
                return format!("{:04}-{:02}-{:02}", dt.year(), u8::from(dt.month()), dt.day());
            }
        }
    }
    trimmed.chars().take(19).collect()
}

#[cfg(test)]
pub(crate) fn read_works_page(home: &Path, query: &WorksQuery) -> Result<Value, String> {
    read_works_page_at(&radar_dir(home), query)
}

fn read_works_page_at(dir: &Path, query: &WorksQuery) -> Result<Value, String> {
    let works_path = dir.join("raw/works.jsonl");
    let tracks_cfg = read_json_file(&dir.join("tracks.json")).ok().flatten();

    let exclude_authors: Vec<String> = tracks_cfg
        .as_ref()
        .and_then(|v| v.pointer("/noise_filters/exclude_authors"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let exclude_title_kws: Vec<String> = tracks_cfg
        .as_ref()
        .and_then(|v| v.pointer("/noise_filters/exclude_title_keywords"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_lowercase()))
                .collect()
        })
        .unwrap_or_default();

    let required_platforms: Option<Vec<String>> = query.track.as_ref().and_then(|tid| {
        tracks_cfg
            .as_ref()?
            .pointer(&format!("/tracks/{tid}/required_platforms"))?
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_owned))
                    .collect()
            })
    });

    if !works_path.is_file() {
        return Ok(json!({
            "total": 0,
            "offset": query.offset,
            "limit": query.limit,
            "hasMore": false,
            "items": []
        }));
    }

    let file = fs::File::open(&works_path)
        .map_err(|err| format!("读取 {} 失败：{err}", works_path.display()))?;
    let mut latest_by_uid: HashMap<String, Value> = HashMap::new();
    for line in BufReader::new(file).lines() {
        let Ok(raw) = line else { continue };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(item) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(uid) = item["work_uid"].as_str() {
            latest_by_uid.insert(uid.to_string(), item);
        }
    }

    let q_lower = query.q.as_ref().map(|s| s.to_lowercase());
    let mut matched: Vec<(i64, String, Value)> = Vec::new();
    for item in latest_by_uid.into_values() {
        let author = item["author"].as_str().unwrap_or("").trim();
        let title = item["title"].as_str().unwrap_or("").trim();
        if !author.is_empty() && exclude_authors.iter().any(|a| author.contains(a.as_str())) {
            continue;
        }
        let title_lower = title.to_lowercase();
        if !title.is_empty() && exclude_title_kws.iter().any(|kw| title_lower.contains(kw)) {
            continue;
        }
        if let Some(ref tid) = query.track {
            let in_track = item["tracks"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|t| t.as_str() == Some(tid.as_str())));
            if !in_track {
                continue;
            }
        }
        let plat = item["platform"].as_str().unwrap_or("");
        if let Some(ref req) = required_platforms {
            if !req.iter().any(|p| p == plat) {
                continue;
            }
        }
        if let Some(ref pfilter) = query.platform {
            if plat != pfilter.as_str() {
                continue;
            }
        }
        let topic_key = item["keyword"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                item["tags"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("关注动态");
        if let Some(ref tfilter) = query.topic {
            let matches_tag = item["tags"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|t| t.as_str() == Some(tfilter.as_str())));
            if topic_key != tfilter.as_str() && !matches_tag {
                continue;
            }
        }
        if let Some(ref ql) = q_lower {
            if !title_lower.contains(ql)
                && !author.to_lowercase().contains(ql)
                && !topic_key.to_lowercase().contains(ql)
            {
                continue;
            }
        }
        let metrics = item.get("metrics").cloned().unwrap_or_else(|| json!({}));
        let score = interaction_score(&metrics);
        let pub_raw = item["published_at"].as_str().unwrap_or("");
        let date_key = normalized_date_key(pub_raw);
        let entry = json!({
            "work_uid": item["work_uid"],
            "title": title,
            "author": author,
            "platform": plat,
            "topic": topic_key,
            "publishedAt": pub_raw,
            "url": item["url"],
            "interaction": score,
            "metrics": metrics,
        });
        matched.push((score, date_key, entry));
    }

    if query.sort == "date" {
        matched.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    } else {
        matched.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    }

    let total = matched.len();
    let end = (query.offset + query.limit).min(total);
    let items: Vec<Value> = if query.offset < total {
        matched[query.offset..end]
            .iter()
            .map(|(_, _, v)| v.clone())
            .collect()
    } else {
        Vec::new()
    };

    Ok(json!({
        "total": total,
        "offset": query.offset,
        "limit": query.limit,
        "hasMore": end < total,
        "items": items
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn routes_match_only_radar_dashboard_endpoints() {
        let u1: Uri = "/api/research/radar-dashboard".parse().unwrap();
        let u2: Uri = "/api/research/radar-dashboard/refresh".parse().unwrap();
        let u3: Uri = "/api/research/radar-works?track=teacher&topic=%E5%85%B3%E6%B3%A8%E5%8A%A8%E6%80%81&limit=20".parse().unwrap();
        let u4: Uri = "/api/research/topics".parse().unwrap();
        assert!(matches!(route(&Method::GET, &u1), Some(Action::View)));
        assert!(matches!(route(&Method::POST, &u2), Some(Action::Refresh)));
        assert!(matches!(route(&Method::GET, &u3), Some(Action::Works(_))));
        assert!(route(&Method::POST, &u1).is_none());
        assert!(route(&Method::GET, &u4).is_none());
    }

    #[test]
    fn read_works_page_filters_noise_sorts_and_paginates() {
        let dir = tempdir().unwrap();
        let radar = radar_dir(dir.path());
        fs::create_dir_all(radar.join("raw")).unwrap();
        fs::write(
            radar.join("tracks.json"),
            r#"{"noise_filters":{"exclude_authors":["人民日报"],"exclude_title_keywords":["广告"]},"tracks":{"teacher":{"required_platforms":["douyin","wechat"]}}}"#,
        )
        .unwrap();
        let lines = [
            r#"{"work_uid":"d:1","platform":"douyin","tracks":["teacher"],"keyword":"关注动态","title":"高互动课件","author":"老师A","url":"https://www.douyin.com/video/1","published_at":"2026-12-10","metrics":{"likes":100,"favorites":20,"comments":10,"shares":5}}"#,
            r#"{"work_uid":"d:2","platform":"douyin","tracks":["teacher"],"keyword":"关注动态","title":"低互动最新课件","author":"老师B","url":"https://www.douyin.com/video/2","published_at":"2026-12-15","metrics":{"likes":10,"favorites":0,"comments":0,"shares":0}}"#,
            r#"{"work_uid":"d:3","platform":"douyin","tracks":["teacher"],"keyword":"关注动态","title":"噪声一条","author":"人民日报","url":"https://www.douyin.com/video/3","published_at":"2026-12-16","metrics":{"likes":9999}}"#,
        ]
        .join("\n");
        fs::write(radar.join("raw/works.jsonl"), lines).unwrap();

        let q = WorksQuery {
            track: Some("teacher".into()),
            topic: Some("关注动态".into()),
            sort: "interaction".into(),
            limit: 1,
            offset: 0,
            ..WorksQuery::default()
        };
        let page = read_works_page(dir.path(), &q).unwrap();
        assert_eq!(page["total"], 2);
        assert_eq!(page["hasMore"], true);
        assert_eq!(page["items"][0]["title"], "高互动课件");

        let q_date = WorksQuery { sort: "date".into(), limit: 10, ..q };
        let by_date = read_works_page(dir.path(), &q_date).unwrap();
        assert_eq!(by_date["items"][0]["title"], "低互动最新课件");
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
