use super::{error, json_response, state_json, Backend, Body};
use crate::fs_util::atomic_write_file;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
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
const MAX_IMPORT_BYTES: usize = 20 * 1024 * 1024;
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
    Import,
    Works(WorksQuery),
}

pub(super) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    let path = uri.path();
    match (method, path) {
        (&Method::GET, "/api/research/radar-dashboard") => Some(Action::View),
        (&Method::POST, "/api/research/radar-dashboard/refresh") => Some(Action::Refresh),
        (&Method::POST, "/api/research/radar/import") => Some(Action::Import),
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
            "track" | "themeGroup" if !val.is_empty() && val != "all" => {
                query.track = Some(val.to_string())
            }
            "topic" | "keyword" if !val.is_empty() && val != "all" => {
                query.topic = Some(val.to_string())
            }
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
                Err(TryLockError::Poisoned(_)) => return Err("选题参考刷新状态暂时不可用".into()),
            };
            let dir = resolve_radar_dir(&backend.workspace, &backend.engine.home);
            read_snapshot_at(
                &dir,
                Some(&backend.engine.app_data),
                Some(&backend.engine.resources_dir),
                &backend.engine.home,
                refreshing,
            )
            .map_err(Into::into)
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
    if matches!(action, Action::Import) {
        let bytes = match Limited::new(body, MAX_IMPORT_BYTES).collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "导入文件超过 20 MiB 上限"),
        };
        if bytes.is_empty() {
            return error(StatusCode::BAD_REQUEST, "导入内容为空，请提供有效的 JSON 或 CSV 数据");
        }
        return match tokio::task::spawn_blocking(move || {
            let _guard = backend.radar_refresh.try_lock().map_err(|_| {
                (
                    StatusCode::CONFLICT,
                    "选题参考正在更新，请稍后再执行导入".to_string(),
                )
            })?;
            let dir = resolve_radar_dir(&backend.workspace, &backend.engine.home);
            let mut summary =
                import_snapshot_bytes(&dir, &bytes).map_err(|msg| (StatusCode::BAD_REQUEST, msg))?;
            if let Ok(snapshot) = read_snapshot_at(
                &dir,
                Some(&backend.engine.app_data),
                Some(&backend.engine.resources_dir),
                &backend.engine.home,
                false,
            ) {
                summary["snapshot"] = snapshot;
            }
            Ok(summary)
        })
        .await
        {
            Ok(Ok(summary)) => json_response(StatusCode::OK, summary),
            Ok(Err((status, msg))) => error(status, &msg),
            Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "选题快照导入未完成"),
        };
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
        let _guard = backend.radar_refresh.try_lock().map_err(|_| {
            (
                StatusCode::CONFLICT,
                "选题参考正在刷新，请稍候查看".to_string(),
            )
        })?;
        let app_data = backend.engine.app_data.clone();
        let resources = backend.engine.resources_dir.clone();
        let dir = resolve_radar_dir(&backend.workspace, &backend.engine.home);
        run_refresh(&dir, Some(&app_data), Some(&resources), &backend.engine.home)
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "选题参考刷新任务异常中止"),
    }
}

fn radar_dir(home: &Path) -> PathBuf {
    home.join(RADAR_REL_DIR)
}

pub(super) fn resolve_radar_dir(workspace: &crate::workspace::Workspace, home: &Path) -> PathBuf {
    let default_dir = radar_dir(home);
    if let Ok(settings) = workspace.public_settings_view() {
        if let Some(root) = settings
            .get("projectRoot")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let candidate = PathBuf::from(root).join("业务资料/选题监控");
            if candidate.join("aggregated-dashboard.json").is_file()
                || candidate.join("themes.json").is_file()
                || candidate.join("tracks.json").is_file()
                || !default_dir.exists()
            {
                return candidate;
            }
        }
    }
    default_dir
}

fn read_themes_config(dir: &Path) -> Option<Value> {
    read_json_file(&dir.join("themes.json"))
        .ok()
        .flatten()
        .or_else(|| read_json_file(&dir.join("tracks.json")).ok().flatten())
}

pub(super) fn resolve_sync_script(
    app_data: Option<&Path>,
    resources: Option<&Path>,
    home: &Path,
) -> PathBuf {
    if let Some(app) = app_data {
        let overlay = app.join("updates/active").join(BUNDLED_SYNC_SCRIPT_REL);
        if overlay.is_file() {
            return overlay;
        }
    }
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
#[allow(dead_code)]
pub(crate) fn read_snapshot(home: &Path, refreshing: bool) -> Result<Value, String> {
    read_snapshot_at(&radar_dir(home), None, None, home, refreshing)
}

fn read_snapshot_at(
    dir: &Path,
    app_data: Option<&Path>,
    resources: Option<&Path>,
    home: &Path,
    refreshing: bool,
) -> Result<Value, String> {
    let dashboard_path = dir.join("aggregated-dashboard.json");
    let run_state_path = dir.join("state/run-state.json");
    let hot_topics_path = dir.join("douyin-hot-topics.json");
    let script_available = resolve_sync_script(app_data, resources, home).is_file();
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

fn validate_optional_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > 4096 || trimmed.chars().any(char::is_control) {
        return Err("作品链接格式无效".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "作品链接须为有效的 HTTP 或 HTTPS 地址")?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return Err("作品链接仅支持 http:// 或 https:// 协议".into());
    }
    Ok(parsed.to_string())
}

fn normalize_imported_item(
    raw: &Value,
    index: usize,
    default_theme_group: Option<&str>,
    default_platform: Option<&str>,
) -> Result<Value, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| format!("第 {} 条记录不是有效的 JSON 对象", index + 1))?;
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("第 {} 条记录缺少标题（title）", index + 1))?;
    let theme_group = obj
        .get("themeGroup")
        .or_else(|| obj.get("theme_group"))
        .or_else(|| obj.get("track"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_theme_group)
        .unwrap_or("default");
    let keyword = obj
        .get("keyword")
        .or_else(|| obj.get("topic"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("手动导入");
    let platform = obj
        .get("platform")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_platform)
        .unwrap_or("local");
    let author = obj
        .get("author")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let url_raw = obj.get("url").and_then(Value::as_str).unwrap_or("");
    let url = validate_optional_http_url(url_raw)?;
    let published_at = obj
        .get("publishedAt")
        .or_else(|| obj.get("published_at"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let source = obj
        .get("source")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local_import");

    let metrics = if let Some(m) = obj.get("metrics").and_then(Value::as_object) {
        json!({
            "likes": m.get("likes").and_then(Value::as_i64).unwrap_or(0),
            "favorites": m.get("favorites").and_then(Value::as_i64).unwrap_or(0),
            "comments": m.get("comments").and_then(Value::as_i64).unwrap_or(0),
            "shares": m.get("shares").and_then(Value::as_i64).unwrap_or(0),
            "views": m.get("views").and_then(Value::as_i64).unwrap_or(0),
        })
    } else {
        json!({
            "likes": obj.get("likes").and_then(Value::as_i64).unwrap_or(0),
            "favorites": obj.get("favorites").and_then(Value::as_i64).unwrap_or(0),
            "comments": obj.get("comments").and_then(Value::as_i64).unwrap_or(0),
            "shares": obj.get("shares").and_then(Value::as_i64).unwrap_or(0),
            "views": obj.get("views").and_then(Value::as_i64).unwrap_or(0),
        })
    };

    let work_uid = obj
        .get("work_uid")
        .or_else(|| obj.get("workUid"))
        .or_else(|| obj.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update(platform.as_bytes());
            hasher.update(b"|");
            hasher.update(title.as_bytes());
            hasher.update(b"|");
            hasher.update(url.as_bytes());
            let hex = format!("{:x}", hasher.finalize());
            format!("import:{}:{}", platform, &hex[..16])
        });

    Ok(json!({
        "work_uid": work_uid,
        "themeGroup": theme_group,
        "tracks": [theme_group],
        "keyword": keyword,
        "platform": platform,
        "title": title,
        "author": author,
        "url": url,
        "metrics": metrics,
        "publishedAt": published_at,
        "published_at": published_at,
        "source": source,
    }))
}

fn parse_csv_line(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' if in_quotes => {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = false;
                }
            }
            '"' if !in_quotes && current.is_empty() => {
                in_quotes = true;
            }
            ',' if !in_quotes => {
                fields.push(current.trim().to_owned());
                current.clear();
            }
            other => current.push(other),
        }
    }
    fields.push(current.trim().to_owned());
    fields
}

fn parse_csv_items(csv_text: &str) -> Result<Vec<Value>, String> {
    let clean = csv_text.trim_start_matches('\u{feff}');
    let mut lines = clean
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let Some(header_line) = lines.next() else {
        return Err("CSV 内容为空".into());
    };
    let headers: Vec<String> = parse_csv_line(header_line)
        .into_iter()
        .map(|h| h.to_ascii_lowercase())
        .collect();
    if headers.is_empty() {
        return Err("CSV 表头无效".into());
    }

    let find_col = |names: &[&str]| -> Option<usize> {
        headers
            .iter()
            .position(|h| names.iter().any(|n| h == n))
    };
    let title_col = find_col(&["title", "标题", "作品标题"])
        .ok_or("CSV 缺少标题列（title 或 标题）")?;
    let group_col = find_col(&["themegroup", "theme_group", "track", "主题分组", "分组"]);
    let kw_col = find_col(&["keyword", "topic", "关键词", "主题"]);
    let platform_col = find_col(&["platform", "平台"]);
    let author_col = find_col(&["author", "作者", "账号"]);
    let url_col = find_col(&["url", "link", "链接"]);
    let pub_col = find_col(&["publishedat", "published_at", "发布时间", "日期"]);
    let likes_col = find_col(&["likes", "点赞", "点赞数"]);
    let favs_col = find_col(&["favorites", "收藏", "收藏数"]);
    let comments_col = find_col(&["comments", "评论", "评论数"]);
    let shares_col = find_col(&["shares", "转发", "分享"]);
    let views_col = find_col(&["views", "浏览", "播放"]);

    let parse_i64 = |row: &[String], idx: Option<usize>| -> i64 {
        idx.and_then(|i| row.get(i))
            .and_then(|s| s.replace(',', "").parse::<i64>().ok())
            .unwrap_or(0)
    };
    let get_str = |row: &[String], idx: Option<usize>| -> String {
        idx.and_then(|i| row.get(i)).cloned().unwrap_or_default()
    };

    let mut items = Vec::new();
    for line in lines {
        let row = parse_csv_line(line);
        let title = get_str(&row, Some(title_col));
        if title.is_empty() {
            continue;
        }
        items.push(json!({
            "themeGroup": get_str(&row, group_col),
            "keyword": get_str(&row, kw_col),
            "platform": get_str(&row, platform_col),
            "title": title,
            "author": get_str(&row, author_col),
            "url": get_str(&row, url_col),
            "publishedAt": get_str(&row, pub_col),
            "metrics": {
                "likes": parse_i64(&row, likes_col),
                "favorites": parse_i64(&row, favs_col),
                "comments": parse_i64(&row, comments_col),
                "shares": parse_i64(&row, shares_col),
                "views": parse_i64(&row, views_col),
            },
            "source": "csv_import",
        }));
    }
    if items.is_empty() {
        return Err("CSV 中没有可导入的有效数据行".into());
    }
    Ok(items)
}

fn extract_json_items(value: &Value) -> Result<Vec<Value>, String> {
    if let Some(arr) = value.as_array() {
        return Ok(arr.clone());
    }
    if let Some(arr) = value.get("items").and_then(Value::as_array) {
        return Ok(arr.clone());
    }
    if let Some(arr) = value.get("works").and_then(Value::as_array) {
        return Ok(arr.clone());
    }
    Err("JSON 导入格式须为作品数组或包含 items 字段的对象".into())
}

pub(crate) fn import_snapshot_bytes(dir: &Path, bytes: &[u8]) -> Result<Value, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "导入内容必须是 UTF-8 编码")?;
    let trimmed = text.trim();

    let mut default_theme_group: Option<String> = None;
    let mut default_platform: Option<String> = None;

    let raw_items: Vec<Value> = if trimmed.starts_with('{') || trimmed.starts_with('[') {
        let parsed: Value = serde_json::from_str(trimmed).map_err(|_| "导入的 JSON 格式无效")?;
        if let Some(arr) = parsed.as_array() {
            arr.clone()
        } else if let Some(obj) = parsed.as_object() {
            default_theme_group = obj
                .get("themeGroup")
                .or_else(|| obj.get("theme_group"))
                .or_else(|| obj.get("track"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            default_platform = obj
                .get("platform")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            if let Some(content) = obj.get("content").and_then(Value::as_str) {
                let format_hint = obj
                    .get("format")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase());
                let file_name = obj
                    .get("fileName")
                    .or_else(|| obj.get("filename"))
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .unwrap_or_default();
                let content_trimmed = content.trim();
                let is_csv = match format_hint.as_deref() {
                    Some("csv") => true,
                    Some("json") => false,
                    _ if file_name.ends_with(".csv") => true,
                    _ if file_name.ends_with(".json") => false,
                    _ => !(content_trimmed.starts_with('{') || content_trimmed.starts_with('[')),
                };
                if is_csv {
                    parse_csv_items(content_trimmed)?
                } else {
                    let inner: Value = serde_json::from_str(content_trimmed)
                        .map_err(|_| "导入文件中的 JSON 格式无效")?;
                    extract_json_items(&inner)?
                }
            } else {
                extract_json_items(&parsed)?
            }
        } else {
            return Err("JSON 导入格式须为作品数组或对象".into());
        }
    } else {
        parse_csv_items(trimmed)?
    };

    if raw_items.is_empty() {
        return Err("导入列表为空，请至少提供 1 条作品记录".into());
    }
    if raw_items.len() > 10_000 {
        return Err("单次导入条数超过 10000 条上限".into());
    }

    let mut normalized = Vec::with_capacity(raw_items.len());
    let mut skipped: usize = 0;
    for (idx, item) in raw_items.iter().enumerate() {
        let missing_title = item
            .as_object()
            .and_then(|o| o.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .is_none_or(str::is_empty);
        if missing_title {
            skipped += 1;
            continue;
        }
        normalized.push(normalize_imported_item(
            item,
            idx,
            default_theme_group.as_deref(),
            default_platform.as_deref(),
        )?);
    }
    if normalized.is_empty() {
        return Err("导入列表中没有包含有效标题（title）的作品记录".into());
    }

    let snapshots_dir = dir.join("snapshots");
    let raw_dir = dir.join("raw");
    fs::create_dir_all(&snapshots_dir).map_err(|_| "无法创建快照目录")?;
    fs::create_dir_all(&raw_dir).map_err(|_| "无法创建原始作品目录")?;

    let now_ts = time::OffsetDateTime::now_utc().unix_timestamp();
    let now_str = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| now_ts.to_string());
    let snapshot_name = format!("import-{now_ts}.json");
    let snapshot_path = snapshots_dir.join(&snapshot_name);
    let snapshot_payload = json!({
        "schemaVersion": 1,
        "importedAt": now_str,
        "count": normalized.len(),
        "items": normalized,
    });
    let snapshot_bytes =
        serde_json::to_vec_pretty(&snapshot_payload).map_err(|_| "快照编码失败")?;
    atomic_write_file(&snapshot_path, &snapshot_bytes).map_err(|_| "保存快照文件失败")?;

    // 合并既有 works.jsonl 并原子落盘，同时生成标准 aggregated-dashboard.json 供看板立即读取
    let works_path = raw_dir.join("works.jsonl");
    let mut by_uid: HashMap<String, Value> = HashMap::new();
    if let Ok(file) = fs::File::open(&works_path) {
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Ok(item) = serde_json::from_str::<Value>(line) {
                if let Some(uid) = item["work_uid"].as_str() {
                    by_uid.insert(uid.to_owned(), item);
                }
            }
        }
    }
    for item in &normalized {
        if let Some(uid) = item["work_uid"].as_str() {
            by_uid.insert(uid.to_owned(), item.clone());
        }
    }

    let mut jsonl_buf = String::new();
    for item in by_uid.values() {
        if let Ok(line) = serde_json::to_string(item) {
            jsonl_buf.push_str(&line);
            jsonl_buf.push('\n');
        }
    }
    atomic_write_file(&works_path, jsonl_buf.as_bytes()).map_err(|_| "保存作品记录失败")?;

    let dashboard = rebuild_dashboard_from_items(dir, &by_uid, &now_str);
    let dash_bytes = serde_json::to_vec_pretty(&dashboard).map_err(|_| "聚合看板编码失败")?;
    atomic_write_file(&dir.join("aggregated-dashboard.json"), &dash_bytes)
        .map_err(|_| "保存聚合看板失败")?;

    Ok(json!({
        "ok": true,
        "imported": normalized.len(),
        "importedCount": normalized.len(),
        "skipped": skipped,
        "totalWorks": by_uid.len(),
        "dashboard": dashboard,
    }))
}

fn median_i64(values: &[i64]) -> i64 {
    if values.is_empty() {
        return 0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        (sorted[mid - 1] + sorted[mid]) / 2
    }
}

fn default_platform_labels() -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    for (k, v) in [
        ("xiaohongshu", "小红书"),
        ("douyin", "抖音"),
        ("bilibili", "B 站"),
        ("weixin", "公众号"),
        ("weibo", "微博"),
        ("zhihu", "知乎"),
        ("local", "本地导入"),
    ] {
        map.insert(k.to_string(), json!(v));
    }
    map
}

fn to_dashboard_work(item: &Value) -> Value {
    let topic = item["keyword"]
        .as_str()
        .or_else(|| item["topic"].as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("手动导入");
    let published_at = item["publishedAt"]
        .as_str()
        .or_else(|| item["published_at"].as_str())
        .unwrap_or("");
    let metrics = item.get("metrics").cloned().unwrap_or_else(|| json!({}));
    json!({
        "work_uid": item["work_uid"],
        "title": item["title"].as_str().unwrap_or(""),
        "author": item["author"].as_str().unwrap_or(""),
        "platform": item["platform"].as_str().unwrap_or("local"),
        "topic": topic,
        "keyword": topic,
        "url": item["url"].as_str().unwrap_or(""),
        "publishedAt": published_at,
        "interaction": interaction_score(&metrics),
        "metrics": metrics,
    })
}

fn rebuild_dashboard_from_items(
    dir: &Path,
    by_uid: &HashMap<String, Value>,
    updated_at: &str,
) -> Value {
    let cfg = read_themes_config(dir);
    let mut by_group: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
    let mut platform_labels = default_platform_labels();
    let cutoff_7d = (time::OffsetDateTime::now_utc() - time::Duration::days(7))
        .date()
        .to_string();

    for item in by_uid.values() {
        let group = item["tracks"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
            .or_else(|| item["themeGroup"].as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_owned();
        if let Some(plat) = item["platform"].as_str().filter(|s| !s.is_empty()) {
            platform_labels
                .entry(plat.to_string())
                .or_insert_with(|| json!(plat));
        }
        by_group.entry(group).or_default().push(item);
    }

    let mut groups_map = serde_json::Map::new();
    for (group_id, mut items) in by_group {
        items.sort_by(|a, b| interaction_score(&b["metrics"]).cmp(&interaction_score(&a["metrics"])));
        let label = cfg
            .as_ref()
            .and_then(|c| {
                c.pointer(&format!("/themes/{group_id}/label"))
                    .or_else(|| c.pointer(&format!("/tracks/{group_id}/label")))
                    .and_then(Value::as_str)
            })
            .unwrap_or(&group_id)
            .to_owned();

        let mut by_platform: BTreeMap<String, usize> = BTreeMap::new();
        let mut authors: HashSet<String> = HashSet::new();
        let mut interactions: Vec<i64> = Vec::with_capacity(items.len());
        let mut likes_sum: i64 = 0;
        let mut recent_7d: usize = 0;
        let mut by_topic: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
        let mut by_date: BTreeMap<String, usize> = BTreeMap::new();

        for item in &items {
            let plat = item["platform"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("local")
                .to_string();
            *by_platform.entry(plat).or_insert(0) += 1;

            let author = item["author"].as_str().unwrap_or("").trim();
            if !author.is_empty() {
                authors.insert(author.to_string());
            }

            let score = interaction_score(&item["metrics"]);
            interactions.push(score);
            likes_sum += item["metrics"]["likes"].as_i64().unwrap_or(0);

            let pub_raw = item["publishedAt"]
                .as_str()
                .or_else(|| item["published_at"].as_str())
                .unwrap_or("");
            let date_key = normalized_date_key(pub_raw);
            if date_key.len() == 10 {
                if date_key >= cutoff_7d {
                    recent_7d += 1;
                }
                *by_date.entry(date_key).or_insert(0) += 1;
            }

            let topic_key = item["keyword"]
                .as_str()
                .or_else(|| item["topic"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("手动导入")
                .to_string();
            by_topic.entry(topic_key).or_default().push(*item);
        }

        let median = median_i64(&interactions);
        let avg_likes = if items.is_empty() {
            0
        } else {
            likes_sum / (items.len() as i64)
        };
        let hot_threshold = median.max(100);
        let hot_count = interactions.iter().filter(|&&s| s >= hot_threshold).count();
        let platforms: Vec<String> = by_platform.keys().cloned().collect();

        let mut topic_groups: Vec<(i64, usize, Value)> = by_topic
            .into_iter()
            .map(|(topic, mut group_items)| {
                group_items.sort_by(|a, b| {
                    interaction_score(&b["metrics"]).cmp(&interaction_score(&a["metrics"]))
                });
                let scores: Vec<i64> = group_items
                    .iter()
                    .map(|it| interaction_score(&it["metrics"]))
                    .collect();
                let topic_median = median_i64(&scores);
                let topic_platforms: Vec<String> = group_items
                    .iter()
                    .filter_map(|it| it["platform"].as_str().filter(|s| !s.is_empty()))
                    .map(str::to_string)
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();
                let reps: Vec<Value> = group_items
                    .iter()
                    .take(5)
                    .map(|it| to_dashboard_work(it))
                    .collect();
                let count = group_items.len();
                (
                    topic_median,
                    count,
                    json!({
                        "topic": topic,
                        "count": count,
                        "medianInteraction": topic_median,
                        "platforms": topic_platforms,
                        "representatives": reps,
                    }),
                )
            })
            .collect();
        topic_groups.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        let topics: Vec<Value> = topic_groups.into_iter().map(|(_, _, v)| v).collect();

        let cadence_all: Vec<Value> = by_date
            .into_iter()
            .map(|(date, count)| json!({ "date": date, "count": count }))
            .collect();
        let cadence: Vec<Value> = if cadence_all.len() > 30 {
            cadence_all[cadence_all.len() - 30..].to_vec()
        } else {
            cadence_all
        };

        let top5: Vec<Value> = items.iter().take(5).map(|it| to_dashboard_work(it)).collect();
        let works: Vec<Value> = items.iter().take(20).map(|it| to_dashboard_work(it)).collect();

        groups_map.insert(
            group_id.clone(),
            json!({
                "id": group_id,
                "label": label,
                "platforms": platforms,
                "kpi": {
                    "totalWorks": items.len(),
                    "monitoredAuthors": authors.len(),
                    "recent7dWorks": recent_7d,
                    "medianInteraction": median,
                    "avgLikes": avg_likes,
                    "hotCount": hot_count,
                    "byPlatform": by_platform,
                },
                "topics": topics,
                "cadence": cadence,
                "top5": top5,
                "works": works,
            }),
        );
    }

    json!({
        "schemaVersion": 1,
        "updatedAt": updated_at,
        "totalWorks": by_uid.len(),
        "platformLabels": Value::Object(platform_labels),
        "tracks": Value::Object(groups_map.clone()),
        "themes": Value::Object(groups_map),
    })
}

fn resolve_python() -> String {
    let names: &[&str] = if cfg!(windows) {
        &["python.exe", "python", "py.exe", "py"]
    } else {
        &["python3", "python"]
    };
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return candidate.to_string_lossy().into_owned();
                }
            }
        }
    }
    #[cfg(not(windows))]
    for fallback in [
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
        "/usr/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3",
    ] {
        if Path::new(fallback).is_file() {
            return fallback.to_owned();
        }
    }
    if cfg!(windows) {
        "python".to_owned()
    } else {
        "python3".to_owned()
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
    let sep = if cfg!(windows) { ";" } else { ":" };
    if let Ok(existing) = std::env::var("PATH") {
        for segment in std::env::split_paths(&existing) {
            let s = segment.display().to_string();
            if !s.is_empty() && !parts.iter().any(|p| p == &s) {
                parts.push(s);
            }
        }
    }
    parts.join(sep)
}

fn run_refresh(
    dir: &Path,
    app_data: Option<&Path>,
    resources: Option<&Path>,
    home: &Path,
) -> Result<Value, (StatusCode, String)> {
    let script = resolve_sync_script(app_data, resources, home);
    if !script.is_file() {
        return Err((
            StatusCode::PRECONDITION_FAILED,
            format!("未找到可选选题采集脚本：{}", script.display()),
        ));
    }

    let before_run_at = read_json_file(&dir.join("state/run-state.json"))
        .ok()
        .flatten()
        .and_then(|v| {
            v.get("last_run_at")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });

    let mut cmd = Command::new(resolve_python());
    cmd.arg(&script)
        .args(["fetch", "--trigger", "user_initiated", "--data-dir"])
        .arg(dir)
        .env("HOME", home)
        .env("PATH", build_exec_path(home))
        .env("PYTHONUTF8", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd.output().map_err(|err| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("启动选题采集脚本失败：{err}"),
            )
        })?;

    let snapshot = read_snapshot_at(dir, app_data, resources, home, false)
        .map_err(|err| (StatusCode::INTERNAL_SERVER_ERROR, err))?;

    if output.status.success() {
        return Ok(snapshot);
    }

    let after_run_at = snapshot
        .pointer("/runState/last_run_at")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if after_run_at.is_some() && after_run_at != before_run_at {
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
    Err((StatusCode::BAD_GATEWAY, format!("选题采集未完成：{detail}")))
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
                return format!(
                    "{:04}-{:02}-{:02}",
                    dt.year(),
                    u8::from(dt.month()),
                    dt.day()
                );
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
    let themes_cfg = read_themes_config(dir);

    let exclude_authors: Vec<String> = themes_cfg
        .as_ref()
        .and_then(|v| v.pointer("/noise_filters/exclude_authors"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let exclude_title_kws: Vec<String> = themes_cfg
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
        themes_cfg
            .as_ref()?
            .pointer(&format!("/themes/{tid}/required_platforms"))
            .or_else(|| {
                themes_cfg
                    .as_ref()?
                    .pointer(&format!("/tracks/{tid}/required_platforms"))
            })?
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
            let in_tracks = item["tracks"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|t| t.as_str() == Some(tid.as_str())));
            let in_group = item["themeGroup"].as_str() == Some(tid.as_str());
            if !in_tracks && !in_group {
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
        let pub_raw = item["published_at"]
            .as_str()
            .or_else(|| item["publishedAt"].as_str())
            .unwrap_or("");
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
    fn routes_match_radar_dashboard_works_and_import_endpoints() {
        let u1: Uri = "/api/research/radar-dashboard".parse().unwrap();
        let u2: Uri = "/api/research/radar-dashboard/refresh".parse().unwrap();
        let u3: Uri = "/api/research/radar-works?track=teacher&limit=20".parse().unwrap();
        let u4: Uri = "/api/research/radar/import".parse().unwrap();
        assert!(matches!(route(&Method::GET, &u1), Some(Action::View)));
        assert!(matches!(route(&Method::POST, &u2), Some(Action::Refresh)));
        assert!(matches!(route(&Method::GET, &u3), Some(Action::Works(_))));
        assert!(matches!(route(&Method::POST, &u4), Some(Action::Import)));
    }

    #[test]
    fn import_supports_json_and_csv_and_rejects_non_http_urls() {
        let dir = tempdir().unwrap();
        let radar = radar_dir(dir.path());
        let json_payload = serde_json::to_vec(&json!({
            "items": [{
                "themeGroup": "teacher",
                "keyword": "课件设计",
                "platform": "xiaohongshu",
                "title": "公开课板书模板",
                "author": "林老师",
                "url": "https://www.xiaohongshu.com/explore/123",
                "metrics": {"likes": 120, "favorites": 30},
                "publishedAt": "2026-12-20"
            }]
        }))
        .unwrap();
        let imported = import_snapshot_bytes(&radar, &json_payload).unwrap();
        assert_eq!(imported["importedCount"], 1);
        assert!(radar.join("aggregated-dashboard.json").is_file());

        let csv_payload = b"themeGroup,keyword,platform,title,author,url,likes\nteacher,\xe6\x95\x99\xe6\xa1\x88,douyin,\xe4\xba\x92\xe5\x8a\xa8\xe8\xaf\xbe\xe5\xa0\x82,\xe7\x8e\x8b\xe8\x80\x81\xe5\xb8\x88,https://www.douyin.com/video/456,88\n";
        let imported_csv = import_snapshot_bytes(&radar, csv_payload).unwrap();
        assert_eq!(imported_csv["importedCount"], 1);
        assert_eq!(imported_csv["totalWorks"], 2);

        let page = read_works_page(dir.path(), &WorksQuery { limit: 10, ..WorksQuery::default() }).unwrap();
        assert_eq!(page["total"], 2);

        // 验证前端 { fileName, content, themeGroup } 包装格式与完整看板字段
        let wrapped_csv = serde_json::to_vec(&json!({
            "fileName": "选题导入.csv",
            "themeGroup": "ip_notes",
            "content": "title,author,platform,url,likes,publishedAt\n笔记写法复盘,陈老师,xiaohongshu,https://www.xiaohongshu.com/explore/789,260,2026-12-22\n"
        }))
        .unwrap();
        let wrapped_res = import_snapshot_bytes(&radar, &wrapped_csv).unwrap();
        assert_eq!(wrapped_res["imported"], 1);
        assert_eq!(wrapped_res["importedCount"], 1);
        assert_eq!(wrapped_res["skipped"], 0);
        let track = &wrapped_res["dashboard"]["tracks"]["ip_notes"];
        assert_eq!(track["id"], "ip_notes");
        assert_eq!(track["kpi"]["totalWorks"], 1);
        assert_eq!(track["kpi"]["byPlatform"]["xiaohongshu"], 1);
        assert!(track["platforms"].as_array().is_some_and(|a| !a.is_empty()));
        assert!(track["topics"].as_array().is_some_and(|a| !a.is_empty()));
        assert!(track["cadence"].as_array().is_some_and(|a| !a.is_empty()));
        assert!(track["top5"].as_array().is_some_and(|a| a.len() == 1));

        let evil = serde_json::to_vec(&json!([{
            "title": "恶意链接",
            "url": "javascript:alert(1)"
        }]))
        .unwrap();
        assert!(import_snapshot_bytes(&radar, &evil).is_err());
    }

    #[test]
    fn read_works_page_supports_both_themes_and_tracks_config() {
        let dir = tempdir().unwrap();
        let radar = radar_dir(dir.path());
        fs::create_dir_all(radar.join("raw")).unwrap();
        fs::write(
            radar.join("themes.json"),
            r#"{"noise_filters":{"exclude_authors":["广告号"]},"themes":{"teacher":{"required_platforms":["douyin"]}}}"#,
        )
        .unwrap();
        let lines = [
            r#"{"work_uid":"d:1","platform":"douyin","tracks":["teacher"],"keyword":"课件","title":"高互动课件","author":"老师A","url":"https://www.douyin.com/video/1","published_at":"2026-12-10","metrics":{"likes":100}}"#,
            r#"{"work_uid":"d:2","platform":"douyin","tracks":["teacher"],"keyword":"课件","title":"噪声","author":"广告号","url":"https://www.douyin.com/video/2","published_at":"2026-12-11","metrics":{"likes":999}}"#,
        ]
        .join("\n");
        fs::write(radar.join("raw/works.jsonl"), lines).unwrap();

        let page = read_works_page(
            dir.path(),
            &WorksQuery {
                track: Some("teacher".into()),
                limit: 10,
                ..WorksQuery::default()
            },
        )
        .unwrap();
        assert_eq!(page["total"], 1);
        assert_eq!(page["items"][0]["title"], "高互动课件");
    }
}
