use super::{is_thread_id, public_value};
use crate::backend::Engine;
use crate::local_cli::atomic_write_file;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const STORE_DIR: &str = "local-conversations";
const THREADS_SUBDIR: &str = "threads";
const INDEX_FILE: &str = "index.json";

pub(crate) fn now_rfc3339() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_owned())
}

fn store_dir(app_data: &Path) -> PathBuf {
    app_data.join(STORE_DIR)
}

fn index_path(app_data: &Path) -> PathBuf {
    store_dir(app_data).join(INDEX_FILE)
}

fn thread_path(app_data: &Path, id: &str) -> Result<PathBuf, String> {
    if !is_thread_id(id) {
        return Err("会话编号无效".into());
    }
    Ok(store_dir(app_data)
        .join(THREADS_SUBDIR)
        .join(format!("{id}.json")))
}

pub(crate) fn load_index(app_data: &Path) -> Result<Vec<Value>, String> {
    let path = index_path(app_data);
    json_array(&path, "本地会话索引")
}

pub(crate) fn save_index(app_data: &Path, entries: &[Value]) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(entries).map_err(|_| "会话索引序列化失败")?;
    atomic_write_file(&index_path(app_data), &bytes).map_err(|_| "保存会话索引失败".to_owned())
}

pub(crate) fn read_thread_record(app_data: &Path, id: &str) -> Result<Option<Value>, String> {
    let path = thread_path(app_data, id)?;
    match fs::symlink_metadata(&path) {
        Ok(meta)
            if meta.is_file()
                && dunce::canonicalize(&path).is_ok_and(|resolved| resolved == path) => {}
        Ok(_) => return Err("会话记录路径无效".into()),
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("会话记录不可读取".into()),
    }
    let bytes = fs::read(&path).map_err(|_| "会话记录不可读取")?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "会话记录格式无效".to_owned())
}

pub(crate) fn save_thread_record(app_data: &Path, id: &str, record: &Value) -> Result<(), String> {
    let path = thread_path(app_data, id)?;
    let bytes = serde_json::to_vec_pretty(record).map_err(|_| "会话记录序列化失败")?;
    atomic_write_file(&path, &bytes).map_err(|_| "保存会话记录失败".to_owned())
}

pub(crate) fn upsert_index_entry(app_data: &Path, entry: Value) -> Result<(), String> {
    let id = entry["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("会话编号无效")?
        .to_owned();
    let mut entries = load_index(app_data)?;
    if let Some(existing) = entries.iter_mut().find(|item| item["id"] == id) {
        *existing = entry;
    } else {
        entries.insert(0, entry);
    }
    entries.sort_by(|a, b| {
        let tb = b["updatedAt"].as_str().unwrap_or("");
        let ta = a["updatedAt"].as_str().unwrap_or("");
        tb.cmp(ta)
    });
    save_index(app_data, &entries)
}

pub(crate) fn update_thread_meta(
    app_data: &Path,
    id: &str,
    mutate: impl FnOnce(&mut Value),
) -> Result<Value, String> {
    let mut record = read_thread_record(app_data, id)?.ok_or("未找到对应的会话记录")?;
    mutate(&mut record["thread"]);
    let now = now_rfc3339();
    record["thread"]["updatedAt"] = json!(now);
    save_thread_record(app_data, id, &record)?;
    upsert_index_entry(app_data, record["thread"].clone())?;
    Ok(record["thread"].clone())
}

pub(crate) fn trash_thread(app_data: &Path, id: &str) -> Result<(), String> {
    let path = thread_path(app_data, id)?;
    if path.exists() {
        let mut recycled = false;
        #[cfg(target_os = "macos")]
        {
            use objc2_foundation::{NSFileManager, NSString, NSURL};
            if let Some(s) = path.to_str() {
                let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(s), false);
                let mut dest = None;
                if NSFileManager::defaultManager()
                    .trashItemAtURL_resultingItemURL_error(&url, Some(&mut dest))
                    .is_ok()
                {
                    recycled = true;
                }
            }
        }
        if !recycled {
            let trash_dir = store_dir(app_data).join(".trash");
            fs::create_dir_all(&trash_dir).map_err(|_| "无法创建会话回收目录，原记录保留")?;
            let stamp = OffsetDateTime::now_utc().unix_timestamp();
            let backup = trash_dir.join(format!("{stamp}-{id}.json"));
            fs::rename(&path, &backup).map_err(|_| "无法将会话记录移入回收目录，原记录保留")?;
        }
    }
    let mut entries = load_index(app_data)?;
    entries.retain(|item| item["id"].as_str() != Some(id));
    save_index(app_data, &entries)
}

pub fn list(engine: &Engine, query: &HashMap<String, String>) -> Result<Value, String> {
    let entries = load_index(&engine.app_data)?;
    let archived_filter = query.get("archived").map(|v| v == "1");
    let cwd_filter = query
        .get("cwd")
        .filter(|s| !s.is_empty())
        .map(|s| dunce::canonicalize(s).unwrap_or_else(|_| PathBuf::from(s)));
    let project_filter = query.get("projectId").filter(|s| !s.is_empty());
    let search_lower = query
        .get("search")
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let mut threads = Vec::new();
    for entry in entries {
        let is_archived = entry["archived"].as_bool().unwrap_or(false);
        if let Some(want_archived) = archived_filter {
            if is_archived != want_archived {
                continue;
            }
        }
        if let Some(project) = project_filter {
            let matches_project = entry["workbenchProjectId"].as_str() == Some(project.as_str());
            let matches_cwd = cwd_filter.as_ref().is_some_and(|want| {
                entry["cwd"]
                    .as_str()
                    .map(|p| dunce::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p)))
                    .as_ref()
                    == Some(want)
            });
            if !matches_project && !(entry["workbenchProjectId"].is_null() && matches_cwd) {
                continue;
            }
        } else if let Some(ref want_cwd) = cwd_filter {
            let entry_cwd = entry["cwd"]
                .as_str()
                .map(|p| dunce::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p)));
            if entry_cwd.as_ref() != Some(want_cwd) {
                continue;
            }
        }
        if let Some(ref q) = search_lower {
            let name = entry["name"].as_str().unwrap_or("").to_lowercase();
            let preview = entry["preview"].as_str().unwrap_or("").to_lowercase();
            if !name.contains(q) && !preview.contains(q) {
                continue;
            }
        }
        let mut projected = public_value(&entry, 0);
        if engine.is_turn_active(entry["id"].as_str().unwrap_or("")) {
            projected["status"] = json!("active");
        }
        threads.push(projected);
        if threads.len() >= 100 {
            break;
        }
    }

    Ok(json!({
        "threads": threads,
        "nextCursor": Value::Null
    }))
}

pub(crate) fn list_with_pins(
    engine: &Engine,
    query: &HashMap<String, String>,
    preferences: &Value,
) -> Result<Value, String> {
    let mut result = list(engine, query)?;
    let entries = load_index(&engine.app_data)?;
    let mut pinned = Vec::new();
    for pin in preferences["pinnedThreads"].as_array().into_iter().flatten() {
        let Some(id) = pin["id"].as_str().filter(|id| is_thread_id(id)) else {
            continue;
        };
        let Some(entry) = entries.iter().find(|e| e["id"] == id) else {
            continue;
        };
        if let Some(want_cwd) = query.get("cwd") {
            if entry["cwd"].as_str() != Some(want_cwd.as_str()) {
                continue;
            }
        }
        let mut projected = public_value(entry, 0);
        if engine.is_turn_active(id) {
            projected["status"] = json!("active");
        }
        pinned.push(projected);
    }
    result["pinnedThreads"] = Value::Array(pinned);
    Ok(result)
}

pub(super) fn links(engine: &Engine) -> Result<HashMap<String, Value>, String> {
    let mut map = HashMap::new();
    for entry in load_index(&engine.app_data)? {
        if let Some(id) = entry["id"].as_str() {
            map.insert(
                id.to_owned(),
                json!({
                    "threadId": id,
                    "cwd": entry["cwd"],
                    "projectId": entry["workbenchProjectId"],
                    "cli": entry["cli"],
                    "executionMode": entry["executionMode"],
                    "cliSessionId": entry["cliSessionId"],
                }),
            );
        }
    }
    // 兼容旧版索引文件（只读回退）
    let legacy = engine
        .app_data
        .join("codex-managed-conversation-links.json");
    if let Ok(legacy_rows) = json_array(&legacy, "旧版会话关联索引") {
        for row in legacy_rows {
            if let Some(id) = row["threadId"].as_str() {
                map.entry(id.to_owned()).or_insert(row);
            }
        }
    }
    Ok(map)
}

pub(super) fn json_array(path: &Path, label: &str) -> Result<Vec<Value>, String> {
    match fs::symlink_metadata(path) {
        Ok(info)
            if info.is_file()
                && dunce::canonicalize(path).is_ok_and(|resolved| resolved == path) => {}
        Ok(_) => return Err(format!("{label}指向其他位置")),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(format!("{label}不可读")),
    }
    let bytes = fs::read(path).map_err(|_| format!("{label}不可读"))?;
    serde_json::from_slice(&bytes).map_err(|_| format!("{label}格式错误"))
}
