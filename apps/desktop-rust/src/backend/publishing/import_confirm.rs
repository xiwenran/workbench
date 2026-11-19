use super::{
    cli_workspace,
    feishu::{self, ImportWriter, ProjectAnchor},
    import_preview, import_schedule,
    local::dir_identity,
    sources::{import_material, registry},
    Backend, Body,
};
use crate::{
    backend::{error, json_response, rongjing::export_directory_is_current},
    conversations::{is_thread_id, public_value},
    file_identity::Identity,
    workspace::{read_scoped_bytes, write_record_checked},
};
use cap_std::fs::Dir;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io,
    sync::{atomic::Ordering, Arc, Mutex},
};

const LIMIT: u64 = 4 * 1024 * 1024;

#[derive(Default)]
pub(in crate::backend) struct Jobs(Mutex<Option<String>>);

struct Active {
    backend: Arc<Backend>,
    id: String,
}

impl Drop for Active {
    fn drop(&mut self) {
        if let Ok(mut state) = self.backend.publishing_import_jobs.0.lock() {
            if state.as_deref() == Some(self.id.as_str()) {
                *state = None;
            }
        }
    }
}

struct Journal {
    dir: Dir,
    identity: Identity,
}

impl Journal {
    fn open(owner: &ProjectAnchor, create: bool) -> Result<Option<Self>, String> {
        registry(owner, create)?
            .map(|dir| {
                let identity = dir_identity(&dir)?;
                Ok(Self { dir, identity })
            })
            .transpose()
    }

    fn get(&self, name: &str) -> Result<Option<(Vec<u8>, Value)>, String> {
        let Some(bytes) =
            read_scoped_bytes(&self.dir, name, LIMIT).map_err(|_| "建档回执无法读取")?
        else {
            return Ok(None);
        };
        let data = serde_json::from_slice(&bytes).map_err(|_| "建档回执格式无效")?;
        Ok(Some((bytes, data)))
    }

    fn save(
        &self,
        owner: &ProjectAnchor,
        name: &str,
        data: &Value,
        previous: Option<&[u8]>,
        current: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let payload = serde_json::to_vec_pretty(data).map_err(|_| "建档回执无法编码")?;
        if payload.len() as u64 > LIMIT {
            return Err("建档回执超出范围".into());
        }
        write_record_checked(&self.dir, name, &payload, previous, || {
            current().map_err(io::Error::other)?;
            if !export_directory_is_current(&owner.path().join(".zhifa/runtime"), &self.identity) {
                return Err(io::Error::other("建档回执目录已变化"));
            }
            Ok(())
        })
        .map_err(|error| format!("建档回执保存未确认：{error}"))
    }
}

pub(in crate::backend) async fn handle_confirm(
    backend: Arc<Backend>,
    body: Incoming,
) -> Response<Body> {
    let Ok(body) = Limited::new(body, 16 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "建档确认参数过大");
    };
    let Ok(Value::Object(mut input)) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "建档确认参数无效");
    };
    let Some(project) = input.remove("projectId").and_then(|value| {
        value
            .as_str()
            .filter(|id| is_thread_id(id))
            .map(str::to_owned)
    }) else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    if input.remove("confirmed") != Some(Value::Bool(true)) {
        return error(StatusCode::BAD_REQUEST, "请明确确认已核对的建档预览");
    }
    match tokio::task::spawn_blocking(move || confirm(backend, &project, Value::Object(input)))
        .await
    {
        Ok(Ok(result)) => json_response(StatusCode::OK, result),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "建档确认未取得结果，请核对原预览编号",
        ),
    }
}

pub(in crate::backend) fn confirm(
    backend: Arc<Backend>,
    project: &str,
    input: Value,
) -> Result<Value, String> {
    if !input.as_object().is_some_and(|obj| {
        obj.keys()
            .all(|key| matches!(key.as_str(), "previewId" | "approvalFingerprint"))
    }) {
        return Err("建档确认参数无效".into());
    }
    let id = input["previewId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("预览编号无效")?;
    let owner = ProjectAnchor::open(&backend, project).map_err(|(_, message)| message)?;
    let current = || owner_current(&backend, &owner, project);
    current()?;
    let name = job_name(id);
    if let Some(journal) = Journal::open(&owner, false)? {
        if let Some((_, existing)) = journal.get(&name)? {
            check_job(&existing, project, id)?;
            current()?;
            return Ok(json!({"jobId":id}));
        }
    }
    legacy_writer_idle(&backend)?;
    {
        let mut slot = backend
            .publishing_import_jobs
            .0
            .lock()
            .map_err(|_| "建档任务暂不可用")?;
        if slot.is_some() {
            return Err("已有建档正在确认或执行，请先查询原任务".into());
        }
        *slot = Some(id.into());
    }
    let active = Active {
        backend: backend.clone(),
        id: id.into(),
    };
    let saved = backend.publishing_import_previews.lookup(id)?;
    let proof = &saved["proof"];
    if proof["projectId"] != project || proof["previewId"] != id {
        return Err("预览不属于当前发布工作区".into());
    }
    let approval = saved["approvalFingerprint"].as_str();
    if input
        .get("approvalFingerprint")
        .is_some_and(|value| !value.is_string())
        || input["approvalFingerprint"].as_str() != approval
    {
        return Err("同主题审批摘要与预览不符，请重新核对".into());
    }
    let rows = proof["entries"]
        .as_array()
        .filter(|rows| !rows.is_empty())
        .ok_or("原预览缺少可建档条目")?;
    let data = json!({"records":rows.iter().map(|row| &row["input"]).collect::<Vec<_>>()});
    let (_, checked) = import_preview::build(&backend, project, data, id)?;
    if checked.as_ref() != Some(&saved) {
        return Err("排期、素材、账号或飞书记录已变化，请重新预览".into());
    }
    let journal = Journal::open(&owner, true)?.ok_or("建档回执目录不可用")?;
    let total_assets = rows
        .iter()
        .map(|entry| {
            ["images", "videos"]
                .into_iter()
                .map(|key| entry["source"][key].as_array().map_or(0, Vec::len))
                .sum::<usize>()
        })
        .sum::<usize>();
    let initial = json!({"id":id,"previewId":id,"projectId":project,"ownerRuntime":"rust",
        "state":"running","progress":{"done":0,"total":rows.len(),"imageDone":0,"imageTotal":total_assets},"results":[],
        "uploadCopyCleanup":{"state":"kept","removed":[],"reason":"当前建档任务保留素材副本"}});
    journal.save(&owner, &name, &initial, None, current)?;
    let proof = proof.clone();
    let project = project.to_owned();
    std::thread::Builder::new()
        .name("workbench-import".into())
        .spawn(move || run(active, owner, project, journal, proof))
        .map_err(|_| "建档已登记，执行状态待核对，请查原任务")?;
    Ok(json!({"jobId":id}))
}

fn job_name(id: &str) -> String {
    format!("job-{id}.json")
}

fn check_job(value: &Value, project: &str, id: &str) -> Result<(), String> {
    if value["id"] != id
        || value["projectId"] != project
        || !matches!(
            value["state"].as_str(),
            Some("running" | "completed" | "failed")
        )
    {
        return Err("建档任务归属或状态无法核对".into());
    }
    Ok(())
}

fn owner_current(backend: &Backend, owner: &ProjectAnchor, project: &str) -> Result<(), String> {
    if backend.closing.load(Ordering::Acquire) || !owner.current(backend, project) {
        return Err("发布工作区已变化或正在关闭，建档已停止".into());
    }
    Ok(())
}

fn legacy_writer_idle(backend: &Backend) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if backend.production {
        let old = backend
            .engine
            .home
            .join("Library/Application Support/工作台");
        for marker in ["SingletonLock", "SingletonSocket"] {
            match std::fs::symlink_metadata(old.join(marker)) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Ok(_) => return Err("旧工作台仍占用正式配置，请退出旧版后再建档".into()),
                Err(_) => return Err("旧工作台占用状态无法核对，建档已停止".into()),
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = backend;
    Ok(())
}

fn run(active: Active, owner: ProjectAnchor, project: String, journal: Journal, proof: Value) {
    let id = &active.id;
    let name = job_name(id);
    let store = || owner_current(&active.backend, &owner, &project);
    let Some(rows) = proof["entries"].as_array() else {
        return;
    };
    let mut failure = false;
    let mut uploaded = 0usize;
    let mut created = Vec::new();
    for entry in rows {
        let note = entry["input"]["noteKey"].as_str().unwrap_or_default();
        let original = run_entry(
            &active.backend,
            &owner,
            &project,
            &journal,
            &proof,
            entry,
            &mut uploaded,
            &created,
        );
        let (result, unknown) = match original {
            Ok(value) => (value, false),
            Err(Outcome::Failed(message)) => {
                failure = true;
                (
                    json!({"noteKey":note,"status":"failed","error":message}),
                    false,
                )
            }
            Err(Outcome::Unknown(record)) => {
                failure = true;
                (
                    json!({"noteKey":note,"status":"unknown","recordId":record,
                    "error":"飞书建档结果待确认，请用原指纹查询，勿重复建档"}),
                    true,
                )
            }
        };
        if result["status"] == "created" {
            if let (Ok(platform), Some(id), Some(fingerprint)) = (
                import_schedule::platform(&entry["input"]["platform"]),
                result["recordId"].as_str(),
                entry["fingerprint"].as_str(),
            ) {
                created.push((platform, id.to_owned(), fingerprint.to_owned()));
            }
        }
        let update = || -> Result<(), String> {
            let (previous, mut job) = journal.get(&name)?.ok_or("原建档任务不可读取")?;
            check_job(&job, &project, id)?;
            let records = job["results"]
                .as_array_mut()
                .ok_or("建档任务结果格式无效")?;
            records.push(result);
            job["progress"]["done"] = json!(records.len());
            job["progress"]["imageDone"] = json!(uploaded);
            journal.save(&owner, &name, &job, Some(&previous), store)
        };
        if update().is_err() || unknown {
            break;
        }
    }
    if let Ok(Some((previous, mut job))) = journal.get(&name) {
        if check_job(&job, &project, id).is_ok() {
            let done = job["progress"]["done"].as_u64().unwrap_or_default() as usize;
            job["state"] = json!(if failure || done != rows.len() {
                "failed"
            } else {
                "completed"
            });
            let _ = journal.save(&owner, &name, &job, Some(&previous), store);
        }
    }
}

enum Outcome {
    Failed(String),
    Unknown(Option<String>),
}

impl From<String> for Outcome {
    fn from(text: String) -> Self {
        Self::Failed(text)
    }
}

impl From<&str> for Outcome {
    fn from(text: &str) -> Self {
        Self::Failed(text.into())
    }
}

fn run_entry(
    backend: &Backend,
    owner: &ProjectAnchor,
    project: &str,
    journal: &Journal,
    proof: &Value,
    entry: &Value,
    uploaded: &mut usize,
    created: &[(feishu::Platform, String, String)],
) -> Result<Value, Outcome> {
    let input = &entry["input"];
    let platform = import_schedule::platform(&input["platform"])?;
    let note = input["noteKey"].as_str().ok_or("预览缺少笔记编号")?;
    let fingerprint = entry["fingerprint"]
        .as_str()
        .filter(|value| digest(value))
        .ok_or("预览指纹无效")?;
    let approved = &entry["binding"];
    let current = || -> Result<(), String> {
        owner_current(backend, owner, project)?;
        legacy_writer_idle(backend)?;
        if feishu::integration_state(backend)?.generation()
            != proof["connectionGeneration"]
                .as_u64()
                .ok_or("飞书连接凭据无效")?
        {
            return Err("飞书连接已变化，建档已停止".into());
        }
        if cli_workspace(backend, project)?["revision"] != proof["workspaceRevision"] {
            return Err("排期草稿已变化，建档已停止".into());
        }
        current_account(backend, owner, project, input, &approved["account"])
    };
    current()?;
    let material = import_material(
        backend,
        project,
        input["scanId"].as_str().ok_or("缺少扫描编号")?,
        input["sourceId"].as_str().ok_or("缺少素材来源")?,
        note,
        serde_json::from_value::<Option<Vec<usize>>>(input["imageIndexes"].clone())
            .map_err(|_| "预览图片选择无效")?
            .as_deref(),
    )?;
    if material.proof() != entry["source"] {
        return Err("已确认素材发生变化，请重新预览".into());
    }
    let mut writer = ImportWriter::open(
        backend,
        platform,
        approved["destination"].as_str().ok_or("原飞书目标缺失")?,
        &current,
    )?;
    let found = writer.locate(fingerprint, &current)?;
    if let Some(existing) = found {
        return existing_result(note, entry, &existing);
    }
    if !entry["existingRecordId"].is_null() {
        return Err("预览中的原飞书记录已变化，已停止建档".into());
    }
    let receipt = format!("import-{fingerprint}.json");
    if journal.get(&receipt)?.is_some() {
        return Err("上次建档结果需先核对，已阻止重复提交".into());
    }
    let mut images = Vec::new();
    let mut videos = Vec::new();
    for (group, items) in [
        (&mut images, &material.images),
        (&mut videos, &material.videos),
    ] {
        for item in items {
            current()?;
            writer.current(backend)?;
            let mut snapshot = material.attachment(owner, item)?;
            let token = writer.upload(&mut snapshot, item.size, &item.name, &current)?;
            *uploaded += 1;
            group.push(json!({"file_token":token}));
        }
    }
    material.verify(owner, &current)?;
    before_create(backend, owner, project, proof, created, &current)?;
    if approved["account"]["channel"] == "yixiaoer" {
        let accounts =
            super::yixiaoer::accounts(backend, project).map_err(|(_, message)| message)?;
        let account = import_preview::current_account(
            &accounts["accounts"],
            platform,
            input["accountName"].as_str().ok_or("预览账号无效")?,
            approved["account"]["id"]
                .as_str()
                .ok_or("预览账号编号无效")?,
        )?;
        if account["loginStatus"] != 1
            || account["frozen"] == true
            || account["operable"] == false
            || account["authenticated"] == false
        {
            return Err("原账号当前不可用，建档已停止".into());
        }
    }
    if let Some(existing) = writer.locate(fingerprint, &current)? {
        return existing_result(note, entry, &existing);
    }
    let mut fields = entry["fields"].clone();
    if !fields.is_object() {
        return Err("预览建档字段无效".into());
    }
    if videos.is_empty() {
        fields["素材"] = json!(images);
    } else {
        fields["素材"] = json!(videos);
        if !images.is_empty() {
            fields["视频封面"] = json!(images);
        }
    }
    let intent = json!({"state":"creating","jobId":proof["previewId"],"projectId":project,
        "fingerprint":fingerprint,"noteKey":note,"topic":entry["topic"],"platform":platform.key(),
        "fields":fields,"imageHashes":material.images.iter().map(|file|file.sha256()).collect::<Vec<_>>()});
    create_from_intent(journal, owner, &receipt, intent, &current, || {
        writer.create_once(&fields)
    })
    .map(|id| {
        result_for(
            note,
            "created",
            &id,
            input["channel"].as_str() == Some("bitbrowser"),
        )
    })
}

fn before_create(
    backend: &Backend,
    owner: &ProjectAnchor,
    project: &str,
    proof: &Value,
    created: &[(feishu::Platform, String, String)],
    current: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    current()?;
    let rows = proof["entries"].as_array().ok_or("原预览排期记录缺失")?;
    let mut schedule = Vec::new();
    let mut topics = HashMap::new();
    let mut required = Vec::new();
    let mut recovering = Vec::new();
    for row in rows {
        let input = &row["input"];
        let note = input["noteKey"].as_str().ok_or("原预览笔记编号缺失")?;
        let topic = row["topic"].as_str().ok_or("原预览主题缺失")?;
        topics.insert(note.to_owned(), topic.to_owned());
        let platform = import_schedule::platform(&input["platform"])?;
        required.push(platform);
        schedule.push(json!({"noteKey":note,"account":input["accountName"],
            "platform":input["platform"],"publishTime":input["scheduledAt"]}));
    }
    let remote = feishu::schedule_rows(backend, project, &required, current)?;
    for row in rows {
        if let Some(id) = row["existingRecordId"].as_str() {
            let platform = import_schedule::platform(&row["input"]["platform"])?;
            let expected = &row["binding"]["recoveredRecordFingerprint"];
            if !expected.is_string()
                || !remote.iter().any(|record| {
                    record.platform == platform
                        && record.record["recordId"] == id
                        && record.record["recordFingerprint"] == *expected
                })
            {
                return Err("预览中的原飞书记录已变化，请重新核对".into());
            }
            recovering.push((platform, id.to_owned()));
        }
    }
    for (platform, id, fingerprint) in created {
        let original = rows
            .iter()
            .find(|row| {
                row["fingerprint"] == *fingerprint && row["input"]["platform"] == platform.key()
            })
            .ok_or("本批已建档记录缺少原批准排期")?;
        if remote.iter().any(|row| {
            row.platform == *platform
                && row.record["recordId"] == *id
                && row.fingerprint == *fingerprint
                && same_reservation(*platform, &row.record, original)
        }) {
            recovering.push((*platform, id.clone()));
        } else {
            return Err("本批已建档记录仍待回读，请先核对原任务".into());
        }
    }
    let workspace = cli_workspace(backend, project)?;
    let checked = import_schedule::validate_prepared(
        owner,
        project,
        &workspace,
        &schedule,
        &topics,
        &remote,
        &recovering,
    )?;
    if checked["approvals"] != proof["approvals"] {
        return Err("同主题审批已变化，请重新预览后确认".into());
    }
    current()
}

fn same_reservation(platform: feishu::Platform, record: &Value, original: &Value) -> bool {
    use time::{format_description::well_known::Rfc3339, OffsetDateTime};
    let minute = record["publishTime"]
        .as_str()
        .and_then(|value| OffsetDateTime::parse(value, &Rfc3339).ok())
        .map(|value| value.unix_timestamp().div_euclid(60));
    let expected = super::local::schedule::scheduled_time(&original["input"]["scheduledAt"])
        .ok()
        .map(|(_, minute)| minute);
    let account = if platform == feishu::Platform::Xiaohongshu {
        "xiaohongshuAccount"
    } else {
        "douyinAccount"
    };
    let topic = record["topic"].as_str().unwrap_or_default();
    minute.is_some()
        && minute == expected
        && record[account] == original["input"]["accountName"]
        && (topic.is_empty() || original["topic"] == topic)
}

fn current_account(
    backend: &Backend,
    owner: &ProjectAnchor,
    project: &str,
    input: &Value,
    approved: &Value,
) -> Result<(), String> {
    let name = input["accountName"].as_str().ok_or("预览账号无效")?;
    if approved["channel"] == "bitbrowser" {
        let (binding, revision) =
            super::bitbrowser::bindings_for_preview(backend, owner, project, name)?;
        if approved["binding"] != binding || approved["revision"] != revision {
            return Err("原比特账号绑定已变化".into());
        }
        return Ok(());
    }
    if approved["channel"] != "yixiaoer" {
        return Err("原发布账号渠道无效".into());
    }
    let scope = super::yixiaoer::feedback_connection_binding(backend)?;
    let (_, revision, bindings) = super::yixiaoer::saved_authorization(&owner.open_directory()?)?;
    let platform = import_schedule::platform(&input["platform"])?;
    if approved["connection"] != json!(scope)
        || approved["revision"] != revision
        || bindings[platform.key()][name] != approved["id"]
    {
        return Err("原蚁小二账号授权或连接已变化".into());
    }
    Ok(())
}

fn digest(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn existing_result(note: &str, entry: &Value, existing: &Value) -> Result<Value, Outcome> {
    let id = existing["recordId"].as_str().ok_or("飞书记录编号无效")?;
    let bit = entry["input"]["channel"] == "bitbrowser";
    if bit
        && (entry["existingRecordId"] != id
            || entry["binding"]["recoveredRecordFingerprint"] != existing["recordFingerprint"])
    {
        return Err("原比特记录与已确认预览不符，已保留原记录".into());
    }
    Ok(result_for(note, "skipped", id, bit))
}

fn result_for(note: &str, status: &str, id: &str, bit: bool) -> Value {
    let mut value = json!({"noteKey":note,"status":status,"recordId":id});
    if bit {
        value["localPublication"] =
            json!({"state":"pending","message":"飞书记录已保存，工作台发布任务关联待处理"});
    }
    value
}

fn create_from_intent(
    journal: &Journal,
    owner: &ProjectAnchor,
    name: &str,
    mut intent: Value,
    current: &impl Fn() -> Result<(), String>,
    submit: impl FnOnce() -> Result<String, String>,
) -> Result<String, Outcome> {
    journal.save(owner, name, &intent, None, current)?;
    current()?;
    let id = submit().map_err(|_| Outcome::Unknown(None))?;
    let before = journal
        .get(name)
        .map_err(|_| Outcome::Unknown(Some(id.clone())))?
        .filter(|(_, found)| *found == intent)
        .ok_or_else(|| Outcome::Unknown(Some(id.clone())))?
        .0;
    intent["state"] = json!("created");
    intent["recordId"] = json!(id);
    journal
        .save(owner, name, &intent, Some(&before), current)
        .map_err(|_| Outcome::Unknown(Some(id.clone())))?;
    Ok(id)
}

pub(in crate::backend) fn job_route(path: &str) -> Option<&str> {
    path.strip_prefix("/api/zhifa/import/jobs/")
        .filter(|id| is_thread_id(id))
}

pub(in crate::backend) async fn handle_job(
    backend: Arc<Backend>,
    id: &str,
    uri: &Uri,
) -> Response<Body> {
    let project = uri
        .query()
        .and_then(|query| tauri::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
        .and_then(|url| {
            let pairs: Vec<_> = url.query_pairs().collect();
            match pairs.as_slice() {
                [(key, id)] if key == "projectId" && is_thread_id(id) => Some(id.to_string()),
                _ => None,
            }
        });
    let Some(project) = project else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    let id = id.to_owned();
    match tokio::task::spawn_blocking(move || job(&backend, &project, &id)).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::NOT_FOUND, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "建档任务回执不可读取"),
    }
}

pub(in crate::backend) fn job(backend: &Backend, project: &str, id: &str) -> Result<Value, String> {
    if !is_thread_id(id) {
        return Err("建档任务编号无效".into());
    }
    let owner = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let journal = Journal::open(&owner, false)?.ok_or("建档任务不存在")?;
    let (_, mut data) = journal.get(&job_name(id))?.ok_or("建档任务不存在")?;
    check_job(&data, project, id)?;
    if data["ownerRuntime"] == "rust" && data["state"] == "running" {
        let active = backend
            .publishing_import_jobs
            .0
            .lock()
            .map_err(|_| "建档运行状态不可读取")?;
        if active.as_deref() != Some(id) {
            data["state"] = json!("failed");
            data["message"] = json!("原建档结果待核对，请用原任务与导入指纹查询，勿重复建档");
        }
    }
    owner_current(backend, &owner, project)?;
    let mut visible = public_value(
        &json!({"id":data["id"],"state":data["state"],"progress":data["progress"],
        "message":data["message"],"uploadCopyCleanup":data["uploadCopyCleanup"],
        "materialSnapshot":data["materialSnapshot"]}),
        0,
    );
    let results = data["results"].as_array().ok_or("建档任务结果格式无效")?;
    visible["results"] = json!(results
        .iter()
        .map(|result| public_value(result, 0))
        .collect::<Vec<_>>());
    Ok(visible)
}

#[cfg(test)]
#[test]
fn import_confirm_keeps_one_creation_intent_after_an_unobserved_response() {
    use std::{cell::Cell, fs};
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let owner = ProjectAnchor::fixture(&root);
    let journal = Journal::open(&owner, true).unwrap().unwrap();
    let writes = Cell::new(0);
    let intent = json!({"state":"creating","jobId":"original","noteKey":"source/topic/note"});
    let uncertain = create_from_intent(
        &journal,
        &owner,
        "import-example.json",
        intent.clone(),
        &|| Ok(()),
        || {
            writes.set(writes.get() + 1);
            Err("mock response lost".into())
        },
    );
    assert!(matches!(uncertain, Err(Outcome::Unknown(None))));
    assert_eq!(
        journal.get("import-example.json").unwrap().unwrap().1,
        intent
    );
    assert!(create_from_intent(
        &journal,
        &owner,
        "import-example.json",
        intent,
        &|| Ok(()),
        || {
            writes.set(writes.get() + 1);
            Ok("duplicate".into())
        }
    )
    .is_err());
    assert_eq!(writes.get(), 1);
    let competing = root.join(".zhifa/runtime/import-race.json");
    let competing_bytes = br#"{"state":"creating","jobId":"other-runtime"}"#;
    let injected = Cell::new(false);
    let race = create_from_intent(
        &journal,
        &owner,
        "import-race.json",
        json!({"state":"creating","jobId":"original"}),
        &|| {
            if !injected.replace(true) {
                fs::write(&competing, competing_bytes).map_err(|error| error.to_string())?;
            }
            Ok(())
        },
        || {
            writes.set(writes.get() + 1);
            Ok("should-not-send".into())
        },
    );
    assert!(race.is_err());
    assert_eq!(writes.get(), 1);
    assert_eq!(fs::read(competing).unwrap(), competing_bytes);
    assert!(
        fs::metadata(root.join(".zhifa/runtime/import-example.json"))
            .unwrap()
            .is_file()
    );
}
