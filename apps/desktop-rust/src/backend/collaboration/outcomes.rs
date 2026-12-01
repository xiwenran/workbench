use super::*;
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use std::collections::HashSet;
use std::io::{Read, Write};

const FILE: &str = "conversation-outcomes.json";
const NOTE_KEYS: [&str; 4] = ["summary", "solved", "lessons", "limitations"];

fn records(engine: &Engine) -> Result<Vec<Value>> {
    let entries: Vec<Value> = ledger::load(&engine.app_data.join(FILE))?.unwrap_or_default();
    let mut ids = HashSet::new();
    if entries.iter().any(|entry| {
        let outcome = &entry["outcome"];
        !entry["operationId"].is_string()
            || !entry["inputHash"].is_string()
            || !outcome["id"].as_str().is_some_and(|id| ids.insert(id))
            || !outcome["markdown"].is_string()
            || outcome["contentSha256"] != ledger::hash(&outcome["markdown"])
            || !matches!(
                outcome["status"].as_str(),
                Some("prepared" | "saved" | "unknown")
            )
    }) {
        return Err(CollaborationError::unavailable(
            "成果记录索引损坏，已保留原文件",
        ));
    }
    Ok(entries)
}

pub(super) fn list(backend: &Backend, thread: &str) -> Result<Value> {
    let snapshot = snapshot(backend, thread)?;
    Ok(json!(records(&backend.engine)?
        .into_iter()
        .map(|mut row| row["outcome"].take())
        .filter(|outcome| {
            outcome["controllerThreadId"] == thread
                || outcome["executorThreadId"] == thread
                || rows(&snapshot["tasks"])
                    .iter()
                    .any(|task| task["taskId"] == outcome["taskId"])
        })
        .collect::<Vec<_>>()))
}

fn owner(engine: &Engine, thread: &str, task_id: &str, expected: &Value) -> Result<Value> {
    access(engine, thread, true, false)?;
    let state = ledger::read(engine)?;
    let task = ledger::task(&state, thread, task_id)?;
    if task["controllerThreadId"] != thread {
        return Err(CollaborationError::forbidden("请在主控会话记录成果"));
    }
    revision(task, expected)?;
    if task["reviewState"] != "accepted"
        || task["execution"]["verified"] != true
        || !task["executorThreadId"].is_string()
        || !task["currentTurnId"].is_string()
        || !terminal(task)
    {
        return Err(CollaborationError::conflict(
            "请先查看实际产物并完成结果核对",
        ));
    }
    Ok(task.clone())
}

pub(super) fn rooted_file(
    root: &Path,
    reference: &str,
    limit: u64,
) -> std::result::Result<(usize, String), &'static str> {
    let path = Path::new(reference);
    let relative = path.strip_prefix(root).ok().filter(|relative| {
        !relative.as_os_str().is_empty()
            && relative
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
    });
    let Some(relative) =
        relative.filter(|_| path.is_absolute() && !protected(path) && canonical(root))
    else {
        return Err("仅保留引用；未获本项目文件读取范围");
    };
    let base = Dir::open_ambient_dir(root, ambient_authority()).map_err(|_| "项目目录无法读取")?;
    let mut parent = base;
    let directory = relative.parent().ok_or("证据目录无效")?;
    for part in directory.components() {
        parent = parent
            .open_dir_nofollow(part.as_os_str())
            .map_err(|_| "证据目录包含链接或无法读取")?;
    }
    let filename = relative.file_name().ok_or("证据文件名无效")?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = parent
        .open_with(filename, &options)
        .map_err(|_| "证据文件无法安全读取")?
        .into_std();
    let identity = crate::file_identity::identify(&file).map_err(|_| "证据文件身份无法核实")?;
    let before = file.metadata().map_err(|_| "证据文件无法核实")?;
    if !before.is_file() || identity.links != 1 || before.len() > limit || !canonical(path) {
        return Err("文件类型、大小或路径不适合本次核验");
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "证据文件无法安全读取")?;
    let after = file.metadata().map_err(|_| "证据文件无法核实")?;
    let visible = parent
        .open_with(filename, &options)
        .and_then(|file| crate::file_identity::identify(&file.into_std()))
        .map_err(|_| "证据文件身份无法核实")?;
    if before.len() != after.len()
        || before.len() != bytes.len() as u64
        || before.modified().ok() != after.modified().ok()
        || identity != visible
        || !canonical(path)
    {
        return Err("读取期间文件变化");
    }
    Ok((bytes.len(), ledger::hash_bytes(&bytes)))
}

fn evidence(task: &Value) -> Vec<Value> {
    let cwd = Path::new(task["cwd"].as_str().unwrap_or_default());
    rows(&task["evidenceRefs"])
        .iter()
        .filter_map(Value::as_str)
        .map(
            |reference| match rooted_file(cwd, reference, 32 * 1024 * 1024) {
                Ok((bytes, hash)) => {
                    json!({"reference":reference,"status":"verified","bytes":bytes,"sha256":hash})
                }
                Err(reason) => json!({"reference":reference,"status":"unverified","reason":reason}),
            },
        )
        .collect()
}

pub(super) fn check_reuse(task: &mut Value) {
    let audit = &task["evidenceAudit"];
    if !audit.is_object() {
        return;
    }
    let mut reasons = Vec::new();
    if task["execution"]["verified"] != true || task["executionState"] == "unknown" {
        reasons.push("当前原生执行身份无法核实".to_owned());
    }
    if audit["binding"]["turnId"] != task["currentTurnId"]
        || audit["binding"]["generation"] != task["generation"]
        || audit["binding"]["contractHash"] != ledger::hash(&task["contract"])
    {
        reasons.push("合同或执行轮次已变化".to_owned());
    }
    if audit["environmentSha256"].is_string() && audit["reuse"]["state"] == "applicable" {
        reasons.push("旧版工具环境依据未重新核实".to_owned());
    }
    let cwd = Path::new(field(task, "cwd"));
    for (category, allowed) in [
        (
            "inputs",
            rows(&task["contract"]["references"])
                .iter()
                .collect::<Vec<_>>(),
        ),
        (
            "results",
            rows(&task["contract"]["resultLocations"])
                .iter()
                .chain(rows(&task["contract"]["writableFiles"]))
                .collect(),
        ),
    ] {
        for record in rows(&audit[category])
            .iter()
            .filter(|row| row["state"] == "verified")
        {
            let reference = field(record, "ref");
            if !allowed.contains(&&record["ref"])
                || !rooted_file(cwd, reference, 8 * 1024 * 1024).is_ok_and(|(bytes, hash)| {
                    record["sha256"] == hash && record["bytes"].as_u64() == Some(bytes as u64)
                })
            {
                reasons.push(format!("文件内容或可读取条件变化：{reference}"));
            }
        }
    }
    if !reasons.is_empty() {
        task["evidenceAudit"]["reuse"] = json!({"state":"invalidated","reasons":reasons});
    }
}

pub(super) fn audit(task: &Value, references: &[Value], turn: &Value) -> Value {
    let cwd = Path::new(task["cwd"].as_str().unwrap_or_default());
    let input_refs = rows(&task["contract"]["references"]);
    let allowed_results: Vec<_> = rows(&task["contract"]["resultLocations"])
        .iter()
        .chain(rows(&task["contract"]["writableFiles"]))
        .collect();
    let file = |reference: &Value, allowed: bool| {
        let result = if allowed {
            rooted_file(cwd, reference.as_str().unwrap_or_default(), 8 * 1024 * 1024)
        } else {
            Err("不在已授权普通文件范围")
        };
        match result {
            Ok((bytes, sha256)) => {
                json!({"ref":reference,"state":"verified","bytes":bytes,"sha256":sha256})
            }
            Err(reason) => json!({"ref":reference,"state":"unverified","reason":reason}),
        }
    };
    let absolute = |reference: &&Value| {
        reference
            .as_str()
            .is_some_and(|path| Path::new(path).is_absolute())
    };
    let inputs: Vec<_> = input_refs
        .iter()
        .filter(absolute)
        .map(|reference| file(reference, true))
        .collect();
    let results: Vec<_> = references
        .iter()
        .filter(absolute)
        .map(|reference| file(reference, allowed_results.contains(&reference)))
        .collect();
    let manual: Vec<_> = input_refs
        .iter()
        .chain(references)
        .filter(|reference| !absolute(reference))
        .collect();
    let mut native = Vec::new();
    for item in rows(&turn["items"])
        .iter()
        .filter(|item| item["id"].is_string())
        .take(32)
    {
        let keys: &[&str] = match item["type"].as_str() {
            Some("agentMessage") => &["phase", "text"],
            Some("commandExecution") => &["command", "exitCode"],
            Some("dynamicToolCall") => &["tool", "arguments", "success"],
            Some("fileChange") => &["changes", "status"],
            _ => continue,
        };
        let facts: serde_json::Map<String, Value> = keys
            .iter()
            .filter_map(|key| {
                item.get(*key)
                    .map(|value| ((*key).to_owned(), value.clone()))
            })
            .collect();
        let mut entry = json!({"itemId":item["id"],"type":item["type"],"sourceSha256":ledger::hash(&Value::Object(facts))});
        for field in ["status", "exitCode"] {
            if let Some(value) = item.get(field) {
                entry[field] = value.clone();
            }
        }
        native.push(entry);
    }
    let mut reasons = vec!["工具与执行环境的稳定依据未建立"];
    if task["contractHash"] != ledger::hash(&task["contract"]) {
        reasons.push("合同摘要不一致");
    }
    if !manual.is_empty() {
        reasons.push("含文字或网址依据，保留人工核对");
    }
    if inputs
        .iter()
        .chain(&results)
        .any(|row| row["state"] != "verified")
    {
        reasons.push("部分文件未安全核实");
    }
    if results.is_empty() {
        reasons.push("没有已核实的结果文件");
    }
    let mut execution =
        json!({"provider":task["execution"]["provider"].as_str().unwrap_or("openai")});
    for key in ["model", "effort"] {
        if let Some(value) = task["execution"].get(key) {
            execution[key] = value.clone();
        }
    }
    json!({"version":1,"checkedAt":now(),"binding":{"taskId":task["taskId"],"generation":task["generation"],"turnId":task["currentTurnId"],"contractHash":ledger::hash(&task["contract"]),
        "goalSha256":ledger::hash(&task["contract"]["goal"]),"inputRefsSha256":ledger::hash(&task["contract"]["references"]),"executionSha256":ledger::hash(&execution)},
        "toolsSha256":ledger::hash(&json!(native.iter().filter(|row| row["type"] != "agentMessage").collect::<Vec<_>>())),"native":native,"inputs":inputs,"results":results,"manualRefs":manual,
        "reuse":{"state":"unverified","reasons":reasons}})
}

fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn render(outcome: &Value) -> (String, String) {
    let overview = field(&outcome["notes"], "summary");
    let result = field(outcome, "result");
    let overview = if overview.is_empty() {
        result
    } else {
        overview
    };
    let notes = &outcome["notes"];
    let mut refs = rows(&outcome["evidence"])
        .iter()
        .map(|item| {
            let reference = field(item, "reference");
            if item["status"] == "verified" {
                format!(
                    "- {reference}：已核验文件，{} 字节，SHA-256：{}",
                    item["bytes"],
                    field(item, "sha256")
                )
            } else {
                format!("- {reference}：待核实，{}", field(item, "reason"))
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    if refs.is_empty() {
        refs = "尚未登记文件证据。".into();
    }
    let solved = field(notes, "solved");
    let solved = if solved.is_empty() {
        String::new()
    } else {
        format!("解决的问题：{solved}\n\n")
    };
    let note = |key: &str, fallback: &'static str| {
        notes[key]
            .as_str()
            .filter(|note| !note.is_empty())
            .unwrap_or(fallback)
    };
    let title = field(outcome, "title");
    let markdown = format!("# {title}\n\n{overview}\n\n## 完成范围\n\n{}\n\n{solved}执行回合已结束，用户已核对成果。文件核验覆盖下列文件的存在与内容指纹。交付、上传和公开发布尚未登记。\n\n## 结果与证据\n\n{}\n\n{refs}\n\n## 经验与待办\n\n{}\n\n{}\n\n## 来源\n\n记录时间：{}\n\n核对时间：{}\n\n任务：{}；执行轮次：{}\n\n主会话：{}\n\n执行会话：{}；原生回合：{}\n", field(outcome,"goal"),
        if result.is_empty() {"原会话未提供结果正文，以用户填写的说明和证据为准。"} else {result}, note("lessons","尚未填写可复用经验。"), note("limitations","尚未填写后续安排。"),
        field(outcome,"createdAt"),field(outcome,"reviewedAt"),field(outcome,"taskId"),outcome["generation"],field(outcome,"controllerThreadId"),field(outcome,"executorThreadId"),field(outcome,"turnId"));
    let line = format!(
        "- {}：已核对；{}。详细记录：{}。交付、上传与公开发布待登记。",
        title.lines().collect::<Vec<_>>().join(" ").trim(),
        overview
            .lines()
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .chars()
            .take(160)
            .collect::<String>(),
        field(outcome, "id")
    );
    (markdown, line)
}

fn same_source(outcome: &Value, task: &Value) -> Result<()> {
    let fields = [
        ("taskId", "taskId"),
        ("generation", "generation"),
        ("contractHash", "contractHash"),
        ("taskRevision", "revision"),
        ("cwd", "cwd"),
        ("projectId", "projectId"),
        ("executorThreadId", "executorThreadId"),
        ("turnId", "currentTurnId"),
        ("controllerThreadId", "controllerThreadId"),
    ];
    if fields
        .iter()
        .any(|(record, task_key)| outcome[*record] != task[*task_key])
    {
        return Err(CollaborationError::conflict(
            "任务或结果已变化，请重新生成成果预览",
        ));
    }
    Ok(())
}

pub(super) fn prepare(
    engine: &Engine,
    thread: &str,
    task_id: &str,
    input: &Value,
) -> Result<Value> {
    fields(input, &["operationId", "expectedRevision", "notes"])?;
    let operation = id(&input["operationId"])?;
    let task = owner(engine, thread, task_id, &input["expectedRevision"])?;
    let notes = &input["notes"];
    fields(notes, &NOTE_KEYS)?;
    if NOTE_KEYS.iter().any(|key| {
        notes[*key]
            .as_str()
            .is_none_or(|text| text.encode_utf16().count() > 12_000)
    }) || field(notes, "summary").trim().is_empty() && field(&task, "result").trim().is_empty()
    {
        return Err(CollaborationError::invalid(
            "请填写成果说明，各项最多 12000 字符",
        ));
    }
    let mut entries = records(engine)?;
    let file = engine.app_data.join(FILE);
    if let Some(entry) = entries.iter().find(|entry| {
        entry["outcome"]["taskId"] == task_id
            && entry["outcome"]["generation"] == task["generation"]
            && entry["outcome"]["status"] == "unknown"
    }) {
        same_source(&entry["outcome"], &task)?;
        return Ok(entry.clone());
    }
    let evidence = evidence(&task);
    let input_hash = ledger::hash(&json!({"task":task,"notes":notes,"evidence":evidence}));
    if let Some(entry) = entries.iter_mut().find(|entry| {
        entry["operationId"] == operation
            || rows(&entry["operationIds"]).contains(&json!(operation))
    }) {
        if entry["inputHash"] != input_hash {
            return Err(CollaborationError::conflict("同一操作已绑定其他成果"));
        }
        if entry["outcome"]["status"] == "prepared"
            && entry["expiresAt"].as_u64().unwrap_or_default() <= now_ms()
        {
            entry["expiresAt"] = json!(now_ms() + 600_000);
            let copy = entry.clone();
            ledger::persist(&file, &entries)?;
            return Ok(copy);
        }
        return Ok(entry.clone());
    }
    if let Some(entry) = entries.iter_mut().find(|entry| {
        entry["inputHash"] == input_hash
            && (entry["outcome"]["status"] == "saved"
                || entry["expiresAt"].as_u64().unwrap_or_default() > now_ms())
    }) {
        let mut ids = rows(&entry["operationIds"]).to_vec();
        ids.push(json!(operation));
        entry["operationIds"] = json!(ids);
        let copy = entry.clone();
        ledger::persist(&file, &entries)?;
        return Ok(copy);
    }
    let reviewed_at = task["reviewedAt"].as_str();
    let mut outcome = json!({"id":uuid::Uuid::new_v4().to_string(),"taskId":task_id,"generation":task["generation"],"contractHash":task["contractHash"],"taskRevision":task["revision"],
        "controllerThreadId":thread,"executorThreadId":task["executorThreadId"],"turnId":task["currentTurnId"],"cwd":task["cwd"],"title":task["contract"]["name"],"goal":task["contract"]["goal"],
        "result":field(&task,"result"),"notes":notes,"evidence":evidence,"createdAt":now(),"reviewedAt":reviewed_at.unwrap_or("待核实：旧任务未保存独立核对时间"),
        "reviewTimeVerified":reviewed_at.is_some_and(|text| time::OffsetDateTime::parse(text,&time::format_description::well_known::Rfc3339).is_ok()),"status":"prepared","contentId":uuid::Uuid::new_v4().to_string()});
    if let Some(project) = task.get("projectId") {
        outcome["projectId"] = project.clone();
    }
    let (markdown, roadmap) = render(&outcome);
    outcome["contentSha256"] = ledger::hash_bytes(markdown.as_bytes()).into();
    outcome["markdown"] = markdown.into();
    outcome["roadmapLine"] = roadmap.into();
    let entry = json!({"outcome":outcome,"operationId":operation,"inputHash":input_hash,"expiresAt":now_ms()+600_000});
    entries.push(entry.clone());
    ledger::persist(&file, &entries)?;
    Ok(entry)
}

fn project_draft(
    root: &Path,
    record: &Value,
    recovering: bool,
) -> std::result::Result<String, Box<dyn std::error::Error>> {
    let id = field(record, "contentId");
    if !crate::conversations::is_thread_id(id) || !canonical(root) {
        return Err("草稿身份或项目目录无效".into());
    }
    let holder = Dir::open_ambient_dir(root, ambient_authority())?;
    let open = |base: &Dir, name: &str| -> std::io::Result<Dir> {
        if !recovering {
            match base.create_dir(name) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(error),
            }
        }
        base.open_dir_nofollow(name)
    };
    let drafts = open(&open(&holder, "content")?, "items")?;
    let body_name = format!("{id}.md");
    let meta_name = format!("{id}.json");
    let source = json!({"threadId":record["executorThreadId"],"turnId":record["turnId"]});
    if !recovering {
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        let body = field(record, "markdown");
        if body.trim().is_empty() || record["contentSha256"] != ledger::hash_bytes(body.as_bytes())
        {
            return Err("草稿正文摘要无效".into());
        }
        let meta = json!({"id":id,"title":record["title"],"createdAt":now_ms(),"status":"draft","source":source});
        let mut file = drafts.open_with(&body_name, &options)?;
        file.write_all(body.as_bytes())?;
        file.sync_all()?;
        let mut file = drafts.open_with(&meta_name, &options)?;
        file.write_all(&serde_json::to_vec_pretty(&meta)?)?;
        file.sync_all()?;
    }
    let body_path = root.join("content").join("items").join(&body_name);
    let digest = rooted_file(
        root,
        body_path.to_str().ok_or("草稿文件名无效")?,
        4 * 1024 * 1024,
    )?
    .1;
    if record["contentSha256"] != digest {
        return Err("项目文稿已变化，拒绝覆盖".into());
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let meta_file = drafts.open_with(&meta_name, &options)?.into_std();
    if !meta_file.metadata()?.is_file() || crate::file_identity::identify(&meta_file)?.links != 1 {
        return Err("草稿来源文件无法核实".into());
    }
    let meta: Value = serde_json::from_reader(meta_file.take(1_048_576))?;
    if meta["id"] != id
        || meta["title"] != record["title"]
        || meta["source"] != source
        || !matches!(meta["status"].as_str(), Some("draft" | "confirmed"))
        || !meta["createdAt"].is_number()
    {
        return Err("草稿字节或来源未核实".into());
    }
    Ok(body_path.to_str().ok_or("草稿文件名无效")?.to_owned())
}

pub(super) fn save(backend: &Backend, thread: &str, task_id: &str, input: &Value) -> Result<Value> {
    fields(
        input,
        &["expectedRevision", "outcomeId", "expectedHash", "confirmed"],
    )?;
    let engine = &backend.engine;
    let task = owner(engine, thread, task_id, &input["expectedRevision"])?;
    let project_id = task["projectId"].as_str().ok_or_else(|| {
        CollaborationError::forbidden("请先为当前目录登记项目；成果预览仍可导出 Markdown")
    })?;
    let projects = backend
        .workspace
        .projects()
        .map_err(|error| CollaborationError::unavailable(error.to_string()))?;
    let cwd = Path::new(field(&task, "cwd"));
    if !canonical(cwd)
        || !projects.iter().any(|project| {
            project["id"] == project_id
                && project["path"]
                    .as_str()
                    .and_then(|path| dunce::canonicalize(path).ok())
                    .is_some_and(|path| path == cwd)
        })
    {
        return Err(CollaborationError::forbidden("项目目录与任务来源不一致"));
    }
    let mut entries = records(engine)?;
    let index = entries
        .iter()
        .position(|row| {
            row["outcome"]["id"] == input["outcomeId"]
                && row["outcome"]["contentSha256"] == input["expectedHash"]
                && input["confirmed"] == true
        })
        .ok_or_else(|| CollaborationError::forbidden("请核对完整成果预览后确认保存"))?;
    let record = &entries[index]["outcome"];
    same_source(record, &task)?;
    let recovering = matches!(record["status"].as_str(), Some("unknown" | "saved"));
    if record["status"] == "saved" {
        project_draft(cwd, record, true)
            .map_err(|error| CollaborationError::conflict(error.to_string()))?;
        return Ok(record.clone());
    }
    if !recovering {
        if entries[index]["expiresAt"].as_u64().unwrap_or_default() <= now_ms() {
            return Err(CollaborationError::conflict("成果预览已过期，请重新生成"));
        }
        if record["evidence"] != json!(evidence(&task)) {
            return Err(CollaborationError::conflict(
                "成果文件已变化，请重新核对后生成预览",
            ));
        }
    }
    let path = engine.app_data.join(FILE);
    entries[index]["outcome"]["status"] = "unknown".into();
    ledger::persist(&path, &entries)?;
    let saved = project_draft(cwd, &entries[index]["outcome"], recovering);
    let record = &mut entries[index]["outcome"];
    match &saved {
        Ok(path) => {
            record["savedPath"] = json!(path);
            record["status"] = "saved".into();
            if let Some(fields) = record.as_object_mut() {
                fields.remove("error");
            }
        }
        Err(error) => record["error"] = error.to_string().into(),
    }
    let output = record.clone();
    ledger::persist(&path, &entries)?;
    saved.map_err(|error| CollaborationError::conflict(error.to_string()))?;
    notify(engine, &task);
    Ok(output)
}
