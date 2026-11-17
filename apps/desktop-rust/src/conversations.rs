use crate::backend::Engine;
use serde_json::{json, Value};
use std::fs;
use std::io::ErrorKind;

pub fn is_thread_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

pub fn read(engine: &Engine, id: &str) -> Result<Value, String> {
    let response = engine.request("thread/read", json!({"threadId":id,"includeTurns":true}))?;
    if response["thread"]["id"].as_str() != Some(id) {
        return Err("会话身份不匹配".into());
    }
    let mut thread = response["thread"]
        .as_object()
        .cloned()
        .ok_or("会话元数据格式无效")?;
    let native_turns = thread.remove("turns").unwrap_or_else(|| json!([]));
    let native_turns = native_turns.as_array().ok_or("会话回合格式无效")?;
    let turns: Vec<_> = native_turns
        .iter()
        .map(|turn| public_value(turn, 0))
        .collect();
    let mut thread = public_value(&Value::Object(thread), 0);
    let link = read_link(engine, id)?;
    if let Some(link) = &link {
        if link.get("chatAnalysis").is_some()
            && thread["name"]
                .as_str()
                .is_none_or(|name| name.trim().is_empty())
        {
            thread["name"] = "微信聊天分析".into();
        }
        if let Some(task) = link.get("hostTask") {
            thread["tuyanHostTask"] = json!({"kind":"tuyan-host","parentThreadId":task["parentThreadId"],"taskId":task["id"],"name":task["name"]});
        }
    }
    thread["turns"] = json!(turns);
    let mut result = json!({"thread":thread,"turns":turns});
    if let Some(link) = link {
        result["link"] = link;
    }
    Ok(result)
}

fn read_link(engine: &Engine, id: &str) -> Result<Option<Value>, String> {
    let index = engine
        .app_data
        .join("codex-managed-conversation-links.json");
    let bytes = match fs::read(&index) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("会话关联索引不可读".into()),
    };
    let links: Vec<Value> = serde_json::from_slice(&bytes).map_err(|_| "会话关联索引格式错误")?;
    Ok(links
        .into_iter()
        .rfind(|link| link["threadId"].as_str() == Some(id)))
}

fn public_value(value: &Value, depth: u8) -> Value {
    if let Some(text) = value.as_str() {
        return public_text(text).into();
    }
    if depth >= 6 {
        return "[内容层级过深]".into();
    }
    match value {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .take(100)
                .map(|item| public_value(item, depth + 1))
                .collect(),
        ),
        Value::Object(items) if value["type"] == "reasoning" => {
            let mut public = json!({"type":"reasoning"});
            for key in ["id", "summary", "summaryText"] {
                if let Some(value) = items.get(key) {
                    public[key] = public_value(value, depth + 1);
                }
            }
            public
        }
        Value::Object(items) => Value::Object(
            items
                .iter()
                .filter(|(key, _)| !private_field(key))
                .map(|(key, value)| (key.clone(), public_value(value, depth + 1)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn private_field(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    matches!(
        key.as_str(),
        "token"
            | "password"
            | "secret"
            | "credentials"
            | "authorization"
            | "env"
            | "headers"
            | "rawcontent"
            | "bytes"
            | "base64"
            | "savedpath"
            | "imagepath"
    ) || ["access", "refresh", "id", "auth", "session"]
        .iter()
        .any(|prefix| {
            key.strip_prefix(prefix)
                .is_some_and(|suffix| matches!(suffix, "token" | "_token" | "-token"))
        })
        || matches!(key.as_str(), "apikey" | "api_key" | "api-key")
}

fn public_text(text: &str) -> String {
    let mut text = text.to_owned();
    while let Some((start, open)) = ["<workbench-lark>", "<workbench-lark-context>"]
        .iter()
        .filter_map(|open| text.find(open).map(|start| (start, open)))
        .min_by_key(|(start, _)| *start)
    {
        let start_after = start + open.len();
        let end = ["</workbench-lark>", "</workbench-lark-context>"]
            .iter()
            .filter_map(|close| {
                text[start_after..]
                    .find(close)
                    .map(|offset| (offset, close.len()))
            })
            .min_by_key(|(offset, _)| *offset)
            .map_or(text.len(), |(offset, len)| start_after + offset + len);
        text.replace_range(start..end, "");
    }
    if text.starts_with("sk-")
        || text.starts_with("cli_")
        || text
            .strip_prefix("Bearer")
            .and_then(|rest| rest.chars().next())
            .is_some_and(char::is_whitespace)
    {
        return "[认证信息已隐藏]".into();
    }
    if text.split_once(',').is_some_and(|(prefix, _)| {
        let prefix = prefix.to_ascii_lowercase();
        (prefix.starts_with("data:image") || prefix.starts_with("data:application/octet-stream"))
            && prefix.ends_with(";base64")
    }) || text.len() > 256
        && text
            .bytes()
            .take(256)
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/=".contains(&byte))
    {
        return "[媒体内容已隐藏]".into();
    }
    let mut units = 0;
    for (index, char) in text.char_indices() {
        units += char.len_utf16();
        if units > 16_384 {
            text.truncate(index);
            text.push('…');
            break;
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_history_preserves_image_paths_and_excludes_sensitive_fields() {
        let record = json!({"type":"userMessage","access_token":"private","content":[
            {"type":"text","text":"合成样本<workbench-lark>内部字段</workbench-lark>。"},
            {"type":"localImage","path":"附件.png","bytes":"private"},
            {"type":"image","url":"data:image/png;base64,private"},
            {"type":"reasoning","summary":"可见","content":"private"}
        ]});
        let result = public_value(&record, 0);
        assert_eq!(result["content"][0]["text"], "合成样本。");
        assert_eq!(result["content"][1]["path"], "附件.png");
        assert_eq!(result["content"][2]["url"], "[媒体内容已隐藏]");
        assert_eq!(result["content"][3]["summary"], "可见");
        assert!(!result.to_string().contains("private"));
    }
}
