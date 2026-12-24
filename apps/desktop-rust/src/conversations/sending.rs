use super::{index, is_thread_id};
use crate::{
    backend::{ActiveTurn, Engine},
    local_cli::{self, CliId, TurnOverrides},
    workspace::Workspace,
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    ReadOnly,
    Request,
    Auto,
}

pub(crate) struct TurnError {
    pub(crate) status: u16,
    pub(crate) code: Option<&'static str>,
    pub(crate) cli: Option<&'static str>,
    pub(crate) message: String,
}

impl TurnError {
    pub(crate) fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            code: None,
            cli: None,
            message: message.into(),
        }
    }
}

pub(crate) fn requested_access(input: &Value) -> Result<Access, String> {
    match (
        input.get("access").map(Value::as_str),
        input.get("approvalMode").map(Value::as_str),
    ) {
        (None | Some(Some("read-only")), None) => Ok(Access::ReadOnly),
        (Some(Some("workspace")), None | Some(Some("request"))) => Ok(Access::Request),
        (Some(Some("workspace")), Some(Some("auto"))) => Ok(Access::Auto),
        _ => Err("会话访问范围或执行模式无效".into()),
    }
}

pub fn create(
    engine: &Engine,
    workspace: &Workspace,
    input: &Value,
    _selected: Option<&crate::file_identity::Identity>,
) -> Result<Value, String> {
    let cwd = input["cwd"]
        .as_str()
        .filter(|path| Path::new(path).is_absolute())
        .ok_or("工作目录必须是绝对路径")?;
    let cwd = dunce::canonicalize(cwd).map_err(|_| "工作目录不可用")?;
    if !cwd.is_dir() {
        return Err("工作目录不可用".into());
    }
    let path_matches = |item: &Value, field: &str| {
        item[field]
            .as_str()
            .and_then(|path| dunce::canonicalize(path).ok())
            .as_ref()
            == Some(&cwd)
    };
    let requested_project = input
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let business = workspace
        .conversation_business(&cwd, requested_project)
        .map_err(|error| error.to_string())?;
    if let Some(project) = requested_project {
        if business.is_none()
            && !workspace
                .projects()
                .map_err(|error| error.to_string())?
                .iter()
                .any(|item| item["id"].as_str() == Some(project) && path_matches(item, "path"))
        {
            return Err("项目和工作目录不匹配".into());
        }
    } else if business.is_none() {
        let is_storage_root = dunce::canonicalize(workspace.project_storage_root())
            .ok()
            .as_ref()
            == Some(&cwd);
        if !is_storage_root {
            let registered = workspace.directories().map_err(|error| error.to_string())?;
            if !registered["directories"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|item| item["status"] == "available" && path_matches(item, "cwd"))
            {
                return Err("请先登记工作目录".into());
            }
        }
    }
    let project = business
        .as_ref()
        .map(|(_, id)| id.as_str())
        .or(requested_project);
    let cli = input
        .get("cli")
        .and_then(Value::as_str)
        .and_then(CliId::from_str);
    let permission_mode = input
        .get("permissionMode")
        .or_else(|| input.get("executionMode"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    create_resolved(engine, &cwd, project, None, cli, permission_mode.as_deref())
}

pub(crate) fn open_project_draft(
    engine: &Engine,
    workspace: &Workspace,
    cwd: &Path,
    project: &str,
    submission: &str,
    source: &Value,
    text: &str,
    attachments: &[Value],
) -> Result<Value, String> {
    if !is_thread_id(submission) {
        return Err("继续编辑请求编号无效".into());
    }
    let mut origin = source.clone();
    origin["projectId"] = project.into();
    origin["submissionId"] = submission.into();
    let existing = index::load_index(&engine.app_data)?
        .into_iter()
        .find(|entry| entry["historySource"]["submissionId"] == submission);
    let mut reply = if let Some(entry) = existing {
        let id = entry["id"]
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or("会话编号无效")?;
        let record = index::read_thread_record(&engine.app_data, id)?
            .ok_or("未找到对应的会话记录")?;
        json!({
            "thread": record["thread"],
            "link": record["link"],
        })
    } else {
        create_resolved(engine, cwd, Some(project), Some(origin), None, None)?
    };
    let thread = reply["thread"]["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("会话编号无效")?;
    let stored = workspace.drafts().map_err(|error| error.to_string())?;
    let draft = if let Some(existing) = stored.get(thread) {
        existing.clone()
    } else {
        let result = workspace
            .patch_draft_text(thread, "", text, Some((&[], attachments)), None)
            .map_err(|error| error.to_string())?;
        if result["saved"] != true {
            return Err("会话已创建，草稿尚未保存，请重试".into());
        }
        json!({"draft": text, "attachments": attachments})
    };
    reply["draftState"] = draft;
    Ok(reply)
}

fn create_resolved(
    engine: &Engine,
    cwd: &Path,
    project: Option<&str>,
    history_source: Option<Value>,
    requested_cli: Option<CliId>,
    requested_permission_mode: Option<&str>,
) -> Result<Value, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = index::now_rfc3339();
    let prefs = local_cli::read_preferences(&engine.app_data);
    let cli = requested_cli.or(prefs.active_cli);
    let normalized_perm = cli
        .and_then(|c| requested_permission_mode.and_then(|raw| local_cli::normalize_permission_mode(c, raw)));
    let cwd_str = cwd.display().to_string();
    let mut thread = json!({
        "id": id,
        "name": "",
        "preview": "",
        "cwd": cwd_str,
        "status": "idle",
        "archived": false,
        "createdAt": now,
        "updatedAt": now,
        "cli": cli.map(CliId::as_str),
        "permissionMode": normalized_perm,
        "cliSessionId": Value::Null,
    });
    if let Some(project_id) = project {
        thread["workbenchProjectId"] = json!(project_id);
    }
    if let Some(ref source) = history_source {
        thread["historySource"] = source.clone();
    }
    let link = json!({
        "threadId": id,
        "cwd": cwd_str,
        "projectId": project,
        "createdAt": now,
        "historySource": history_source,
    });
    let record = json!({
        "thread": thread,
        "link": link,
        "turns": [],
    });
    index::save_thread_record(&engine.app_data, &id, &record)?;
    index::upsert_index_entry(&engine.app_data, thread.clone())?;
    Ok(json!({
        "thread": thread,
        "link": link,
    }))
}

pub(crate) fn start_turn(
    engine: Arc<Engine>,
    thread_id: &str,
    input: &Value,
    closing: Arc<AtomicBool>,
) -> Result<Value, TurnError> {
    if closing.load(Ordering::Acquire) {
        return Err(TurnError::bad_request("工作台正在关闭，消息尚未发送"));
    }
    if !is_thread_id(thread_id) {
        return Err(TurnError::bad_request("会话编号无效"));
    }
    let raw_text = input["text"].as_str().unwrap_or("").trim();
    let attachments = input["attachments"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if raw_text.is_empty() && attachments.is_empty() {
        return Err(TurnError::bad_request("请输入消息内容或添加附件"));
    }
    if engine.is_turn_active(thread_id) {
        return Err(TurnError {
            status: 409,
            code: Some("TURN_IN_PROGRESS"),
            cli: None,
            message: "当前会话正在回复中，请等待完成或先中断当前回合。".into(),
        });
    }

    let mut record = index::read_thread_record(&engine.app_data, thread_id)
        .map_err(TurnError::bad_request)?
        .ok_or_else(|| TurnError::bad_request("未找到对应的会话记录"))?;
    let cwd_str = record["thread"]["cwd"]
        .as_str()
        .ok_or_else(|| TurnError::bad_request("会话工作目录缺失"))?
        .to_owned();
    let cwd = PathBuf::from(&cwd_str);
    if !cwd.is_dir() {
        return Err(TurnError::bad_request("会话工作目录不存在或不可访问"));
    }

    let requested_cli = input
        .get("cli")
        .and_then(Value::as_str)
        .and_then(CliId::from_str);

    let cli_home = local_cli::user_home_for_cli(&engine.home);
    let client = engine
        .local_cli
        .resolve_for_turn(&engine.app_data, &cli_home, requested_cli)
        .map_err(|(status, code, message)| TurnError {
            status,
            code: Some(code),
            cli: requested_cli.map(CliId::as_str),
            message,
        })?;

    let raw_perm = input
        .get("permissionMode")
        .or_else(|| input.pointer("/execution/permissionMode"))
        .and_then(Value::as_str)
        .or_else(|| match input.get("workingMode").and_then(Value::as_str) {
            Some("plan") => Some("plan"),
            _ => None,
        });
    let normalized_perm =
        raw_perm.and_then(|raw| local_cli::normalize_permission_mode(client.id, raw));
    let requested_model = input
        .pointer("/execution/model")
        .or_else(|| input.get("model"))
        .and_then(Value::as_str)
        .and_then(local_cli::validate_model_id);
    let requested_effort = input
        .pointer("/execution/effort")
        .or_else(|| input.get("effort"))
        .and_then(Value::as_str)
        .and_then(local_cli::validate_effort);
    let overrides = TurnOverrides {
        permission_mode: normalized_perm.map(str::to_owned),
        model: requested_model.clone(),
        effort: requested_effort.clone(),
    };

    let exe_path = client
        .executable
        .as_deref()
        .map(PathBuf::from)
        .ok_or_else(|| TurnError {
            status: 400,
            code: Some("CLI_NOT_INSTALLED"),
            cli: Some(client.id.as_str()),
            message: format!("未检测到本机 {}，请先安装后再使用。", client.label),
        })?;

    // 仅当同一 CLI 续聊时复用 cliSessionId
    let existing_cli = record["thread"]["cli"].as_str().and_then(CliId::from_str);
    let cli_session_id = if existing_cli == Some(client.id) {
        record["thread"]["cliSessionId"]
            .as_str()
            .and_then(local_cli::validate_session_id)
    } else {
        None
    };

    let turn_id = uuid::Uuid::new_v4().to_string();
    let user_item_id = format!("user-{turn_id}");
    let agent_item_id = format!("agent-{turn_id}");
    let now = index::now_rfc3339();

    let mut user_content = Vec::new();
    if !raw_text.is_empty() {
        user_content.push(json!({"type": "text", "text": raw_text}));
    }
    for att in &attachments {
        if att["type"] == "localImage" {
            if let Some(path) = att["path"].as_str() {
                user_content.push(json!({
                    "type": "localImage",
                    "path": path,
                    "name": att["name"],
                }));
            }
        }
    }

    let user_item = json!({
        "id": user_item_id,
        "type": "userMessage",
        "content": user_content,
    });
    let pending_turn = json!({
        "id": turn_id,
        "status": "inProgress",
        "cli": client.id.as_str(),
        "permissionMode": normalized_perm,
        "model": requested_model,
        "effort": requested_effort,
        "startedAt": now,
        "items": [user_item],
    });

    if record["thread"]["preview"]
        .as_str()
        .is_none_or(|p| p.trim().is_empty())
    {
        let preview: String = raw_text.chars().take(80).collect();
        record["thread"]["preview"] = json!(preview);
    }
    if record["thread"]["name"]
        .as_str()
        .is_none_or(|n| n.trim().is_empty())
    {
        let title: String = raw_text.lines().next().unwrap_or("").chars().take(40).collect();
        if !title.is_empty() {
            record["thread"]["name"] = json!(title);
        }
    }
    record["thread"]["cli"] = json!(client.id.as_str());
    record["thread"]["permissionMode"] = json!(normalized_perm);
    record["thread"]["status"] = json!("active");
    record["thread"]["updatedAt"] = json!(now);
    if let Some(turns) = record["turns"].as_array_mut() {
        turns.push(pending_turn);
    } else {
        record["turns"] = json!([pending_turn]);
    }
    index::save_thread_record(&engine.app_data, thread_id, &record)
        .map_err(TurnError::bad_request)?;
    index::upsert_index_entry(&engine.app_data, record["thread"].clone())
        .map_err(TurnError::bad_request)?;

    let mut prompt_attachments = attachments.clone();
    if let Some(skill_paths) = input.get("skillPaths").and_then(Value::as_array) {
        for raw_skill in skill_paths {
            let Some(path_str) = raw_skill
                .as_str()
                .or_else(|| raw_skill.get("path").and_then(Value::as_str))
                .filter(|s| !s.trim().is_empty())
            else {
                continue;
            };
            let path = Path::new(path_str);
            if !path.is_absolute() {
                continue;
            }
            if let Ok(resolved) = dunce::canonicalize(path) {
                if resolved.is_file() {
                    let resolved_str = resolved.display().to_string();
                    let already = prompt_attachments.iter().any(|item| {
                        item["type"] == "skill" && item["path"].as_str() == Some(resolved_str.as_str())
                    });
                    if already {
                        continue;
                    }
                    let skill_name = raw_skill
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| {
                            resolved
                                .parent()
                                .and_then(|p| p.file_name())
                                .and_then(|n| n.to_str())
                        })
                        .unwrap_or("技能");
                    prompt_attachments.push(json!({
                        "type": "skill",
                        "name": skill_name,
                        "path": resolved_str,
                    }));
                }
            }
        }
    }

    let prompt_for_stdin = build_prompt_with_attachments(raw_text, &prompt_attachments);
    let mut cmd = local_cli::build_turn_command(
        client.id,
        &exe_path,
        &cwd,
        &overrides,
        cli_session_id.as_deref(),
        &cli_home,
    );
    let mut child = cmd.spawn().map_err(|err| TurnError {
        status: 500,
        code: Some("CLI_SPAWN_FAILED"),
        cli: Some(client.id.as_str()),
        message: format!("启动 {} 进程失败：{err}", client.label),
    })?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt_for_stdin.as_bytes());
        let _ = stdin.flush();
        drop(stdin);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let cancelled = Arc::new(AtomicBool::new(false));
    let child_slot = Arc::new(Mutex::new(Some(child)));

    engine.register_active_turn(
        thread_id.to_owned(),
        ActiveTurn {
            turn_id: turn_id.clone(),
            child: Arc::clone(&child_slot),
            cancelled: Arc::clone(&cancelled),
        },
    );

    engine.events.emit(json!({
        "method": "turn/started",
        "params": {
            "threadId": thread_id,
            "turn": { "id": turn_id, "status": "inProgress", "items": [user_item] }
        }
    }));
    engine.events.emit(json!({
        "method": "item/started",
        "params": {
            "threadId": thread_id,
            "turnId": turn_id,
            "item": { "id": agent_item_id, "type": "agentMessage", "text": "" }
        }
    }));

    let worker_engine = Arc::clone(&engine);
    let worker_thread = thread_id.to_owned();
    let worker_turn = turn_id.clone();
    let worker_agent_item = agent_item_id.clone();
    let worker_cli = client.id;
    let worker_cli_label = client.label.clone();

    std::thread::spawn(move || {
        let stderr_handle = stderr.map(|mut err_pipe| {
            std::thread::spawn(move || {
                let mut buf = String::new();
                let _ = err_pipe.read_to_string(&mut buf);
                buf
            })
        });

        let mut accumulated = String::new();
        let mut discovered_session: Option<String> = cli_session_id;
        let mut stream_error: Option<String> = None;
        let mut saw_needs_login = false;

        if let Some(out_pipe) = stdout {
            let reader = BufReader::new(out_pipe);
            for line_res in reader.lines() {
                if cancelled.load(Ordering::Acquire) || closing.load(Ordering::Acquire) {
                    break;
                }
                let Ok(line) = line_res else {
                    break;
                };
                let parsed = local_cli::parse_stream_line(worker_cli, &line);
                if let Some(sid) = parsed.session_id {
                    discovered_session = Some(sid);
                }
                if parsed.needs_login {
                    saw_needs_login = true;
                }
                if let Some(err_msg) = parsed.error {
                    stream_error = Some(err_msg);
                }
                if let Some(delta) = parsed.delta {
                    accumulated.push_str(&delta);
                    worker_engine.events.emit(json!({
                        "method": "item/agentMessage/delta",
                        "params": {
                            "threadId": worker_thread,
                            "turnId": worker_turn,
                            "itemId": worker_agent_item,
                            "delta": delta,
                        }
                    }));
                } else if let Some(final_text) = parsed.final_text {
                    if final_text.len() > accumulated.len()
                        && final_text.starts_with(&accumulated)
                    {
                        let suffix = &final_text[accumulated.len()..];
                        if !suffix.is_empty() {
                            worker_engine.events.emit(json!({
                                "method": "item/agentMessage/delta",
                                "params": {
                                    "threadId": worker_thread,
                                    "turnId": worker_turn,
                                    "itemId": worker_agent_item,
                                    "delta": suffix,
                                }
                            }));
                        }
                        accumulated = final_text;
                    } else if accumulated.is_empty() {
                        worker_engine.events.emit(json!({
                            "method": "item/agentMessage/delta",
                            "params": {
                                "threadId": worker_thread,
                                "turnId": worker_turn,
                                "itemId": worker_agent_item,
                                "delta": final_text,
                            }
                        }));
                        accumulated = final_text;
                    } else {
                        accumulated = final_text;
                    }
                }
            }
        }

        let exit_success = if let Ok(mut guard) = child_slot.lock() {
            if let Some(mut child) = guard.take() {
                if cancelled.load(Ordering::Acquire) {
                    let _ = child.kill();
                }
                child.wait().is_ok_and(|st| st.success())
            } else {
                false
            }
        } else {
            false
        };

        let stderr_text = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        if !stderr_text.trim().is_empty() && local_cli::looks_like_auth_error(&stderr_text) {
            saw_needs_login = true;
        }

        worker_engine.clear_active_turn(&worker_thread, &worker_turn);

        if saw_needs_login {
            worker_engine.local_cli.mark_needs_login(worker_cli);
        }

        let final_status = if cancelled.load(Ordering::Acquire) {
            "interrupted"
        } else if saw_needs_login || stream_error.is_some() || (!exit_success && accumulated.is_empty()) {
            "failed"
        } else {
            "completed"
        };

        let error_message = if saw_needs_login {
            Some(format!(
                "已检测到本机 {worker_cli_label}，当前尚未登录账号。请完成官方登录后继续对话。"
            ))
        } else if final_status == "failed" {
            stream_error.or_else(|| {
                let trimmed = stderr_text.trim();
                if trimmed.is_empty() {
                    Some(format!("{worker_cli_label} 执行未完成，请检查终端输出。"))
                } else {
                    Some(sanitize_cli_stderr(trimmed))
                }
            })
        } else {
            None
        };

        if accumulated.is_empty() {
            if let Some(ref msg) = error_message {
                accumulated = msg.clone();
            }
        }

        let agent_item = json!({
            "id": worker_agent_item,
            "type": "agentMessage",
            "text": accumulated,
        });

        let error_code = if saw_needs_login {
            "CLI_NEEDS_LOGIN"
        } else {
            "TURN_FAILED"
        };
        let structured_error = error_message.as_ref().map(|msg| {
            json!({
                "message": msg,
                "code": error_code,
                "cli": worker_cli.as_str(),
            })
        });

        // 原子持久化最终回合
        if let Ok(Some(mut saved)) =
            index::read_thread_record(&worker_engine.app_data, &worker_thread)
        {
            saved["thread"]["status"] = json!("idle");
            saved["thread"]["updatedAt"] = json!(index::now_rfc3339());
            if let Some(ref sid) = discovered_session {
                saved["thread"]["cliSessionId"] = json!(sid);
            }
            if let Some(turns) = saved["turns"].as_array_mut() {
                if let Some(turn_row) = turns.iter_mut().find(|t| t["id"] == worker_turn) {
                    turn_row["status"] = json!(final_status);
                    if let Some(ref err_obj) = structured_error {
                        turn_row["error"] = err_obj.clone();
                        turn_row["errorCode"] = json!(error_code);
                    }
                    if let Some(items) = turn_row["items"].as_array_mut() {
                        items.push(agent_item.clone());
                    }
                }
            }
            let _ = index::save_thread_record(&worker_engine.app_data, &worker_thread, &saved);
            let _ = index::upsert_index_entry(&worker_engine.app_data, saved["thread"].clone());
        }

        worker_engine.events.emit(json!({
            "method": "item/completed",
            "params": {
                "threadId": worker_thread,
                "turnId": worker_turn,
                "item": agent_item,
            }
        }));

        if let (Some(ref msg), Some(ref err_obj)) = (&error_message, &structured_error) {
            worker_engine.events.emit(json!({
                "method": "turn/error",
                "params": {
                    "threadId": worker_thread,
                    "turnId": worker_turn,
                    "cli": worker_cli.as_str(),
                    "code": error_code,
                    "message": msg,
                    "error": err_obj,
                }
            }));
        }

        worker_engine.events.emit(json!({
            "method": "turn/completed",
            "params": {
                "threadId": worker_thread,
                "turn": {
                    "id": worker_turn,
                    "status": final_status,
                    "error": structured_error.unwrap_or(Value::Null),
                    "errorCode": if error_message.is_some() { Value::String(error_code.into()) } else { Value::Null },
                }
            }
        }));
    });

    Ok(json!({
        "turnId": turn_id,
        "cli": client.id.as_str(),
        "permissionMode": normalized_perm,
        "execution": match (&requested_model, &requested_effort) {
            (None, None) => Value::Null,
            _ => json!({
                "model": requested_model.unwrap_or_default(),
                "effort": requested_effort.unwrap_or_default(),
            }),
        },
    }))
}

pub(crate) fn interrupt(engine: &Engine, thread_id: &str, _input: &Value) -> Result<Value, String> {
    if !is_thread_id(thread_id) {
        return Err("会话编号无效".into());
    }
    let stopped = engine.interrupt_active_turn(thread_id);
    Ok(json!({"ok": true, "interrupted": stopped}))
}

fn sanitize_cli_stderr(raw: &str) -> String {
    let mut text: String = raw.chars().take(300).collect();
    if let Ok(re) = regex::Regex::new(r"(?i)(Bearer\s+[A-Za-z0-9._\-]+|sk-[A-Za-z0-9_\-]{12,})") {
        text = re.replace_all(&text, "[已脱敏]").into_owned();
    }
    text
}

fn build_prompt_with_attachments(text: &str, attachments: &[Value]) -> String {
    if attachments.is_empty() {
        return text.to_owned();
    }
    let mut lines = Vec::new();
    for att in attachments {
        let kind = att["type"].as_str().unwrap_or("file");
        if let Some(path) = att["path"].as_str().filter(|p| !p.is_empty()) {
            let name = att["name"].as_str().unwrap_or(path);
            match kind {
                "skill" => lines.push(format!("- 技能文档（{name}）：{path}")),
                "localImage" => lines.push(format!("- 本地图片（{name}）：{path}")),
                _ => lines.push(format!("- 参考文件（{name}）：{path}")),
            }
        }
    }
    if lines.is_empty() {
        return text.to_owned();
    }
    format!(
        "附带参考路径：\n{}\n\n{}",
        lines.join("\n"),
        text
    )
}
