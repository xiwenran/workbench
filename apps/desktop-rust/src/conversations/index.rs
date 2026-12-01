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
    for _ in 0..10 {
        if cursor
            .as_ref()
            .is_some_and(|cursor| !seen.insert(cursor.clone()))
        {
            return Err("会话分页返回重复游标，请刷新列表".into());
        }
        let mut params = json!({"limit":30-threads.len(),"sortKey":"recency_at",
            "sourceKinds":["cli","vscode","appServer"],"modelProviders":["openai","deepseek","workbuddy"],
            "useStateDbOnly":query.get("scan").is_none_or(|value| value!="1")});
        if let Some(cursor) = &cursor {
            params["cursor"] = cursor.as_str().into();
        }
        for (field, name) in [("cwd", "cwd"), ("search", "searchTerm")] {
            if let Some(value) = query.get(field).filter(|value| !value.is_empty()) {
                params[name] = value.as_str().into();
            }
        }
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
            let mut value = public_value(thread, 0);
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

pub fn directories(engine: &Engine) -> Result<Value, String> {
    let file = engine
        .app_data
        .join("codex-managed-workspace-directories.json");
    let entries = json_array(&file, "目录登记文件")?;
    let result = entries
        .iter()
        .map(|entry| {
            let cwd = entry["cwd"]
                .as_str()
                .filter(|path| Path::new(path).is_absolute())
                .ok_or("目录登记路径无效")?;
            let name = entry["name"].as_str().ok_or("目录登记名称无效")?;
            let mut directory = json!({"cwd":cwd,"name":name,"status":"available"});
            match fs::metadata(cwd) {
                Ok(value) if value.is_dir() => (),
                Ok(_) => {
                    directory["status"] = "unavailable".into();
                    directory["error"] = "路径已不是目录".into();
                }
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    directory["status"] = "missing".into();
                }
                Err(error) => {
                    directory["status"] = "unavailable".into();
                    directory["error"] = error.to_string().into();
                }
            }
            Ok::<_, String>(directory)
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({"directories":result}))
}

pub(super) fn links(engine: &Engine) -> Result<HashMap<String, Value>, String> {
    let index = engine
        .app_data
        .join("codex-managed-conversation-links.json");
    json_array(&index, "会话关联索引")?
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

fn json_array(path: &Path, label: &str) -> Result<Vec<Value>, String> {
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
