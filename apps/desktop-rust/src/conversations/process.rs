use super::{
    index, public_text,
    recovery::{open_rollout, rollout_payload},
};
use crate::backend::Engine;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};

const PAGE_SIZE: usize = 20;
const MAX_RECORD_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) fn valid_turn_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control)
}

pub(super) fn log_root(engine: &Engine, path: &Value) -> Option<PathBuf> {
    let path = Path::new(path.as_str()?);
    ["sessions", "archived_sessions"]
        .into_iter()
        .map(|name| engine.codex_home.join(name))
        .find(|root| path.starts_with(root))
}

pub(crate) fn read(
    engine: &Engine,
    thread: &str,
    turn: &str,
    cursor: Option<&str>,
) -> Result<Value, String> {
    let offset = cursor
        .map(|value| value.parse::<usize>().map_err(|_| "执行明细分页位置无效"))
        .transpose()?
        .unwrap_or(0);
    let server = engine.server()?;
    let metadata = server.request(
        "thread/read",
        json!({"threadId":thread,"includeTurns":false}),
    )?;
    if metadata["thread"]["id"] != thread
        || index::links(engine)?
            .get(thread)
            .is_some_and(|link| link["cwd"] != metadata["thread"]["cwd"])
    {
        return Err("原生会话归属不符".into());
    }
    let root = log_root(engine, &metadata["thread"]["path"]).ok_or("原生会话日志超出托管目录")?;
    let path = Path::new(
        metadata["thread"]["path"]
            .as_str()
            .ok_or("原生会话日志不可用")?,
    );
    let cwd = metadata["thread"]["cwd"]
        .as_str()
        .ok_or("原生会话目录不可用")?;
    let (file, identity) = open_rollout(&root, path, thread).ok_or("原生会话日志身份无法核对")?;
    let length = file.metadata().map_err(|_| "原生会话日志不可用")?.len();
    let mut log = BufReader::new(file.take(length));
    rollout_payload(&mut log, thread, cwd).ok_or("原生会话日志归属不符")?;
    let (rows, next) = read_page(&mut log, turn, offset)?;
    let (current, current_id) = open_rollout(&root, path, thread).ok_or("原生会话日志已变化")?;
    if current_id != identity
        || current.metadata().map_err(|_| "原生会话日志不可用")?.len() < length
    {
        return Err("原生会话日志已变化，请刷新".into());
    }
    Ok(json!({"threadId":thread,"turnId":turn,"items":rows,"nextCursor":next}))
}

fn read_page(
    log: &mut impl BufRead,
    turn: &str,
    offset: usize,
) -> Result<(Vec<Value>, Option<String>), String> {
    let mut line = Vec::new();
    let mut rows = Vec::<Value>::new();
    let mut calls = HashMap::new();
    let mut count = 0usize;
    let mut active = false;
    loop {
        line.clear();
        if (&mut *log)
            .take(MAX_RECORD_BYTES + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| "原生会话日志读取失败")?
            == 0
        {
            break;
        }
        if line.last() != Some(&b'\n') {
            if line.len() as u64 > MAX_RECORD_BYTES {
                return Err("原生会话单条记录过大".into());
            }
            break;
        }
        let row: Value = serde_json::from_slice(&line).map_err(|_| "原生会话日志格式无效")?;
        let payload = &row["payload"];
        let kind = payload["type"].as_str();
        if row["type"] == "turn_context"
            || row["type"] == "event_msg" && matches!(kind, Some("task_started" | "turn_started"))
        {
            let id = payload["turn_id"].as_str();
            if active && id != Some(turn) {
                break;
            }
            active = id == Some(turn);
            continue;
        }
        if !active {
            continue;
        }
        if row["type"] == "event_msg"
            && matches!(
                kind,
                Some(
                    "task_complete"
                        | "task_completed"
                        | "turn_complete"
                        | "turn_completed"
                        | "turn_aborted"
                        | "task_interrupted"
                        | "task_failed"
                )
            )
            && (payload["turn_id"].is_null() || payload["turn_id"] == turn)
        {
            break;
        }
        if row["type"] != "response_item" {
            continue;
        }
        let Some(id) = payload["call_id"].as_str().filter(|id| valid_turn_id(id)) else {
            continue;
        };
        match kind {
            Some("function_call" | "custom_tool_call") => {
                let Some(name) = payload["name"].as_str().filter(|name| valid_turn_id(name)) else {
                    continue;
                };
                if count >= offset && rows.len() < PAGE_SIZE {
                    calls.insert(id.to_owned(), rows.len());
                    rows.push(
                        json!({"id":id,"kind":operation_kind(name),"name":public_text(name)}),
                    );
                }
                count += 1;
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                if let Some(index) = calls.get(id) {
                    rows[*index]["status"] = "returned".into();
                    if let Some(exit) = payload["output"].as_str().and_then(exit_code) {
                        rows[*index]["exitCode"] = exit.into();
                        rows[*index]["status"] =
                            if exit == 0 { "completed" } else { "failed" }.into();
                    }
                }
            }
            _ => (),
        }
    }
    let next = offset
        .checked_add(PAGE_SIZE)
        .filter(|next| *next < count)
        .map(|next| next.to_string());
    Ok((rows, next))
}

fn operation_kind(name: &str) -> &'static str {
    match name {
        "exec_command" | "shell_command" | "write_stdin" => "commandExecution",
        "apply_patch" => "fileChange",
        "spawn_agent" | "send_input" | "wait_agent" => "collabAgentToolCall",
        "web_search" | "web.run" => "webSearch",
        "imagegen" | "image_gen" => "imageGeneration",
        _ if name.starts_with("mcp__") => "mcpToolCall",
        _ => "dynamicToolCall",
    }
}

fn exit_code(output: &str) -> Option<i64> {
    let mut lines = output.lines();
    if !lines.next()?.starts_with("Chunk ID: ") || !lines.next()?.starts_with("Wall time: ") {
        return None;
    }
    lines
        .next()?
        .strip_prefix("Process exited with code ")?
        .parse()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_paging_reads_beyond_one_hundred_without_crossing_turns() {
        let mut log = Vec::new();
        let mut append = |record: Value| {
            serde_json::to_writer(&mut log, &record).unwrap();
            log.push(b'\n');
        };
        append(json!({"type":"turn_context","payload":{"turn_id":"selected"}}));
        for item in 0..=120 {
            let id = format!("call-{item}");
            append(
                json!({"type":"response_item","payload":{"type":"function_call","call_id":id,"name":"exec_command","arguments":"fixture private"}}),
            );
            append(
                json!({"type":"response_item","payload":{"type":"function_call_output","call_id":id,"output":"Chunk ID: sample\nWall time: 0s\nProcess exited with code 1\nprivate output"}}),
            );
        }
        append(json!({"type":"event_msg","payload":{"type":"task_started"}}));
        append(
            json!({"type":"response_item","payload":{"type":"function_call","call_id":"unknown-turn","name":"exec_command"}}),
        );
        append(json!({"type":"turn_context","payload":{"turn_id":"other"}}));
        append(
            json!({"type":"response_item","payload":{"type":"function_call","call_id":"other","name":"exec_command"}}),
        );
        let (page, next) = read_page(&mut log.as_slice(), "selected", 100).unwrap();
        assert_eq!(page.len(), 20);
        assert_eq!(page[0]["id"], "call-100");
        assert_eq!(page[0]["exitCode"], 1);
        let (last, end) = read_page(
            &mut log.as_slice(),
            "selected",
            next.unwrap().parse().unwrap(),
        )
        .unwrap();
        assert_eq!(last.len(), 1);
        assert_eq!(last[0]["id"], "call-120");
        assert!(end.is_none());
        assert!(!json!(page).to_string().contains("private"));
    }
}
