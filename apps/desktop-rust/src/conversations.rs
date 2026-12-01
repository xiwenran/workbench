use crate::backend::Engine;
use serde_json::{json, Value};

pub mod actions;
mod plugins;
pub(crate) mod approval_preview;
pub mod approvals;
pub(crate) mod attachments;
pub(crate) mod clipboard_file;
#[cfg(target_os = "macos")]
pub(crate) mod snapshot;
pub(crate) mod echo_rules;
pub(crate) mod echo_permissions;
pub(crate) mod browser_automation;
pub(crate) mod echo_hooks;
pub(crate) mod echo_hook_bundle;
pub mod events;
pub(crate) mod collab_executor;
pub(crate) mod legacy_send;
mod index;
pub mod preview;
pub mod recovery;
pub(crate) mod process;
pub(crate) use recovery::recovery_id;
pub mod sending;
pub(crate) mod wechat;
pub(crate) mod wechat_binding;
pub(crate) mod skills;
pub use index::list;
pub(crate) use index::list_with_pins;

pub(crate) fn saved_reply(
    engine: &Engine,
    thread: &str,
    turn: &str,
    item: &str,
    before: Option<&str>,
) -> Result<(String, Option<String>), String> {
    read_message_text(engine, thread, turn, item, before, MessageText::SavedReply)
}

pub(crate) fn message_text(engine: &Engine, thread: &str, turn: &str, item: &str, before: Option<&str>) -> Result<Value, String> {
    let (text, _) = read_message_text(engine, thread, turn, item, before, MessageText::Visible)?;
    Ok(json!({"threadId":thread,"turnId":turn,"itemId":item,"text":text}))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MessageText { SavedReply, Visible }

fn read_message_text(engine: &Engine, thread: &str, turn: &str, item: &str, before: Option<&str>, mode: MessageText) -> Result<(String, Option<String>), String> {
    if !is_thread_id(thread)
        || [turn, item].into_iter().any(|id| !process::valid_turn_id(id))
    {
        return Err("会话正文编号无效".into());
    }
    let link = index::links(engine)?.remove(thread);
    if mode == MessageText::SavedReply && link.is_none() { return Err("此会话尚未登记到工作台".into()); }
    if mode == MessageText::SavedReply && link.as_ref().is_some_and(|link| {
        let legacy = &link["syncContext"];
        link["preparation"]["sync"].is_object()
            || legacy["threadId"] == thread && legacy["turnId"] == turn && legacy["itemId"] == item
    }) {
        return Err("同步稿件请从原会话使用同步草稿保存入口".into());
    }
    let server = engine.server()?;
    let data = server.request("thread/read", json!({"threadId":thread, "includeTurns":false}))?;
    if data["thread"]["id"] != thread || link.as_ref().is_some_and(|link| data["thread"]["cwd"] != link["cwd"]) {
        return Err("原生会话归属不符".into());
    }
    let text = find_reply(turn, item, before, mode, |cursor| native_turn_page(&server, thread, cursor))?;
    if text.trim().is_empty() {
        return Err("这条消息没有可读取的正文".into());
    }
    Ok((text, link.and_then(|link| link["projectId"].as_str().map(str::to_owned))))
}

fn find_reply(
    turn: &str,
    item: &str,
    before: Option<&str>,
    mode: MessageText,
    mut load: impl FnMut(Option<&str>) -> Result<TurnPage, String>,
) -> Result<String, String> {
    let at = |page: TurnPage| -> (Option<Result<String, String>>, Option<String>) {
        let reply = page.turns.into_iter().find(|row| row["id"] == turn).map(|row| {
            if !matches!(row["status"].as_str(), Some("completed" | "interrupted" | "failed" | "cancelled")) {
                return Err("回复尚未结束或无法读取正文".into());
            }
            row["items"].as_array().into_iter().flatten()
                .find(|row| row["id"] == item)
                .and_then(|row| visible_item_text(row, mode))
                .ok_or_else(|| "回复尚未结束或无法读取正文".into())
        });
        (reply, page.next)
    };

    if let Some(before) = before {
        if let Ok(page) = load(Some(before)) {
            if let (Some(reply), _) = at(page) {
                return reply;
            }
        }
    }
    let mut cursor = None;
    let mut seen = std::collections::HashSet::new();
    loop {
        let (reply, next) = at(load(cursor.as_deref())?);
        if let Some(reply) = reply {
            return reply;
        }
        let next = next.ok_or("回复尚未结束或无法读取正文")?;
        if !seen.insert(next.clone()) {
            return Err("会话分页位置无效".into());
        }
        cursor = Some(next);
    }
}

fn visible_item_text(item: &Value, mode: MessageText) -> Option<String> {
    let scrub = |text: &str| {
        let filtered = crate::conversation_text::ProtocolFilter::default().push(text);
        public_text_with_limit(&filtered, usize::MAX)
    };
    match item["type"].as_str()? {
        "agentMessage" => item["text"].as_str().map(scrub),
        "exitedReviewMode" if mode == MessageText::Visible => item.get("review").unwrap_or(&item["text"]).as_str().map(scrub),
        "userMessage" if mode == MessageText::Visible => {
            let parts = item["content"].as_array()?.iter().enumerate().filter_map(|(index, part)| {
                let text = part["text"].as_str().filter(|_| part["type"] == "text")?;
                crate::conversation_text::visible_user_part(text, index)
            }).map(scrub).collect::<Vec<_>>();
            Some(parts.join("\n\n"))
        }
        _ => None,
    }
}

pub(crate) fn collaboration_link(engine: &Engine, thread: &str) -> Result<Option<Value>, String> {
    let mut matched = index::records(engine)?.into_iter().filter(|link| link["threadId"] == thread);
    let link = matched.next();
    if matched.next().is_some() { return Err("协作会话登记存在重复身份".into()); }
    Ok(link)
}

pub(crate) fn collaboration_has_host_children(engine: &Engine, thread: &str) -> Result<bool, String> {
    Ok(index::records(engine)?.iter().any(|link| {
        let task = &link["hostTask"];
        task["parentThreadId"] == thread && (!task["turnId"].is_string()
            || !matches!(task["status"].as_str(), Some("completed" | "errored" | "interrupted")))
    }))
}

pub(crate) fn collaboration_host_children(engine: &Engine, thread: &str, inherited: &[Value]) -> Result<Vec<Value>, String> {
    let links = index::records(engine)?;
    let mut children = Vec::new();
    for link in &links {
        let child = &link["hostTask"];
        if !child["id"].is_string() || !child["turnId"].is_string() || !link["threadId"].is_string() {
            continue;
        }
        if child["parentThreadId"] != thread && !inherited.iter().any(|reference| {
            reference["taskId"] == child["id"] && reference["childThreadId"] == link["threadId"]
                && reference["parentThreadId"] == child["parentThreadId"] && reference["turnId"] == child["turnId"] && reference["cwd"] == child["cwd"]
        }) { continue; }
        let mut row = json!({"taskId":child["id"],"childThreadId":link["threadId"]});
        for key in ["parentThreadId","parentTurnId","requestId","turnId","cwd","provider","model","effort","writableFiles","name","status"] {
            if let Some(value) = child.get(key) { row[key] = value.clone(); }
        }
        if let Some(project) = link.get("projectId").or_else(|| links.iter().find(|parent| parent["threadId"] == child["parentThreadId"] && parent["cwd"] == child["cwd"]).and_then(|parent| parent.get("projectId"))) {
            row["projectId"] = project.clone();
        }
        children.push(row);
    }
    children.sort_by(|a, b| a["taskId"].as_str().cmp(&b["taskId"].as_str()));
    Ok(children)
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

pub(crate) fn visual_link(engine: &Engine, id: &str) -> Result<Option<Value>, String> {
    Ok(index::links(engine)?.remove(id).filter(|link| link["historySource"]["visual"].is_object()))
}

pub(crate) fn project_reference(engine: &Engine, workspace: &crate::workspace::Workspace, id: &str) -> Result<Value, String> {
    let link = index::links(engine)?.remove(id).ok_or("当前会话尚未登记到工作台")?;
    crate::workspace::history::project_reference::attach(workspace, &link)
}

pub(crate) enum HistoryQuery {
    Full,
    Recent,
    Older(String),
}

struct TurnPage {
    turns: Vec<Value>,
    next: Option<String>,
}

fn native_turn_page(server: &crate::codex::AppServer, id: &str, cursor: Option<&str>) -> Result<TurnPage, String> {
    let mut page = match server.request("thread/turns/list", json!({"threadId":id,"cursor":cursor,"limit":20,"sortDirection":"desc","itemsView":"full"})) {
        Ok(page) => page,
        Err(message) if cursor.is_none() && message.starts_with(&format!("Codex -32600: thread {id} is not materialized yet;")) => json!({"data":[]}),
        Err(message) => return Err(message),
    };
    let Value::Array(turns) = page["data"].take() else { return Err("会话分页格式无效".into()) };
    let next = match page["nextCursor"].take() {
        Value::Null => None,
        Value::String(next) if valid_history_cursor(&next) && Some(next.as_str()) != cursor && !turns.is_empty() => Some(next),
        _ => return Err("会话分页位置无效".into()),
    };
    Ok(TurnPage { turns, next })
}

pub(crate) fn read(engine: &Engine, workspace: &crate::workspace::Workspace, id: &str, query: HistoryQuery) -> Result<Value, String> {
    let server = engine.server()?;
    let full = matches!(query, HistoryQuery::Full);
    let (event_epoch, event_cursor) = server.conversation_event_cursor()?;
    let mut response = server.request("thread/read", json!({"threadId":id,"includeTurns":full}))?;
    if response["thread"]["id"].as_str() != Some(id) {
        return Err("会话身份不匹配".into());
    }
    let Value::Object(mut thread) = response["thread"].take() else {
        return Err("会话元数据格式无效".into());
    };
    let older = matches!(query, HistoryQuery::Older(_));
    let (native_turns, next_cursor) = if full {
        let turns = thread.remove("turns").unwrap_or_else(|| json!([]));
        let Value::Array(turns) = turns else { return Err("会话回合格式无效".into()) };
        (turns, None)
    } else {
        thread.remove("turns");
        let cursor = match &query { HistoryQuery::Older(cursor) => Some(cursor.as_str()), _ => None };
        let TurnPage { mut turns, next } = native_turn_page(&server, id, cursor)?;
        turns.reverse();
        (turns, next)
    };
    let cwd = thread.get("cwd").cloned().unwrap_or_default();
    let live = sending::is_active(&Value::Object(thread.clone()));
    let link = index::links(engine)?.remove(id);
    let has_process_log = thread.get("path").is_some_and(|path| process::log_root(engine, path).is_some());
    let turns: Vec<_> = native_turns
        .iter()
        .map(|turn| {
            let mut display = public_history_turn(turn);
            if has_process_log && turn["id"].as_str().is_some_and(process::valid_turn_id) {
                display["hasExecutionDetails"] = true.into();
            }
            if let Some(link) = &link {
                match crate::visual_output::adopt_turn(engine, workspace, link, &cwd, turn) {
                    Ok(Some(group)) => display["visualGroup"] = group,
                    Ok(None) => (),
                    Err(error) => display["visualImportError"] = public_text(&error).into(),
                }
            }
            display
        })
        .collect();
    if older {
        return Ok(json!({"threadId":id,"turns":turns,"nextCursor":next_cursor}));
    }
    let mut thread = public_value(&Value::Object(thread), 0);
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
    if full {
        thread["turns"] = json!(turns);
    }
    let mut result = json!({"thread":thread,"turns":turns,"eventEpoch":event_epoch,"eventCursor":event_cursor});
    if !full {
        result["nextCursor"] = json!(next_cursor);
    }
    if let Some(link) = link {
        if link["cwd"] == cwd {
            result["compacting"] = server.compacting(id).into();
        }
        if live && link["cwd"] == cwd {
            if let Some(turn) = server.owned_turn(id) {
                result["ownedTurn"] = json!({"id":turn.id,"canSteer":turn.can_steer});
            }
        }
        result["link"] = link;
    }
    Ok(result)
}

pub(crate) fn valid_history_cursor(value: &str) -> bool {
    !value.is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control)
}

pub(crate) fn parse_latest_context_usage_jsonl(content: &str) -> Option<Value> {
    for line in content.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.contains("token") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let payload = entry.get("payload").unwrap_or(&entry);
        let info = payload.get("info").or_else(|| entry.get("info"));
        if let Some(info) = info {
            let last_total = info["last_token_usage"]["total_tokens"]
                .as_u64()
                .or_else(|| info["lastTokenUsage"]["totalTokens"].as_u64())
                .or_else(|| info["total_token_usage"]["total_tokens"].as_u64());
            let capacity = info["model_context_window"]
                .as_u64()
                .or_else(|| info["modelContextWindow"].as_u64());
            if let Some(total) = last_total {
                return Some(json!({
                    "last": { "totalTokens": total },
                    "modelContextWindow": capacity,
                }));
            }
        }
        if let Some(usage) = payload.get("tokenUsage").or_else(|| entry.get("tokenUsage")) {
            let last_total = usage["last"]["totalTokens"].as_u64();
            let capacity = usage["modelContextWindow"].as_u64();
            if let Some(total) = last_total {
                return Some(json!({
                    "last": { "totalTokens": total },
                    "modelContextWindow": capacity,
                }));
            }
        }
    }
    None
}

pub(crate) fn latest_context_usage(engine: &Engine, id: &str) -> Result<Value, String> {
    if !is_thread_id(id) {
        return Err("会话编号无效".into());
    }
    let server = engine.server()?;
    let response = server.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    if response["thread"]["id"].as_str() != Some(id) {
        return Err("会话身份不匹配".into());
    }
    if let Some(usage) = response["thread"].get("tokenUsage").filter(|v| !v.is_null()) {
        return Ok(json!({"tokenUsage": usage}));
    }
    let Some(path) = response["thread"]["path"].as_str() else {
        return Ok(json!({"tokenUsage": null}));
    };
    let candidate = std::path::Path::new(path);
    if !candidate.is_absolute() || !candidate.is_file() {
        return Ok(json!({"tokenUsage": null}));
    }
    let canon_home = dunce::canonicalize(&engine.codex_home).ok();
    let canon_file = dunce::canonicalize(candidate).ok();
    if let (Some(home), Some(file)) = (canon_home, canon_file) {
        if !file.starts_with(&home) {
            return Ok(json!({"tokenUsage": null}));
        }
        if let Ok(content) = std::fs::read_to_string(&file) {
            if let Some(found) = parse_latest_context_usage_jsonl(&content) {
                return Ok(json!({"tokenUsage": found}));
            }
        }
    }
    Ok(json!({"tokenUsage": null}))
}

pub(crate) fn usage_snapshot(engine: &Engine, id: &str) -> Result<Value, String> {
    let links = index::links(engine)?;
    let cwd = links.get(id).and_then(|link| link["cwd"].as_str()).ok_or("会话未登记到工作台")?;
    let usage = video_thread_usage(engine, id, std::path::Path::new(cwd))?;
    let mut snapshot = json!({"threadId":id,"source":"codex-session","usage":usage});
    if usage.is_none() { snapshot["reason"] = "尚无原生用量记录".into(); }
    Ok(snapshot)
}

pub(crate) fn video_thread_usage(engine: &Engine, id: &str, cwd: &std::path::Path) -> Result<Option<Value>, String> {
    use std::io::Read;
    const MAX: u64 = 32 * 1024 * 1024;
    if !is_thread_id(id) { return Err("会话编号无效".into()); }
    let server = engine.server()?;
    let response = server.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    let thread = &response["thread"];
    if thread["id"] != id || thread["cwd"] != json!(cwd) {
        return Err("视频原生会话归属不一致".into());
    }
    let Some(candidate) = thread["path"].as_str().map(std::path::Path::new) else { return Ok(None) };
    let home = dunce::canonicalize(&engine.codex_home).map_err(|_| "会话目录不可读")?;
    let path = dunce::canonicalize(candidate).map_err(|_| "用量记录路径无法确认")?;
    if path != candidate || !(path.starts_with(home.join("sessions")) || path.starts_with(home.join("archived_sessions")))
        || path.extension().and_then(|ext| ext.to_str()) != Some("jsonl")
    {
        return Err("用量记录不属于工作台独立运行目录".into());
    }
    let input = crate::file_identity::open_read_only(&path).map_err(|_| "用量记录无法读取")?;
    let previous = input.metadata().map_err(|_| "用量记录无法读取")?;
    let identity = crate::file_identity::identify(&input).map_err(|_| "用量记录无法核对")?;
    if !previous.is_file() || previous.len() > MAX { return Err("用量记录类型或大小异常".into()); }
    let mut text = String::new();
    (&input).take(MAX+1).read_to_string(&mut text).map_err(|_| "用量记录不是有效 UTF-8")?;
    let after = input.metadata().map_err(|_| "用量记录无法核对")?;
    let current = crate::file_identity::open_read_only(&path).and_then(|file| crate::file_identity::identify(&file))
        .map_err(|_| "用量记录无法核对")?;
    if current != identity || previous.len() != after.len() || previous.modified().ok() != after.modified().ok()
        || text.len() as u64 != after.len() { return Err("用量记录读取期间发生变化".into()); }
    parse_video_usage(&text, id)
}

fn parse_video_usage(text: &str, id: &str) -> Result<Option<Value>, String> {
    fn counts(raw: &Value) -> Option<Value> {
        let read = |field: &str| raw[field].as_u64().filter(|n| *n <= 9_007_199_254_740_991);
        Some(json!({"totalTokens":read("total_tokens")?,"inputTokens":read("input_tokens")?,
            "cachedInputTokens":read("cached_input_tokens")?,"outputTokens":read("output_tokens")?,
            "reasoningOutputTokens":read("reasoning_output_tokens")?}))
    }
    let mut bound = false;
    let mut result = None;
    for line in text.lines().filter(|line| !line.trim().is_empty()) {
        let row: Value = serde_json::from_str(line).map_err(|_| "用量记录尚未完整，请刷新")?;
        let event = &row["payload"];
        if row["type"] == "session_meta" {
            if bound || event["id"] != id { return Err("用量记录与当前会话归属不一致".into()); }
            bound = true;
        }
        if row["type"] == "event_msg" && event["type"] == "token_count" && !event["info"].is_null() {
            let info = &event["info"];
            result = Some(json!({"last":counts(&info["last_token_usage"]).ok_or("原生用量记录不完整")?,
                "total":counts(&info["total_token_usage"]).ok_or("原生用量记录不完整")?,
                "modelContextWindow":info["model_context_window"].as_u64().filter(|size| *size > 0)}));
        }
    }
    if !bound { return Err("用量记录缺少会话归属".into()); }
    Ok(result)
}

#[cfg(test)]
#[test]
fn video_usage_requires_original_thread_and_complete_native_counts() {
    let counts = json!({"total_tokens":19,"input_tokens":11,"cached_input_tokens":3,"output_tokens":8,"reasoning_output_tokens":2});
    let text = format!("{}\n{}", json!({"type":"session_meta","payload":{"id":"original"}}),
        json!({"type":"event_msg","payload":{"type":"token_count","info":{
            "model_context_window":32000,"last_token_usage":counts,"total_token_usage":counts
        }}}));
    let value = parse_video_usage(&text, "original").unwrap().unwrap();
    assert_eq!(value["total"]["cachedInputTokens"], 3);
    assert_eq!(value["modelContextWindow"], 32000);
    assert!(parse_video_usage(&text, "other").is_err());
    let damaged = text.replace("\"output_tokens\":8,", "");
    assert!(parse_video_usage(&damaged, "original").is_err());
}

fn public_history_turn(turn: &Value) -> Value {
    let Some(fields) = turn.as_object() else {
        return public_value(turn, 0);
    };
    Value::Object(
        fields.iter().filter(|(key, _)| !private_field(key)).map(|(key, value)| {
            let Some(items) = value.as_array().filter(|_| key == "items") else {
                return (key.clone(), public_value(value, 1));
            };
            let display = items.iter().enumerate().filter_map(|(index, item)| {
                let visible = matches!(item["type"].as_str(),
                    Some("userMessage" | "agentMessage" | "exitedReviewMode" | "contextCompaction"));
                (index < PUBLIC_ARRAY_LIMIT || visible).then(|| public_history_item(item))
            }).collect();
            (key.clone(), Value::Array(display))
        }).collect(),
    )
}

fn public_history_item(item: &Value) -> Value {
    if matches!(item["type"].as_str(), Some("agentMessage" | "exitedReviewMode")) {
        let mut display = public_value(item, 2);
        let text = item.get("review").filter(|_| item["type"] == "exitedReviewMode").unwrap_or(&item["text"]);
        display["hasFullText"] = text.as_str().is_some_and(public_text_is_clipped).into();
        return display;
    }
    let (Some(fields), Some(content)) = (item.as_object(), item["content"].as_array()) else {
        return public_value(item, 2);
    };
    if item["type"] != "userMessage" {
        return public_value(item, 2);
    }
    let mut display = fields.iter().filter(|(key, _)| *key != "content" && !private_field(key))
        .map(|(key, value)| (key.clone(), public_value(value, 3))).collect::<serde_json::Map<_, _>>();
    let mut clipped = false;
    let projected = content.iter().enumerate().filter_map(|(index, entry)| {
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
    }).collect();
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
        Value::Object(_) if matches!(value["type"].as_str(), Some("imageGeneration" | "imageView")) => {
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
    for (index, char) in text.char_indices() {
        units += char.len_utf16();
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
    fn public_history_and_full_text_hide_workbench_context() {
        let context = format!(
            "Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256={}。{}",
            "a".repeat(64), "内部命令".repeat(PUBLIC_TEXT_LIMIT),
        );
        let item = json!({"type":"userMessage","id":"input","content":[
            {"type":"text","text":format!("原始消息{context}")},
            {"type":"localImage","path":"附件.png"},
            {"type":"text","text":context},
        ]});
        let projected = public_history_item(&item);
        assert_eq!(projected["content"], json!([
            {"type":"text","text":"原始消息"},
            {"type":"localImage","path":"附件.png"},
        ]));
        assert_eq!(projected["hasFullText"], false);
        assert_eq!(visible_item_text(&item, MessageText::Visible).as_deref(), Some("原始消息"));
        assert_eq!(item["content"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn message_text_keeps_the_full_body_and_filters_separate_user_parts() {
        let long = format!("{}尾部正文", "正文".repeat(PUBLIC_TEXT_LIMIT));
        let user = json!({"type":"userMessage","id":"message","content":[
            {"type":"text","text":long},
            {"type":"text","text":format!("{} {}", "Bearer", "fixture-secret")},
            {"type":"localImage","path":"照片.png"},
        ]});
        let preview = public_history_item(&user);
        assert_eq!(preview["hasFullText"], true);
        assert!(!preview["content"][0]["text"].as_str().unwrap().contains("尾部正文"));
        let text = visible_item_text(&user, MessageText::Visible).unwrap();
        assert!(text.contains("尾部正文"));
        assert!(!text.contains("fixture-secret") && !text.contains("照片.png"));
        assert!(visible_item_text(&user, MessageText::SavedReply).is_none());
        let review = json!({"type":"exitedReviewMode","id":"review","review":long});
        assert_eq!(public_history_item(&review)["hasFullText"], true);
        assert_eq!(visible_item_text(&review, MessageText::Visible), Some(long));
    }

    #[test]
    fn saved_reply_uses_the_displayed_page_and_retries_an_expired_cursor_from_the_start() {
        let target = json!({"id":"earlier","status":"completed","items":[{"type":"agentMessage","id":"reply","text":"旧回复正文"}]});
        let mut calls = Vec::new();
        let reply = find_reply("earlier", "reply", Some("page"), MessageText::SavedReply, |cursor| {
            calls.push(cursor.map(str::to_owned));
            Ok(TurnPage { turns: vec![target.clone()], next: None })
        });
        assert_eq!(reply.unwrap(), "旧回复正文");
        assert_eq!(calls, [Some("page".to_owned())]);

        calls.clear();
        let reply = find_reply("earlier", "reply", Some("expired"), MessageText::SavedReply, |cursor| {
            calls.push(cursor.map(str::to_owned));
            match cursor {
                Some("expired") => Err("游标已变化".into()),
                None => Ok(TurnPage { turns: vec![json!({"id":"later"})], next: Some("older".into()) }),
                Some("older") => Ok(TurnPage { turns: vec![target.clone()], next: None }),
                _ => panic!("意外的分页请求"),
            }
        });
        assert_eq!(reply.unwrap(), "旧回复正文");
        assert_eq!(calls, [Some("expired".to_owned()), None, Some("older".to_owned())]);

        let stale = find_reply("earlier", "reply", None, MessageText::SavedReply, |_| {
            let mut active = target.clone();
            active["status"] = "inProgress".into();
            Ok(TurnPage { turns: vec![active], next: None })
        });
        assert!(stale.is_err());
    }

    #[test]
    #[ignore = "requires the bundled runtime and an isolated legacy reply fixture"]
    fn saves_the_full_native_reply_and_confirms_the_legacy_record() {
        use crate::{codex::Runtime, profile::safe_subdir, workspace::{history, Workspace}};
        use std::{fs, path::PathBuf, sync::Mutex};
        let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
        let original = PathBuf::from(std::env::var_os("WORKBENCH_TEST_HISTORY_REPLY_TRANSCRIPT").unwrap());
        let raw = fs::read(&original).unwrap();
        let meta: Value = serde_json::from_slice(raw.split(|byte| *byte == b'\n').next().unwrap()).unwrap();
        let thread = meta["payload"]["id"].as_str().unwrap();
        let date = meta["payload"]["timestamp"].as_str().unwrap().get(..10).unwrap().replace('-', "/");
        let temporary = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temporary.path()).unwrap();
        let app_data = safe_subdir(&root, "appData").unwrap();
        let codex_home = safe_subdir(&app_data, "codex").unwrap();
        let sessions = codex_home.join("sessions").join(date);
        fs::create_dir_all(&sessions).unwrap();
        fs::write(sessions.join(original.file_name().unwrap()), raw).unwrap();
        let links = json!([{"threadId":thread,"cwd":meta["payload"]["cwd"],"provider":"openai"}]);
        fs::write(app_data.join("codex-managed-conversation-links.json"), links.to_string()).unwrap();
        let workspace = Workspace::new(app_data.clone(), safe_subdir(&root, "projects").unwrap());
        let engine = Engine { runtime:Runtime::load(&resources).unwrap(), app_data, codex_home,
            home:safe_subdir(&root, "home").unwrap(), connection:Mutex::new(None) };
        let raw = engine.request("thread/read", json!({"threadId":thread,"includeTurns":true})).unwrap();
        let (turn, message, expected) = raw["thread"]["turns"].as_array().unwrap().iter().find_map(|turn| {
            turn["items"].as_array()?.iter().find(|item| item["type"] == "agentMessage")
                .map(|item| (turn["id"].as_str().unwrap(), item["id"].as_str().unwrap(), item["text"].as_str().unwrap()))
        }).expect("native reply in the fixture");
        let (text, project) = saved_reply(&engine, thread, turn, message, None).unwrap();
        assert_eq!(text, expected);
        let saved = history::save_reply(&workspace, project.as_deref(), thread, turn, message, &text).unwrap();
        let project_id = saved["item"]["projectId"].as_str().unwrap();
        let item = saved["item"]["id"].as_str().unwrap();
        let confirmed = history::confirm(&workspace, project_id, item).unwrap();
        assert_eq!(confirmed["item"]["status"], "confirmed");
        assert_eq!(confirmed["text"], text);
        let (cwd, attachment) = history::continuation(&workspace, project_id, item).unwrap();
        let request = "00000000-0000-4000-8000-000000000062";
        let opened = sending::continue_from_history(&engine, &workspace, &cwd, project_id, item, request, attachment.clone()).unwrap();
        assert_ne!(opened["thread"]["id"], thread);
        assert_eq!(opened["link"]["projectId"], project_id);
        assert_eq!(opened["draftState"]["attachments"], json!([attachment.clone()]));
        let reopened = sending::continue_from_history(&engine, &workspace, &cwd, project_id, item, request, attachment).unwrap();
        assert_eq!(reopened["thread"]["id"], opened["thread"]["id"]);
        assert_eq!(history::detail(&workspace, project_id, item).unwrap()["text"], text);
        let visual_root = cwd.join("visuals");
        fs::create_dir(&visual_root).unwrap();
        let previous_image = visual_root.join("tuyan-cover-1700000000000-0.png");
        image::RgbImage::new(1, 1).save(&previous_image).unwrap();
        let settings = json!({"skillName":"tuyan-cover","dimensions":{"style":"cover-scene","density":"rich"},
            "aspectRatio":"3:2","sourceMode":"project","sourceText":"历史原文","extraRequirements":"保持原有配色"});
        let mut edit = settings.clone();
        edit["schemaVersion"] = 1.into();
        edit["projectId"] = project_id.into();
        fs::write(visual_root.join("edit-tuyan-cover-1700000000000.json"), edit.to_string()).unwrap();
        let old_visual = "visual:tuyan-cover::1700000000000";
        let restored = crate::visual::restore(&workspace, project_id, old_visual).unwrap();
        assert_eq!(restored["settings"], settings);
        let work = crate::visual::start(&engine, &workspace, &json!({"requestId":"00000000-0000-4000-8000-000000000063",
            "settings":settings,"origin":{"projectId":project_id,"id":old_visual}})).unwrap();
        let draft = work["draftState"]["draft"].as_str().unwrap();
        assert!(draft.contains("场景光影") && draft.contains("历史原文") && draft.contains("保持原有配色"));
        assert_eq!(work["draftState"]["attachments"][0]["path"], json!(previous_image));
        assert_eq!(work["link"]["historySource"]["visual"]["aspectRatio"], "3:2");
        edit["dimensions"]["style"] = "older-style".into();
        fs::write(visual_root.join("edit-tuyan-cover-1700000000000.json"), edit.to_string()).unwrap();
        let legacy = crate::visual::restore(&workspace, project_id, old_visual).unwrap();
        assert!(legacy["settings"].is_null() && legacy["notice"].is_string());
        assert_eq!(legacy["item"]["files"][0]["name"], "tuyan-cover-1700000000000-0.png");

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let image = fs::read(&previous_image).unwrap();
        let visual_thread = work["thread"]["id"].as_str().unwrap();
        let generated = engine.codex_home.join("generated_images").join(visual_thread);
        fs::create_dir_all(&generated).unwrap();
        let image_path = generated.join("saved.png");
        fs::write(&image_path, &image).unwrap();
        let import = json!({"id":"visual-result-fixture","status":"completed","items":[
            {"id":"inline","type":"imageGeneration","status":"completed","result":STANDARD.encode(&image)},
            {"id":"saved","type":"imageGeneration","status":"completed","savedPath":image_path}
        ]});
        let group = crate::visual_output::adopt_turn(&engine, &workspace, &work["link"], &work["thread"]["cwd"], &import)
            .unwrap().unwrap();
        let group_id = group["id"].as_str().unwrap();
        assert_eq!(group["files"].as_array().unwrap().len(), 2);
        for file in group["files"].as_array().unwrap() {
            let (mut source, _) = history::file(&workspace, project_id, group_id, file["name"].as_str().unwrap()).unwrap();
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut source, &mut bytes).unwrap();
            assert_eq!(bytes, image);
        }
        assert_eq!(crate::visual_output::adopt_turn(&engine, &workspace, &work["link"], &work["thread"]["cwd"], &import)
            .unwrap().unwrap(), group);
        let restored = crate::visual::restore(&workspace, project_id, group_id).unwrap();
        assert_eq!(restored["settings"]["sourceText"], "历史原文");
        assert_eq!(restored["settings"]["dimensions"]["style"], "cover-scene");
        assert!(crate::visual_output::load_image(&engine.codex_home, visual_thread,
            &json!({"id":"saved","savedPath":previous_image})).is_err());
    }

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

    #[test]
    fn public_history_keeps_visible_messages_after_the_tool_output_limit() {
        let mut items = vec![json!({"type":"commandExecution","output":"fixture"}); PUBLIC_ARRAY_LIMIT + 2];
        let mut content = vec![json!({"type":"unknown","bytes":"private"}); PUBLIC_ARRAY_LIMIT + 2];
        content.extend([
            json!({"type":"text","text":"后续补充"}),
            json!({"type":"localImage","path":"新附件.png","bytes":"private"}),
        ]);
        items.extend([
            json!({"type":"userMessage","id":"follow-up","content":content}),
            json!({"type":"agentMessage","id":"reply","text":"最终回复<workbench-lark>private</workbench-lark>","token":"private"}),
            json!({"type":"exitedReviewMode","id":"review","review":"审查结果"}),
            json!({"type":"contextCompaction","id":"compact"}),
        ]);
        let display = public_history_turn(&json!({"id":"fixture","items":items}));
        let rows = display["items"].as_array().unwrap();
        assert_eq!(rows.len(), PUBLIC_ARRAY_LIMIT + 4);
        assert_eq!(rows[PUBLIC_ARRAY_LIMIT]["content"][PUBLIC_ARRAY_LIMIT]["text"], "后续补充");
        assert_eq!(rows[PUBLIC_ARRAY_LIMIT]["content"][PUBLIC_ARRAY_LIMIT + 1]["path"], "新附件.png");
        assert_eq!(rows[PUBLIC_ARRAY_LIMIT + 1]["text"], "最终回复");
        assert_eq!(rows[PUBLIC_ARRAY_LIMIT + 2]["review"], "审查结果");
        assert_eq!(rows.last().unwrap()["id"], "compact");
        assert!(!display.to_string().contains("private"));
    }

    #[test]
    fn parses_latest_context_usage_from_rollout_jsonl() {
        let jsonl = r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":1200},"model_context_window":200000}}}
{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":45678},"model_context_window":258000}}}"#;
        let usage = parse_latest_context_usage_jsonl(jsonl).unwrap();
        assert_eq!(usage["last"]["totalTokens"], 45678);
        assert_eq!(usage["modelContextWindow"], 258000);
    }
}
