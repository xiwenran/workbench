use super::{echo_hooks, echo_rules, index, is_thread_id, public_value};
use crate::{backend::Engine, codex::AppServer, workspace::write_json};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, ErrorKind, Read},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

const REVIEW_TEXT: &str = "请只依据本会话已保存的消息核对上次进度，说明已有结果、仍需核实的执行结果和下一步建议。对结果未知的写入、上传、发布或删除保留未知。本轮只回复核对结果，后续操作等待本人在新消息中确认。";
const CONTINUE_TEXT: &str = "请从本会话已保存的进度继续这次中断的任务，先核对已经完成的内容。本轮沿用只读权限。需要写入、上传、发布、删除或执行其他有副作用的操作时，先说明并等待本人明确确认。";

#[derive(Clone, Copy, PartialEq, Eq)]
enum RecoveryMode {
    Review,
    Continue,
}

pub(super) fn supports_runtime(engine: &Engine) -> bool {
    matches!(engine.runtime.version(), "0.163.0" | "0.169.1")
}

pub fn resume(
    engine: &Engine,
    id: &str,
    requested: &Value,
    closing: &AtomicBool,
) -> Result<Value, String> {
    if closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，未发送恢复请求".into());
    }
    if !supports_runtime(engine) {
        return Err("当前内置引擎的会话恢复权限尚未验证".into());
    }
    let path = engine.app_data.join("conversation-recovery.json");
    let mut rows = records(&path)?;
    let row = rows
        .iter_mut()
        .find(|row| row["id"] == id && row["stopped"] != true)
        .ok_or("这条会话已处理或没有可核对的回合")?;
    if row["rustReviewPending"] == true {
        return Err("上次提交状态未确认，请打开原会话核对".into());
    }
    let thread_id = row["threadId"].as_str().unwrap().to_owned();
    let links = index::links(engine)?;
    let link = links
        .get(&thread_id)
        .filter(|link| eligible_link(row, link))
        .ok_or("会话工作目录已变化，无法核对")?;
    if !supported_legacy_link(link) {
        return Err("此会话绑定的工作规则尚未迁移，请打开原会话查看进度".into());
    }
    let instructions = echo_rules::instructions(engine, link)?;
    let cwd = row["cwd"].as_str().unwrap();
    if dunce::canonicalize(cwd).is_err() || !Path::new(cwd).is_dir() {
        return Err("原会话工作目录不可用".into());
    }
    let server = engine.server()?;
    let (thread, ready) = read_recovery_target(&server, row, link)?;
    let mode = match requested.as_str() {
        Some("review") => RecoveryMode::Review,
        Some("continue") if ready => RecoveryMode::Continue,
        Some("continue") => return Err("原回合需要先核对，请刷新恢复提醒".into()),
        None if requested.is_null() && ready => RecoveryMode::Continue,
        None if requested.is_null() => RecoveryMode::Review,
        _ => return Err("恢复方式无效".into()),
    };
    verify_history_tools(engine, &thread, row)?;
    let review = mode == RecoveryMode::Review;
    let effective = server.request("config/read", json!({"cwd":cwd,"includeLayers":true}))?;
    let (mut config, approval, text) = if review {
        (
            recovery_config(&server, &effective["config"], true)?,
            "never",
            REVIEW_TEXT,
        )
    } else {
        verify_continuation_profile(&server, cwd)?;
        (
            recovery_config(&server, &effective["config"], false)?,
            "on-request",
            CONTINUE_TEXT,
        )
    };
    if review {
        echo_hooks::verify_binding(engine, &row["cwd"], &link["echoHooks"])?;
    } else {
        echo_hooks::configure(engine, &server, cwd, &mut config, &link["echoHooks"])?;
    }
    verify_recovery_target(engine, &server, row, link, mode)?;
    if closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，未发送恢复请求".into());
    }
    let unload = server.request("thread/unsubscribe", json!({"threadId":thread_id}))?;
    if !matches!(
        unload["status"].as_str(),
        Some("unsubscribed" | "notLoaded")
    ) {
        return Err("原会话未确认卸载，未重新加载配置".into());
    }
    verify_recovery_target(engine, &server, row, link, mode)?;
    let mut params = json!({"threadId":thread_id,
        "modelProvider":link["provider"].as_str().unwrap_or("openai"),
        "excludeTurns":true,"sandbox":"read-only","approvalPolicy":approval,"approvalsReviewer":"user",
        "config":config});
    if engine.runtime.version() == "0.163.0" {
        params["deferGoalContinuation"] = true.into();
    }
    if let Some(instructions) = &instructions {
        params["developerInstructions"] = instructions.as_str().into();
    }
    let resumed = server.request("thread/resume", params)?;
    if !matches_thread(&resumed["thread"], link)
        || !idle(&resumed["thread"])
        || resumed["sandbox"]["type"] != "readOnly"
        || resumed["sandbox"]["networkAccess"] != false
        || resumed["approvalPolicy"] != approval
        || resumed["approvalsReviewer"] != "user"
    {
        return Err("原生引擎未确认只读、禁联网的恢复策略".into());
    }
    if review {
        let tools = server.request(
            "mcpServerStatus/list",
            json!({"threadId":thread_id,"detail":"full"}),
        )?;
        if !tools["nextCursor"].is_null()
            || !tools["data"].as_array().is_some_and(|servers| {
                servers.iter().all(|server| {
                    server["tools"]
                        .as_object()
                        .is_some_and(|tools| tools.is_empty())
                })
            })
        {
            return Err("原会话仍有外部工具入口，未发送进度核对".into());
        }
    }
    verify_recovery_target(engine, &server, row, link, mode)?;

    // Persist intent before submitting so an unclear transport result cannot duplicate a turn.
    if closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，未发送恢复请求".into());
    }
    let mut replacement = row.clone();
    let position = rows.iter().position(|row| row["id"] == id).unwrap();
    rows[position]["rustReviewPending"] = true.into();
    write_json(&path, &json!(rows)).map_err(|error| error.to_string())?;
    let mut params = json!({"threadId":thread_id,"approvalPolicy":approval,"approvalsReviewer":"user",
        "input":[{"type":"text","text":text,"text_elements":[]}]});
    if let Some(instructions) = &instructions {
        echo_rules::attach_turn_context(&mut params, instructions);
    }
    if review {
        params["environments"] = json!([]);
        params["sandboxPolicy"] = json!({"type":"readOnly","networkAccess":false});
    } else {
        params["permissions"] = ":read-only".into();
    }
    let result = if closing.load(Ordering::Acquire) {
        rows[position] = replacement;
        write_json(&path, &json!(rows)).map_err(|_| "恢复记录未能更新，请打开原会话查看")?;
        return Err("工作台正在关闭，未发送恢复请求".into());
    } else {
        match server.request("turn/start", params) {
            Ok(result) => result,
            Err(message)
                if rejected_before_start(&message)
                    && read_recovery_target(&server, &replacement, link).is_ok() =>
            {
                rows[position] = replacement;
                write_json(&path, &json!(rows))
                    .map_err(|_| "恢复记录未能更新，请打开原会话查看")?;
                return Err(message);
            }
            Err(_) => return Err("恢复提交状态未确认，请打开原会话查看".into()),
        }
    };
    let turn = result["turn"]["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("原生引擎未确认恢复回合编号，请打开原会话查看")?;
    server.track_turn(&thread_id, turn, false);
    replacement["id"] = uuid::Uuid::new_v4().to_string().into();
    replacement["turnId"] = turn.into();
    replacement["processId"] = server.pid().into();
    replacement["review"] = true.into();
    rows[position] = replacement;
    write_json(&path, &json!(rows)).map_err(|_| "恢复回合已发出，请打开原会话查看")?;
    Ok(json!({"threadId":thread_id,"turnId":turn}))
}

pub(super) fn mark_stopped(engine: &Engine, thread: &str, turn: &str) -> Result<(), String> {
    let path = engine.app_data.join("conversation-recovery.json");
    let mut rows = records(&path)?;
    if let Some(row) = rows
        .iter_mut()
        .find(|row| row["threadId"] == thread && row["turnId"] == turn)
    {
        row["stopped"] = true.into();
        write_json(&path, &json!(rows)).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(super) fn idle(thread: &Value) -> bool {
    matches!(
        thread["status"]
            .as_str()
            .or_else(|| thread["status"]["type"].as_str()),
        Some("idle" | "notLoaded")
    )
}

fn read_recovery_target(
    server: &AppServer,
    row: &Value,
    link: &Value,
) -> Result<(Value, bool), String> {
    let id = &row["threadId"];
    let current = server.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    let thread = current["thread"].clone();
    let latest = server.request(
        "thread/turns/list",
        json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}),
    )?;
    let turn = &latest["data"][0];
    if !reviewable_turn(row, &thread, turn, link) {
        return Err("会话已变化或仍在运行，请打开原会话核对".into());
    }
    let ready = classify(row, &thread, turn, link) == "ready";
    Ok((thread, ready))
}

fn verify_recovery_target(
    engine: &Engine,
    server: &AppServer,
    row: &Value,
    link: &Value,
    mode: RecoveryMode,
) -> Result<(), String> {
    let (thread, ready) = read_recovery_target(server, row, link)?;
    if mode == RecoveryMode::Continue && !ready {
        return Err("恢复记录已变化，请刷新恢复提醒".into());
    }
    verify_history_tools(engine, &thread, row)
}

fn rejected_before_start(message: &str) -> bool {
    message
        .strip_prefix("Codex ")
        .and_then(|message| message.split_once(": "))
        .is_some_and(|(code, _)| matches!(code, "-32600" | "-32601" | "-32602"))
}

fn verify_continuation_profile(server: &AppServer, cwd: &str) -> Result<(), String> {
    let profiles = server.request("permissionProfile/list", json!({"cwd":cwd}))?;
    if !profiles["data"].as_array().is_some_and(|profiles| {
        profiles
            .iter()
            .any(|profile| profile["id"] == ":read-only" && profile["allowed"] == true)
    }) {
        return Err("当前运行要求不允许旧会话使用只读权限续做".into());
    }
    Ok(())
}

pub(super) fn verify_history_tools(
    engine: &Engine,
    thread: &Value,
    row: &Value,
) -> Result<(), String> {
    let tools = history_tools(engine, thread, row)?;
    if !tools.is_null() && !tools.as_array().is_some_and(Vec::is_empty) {
        return Err("原会话注册了宿主工具，请打开原会话查看进度".into());
    }
    Ok(())
}

pub(super) fn history_tools(engine: &Engine, thread: &Value, row: &Value) -> Result<Value, String> {
    let id = row["threadId"].as_str().ok_or("原会话编号无效")?;
    let cwd = row["cwd"].as_str().ok_or("原会话目录无效")?;
    let path = thread["path"]
        .as_str()
        .map(Path::new)
        .ok_or("原会话日志身份无法核对")?;
    let root = ["sessions", "archived_sessions"]
        .into_iter()
        .map(|name| engine.codex_home.join(name))
        .find(|root| path.starts_with(root))
        .ok_or("原会话日志超出托管目录")?;
    let mut payload = first_rollout_payload(&root, path, id, cwd)
        .ok_or("原会话日志元数据无法核对")?;
    Ok(payload["dynamic_tools"].take())
}

fn reviewable_turn(row: &Value, thread: &Value, turn: &Value, link: &Value) -> bool {
    matches_thread(thread, link)
        && idle(thread)
        && row["turnId"].is_string()
        && turn["id"] == row["turnId"]
        && matches!(
            turn["status"].as_str(),
            Some("failed" | "interrupted" | "cancelled" | "inProgress")
        )
        && (turn["status"] != "inProgress"
            || row["processId"]
                .as_u64()
                .is_none_or(|pid| process_exited(pid as u32)))
}

pub(super) fn supported_legacy_link(link: &Value) -> bool {
    link["rustReadOnly"] != true && link["rustWorkspaceWrite"].is_null() && link["hostTaskTools"].is_null()
}

pub(crate) fn recovery_config(
    server: &AppServer,
    effective: &Value,
    review: bool,
) -> Result<Value, String> {
    let effective = effective.as_object().ok_or("无法读取原会话的工具配置")?;
    let mut config = json!({});
    let mut defaults = HashMap::new();
    if review {
        config["web_search"] = "disabled".into();
    } else {
        defaults = feature_defaults(server)?;
        let web = if let Some(web) = effective.get("web_search").filter(|value| !value.is_null()) {
            web.as_str()
                .filter(|value| matches!(*value, "disabled" | "cached" | "indexed" | "live"))
                .ok_or("原会话网页搜索配置格式不符")?
        } else if effective
            .get("features")
            .is_some_and(|flags| flags["web_search_request"] == true)
        {
            "live"
        } else {
            "cached"
        };
        config["web_search"] = web.into();
    }
    let declared = effective.get("features").filter(|value| !value.is_null());
    if !review && declared.is_some_and(|features| !features.is_object()) {
        return Err("原会话工具开关格式不符".into());
    }
    for feature in [
        "image_generation",
        "imagegenext",
        "shell_tool",
        "unified_exec",
        "apply_patch_freeform",
        "view_image",
        "multi_agent",
        "multi_agent_v2",
        "multi_agent_mode",
        "collab",
        "enable_fanout",
        "js_repl",
        "code_mode",
        "code_mode_host",
        "code_mode_only",
        "apps",
        "connectors",
        "plugins",
        "recommended_plugins",
        "remote_plugin",
        "skill_mcp_dependency_install",
        "skill_env_var_dependency_prompt",
        "request_permissions_tool",
        "request_permissions",
        "browser_use",
        "browser_use_external",
        "computer_use",
        "in_app_browser",
        "web_search",
        "web_search_request",
        "web_search_cached",
        "standalone_web_search",
        "search_tool",
        "tool_suggest",
        "tool_search",
        "workspace_dependencies",
        "deferred_executor",
        "deferred_tool_world_state",
        "sleep_tool",
        "memory_tool",
        "external_agent_memory_import",
        "in_app_local_automation",
        "remote_control",
        "worktrees",
        "codex_git_commit",
        "goals",
        "agent_message_board",
        "hooks",
        "codex_hooks",
    ] {
        let enabled = if review || feature == "goals" {
            Some(false)
        } else {
            match declared
                .and_then(|flags| flags.get(feature))
                .filter(|value| !value.is_null())
            {
                Some(value) => Some(value.as_bool().ok_or("原会话工具开关格式不符")?),
                None => defaults.get(feature).copied(),
            }
        };
        if let Some(enabled) = enabled {
            config[format!("features.{feature}")] = enabled.into();
        }
    }
    for table in ["mcp_servers", "plugins"] {
        let mut tools = serde_json::Map::new();
        if let Some(entries) = effective.get(table) {
            for (name, entry) in entries.as_object().ok_or("原会话工具配置格式不符")? {
                let mut declaration = entry.as_object().ok_or("原会话工具声明格式不符")?.clone();
                declaration.retain(|_, value| !value.is_null());
                if review {
                    declaration.insert("enabled".into(), false.into());
                }
                tools.insert(name.clone(), Value::Object(declaration));
            }
        }
        config[table] = tools.into();
    }
    Ok(config)
}

fn feature_defaults(server: &AppServer) -> Result<HashMap<String, bool>, String> {
    let error = "无法核对原生工具开关清单";
    let mut features = HashMap::new();
    let mut cursors = HashSet::new();
    let mut query = json!({"limit":200});
    loop {
        let page = server.request("experimentalFeature/list", query.clone())?;
        for row in page["data"].as_array().ok_or(error)? {
            features.insert(
                row["name"].as_str().ok_or(error)?.to_owned(),
                row["enabled"].as_bool().ok_or(error)?,
            );
        }
        if page["nextCursor"].is_null() {
            return Ok(features);
        }
        let cursor = page["nextCursor"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(error)?;
        if cursors.len() >= 20 || !cursors.insert(cursor.to_owned()) {
            return Err(error.into());
        }
        query["cursor"] = cursor.into();
    }
}

pub fn list(engine: &Engine) -> Result<Value, String> {
    let path = engine.app_data.join("conversation-recovery.json");
    let mut records = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == ErrorKind::NotFound => seed_legacy(engine, &path)?,
        _ => records(&path)?,
    };
    records.sort_by(|a, b| b["startedAt"].as_str().cmp(&a["startedAt"].as_str()));
    if records.is_empty() {
        return Ok(json!([]));
    }
    list_candidates(engine, &records)
}

pub fn dismiss(engine: &Engine, ids: &Value) -> Result<Value, String> {
    let ids = ids
        .as_array()
        .filter(|ids| (1..=200).contains(&ids.len()))
        .ok_or("请选择有效的本次恢复提醒")?;
    let mut requested = HashSet::new();
    for id in ids {
        let id = id
            .as_str()
            .filter(|id| recovery_id(id))
            .ok_or("请选择有效的本次恢复提醒")?;
        if !requested.insert(id) {
            return Err("请选择有效的本次恢复提醒".into());
        }
    }
    let path = engine.app_data.join("conversation-recovery.json");
    let mut records = records(&path)?;
    let links = index::links(engine)?;
    let mut dismissed = HashSet::new();
    records.retain(|row| {
        let id = row["id"].as_str().unwrap();
        let thread = row["threadId"].as_str().unwrap();
        let can_dismiss = requested.contains(id)
            && row["stopped"] != true
            && links
                .get(thread)
                .is_some_and(|link| eligible_link(row, link));
        if can_dismiss {
            dismissed.insert(id.to_owned());
        }
        !can_dismiss
    });
    if !dismissed.is_empty() {
        write_json(&path, &json!(records)).map_err(|error| error.to_string())?;
    }
    Ok(
        json!({"dismissed":ids.iter().filter(|id| dismissed.contains(id.as_str().unwrap())).collect::<Vec<_>>()}),
    )
}

pub(crate) fn recovery_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn records(path: &Path) -> Result<Vec<Value>, String> {
    let records = index::json_array(path, "会话恢复记录")?;
    let mut seen = HashSet::new();
    for row in &records {
        for field in ["id", "epoch", "threadId", "cwd", "startedAt"] {
            if !row[field].as_str().is_some_and(|value| !value.is_empty()) {
                return Err("会话恢复记录格式错误".into());
            }
        }
        if !is_thread_id(row["threadId"].as_str().unwrap())
            || !seen.insert(row["id"].as_str().unwrap())
            || row.get("processId").is_some_and(|value| {
                !value
                    .as_u64()
                    .is_some_and(|pid| (1..=i32::MAX as u64).contains(&pid))
            })
            || row.get("turnId").is_some_and(|value| !value.is_string())
            || ["review", "stopped"]
                .iter()
                .any(|field| row.get(field).is_some_and(|value| !value.is_boolean()))
        {
            return Err("会话恢复记录格式错误".into());
        }
    }
    Ok(records)
}

fn seed_legacy(engine: &Engine, path: &Path) -> Result<Vec<Value>, String> {
    let links = index::links(engine)?;
    if !links.values().any(ordinary_conversation) {
        write_json(path, &json!([])).map_err(|error| error.to_string())?;
        return Ok(Vec::new());
    }
    let mut query = HashMap::from([("archived".into(), "0".into()), ("scan".into(), "1".into())]);
    let mut seen_cursors = HashSet::new();
    let mut seen_threads = HashSet::new();
    let mut rows = Vec::new();
    loop {
        let page = index::list(engine, &query)?;
        for listed in page["threads"].as_array().into_iter().flatten() {
            let Some(id) = listed["id"].as_str().filter(|id| is_thread_id(id)) else {
                continue;
            };
            let Some(link) = links.get(id).filter(|link| ordinary_conversation(link)) else {
                continue;
            };
            if !seen_threads.insert(id.to_owned()) {
                continue;
            }
            let native =
                engine.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
            let thread = &native["thread"];
            if !matches_thread(thread, link) {
                continue;
            }
            let latest = engine.request(
                "thread/turns/list",
                json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}),
            )?;
            let turn = &latest["data"][0];
            if !matches!(turn["status"].as_str(), Some("inProgress" | "interrupted")) {
                continue;
            }
            let (Some(file), Some(cwd), Some(turn_id)) = (
                thread["path"].as_str(),
                link["cwd"].as_str(),
                turn["id"].as_str(),
            ) else {
                continue;
            };
            if let Some(started) = unfinished_started(
                &engine.codex_home.join("sessions"),
                Path::new(file),
                id,
                cwd,
                turn_id,
            ) {
                rows.push(
                    json!({"id":uuid::Uuid::new_v4().to_string(),"epoch":"legacy","threadId":id,
                    "cwd":cwd,"startedAt":started,"turnId":turn_id,"review":true}),
                );
            }
        }
        let Some(cursor) = page["nextCursor"].as_str() else {
            break;
        };
        if !seen_cursors.insert(cursor.to_owned()) {
            return Err("会话分页返回重复游标，请刷新列表".into());
        }
        query.insert("cursor".into(), cursor.into());
    }
    write_json(path, &json!(rows)).map_err(|error| error.to_string())?;
    Ok(rows)
}

fn unfinished_started(
    root: &Path,
    path: &Path,
    id: &str,
    cwd: &str,
    turn_id: &str,
) -> Option<String> {
    let (file, identity) = open_rollout(root, path, id)?;
    let original = file.metadata().ok()?;
    if original.len() > 64 * 1024 * 1024 {
        return None;
    }
    let mut reader = BufReader::new((&file).take(original.len()));
    let mut line = Vec::new();
    rollout_payload(&mut reader, id, cwd)?;
    let mut started = None;
    loop {
        line.clear();
        if (&mut reader)
            .take(16 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut line)
            .ok()?
            == 0
        {
            break;
        }
        if line.last() != Some(&b'\n') {
            return None;
        }
        let row: Value = serde_json::from_slice(&line).ok()?;
        let payload = &row["payload"];
        if row["type"] != "event_msg" {
            continue;
        }
        let this_turn = payload["turn_id"] == turn_id;
        match payload["type"].as_str() {
            Some("task_started" | "turn_started") => {
                started = row["timestamp"]
                    .as_str()
                    .filter(|value| {
                        this_turn
                            && time::OffsetDateTime::parse(
                                value,
                                &time::format_description::well_known::Rfc3339,
                            )
                            .is_ok()
                    })
                    .map(str::to_owned);
            }
            Some(
                "task_complete" | "task_completed" | "turn_complete" | "turn_completed"
                | "turn_aborted" | "task_interrupted" | "task_failed",
            ) if this_turn || payload["turn_id"].is_null() => started = None,
            _ => (),
        }
    }
    let (current, current_identity) = open_rollout(root, path, id)?;
    let metadata = current.metadata().ok()?;
    if current_identity != identity
        || metadata.len() != original.len()
        || metadata.modified().ok()? != original.modified().ok()?
    {
        return None;
    }
    started
}

pub(super) fn open_rollout(
    root: &Path,
    path: &Path,
    id: &str,
) -> Option<(fs::File, crate::file_identity::Identity)> {
    use crate::file_identity::{identify, open_read_only};
    let name = path.file_name()?.to_str()?;
    if !path.starts_with(root)
        || !name.starts_with("rollout-")
        || !name.ends_with(&format!("{id}.jsonl"))
        || dunce::canonicalize(path).ok()? != path
    {
        return None;
    }
    let file = open_read_only(path).ok()?;
    let identity = identify(&file).ok()?;
    if !file.metadata().ok()?.is_file() || identity.links != 1 {
        return None;
    }
    Some((file, identity))
}

pub(super) fn rollout_payload(reader: &mut impl BufRead, id: &str, cwd: &str) -> Option<Value> {
    let mut line = Vec::new();
    reader
        .take(16 * 1024 * 1024 + 1)
        .read_until(b'\n', &mut line)
        .ok()?;
    if line.last() != Some(&b'\n') {
        return None;
    }
    let mut record: Value = serde_json::from_slice(&line).ok()?;
    if record["type"] != "session_meta"
        || record["payload"]["id"] != id
        || record["payload"]["cwd"] != cwd
    {
        return None;
    }
    Some(record["payload"].take())
}

fn first_rollout_payload(root: &Path, path: &Path, id: &str, cwd: &str) -> Option<Value> {
    let (file, identity) = open_rollout(root, path, id)?;
    let payload = rollout_payload(&mut BufReader::new(file), id, cwd)?;
    let (_, current_identity) = open_rollout(root, path, id)?;
    (current_identity == identity).then_some(payload)
}

fn list_candidates(engine: &Engine, records: &[Value]) -> Result<Value, String> {
    let links = index::links(engine)?;
    let mut candidates = Vec::new();
    for row in records {
        let id = row["threadId"].as_str().unwrap();
        let Some(link) = links.get(id).filter(|link| eligible_link(row, link)) else {
            continue;
        };
        if row["stopped"] == true {
            continue;
        }
        let mut title = row["cwd"]
            .as_str()
            .and_then(|cwd| Path::new(cwd).file_name())
            .and_then(|name| name.to_str())
            .unwrap_or("会话")
            .to_owned();
        let mut state = "review";
        let mut reason = "会话状态暂无法核对，请打开会话查看。";
        let mut unavailable = None;
        let mut can_review = false;
        if let Ok(native) =
            engine.request("thread/read", json!({"threadId":id,"includeTurns":false}))
        {
            let thread = &native["thread"];
            if !matches_thread(thread, link) {
                continue;
            }
            if let Some(name) = ["name", "preview"]
                .iter()
                .filter_map(|field| thread[field].as_str())
                .map(str::trim)
                .find(|name| !name.is_empty())
            {
                title = name
                    .lines()
                    .next()
                    .unwrap_or("会话")
                    .chars()
                    .take(80)
                    .collect();
            }
            if let Ok(turns) = engine.request(
                "thread/turns/list",
                json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}),
            ) {
                let turn = &turns["data"][0];
                state = classify(row, thread, turn, link);
                reason = match state {
                    "done" => continue,
                    "running" => "仍在运行，可以打开查看。",
                    "ready" => "上轮中断，可以从已保存进度继续。",
                    _ => "执行结果或回合状态需要核对，请打开会话查看。",
                };
                if row["rustReviewPending"] != true
                    && supported_legacy_link(link)
                    && reviewable_turn(row, thread, turn, link)
                {
                    match echo_rules::instructions(engine, link).and_then(|_| {
                        echo_hooks::verify_binding(engine, &link["cwd"], &link["echoHooks"])
                    }) {
                        Ok(()) => can_review = true,
                        Err(message) => unavailable = Some(message),
                    }
                }
            }
        }
        candidates.push(json!({"id":row["id"],"threadId":id,"cwd":row["cwd"],"title":public_value(&title.into(), 0),
            "startedAt":row["startedAt"],"state":state,"reason":unavailable.as_deref().unwrap_or(reason),"canReview":can_review}));
    }
    Ok(json!(candidates))
}

fn eligible_link(row: &Value, link: &Value) -> bool {
    row["cwd"] == link["cwd"] && ordinary_conversation(link)
}

pub(super) fn ordinary_conversation(link: &Value) -> bool {
    [
        "hostTask",
        "collaboration",
        "controllerContinuation",
        "preparation",
        "chatAnalysis",
        "taskId",
        "workflowKind",
        "continuousWorkflow",
        "goalOwned",
    ]
    .iter()
    .all(|field| matches!(&link[field], Value::Null | Value::Bool(false)))
}

pub(super) fn matches_thread(thread: &Value, link: &Value) -> bool {
    thread["id"] == link["threadId"]
        && thread["cwd"] == link["cwd"]
        && thread["modelProvider"].as_str() == Some(link["provider"].as_str().unwrap_or("openai"))
}

fn classify(row: &Value, thread: &Value, turn: &Value, link: &Value) -> &'static str {
    if row["turnId"].as_str().is_none() || turn["id"] != row["turnId"] {
        return "review";
    }
    let status = thread["status"]
        .as_str()
        .or_else(|| thread["status"]["type"].as_str());
    let turn_status = turn["status"].as_str();
    if turn_status == Some("completed") {
        return "done";
    }
    if status == Some("active") && turn_status == Some("inProgress") {
        return "running";
    }
    if row["review"] == true
        || has_unresolved_operations(link)
        || !matches!(status, Some("idle" | "notLoaded"))
        || !matches!(turn_status, Some("interrupted" | "inProgress"))
        || !turn["items"].as_array().is_some_and(|items| {
            items.iter().any(|item| item["type"] == "userMessage")
                && items.iter().all(|item| {
                    matches!(
                        item["type"].as_str(),
                        Some("userMessage" | "agentMessage" | "reasoning" | "plan")
                    )
                })
        })
        || !row["processId"]
            .as_u64()
            .is_some_and(|pid| process_exited(pid as u32))
    {
        return "review";
    }
    "ready"
}

pub(super) fn has_unresolved_operations(link: &Value) -> bool {
    let operations = &link["researchUnresolvedOperations"];
    !(operations.is_null() || operations.as_array().is_some_and(Vec::is_empty))
}

#[cfg(unix)]
pub(crate) fn process_exited(pid: u32) -> bool {
    // Signal zero tests process existence without sending a signal.
    (unsafe { libc::kill(pid as i32, 0) }) == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(windows)]
pub(crate) fn process_exited(pid: u32) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER},
        System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    // A denied query leaves the process state unknown. PID zero has been rejected.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return unsafe { GetLastError() } == ERROR_INVALID_PARAMETER;
    }
    unsafe { CloseHandle(handle) };
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_log_requires_a_complete_unfinished_matching_turn() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let id = "00000000-0000-4000-8000-000000000001";
        let cwd = root.to_str().unwrap();
        let file = root.join(format!("rollout-fixture-{id}.jsonl"));
        let timestamp = "2026-11-18T00:00:00.000Z";
        let meta = json!({"type":"session_meta","payload":{"id":id,"cwd":cwd}});
        let start = json!({"type":"event_msg","timestamp":timestamp,"payload":{"type":"task_started","turn_id":"turn"}});
        let stop = json!({"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"turn"}});
        fs::write(&file, format!("{meta}\n{start}\n")).unwrap();
        assert_eq!(
            unfinished_started(&root, &file, id, cwd, "turn").as_deref(),
            Some(timestamp)
        );
        assert_eq!(
            unfinished_started(&root, &file, id, "/wrong-cwd", "turn"),
            None
        );
        assert_eq!(
            unfinished_started(&root, &file, id, cwd, "other-turn"),
            None
        );
        fs::write(&file, format!("{meta}\n{start}")).unwrap();
        assert_eq!(unfinished_started(&root, &file, id, cwd, "turn"), None);
        fs::write(&file, format!("{meta}\n{start}\n{stop}\n")).unwrap();
        assert_eq!(unfinished_started(&root, &file, id, cwd, "turn"), None);
    }

    #[test]
    fn review_is_preserved_for_unknown_or_effectful_turns() {
        let mut row = json!({"turnId":"turn", "processId":std::process::id()});
        let thread = json!({"status":{"type":"idle"}});
        let mut turn =
            json!({"id":"turn", "status":"interrupted", "items":[{"type":"userMessage"}]});
        let link = json!({});
        assert_eq!(classify(&row, &thread, &turn, &link), "review");
        row["processId"] = i32::MAX.into();
        assert_eq!(classify(&row, &thread, &turn, &link), "ready");
        turn["items"][0]["type"] = "commandExecution".into();
        assert_eq!(classify(&row, &thread, &turn, &link), "review");
        turn["status"] = "inProgress".into();
        assert_eq!(
            classify(&row, &json!({"status":"active"}), &turn, &link),
            "running"
        );
        turn["status"] = "completed".into();
        assert_eq!(classify(&row, &thread, &turn, &link), "done");
        turn["id"] = "replaced".into();
        assert_eq!(classify(&row, &thread, &turn, &link), "review");
    }
}
