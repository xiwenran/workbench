use crate::backend::Engine;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use tokio::sync::broadcast;

pub mod actions;
pub(crate) mod attachments;
pub(crate) mod clipboard_file;
pub mod events;
mod index;
pub mod preview;
pub mod recovery;
pub mod sending;
pub(crate) mod skills;
#[cfg(target_os = "macos")]
pub(crate) mod snapshot;

pub use index::list;
pub(crate) use index::list_with_pins;
pub(crate) use recovery::recovery_id;

pub(crate) struct EventBus {
    epoch: String,
    journal: Mutex<events::Journal>,
    sender: broadcast::Sender<Value>,
}

impl Default for EventBus {
    fn default() -> Self {
        let (sender, _) = broadcast::channel(512);
        Self {
            epoch: uuid::Uuid::new_v4().simple().to_string(),
            journal: Mutex::new(events::Journal::default()),
            sender,
        }
    }
}

impl EventBus {
    pub(crate) fn cursor(&self) -> (String, String) {
        let seq = self
            .journal
            .lock()
            .map(|j| j.sequence())
            .unwrap_or(0);
        (self.epoch.clone(), format!("{}:{seq}", self.epoch))
    }

    pub(crate) fn emit(&self, mut event: Value) {
        if let Ok(mut journal) = self.journal.lock() {
            journal.record(&mut event, &self.epoch);
        }
        let _ = self.sender.send(event);
    }

    pub(crate) fn subscribe(
        &self,
        thread: &str,
        after: Option<&str>,
        paged_history: bool,
        app_data: PathBuf,
    ) -> Result<events::Subscription, String> {
        let journal = self
            .journal
            .lock()
            .map_err(|_| "会话事件状态暂不可用")?;
        Ok(journal.subscription(
            thread,
            &self.epoch,
            after,
            paged_history,
            Vec::new(),
            self.sender.subscribe(),
            Some(app_data),
        ))
    }
}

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

pub(crate) fn valid_turn_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && !id.chars().any(char::is_control)
        && !id.contains(['/', '\\'])
}

pub(crate) fn valid_history_cursor(value: &str) -> bool {
    !value.is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control)
}

pub(crate) enum HistoryQuery {
    Full,
    Recent,
    #[allow(dead_code)]
    Older(String),
}

pub(crate) fn read(
    engine: &Engine,
    _workspace: &crate::workspace::Workspace,
    id: &str,
    query: HistoryQuery,
) -> Result<Value, String> {
    if !is_thread_id(id) {
        return Err("会话编号无效".into());
    }
    let record = index::read_thread_record(&engine.app_data, id)?
        .ok_or("未找到对应的会话记录")?;
    let (event_epoch, event_cursor) = engine.events.cursor();
    let mut thread = public_value(&record["thread"], 0);
    if engine.is_turn_active(id) {
        thread["status"] = json!("active");
    }
    let turns = record["turns"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(public_history_turn)
        .collect::<Vec<_>>();
    if matches!(query, HistoryQuery::Older(_)) {
        return Ok(json!({
            "threadId": id,
            "turns": [],
            "nextCursor": Value::Null,
        }));
    }
    if matches!(query, HistoryQuery::Full) {
        thread["turns"] = json!(turns);
    }
    let link = record.get("link").cloned().unwrap_or_else(|| {
        json!({
            "threadId": id,
            "cwd": thread["cwd"],
            "projectId": thread["workbenchProjectId"],
        })
    });
    let mut result = json!({
        "thread": thread,
        "turns": turns,
        "eventEpoch": event_epoch,
        "eventCursor": event_cursor,
        "link": link,
        "compacting": false,
    });
    if !matches!(query, HistoryQuery::Full) {
        result["nextCursor"] = Value::Null;
    }
    if let Some(active_turn_id) = engine.active_turn_id(id) {
        result["ownedTurn"] = json!({"id": active_turn_id, "canSteer": false});
    }
    Ok(result)
}

pub(crate) fn message_text(
    engine: &Engine,
    thread: &str,
    turn: &str,
    item: &str,
    _before: Option<&str>,
) -> Result<Value, String> {
    if !is_thread_id(thread) || !valid_turn_id(turn) || !valid_turn_id(item) {
        return Err("会话正文编号无效".into());
    }
    let record = index::read_thread_record(&engine.app_data, thread)?
        .ok_or("未找到对应的会话记录")?;
    let text = record["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["id"] == turn)
        .and_then(|row| row["items"].as_array())
        .into_iter()
        .flatten()
        .find(|entry| entry["id"] == item)
        .and_then(visible_item_text)
        .filter(|s| !s.trim().is_empty())
        .ok_or("该消息没有可读取的正文")?;
    Ok(json!({
        "threadId": thread,
        "turnId": turn,
        "itemId": item,
        "text": text
    }))
}

pub(crate) fn latest_context_usage(_engine: &Engine, id: &str) -> Result<Value, String> {
    if !is_thread_id(id) {
        return Err("会话编号无效".into());
    }
    Ok(json!({"tokenUsage": Value::Null}))
}

pub(crate) fn usage_snapshot(_engine: &Engine, id: &str) -> Result<Value, String> {
    if !is_thread_id(id) {
        return Err("会话编号无效".into());
    }
    Ok(json!({
        "threadId": id,
        "source": "local-cli",
        "usage": Value::Null,
        "reason": "当前由本机官方 CLI 直接执行会话"
    }))
}

fn visible_item_text(item: &Value) -> Option<String> {
    let scrub = |text: &str| {
        let filtered = crate::conversation_text::ProtocolFilter::default().push(text);
        public_text_with_limit(&filtered, usize::MAX)
    };
    match item["type"].as_str()? {
        "agentMessage" => item["text"].as_str().map(scrub),
        "exitedReviewMode" => item
            .get("review")
            .unwrap_or(&item["text"])
            .as_str()
            .map(scrub),
        "userMessage" => {
            let parts = item["content"]
                .as_array()?
                .iter()
                .enumerate()
                .filter_map(|(index, part)| {
                    let text = part["text"].as_str().filter(|_| part["type"] == "text")?;
                    crate::conversation_text::visible_user_part(text, index)
                })
                .map(scrub)
                .collect::<Vec<_>>();
            Some(parts.join("\n\n"))
        }
        _ => None,
    }
}

fn public_history_turn(turn: &Value) -> Value {
    let Some(fields) = turn.as_object() else {
        return public_value(turn, 0);
    };
    Value::Object(
        fields
            .iter()
            .filter(|(key, _)| !private_field(key))
            .map(|(key, value)| {
                let Some(items) = value.as_array().filter(|_| key == "items") else {
                    return (key.clone(), public_value(value, 1));
                };
                let display = items
                    .iter()
                    .enumerate()
                    .filter_map(|(index, item)| {
                        let visible = matches!(
                            item["type"].as_str(),
                            Some(
                                "userMessage"
                                    | "agentMessage"
                                    | "exitedReviewMode"
                                    | "contextCompaction"
                            )
                        );
                        (index < PUBLIC_ARRAY_LIMIT || visible).then(|| public_history_item(item))
                    })
                    .collect();
                (key.clone(), Value::Array(display))
            })
            .collect(),
    )
}

pub(super) fn public_history_item(item: &Value) -> Value {
    if matches!(
        item["type"].as_str(),
        Some("agentMessage" | "exitedReviewMode")
    ) {
        let mut display = public_value(item, 2);
        let text = item
            .get("review")
            .filter(|_| item["type"] == "exitedReviewMode")
            .unwrap_or(&item["text"]);
        display["hasFullText"] = text.as_str().is_some_and(public_text_is_clipped).into();
        return display;
    }
    let (Some(fields), Some(content)) = (item.as_object(), item["content"].as_array()) else {
        return public_value(item, 2);
    };
    if item["type"] != "userMessage" {
        return public_value(item, 2);
    }
    let mut display = fields
        .iter()
        .filter(|(key, _)| *key != "content" && !private_field(key))
        .map(|(key, value)| (key.clone(), public_value(value, 3)))
        .collect::<serde_json::Map<_, _>>();
    let mut clipped = false;
    let projected = content
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            let visible = matches!(entry["type"].as_str(), Some("text" | "localImage"));
            if index >= PUBLIC_ARRAY_LIMIT && !visible {
                return None;
            }
            let mut entry_display = public_value(entry, 4);
            if let Some(text) = entry["text"].as_str().filter(|_| entry["type"] == "text") {
                let text = crate::conversation_text::visible_user_part(text, index)?;
                clipped |= public_text_is_clipped(text);
                entry_display["text"] = public_text(text).into();
            }
            Some(entry_display)
        })
        .collect();
    display.insert("hasFullText".into(), clipped.into());
    display.insert("content".into(), Value::Array(projected));
    Value::Object(display)
}

const PUBLIC_ARRAY_LIMIT: usize = 100;
const PUBLIC_TEXT_LIMIT: usize = 16_384;

pub(crate) fn public_value(value: &Value, depth: u8) -> Value {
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
                .take(PUBLIC_ARRAY_LIMIT)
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
        Value::Object(_)
            if matches!(
                value["type"].as_str(),
                Some("imageGeneration" | "imageView")
            ) =>
        {
            json!({"type":value["type"],"id":value["id"],"status":value["status"],"mediaStatus":"unavailable"})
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
    public_text_with_limit(text, PUBLIC_TEXT_LIMIT)
}

fn public_text_with_limit(text: &str, limit: usize) -> String {
    project_text(text, limit).0
}

fn public_text_is_clipped(text: &str) -> bool {
    text.len() > PUBLIC_TEXT_LIMIT && project_text(text, PUBLIC_TEXT_LIMIT).1
}

fn project_text(text: &str, limit: usize) -> (String, bool) {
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
        return ("[认证信息已隐藏]".into(), false);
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
        return ("[媒体内容已隐藏]".into(), false);
    }
    let mut units = 0;
    for (index, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > limit {
            text.truncate(index);
            text.push('…');
            return (text, true);
        }
    }
    (text, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_history_item_redacts_bearer_tokens_and_hides_lark_tags() {
        let sample = format!("{} {}", "Bearer", "tok_test_val");
        let item = json!({
            "type": "userMessage",
            "id": "u1",
            "content": [
                {"type": "text", "text": "正常消息<workbench-lark>隐藏</workbench-lark>"},
                {"type": "text", "text": sample},
            ]
        });
        let projected = public_history_item(&item);
        assert_eq!(projected["content"][0]["text"], "正常消息");
        assert_eq!(projected["content"][1]["text"], "[认证信息已隐藏]");
    }
}
