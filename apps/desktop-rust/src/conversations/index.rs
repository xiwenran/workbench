use super::public_value;
use crate::backend::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

pub fn list(engine: &Engine, query: &HashMap<String, String>) -> Result<Value, String> {
    let links = links(engine)?;
    if links.is_empty() {
        return Ok(json!({"threads":[],"nextCursor":null}));
    }
    let mut cursor = query
        .get("cursor")
        .filter(|cursor| !cursor.is_empty())
        .cloned();
    let mut seen = HashSet::new();
    let mut threads = Vec::new();
    let project = query.get("projectId");
    let cwd = query.get("cwd");
    let project_paths = project.map(|project| {
        let mut paths: Vec<_> = links.values()
            .filter(|link| link["hostTask"].is_null() && link["projectId"] == project.as_str())
            .filter_map(|link| link["cwd"].as_str())
            .chain(cwd.map(String::as_str))
            .collect();
        paths.sort_unstable();
        paths.dedup();
        paths
    });
    for _ in 0..10 {
        if cursor
            .as_ref()
            .is_some_and(|cursor| !seen.insert(cursor.clone()))
        {
            return Err("会话分页返回重复游标，请刷新列表".into());
        }
        let mut params = list_request_params(30 - threads.len(), query);
        if let Some(cursor) = &cursor {
            params["cursor"] = cursor.as_str().into();
        }
        for (field, name) in [("cwd", "cwd"), ("search", "searchTerm")] {
            if let Some(value) = query.get(field).filter(|value| !value.is_empty()) {
                params[name] = value.as_str().into();
            }
        }
        if let Some(paths) = &project_paths { params["cwd"] = json!(paths); }
        if let Some(archived) = query.get("archived") {
            params["archived"] = (archived == "1").into();
        }
        let result = engine.request("thread/list", params)?;
        let entries = result["data"].as_array().ok_or("工作台会话列表格式无效")?;
        for thread in entries {
            let Some(id) = thread["id"].as_str() else {
                continue;
            };
            let Some(link) = links.get(id).filter(|link| link["hostTask"].is_null()) else {
                continue;
            };
            if project.is_some_and(|project| {
                thread["cwd"] != link["cwd"]
                    || !(link["projectId"] == project.as_str()
                        || (link["projectId"].is_null() && thread["cwd"].as_str() == cwd.map(String::as_str)))
            }) { continue; }
            let mut value = public_value(thread, 0);
            if let Some(project) = link["projectId"].as_str() {
                value["workbenchProjectId"] = project.into();
            }
            if !link["chatAnalysis"].is_null()
                && value["name"]
                    .as_str()
                    .is_none_or(|name| name.trim().is_empty())
            {
                value["name"] = "微信聊天分析".into();
            }
            threads.push(value);
        }
        cursor = result["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() || threads.len() >= 30 {
            break;
        }
    }
    Ok(json!({"threads":threads,"nextCursor":cursor}))
}

pub(crate) fn list_with_pins(engine: &Engine, query: &HashMap<String, String>, preferences: &Value) -> Result<Value, String> {
    let mut result = list(engine, query)?;
    let links = links(engine)?;
    let mut pinned = Vec::new();
    let threads = result["threads"].as_array().ok_or("工作台会话列表格式无效")?;
    for pin in preferences["pinnedThreads"].as_array().into_iter().flatten() {
        let Some(id) = pin["id"].as_str().filter(|id| super::is_thread_id(id)) else { continue; };
        let Some(link) = links.get(id).filter(|link| link["hostTask"].is_null() && link["cwd"] == pin["cwd"]) else { continue; };
        let same_directory = link["cwd"].as_str() == query.get("cwd").map(String::as_str);
        let in_scope = match query.get("projectId") {
            Some(project) => link["projectId"] == project.as_str() || (link["projectId"].is_null() && same_directory),
            None => same_directory,
        };
        if !in_scope { continue; }
        if let Some(thread) = threads.iter().find(|thread| thread["id"] == id) {
            pinned.push(thread.clone());
            continue;
        }
        let server = engine.server()?;
        let Ok(thread) = super::sending::read_linked_thread(&server, id, link) else { continue; };
        if !thread["path"].as_str().is_some_and(|file| Path::new(file).starts_with(engine.codex_home.join("sessions"))) {
            continue;
        }
        let mut thread = public_value(&thread, 0);
        if let Some(project) = link["projectId"].as_str() { thread["workbenchProjectId"] = project.into(); }
        pinned.push(thread);
    }
    result["pinnedThreads"] = pinned.into();
    Ok(result)
}

pub(super) fn links(engine: &Engine) -> Result<HashMap<String, Value>, String> {
    records(engine)?
        .into_iter()
        .map(|link| {
            let id = link["threadId"]
                .as_str()
                .ok_or("会话关联索引缺少会话标识")?
                .to_owned();
            Ok((id, link))
        })
        .collect()
}

pub(super) fn records(engine: &Engine) -> Result<Vec<Value>, String> {
    json_array(
        &engine
            .app_data
            .join("codex-managed-conversation-links.json"),
        "会话关联索引",
    )
}

pub(super) fn json_array(path: &Path, label: &str) -> Result<Vec<Value>, String> {
    match fs::symlink_metadata(path) {
        Ok(info)
            if info.is_file()
                && dunce::canonicalize(path).is_ok_and(|resolved| resolved == path) =>
        {
            ()
        }
        Ok(_) => return Err(format!("{label}指向其他位置")),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(format!("{label}不可读")),
    }
    let bytes = fs::read(path).map_err(|_| format!("{label}不可读"))?;
    serde_json::from_slice(&bytes).map_err(|_| format!("{label}格式错误"))
}

fn list_request_params(limit: usize, query: &HashMap<String, String>) -> Value {
    json!({
        "limit": limit,
        "sortKey": "recency_at",
        "sourceKinds": ["cli", "vscode", "appServer"],
        "modelProviders": ["openai", "deepseek", "gemini"],
        "useStateDbOnly": query.get("scan").is_none_or(|value| value != "1")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_list_params_includes_gemini_provider() {
        let params = list_request_params(30, &HashMap::new());
        assert_eq!(params["modelProviders"], json!(["openai", "deepseek", "gemini"]));
        assert_eq!(params["useStateDbOnly"], json!(true));
    }
}
