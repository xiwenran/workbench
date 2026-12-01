use super::*;
use crate::conversations::collab_executor as native;

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .ok_or_else(|| CollaborationError::unavailable("协作账本缺少执行身份"))
}

pub(super) fn free_scope(
    state: &ledger::Ledger,
    controller: &str,
    except: Option<&str>,
    files: &Value,
) -> Result<()> {
    for task in state
        .tasks
        .iter()
        .filter(|task| !terminal(task) && task["taskId"].as_str() != except)
    {
        if task["controllerThreadId"] == controller {
            return Err(CollaborationError::conflict("请先处理当前独立执行任务"));
        }
        if rows(&task["contract"]["writableFiles"])
            .iter()
            .filter_map(Value::as_str)
            .any(|file| {
                rows(files)
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|other| file.to_lowercase() == other.to_lowercase())
            })
        {
            return Err(CollaborationError::conflict(
                "任务文件正被其它协作执行者使用",
            ));
        }
    }
    Ok(())
}

pub(super) fn start(
    backend: &Backend,
    _link: &Value,
    task: &Value,
    operation: &str,
) -> Result<Value> {
    let engine = &backend.engine;
    let owner = text(task, "controllerThreadId")?;
    let task_id = text(task, "taskId")?;
    let started = native::start(
        engine,
        &backend.workspace,
        owner,
        task,
        None,
        |thread, execution| {
            ledger::update(engine, |state| {
                let task = ledger::task_mut(state, owner, task_id)?;
                task["executorThreadId"] = json!(thread);
                task["execution"] = execution.clone();
                ledger::changed(task);
                Ok(())
            })
            .map_err(|error| error.message)
        },
    );
    let started = started.and_then(|turn| {
        let recorded = ledger::update(engine, |state| {
            let task = ledger::task_mut(state, owner, task_id)?;
            task["currentTurnId"] = json!(turn);
            ledger::changed(task);
            Ok(task.clone())
        })
        .map_err(|error| error.message)?;
        native::read(engine, &backend.workspace, &recorded, true)?;
        Ok(turn)
    });
    let updated = finish(
        backend,
        owner,
        task_id,
        operation,
        started.as_ref().err().map(String::as_str),
        |task| {
            if let Ok(turn) = &started {
                task["currentTurnId"] = json!(turn);
                task["executionState"] = "running".into();
                task["execution"]["verified"] = true.into();
            }
        },
    )?;
    started.map_err(CollaborationError::conflict)?;
    Ok(updated)
}

fn finish(
    backend: &Backend,
    thread: &str,
    task_id: &str,
    operation: &str,
    error: Option<&str>,
    edit: impl FnOnce(&mut Value),
) -> Result<Value> {
    let task = ledger::update(&backend.engine, |state| {
        let task = ledger::task_mut(state, thread, task_id)?;
        edit(task);
        if let Some(error) = error {
            task["executionState"] = "unknown".into();
            task["error"] = error.into();
        }
        ledger::changed(task);
        let result = task.clone();
        ledger::finish(state, operation, error)?;
        Ok(result)
    })?;
    notify(&backend.engine, &task);
    Ok(task)
}

pub(super) fn archive(task: &mut Value) {
    let mut past = json!({});
    for field in [
        "generation",
        "executorThreadId",
        "currentTurnId",
        "result",
        "evidenceRefs",
        "reviewState",
        "reviewedAt",
        "evidenceAudit",
    ] {
        if let Some(value) = task.get(field) {
            past[field] = value.clone();
        }
    }
    if let Some(history) = task["history"].as_array_mut() {
        history.push(past);
    } else {
        task["history"] = json!([past]);
    }
    task["generation"] = (task["generation"].as_u64().unwrap_or_default() + 1).into();
    task["reviewState"] = "unreviewed".into();
    task["evidenceRefs"] = json!([]);
    if let Some(map) = task.as_object_mut() {
        for field in [
            "currentTurnId",
            "result",
            "reviewedAt",
            "evidenceAudit",
            "stopOperation",
        ] {
            map.remove(field);
        }
    }
}

fn delivery_response(
    state: &ledger::Ledger,
    thread: &str,
    task_id: &str,
    message_id: &str,
) -> Result<Value> {
    let task = ledger::task(state, thread, task_id)?;
    let message = state
        .messages
        .iter()
        .find(|m| m["messageId"] == message_id && m["taskId"] == task_id)
        .ok_or_else(|| CollaborationError::unavailable("协作账本缺少消息回执"))?;
    Ok(json!({"task":task,"message":message}))
}

pub(super) fn send(backend: &Backend, thread: &str, task_id: &str, input: &Value) -> Result<Value> {
    fields(
        input,
        &["operationId", "expectedRevision", "contractHash", "text"],
    )?;
    let message_text = bounded(&input["text"], 24_000)?;
    let operation = id(&input["operationId"])?;
    let engine = &backend.engine;
    access(engine, thread, false, false)?;
    let payload = json!({"action":"send","taskId":task_id,"input":input});
    let state = ledger::read(engine)?;
    if let Some(previous) = ledger::previous(&state, thread, operation, &payload)? {
        return delivery_response(&state, thread, task_id, &previous);
    }
    let original = ledger::task(&state, thread, task_id)?.clone();
    revision(&original, &input["expectedRevision"])?;
    if original["contractHash"] != input["contractHash"]
        || !original["executorThreadId"].is_string()
        || !original["currentTurnId"].is_string()
        || matches!(
            original["executionState"].as_str(),
            Some("unknown" | "starting" | "stopping" | "waiting_confirmation")
        )
    {
        return Err(CollaborationError::conflict("任务范围或执行状态未核实"));
    }
    let before = native::read(engine, &backend.workspace, &original, false)
        .map_err(CollaborationError::conflict)?;
    let native_items = rows(&before["items"]);
    if native_items
        .iter()
        .any(|item| item["type"] == "userMessage" && !item["id"].is_string())
    {
        return Err(CollaborationError::conflict(
            "原生消息身份不完整，投递结果无法唯一核实",
        ));
    }
    let message_id = uuid::Uuid::new_v4().to_string();
    ledger::update(engine, |state| {
        let current = ledger::task(state, thread, task_id)?;
        revision(current, &input["expectedRevision"])?;
        if state.messages.iter().any(|m| {
            m["taskId"] == task_id && matches!(m["status"].as_str(), Some("sending" | "unknown"))
        }) {
            return Err(CollaborationError::conflict("上次消息尚未核实，请先查回执"));
        }
        free_scope(
            state,
            text(current, "controllerThreadId")?,
            Some(task_id),
            &current["contract"]["writableFiles"],
        )?;
        let task = ledger::task_mut(state, thread, task_id)?;
        if terminal(task) {
            archive(task);
        }
        task["executionState"] = "starting".into();
        ledger::changed(task);
        let message = json!({"messageId":message_id,"operationId":operation,"taskId":task_id,"generation":task["generation"],"source":{"actor":"user","threadId":thread},
            "targetThreadId":task["executorThreadId"],"body":message_text,"bodySha256":ledger::hash_bytes(message_text.as_bytes()),"status":"sending","createdAt":now(),
            "delivery":{"operationId":operation,"generation":task["generation"],"priorItemIds":native_items.iter().filter_map(|item| item["id"].as_str()).collect::<Vec<_>>()}});
        state.messages.push(message);
        ledger::begin(state, thread, operation, &payload, &message_id, false);
        Ok(())
    })?;
    let sent = native::send(engine, &backend.workspace, &original, message_text);
    let updated = ledger::update(engine, |state| {
        if let Ok(sent) = &sent {
            let current = ledger::task(state, thread, task_id)?;
            if sent.new_turn && current["generation"] == original["generation"] {
                add_result(state, task_id, &sent.previous_turn)?;
                let task = ledger::task_mut(state, thread, task_id)?;
                if task["reviewState"] == "unreviewed" {
                    task["reviewState"] = "needs_review".into();
                }
                archive(task);
            }
        }
        let task = ledger::task_mut(state, thread, task_id)?;
        match &sent {
            Ok(sent) => {
                task["executionState"] = "running".into();
                task["currentTurnId"] = json!(sent.turn_id);
            }
            Err(error) => {
                task["executionState"] = "unknown".into();
                task["error"] = json!(error);
            }
        }
        ledger::changed(task);
        let task = task.clone();
        let message = state
            .messages
            .iter_mut()
            .find(|m| m["messageId"] == message_id)
            .ok_or_else(|| CollaborationError::unavailable("协作账本缺少消息回执"))?;
        match &sent {
            Ok(sent) => {
                message["generation"] = task["generation"].clone();
                message["delivery"]["generation"] = task["generation"].clone();
                message["delivery"]["acknowledgedTurnId"] = json!(sent.turn_id);
                if sent.new_turn {
                    message["delivery"]["priorItemIds"] = json!([]);
                }
            }
            Err(_) => message["status"] = "unknown".into(),
        }
        ledger::finish(state, operation, sent.as_ref().err().map(String::as_str))?;
        Ok(task)
    })?;
    notify(engine, &updated);
    sent.map_err(CollaborationError::conflict)?;
    reconcile(backend, thread)?;
    delivery_response(&ledger::read(engine)?, thread, task_id, &message_id)
}

pub(super) fn stop(backend: &Backend, thread: &str, task_id: &str, input: &Value) -> Result<Value> {
    fields(
        input,
        &["operationId", "expectedRevision", "expectedTurnId"],
    )?;
    let operation = id(&input["operationId"])?;
    let engine = &backend.engine;
    access(engine, thread, false, false)?;
    let payload = json!({"action":"stop","taskId":task_id,"input":input});
    let state = ledger::read(engine)?;
    if ledger::previous(&state, thread, operation, &payload)?.is_some() {
        return Ok(ledger::task(&state, thread, task_id)?.clone());
    }
    let task = ledger::update(engine, |state| {
        let task = ledger::task_mut(state, thread, task_id)?;
        revision(task, &input["expectedRevision"])?;
        if !input["expectedTurnId"].is_string()
            || task["currentTurnId"] != input["expectedTurnId"]
            || task["executionState"] == "starting"
            || matches!(
                task["handoff"]["state"].as_str(),
                Some("starting" | "unknown")
            )
            || terminal(task)
        {
            return Err(CollaborationError::conflict("停止目标回合尚未核实"));
        }
        task["stopOperation"] = json!({"operationId":operation,"generation":task["generation"],"turnId":task["currentTurnId"],"settled":false});
        task["executionState"] = "stopping".into();
        ledger::changed(task);
        let task = task.clone();
        ledger::begin(state, thread, operation, &payload, task_id, false);
        Ok(task)
    })?;
    let stopped = native::stop(engine, &backend.workspace, &task);
    finish(
        backend,
        thread,
        task_id,
        operation,
        stopped.as_ref().err().map(String::as_str),
        |_| {},
    )?;
    let stopped = stopped.map_err(CollaborationError::conflict)?;
    reconcile_known(engine, &task, Some(&stopped), None, None, false)?;
    Ok(ledger::task(&ledger::read(engine)?, thread, task_id)?.clone())
}

pub(super) fn answer(
    backend: &Backend,
    thread: &str,
    question_id: &str,
    input: &Value,
) -> Result<Value> {
    fields(input, &["operationId", "expectedRevision", "answers"])?;
    let operation = id(&input["operationId"])?;
    let engine = &backend.engine;
    access(engine, thread, false, false)?;
    let payload = json!({"action":"answer","questionId":question_id,"input":input});
    let state = ledger::read(engine)?;
    let find = |state: &ledger::Ledger| -> Result<Value> {
        let q = state
            .questions
            .iter()
            .find(|q| q["questionId"] == question_id)
            .ok_or_else(|| CollaborationError::forbidden("协作问题不存在"))?;
        ledger::task(state, thread, text(q, "taskId")?)?;
        Ok(q.clone())
    };
    if ledger::previous(&state, thread, operation, &payload)?.is_some() {
        return find(&state);
    }
    let question = find(&state)?;
    let task_id = text(&question, "taskId")?;
    let task = ledger::task(&state, thread, task_id)?.clone();
    if matches!(
        question["state"].as_str(),
        Some("answered" | "answer_recorded" | "sending" | "unknown")
    ) {
        return if question["answers"] == input["answers"] {
            Ok(question)
        } else {
            Err(CollaborationError::conflict("问题已经收到不同答案"))
        };
    }
    revision(&question, &input["expectedRevision"])?;
    let current = native::pending(engine, &task).map_err(CollaborationError::conflict)?;
    if question["state"] != "open"
        || question["generation"] != task["generation"]
        || question["origin"]["turnId"] != task["currentTurnId"]
        || !current.iter().any(|request| {
            request["requestId"] == question["origin"]["requestId"]
                && request["connectionNonce"] == question["origin"]["connectionNonce"]
        })
    {
        return Err(CollaborationError::conflict("问题或连接已失效"));
    }
    let answers = input["answers"]
        .as_object()
        .filter(|answers| !answers.is_empty())
        .ok_or_else(|| CollaborationError::invalid("回答格式无效"))?;
    for (key, value) in answers {
        fields(value, &["answers"])?;
        let raw = rows(&question["questions"])
            .iter()
            .find(|q| q["id"] == *key)
            .ok_or_else(|| CollaborationError::invalid("回答不属于原问题"))?;
        let options = rows(&raw["options"]);
        if value["answers"].as_array().is_none_or(|strings| {
            strings.iter().any(|value| {
                value
                    .as_str()
                    .is_none_or(|answer| answer.encode_utf16().count() > 10_000)
                    || !options.is_empty()
                        && raw["isOther"] != true
                        && !options.iter().any(|option| option["label"] == *value)
            })
        }) {
            return Err(CollaborationError::invalid("回答不属于原问题"));
        }
    }
    ledger::update(engine, |state| {
        let q = state
            .questions
            .iter_mut()
            .find(|q| q["questionId"] == question_id)
            .ok_or_else(|| CollaborationError::forbidden("协作问题不存在"))?;
        revision(q, &input["expectedRevision"])?;
        q["answers"] = input["answers"].clone();
        q["answerOperationId"] = operation.into();
        q["state"] = "sending".into();
        q["revision"] = (q["revision"].as_u64().unwrap_or_default() + 1).into();
        ledger::begin(state, thread, operation, &payload, question_id, false);
        Ok(())
    })?;
    let sent = native::answer(
        engine,
        &backend.workspace,
        &task,
        &question["origin"],
        input["answers"].clone(),
    );
    ledger::update(engine, |state| {
        if sent.is_err() {
            if let Some(q) = state
                .questions
                .iter_mut()
                .find(|q| q["questionId"] == question_id && q["state"] == "sending")
            {
                q["state"] = "unknown".into();
                q["revision"] = (q["revision"].as_u64().unwrap_or_default() + 1).into();
            }
        }
        ledger::finish(state, operation, sent.as_ref().err().map(String::as_str))
    })?;
    sent.map_err(CollaborationError::conflict)?;
    find(&ledger::read(engine)?)
}

fn turn_terminal(turn: &Value) -> bool {
    matches!(
        turn["status"].as_str(),
        Some("completed" | "failed" | "interrupted" | "cancelled")
    )
}

fn add_result(state: &mut ledger::Ledger, task_id: &str, turn: &Value) -> Result<()> {
    let Some(item) = rows(&turn["items"]).iter().rev().find(|item| {
        item["type"] == "agentMessage"
            && item["phase"] == "final_answer"
            && item["text"].is_string()
    }) else {
        return Ok(());
    };
    let Some(task) = state
        .tasks
        .iter_mut()
        .find(|task| task["taskId"] == task_id)
    else {
        return Err(CollaborationError::unavailable("执行结果缺少原任务"));
    };
    let body = crate::conversation_text::ProtocolFilter::default()
        .push(text(item, "text")?)
        .chars()
        .take(24_000)
        .collect::<String>();
    task["result"] = json!(body);
    if !state.messages.iter().any(|message| {
        message["taskId"] == task_id
            && message["source"]["actor"] == "agent"
            && message["source"]["turnId"] == turn["id"]
    }) {
        let mut source =
            json!({"actor":"agent","threadId":task["executorThreadId"],"turnId":turn["id"]});
        if let Some(item_id) = item.get("id") {
            source["itemId"] = item_id.clone();
        }
        state.messages.push(json!({"messageId":uuid::Uuid::new_v4().to_string(),"operationId":format!("result-{}",text(turn,"id")?),"taskId":task_id,"generation":task["generation"],"source":source,
            "targetThreadId":task["controllerThreadId"],"body":body,"bodySha256":ledger::hash_bytes(body.as_bytes()),"status":"delivered","receipt":{"kind":"task-inbox","threadId":task["controllerThreadId"],"observedAt":now()},"createdAt":now()}));
    }
    Ok(())
}

fn receipt(state: &mut ledger::Ledger, task: &Value, turn: &Value) {
    let mut used: Vec<Value> = state
        .messages
        .iter()
        .filter(|message| message["receipt"]["turnId"] == turn["id"])
        .filter_map(|message| message["receipt"].get("itemId").cloned())
        .collect();
    for message in state.messages.iter_mut().filter(|m| {
        m["taskId"] == task["taskId"]
            && m["source"]["actor"] == "user"
            && m["targetThreadId"] == task["executorThreadId"]
            && matches!(m["status"].as_str(), Some("sending" | "unknown"))
    }) {
        let delivery = &message["delivery"];
        if delivery["operationId"] != message["operationId"]
            || delivery["generation"] != message["generation"]
            || delivery["generation"] != task["generation"]
            || delivery["acknowledgedTurnId"] != turn["id"]
        {
            continue;
        }
        let mut matches = rows(&turn["items"]).iter().filter(|item| {
            item["type"] == "userMessage"
                && item["id"].is_string()
                && !used.contains(&item["id"])
                && !rows(&delivery["priorItemIds"]).contains(&item["id"])
                && item["content"].is_array()
                && message["body"]
                    == rows(&item["content"])
                        .iter()
                        .map(|part| {
                            if part["type"] == "text" {
                                part["text"].as_str().unwrap_or_default()
                            } else {
                                ""
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
        });
        if let (Some(item), None) = (matches.next(), matches.next()) {
            used.push(item["id"].clone());
            message["status"] = "delivered".into();
            message["receipt"] = json!({"kind":"native-turn","threadId":task["executorThreadId"],"turnId":turn["id"],"itemId":item["id"],"observedAt":now()});
        } else {
            message["status"] = "unknown".into();
        }
    }
}

fn reconcile_known(
    engine: &Engine,
    task: &Value,
    turn: Option<&Value>,
    error: Option<&str>,
    nonce: Option<&str>,
    verified: bool,
) -> Result<()> {
    let task_id = text(task, "taskId")?;
    let thread = text(task, "controllerThreadId")?;
    let changed = ledger::update(engine, |state| {
        let before = ledger::task(state, thread, task_id)?.clone();
        if before["generation"] != task["generation"]
            || before["currentTurnId"] != task["currentTurnId"]
            || before["executorThreadId"] != task["executorThreadId"]
            || matches!(
                before["handoff"]["state"].as_str(),
                Some("starting" | "unknown")
            )
        {
            return Ok(None);
        }
        for question in state.questions.iter_mut().filter(|q| {
            q["taskId"] == task_id
                && matches!(
                    q["state"].as_str(),
                    Some("open" | "answer_recorded" | "sending")
                )
        }) {
            if nonce.is_some_and(|nonce| question["origin"]["connectionNonce"] != nonce)
                || question["generation"] != task["generation"]
                || turn.is_some_and(turn_terminal)
            {
                question["state"] = if question["state"] == "open" {
                    "stale"
                } else {
                    "unknown"
                }
                .into();
                question["revision"] =
                    (question["revision"].as_u64().unwrap_or_default() + 1).into();
            }
        }
        if let Some(turn) =
            turn.filter(|turn| turn["id"].is_string() && turn["id"] == task["currentTurnId"])
        {
            receipt(state, task, turn);
            let uncertain = state.messages.iter().any(|m| {
                m["taskId"] == task_id
                    && matches!(m["status"].as_str(), Some("sending" | "unknown"))
                    && m["delivery"]["acknowledgedTurnId"].is_null()
            });
            let waiting = state.questions.iter().any(|q| {
                q["taskId"] == task_id
                    && q["generation"] == task["generation"]
                    && q["state"] == "open"
            });
            let uncertain_delivery = state.messages.iter().any(|m| {
                m["taskId"] == task_id
                    && matches!(m["status"].as_str(), Some("sending" | "unknown"))
            });
            let uncertain_answer = state.questions.iter().any(|q| {
                q["taskId"] == task_id
                    && q["generation"] == task["generation"]
                    && q["state"] == "unknown"
            });
            if turn_terminal(turn) && !uncertain {
                add_result(state, task_id, turn)?;
            }
            if !uncertain && verified {
                if let Some(operation) = before["creationOperationId"].as_str() {
                    ledger::recover_operation(state, operation, task_id)?;
                }
            }
            let task = ledger::task_mut(state, thread, task_id)?;
            if task["execution"].is_object() && !uncertain && verified {
                task["execution"]["verified"] = true.into();
            }
            if let Some(map) = task.as_object_mut() {
                map.remove("error");
            }
            if uncertain && (verified || !turn_terminal(turn)) {
                task["executionState"] = "unknown".into();
            } else if turn_terminal(turn) {
                if task["stopOperation"]["generation"] == task["generation"]
                    && task["stopOperation"]["turnId"] == turn["id"]
                {
                    task["stopOperation"]["settled"] = true.into();
                }
                task["executionState"] = match turn["status"].as_str() {
                    Some("completed") => "ended",
                    Some("interrupted" | "cancelled") => "stopped",
                    _ => "blocked",
                }
                .into();
                if task["reviewState"] == "unreviewed" {
                    task["reviewState"] = "needs_review".into();
                }
            } else if turn["status"] == "inProgress" && task["executionState"] != "stopping" {
                task["executionState"] = if uncertain_delivery || uncertain_answer {
                    "unknown"
                } else if waiting {
                    "waiting_confirmation"
                } else {
                    "running"
                }
                .into();
            }
        } else if let Some(error) = error {
            let task = ledger::task_mut(state, thread, task_id)?;
            if !terminal(task) {
                task["executionState"] = "unknown".into();
            }
            task["error"] = error.into();
            if task["execution"].is_object() {
                task["execution"]["verified"] = false.into();
            }
        }
        let task = ledger::task_mut(state, thread, task_id)?;
        if *task == before {
            return Ok(None);
        }
        ledger::changed(task);
        Ok(Some(task.clone()))
    })?;
    if let Some(task) = changed {
        notify(engine, &task);
    }
    Ok(())
}

pub(super) fn reconcile(backend: &Backend, thread: &str) -> Result<()> {
    let engine = &backend.engine;
    let server = engine.server().map_err(CollaborationError::unavailable)?;
    let nonce = server.connection_nonce();
    let state = ledger::read(engine)?;
    for question in state.questions.iter().filter(|question| {
        matches!(question["state"].as_str(), Some("sending" | "unknown"))
            && state
                .tasks
                .iter()
                .any(|task| task["taskId"] == question["taskId"] && ledger::belongs(task, thread))
    }) {
        let origin = &question["origin"];
        if native::answer_resolved(engine, origin) {
            resolve_question(
                engine,
                &json!({"method":"serverRequest/resolved","connectionNonce":origin["connectionNonce"],"params":{"threadId":origin["threadId"],"requestId":origin["requestId"]}}),
            )?;
        }
    }
    for task in ledger::read(engine)?
        .tasks
        .into_iter()
        .filter(|task| ledger::belongs(task, thread))
    {
        if matches!(
            task["handoff"]["state"].as_str(),
            Some("starting" | "unknown")
        ) {
            continue;
        }
        if task["executorThreadId"].is_string() && task["currentTurnId"].is_string() {
            if let Ok(pending) = native::pending(engine, &task) {
                for request in pending {
                    record_question(engine, &request)?;
                }
            }
            match native::read(engine, &backend.workspace, &task, false) {
                Ok(turn) => reconcile_known(engine, &task, Some(&turn), None, Some(nonce), true)?,
                Err(error) => {
                    reconcile_known(engine, &task, None, Some(&error), Some(nonce), false)?
                }
            }
        } else if matches!(
            task["executionState"].as_str(),
            Some("starting" | "running" | "stopping")
        ) {
            reconcile_known(
                engine,
                &task,
                None,
                Some("原生创建或回合回执不完整，结果待核实"),
                Some(nonce),
                false,
            )?;
        }
    }
    Ok(())
}

fn record_question(engine: &Engine, event: &Value) -> Result<()> {
    let params = &event["params"];
    if event["method"] != "item/tool/requestUserInput"
        || !params["questions"].is_array()
        || !event["requestId"].is_string()
        || !event["connectionNonce"].is_string()
        || !params["threadId"].is_string()
    {
        return Ok(());
    }
    let task = ledger::update(engine, |state| {
        let Some(task) = state.tasks.iter_mut().find(|task| {
            task["executorThreadId"] == params["threadId"]
                && task["currentTurnId"].is_string()
                && task["currentTurnId"] == params["turnId"]
        }) else {
            return Ok(None);
        };
        if state.questions.iter().any(|q| {
            q["origin"]["requestId"] == event["requestId"]
                && q["origin"]["connectionNonce"] == event["connectionNonce"]
                && q["origin"]["threadId"] == params["threadId"]
        }) {
            return Ok(None);
        }
        state.questions.push(json!({"questionId":uuid::Uuid::new_v4().to_string(),"taskId":task["taskId"],"generation":task["generation"],"revision":1,
            "origin":{"threadId":params["threadId"],"turnId":params["turnId"],"requestId":event["requestId"],"connectionNonce":event["connectionNonce"],"method":event["method"]},
            "questions":params["questions"],"payloadHash":ledger::hash(&params["questions"]),"state":"open"}));
        task["executionState"] = "waiting_confirmation".into();
        ledger::changed(task);
        Ok(Some(task.clone()))
    })?;
    if let Some(task) = task {
        notify(engine, &task);
    }
    Ok(())
}

fn resolve_question(engine: &Engine, event: &Value) -> Result<()> {
    let params = &event["params"];
    if event["method"] != "serverRequest/resolved" || !event["connectionNonce"].is_string() {
        return Ok(());
    }
    let id = params["requestId"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| params["requestId"].to_string());
    let changed = ledger::update(engine, |state| {
        let mut affected = Vec::new();
        for question in state.questions.iter_mut().filter(|q| {
            q["origin"]["requestId"] == id
                && q["origin"]["connectionNonce"] == event["connectionNonce"]
                && q["origin"]["threadId"] == params["threadId"]
                && matches!(q["state"].as_str(), Some("sending" | "unknown"))
        }) {
            question["state"] = "answered".into();
            question["revision"] = (question["revision"].as_u64().unwrap_or_default() + 1).into();
            if let Some(task) = state.tasks.iter_mut().find(|task| {
                task["taskId"] == question["taskId"]
                    && task["generation"] == question["generation"]
                    && task["currentTurnId"] == question["origin"]["turnId"]
                    && !terminal(task)
            }) {
                task["executionState"] = "running".into();
                ledger::changed(task);
                affected.push(task.clone());
            }
        }
        Ok(affected)
    })?;
    for task in changed {
        notify(engine, &task);
    }
    Ok(())
}

pub(super) fn verify(
    backend: &Backend,
    thread: &str,
    task_id: &str,
    input: &Value,
) -> Result<Value> {
    fields(
        input,
        &[
            "operationId",
            "expectedRevision",
            "accepted",
            "evidenceRefs",
        ],
    )?;
    let operation = id(&input["operationId"])?;
    let accepted = input["accepted"]
        .as_bool()
        .ok_or_else(|| CollaborationError::invalid("请选择核对结果"))?;
    let refs = input["evidenceRefs"]
        .as_array()
        .filter(|refs| refs.len() <= 20 && (!accepted || !refs.is_empty()))
        .ok_or_else(|| CollaborationError::invalid("请提供真实结果核对依据"))?;
    for row in refs {
        bounded(row, 4096)?;
    }
    let engine = &backend.engine;
    access(engine, thread, true, false)?;
    let payload = json!({"action":"verify","taskId":task_id,"input":input});
    let state = ledger::read(engine)?;
    if ledger::previous(&state, thread, operation, &payload)?.is_some() {
        return Ok(ledger::task(&state, thread, task_id)?.clone());
    }
    let task = ledger::task(&state, thread, task_id)?;
    revision(task, &input["expectedRevision"])?;
    if task["controllerThreadId"] != thread
        || !terminal(task)
        || task["execution"]["verified"] != true
    {
        return Err(CollaborationError::conflict(
            "执行结果尚未核实，不能确认完成",
        ));
    }
    let turn = native::read(engine, &backend.workspace, task, false)
        .map_err(CollaborationError::conflict)?;
    if !turn_terminal(&turn) {
        return Err(CollaborationError::conflict("实际执行尚未结束"));
    }
    let audit = outcomes::audit(task, refs, &turn);
    let task = ledger::update(engine, |state| {
        let task = ledger::task_mut(state, thread, task_id)?;
        revision(task, &input["expectedRevision"])?;
        task["reviewState"] = if accepted { "accepted" } else { "rejected" }.into();
        task["reviewedAt"] = now().into();
        task["evidenceRefs"] = input["evidenceRefs"].clone();
        task["evidenceAudit"] = audit;
        ledger::changed(task);
        let result = task.clone();
        ledger::begin(state, thread, operation, &payload, task_id, true);
        Ok(result)
    })?;
    notify(engine, &task);
    Ok(task)
}
