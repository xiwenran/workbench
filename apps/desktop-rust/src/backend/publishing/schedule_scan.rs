use crate::file_identity::export_directory_is_current;
use super::{
    child,
    feishu::{self, integration_state, Platform, ProjectAnchor, ScanSource},
    optional_json,
    yixiaoer::saved_authorization,
};
use crate::{
    backend::{error, json_response, Backend, Body},
    conversations::is_thread_id,
    file_identity::identify,
};
use cap_std::{ambient_authority, fs::Dir};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::Path,
    sync::{atomic::Ordering, Arc, Mutex},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

mod prepare;
mod attempt;
#[cfg(feature = "desktop")]
pub(in crate::backend) use prepare::{
    cancel as cancel_preparation, check_receipt, create as create_preparation, download_materials,
    list as list_preparations, manage_schedule, recover_records, route as preparation_route, start_schedule, submit_preparation, ReceiptAction, ScheduleAction,
};
#[cfg(not(feature = "desktop"))]
pub(in crate::backend) use prepare::{
    cancel as cancel_preparation, check_receipt, create as create_preparation, download_materials,
    list as list_preparations, manage_schedule, route as preparation_route, start_schedule, submit_preparation, ReceiptAction, ScheduleAction,
};
#[cfg(feature = "publish-server")]
pub(in crate::backend) use prepare::queue_summary;
pub(in crate::backend) use prepare::scheduler_state;
pub(super) use prepare::{
    list_scheduled_jobs, zhifa_scheduler_status,
};

#[allow(dead_code)]
pub(super) fn scan_project(backend: &Backend, project: &str, platforms: Vec<String>) -> Result<Value, String> {
    Ok(scan(backend, Input { project_id: project.into(), platforms }, false)?.snapshot)
}

pub(super) fn scan_for_preparation(backend: &Backend, project: &str, platforms: Vec<String>) -> Result<Stored, String> {
    scan(backend, Input { project_id: project.into(), platforms }, false)
}

#[derive(Default)]
pub(in crate::backend) struct State {
    gate: Mutex<()>,
    last: Mutex<Option<Stored>>,
}

#[derive(Clone)]
pub(super) struct Stored {
    project: String,
    generation: u64,
    authorization_revision: String,
    snapshot: Value,
}

pub(in crate::backend) fn route(path: &str) -> Option<&str> {
    path.strip_prefix("/api/publishing/projects/")?
        .strip_suffix("/schedule-scan")
        .filter(|project| is_thread_id(project))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    project_id: String,
    platforms: Vec<String>,
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let Ok(body) = Limited::new(body, 2048).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "排期扫描参数过大");
    };
    let Ok(input) = serde_json::from_slice::<Input>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "排期扫描参数无效");
    };
    match tokio::task::spawn_blocking(move || scan(&backend, input, true).map(|stored| stored.snapshot)).await {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "排期扫描未完成"),
    }
}

pub(in crate::backend) async fn latest(backend: Arc<Backend>, project: &str) -> Response<Body> {
    let project = project.to_owned();
    match tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let scope = ProjectAnchor::open(&backend, &project).map_err(|(_, e)| e)?;
        let state = backend
            .publishing_scan
            .last
            .lock()
            .map_err(|_| "排期扫描状态不可读取")?;
        let latest = state.as_ref().filter(|stored| stored.project == project);
        let Some(latest) = latest else {
            return Ok(Value::Null);
        };
        let directory = scope.open_directory()?;
        if latest.generation != integration_state(&backend)?.generation()
            || latest.authorization_revision != saved_authorization(&directory)?.1
        {
            return Ok(Value::Null);
        }
        if !scope.current(&backend, &project) {
            return Err("发布工作区已变化".into());
        }
        Ok(latest.snapshot.clone())
    })
    .await
    {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "排期扫描结果无法读取"),
    }
}

fn scan(backend: &Backend, input: Input, keep_snapshot: bool) -> Result<Stored, String> {
    if !is_thread_id(&input.project_id) || input.platforms.is_empty() || input.platforms.len() > 2 {
        return Err("请先选择发布工作区和扫描平台".into());
    }
    let mut seen = HashSet::new();
    let platforms = input
        .platforms
        .iter()
        .map(|platform| {
            if !seen.insert(platform.as_str()) {
                return Err("扫描平台重复");
            }
            match platform.as_str() {
                "xiaohongshu" => Ok(Platform::Xiaohongshu),
                "douyin" => Ok(Platform::Douyin),
                _ => Err("请选择小红书或抖音"),
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    let _busy = backend
        .publishing_scan
        .gate
        .try_lock()
        .map_err(|_| "另一项排期扫描正在进行，请稍候")?;
    let anchor = ProjectAnchor::open(backend, &input.project_id).map_err(|(_, e)| e)?;
    let project = anchor.open_directory()?;
    let (authorization, revision, mappings) = saved_authorization(&project)?;
    let generation = integration_state(backend)?.generation();
    let unchanged = || {
        if backend.closing.load(Ordering::Acquire) || !anchor.current(backend, &input.project_id) {
            return Err("发布工作区已变化，请重新扫描".into());
        }
        if integration_state(backend)?.generation() != generation {
            return Err("发布连接已变化，请重新扫描".into());
        }
        Ok(())
    };
    let sources = platforms
        .into_iter()
        .map(|platform| feishu::scan_pending(backend, &input.project_id, platform, unchanged))
        .collect::<Result<Vec<_>, _>>()?;
    unchanged()?;
    let facts = Facts::open(&backend.engine.app_data, &project, &input.project_id)?;
    let now = OffsetDateTime::now_utc();
    let mut rows = Vec::new();
    for source in &sources {
        for item in &source.records {
            let id = item["recordId"].as_str().ok_or("飞书记录缺少编号")?;
            let fact = facts.record(source, id, item);
            let mut row = project_row(source.platform, item, &authorization, &mappings, fact, now);
            row["scopeHash"] = json!(source.scope_hash(id)?);
            rows.push(row);
        }
    }
    rows.sort_by(|a, b| a["publishTime"].as_str().cmp(&b["publishTime"].as_str()));
    unchanged()?;
    if revision != saved_authorization(&project)?.1 {
        return Err("账号授权或映射已变化，请重新扫描".into());
    }
    let due_count = rows.iter().filter(|row| row["status"] == "due").count();
    let waiting_count = rows.iter().filter(|row| row["status"] == "waiting").count();
    let scanned_at = now.format(&Rfc3339).map_err(|_| "本机时间无效")?;
    let snapshot = json!({"projectId":input.project_id,"platforms":input.platforms,
        "scanId":uuid::Uuid::new_v4().to_string(),
        "scannedAt":scanned_at,"scannedTime":super::display_time(&scanned_at),
        "rows":rows,"dueCount":due_count,"waitingCount":waiting_count,
        "reviewCount":rows.len()-due_count-waiting_count});
    let stored = Stored { project: input.project_id, generation, authorization_revision: revision, snapshot };
    if keep_snapshot {
        let mut last = backend
            .publishing_scan
            .last
            .lock()
            .map_err(|_| "排期扫描状态不可写")?;
        *last = Some(stored.clone());
    }
    Ok(stored)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Gate {
    OldProjectFacts,
    Busy,
    LocalTask,
    PendingReceipt,
    Released,
    ConfirmedFailure,
}

impl Gate {
    fn message(self) -> &'static str {
        match self {
            Self::OldProjectFacts => "项目中有旧发布事实，需先核对",
            Self::Busy => "发布事实正在写入，待重新扫描",
            Self::LocalTask => "已有本地发布任务，需核对原任务",
            Self::PendingReceipt => "原提交结果待核对",
            Self::Released => "已有发布事实",
            Self::ConfirmedFailure => "已有明确失败回执，待核对后续操作",
        }
    }
}

struct Facts {
    _root: Dir,
    attempts: Option<Dir>,
    ledger: Value,
    history: Value,
    tasks: std::collections::HashMap<String, Gate>,
    legacy: bool,
}

impl Facts {
    fn open(app_data: &Path, project: &Dir, project_id: &str) -> Result<Self, String> {
        let root = Dir::open_ambient_dir(app_data, ambient_authority())
            .map_err(|_| "发布事实根目录无法读取")?;
        let file = root
            .try_clone()
            .map_err(|_| "发布事实根目录无法核对")?
            .into_std_file();
        let identity = identify(&file).map_err(|_| "发布事实根目录无法核对")?;
        if !export_directory_is_current(app_data, &identity) {
            return Err("发布事实根目录已变化".into());
        }
        let storage = nested(&root, &["zhifa", "publish-facts"])?;
        let mut attempts = None;
        let (ledger, history) = if let Some(dir) = &storage {
            attempts = child(dir, "publish-attempts")?;
            (
                object_file(Some(dir), "ledger.json")?,
                object_file(Some(dir), "history.json")?,
            )
        } else {
            (json!({}), json!({}))
        };
        let tasks = project_tasks(project, project_id)?;
        let legacy = legacy_facts(project)?;
        if !export_directory_is_current(app_data, &identity) {
            return Err("发布事实根目录已变化".into());
        }
        Ok(Self {
            _root: root,
            attempts,
            ledger,
            history,
            tasks,
            legacy,
        })
    }

    fn record(&self, source: &ScanSource, id: &str, row: &Value) -> Result<Option<Gate>, String> {
        if let Some(attempts) = &self.attempts {
            if is_record_locked(attempts, source, id)? {
                return Ok(Some(Gate::Busy));
            }
            let decision = child(attempts, &source.scope_hash(id)?)?
                .map(|dir| {
                    let state = optional_json(Some(&dir), "state.json")?.ok_or("发布尝试记录缺失")?;
                    attempt_gate(source, id, &state, row)
                })
                .transpose()?;
            if is_record_locked(attempts, source, id)? {
                return Ok(Some(Gate::Busy));
            }
            if let Some(gate) = decision {
                return Ok(gate.or(self.legacy.then_some(Gate::OldProjectFacts)));
            }
        }
        self.prior_record(source, id)
    }

    fn prior_record(&self, source: &ScanSource, id: &str) -> Result<Option<Gate>, String> {
        if self.legacy {
            return Ok(Some(Gate::OldProjectFacts));
        }
        if source.platform.key() == "xiaohongshu" {
            if let Some(gate) = self.tasks.get(id) {
                return Ok(Some(*gate));
            }
        }
        let label = source.platform.name();
        if self.ledger.get(format!("{id}:{label}")).is_some() {
            return Ok(Some(Gate::PendingReceipt));
        }
        if let Some(record) = self.history.get(id) {
            let record = record.as_object().ok_or("旧发布历史记录格式无效")?;
            if let Some(entries) = record.get(label) {
                let entries = entries.as_array().ok_or("旧发布历史平台记录格式无效")?;
                if !entries.is_empty() {
                    return Ok(Some(Gate::PendingReceipt));
                }
            }
        }
        Ok(None)
    }
}

fn attempt_gate(source: &ScanSource, id: &str, state: &Value, row: &Value) -> Result<Option<Gate>, String> {
    if state["schema"] != 1 || !source.matches_scope(&state["scope"], id) {
        return Err("发布尝试归属不符".into());
    }
    if attempt::has_unsettled_attempts(state)? {
        return Ok(Some(Gate::PendingReceipt));
    }
    let Some(latest) = attempt::latest_effective_attempt(state)? else {
        if state["baseline"].is_null() && attempt::latest_attempt(state)?.is_some() {
            return Ok(None);
        }
        return Ok(Some(Gate::PendingReceipt));
    };
    if source.platform == Platform::Xiaohongshu
        && row["xiaohongshuPublishChannel"] == "蚁小二"
        && matches!(row["contentType"].as_str(), Some("图文" | "视频"))
        && attempt::allows_new_round(
            state,
            row["xiaohongshuStatus"].as_str().unwrap_or_default(),
            record_publish_time(row).map(|time| (time.unix_timestamp_nanos() / 1_000_000) as i64),
            row["serverModifiedTime"].as_i64(),
        )?
    {
        return Ok(None);
    }
    match latest["state"].as_str() {
        Some("published") => Ok(Some(Gate::Released)),
        Some("failed_confirmed") => Ok(Some(Gate::ConfirmedFailure)),
        _ => Err("发布尝试状态无效".into()),
    }
}

fn record_publish_time(row: &Value) -> Option<OffsetDateTime> {
    row["publishTime"]
        .as_str()
        .and_then(|raw| OffsetDateTime::parse(raw, &Rfc3339).ok())
        .filter(|time| *time > OffsetDateTime::UNIX_EPOCH)
}

fn project_row(
    platform: Platform,
    row: &Value,
    authorization: &Value,
    mappings: &Value,
    fact: Result<Option<Gate>, String>,
    now: OffsetDateTime,
) -> Value {
    let key = platform.key();
    let status = if key == "xiaohongshu" {
        &row["xiaohongshuStatus"]
    } else {
        &row["douyinStatus"]
    };
    let account = if key == "xiaohongshu" {
        &row["xiaohongshuAccount"]
    } else {
        &row["douyinAccount"]
    };
    let account = account.as_str().unwrap_or_default().trim();
    let when = record_publish_time(row);
    let (classification, reason) = match fact {
        Err(_) => ("review", "发布事实无法核对"),
        Ok(Some(gate)) => ("review", gate.message()),
        Ok(None)
            if status != "待发布" || (platform == Platform::Douyin && row["published"] == true) =>
        {
            ("review", "飞书记录状态待核对")
        }
        Ok(None) if account.is_empty() => ("review", "飞书记录缺少发布账号"),
        Ok(None)
            if !authorization[key]
                .as_array()
                .is_some_and(|names| names.iter().any(|name| name == account))
                || !mappings[key].get(account).is_some_and(Value::is_string) =>
        {
            ("review", "账号授权或对应关系待核对")
        }
        Ok(None) if when.is_none() => ("review", "排期时间无效"),
        Ok(None) if when.is_some_and(|when| when > now) => ("waiting", "未到排期"),
        Ok(None) => ("due", "已到排期"),
    };
    json!({"recordId":row["recordId"],"title":row["title"],"platform":key,
        "account":account,"publishTime":row["publishTime"],"publishTimeDisplay":row["publishTimeDisplay"],
        "contentType":row["contentType"],
        "channel":if key == "xiaohongshu" { row["xiaohongshuPublishChannel"].clone() } else { json!("蚁小二") },
        "recordFingerprint":row["recordFingerprint"],"coreFingerprint":row["coreFingerprint"],
        "platformStatus":status,"serverModifiedTime":row["serverModifiedTime"],
        "status":classification,"reason":reason})
}

fn project_tasks(
    project: &Dir,
    project_id: &str,
) -> Result<std::collections::HashMap<String, Gate>, String> {
    let folder = child(project, ".publishing")?;
    let Some(data) = optional_json(folder.as_ref(), "workspace.json")? else {
        return Ok(Default::default());
    };
    if data["version"] != 1 || data["projectId"] != project_id {
        return Err("本地发布任务归属不符".into());
    }
    let tasks = data["tasks"].as_array().ok_or("本地发布任务格式无效")?;
    let mut result = std::collections::HashMap::new();
    for task in tasks {
        if let Some(id) = task["feishu"]["recordId"].as_str() {
            let gate = match task["status"].as_str() {
                Some("published") if task["record"]["evidence"]["status"] == "published" => {
                    Gate::Released
                }
                Some("unknown" | "submitting") => Gate::PendingReceipt,
                Some("failed") if task["record"]["status"] == "failed" => Gate::ConfirmedFailure,
                _ => Gate::LocalTask,
            };
            result.entry(id.to_owned()).or_insert(gate);
        }
    }
    Ok(result)
}

fn legacy_facts(project: &Dir) -> Result<bool, String> {
    let Some(runtime) = nested(project, &[".zhifa", "runtime"])? else {
        return Ok(false);
    };
    for name in [
        "ledger.json",
        "history.json",
        "publish-ledger.json",
        "publish-history.json",
    ] {
        if !object_file(Some(&runtime), name)?
            .as_object()
            .is_some_and(|object| object.is_empty())
        {
            return Ok(true);
        }
    }
    if let Some(attempts) = child(&runtime, "publish-attempts")? {
        let mut entries = attempts
            .entries()
            .map_err(|_| "项目中的旧发布事实无法读取")?;
        return Ok(entries.next().is_some());
    }
    Ok(false)
}

fn nested(root: &Dir, names: &[&str]) -> Result<Option<Dir>, String> {
    let mut dir = root.try_clone().map_err(|_| "发布事实目录无法打开")?;
    for name in names {
        let Some(next) = child(&dir, name)? else {
            return Ok(None);
        };
        dir = next;
    }
    Ok(Some(dir))
}

fn object_file(dir: Option<&Dir>, name: &str) -> Result<Value, String> {
    let data = optional_json(dir, name)?.unwrap_or_else(|| json!({}));
    if !data.is_object() {
        return Err("发布事实文件格式无效".into());
    }
    Ok(data)
}

fn is_record_locked(attempts: &Dir, source: &ScanSource, id: &str) -> Result<bool, String> {
    if !exists(attempts, "mutation.lock")? {
        return Ok(false);
    }
    match optional_json(Some(attempts), "mutation.lock") {
        Ok(None) => Ok(false),
        Ok(Some(lock)) => {
            if lock.get("scope").is_some_and(Value::is_object) {
                Ok(source.matches_scope(&lock["scope"], id))
            } else {
                Ok(true)
            }
        }
        Err(_) => Ok(true),
    }
}

fn exists(dir: &Dir, name: &str) -> Result<bool, String> {
    match dir.symlink_metadata(name) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("发布事实锁无法读取".into()),
    }
}

#[cfg(test)]
#[test]
fn schedule_scan_keeps_unknown_old_and_failed_receipts_out_of_due_rows() {
    use sha2::{Digest, Sha256};
    use std::fs;

    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let project_path = root.join("project");
    let app_data = root.join("data");
    fs::create_dir_all(project_path.join(".zhifa/runtime")).unwrap();
    let shared = app_data.join("zhifa/publish-facts");
    fs::create_dir_all(shared.join("publish-attempts")).unwrap();
    let project = Dir::open_ambient_dir(&project_path, ambient_authority()).unwrap();
    let source = ScanSource::fixture();
    let legacy_key = br#"{"baseToken":"fixture-base","tableId":"fixture-table","recordId":"old","platform":"xiaohongshu"}"#;
    assert_eq!(
        source.scope_hash("old").unwrap(),
        format!("{:x}", Sha256::digest(legacy_key))
    );
    let scope = serde_json::from_slice::<Value>(legacy_key).unwrap();
    let path = shared
        .join("publish-attempts")
        .join(source.scope_hash("old").unwrap());
    fs::create_dir(&path).unwrap();
    let record = |state: &str, sync: Value| {
        json!({"schema":1,"scope":scope,"currentPermitId":"permit",
        "permits":{"permit":{"permitId":"permit","source":"initial","attemptId":"job"}},
        "attempts":{"job":{"attemptId":"job","permitId":"permit","state":state,"sync":sync}}})
    };
    let authorization = json!({"xiaohongshu":["示例号"]});
    let maps = json!({"xiaohongshu":{"示例号":"sample-account"}});
    let now = OffsetDateTime::parse("2026-11-19T10:30:00Z", &Rfc3339).unwrap();
    let row = |id: &str, time: &str| {
        json!({"recordId":id,"title":"排期样例",
        "xiaohongshuStatus":"待发布","xiaohongshuAccount":"示例号","publishTime":time,
        "xiaohongshuPublishChannel":"蚁小二","contentType":"图文","serverModifiedTime":200,
        "publishTimeDisplay":"2026-11-19 18:29","published":true})
    };
    let due_row = row("old", "2026-11-19T10:29:00Z");
    for (state, sync, expected) in [
        ("unknown", json!({"state":"pending"}), Gate::PendingReceipt),
        ("accepted", json!({"state":"pending"}), Gate::PendingReceipt),
        ("failed_confirmed", json!({"state":"pending"}), Gate::PendingReceipt),
        ("published", json!({"state":"synced","feishuWrite":{}}), Gate::PendingReceipt),
        ("failed_confirmed", json!({"state":"synced","expectedVersion":200}), Gate::ConfirmedFailure),
        ("published", json!({"state":"synced"}), Gate::Released),
    ] {
        fs::write(path.join("state.json"), record(state, sync).to_string()).unwrap();
        let facts = Facts::open(&app_data, &project, "fixture-project").unwrap();
        let gate = facts.record(&source, "old", &due_row).unwrap();
        assert_eq!(gate, Some(expected));
        let task = project_row(
            source.platform,
            &due_row,
            &authorization,
            &maps,
            Ok(gate),
            now,
        );
        assert_eq!(task["status"], "review");
        assert_eq!(task["reason"], expected.message());
    }
    for terminal in ["published", "failed_confirmed"] {
        fs::write(
            path.join("state.json"),
            record(terminal, json!({"state":"synced","expectedVersion":199})).to_string(),
        )
        .unwrap();
        let facts = Facts::open(&app_data, &project, "fixture-project").unwrap();
        assert!(facts
            .has_attempt_state(&source.scope_hash("old").unwrap())
            .unwrap());
        assert!(facts.record(&source, "old", &due_row).unwrap().is_none());
        let mut video_due = due_row.clone();
        video_due["contentType"] = json!("视频");
        assert!(facts.record(&source, "old", &video_due).unwrap().is_none());
        for (field, value) in [
            ("publishTime", Value::Null),
            ("xiaohongshuStatus", json!("已发布")),
            ("xiaohongshuPublishChannel", json!("比特浏览器")),
            ("contentType", json!("文章")),
            ("serverModifiedTime", json!(198)),
        ] {
            let mut changed = due_row.clone();
            changed[field] = value;
            assert!(facts.record(&source, "old", &changed).unwrap().is_some());
        }
    }
    let facts = Facts::open(&app_data, &project, "fixture-project").unwrap();
    for (time, status) in [
        ("2026-11-19T10:29:00Z", "due"),
        ("2026-11-19T10:31:00Z", "waiting"),
    ] {
        let row = row("new", time);
        let task = project_row(
            source.platform,
            &row,
            &authorization,
            &maps,
            facts.record(&source, "new", &row),
            now,
        );
        assert_eq!(task["status"], status);
        assert!(!task.to_string().contains("fixture-base"));
    }
    let no_time = row("new", "");
    let missing = project_row(
        source.platform,
        &no_time,
        &authorization,
        &maps,
        facts.record(&source, "new", &no_time),
        now,
    );
    assert_eq!(missing["status"], "review");
    assert_eq!(missing["reason"], "排期时间无效");
    let fresh = row("new", "2026-11-19T10:29:00Z");
    let unauthorized = project_row(
        source.platform,
        &fresh,
        &authorization,
        &json!({}),
        facts.record(&source, "new", &fresh),
        now,
    );
    assert_eq!(unauthorized["status"], "review");
    fs::write(
        project_path.join(".zhifa/runtime/history.json"),
        "{\"legacy\":true}",
    )
    .unwrap();
    let facts = Facts::open(&app_data, &project, "fixture-project").unwrap();
    assert_eq!(
        facts.record(&source, "new", &fresh).unwrap(),
        Some(Gate::OldProjectFacts)
    );

    // 验证另一条记录持有 mutation.lock 上传期间，不会误伤无关的新待发布记录；仅锁中记录本身判为 Busy
    fs::remove_file(project_path.join(".zhifa/runtime/history.json")).unwrap();
    let other_lock = json!({
        "schema": 2,
        "origin": "00000000-0000-4000-8000-000000000001",
        "owner": "00000000-0000-4000-8000-000000000002",
        "pid": 12345,
        "at": 1798090000000_i64,
        "scope": {
            "baseToken": "fixture-base",
            "tableId": "fixture-table",
            "recordId": "in-flight-other",
            "platform": "xiaohongshu"
        }
    });
    fs::write(
        shared.join("publish-attempts/mutation.lock"),
        other_lock.to_string(),
    )
    .unwrap();
    let facts = Facts::open(&app_data, &project, "fixture-project").unwrap();
    assert_eq!(
        facts.record(&source, "in-flight-other", &fresh).unwrap(),
        Some(Gate::Busy)
    );
    assert_eq!(facts.record(&source, "new", &fresh).unwrap(), None);
    fs::remove_file(shared.join("publish-attempts/mutation.lock")).unwrap();
}

#[cfg(test)]
#[test]
fn schedule_scan_only_xiaohongshu_can_override_the_aggregate_published_flag() {
    let mut row = json!({
        "recordId":"fixture-record","publishTime":"2026-11-19T10:29:00Z","published":true,
        "xiaohongshuStatus":"待发布","xiaohongshuAccount":"示例号","xiaohongshuPublishChannel":"蚁小二",
        "douyinStatus":"待发布","douyinAccount":"示例号"
    });
    let authorization = json!({"xiaohongshu":["示例号"],"douyin":["示例号"]});
    let mappings = json!({"xiaohongshu":{"示例号":"xhs"},"douyin":{"示例号":"dy"}});
    let now = OffsetDateTime::parse("2026-11-19T10:30:00Z", &Rfc3339).unwrap();
    let scan = |platform, row: &Value| {
        project_row(platform, row, &authorization, &mappings, Ok(None), now)
    };
    assert_eq!(scan(Platform::Xiaohongshu, &row)["status"], "due");
    let douyin = scan(Platform::Douyin, &row);
    assert_eq!(douyin["status"], "review");
    assert_eq!(douyin["reason"], "飞书记录状态待核对");
    row["published"] = json!(false);
    assert_eq!(scan(Platform::Douyin, &row)["status"], "due");
}
