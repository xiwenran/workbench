use super::{
    child, feishu, integration_state, project_row, saved_authorization, Facts, Platform,
    ProjectAnchor,
};
use crate::{
    backend::{error, json_response, publishing::optional_json, Backend, Body},
    conversations::is_thread_id,
    file_identity::identify,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{ErrorKind, Write},
    sync::{atomic::Ordering, Arc},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use uuid::Uuid;

const COLLECTION: &str = "preparations";

mod materials;
#[cfg(feature = "desktop")]
mod bitbrowser_preview;
mod receipts;
mod scheduler;
mod submission;
pub(in crate::backend) use materials::handle as download_materials;
pub(in crate::backend) use receipts::{handle as check_receipt, ReceiptAction};
pub(in crate::backend) use scheduler::{handle as manage_schedule, recover_records, start as start_schedule, ScheduleAction};
#[cfg(feature = "publish-server")]
pub(in crate::backend) use scheduler::queue_summary;
pub(in crate::backend::publishing) use scheduler::list_scheduled_jobs;
pub(in crate::backend) use scheduler::state as scheduler_state;
pub(in crate::backend::publishing) use scheduler::zhifa_status as zhifa_scheduler_status;
pub(in crate::backend::publishing) use scheduler::conversation_enqueue;
pub(in crate::backend::publishing) use submission::{conversation_preview, Submit as ChatSchedule};
pub(in crate::backend::publishing) use materials::conversation_download;
#[cfg(feature = "desktop")]
pub(in crate::backend::publishing) use bitbrowser_preview::{
    browser_preview_confirmed, browser_preview_offer, browser_submit_confirmed, browser_submit_offer,
    BrowserApproval, PublicationReview,
};
pub(in crate::backend) use submission::handle as submit_preparation;
use materials::Manifest;

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Key {
    platform: String,
    record_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanRow {
    key: Key,
    title: String,
    account: String,
    account_id: String,
    channel: String,
    publish_time: String,
    scope_hash: String,
    fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    core_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    server_modified_time: Option<i64>,
}

impl PlanRow {
    fn matches_fingerprint(&self, remote: &Value) -> bool {
        matches_fingerprint(remote, self.core_fingerprint.as_deref(), &self.fingerprint)
    }
}

fn matches_fingerprint(remote: &Value, core: Option<&str>, legacy: &str) -> bool {
    match core {
        Some(core) => remote["coreFingerprint"] == core,
        None => remote["recordFingerprint"] == legacy,
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Phase {
    AwaitingMaterials,
    MaterialsReady,
    Cancelled,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    version: u8,
    id: String,
    project_id: String,
    scan_id: String,
    created_at: String,
    phase: Phase,
    cancelled_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    materials: Option<Manifest>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    materials_cleaned: bool,
    rows: Vec<PlanRow>,
}

impl Plan {
    fn view(&self) -> Value {
        let rows = self
            .rows
            .iter()
            .map(|row| {
                json!({"recordId":row.key.record_id,"platform":row.key.platform,
            "title":row.title,"account":row.account,"channel":row.channel,"publishTime":row.publish_time,
            "publishTimeDisplay":super::super::display_time(&row.publish_time)})
            })
            .collect::<Vec<_>>();
        json!({"id":self.id,"createdAt":self.created_at,"createdTime":super::super::display_time(&self.created_at),
            "phase":self.phase,"rows":rows,"materialCount":self.materials.as_ref().map(Manifest::count)})
    }

    fn replay(&self, scan: &str, records: &[Key]) -> Result<Value, String> {
        if self.scan_id != scan || !self.rows.iter().map(|row| &row.key).eq(records) {
            return Err("准备请求编号已经用于其他选择".into());
        }
        Ok(self.view())
    }

    fn list_view(&self, store: Option<&Store<'_>>) -> Value {
        let mut view = self.view();
        if self.phase == Phase::MaterialsReady
            && !self.materials_cleaned
            && store.is_none_or(|store| {
                self.materials.as_ref().is_none_or(|manifest| {
                    manifest.check_files(store, self, false).is_err()
                })
            })
        {
            view["phase"] = json!("materials_need_check");
        }
        view
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    project_id: String,
    request_id: String,
    scan_id: String,
    records: Vec<Key>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Cancel {
    project_id: String,
    id: String,
}

pub(in crate::backend) fn route(path: &str) -> Option<&str> {
    path.strip_prefix("/api/publishing/projects/")?
        .strip_suffix("/preparations")
        .filter(|project| is_thread_id(project))
}

pub(in crate::backend) async fn list(backend: Arc<Backend>, project: &str) -> Response<Body> {
    let project = project.to_owned();
    respond("准备清单无法读取", move || list_preparation_views(&backend, &project)).await
}

pub(in crate::backend::publishing) fn list_preparation_views(backend: &Backend, project: &str) -> Result<Value, String> {
        let scope = ProjectAnchor::open(backend, project).map_err(|(_, error)| error)?;
        let source = scope.open_directory()?;
        let mut plans = read_all(&source, project)?;
        if !scope.current(backend, project) {
            return Err("发布工作区已变化，请刷新".into());
        }
        plans.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        let store = Store::open(&source, false)?;
        let view = plans
            .iter()
            .map(|plan| plan.list_view(store.as_ref()))
            .collect::<Vec<_>>();
        Ok(json!({"projectId":project,"preparations":view }))
}

pub(in crate::backend) async fn create(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let request = match body_json::<Create>(body).await {
        Ok(request) => request,
        Err(reply) => return reply,
    };
    respond("准备清单保存未完成", move || {
        prepare(&backend, request, None, false, &|| Ok(()))
    })
    .await
}

pub(in crate::backend) async fn cancel(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let request = match body_json::<Cancel>(body).await {
        Ok(request) => request,
        Err(reply) => return reply,
    };
    respond("准备任务取消未确认", move || {
        if !is_thread_id(&request.project_id) || !is_thread_id(&request.id) {
            return Err("准备任务编号无效".into());
        }
        let scope = ProjectAnchor::open(&backend, &request.project_id).map_err(|(_, e)| e)?;
        let project = scope.open_directory()?;
        let current = || verify_scope(&backend, &scope, &request.project_id);
        let store = Store::open(&project, false)?.ok_or("准备任务不存在")?;
        let _lock = store.lock_plan(&request.id)?;
        current()?;
        let mut plan =
            plan_file(&store.dir, &request.project_id, &request.id)?.ok_or("准备任务不存在")?;
        if plan.phase != Phase::Cancelled {
            plan.phase = Phase::Cancelled;
            plan.cancelled_at = Some(now()?);
            store.write(&plan, true, current)?;
        }
        Ok(plan.view())
    })
    .await
}

async fn respond(
    failure: &'static str,
    operation: impl FnOnce() -> Result<Value, String> + Send + 'static,
) -> Response<Body> {
    match tokio::task::spawn_blocking(operation).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, failure),
    }
}

async fn body_json<T: serde::de::DeserializeOwned>(body: Incoming) -> Result<T, Response<Body>> {
    let raw = Limited::new(body, 64 * 1024)
        .collect()
        .await
        .map_err(|_| error(StatusCode::PAYLOAD_TOO_LARGE, "准备任务参数过大"))?;
    serde_json::from_slice(&raw.to_bytes())
        .map_err(|_| error(StatusCode::BAD_REQUEST, "准备任务参数无效"))
}

fn verify_scope(backend: &Backend, scope: &ProjectAnchor, project: &str) -> Result<(), String> {
    if backend.closing.load(Ordering::Acquire) || !scope.current(backend, project) {
        return Err("发布工作区已变化，请刷新后核对".into());
    }
    Ok(())
}

pub(in crate::backend::publishing) fn conversation_prepare(
    backend: &Backend,
    project: &str,
    records: &Value,
    alive: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let records: Vec<Key> = serde_json::from_value(records.clone()).map_err(|_| "请指定原记录编号和平台")?;
    if records.is_empty() || records.len() > 100 {
        return Err("请选择 1 至 100 条原排期记录".into());
    }
    let mut platforms = records.iter().map(|row| row.platform.clone()).collect::<Vec<_>>();
    platforms.sort();
    platforms.dedup();
    alive()?;
    let scan = super::scan_for_preparation(backend, project, platforms)?;
    let id = scan.snapshot["scanId"].as_str().ok_or("飞书排期缺少扫描编号")?.to_owned();
    prepare(backend, Create { project_id: project.into(), request_id: Uuid::new_v4().to_string(),
        scan_id: id, records }, Some(scan), false, alive)
}

fn prepare(backend: &Backend, mut input: Create, independent: Option<super::Stored>, automatic: bool,
    alive: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    alive()?;
    if !is_thread_id(&input.project_id)
        || !is_thread_id(&input.request_id)
        || !is_thread_id(&input.scan_id)
        || input.records.is_empty()
        || input.records.len() > 100
    {
        return Err("请选择 1 至 100 条排期记录".into());
    }
    for record in &input.records {
        platform(&record.platform)?;
        if !valid_record_id(&record.record_id) {
            return Err("飞书记录编号无效".into());
        }
    }
    input.records.sort();
    if input.records.windows(2).any(|items| items[0] == items[1]) {
        return Err("选择中存在重复记录".into());
    }
    let scope = ProjectAnchor::open(backend, &input.project_id).map_err(|(_, error)| error)?;
    let directory = scope.open_directory()?;
    if let Some(store) = Store::open(&directory, false)? {
        if let Some(plan) = plan_file(&store.dir, &input.project_id, &input.request_id)? {
            verify_scope(backend, &scope, &input.project_id)?;
            return plan.replay(&input.scan_id, &input.records);
        }
    }
    let from_page = independent.is_none();
    let snapshot = if let Some(stored) = independent { stored } else {
        let scan = backend
            .publishing_scan
            .last
            .lock()
            .map_err(|_| "排期扫描结果不可读取")?;
        let latest = scan
            .as_ref()
            .filter(|stored| {
                stored.project == input.project_id && stored.snapshot["scanId"] == input.scan_id
            })
            .ok_or("扫描结果已变化，请重新选择")?;
        latest.clone()
    };
    let generation = snapshot.generation;
    let revision = snapshot.authorization_revision;
    let expected = expected_rows(&snapshot.snapshot, &input.records)?;
    let (authorization, saved_revision, mappings) = saved_authorization(&directory)?;
    if saved_revision != revision {
        return Err("账号授权已变化，请重新扫描".into());
    }
    let verify = || {
        alive()?;
        verify_scope(backend, &scope, &input.project_id)?;
        if integration_state(backend)?.generation() != generation
            || saved_authorization(&directory)?.1 != revision
        {
            return Err("飞书连接或账号授权已变化，请重新扫描".into());
        }
        if !from_page { return Ok(()); }
        let latest = backend
            .publishing_scan
            .last
            .lock()
            .map_err(|_| "排期扫描结果不可核对")?;
        if latest.as_ref().is_none_or(|stored| {
            stored.project != input.project_id || stored.snapshot["scanId"] != input.scan_id
        }) {
            return Err("扫描结果已变化，请重新选择".into());
        }
        Ok(())
    };
    let mut sources = Vec::new();
    for name in ["xiaohongshu", "douyin"] {
        let ids = input
            .records
            .iter()
            .filter(|row| row.platform == name)
            .map(|row| row.record_id.clone())
            .collect::<Vec<_>>();
        if !ids.is_empty() {
            verify()?;
            sources.push(feishu::selected_records(backend, platform(name)?, &ids)?);
        }
    }
    verify()?;
    let facts = Facts::open(&backend.engine.app_data, &directory, &input.project_id)?;
    let now_time = OffsetDateTime::now_utc();
    let mut rows = Vec::new();
    let mut new_rounds = HashSet::new();
    for source in &sources {
        for row in &source.records {
            let record_id = row["recordId"].as_str().ok_or("飞书回读记录缺少编号")?;
            let key = Key {
                platform: source.platform.key().into(),
                record_id: record_id.into(),
            };
            let before = expected.get(&key).ok_or("飞书回读的记录超出选择范围")?;
            let scope_hash = source.scope_hash(record_id)?;
            let gate = facts.record(source, record_id, row);
            if automatic && matches!(&gate, Ok(None)) && facts.has_attempt_state(&scope_hash)? {
                new_rounds.insert(scope_hash.clone());
            }
            let projected = project_row(
                source.platform,
                row,
                &authorization,
                &mappings,
                gate,
                now_time,
            );
            rows.push(freeze(key, before, row, &projected, &mappings, scope_hash)?);
        }
    }
    rows.sort_by(|a, b| a.key.cmp(&b.key));
    if !rows.iter().map(|row| &row.key).eq(input.records.iter()) {
        return Err("飞书回读结果缺少选中的记录".into());
    }
    let plan = Plan {
        version: 1,
        id: input.request_id.clone(),
        project_id: input.project_id.clone(),
        scan_id: input.scan_id.clone(),
        created_at: now()?,
        phase: Phase::AwaitingMaterials,
        cancelled_at: None,
        materials: None,
        materials_cleaned: false,
        rows,
    };
    verify()?;
    let store = Store::open(&directory, true)?.ok_or("准备清单目录无法建立")?;
    let _lock = store.lock()?;
    if let Some(existing) = plan_file(&store.dir, &input.project_id, &input.request_id)? {
        return existing.replay(&input.scan_id, &input.records);
    }
    let mut plans = read_files(&store.dir, &input.project_id)?;
    if automatic {
        // Older automatic revisions are retained for receipts. Explicit preparations still reserve
        // the current round unless the ledger authorizes a newer one.
        plans.retain(|older| !scheduler::discovery::is_automatic(older));
    }
    reject_overlap(&plans, &plan, &new_rounds)?;
    store.write(&plan, false, verify)?;
    Ok(plan.view())
}

fn expected_rows<'a>(
    snapshot: &'a Value,
    selected: &[Key],
) -> Result<HashMap<Key, &'a Value>, String> {
    let rows = snapshot["rows"].as_array().ok_or("排期扫描结果无效")?;
    selected
        .iter()
        .map(|key| {
            let row = rows
                .iter()
                .find(|row| row["recordId"] == key.record_id && row["platform"] == key.platform)
                .ok_or("选中的记录超出当前扫描范围")?;
            if !matches!(row["status"].as_str(), Some("waiting" | "due")) {
                return Err("选中的记录待核对，暂不能加入准备清单".into());
            }
            Ok((key.clone(), row))
        })
        .collect()
}

fn freeze(
    key: Key,
    before: &Value,
    remote: &Value,
    projected: &Value,
    mappings: &Value,
    scope_hash: String,
) -> Result<PlanRow, String> {
    let fingerprint = remote["recordFingerprint"]
        .as_str()
        .filter(|value| hex_digest(value))
        .ok_or("飞书记录快照无效")?;
    let core_fingerprint = remote["coreFingerprint"]
        .as_str()
        .filter(|value| hex_digest(value));
    if before["scopeHash"] != scope_hash
        || !matches_fingerprint(
            remote,
            before["coreFingerprint"].as_str(),
            before["recordFingerprint"].as_str().unwrap_or_default(),
        )
    {
        return Err("飞书记录或数据表已变化，请重新扫描后核对".into());
    }
    if !matches!(projected["status"].as_str(), Some("waiting" | "due")) {
        return Err("该记录的授权或发布事实需要核对".into());
    }
    let account = projected["account"]
        .as_str()
        .filter(|name| !name.is_empty())
        .ok_or("飞书记录缺少账号")?;
    let account_id = mappings[&key.platform]
        .get(account)
        .and_then(Value::as_str)
        .ok_or("发布账号对应关系不可核对")?;
    let channel = if key.platform == "xiaohongshu" {
        remote["xiaohongshuPublishChannel"].as_str()
    } else {
        Some("蚁小二")
    };
    let channel = channel
        .filter(|name| matches!(*name, "蚁小二" | "比特浏览器"))
        .ok_or("飞书记录的发布渠道需要核对")?;
    Ok(PlanRow {
        key,
        title: remote["title"].as_str().unwrap_or_default().into(),
        account: account.into(),
        account_id: account_id.into(),
        channel: channel.into(),
        publish_time: projected["publishTime"]
            .as_str()
            .ok_or("飞书排期时间无效")?
            .into(),
        scope_hash,
        fingerprint: fingerprint.into(),
        core_fingerprint: core_fingerprint.map(str::to_owned),
        server_modified_time: before["serverModifiedTime"].as_i64(),
    })
}

fn reject_overlap(plans: &[Plan], plan: &Plan, new_rounds: &HashSet<String>) -> Result<(), String> {
    let reserved = plans
        .iter()
        .filter(|plan| plan.phase != Phase::Cancelled)
        .flat_map(|plan| &plan.rows);
    for older in reserved {
        if plan.rows.iter().any(|row| {
            row.scope_hash == older.scope_hash
                && !(new_rounds.contains(&row.scope_hash)
                    && older.server_modified_time < row.server_modified_time)
        }) {
            return Err("所选记录已在其他准备清单中，请先核对原清单".into());
        }
    }
    Ok(())
}

fn platform(name: &str) -> Result<Platform, String> {
    match name {
        "xiaohongshu" => Ok(Platform::Xiaohongshu),
        "douyin" => Ok(Platform::Douyin),
        _ => Err("请选择有效的发布平台".into()),
    }
}

fn valid_record_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn hex_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|value| value.is_ascii_hexdigit())
}

fn now() -> Result<String, String> {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|_| "系统时间无效".into())
}

fn read_all(root: &Dir, project: &str) -> Result<Vec<Plan>, String> {
    let Some(store) = Store::open(root, false)? else {
        return Ok(Vec::new());
    };
    read_files(&store.dir, project)
}

fn read_files(dir: &Dir, project: &str) -> Result<Vec<Plan>, String> {
    let mut plans = Vec::new();
    for entry in dir.entries().map_err(|_| "准备清单目录不可读取")? {
        let name = entry.map_err(|_| "准备清单目录不可读取")?.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
            .filter(|id| is_thread_id(id))
        else {
            continue;
        };
        let plan = plan_file(dir, project, id)?.ok_or("准备清单已变化，请刷新")?;
        plans.push(plan);
    }
    Ok(plans)
}

fn plan_file(dir: &Dir, project: &str, id: &str) -> Result<Option<Plan>, String> {
    let Some(raw) = optional_json(Some(dir), &format!("{id}.json"))? else {
        return Ok(None);
    };
    let plan: Plan = serde_json::from_value(raw).map_err(|_| "准备清单格式无效")?;
    if plan.version != 1
        || plan.project_id != project
        || plan.id != id
        || !is_thread_id(&plan.scan_id)
        || plan.rows.is_empty()
        || plan
            .rows
            .iter()
            .any(|row| !hex_digest(&row.scope_hash) || !hex_digest(&row.fingerprint))
    {
        return Err("准备清单归属或内容无效".into());
    }
    Ok(Some(plan))
}

struct Store<'a> {
    project: &'a Dir,
    dir: Dir,
    anchor: File,
}

impl<'a> Store<'a> {
    fn open(project: &'a Dir, create: bool) -> Result<Option<Self>, String> {
        let Some(publishing) = directory(project, ".publishing", create)? else {
            return Ok(None);
        };
        let Some(dir) = directory(&publishing, COLLECTION, create)? else {
            return Ok(None);
        };
        let anchor = dir
            .try_clone()
            .map_err(|_| "准备清单目录无法核对")?
            .into_std_file();
        Ok(Some(Self {
            project,
            dir,
            anchor,
        }))
    }

    fn current(&self) -> Result<(), String> {
        let current = Self::open(self.project, false)?.ok_or("准备清单目录已变化")?;
        let live = identify(&current.anchor).map_err(|_| "准备清单目录无法核对")?;
        let old = identify(&self.anchor).map_err(|_| "准备清单目录无法核对")?;
        if live.device != old.device || live.inode != old.inode {
            return Err("准备清单目录已变化".into());
        }
        Ok(())
    }

    fn lock(&self) -> Result<File, String> {
        self.lock_named(".write.lock")
    }

    fn lock_plan(&self, id: &str) -> Result<File, String> {
        if !is_thread_id(id) {
            return Err("准备任务编号无效".into());
        }
        self.lock_named(&format!(".plan-{id}.lock"))
    }

    fn lock_named(&self, name: &str) -> Result<File, String> {
        self.current()?;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NONBLOCK);
        }
        let file = self
            .dir
            .open_with(name, &options)
            .map_err(|_| "无法锁定准备清单")?
            .into_std();
        if !file.metadata().is_ok_and(|metadata| metadata.is_file())
            || !identify(&file).is_ok_and(|id| id.links == 1)
        {
            return Err("准备清单锁无效".into());
        }
        file.try_lock().map_err(|_| "另一项准备清单操作正在进行")?;
        Ok(file)
    }

    fn write(
        &self,
        plan: &Plan,
        replace: bool,
        guard: impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        guard()?;
        self.current()?;
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let temporary = format!(".{}.tmp", Uuid::new_v4());
        let mut file = self
            .dir
            .open_with(&temporary, &options)
            .map_err(|_| "无法写入准备清单暂存文件")?;
        let destination = format!("{}.json", plan.id);
        let result = (|| -> Result<(), String> {
            serde_json::to_writer(&mut file, plan).map_err(|_| "无法写入准备清单")?;
            file.flush()
                .and_then(|_| file.sync_all())
                .map_err(|_| "无法保存准备清单")?;
            guard()?;
            self.current()?;
            if replace {
                self.dir
                    .rename(&temporary, &self.dir, &destination)
                    .map_err(|_| "无法更新准备清单")?;
            } else {
                self.dir
                    .hard_link(&temporary, &self.dir, &destination)
                    .map_err(|_| "无法保存准备清单")?;
                self.dir
                    .remove_file(&temporary)
                    .map_err(|_| "准备清单已写入，暂存文件待清理，请刷新")?;
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = self.dir.remove_file(&temporary);
        }
        result
    }
}

fn directory(parent: &Dir, name: &str, create: bool) -> Result<Option<Dir>, String> {
    if create {
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        {
            use cap_std::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        #[cfg(not(unix))]
        let _ = &mut builder;
        match parent.create_dir_with(name, &builder) {
            Ok(()) => (),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
            Err(_) => return Err("无法建立准备清单目录".into()),
        }
    }
    child(parent, name)
}

#[cfg(test)]
#[test]
fn publishing_preparation_reopens_replays_and_releases_only_cancelled_rows() {
    let fixture = tempfile::tempdir().unwrap();
    let project = "10111213-1415-4617-8819-202122232425";
    let request = "21222324-2526-4728-9920-313233343536";
    let scan = "61626364-6566-4768-8960-717273747576";
    let directory = Dir::open_ambient_dir(fixture.path(), cap_std::ambient_authority()).unwrap();
    assert!(read_all(&directory, project).unwrap().is_empty());
    let key = Key {
        platform: "xiaohongshu".into(),
        record_id: "rec-id".into(),
    };
    let hash = "b".repeat(64);
    let fp = "c".repeat(64);
    let row =
        json!({"title":"待发布样例","recordFingerprint":fp,"xiaohongshuPublishChannel":"蚁小二"});
    let expected = json!({"scopeHash":hash,"recordFingerprint":fp});
    let projected =
        json!({"account":"示例号","publishTime":"2026-11-19T18:30:00+08:00","status":"waiting"});
    let mappings = json!({"xiaohongshu":{"示例号":"example-account-id"}});
    let frozen = freeze(
        key.clone(),
        &expected,
        &row,
        &projected,
        &mappings,
        hash.clone(),
    )
    .unwrap();
    assert!(freeze(
        key.clone(),
        &expected,
        &json!({"recordFingerprint":"a".repeat(64)}),
        &projected,
        &mappings,
        hash
    )
    .is_err());
    let mut item = Plan {
        version: 1,
        id: request.into(),
        project_id: project.into(),
        scan_id: scan.into(),
        created_at: now().unwrap(),
        phase: Phase::AwaitingMaterials,
        cancelled_at: None,
        materials: None,
        materials_cleaned: false,
        rows: vec![frozen],
    };
    let store = Store::open(&directory, true).unwrap().unwrap();
    let _lock = store.lock().unwrap();
    store.write(&item, false, || Ok(())).unwrap();
    let plans = read_all(&directory, project).unwrap();
    let restored = &plans[0];
    assert_eq!(restored.replay(scan, &[key.clone()]).unwrap(), item.view());
    assert!(restored.replay(request, &[key]).is_err());
    assert!(reject_overlap(&plans, &item, &HashSet::new()).is_err());
    assert!(!restored.view().to_string().contains("example-account-id"));
    let new_rounds = HashSet::from([item.rows[0].scope_hash.clone()]);
    assert!(reject_overlap(&plans, &item, &new_rounds).is_err());
    item.rows[0].server_modified_time = Some(200);
    assert!(reject_overlap(&plans, &item, &HashSet::new()).is_err());
    assert!(reject_overlap(&plans, &item, &new_rounds).is_ok());
    item.phase = Phase::Cancelled;
    item.cancelled_at = Some(now().unwrap());
    store.write(&item, true, || Ok(())).unwrap();
    let cancelled = read_all(&directory, project).unwrap();
    assert_eq!(cancelled[0].view()["phase"], "cancelled");
    assert!(reject_overlap(&cancelled, &item, &HashSet::new()).is_ok());
}

#[cfg(test)]
#[test]
fn freeze_accepts_workflow_field_changes_when_core_fingerprint_matches() {
    let key = Key {
        platform: "xiaohongshu".into(),
        record_id: "rec-id".into(),
    };
    let hash = "b".repeat(64);
    let core = "d".repeat(64);
    let expected = json!({
        "scopeHash": hash,
        "recordFingerprint": "c".repeat(64),
        "coreFingerprint": core,
        "serverModifiedTime": 100,
    });
    let remote = json!({
        "title": "待发布样例",
        "recordFingerprint": "f".repeat(64),
        "coreFingerprint": core,
        "xiaohongshuPublishChannel": "蚁小二",
        "serverModifiedTime": 200,
    });
    let projected =
        json!({"account":"示例号","publishTime":"2026-11-19T18:30:00+08:00","status":"waiting"});
    let mappings = json!({"xiaohongshu":{"示例号":"example-account-id"}});
    let row = freeze(
        key.clone(),
        &expected,
        &remote,
        &projected,
        &mappings,
        hash.clone(),
    )
    .unwrap();
    assert_eq!(row.core_fingerprint.as_deref(), Some(core.as_str()));
    assert_eq!(row.server_modified_time, Some(100));
    assert!(row.matches_fingerprint(&remote));

    let mut changed = remote;
    changed["coreFingerprint"] = json!("e".repeat(64));
    assert!(!row.matches_fingerprint(&changed));
    assert!(freeze(key, &expected, &changed, &projected, &mappings, hash).is_err());
}

#[cfg(test)]
#[test]
fn plan_locks_isolate_concurrent_submit_and_cancel_across_different_plans() {
    let temp = tempfile::tempdir().unwrap();
    let directory = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
    let store = Store::open(&directory, true).unwrap().unwrap();
    let plan_a = "11111111-1111-1111-1111-111111111111";
    let plan_b = "22222222-2222-2222-2222-222222222222";
    let _submitting_plan_a = store.lock_plan(plan_a).unwrap();
    assert_eq!(
        store.lock_plan(plan_a).unwrap_err(),
        "另一项准备清单操作正在进行"
    );
    let _cancelling_plan_b = store.lock_plan(plan_b).unwrap();
}
