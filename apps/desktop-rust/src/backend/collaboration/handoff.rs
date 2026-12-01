use super::*;
use crate::conversations::collab_executor as native;
use std::collections::BTreeSet;
use std::path::PathBuf;

fn terminal_turn(turn: &Value) -> bool {
    matches!(
        turn["status"].as_str(),
        Some("completed" | "failed" | "interrupted" | "cancelled")
    )
}

fn context(state: &ledger::Ledger, thread: &str, task_id: Option<&str>) -> Value {
    let tasks: Vec<_> = state
        .tasks
        .iter()
        .filter(|task| {
            task["controllerThreadId"] == thread && task_id.is_none_or(|id| task["taskId"] == id)
        })
        .collect();
    let visible = |row: &&Value| tasks.iter().any(|task| task["taskId"] == row["taskId"]);
    json!({"tasks":tasks,"messages":state.messages.iter().filter(visible).collect::<Vec<_>>(),"questions":state.questions.iter().filter(visible).collect::<Vec<_>>()})
}

fn context_path(engine: &Engine, preview: &Value) -> Result<PathBuf> {
    let file = preview["handoff"]["contextPath"]
        .as_str()
        .ok_or_else(|| CollaborationError::conflict("接续材料引用缺失"))?;
    let path = PathBuf::from(file);
    if path.parent()
        != Some(
            engine
                .app_data
                .join("conversation-handoff-contexts")
                .as_path(),
        )
        || !canonical(&path)
        || protected(Path::new(path.file_name().unwrap_or_default()))
    {
        return Err(CollaborationError::forbidden("接续材料路径失效"));
    }
    Ok(path)
}

fn check_context(engine: &Engine, preview: &Value) -> Result<()> {
    use std::io::Read;
    let path = context_path(engine, preview)?;
    let file = crate::file_identity::open_read_only(&path)
        .map_err(|error| CollaborationError::conflict(error.to_string()))?;
    let identity = crate::file_identity::identify(&file)
        .map_err(|error| CollaborationError::conflict(error.to_string()))?;
    let metadata = file
        .metadata()
        .map_err(|error| CollaborationError::conflict(error.to_string()))?;
    if !metadata.is_file() || identity.links != 1 || metadata.len() > 16 * 1024 * 1024 {
        return Err(CollaborationError::forbidden("接续材料不是原普通文件"));
    }
    let mut bytes = Vec::new();
    file.take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| CollaborationError::conflict(error.to_string()))?;
    if preview["handoff"]["contextSha256"] != ledger::hash_bytes(&bytes) {
        return Err(CollaborationError::conflict("接续材料已变化，请重新准备"));
    }
    Ok(())
}

fn files(cwd: &Path, contract: &Value) -> Result<Value> {
    let mut paths = BTreeSet::new();
    for key in ["references", "writableFiles", "resultLocations"] {
        for value in rows(&contract[key]) {
            let Some(value) = value.as_str() else {
                return Err(CollaborationError::invalid("交接合同文件格式无效"));
            };
            let path = Path::new(value);
            let file = if path.is_absolute() {
                path.to_path_buf()
            } else {
                if protected(path)
                    || !path
                        .components()
                        .all(|part| matches!(part, std::path::Component::Normal(_)))
                {
                    return Err(CollaborationError::forbidden(
                        "交接材料引用超出当前项目或属于受保护路径",
                    ));
                }
                let candidate = cwd.join(path);
                if !candidate.exists() {
                    continue;
                }
                candidate
            };
            paths.insert(file);
        }
    }
    // Bind the Git checkout and index as well as the precise changed files when a repository exists.
    let does_exist = cwd.ancestors().any(|dir| dir.join(".git").exists());
    let git = |args: &[&str]| -> Result<String> {
        let output = std::process::Command::new("git")
            .current_dir(cwd)
            .args([
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .output()
            .map_err(|error| CollaborationError::unavailable(error.to_string()))?;
        if !output.status.success() || output.stdout.len() > 8 * 1024 * 1024 {
            return Err(CollaborationError::conflict("无法核实项目 Git 现场"));
        }
        String::from_utf8(output.stdout)
            .map_err(|_| CollaborationError::conflict("Git 现场含无法核实的文件名"))
    };
    let git_status = if does_exist {
        let root = git(&["rev-parse", "--show-toplevel"])?;
        if !canonical(Path::new(root.trim_end())) || Path::new(root.trim_end()) != cwd {
            return Err(CollaborationError::forbidden(
                "原仓库根目录与接续目录不一致",
            ));
        }
        let unstaged = git(&[
            "ls-files",
            "--modified",
            "--deleted",
            "--others",
            "--exclude-standard",
            "-z",
        ])?;
        let staged = git(&["diff", "--no-ext-diff", "--cached", "--name-only", "-z"])?;
        for file in unstaged
            .split('\0')
            .chain(staged.split('\0'))
            .filter(|file| !file.is_empty())
        {
            paths.insert(cwd.join(file));
        }
        Some(json!({"head":git(&["rev-parse","--verify","HEAD"]).ok().map(|head| head.trim_end().to_owned()),
            "status":git(&["status","--porcelain=v1","-z","--untracked-files=all"])?,"index":git(&["diff","--no-ext-diff","--cached","--raw","--no-abbrev","--no-renames","-z"])?}).to_string())
    } else {
        None
    };
    if paths.len() > 200 {
        return Err(CollaborationError::conflict("交接文件数量超过本次核对范围"));
    }
    let mut entries = Vec::new();
    for path in paths {
        let reference = path
            .to_str()
            .ok_or_else(|| CollaborationError::invalid("交接文件名无效"))?;
        let valid = !protected(&path)
            && path.strip_prefix(cwd).is_ok_and(|relative| {
                !relative.as_os_str().is_empty()
                    && relative
                        .components()
                        .all(|part| matches!(part, std::path::Component::Normal(_)))
            })
            && path.parent().is_some_and(canonical);
        if !valid {
            return Err(CollaborationError::forbidden(
                "交接文件超出当前项目或属于受保护路径",
            ));
        }
        let hash = match std::fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            _ => Some(
                outcomes::rooted_file(cwd, reference, 32 * 1024 * 1024)
                    .map_err(CollaborationError::forbidden)?
                    .1,
            ),
        };
        entries.push(json!({"path":reference,"sha256":hash}));
    }
    Ok(json!({"files":entries,"gitStatus":git_status}))
}

fn source_evidence(backend: &Backend, thread: &str, task: Option<&Value>) -> Result<Value> {
    let engine = &backend.engine;
    let evidence = match task {
        Some(task) => native::read(engine, &backend.workspace, task, false),
        None => native::controller_evidence(engine, &backend.workspace, thread),
    }
    .map_err(CollaborationError::conflict)?;
    let turn = if task.is_some() {
        &evidence
    } else {
        &evidence["turn"]
    };
    if !terminal_turn(turn) || !turn["id"].is_string() {
        return Err(CollaborationError::conflict("原执行回合尚未结束，不能交接"));
    }
    Ok(evidence)
}

fn frozen_host_tasks(engine: &Engine, thread: &str) -> Result<Vec<Value>> {
    if crate::conversations::collaboration_has_host_children(engine, thread)
        .map_err(CollaborationError::unavailable)?
    {
        return Err(CollaborationError::conflict(
            "旧版宿主任务仍在执行或状态待核实，请在原主控会话处理",
        ));
    }
    crate::conversations::collaboration_host_children(engine, thread, &[])
        .map_err(CollaborationError::unavailable)
}

pub(super) fn prepare(
    backend: &Backend,
    thread: &str,
    link: &Value,
    input: &Value,
) -> Result<Value> {
    fields(
        input,
        &[
            "action",
            "operationId",
            "taskId",
            "expectedRevision",
            "summary",
            "nextStep",
            "unresolvedOperations",
            "sourceMessage",
        ],
    )?;
    let operation = id(&input["operationId"])?;
    let summary = bounded(&input["summary"], 12_000)?;
    let next_step = bounded(&input["nextStep"], 12_000)?;
    let unresolved = input["unresolvedOperations"]
        .as_array()
        .filter(|entries| entries.len() <= 20)
        .ok_or_else(|| CollaborationError::invalid("未确定操作清单无效"))?;
    for entry in unresolved {
        bounded(entry, 4096)?;
    }
    let action = input["action"].as_str().unwrap_or_default();
    let engine = &backend.engine;
    let payload = json!({"action":"prepare-handoff","input":input});
    let state = ledger::read(engine)?;
    if let Some(previous) = ledger::previous(&state, thread, operation, &payload)? {
        return state
            .previews
            .iter()
            .find(|preview| {
                preview["previewId"] == previous && preview["controllerThreadId"] == thread
            })
            .cloned()
            .ok_or_else(|| CollaborationError::unavailable("交接账本缺少范围卡"));
    }
    let task_id = (action == "executor-handoff")
        .then(|| id(&input["taskId"]))
        .transpose()?;
    if task_id.is_none()
        && (input.get("taskId").is_some() || input.get("expectedRevision").is_some())
    {
        return Err(CollaborationError::invalid("主控交接不接受执行任务标识"));
    }
    let host_tasks = if task_id.is_none() {
        Some(frozen_host_tasks(engine, thread)?)
    } else {
        None
    };
    let task = task_id
        .map(|task_id| ledger::task(&state, thread, task_id))
        .transpose()?;
    if let Some(task) = task {
        revision(task, &input["expectedRevision"])?;
        if !terminal(task)
            || task["controllerThreadId"] != thread
            || matches!(
                task["handoff"]["state"].as_str(),
                Some("starting" | "unknown")
            )
        {
            return Err(CollaborationError::conflict("原执行状态未核实，不能交接"));
        }
    }
    let related = context(&state, thread, task_id);
    let native = source_evidence(backend, thread, task)?;
    let mut contract = task.map(|task| task["contract"].clone()).unwrap_or_else(
        || json!({"name":"主控接续","goal":summary,"completionCriteria":[next_step]}),
    );
    if task.is_none() {
        for field in ["references", "writableFiles", "resultLocations"] {
            let values: BTreeSet<_> = rows(&related["tasks"])
                .iter()
                .flat_map(|task| rows(&task["contract"][field]))
                .filter_map(Value::as_str)
                .collect();
            contract[field] = json!(values);
        }
    }
    let scope = files(
        Path::new(link["cwd"].as_str().unwrap_or_default()),
        &contract,
    )?;
    let thread_id = task
        .map(|task| &task["executorThreadId"])
        .cloned()
        .unwrap_or_else(|| json!(thread));
    let turn_id = if task.is_some() {
        &native["id"]
    } else {
        &native["turn"]["id"]
    };
    let dir = crate::profile::safe_subdir(&engine.app_data, "conversation-handoff-contexts")
        .map_err(|error| CollaborationError::unavailable(error.to_string()))?;
    let file = dir.join(format!("{}.json", uuid::Uuid::new_v4()));
    let mut snapshot = related.clone();
    if let Some(host_tasks) = &host_tasks {
        snapshot["hostTasks"] = json!(host_tasks);
    }
    let context_hash = ledger::hash_bytes(snapshot.to_string().as_bytes());
    ledger::persist(&file, &snapshot)?;
    let mut handoff = json!({"contextPath":file,"contextSha256":context_hash,"sourceThreadId":thread_id,"sourceTurnId":turn_id,
        "nativeHash":ledger::hash(&native),"stateHash":ledger::hash(&related),"files":scope["files"],"gitStatus":scope["gitStatus"],"summary":summary,"nextStep":next_step,"unresolvedOperations":unresolved});
    if let Some(task) = task {
        handoff["taskId"] = task["taskId"].clone();
        handoff["expectedRevision"] = task["revision"].clone();
        handoff["generation"] = task["generation"].clone();
    }
    if let Some(host_tasks) = host_tasks {
        handoff["hostTasks"] = json!(host_tasks);
    }
    let preview_id = uuid::Uuid::new_v4().to_string();
    let mut preview = json!({"action":action,"handoff":handoff,"previewId":preview_id,"operationId":operation,"intentId":operation,"controllerThreadId":thread,
        "cwd":link["cwd"],"expiresAt":now_ms()+900_000,"contract":contract,"contractHash":ledger::hash(&json!({"action":action,"contract":contract,"handoff":handoff})),"source":{"kind":"ui-confirmation","message":input["sourceMessage"]}});
    if let Some(project) = link.get("projectId") {
        preview["projectId"] = project.clone();
    }
    ledger::update(engine, |state| {
        if state.previews.iter().any(|old| {
            old["controllerThreadId"] == thread
                && old["source"]["message"] == input["sourceMessage"]
                && old["cancelled"] != true
                && (!old["consumedBy"].is_null() || previews::available(old))
        }) {
            return Err(CollaborationError::conflict("本人请求已经用于一个范围卡"));
        }
        state.previews.push(preview.clone());
        ledger::begin(state, thread, operation, &payload, &preview_id, true);
        Ok(preview)
    })
}

fn handoff_text(preview: &Value) -> String {
    let h = &preview["handoff"];
    format!("按用户确认的范围接续既有任务。先核对现有现场；待核实操作需要先查询实际状态。\n合同：{}\n现场摘要：{}\n下一步：{}\n待核实操作：{}\n原会话：{}；原回合：{}\n文件引用与指纹：{}\n只读任务、历史消息、问题快照：{}\nSHA-256：{}", preview["contract"], h["summary"],h["nextStep"],h["unresolvedOperations"],h["sourceThreadId"],h["sourceTurnId"],h["files"],h["contextPath"],h["contextSha256"])
}

pub(super) fn completed(state: &ledger::Ledger, owner: &str, preview: &Value) -> Result<Value> {
    let transfer = &preview["transfer"];
    let next = transfer["candidateThreadId"]
        .as_str()
        .filter(|_| transfer["state"] == "completed")
        .ok_or_else(|| CollaborationError::conflict("上次主控交接结果待核实"))?;
    let tasks: Vec<_> = state
        .tasks
        .iter()
        .filter(|task| rows(&transfer["transferredTaskIds"]).contains(&task["taskId"]))
        .collect();
    Ok(
        json!({"kind":"controller-handoff","controllerThreadId":next,"previousControllerThreadId":owner,"tasks":tasks}),
    )
}

pub(super) fn recover_controller(backend: &Backend, thread: &str) -> Result<()> {
    let engine = &backend.engine;
    for preview in ledger::read(engine)?.previews.into_iter().filter(|row| {
        row["action"] == "controller-handoff"
            && matches!(
                row["transfer"]["state"].as_str(),
                Some("starting" | "unknown")
            )
            && (row["controllerThreadId"] == thread
                || row["transfer"]["candidateThreadId"] == thread)
    }) {
        let (Some(owner), Some(candidate), Some(preview_id)) = (
            preview["controllerThreadId"].as_str(),
            preview["transfer"]["candidateThreadId"].as_str(),
            preview["previewId"].as_str(),
        ) else {
            continue;
        };
        if preview["transfer"]["ownershipApplied"] == true
            && native::finish_controller(engine, owner, candidate, preview_id).is_ok()
        {
            settle_transfer(engine, preview_id)?;
        } else if preview["transfer"]["ownershipApplied"] != true
            && preview["consumedBy"] == preview["transfer"]["operationId"]
            && preview["source"]["message"].is_object()
        {
            if let Some(turn) = preview["transfer"]["candidateTurnId"].as_str() {
                // Recovery observes the exact previously acknowledged turn; it never launches another.
                if let Err(error) = apply_controller(backend, owner, &preview, candidate, turn) {
                    ledger::update(engine, |state| {
                        let row = state
                            .previews
                            .iter_mut()
                            .find(|row| row["previewId"] == preview_id)
                            .ok_or_else(|| CollaborationError::unavailable("交接账本缺少范围卡"))?;
                        if row["transfer"]["state"] != "completed" {
                            row["transfer"]["state"] = "unknown".into();
                            row["transfer"]["error"] = error.message.into();
                        }
                        Ok(())
                    })?;
                }
            }
        }
    }
    Ok(())
}

fn settle_transfer(engine: &Engine, preview_id: &str) -> Result<()> {
    ledger::update(engine, |state| {
        let row = state
            .previews
            .iter_mut()
            .find(|row| {
                row["previewId"] == preview_id && row["transfer"]["ownershipApplied"] == true
            })
            .ok_or_else(|| CollaborationError::unavailable("交接账本缺少已迁移的范围卡"))?;
        row["transfer"]["state"] = "completed".into();
        if let Some(fields) = row["transfer"].as_object_mut() {
            fields.remove("error");
        }
        let operation = row["transfer"]["operationId"]
            .as_str()
            .ok_or_else(|| CollaborationError::unavailable("交接账本缺少确认操作"))?
            .to_owned();
        ledger::finish(state, &operation, None)
    })
}

pub(super) fn confirm(
    backend: &Backend,
    thread: &str,
    preview: &Value,
    operation: &str,
    payload: &Value,
) -> Result<Value> {
    let engine = &backend.engine;
    check_context(engine, preview)?;
    let h = &preview["handoff"];
    let task_id = h["taskId"].as_str();
    let preview_id = preview["previewId"]
        .as_str()
        .ok_or_else(|| CollaborationError::invalid("交接卡身份无效"))?;
    let state = ledger::read(engine)?;
    let task = task_id
        .map(|task_id| ledger::task(&state, thread, task_id))
        .transpose()?;
    let native = source_evidence(backend, thread, task)?;
    let path = Path::new(preview["cwd"].as_str().unwrap_or_default());
    if h["stateHash"] != ledger::hash(&context(&state, thread, task_id))
        || h["nativeHash"] != ledger::hash(&native)
        || files(path, &preview["contract"])?
            != json!({"files":h["files"],"gitStatus":h["gitStatus"]})
    {
        return Err(CollaborationError::conflict(
            "交接现场、回合权限或文件已变化，请重新准备",
        ));
    }
    if let Some(task) = task {
        if task["revision"] != h["expectedRevision"]
            || task["generation"] != h["generation"]
            || task["executorThreadId"] != h["sourceThreadId"]
            || task["currentTurnId"] != h["sourceTurnId"]
            || !terminal(task)
        {
            return Err(CollaborationError::conflict("原执行任务已变化，请重新准备"));
        }
    } else if h["hostTasks"] != json!(frozen_host_tasks(engine, thread)?) {
        return Err(CollaborationError::conflict(
            "旧版宿主任务状态已变化，请在原主控会话处理",
        ));
    }
    ledger::update(engine, |state| {
        if h["stateHash"] != ledger::hash(&context(state, thread, task_id)) {
            return Err(CollaborationError::conflict("交接现场已变化"));
        }
        if let Some(task_id) = task_id {
            tasks::free_scope(
                state,
                thread,
                Some(task_id),
                &preview["contract"]["writableFiles"],
            )?;
            let row = ledger::task_mut(state, thread, task_id)?;
            row["handoff"] =
                json!({"previewId":preview_id,"operationId":operation,"state":"starting"});
            row["executionState"] = "starting".into();
            ledger::changed(row);
        }
        let row = state
            .previews
            .iter_mut()
            .find(|row| *row == preview)
            .filter(|row| previews::available(row))
            .ok_or_else(|| CollaborationError::conflict("确认期间范围卡已变化"))?;
        row["consumedBy"] = operation.into();
        if task_id.is_none() {
            row["transfer"] = json!({"operationId":operation,"state":"starting"});
        }
        ledger::begin(
            state,
            thread,
            operation,
            payload,
            task_id.unwrap_or(preview_id),
            false,
        );
        Ok(())
    })?;
    let executed = if let Some(task) = task {
        execute(backend, thread, preview, task)
    } else {
        transfer(backend, thread, preview, &native)
    };
    ledger::update(engine, |state| {
        if let Err(error) = &executed {
            if let Some(task_id) = task_id {
                let task = ledger::task_mut(state, thread, task_id)?;
                task["handoff"]["state"] = "unknown".into();
                task["executionState"] = "unknown".into();
                task["error"] = json!(error.message);
                ledger::changed(task);
            } else if let Some(row) = state.previews.iter_mut().find(|row| {
                row["previewId"] == preview_id && row["transfer"]["state"] != "completed"
            }) {
                row["transfer"]["state"] = "unknown".into();
                row["transfer"]["error"] = json!(error.message);
            }
        }
        ledger::finish(
            state,
            operation,
            executed.as_ref().err().map(|error| error.message.as_str()),
        )
    })?;
    executed
}

fn execute(backend: &Backend, thread: &str, preview: &Value, source: &Value) -> Result<Value> {
    let engine = &backend.engine;
    let task_id = source["taskId"]
        .as_str()
        .ok_or_else(|| CollaborationError::invalid("交接任务身份无效"))?;
    let mut candidate = source.clone();
    tasks::archive(&mut candidate);
    if let Some(map) = candidate.as_object_mut() {
        map.remove("executorThreadId");
    }
    let mut receipt = None;
    let turn = native::start(
        engine,
        &backend.workspace,
        thread,
        &candidate,
        Some(&handoff_text(preview)),
        |id, execution| {
            ledger::update(engine, |state| {
                let row = ledger::task_mut(state, thread, task_id)?;
                row["handoff"]["candidateThreadId"] = json!(id);
                row["handoff"]["execution"] = execution.clone();
                ledger::changed(row);
                receipt = Some((id.to_owned(), execution.clone()));
                Ok(())
            })
            .map_err(|error| error.message)
        },
    )
    .map_err(CollaborationError::conflict)?;
    let (id, execution) =
        receipt.ok_or_else(|| CollaborationError::unavailable("交接试运行缺少新会话身份"))?;
    candidate["executorThreadId"] = json!(id);
    candidate["currentTurnId"] = json!(turn);
    candidate["execution"] = execution;
    ledger::update(engine, |state| {
        let row = ledger::task_mut(state, thread, task_id)?;
        row["handoff"]["candidateTurnId"] = json!(turn);
        ledger::changed(row);
        Ok(())
    })?;
    native::read(engine, &backend.workspace, &candidate, true)
        .map_err(CollaborationError::conflict)?;
    if preview["handoff"]["nativeHash"]
        != ledger::hash(&source_evidence(backend, thread, Some(source))?)
    {
        return Err(CollaborationError::conflict("原执行回合变化，接管未完成"));
    }
    install_executor(engine, thread, task_id, &preview["previewId"], candidate)
}

fn install_executor(
    engine: &Engine,
    thread: &str,
    task_id: &str,
    preview_id: &Value,
    candidate: Value,
) -> Result<Value> {
    let task = ledger::update(engine, |state| {
        let row = ledger::task_mut(state, thread, task_id)?;
        let mut handoff = row["handoff"].clone();
        if handoff["previewId"] != *preview_id
            || handoff["candidateThreadId"] != candidate["executorThreadId"]
            || handoff["candidateTurnId"] != candidate["currentTurnId"]
            || !matches!(handoff["state"].as_str(), Some("starting" | "unknown"))
            || row["generation"]
                .as_u64()
                .and_then(|generation| generation.checked_add(1))
                != candidate["generation"].as_u64()
        {
            return Err(CollaborationError::conflict("执行交接回执已经变化"));
        }
        let operation = handoff["operationId"]
            .as_str()
            .ok_or_else(|| CollaborationError::unavailable("交接账本缺少确认操作"))?
            .to_owned();
        handoff["state"] = "completed".into();
        let revision = row["revision"].clone();
        *row = candidate;
        row["revision"] = revision;
        row["handoff"] = handoff;
        row["execution"]["verified"] = true.into();
        row["executionState"] = "running".into();
        ledger::changed(row);
        let result = row.clone();
        ledger::finish(state, &operation, None)?;
        Ok(result)
    })?;
    notify(engine, &task);
    Ok(task)
}

pub(super) fn recover_executor(backend: &Backend, thread: &str) -> Result<()> {
    let engine = &backend.engine;
    let state = ledger::read(engine)?;
    for source in state.tasks.iter().filter(|task| {
        (ledger::belongs(task, thread) || task["handoff"]["candidateThreadId"] == thread)
            && matches!(
                task["handoff"]["state"].as_str(),
                Some("starting" | "unknown")
            )
            && task["handoff"]["candidateThreadId"].is_string()
            && task["handoff"]["candidateTurnId"].is_string()
            && task["handoff"]["execution"].is_object()
    }) {
        let handoff = &source["handoff"];
        let Some(preview) = state.previews.iter().find(|preview| {
            preview["action"] == "executor-handoff"
                && preview["previewId"] == handoff["previewId"]
                && preview["consumedBy"] == handoff["operationId"]
                && preview["controllerThreadId"] == source["controllerThreadId"]
                && preview["handoff"]["taskId"] == source["taskId"]
                && preview["handoff"]["generation"] == source["generation"]
                && preview["handoff"]["sourceThreadId"] == source["executorThreadId"]
                && preview["handoff"]["sourceTurnId"] == source["currentTurnId"]
        }) else {
            continue;
        };
        let (Some(owner), Some(task_id)) = (
            source["controllerThreadId"].as_str(),
            source["taskId"].as_str(),
        ) else {
            continue;
        };
        let mut candidate = source.clone();
        tasks::archive(&mut candidate);
        candidate["executorThreadId"] = handoff["candidateThreadId"].clone();
        candidate["currentTurnId"] = handoff["candidateTurnId"].clone();
        candidate["execution"] = handoff["execution"].clone();
        if check_context(engine, preview).is_ok()
            && native::read(engine, &backend.workspace, &candidate, false).is_ok()
            && source_evidence(backend, owner, Some(source))
                .is_ok_and(|turn| preview["handoff"]["nativeHash"] == ledger::hash(&turn))
        {
            install_executor(engine, owner, task_id, &preview["previewId"], candidate)?;
        }
    }
    Ok(())
}

fn transfer(backend: &Backend, thread: &str, preview: &Value, native: &Value) -> Result<Value> {
    let engine = &backend.engine;
    let preview_id = preview["previewId"]
        .as_str()
        .ok_or_else(|| CollaborationError::invalid("交接卡身份无效"))?;
    let mut candidate = None;
    let turn = native::start_controller(
        engine,
        &backend.workspace,
        thread,
        preview_id,
        native,
        &handoff_text(preview),
        |id, link| {
            ledger::update(engine, |state| {
                let row = state
                    .previews
                    .iter_mut()
                    .find(|row| row["previewId"] == preview_id)
                    .ok_or_else(|| CollaborationError::unavailable("交接账本缺少范围卡"))?;
                row["transfer"]["candidateThreadId"] = json!(id);
                row["transfer"]["writable"] = link["controllerContinuation"]["writable"].clone();
                candidate = Some(id.to_owned());
                Ok(())
            })
            .map_err(|error| error.message)
        },
    )
    .map_err(CollaborationError::conflict)?;
    let id =
        candidate.ok_or_else(|| CollaborationError::unavailable("交接试运行缺少新主控身份"))?;
    ledger::update(engine, |state| {
        let row = state
            .previews
            .iter_mut()
            .find(|row| row["previewId"] == preview_id)
            .ok_or_else(|| CollaborationError::unavailable("交接账本缺少范围卡"))?;
        row["transfer"]["candidateTurnId"] = json!(turn);
        Ok(())
    })?;
    apply_controller(backend, thread, preview, &id, &turn)
}

fn apply_controller(
    backend: &Backend,
    thread: &str,
    preview: &Value,
    id: &str,
    turn: &str,
) -> Result<Value> {
    let engine = &backend.engine;
    let preview_id = preview["previewId"]
        .as_str()
        .ok_or_else(|| CollaborationError::invalid("交接卡身份无效"))?;
    check_context(engine, preview)?;
    native::verify_controller_candidate(engine, &backend.workspace, id, turn)
        .map_err(CollaborationError::conflict)?;
    let still = native::controller_source_evidence(engine, &backend.workspace, thread, preview_id)
        .map_err(CollaborationError::conflict)?;
    if preview["handoff"]["nativeHash"] != ledger::hash(&still) {
        return Err(CollaborationError::conflict(
            "原主控回合或权限变化，接管未完成",
        ));
    }
    if preview["handoff"]["hostTasks"] != json!(frozen_host_tasks(engine, thread)?) {
        return Err(CollaborationError::conflict(
            "原主控出现旧版宿主任务，接管尚未核实",
        ));
    }
    // While the two links are frozen, write the new source-of-truth ownership before enabling the candidate.
    let tasks = ledger::update(engine, |state| {
        if preview["handoff"]["stateHash"] != ledger::hash(&context(state, thread, None)) {
            return Err(CollaborationError::conflict("原任务状态在接管期间已变化"));
        }
        let mut tasks = Vec::new();
        for task in state
            .tasks
            .iter_mut()
            .filter(|task| task["controllerThreadId"] == thread)
        {
            task["controllerThreadId"] = json!(id);
            ledger::changed(task);
            tasks.push(task.clone());
        }
        let row = state
            .previews
            .iter_mut()
            .find(|row| {
                row["previewId"] == preview_id
                    && row["transfer"]["ownershipApplied"] != true
                    && row["transfer"]["candidateThreadId"] == id
                    && row["transfer"]["candidateTurnId"] == turn
                    && row["consumedBy"] == row["transfer"]["operationId"]
            })
            .ok_or_else(|| CollaborationError::unavailable("交接账本缺少范围卡"))?;
        row["transfer"]["transferredTaskIds"] =
            json!(tasks.iter().map(|task| &task["taskId"]).collect::<Vec<_>>());
        row["transfer"]["ownershipApplied"] = true.into();
        Ok(tasks)
    })?;
    native::finish_controller(engine, thread, id, preview_id)
        .map_err(CollaborationError::conflict)?;
    settle_transfer(engine, preview_id)?;
    for task in &tasks {
        notify(engine, task);
    }
    Ok(
        json!({"kind":"controller-handoff","controllerThreadId":id,"previousControllerThreadId":thread,"tasks":tasks}),
    )
}
