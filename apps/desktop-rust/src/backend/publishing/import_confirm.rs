use crate::file_identity::export_directory_is_current;
use super::{
    cli_workspace,
    feishu::{self, ImportWriter, ProjectAnchor},
    import_preview, import_schedule,
    local::{dir_identity, open_child},
    optional_json,
    sources::{import_material, recover_copy_locations, recycle_import_copies, registry},
    yixiaoer::{self, ApprovedCard, CardQuery},
    Backend, Body,
};
use crate::{
    backend::{error, json_response},
    conversations::is_thread_id,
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

impl Jobs {
    pub(super) fn hold_idle(&self) -> Result<std::sync::MutexGuard<'_, Option<String>>, String> {
        let gate = self.0.try_lock().map_err(|_| "发布建档任务正在运行")?;
        if gate.is_some() {
            return Err("发布建档任务正在运行".into());
        }
        Ok(gate)
    }
}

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
    confirm_with(backend, project, &input, || Ok(()), |backend, id| {
        backend.publishing_import_previews.lookup(id)
    })
}

#[allow(dead_code)]
pub(super) fn confirm_prepared(
    backend: Arc<Backend>,
    project: &str,
    id: &str,
    prepared: &Value,
    grant: impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let mut input = json!({"previewId":id});
    if let Some(fingerprint) = prepared["approvalFingerprint"].as_str() {
        input["approvalFingerprint"] = json!(fingerprint);
    }
    confirm_with(backend, project, &input, grant, |_, _| Ok(prepared.clone()))
}

fn confirm_with(
    backend: Arc<Backend>,
    project: &str,
    input: &Value,
    grant: impl Fn() -> Result<(), String>,
    prepared: impl FnOnce(&Backend, &str) -> Result<Value, String>,
) -> Result<Value, String> {
    let id = input["previewId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("预览编号无效")?;
    let owner = ProjectAnchor::open(&backend, project).map_err(|(_, message)| message)?;
    let current = || {
        grant()?;
        owner_current(&backend, &owner, project)
    };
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
    let saved = prepared(&backend, id)?;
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
        return Err(if proof["entries"]
            .as_array()
            .is_some_and(|entries| entries.iter().any(|entry| !entry["productCard"].is_null()))
        {
            "含商品卡的笔记需要明确确认原发布预览并提供审批摘要"
        } else {
            "同主题审批摘要与预览不符，请重新核对"
        }
        .into());
    }
    let rows = proof["entries"]
        .as_array()
        .filter(|rows| !rows.is_empty())
        .ok_or("原预览缺少可建档条目")?;
    let data = json!({"records":rows.iter().map(|row| &row["input"]).collect::<Vec<_>>()});
    let (_, checked) = import_preview::build(&backend, project, data, id)?;
    if checked.as_ref() != Some(&saved) {
        return Err("排期、素材、账号、商品卡或飞书记录已变化，请重新预览".into());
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

pub(super) fn legacy_writer_idle(_backend: &Backend) -> Result<(), String> {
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
        let mut media_audit = None;
        let original = run_entry(
            &active.backend,
            &owner,
            &project,
            &journal,
            &proof,
            entry,
            &mut uploaded,
            &created,
            &mut media_audit,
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
            Err(Outcome::CardPending(record, reason)) => {
                failure = true;
                (
                    json!({"noteKey":note,"status":"unknown","recordId":record,
                    "error":format!("飞书已返回建档编号，商品卡确认待核对。{reason}")}),
                    true,
                )
            }
        };
        if result["localPublication"]["state"] == "failed" {
            failure = true;
        }
        if result["status"] == "created" {
            if let (Ok(platform), Some(id), Some(fingerprint)) = (
                import_schedule::platform(&entry["input"]["platform"]),
                result["recordId"].as_str(),
                entry["fingerprint"].as_str(),
            ) {
                created.push((platform, id.to_owned(), fingerprint.to_owned()));
            }
        }
        record_import_audit(&active.backend.engine.app_data, &project, entry, &result, media_audit);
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
            let completed = !failure
                && done == rows.len()
                && job["results"].as_array().is_some_and(|results| {
                    results.len() == rows.len()
                        && results.iter().zip(rows).all(|(result, entry)| {
                            result["noteKey"] == entry["input"]["noteKey"]
                                && matches!(result["status"].as_str(), Some("created" | "skipped"))
                                && result["recordId"].as_str().is_some_and(|id| !id.is_empty())
                        })
                });
            let recycle = completed
                && job["results"].as_array().is_some_and(|results| {
                    results.iter().all(|result| result["status"] == "created")
                });
            job["state"] = json!(if recycle {
                "running"
            } else if completed {
                "completed"
            } else {
                "failed"
            });
            job["cleanupPending"] = json!(recycle);
            job["uploadCopyCleanup"] = if recycle {
                json!({"state":"kept","removed":[],"reason":"建档已确认，副本回收结果待核对"})
            } else if completed {
                json!({"state":"kept","removed":[],"reason":"本批有同指纹跳过记录，附件内容未获回读确认"})
            } else {
                json!({"state":"kept","removed":[],"reason":"本批建档回执不完整，已保留副本"})
            };
            if journal
                .save(&owner, &name, &job, Some(&previous), store)
                .is_err()
                || !recycle
            {
                return;
            }
            let Ok(Some((previous, durable))) = journal.get(&name) else {
                return;
            };
            if durable != job {
                return;
            }
            let current = || {
                store()?;
                legacy_writer_idle(&active.backend)
            };
            job["uploadCopyCleanup"] = recycle_import_copies(&owner, &project, id, rows, &current)
                .unwrap_or_else(|reason| json!({"state":"kept","removed":[],"reason":reason}));
            job["state"] = json!("completed");
            job["cleanupPending"] = json!(false);
            let _ = journal.save(&owner, &name, &job, Some(&previous), store);
        }
    }
}

#[derive(Debug)]
enum Outcome {
    Failed(String),
    Unknown(Option<String>),
    CardPending(String, String),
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

fn record_import_audit(
    app_data: &std::path::Path,
    project: &str,
    entry: &Value,
    result: &Value,
    media: Option<super::audit_log::MediaAudit>,
) {
    let status = result["status"].as_str().unwrap_or("unknown");
    let outcome = match status {
        "created" => "succeeded",
        "skipped" => "skipped",
        "failed" => "failed",
        _ => "unknown",
    };
    let input = &entry["input"];
    let title = input["title"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| entry["fields"]["标题"].as_str())
        .or_else(|| input["noteKey"].as_str())
        .unwrap_or_default();
    super::audit_log::record(
        app_data,
        super::audit_log::AuditEvent {
            action: "import_create",
            outcome,
            project_id: project.to_owned(),
            platform: input["platform"].as_str().unwrap_or_default().to_owned(),
            account: input["accountName"].as_str().unwrap_or_default().to_owned(),
            record_id: result["recordId"].as_str().unwrap_or_default().to_owned(),
            title: title.to_owned(),
            scheduled_at: input["scheduledAt"].as_str().map(str::to_owned),
            media,
            retries: 0,
            task_id: None,
            error: result["error"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| {
                    (result["localPublication"]["state"] == "failed")
                        .then(|| result["localPublication"]["message"].as_str().map(str::to_owned))
                        .flatten()
                }),
        },
    );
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
    media_audit: &mut Option<super::audit_log::MediaAudit>,
) -> Result<Value, Outcome> {
    let input = &entry["input"];
    let platform = import_schedule::platform(&input["platform"])?;
    let note = input["noteKey"].as_str().ok_or("预览缺少笔记编号")?;
    let fingerprint = entry["fingerprint"]
        .as_str()
        .filter(|value| digest(value))
        .ok_or("预览指纹无效")?;
    let approved = &entry["binding"];
    let card: Option<ApprovedCard> =
        serde_json::from_value(entry["productCard"].clone()).map_err(|_| "原商品卡预览无效")?;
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
    *media_audit = Some(super::audit_log::MediaAudit {
        image_count: material.images.len(),
        video_count: material.videos.len(),
        ..Default::default()
    });
    let mut writer = ImportWriter::open(
        backend,
        platform,
        approved["destination"].as_str().ok_or("原飞书目标缺失")?,
        &current,
    )?;
    let account_name = input["accountName"].as_str().ok_or("预览账号无效")?;
    let approved_card_current = |card: &ApprovedCard| {
        let id = approved["account"]["id"]
            .as_str()
            .ok_or("原商品卡账号编号无效")?;
        let current_card = yixiaoer::preview_card(
            backend,
            account_name,
            id,
            &CardQuery::Sku(card.sku_id.clone()),
            &current,
        )?;
        if current_card != *card {
            return Err("商品卡或账号已变化，请重新预览".into());
        }
        Ok::<_, String>(())
    };
    let finish_card = |writer: &ImportWriter, record: &Value, card: &ApprovedCard| {
        let id = record["recordId"].as_str().ok_or("飞书记录编号无效")?;
        let filename = writer.card_filename(id)?;
        if record["xiaohongshuCartSkuId"] != card.sku_id
            || record["xiaohongshuAccount"] != account_name
            || record["xiaohongshuPublishChannel"] != "蚁小二"
            || (entry["existingRecordId"].is_string()
                && (entry["existingRecordId"] != id
                    || approved["recoveredRecordFingerprint"] != record["recordFingerprint"]))
        {
            return Err("读回的飞书记录与原商品卡确认不一致".into());
        }
        match yixiaoer::read_approved_card(&backend.engine.app_data, &filename)? {
            Some(saved) if saved == *card => return Ok(()),
            Some(_) => return Err("原记录已有其他商品卡确认，已保留".into()),
            None => (),
        }
        let primary = if material.videos.is_empty() {
            &material.images
        } else {
            &material.videos
        };
        let hashes = primary
            .iter()
            .map(|file| file.sha256())
            .collect::<Vec<_>>();
        verify_card_recovery(
            owner,
            project,
            writer,
            fingerprint,
            card,
            &entry["fields"],
            &hashes,
            record,
        )?;
        material.verify(owner, &current)?;
        approved_card_current(card)?;
        yixiaoer::save_approved_card(&backend.engine.app_data, &filename, card, &current)
    };
    let finish_existing = |writer: &ImportWriter, record: &Value| {
        let mut result = existing_result(note, entry, record)?;
        if let Some(card) = &card {
            finish_card(writer, record, card)?;
            result["productCard"] = json!(card);
        }
        Ok(finish_bit_draft(result, input, || {
            let id = record["recordId"].as_str().ok_or("飞书记录编号无效")?;
            material.verify(owner, &current)?;
            attach_bit_draft(
                journal,
                owner,
                project,
                &writer.scope_hash(id)?,
                entry,
                record,
                &current,
            )
        }))
    };
    let found = writer.locate(fingerprint, &current)?;
    if let Some(existing) = found {
        return finish_existing(&writer, &existing);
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
    for (is_images, group, items) in [
        (true, &mut images, &material.images),
        (false, &mut videos, &material.videos),
    ] {
        for (idx, item) in items.iter().enumerate() {
            current()?;
            writer.current(backend)?;
            let mut snapshot = material.attachment(owner, item)?;
            if is_images && idx == 0 {
                if let Some((width, height, ratio, ok)) =
                    super::audit_log::inspect_cover_dimensions(&mut snapshot)?
                {
                    if let Some(meta) = media_audit.as_mut() {
                        meta.cover_width = Some(width);
                        meta.cover_height = Some(height);
                        meta.cover_ratio = Some(ratio);
                        meta.cover_ratio_ok = Some(ok);
                    }
                }
            }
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
        if account["frozen"] == true
            || account["operable"] == false
            || account["authenticated"] == false
        {
            return Err("原账号当前不可用，建档已停止".into());
        }
    }
    if let Some(existing) = writer.locate(fingerprint, &current)? {
        return finish_existing(&writer, &existing);
    }
    if let Some(card) = &card {
        approved_card_current(card)?;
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
    let primary_hashes = if material.videos.is_empty() {
        material
            .images
            .iter()
            .map(|file| file.sha256())
            .collect::<Vec<_>>()
    } else {
        material
            .videos
            .iter()
            .map(|file| file.sha256())
            .collect::<Vec<_>>()
    };
    let mut intent = json!({"state":"creating","jobId":proof["previewId"],"projectId":project,
        "fingerprint":fingerprint,"noteKey":note,"topic":entry["topic"],"platform":platform.key(),
        "fields":fields,"imageHashes":primary_hashes});
    if let Some(card) = &card {
        intent["productCard"] = json!(card);
        intent["cardTarget"] = json!(writer.card_target(fingerprint));
    }
    create_from_intent(journal, owner, &receipt, intent, &current, || {
        writer.create_once(&fields)
    })
    .and_then(|id| {
        let mut result = json!({"noteKey":note,"status":"created","recordId":id});
        if let Some(card) = &card {
            let record = writer
                .locate(fingerprint, &current)
                .map_err(|error| Outcome::CardPending(id.clone(), error))?
                .filter(|record| record["recordId"] == id)
                .ok_or_else(|| Outcome::CardPending(id.clone(), "暂未读回原飞书记录".into()))?;
            finish_card(&writer, &record, card)
                .map_err(|error| Outcome::CardPending(id.clone(), error))?;
            result["productCard"] = json!(card);
        }
        Ok(finish_bit_draft(result, input, || {
            let record = writer
                .locate(fingerprint, &current)?
                .ok_or("新飞书记录暂未读回")?;
            verify_created_bit_record(&id, entry, &fields, &record)?;
            material.verify(owner, &current)?;
            attach_bit_draft(
                journal,
                owner,
                project,
                &writer.scope_hash(&id)?,
                entry,
                &record,
                &current,
            )
        }))
    })
}

pub(super) fn verify_card_recovery(
    owner: &ProjectAnchor,
    project: &str,
    writer: &ImportWriter,
    fingerprint: &str,
    card: &ApprovedCard,
    fields: &Value,
    hashes: &[String],
    record: &Value,
) -> Result<(), String> {
    let journal = Journal::open(owner, false)?.ok_or("缺少原商品卡建档回执")?;
    let (_, intent) = journal
        .get(&format!("import-{fingerprint}.json"))?
        .ok_or("缺少原商品卡建档回执")?;
    verify_card_intent(
        &intent,
        project,
        fingerprint,
        &json!(writer.card_target(fingerprint)),
        card,
        fields,
        hashes,
        record,
    )
}

fn verify_card_intent(
    intent: &Value,
    project: &str,
    fingerprint: &str,
    target: &Value,
    card: &ApprovedCard,
    expected: &Value,
    hashes: &[String],
    record: &Value,
) -> Result<(), String> {
    use time::{format_description::well_known::Rfc3339, OffsetDateTime};
    let saved = &intent["fields"];
    let mut base = saved.clone();
    let tokens = base
        .as_object_mut()
        .and_then(|fields| {
            if saved["内容类型"] == "视频" {
                fields.remove("视频封面");
            }
            fields.remove("素材")
        })
        .and_then(|files| {
            files.as_array().map(|files| {
                json!(files
                    .iter()
                    .map(|file| &file["file_token"])
                    .collect::<Vec<_>>())
            })
        })
        .ok_or("原商品卡建档缺少已上传素材")?;
    let time = record["publishTime"]
        .as_str()
        .and_then(|value| OffsetDateTime::parse(value, &Rfc3339).ok())
        .map(|value| value.unix_timestamp_nanos() / 1_000_000);
    if !is_thread_id(intent["jobId"].as_str().unwrap_or_default())
        || intent["projectId"] != project
        || intent["platform"] != "xiaohongshu"
        || intent["fingerprint"] != fingerprint
        || intent["cardTarget"] != *target
        || intent["productCard"] != json!(card)
        || intent["imageHashes"] != json!(hashes)
        || !matches!(intent["state"].as_str(), Some("creating" | "created"))
        || (intent["state"] == "created" && intent["recordId"] != record["recordId"])
        || !record["recordId"].is_string()
        || base != *expected
        || record["title"] != saved["标题"]
        || record["description"] != saved["正文"]
        || record["tags"] != json!(feishu::tags(&saved["标签"]))
        || record["xiaohongshuAccount"] != saved["小红书账号"]
        || record["xiaohongshuPublishChannel"] != "蚁小二"
        || record["xiaohongshuStatus"] != "待处理"
        || record["published"] != false
        || !matches!(record["contentType"].as_str(), Some("图文" | "视频"))
        || record["contentType"] != saved["内容类型"]
        || record["xiaohongshuCartSkuId"] != card.sku_id
        || time.is_none()
        || time != saved["发布时间"].as_i64().map(i128::from)
        || tokens.as_array().is_none_or(|tokens| {
            tokens.len() != hashes.len()
                || tokens.is_empty()
                || tokens
                    .iter()
                    .any(|token| token.as_str().is_none_or(str::is_empty))
        })
        || record["attachmentTokens"] != tokens
    {
        return Err("原商品卡建档回执与飞书记录不一致，请核对原笔记".into());
    }
    Ok(())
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
    _project: &str,
    input: &Value,
    approved: &Value,
) -> Result<(), String> {
    let name = input["accountName"].as_str().ok_or("预览账号无效")?;
    if approved["channel"] == "bitbrowser" {
        return Err("比特浏览器发布渠道已停用，请改用蚁小二云发布".into());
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
            || existing["published"] != false
            || !existing["recordFingerprint"].as_str().is_some_and(digest)
            || entry["binding"]["recoveredRecordFingerprint"] != existing["recordFingerprint"])
    {
        return Err("原比特记录与已确认预览不符，已保留原记录".into());
    }
    Ok(json!({"noteKey":note,"status":"skipped","recordId":id}))
}

fn verify_created_bit_record(
    id: &str,
    entry: &Value,
    fields: &Value,
    record: &Value,
) -> Result<(), String> {
    use time::{format_description::well_known::Rfc3339, OffsetDateTime};
    let input = &entry["input"];
    let time = record["publishTime"]
        .as_str()
        .and_then(|value| OffsetDateTime::parse(value, &Rfc3339).ok())
        .map(|value| value.unix_timestamp_nanos() / 1_000_000);
    let tokens = fields["素材"]
        .as_array()
        .ok_or("比特图文缺少已上传的附件")?
        .iter()
        .map(|file| &file["file_token"])
        .collect::<Vec<_>>();
    if record["recordId"] != id
        || record["title"] != input["title"]
        || record["description"] != input["body"]
        || record["tags"] != input["tags"]
        || record["xiaohongshuAccount"] != input["accountName"]
        || record["xiaohongshuPublishChannel"] != "比特浏览器"
        || record["xiaohongshuStatus"] != "待处理"
        || record["published"] != false
        || record["contentType"] != "图文"
        || time.is_none()
        || time != fields["发布时间"].as_i64().map(i128::from)
        || tokens.is_empty()
        || record["attachmentTokens"] != json!(tokens)
    {
        return Err("读回的飞书记录与已确认图文不符".into());
    }
    Ok(())
}

fn finish_bit_draft(
    mut result: Value,
    input: &Value,
    attach: impl FnOnce() -> Result<String, String>,
) -> Value {
    if input["channel"] == "bitbrowser" {
        match attach() {
            Ok(id) => {
                result["feishuTaskId"] = json!(id);
                result["localPublication"] = json!({"state":"draft"});
            }
            Err(reason) => {
                result["localPublication"] = json!({"state":"failed","message":reason});
            }
        }
    }
    result
}

fn attach_bit_draft(
    journal: &Journal,
    owner: &ProjectAnchor,
    project: &str,
    scope: &str,
    entry: &Value,
    record: &Value,
    current: &impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    current()?;
    let record_id = record["recordId"].as_str().ok_or("飞书记录编号无效")?;
    if !digest(scope) || !record["recordFingerprint"].as_str().is_some_and(digest) {
        return Err("比特草稿的原记录身份无效".into());
    }
    let _lease = super::account_safety::LegacyLease::for_workspace(owner)?;
    let root = owner.open_directory()?;
    let folder = open_child(&root, ".publishing", false)?;
    let workspace =
        optional_json(folder.as_ref(), "workspace.json")?.ok_or("比特账号工作区不存在")?;
    if workspace["version"] != 1 || workspace["projectId"] != project {
        return Err("比特账号工作区归属不符".into());
    }
    let tasks = workspace["tasks"]
        .as_array()
        .ok_or("原发布任务列表不可读取")?;
    if tasks
        .iter()
        .any(|task| task["feishu"]["recordId"] == record_id)
    {
        return Err("原飞书记录已有旧版发布任务，请核对原任务".into());
    }
    let input = &entry["input"];
    let name = format!("bit-draft-{scope}.json");
    let approved = json!({"schema":1,"state":"draft","projectId":project,"scopeHash":scope,
        "recordId":record_id,"recordFingerprint":record["recordFingerprint"],"fingerprint":entry["fingerprint"],
        "binding":entry["binding"]["account"]["binding"],"review":input["bitbrowser"]["review"],
        "title":input["title"],"body":input["body"],"tags":input["tags"],"scheduledAt":record["publishTime"],
        "sourceId":input["sourceId"],"images":entry["source"]["images"]});
    if let Some((_, mut draft)) = journal.get(&name)? {
        let id = draft
            .as_object_mut()
            .and_then(|data| data.remove("id"))
            .and_then(|id| id.as_str().filter(|id| is_thread_id(id)).map(str::to_owned))
            .ok_or("原比特草稿编号无效")?;
        current()?;
        if draft != approved {
            return Err("原比特草稿与本次确认不符，已保留原草稿".into());
        }
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let mut draft = approved;
    draft["id"] = json!(id);
    journal.save(owner, &name, &draft, None, current)?;
    Ok(id)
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
        .and_then(|query| url::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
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
            if data["cleanupPending"] == true {
                data["state"] = json!("completed");
                data["message"] = json!("飞书建档已确认，副本回收结果请核对工作台回收区");
                data["uploadCopyCleanup"] = recover_copy_locations(&owner, project, id)
                    .unwrap_or_else(|reason| json!({"state":"kept","removed":[],"reason":reason}));
            } else {
                data["state"] = json!("failed");
                data["message"] = json!("原建档结果待核对，请用原任务与导入指纹查询，勿重复建档");
            }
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

const PUBLIC_ARRAY_LIMIT: usize = 100;
const PUBLIC_TEXT_LIMIT: usize = 16_384;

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
                .take(PUBLIC_ARRAY_LIMIT)
                .map(|item| public_value(item, depth + 1))
                .collect(),
        ),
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
    if text.starts_with("sk-")
        || text.starts_with("cli_")
        || text
            .strip_prefix("Bearer")
            .and_then(|rest| rest.chars().next())
            .is_some_and(char::is_whitespace)
    {
        return "[认证信息已隐藏]".into();
    }
    let ascii_head = |prefix: &str| {
        text.len() >= prefix.len()
            && text.is_char_boundary(prefix.len())
            && text[..prefix.len()].eq_ignore_ascii_case(prefix)
    };
    if ascii_head("data:image/")
        || ascii_head("data:application/octet-stream;base64")
        || text.split_once(',').is_some_and(|(prefix, _)| {
            let prefix = prefix.to_ascii_lowercase();
            (prefix.starts_with("data:image") || prefix.starts_with("data:application/octet-stream"))
                && prefix.ends_with(";base64")
        })
        || text.len() > 256
            && text
                .bytes()
                .take(256)
                .all(|byte| byte.is_ascii_alphanumeric() || b"+/=".contains(&byte))
    {
        return "[媒体内容已隐藏]".into();
    }
    let mut text = text.to_owned();
    let mut units = 0;
    for (index, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > PUBLIC_TEXT_LIMIT {
            text.truncate(index);
            text.push('…');
            break;
        }
    }
    text
}

#[cfg(test)]
#[test]
fn public_text_redacts_media_and_base64_payloads() {
    assert_eq!(
        public_text("data:image/png;base64,iVBORw0KGgo="),
        "[媒体内容已隐藏]"
    );
    assert_eq!(
        public_text("data:application/octet-stream;base64,AAAA"),
        "[媒体内容已隐藏]"
    );
    let long_base64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkrLz0=".repeat(8);
    assert!(long_base64.len() > 256);
    assert_eq!(public_text(&long_base64), "[媒体内容已隐藏]");
    assert_eq!(public_text("普通发布正文内容"), "普通发布正文内容");
}

#[cfg(test)]
#[test]
fn import_confirm_card_recovery_requires_the_original_approved_spec_and_readback() {
    let card_value = json!({"accountId":"account-1","skuId":"sku-2","name":"应用文"});
    let card: ApprovedCard = serde_json::from_value(card_value.clone()).unwrap();
    let fingerprint = "a".repeat(64);
    let project = "workspace-1";
    let target = json!("fixture-created-target");
    let hashes = ["original-image".to_owned()];
    let expected = json!({"导入指纹":fingerprint,"标题":"应用文","正文":"正文","标签":"#语文",
        "小红书账号":"样例号","小红书发布状态":"待处理","内容类型":"图文","发布时间":1798761600000_i64,
        (import_preview::PRODUCT_CARD_FIELD):"sku-2"});
    let mut stored = expected.clone();
    stored["素材"] = json!([{"file_token":"file-1"}]);
    let mut intent = json!({"state":"creating","jobId":uuid::Uuid::new_v4(),"projectId":project,
        "platform":"xiaohongshu","fingerprint":fingerprint,"cardTarget":target,
        "productCard":card_value,"fields":stored,"imageHashes":hashes});
    let record = json!({"recordId":"rec-1","title":"应用文","description":"正文","tags":["语文"],
        "xiaohongshuAccount":"样例号","xiaohongshuPublishChannel":"蚁小二","xiaohongshuStatus":"待处理","published":false,"contentType":"图文",
        "xiaohongshuCartSkuId":"sku-2","publishTime":"2027-01-01T00:00:00Z","attachmentTokens":["file-1"]});
    let verify = |intent: &Value, record: &Value| {
        verify_card_intent(
            intent,
            project,
            &fingerprint,
            &target,
            &card,
            &expected,
            &hashes,
            record,
        )
    };
    verify(&intent, &record).unwrap();
    intent["state"] = json!("created");
    intent["recordId"] = json!("rec-1");
    verify(&intent, &record).unwrap();
    for (field, mismatch) in [
        ("recordId", json!("rec-other")),
        ("xiaohongshuCartSkuId", json!("sku-other")),
        ("xiaohongshuAccount", json!("其他号")),
        ("attachmentTokens", json!(["other-file"])),
    ] {
        let mut changed = record.clone();
        changed[field] = mismatch;
        assert!(verify(&intent, &changed).is_err());
    }
    intent["cardTarget"] = json!("other-target");
    assert!(verify(&intent, &record).is_err());

    let mut video_expected = expected.clone();
    video_expected["内容类型"] = json!("视频");
    let mut video_stored = video_expected.clone();
    video_stored["素材"] = json!([{"file_token":"video-1"}]);
    video_stored["视频封面"] = json!([{"file_token":"cover-1"}]);
    let video_hashes = ["original-video".to_owned()];
    let video_intent = json!({"state":"created","recordId":"rec-video","jobId":uuid::Uuid::new_v4(),
        "projectId":project,"platform":"xiaohongshu","fingerprint":fingerprint,"cardTarget":target,
        "productCard":card_value,"fields":video_stored,"imageHashes":video_hashes});
    let mut video_record = record.clone();
    video_record["recordId"] = json!("rec-video");
    video_record["contentType"] = json!("视频");
    video_record["attachmentTokens"] = json!(["video-1"]);
    verify_card_intent(
        &video_intent,
        project,
        &fingerprint,
        &target,
        &card,
        &video_expected,
        &video_hashes,
        &video_record,
    )
    .unwrap();
    video_record["contentType"] = json!("图文");
    assert!(verify_card_intent(
        &video_intent,
        project,
        &fingerprint,
        &target,
        &card,
        &video_expected,
        &video_hashes,
        &video_record,
    )
    .is_err());
}

#[cfg(test)]
#[test]
fn import_confirm_bit_draft_preserves_original_record_and_approval() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let owner = ProjectAnchor::fixture(&root);
    let journal = Journal::open(&owner, true).unwrap().unwrap();
    std::fs::create_dir(root.join(".publishing")).unwrap();
    std::fs::write(
        root.join(".publishing/workspace.json"),
        br#"{"version":1,"projectId":"project","tasks":[]}"#,
    )
    .unwrap();
    let scope = "a".repeat(64);
    let fingerprint = "b".repeat(64);
    let entry = json!({"fingerprint":"导入指纹","existingRecordId":"rec-example",
        "input":{"channel":"bitbrowser","title":"样例","body":"正文","tags":["标签"],
        "accountName":"样例号","bitbrowser":{"review":{"rightsConfirmed":true,"commercial":false}}},
        "binding":{"recoveredRecordFingerprint":fingerprint}});
    let record = json!({"recordId":"rec-example","recordFingerprint":fingerprint,
        "title":"样例","description":"正文","tags":["标签"],"xiaohongshuAccount":"样例号",
        "xiaohongshuPublishChannel":"比特浏览器","xiaohongshuStatus":"待处理","published":false,
        "contentType":"图文","publishTime":"2027-01-01T00:00:00Z","attachmentTokens":["file-one","file-two"]});
    let fields = json!({"发布时间":1798761600000_i64,"素材":[{"file_token":"file-one"},{"file_token":"file-two"}]});
    verify_created_bit_record("rec-example", &entry, &fields, &record).unwrap();
    let mut reordered = record.clone();
    reordered["attachmentTokens"] = json!(["file-two", "file-one"]);
    assert!(verify_created_bit_record("rec-example", &entry, &fields, &reordered).is_err());
    let attach = |entry: &Value| {
        attach_bit_draft(&journal, &owner, "project", &scope, entry, &record, &|| {
            Ok(())
        })
    };
    let created = finish_bit_draft(
        json!({"status":"created","recordId":"rec-example"}),
        &entry["input"],
        || attach(&entry),
    );
    let replay = finish_bit_draft(
        existing_result("note", &entry, &record).unwrap(),
        &entry["input"],
        || attach(&entry),
    );
    assert!(created["feishuTaskId"].as_str().is_some_and(is_thread_id));
    assert_eq!(created["localPublication"]["state"], "draft");
    assert_eq!(created["feishuTaskId"], replay["feishuTaskId"]);
    let mut changed = entry.clone();
    changed["input"]["bitbrowser"]["review"]["commercial"] = json!(true);
    let failed = finish_bit_draft(
        existing_result("note", &changed, &record).unwrap(),
        &changed["input"],
        || attach(&changed),
    );
    assert_eq!(failed["recordId"], "rec-example");
    assert_eq!(failed["localPublication"]["state"], "failed");
    assert!(failed["feishuTaskId"].is_null());
    let stored = journal
        .get(&format!("bit-draft-{scope}.json"))
        .unwrap()
        .unwrap()
        .1;
    assert_eq!(stored["id"], created["feishuTaskId"]);
    assert_eq!(stored["review"]["commercial"], false);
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
