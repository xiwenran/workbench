use super::{
    body_json,
    materials::{clean_published_materials, conversation_download, sweep_terminal_preparations},
    receipts::{scheduled_receipt, ReceiptAction},
    respond,
    submission::{retry_original, schedule_preview, submit, submit_scheduled, Submit},
    ProjectAnchor,
};
use crate::{
    backend::{
        publishing::{optional_json, yixiaoer},
        Backend, Body,
    },
    workspace::write_json,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use hyper::{body::Incoming, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::File,
    path::Path,
    sync::{atomic::Ordering, Arc},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use uuid::Uuid;

mod cadence;
pub(super) mod discovery;
mod policy;

const QUEUE: &str = "publishing-scheduled-approvals.json";
const FOLLOWUP_MS: i64 = 60_000;
const MAX_RECHECK_BACKOFF_MS: i64 = 5 * 60_000;
const PRE_DOWNLOAD_LEAD_MS: i64 = 30 * 60 * 1000;
const INITIAL_FOLLOWUP_MS: i64 = 20_000;
const PENDING_FOLLOWUP_MS: i64 = 30_000;
const MAX_FOLLOWUP_FAILURES: u8 = 3;
const MAX_UPLOAD_RETRIES: u8 = 3;
const UPLOAD_RETRY_BASE_MS: i64 = 120_000;
const MAX_CONSECUTIVE_FOLLOWUPS: u8 = 3;
const TERMINAL_RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const MAX_TERMINAL_JOBS: usize = 200;
const AUTOMATIC_PLATFORMS: [&str; 2] = ["xiaohongshu", "douyin"];
const OBSOLETE_FEISHU_CLOSED_MESSAGE: &str = "飞书记录已变更或已删除，旧排期已自动收口";
const RESCHEDULE_PENDING_MESSAGE: &str = "飞书发布时间已变更，等待按新时间重排";
const RECHECK_FAILED_PREFIX: &str = "原排期暂无法核对：";
const FAILED_SYNCED_MESSAGE: &str = "发布失败，飞书已同步";
const SUPERSEDED_MESSAGE: &str = "已由新轮排期替代";
const OBSOLETE_FEISHU_REASONS: [&str; 9] = [
    "飞书原记录已删除或移出当前数据表",
    "飞书原记录已不存在",
    "飞书原数据表已变化",
    "飞书排期时间已调整，请重新扫描排期",
    "飞书该条已标记发布",
    "飞书发布账号已变更，请重新扫描排期",
    "飞书标题已修改，请重新扫描排期",
    "飞书原图文内容或附件已更新，请重新扫描排期",
    "飞书原图文渠道或类型已变更，请重新扫描排期",
];

fn is_obsolete_feishu_snapshot(message: &str) -> bool {
    OBSOLETE_FEISHU_REASONS
        .iter()
        .any(|pattern| message.contains(pattern))
}

fn is_pre_submit_upload_failure(message: &str) -> bool {
    matches!(message, "素材上传未完成" | "素材上传未取得结果")
        || message.contains("尚未提交发布任务")
}

pub(super) fn close_obsolete_reviews(app_data: &Path, project: &str) -> Result<usize, String> {
    edit_queue(app_data, |queue| {
        let mut closed = 0usize;
        let now = now_ms();
        for job in queue.jobs.values_mut() {
            if job.approval.project_id == project
                && job.phase == Phase::Review
                && is_obsolete_feishu_snapshot(&job.message)
            {
                job.set_phase(Phase::Cancelled, now);
                job.message = OBSOLETE_FEISHU_CLOSED_MESSAGE.into();
                closed += 1;
            }
        }
        Ok((closed, closed > 0))
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::backend) enum ScheduleAction {
    Queue,
    List,
    Cancel,
    Start,
    Stop,
    Dispatch,
    ZhifaPublish,
    ZhifaStart,
    ZhifaStop,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ZhifaControl {
    project_id: String,
    platforms: Option<Vec<String>>,
    expected_revision: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
enum ZhifaPublish {
    Record {
        project_id: String,
        record_id: String,
        platform: Option<String>,
        recovery: Option<Value>,
    },
    Project {
        project_id: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    project_id: String,
    #[serde(default)]
    id: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Phase {
    PendingDownload,
    Queued,
    RetryQueued,
    Running,
    Following,
    Completed,
    Review,
    Cancelled,
}

impl Phase {
    fn active_slot(self) -> bool {
        matches!(
            self,
            Self::PendingDownload | Self::Queued | Self::RetryQueued | Self::Running | Self::Following
        )
    }

    fn terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled)
    }
}

fn is_zero_u8(value: &u8) -> bool {
    *value == 0
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: String,
    approval: Submit,
    account: String,
    title: String,
    due_at: i64,
    next_at: i64,
    phase: Phase,
    message: String,
    #[serde(default)]
    followup_failures: u8,
    #[serde(default, skip_serializing_if = "is_zero_u8")]
    recheck_failures: u8,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    manual_override: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    revision_cancelled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    finished_at: Option<i64>,
}

impl Job {
    fn pending_download(approval: Submit, due: i64, account: String, title: String) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            approval,
            account,
            title,
            due_at: due,
            next_at: due - PRE_DOWNLOAD_LEAD_MS,
            phase: Phase::PendingDownload,
            message: String::new(),
            followup_failures: 0,
            recheck_failures: 0,
            manual_override: false,
            revision_cancelled: false,
            finished_at: None,
        }
    }

    fn matches_record(&self, approval: &Submit) -> bool {
        self.approval.project_id == approval.project_id
            && self.approval.record_id == approval.record_id
            && self.approval.platform == approval.platform
    }

    fn matches_original(&self, approval: &Submit) -> bool {
        self.matches_record(approval) && self.approval.id == approval.id
    }

    fn cancelled_revision(&self, preparation_id: &str) -> bool {
        self.approval.id == preparation_id && self.manually_cancelled()
    }

    fn reviews_revision(&self, preparation_id: &str) -> bool {
        self.phase == Phase::Review && self.approval.id == preparation_id
    }

    fn manually_cancelled(&self) -> bool {
        self.phase == Phase::Cancelled
            && matches!(self.message.as_str(), "已人工核对收口" | "已取消排期")
    }

    fn prunable_terminal(&self) -> bool {
        self.phase.terminal() && (self.revision_cancelled || !self.manually_cancelled())
    }

    fn failed_completed(&self) -> bool {
        self.phase == Phase::Completed && self.message == FAILED_SYNCED_MESSAGE
    }

    fn set_phase(&mut self, phase: Phase, now: i64) {
        self.phase = phase;
        self.finished_at = phase.terminal().then_some(now);
    }

    fn terminal_time(&self) -> i64 {
        // The old completion and cancellation paths stored their final check time here.
        self.finished_at.unwrap_or(self.next_at)
    }

    fn view(&self) -> Value {
        json!({"id":self.id,"preparationId":self.approval.id,"recordId":self.approval.record_id,
            "projectId":self.approval.project_id,"account":self.account,"title":self.title,"platform":self.approval.platform,
            "publishTimeMs":self.due_at,"nextCheckMs":self.next_at,"phase":self.phase,
            "message":self.message,"followupFailures":self.followup_failures})
    }

    fn waiting(&self, now: i64) -> bool {
        self.phase.active_slot() && self.next_at <= now
    }

    fn window_allows(&self, window_open: bool) -> bool {
        window_open || self.manual_override || !matches!(self.phase, Phase::Queued | Phase::RetryQueued)
    }

    fn progress(&self) -> Value {
        let (stage, fallback) = match self.phase {
            Phase::PendingDownload => ("queued", "等待预下载素材"),
            Phase::Queued => ("queued", "原任务正在排队"),
            Phase::RetryQueued => ("checking", "已安排核对蚁小二原任务"),
            Phase::Running => ("publishing", "正在核验原发布尝试"),
            Phase::Following => ("checking", "正在跟踪原发布任务"),
            Phase::Completed => ("completed", "原任务已处理"),
            Phase::Review => ("review", "请核对原发布回执"),
            Phase::Cancelled => ("idle", "原排期已取消"),
        };
        json!({
            "stage": stage,
            "active": matches!(self.phase, Phase::Running | Phase::Following),
            "detail": if self.message.is_empty() { fallback } else { &self.message },
            "title": self.title,
            "recordId": self.approval.record_id,
            "platform": self.approval.platform,
            "account": self.account
        })
    }
}

#[derive(Deserialize, Serialize)]
struct Queue {
    version: u8,
    jobs: BTreeMap<String, Job>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    logs: Vec<ScheduleLog>,
}

#[derive(Deserialize, Serialize)]
struct ScheduleLog {
    project: String,
    level: String,
    time: String,
    message: String,
}

impl Queue {
    fn prune_terminal(&mut self, now: i64, preserve_id: Option<&str>) {
        let cutoff = now.saturating_sub(TERMINAL_RETENTION_MS);
        self.jobs.retain(|id, job| {
            !job.prunable_terminal()
                || job.terminal_time() >= cutoff
                || preserve_id == Some(id.as_str())
        });
        let mut terminal = self
            .jobs
            .values()
            .filter(|job| job.prunable_terminal())
            .map(|job| (job.terminal_time(), job.id.clone()))
            .collect::<Vec<_>>();
        let excess = terminal.len().saturating_sub(MAX_TERMINAL_JOBS);
        if excess > 0 {
            terminal.sort_unstable();
            for (_, id) in terminal
                .into_iter()
                .filter(|(_, id)| preserve_id != Some(id.as_str()))
                .take(excess)
            {
                self.jobs.remove(&id);
            }
        }
    }

    fn log(&mut self, project: &str, level: &str, message: String) {
        self.logs.push(ScheduleLog {
            project: project.into(),
            level: level.into(),
            time: OffsetDateTime::now_utc().format(&Rfc3339).unwrap_or_default(),
            message,
        });
        if self.logs.len() > 100 {
            self.logs.drain(..self.logs.len() - 100);
        }
    }
}

fn schedule_log(app_data: &Path, project: &str, level: &str, message: String) -> Result<(), String> {
    edit_queue(app_data, |queue| {
        queue.log(project, level, message);
        Ok(((), true))
    })
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    body: Incoming,
    action: ScheduleAction,
) -> Response<Body> {
    if matches!(action, ScheduleAction::ZhifaStart | ScheduleAction::ZhifaStop) {
        let request = match body_json::<ZhifaControl>(body).await {
            Ok(request) => request,
            Err(reply) => return reply,
        };
        return respond("发布调度操作失败", move || {
            if action == ScheduleAction::ZhifaStart {
                crate::backend::publishing::require_master_publisher_host()?;
            }
            control_zhifa(&backend, request, action == ScheduleAction::ZhifaStart)
        })
        .await;
    }
    if action == ScheduleAction::ZhifaPublish {
        let request = match body_json::<ZhifaPublish>(body).await {
            Ok(request) => request,
            Err(reply) => return reply,
        };
        return respond("补发检查失败，请核对原任务", move || {
            crate::backend::publishing::require_master_publisher_host()?;
            dispatch_zhifa(&backend, request)
        })
        .await;
    }
    if action == ScheduleAction::Queue {
        let request = match body_json::<Submit>(body).await {
            Ok(request) => request,
            Err(reply) => return reply,
        };
        return respond("发布排期未加入队列", move || {
            enqueue(&backend, request, &|| Ok(()))
        })
        .await;
    }
    if matches!(
        action,
        ScheduleAction::Start | ScheduleAction::Stop | ScheduleAction::Dispatch
    ) {
        return respond("发布调度操作失败", move || {
            if matches!(action, ScheduleAction::Start | ScheduleAction::Dispatch) {
                crate::backend::publishing::require_master_publisher_host()?;
            }
            control_scheduler(&backend, action)
        })
        .await;
    }
    let request = match body_json::<Filter>(body).await {
        Ok(request) => request,
        Err(reply) => return reply,
    };
    respond("发布排期无法读取或取消", move || {
        query(&backend, request, action)
    })
    .await
}

fn enqueue(
    backend: &Backend,
    approval: Submit,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    enqueue_checked(backend, approval, None, guard)
}

struct Discovered<'a> {
    due: i64,
    replaces: Option<&'a Job>,
    recover_original: bool,
}

fn requires_douyin_music_approval(platform: &str, preview: &Value) -> bool {
    platform == "douyin" && !preview["videoCount"].as_u64().is_some_and(|count| count > 0)
}

fn enqueue_checked(
    backend: &Backend,
    approval: Submit,
    discovery: Option<Discovered<'_>>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    guard()?;
    let digest = approval
        .dispatch_fingerprint
        .as_deref()
        .filter(|value| super::hex_digest(value))
        .ok_or("请先生成原发布任务的确认摘要")?;
    if approval.confirmed != Some(true) {
        return Err("请明确确认此任务的自动发布排期".into());
    }
    let mut preview = approval.clone();
    preview.confirmed = None;
    preview.dispatch_fingerprint = None;
    let checked = submit(backend, preview, false, &|| {
        guard()?;
        policy::enabled(backend)
    })?;
    if requires_douyin_music_approval(&approval.platform, &checked)
        && approval.approved_music.is_none()
    {
        return Err("请先核对抖音图文的配乐预览".into());
    }
    if checked["dispatchFingerprint"] != digest {
        return Err("发布准备或账号已变化，请重新确认".into());
    }
    let due = checked["publishTime"]
        .as_str()
        .and_then(|raw| OffsetDateTime::parse(raw, &Rfc3339).ok())
        .map(epoch_ms)
        .ok_or("原任务缺少有效发布时间")?;
    let now = now_ms();
    if let Some(scan) = &discovery {
        if scan.due != due {
            return Err("飞书排期再次变化，等待重新扫描".into());
        }
    }
    let app_data = &backend.engine.app_data;
    let job = Job {
        id: Uuid::new_v4().to_string(),
        approval,
        account: checked["account"].as_str().ok_or("原发布账号不可读取")?.to_owned(),
        title: checked["title"].as_str().ok_or("原发布标题不可读取")?.to_owned(),
        due_at: due,
        next_at: due.max(now),
        phase: Phase::Queued,
        message: String::new(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    };
    edit_queue(app_data, |queue| {
        guard()?;
        policy::enabled(backend)?;
        store_job(queue, job, discovery)
    })
}

fn store_job(queue: &mut Queue, mut job: Job, discovery: Option<Discovered<'_>>) -> Result<(Value, bool), String> {
    let mut action = "已进入排期";
    let now = now_ms();
    if let Some(scan) = discovery {
        verify_discovery_slot(queue, &job.approval, scan.replaces)?;
        if queue.jobs.values().any(|old| {
            old.matches_record(&job.approval) && old.cancelled_revision(&job.approval.id)
        }) {
            return Err("该版本的飞书排期已人工取消".into());
        }
        if let Some(old) = queue
            .jobs
            .values()
            .find(|old| old.matches_record(&job.approval) && old.reviews_revision(&job.approval.id))
        {
            return Ok((old.view(), false));
        }
        if scan.recover_original {
            job.phase = Phase::RetryQueued;
        }
        if let Some(old) = scan.replaces {
            job.id = old.id.clone();
            action = if old.due_at == job.due_at {
                "飞书记录已更新，已替换原排期"
            } else {
                "飞书改期，已更新原队列"
            };
            job.message = action.into();
        }
    } else if let Some(existing) = queue.jobs.values().find(|existing| {
        existing.matches_original(&job.approval) && existing.phase != Phase::Cancelled
    }) {
        if existing.approval.dispatch_fingerprint != job.approval.dispatch_fingerprint {
            return Err("该原任务已有排期，请检查现有记录".into());
        }
        return Ok((existing.view(), false));
    } else {
        verify_discovery_slot(queue, &job.approval, None)?;
        if job.due_at > now.saturating_add(discovery::SCHEDULE_WINDOW_MS) {
            return Err("自动排期需在未来 24 小时内".into());
        }
        if job.due_at <= now && job.approval.platform != "xiaohongshu" {
            return Err("自动排期需要未来的原发布时间".into());
        }
    }
    for old in queue.jobs.values_mut().filter(|old| {
        old.matches_record(&job.approval) && (old.phase == Phase::Review || old.failed_completed())
    }) {
        old.set_phase(Phase::Cancelled, now);
        old.message = SUPERSEDED_MESSAGE.into();
    }
    let view = job.view();
    queue.log(&job.approval.project_id, "info", format!("{} · {}", job.title, action));
    queue.jobs.insert(job.id.clone(), job);
    Ok((view, true))
}

fn verify_discovery_slot(
    queue: &Queue,
    approval: &Submit,
    expected: Option<&Job>,
) -> Result<(), String> {
    let mut matching = queue.jobs.values()
        .filter(|other| other.matches_record(approval) && other.phase.active_slot());
    match (matching.next(), expected) {
        (None, None) => Ok(()),
        (Some(live), Some(old))
            if live.id == old.id
                && live.phase == old.phase
                && matches!(live.phase, Phase::Queued | Phase::PendingDownload)
                && live.approval == old.approval
                && live.due_at == old.due_at
                && matching.next().is_none() => Ok(()),
        _ => Err("原排期已更新、取消或提交，保留原回执".into()),
    }
}

#[allow(dead_code)]
pub(in crate::backend::publishing) fn conversation_enqueue(
    backend: &Backend,
    approved: Submit,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    enqueue(backend, approved, guard)
}

pub(in crate::backend::publishing) fn list_scheduled_jobs(
    backend: &Backend,
    project: &str,
) -> Result<Value, String> {
    query(
        backend,
        Filter {
            project_id: project.into(),
            id: None,
        },
        ScheduleAction::List,
    )
}

fn query(backend: &Backend, input: Filter, action: ScheduleAction) -> Result<Value, String> {
    if !super::is_thread_id(&input.project_id) {
        return Err("发布项目编号无效".into());
    }
    let anchor = ProjectAnchor::open(backend, &input.project_id).map_err(|(_, message)| message)?;
    let app_data = &backend.engine.app_data;
    if action == ScheduleAction::List {
        if input.id.is_some() {
            return Err("查询排期只接收项目编号".into());
        }
        let (_, queue) = read_queue(app_data)?;
        let jobs = queue
            .jobs
            .values()
            .filter(|job| job.approval.project_id == input.project_id)
            .map(Job::view)
            .collect::<Vec<_>>();
        super::verify_scope(backend, &anchor, &input.project_id)?;
        return Ok(json!({"projectId":input.project_id,"jobs":jobs}));
    }
    let id = input
        .id
        .as_deref()
        .filter(|id| super::is_thread_id(id))
        .ok_or("排期编号无效")?;
    edit_queue_preserving(app_data, Some(id), |queue| {
        super::verify_scope(backend, &anchor, &input.project_id)?;
        cancel_job(queue, &input.project_id, id, |approval| {
            discovery::cancel_automatic_revision(&anchor.open_directory()?, approval, || {
                super::verify_scope(backend, &anchor, &input.project_id)
            })
        })
    })
}

fn cancel_job(
    queue: &mut Queue,
    project: &str,
    id: &str,
    cancel_preparation: impl FnOnce(&Submit) -> Result<bool, String>,
) -> Result<(Value, bool), String> {
    let job = queue.jobs.get_mut(id)
        .filter(|job| job.approval.project_id == project)
        .ok_or("未找到本项目排期")?;
    if !matches!(job.phase, Phase::PendingDownload | Phase::Queued | Phase::Review | Phase::Cancelled) {
        return Err("任务已进入执行或核对，请查询原回执".into());
    }
    if job.phase == Phase::Cancelled {
        return Ok((job.view(), false));
    }
    if job.approval.platform == "xiaohongshu" {
        job.revision_cancelled = cancel_preparation(&job.approval)?;
    }
    let message = if job.phase == Phase::Review { "已人工核对收口" } else { "已取消排期" };
    let now = now_ms();
    job.set_phase(Phase::Cancelled, now);
    job.next_at = now;
    job.message = message.into();
    let view = job.view();
    let log = format!("《{}》{message}", job.title);
    queue.log(project, "info", log);
    Ok((view, true))
}

pub(in crate::backend) fn start(backend: &Arc<Backend>) -> std::io::Result<std::thread::JoinHandle<()>> {
    discovery::start(Arc::downgrade(backend))?;
    let app = Arc::downgrade(backend);
    std::thread::Builder::new()
        .name("publishing-scheduler".into())
        .spawn(move || {
            let mut previous_error = None;
            let mut consecutive_followups = 0;
            let mut last_storage_sweep_ms: i64 = 0;
            while let Some(backend) = app.upgrade() {
                if backend.closing.load(Ordering::Acquire) {
                    break;
                }
                let mut worked = false;
                let mut sleep_secs = 15u64;
                if backend.engine.app_data.join(QUEUE).exists() {
                    let failure = match tick(&backend, &mut consecutive_followups) {
                        Ok(did_work) => {
                            worked = did_work;
                            None
                        }
                        Err(error) => Some(error),
                    };
                    if failure != previous_error {
                        if let Some(error) = &failure {
                            eprintln!("发布排期暂无法推进：{error}");
                        }
                        previous_error = failure;
                    }
                    sleep_secs = if worked {
                        1
                    } else {
                        next_sleep_secs(&backend.engine.app_data, now_ms())
                    };
                } else {
                    consecutive_followups = 0;
                }
                if !worked {
                    maybe_sweep_publishing_storage(&backend, &mut last_storage_sweep_ms);
                }
                drop(backend);
                std::thread::park_timeout(std::time::Duration::from_secs(sleep_secs));
            }
        })
}

fn maybe_sweep_publishing_storage(backend: &Backend, last_sweep_ms: &mut i64) {
    const SWEEP_INTERVAL_MS: i64 = 6 * 3600 * 1000;
    let now = now_ms();
    if *last_sweep_ms > 0 && now.saturating_sub(*last_sweep_ms) < SWEEP_INTERVAL_MS {
        return;
    }
    *last_sweep_ms = now;
    if backend.closing.load(Ordering::Acquire) {
        return;
    }
    let Ok(Some(project_id)) = backend.workspace.registered_business_id("publishing") else {
        return;
    };
    let mut protected_plan_ids = std::collections::HashSet::<String>::new();
    let mut non_completed_plan_ids = std::collections::HashSet::<String>::new();
    let mut seen_completed_plan_ids = std::collections::HashSet::<String>::new();
    if backend.engine.app_data.join(QUEUE).exists() {
        let Ok((_, queue)) = read_queue(&backend.engine.app_data) else {
            // 队列存在但暂时不可读时保守停止本轮回收，避免漏掉保护项
            return;
        };
        for job in queue.jobs.values() {
            if job.approval.project_id != project_id {
                continue;
            }
            if job.phase.active_slot() || job.phase == Phase::Review {
                protected_plan_ids.insert(job.approval.id.clone());
            }
            if job.phase == Phase::Completed {
                seen_completed_plan_ids.insert(job.approval.id.clone());
            } else {
                non_completed_plan_ids.insert(job.approval.id.clone());
            }
        }
    }
    let completed_plan_ids: std::collections::HashSet<String> = seen_completed_plan_ids
        .difference(&non_completed_plan_ids)
        .cloned()
        .collect();
    let Ok(anchor) = ProjectAnchor::open(backend, &project_id) else {
        return;
    };
    let Ok(dir) = anchor.open_directory() else {
        return;
    };
    let guard = || super::verify_scope(backend, &anchor, &project_id);
    let _ = sweep_terminal_preparations(
        &dir,
        &project_id,
        &protected_plan_ids,
        &completed_plan_ids,
        now / 1000,
        guard,
    );
    #[cfg(feature = "desktop")]
    if backend.publishing_import_jobs.hold_idle().is_ok() {
        crate::backend::publishing::sources::sweep_upload_copies(
            &anchor,
            &project_id,
            std::time::SystemTime::now(),
        );
    }
}

fn compute_sleep_secs(queue: &Queue, now: i64) -> u64 {
    let Some(next_at) = queue
        .jobs
        .values()
        .filter(|job| job.phase.active_slot() && job.next_at > now)
        .map(|job| job.next_at)
        .min()
    else {
        return 15;
    };
    let remaining_ms = next_at.saturating_sub(now);
    let secs = ((remaining_ms + 999) / 1000) as u64;
    secs.clamp(1, 15)
}

fn next_sleep_secs(app_data: &Path, now: i64) -> u64 {
    match read_queue(app_data) {
        Ok((_, queue)) => compute_sleep_secs(&queue, now),
        Err(_) => 15,
    }
}

pub(in crate::backend) fn state(backend: &Backend) -> &'static str {
    if !worker_available(backend) {
        return "stopped";
    }
    match policy::active(backend) {
        Ok(true) => "running",
        Ok(false) => "disabled",
        Err(_) => "unknown",
    }
}

#[cfg(feature = "publish-server")]
pub(in crate::backend) fn queue_summary(app_data: &Path) -> Value {
    let mut pending_download = 0usize;
    let mut queued = 0usize;
    let mut retry_queued = 0usize;
    let mut running = 0usize;
    let mut following = 0usize;
    let mut review = 0usize;
    let mut completed = 0usize;
    let mut cancelled = 0usize;
    let readable = if app_data.join(QUEUE).exists() {
        match read_queue(app_data) {
            Ok((_, queue)) => {
                for job in queue.jobs.values() {
                    match job.phase {
                        Phase::PendingDownload => pending_download += 1,
                        Phase::Queued => queued += 1,
                        Phase::RetryQueued => retry_queued += 1,
                        Phase::Running => running += 1,
                        Phase::Following => following += 1,
                        Phase::Review => review += 1,
                        Phase::Completed => completed += 1,
                        Phase::Cancelled => cancelled += 1,
                    }
                }
                true
            }
            Err(_) => false,
        }
    } else {
        true
    };
    json!({
        "readable": readable,
        "running": running,
        "following": following,
        "queued": queued,
        "retryQueued": retry_queued,
        "pendingDownload": pending_download,
        "review": review,
        "completed": completed,
        "cancelled": cancelled,
    })
}

fn worker_available(backend: &Backend) -> bool {
    !backend.closing.load(Ordering::Acquire)
        && backend.publishing_scheduler.get().is_some_and(|worker| !worker.is_finished())
}

fn set_host(
    backend: &Backend,
    project: &str,
    enabled: bool,
    expected_revision: Option<String>,
) -> Result<Value, String> {
    let revision = match expected_revision {
        Some(revision) => revision,
        None => backend.workspace.publishing_schedule()?["revision"]
            .as_str()
            .ok_or("发布设置版本无法读取")?
            .to_owned(),
    };
    yixiaoer::apply_settings(
        backend,
        project,
        yixiaoer::SettingsAction::SetPublishingHost { enabled, expected_revision: revision },
    )
}

fn control_zhifa(backend: &Backend, request: ZhifaControl, enabled: bool) -> Result<Value, String> {
    let project = &request.project_id;
    if !super::is_thread_id(project) {
        return Err("发布项目编号无效".into());
    }
    if let Some(platforms) = request.platforms {
        if platforms.is_empty() || platforms.len() > AUTOMATIC_PLATFORMS.len() {
            return Err("请提供有效的发布平台".into());
        }
        for platform in &platforms {
            super::platform(platform)?;
        }
        if enabled && AUTOMATIC_PLATFORMS.iter().any(|supported| {
            !platforms.iter().any(|platform| platform.as_str() == *supported)
        }) {
            return Err("发布主机统一管理小红书和抖音，请刷新后确认完整平台范围".into());
        }
    }
    let settings = set_host(backend, project, enabled, request.expected_revision)?;
    let queue = read_queue(&backend.engine.app_data);
    let (queue, warning) = match &queue {
        Ok((_, queue)) => (Some(queue), Value::Null),
        Err(message) => (None, json!({"stage":"review","detail":message})),
    };
    Ok(zhifa_scheduler_view(worker_available(backend), queue, project, warning, &settings))
}

fn control_scheduler(backend: &Backend, action: ScheduleAction) -> Result<Value, String> {
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    if matches!(action, ScheduleAction::Start | ScheduleAction::Stop) {
        let project = backend.workspace.registered_business_id("publishing")
            .map_err(|_| "发布工作区归属无法核对")?
            .ok_or("发布工作区未登记")?;
        set_host(backend, &project, action == ScheduleAction::Start, None)?;
    } else if action == ScheduleAction::Dispatch {
        if let Some(worker) = backend.publishing_scheduler.get() {
            worker.thread().unpark();
        }
        if backend.engine.app_data.join(QUEUE).exists() {
            let _ = tick(backend, &mut 0);
        }
    }
    let current = state(backend);
    Ok(json!({
        "ok": true,
        "schedulerState": current,
        "schedulerRunning": current == "running"
    }))
}

fn tick(backend: &Backend, consecutive_followups: &mut u8) -> Result<bool, String> {
    if crate::backend::publishing::require_master_publisher_host().is_err() {
        *consecutive_followups = 0;
        return Ok(false);
    }
    let app_data = &backend.engine.app_data;
    let (dir, queue) = read_queue(app_data)?;
    let now = now_ms();
    if !queue.jobs.values().any(|job| job.waiting(now)) || !policy::active(backend)? {
        *consecutive_followups = 0;
        return Ok(false);
    }
    let _worker = lock(&dir, ".publishing-schedule-worker.lock")?;
    let (_, queue) = read_queue(app_data)?;
    let job = next_job_with_budget(
        &queue,
        now,
        policy::window(backend)?.0,
        consecutive_followups,
    );
    let Some(job) = job else { return Ok(false) };
    execute_job(backend, &dir, job, now, &|| Ok(()))?;
    // Long batches should still save the results of tasks already accepted by the channel.
    if matches!(job.phase, Phase::Queued | Phase::RetryQueued) {
        if let Some(pending) = queue.jobs.values()
            .filter(|row| row.phase == Phase::Following && row.waiting(now_ms()))
            .min_by_key(|row| row.next_at)
        {
            *consecutive_followups = 1;
            follow(backend, pending, &|| Ok(()))?;
        }
    }
    Ok(true)
}

fn dispatch_zhifa(backend: &Backend, request: ZhifaPublish) -> Result<Value, String> {
    let (project, target) = match &request {
        ZhifaPublish::Project { project_id } => (project_id.as_str(), None),
        ZhifaPublish::Record { project_id, record_id, platform, recovery } => {
            if recovery.is_some() {
                return Err("此入口不接受旧版恢复确认，请在原发布任务中核对回执".into());
            }
            if !super::valid_record_id(record_id) {
                return Err("发布记录编号无效".into());
            }
            if let Some(platform) = platform {
                super::platform(platform)?;
            }
            (project_id.as_str(), Some((record_id.as_str(), platform.as_deref())))
        }
    };
    if !super::is_thread_id(project) {
        return Err("发布项目编号无效".into());
    }
    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let current = || super::verify_scope(backend, &anchor, project);
    current()?;
    policy::enabled(backend)?;

    let app_data = &backend.engine.app_data;
    let (dir, mut queue) = read_queue(app_data)?;
    let (window_open, _) = policy::window(backend)?;
    let discover = target.is_none_or(|(record, platform)| {
        platform.is_none_or(|value| value == "xiaohongshu") && !queue.jobs.values().any(|job|
            job.approval.project_id == project && job.approval.record_id == record
                && job.approval.platform == "xiaohongshu"
                && (job.phase.active_slot() || job.phase == Phase::Review))
    });
    let mut discovery_error = None;
    if discover {
        if let Err(error) = discovery::discover_overdue(backend, project, target.map(|(record, _)| record)) {
            schedule_log(app_data, project, "warn", format!("读取飞书到期排期时出错：{error}"))?;
            discovery_error = Some(error);
        }
        queue = read_queue(app_data)?.1;
    }
    current()?;
    let now = now_ms();
    let picked = if target.is_some() {
        zhifa_job(&queue, project, target, now, true)?.map(|job| job.id.as_str())
    } else {
        None
    };
    let (dispatches, recoveries, closed) = edit_queue(app_data, |queue| {
        current()?;
        policy::enabled(backend)?;
        Ok(request_immediate_dispatch_detailed(
            queue,
            project,
            now,
            target.is_some(),
            |job| picked.is_none_or(|id| id == job.id),
        ))
    })?;
    if dispatches + recoveries > 0 {
        if let Some(worker) = backend.publishing_scheduler.get() { worker.thread().unpark(); }
        let (_, latest) = read_queue(app_data)?;
        let progress = match (dispatches, recoveries) {
            (0, count) => json!({
                "stage":"checking","detail":format!("已安排核对 {count} 条原排期；已发布的同步飞书，确认未发布的按原账号补发。")
            }),
            (count, 0) => json!({
                "stage":"queued","detail":format!("已安排 {count} 条到期排期发布。")
            }),
            (dispatches, recoveries) => json!({
                "stage":"queued","detail":format!("已安排 {dispatches} 条到期排期发布，{recoveries} 条原排期核对。")
            }),
        };
        return zhifa_view(backend, Some(&latest), project, progress);
    }
    if closed > 0 {
        let (_, latest) = read_queue(app_data)?;
        return zhifa_view(backend, Some(&latest), project, json!({
            "stage": "completed",
            "detail": format!("原飞书排期已变更或删除，已自动收口 {closed} 条旧记录。")
        }));
    }
    queue = read_queue(app_data)?.1;
    let Some(job) = zhifa_job(&queue, project, target, now, window_open)? else {
        if let Some(error) = discovery_error { return Err(error); }
        let detail = if window_open {
            "本项目暂无可处理的到期排期"
        } else {
            "当前不在配置的发布时段"
        };
        return zhifa_view(backend, Some(&queue), project, json!({
            "stage": "idle",
            "detail": detail
        }));
    };
    if !job.waiting(now) || !job.window_allows(window_open) {
        if target.is_some() && job.phase == Phase::Review {
            let reason = if job.message.trim().is_empty() {
                "原状态未满足补发条件"
            } else {
                job.message.as_str()
            };
            return Err(format!("该待核对任务暂无法补发：{reason}"));
        }
        return zhifa_view(backend, Some(&queue), project, job.progress());
    }
    let _worker = lock(&dir, ".publishing-schedule-worker.lock")?;
    let (_, locked) = read_queue(app_data)?;
    let live = locked.jobs.get(&job.id).ok_or("原排期已变更")?;
    if live.waiting(now) && live.window_allows(window_open) {
        execute_job(backend, &dir, live, now, &current)?;
    }
    let (_, queue) = read_queue(app_data)?;
    current()?;
    let job = queue.jobs.get(&job.id).ok_or("原排期记录已变化，请核对回执")?;
    zhifa_view(backend, Some(&queue), project, job.progress())
}

fn is_unconfirmed_pre_download_review(job: &Job) -> bool {
    job.phase == Phase::Review
        && job.approval.confirmed != Some(true)
        && job.approval.dispatch_fingerprint.is_none()
}

#[cfg(test)]
fn request_immediate_dispatch(
    queue: &mut Queue,
    project: &str,
    now: i64,
    selected: impl Fn(&Job) -> bool,
) -> ((usize, usize), bool) {
    let ((dispatches, recoveries, _), changed) =
        request_immediate_dispatch_detailed(queue, project, now, false, selected);
    ((dispatches, recoveries), changed)
}

fn request_immediate_dispatch_detailed(
    queue: &mut Queue,
    project: &str,
    now: i64,
    allow_future_pre_download_reset: bool,
    selected: impl Fn(&Job) -> bool,
) -> ((usize, usize, usize), bool) {
    let mut dispatches = 0;
    let mut closed = 0;
    for job in queue.jobs.values_mut() {
        if job.approval.project_id != project
            || job.approval.platform != "xiaohongshu"
            || !selected(job)
        {
            continue;
        }
        if is_unconfirmed_pre_download_review(job)
            && (job.due_at <= now || allow_future_pre_download_reset)
        {
            if is_obsolete_feishu_snapshot(&job.message) {
                job.set_phase(Phase::Cancelled, now);
                job.next_at = now;
                job.message = OBSOLETE_FEISHU_CLOSED_MESSAGE.into();
                closed += 1;
            } else {
                let due_now = job.due_at <= now;
                job.set_phase(Phase::PendingDownload, now);
                job.next_at = now;
                job.followup_failures = 0;
                job.recheck_failures = 0;
                job.manual_override = due_now;
                job.message = if due_now {
                    "已重新安排预下载与补发"
                } else {
                    "已重新安排预下载，到点按原时间发布"
                }
                .into();
                dispatches += 1;
            }
            continue;
        }
        let pending = job.phase == Phase::PendingDownload;
        if (job.phase == Phase::Queued || pending)
            && job.due_at <= now
            && (!job.manual_override || (pending && job.next_at > now))
        {
            job.manual_override = true;
            if pending {
                job.next_at = job.next_at.min(now);
            }
            dispatches += 1;
        }
    }
    if dispatches > 0 {
        queue.log(project, "info", format!("已重新安排 {dispatches} 条预下载或到期排期"));
    }
    let ((recoveries, rec_closed), changed) =
        request_recovery_detailed(queue, project, now, true, |job| {
            job.phase != Phase::Queued && selected(job)
        });
    let total_closed = closed + rec_closed;
    (
        (dispatches, recoveries, total_closed),
        changed || dispatches > 0 || closed > 0,
    )
}

fn request_recovery(
    queue: &mut Queue,
    project: &str,
    now: i64,
    manual_override: bool,
    selected: impl Fn(&Job) -> bool,
) -> (usize, bool) {
    let ((count, _), changed) =
        request_recovery_detailed(queue, project, now, manual_override, selected);
    (count, changed)
}

fn request_recovery_detailed(
    queue: &mut Queue,
    project: &str,
    now: i64,
    manual_override: bool,
    selected: impl Fn(&Job) -> bool,
) -> ((usize, usize), bool) {
    let mut count = 0;
    let mut closed = 0;
    for job in queue.jobs.values_mut() {
        if job.approval.project_id != project || job.approval.platform != "xiaohongshu"
            || matches!(job.phase, Phase::PendingDownload | Phase::Cancelled)
            || job.approval.confirmed != Some(true) || !selected(job)
        {
            continue;
        }
        if job.phase == Phase::Review && is_obsolete_feishu_snapshot(&job.message) {
            job.set_phase(Phase::Cancelled, now);
            job.message = OBSOLETE_FEISHU_CLOSED_MESSAGE.into();
            closed += 1;
            continue;
        }
        let eligible = job.phase == Phase::Review
            || (job.phase == Phase::Queued && job.next_at <= now)
            || (manual_override && job.phase == Phase::RetryQueued && !job.manual_override);
        if eligible && job.due_at <= now {
            job.set_phase(Phase::RetryQueued, now);
            job.next_at = now;
            job.followup_failures = 0;
            job.recheck_failures = 0;
            job.manual_override = manual_override;
            job.message = "已安排核对原发布任务".into();
            count += 1;
        }
    }
    if count > 0 { queue.log(project, "info", format!("已安排核对 {count} 条到期原排期")); }
    ((count, closed), closed > 0 || count > 0)
}

pub(in crate::backend) fn recover_records(backend: &Backend, project: &str, ids: &[String]) -> Result<Value, String> {
    if ids.is_empty() || ids.len() > 100 || ids.iter().any(|id| !super::valid_record_id(id)) {
        return Err("请选择 1 至 100 条原飞书记录".into());
    }
    policy::enabled(backend)?;
    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, msg)| msg)?;
    let count = edit_queue(&backend.engine.app_data, |queue| {
        super::verify_scope(backend, &anchor, project)?;
        let now = now_ms();
        for id in ids {
            zhifa_job(queue, project, Some((id.as_str(), Some("xiaohongshu"))), now, true)?;
        }
        Ok(request_recovery(queue, project, now, true, |job| ids.contains(&job.approval.record_id)))
    })?;
    if let Some(worker) = backend.publishing_scheduler.get() { worker.thread().unpark(); }
    Ok(json!({"projectId":project,"queuedForRecovery":count}))
}

fn zhifa_job<'a>(
    queue: &'a Queue,
    project: &str,
    target: Option<(&str, Option<&str>)>,
    now: i64,
    window_open: bool,
) -> Result<Option<&'a Job>, String> {
    let candidates = queue.jobs.values().filter(|job| job.approval.project_id == project);
    let Some((record, platform)) = target else {
        return Ok(candidates
            .filter(|job| job.due_at <= now && job.waiting(now) && job.window_allows(window_open))
            .min_by_key(|job| (job.due_at, job.next_at, job.id.as_str())));
    };
    let matches = candidates.filter(|job| {
        job.approval.record_id == record
            && platform.is_none_or(|platform| job.approval.platform == platform)
            && job.phase != Phase::Cancelled
    }).collect::<Vec<_>>();
    let first = matches.first().ok_or("本项目没有该记录已确认的发布排期")?;
    let mut actionable = matches.iter().copied()
        .filter(|job| job.phase != Phase::Completed || job.failed_completed());
    let current = actionable.next();
    if actionable.next().is_some()
        || matches.iter().any(|job| job.approval.platform != first.approval.platform)
    {
        return Err("该记录对应多条原排期，请核对发布平台与原任务".into());
    }
    let job = current.unwrap_or_else(|| matches.into_iter().max_by_key(|job| {
        (job.terminal_time(), &job.id)
    }).expect("matching jobs are nonempty"));
    if job.due_at > now && !is_unconfirmed_pre_download_review(job) {
        return Err("该记录尚未到发布时间".into());
    }
    if job.phase == Phase::Queued && job.waiting(now) && !job.window_allows(window_open) {
        return Err("当前不在配置的发布时段".into());
    }
    Ok(Some(job))
}

pub(in crate::backend::publishing) fn zhifa_status(backend: &Backend, project: &str) -> Result<Value, String> {
    if project.is_empty() {
        return zhifa_view(backend, None, project, Value::Null);
    }
    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let (_, queue) = read_queue(&backend.engine.app_data)?;
    super::verify_scope(backend, &anchor, project)?;
    zhifa_view(backend, Some(&queue), project, Value::Null)
}

fn zhifa_view(backend: &Backend, queue: Option<&Queue>, project: &str, progress: Value) -> Result<Value, String> {
    let settings = backend.workspace.publishing_schedule()?;
    Ok(zhifa_scheduler_view(worker_available(backend), queue, project, progress, &settings))
}

fn zhifa_scheduler_view(
    worker_running: bool,
    queue: Option<&Queue>,
    project: &str,
    progress: Value,
    settings: &Value,
) -> Value {
    let running = worker_running && settings["schedule"]["isMasterPublisher"] == true;
    let now = now_ms();
    let mut queued = queue.into_iter()
        .flat_map(|queue| queue.jobs.values())
        .filter(|job| job.approval.project_id == project
            && matches!(job.phase, Phase::PendingDownload | Phase::Queued | Phase::RetryQueued))
        .collect::<Vec<_>>();
    queued.sort_by(|left, right| (left.due_at, &left.id).cmp(&(right.due_at, &right.id)));
    let scheduled_tasks = queued.iter().map(|job| json!({
        "recordId": job.approval.record_id,
        "title": job.title,
        "account": job.account,
        "platform": job.approval.platform,
        "publishTime": job.due_at,
        "remainingMs": job.due_at.saturating_sub(now).max(0),
        "nextCheckAt": job.next_at,
        "triggerMode": if job.manual_override { "manual" } else { "auto" }
    })).collect::<Vec<_>>();
    let mut active_jobs = queue.into_iter()
        .flat_map(|queue| queue.jobs.values())
        .filter(|job| {
            job.approval.project_id == project
                && matches!(job.phase, Phase::Running | Phase::Following | Phase::Review)
                && !(job.phase == Phase::Review && is_obsolete_feishu_snapshot(&job.message))
        })
        .collect::<Vec<_>>();
    active_jobs.sort_by_key(|job| {
        let rank = match job.phase {
            Phase::Running => 0u8,
            Phase::Following => 1,
            Phase::Review => 2,
            _ => 3,
        };
        (rank, job.due_at)
    });
    let review_count = active_jobs.iter().filter(|job| job.phase == Phase::Review).count();
    let active_jobs_json = active_jobs.iter().map(|job| {
        let phase_name = match job.phase {
            Phase::Running => "running",
            Phase::Following => "following",
            Phase::Review => "review",
            _ => "other",
        };
        let next_check_at = match job.phase {
            Phase::Following => Some(job.next_at),
            _ => None,
        };
        json!({
            "id": job.id,
            "recordId": job.approval.record_id,
            "title": job.title,
            "account": job.account,
            "platform": job.approval.platform,
            "phase": phase_name,
            "message": job.message,
            "publishTime": job.due_at,
            "nextCheckAt": next_check_at,
            "triggerMode": if job.manual_override { "manual" } else { "auto" }
        })
    }).collect::<Vec<_>>();
    let recent_logs = queue.into_iter().flat_map(|queue| queue.logs.iter().rev())
        .filter(|entry| entry.project == project).take(25).collect::<Vec<_>>();
    let progress = if progress.is_null() {
        queue.into_iter().flat_map(|queue| queue.jobs.values())
            .filter(|job| job.approval.project_id == project)
            .find(|job| job.phase == Phase::Running)
            .or_else(|| queue.into_iter().flat_map(|queue| queue.jobs.values())
                .find(|job| job.approval.project_id == project && job.phase == Phase::Following))
            .map_or(Value::Null, Job::progress)
    } else { progress };
    json!({
        "running": running,
        "activePlatforms": if running { json!(AUTOMATIC_PLATFORMS) } else { json!([]) },
        "nextCheck": if running { policy::next_check(&settings["schedule"], now) } else { None },
        "scheduledCount": scheduled_tasks.len(),
        "scheduledTasks": scheduled_tasks,
        "activeJobs": active_jobs_json,
        "reviewCount": review_count,
        "recoveryRequired": [],
        "schedule": settings["schedule"],
        "scheduleRevision": settings["revision"],
        "recentLogs": recent_logs,
        "currentProgress": progress
    })
}

fn execute_job(
    backend: &Backend,
    dir: &Dir,
    job: &Job,
    now: i64,
    scope_is_current: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    scope_is_current()?;
    let app_data = &backend.engine.app_data;
    if job.phase == Phase::PendingDownload {
        return pre_download(backend, job, scope_is_current);
    }
    if job.phase == Phase::RetryQueued {
        return recover_job(backend, dir, job, scope_is_current);
    }
    if job.phase != Phase::Queued {
        return follow(backend, job, scope_is_current);
    }
    match discovery::changed(backend, job) {
        Ok(false) => {}
        Ok(true) => return defer_queued_recheck(app_data, job, RESCHEDULE_PENDING_MESSAGE, now),
        Err(error) if is_obsolete_feishu_snapshot(&error) => return transition(
            app_data, job, Phase::Cancelled, now, OBSOLETE_FEISHU_CLOSED_MESSAGE,
        ),
        Err(error) => return defer_queued_recheck(
            app_data, job, &format!("{RECHECK_FAILED_PREFIX}{error}"), now,
        ),
    }
    let reservation = if job.approval.platform == "xiaohongshu" {
        match cadence::reserve(app_data, dir, &job.account, now)? {
            cadence::Decision::Wait(until) => {
                return transition(app_data, job, Phase::Queued, until, "等待账号发布间隔");
            }
            cadence::Decision::Reserved(reservation) => Some(reservation),
        }
    } else {
        None
    };
    if let Err(error) = transition(app_data, job, Phase::Running, now, "正在执行原排期") {
        if let Some(reservation) = reservation {
            reservation.finish(app_data, dir, false, now_ms())?;
        }
        return Err(error);
    }
    let mut running = job.clone();
    running.phase = Phase::Running;
    let current =
        || {
            scope_is_current()?;
            if running.manual_override {
                policy::enabled(backend)?;
            } else {
                policy::open_now(backend)?;
            }
            if let Some(reservation) = &reservation {
                reservation.current(dir)?;
            }
            let (_, latest) = read_queue(app_data)?;
            if !latest.jobs.get(&running.id).is_some_and(|live| {
                live.phase == Phase::Running && live.approval == running.approval
            }) {
                return Err("原排期的批准或状态已变化".into());
            }
            Ok(())
        };
    let result = submit_scheduled(backend, job.approval.clone(), &current);
    // Feishu may change after the initial read, including while preparing the upload.
    // Do not put a submitted or uncertain attempt back into the dispatch queue.
    let verified_change = result.is_err() && discovery::changed(backend, &running) == Ok(true);
    let pre_submit_upload_failed = result
        .as_ref()
        .err()
        .is_some_and(|error| is_pre_submit_upload_failure(error));
    let may_have_sent = match &result {
        Ok(response) => response["receipt"]["state"] != "failed_confirmed",
        Err(_) => !verified_change && !pre_submit_upload_failed,
    };
    if let Some(reservation) = reservation {
        reservation.finish(app_data, dir, may_have_sent, now_ms())?;
    }
    match result {
        Ok(response) => handle_receipt(backend, &running, &response["receipt"], scope_is_current),
        Err(_) if verified_change => defer_queued_recheck(
            app_data, &running, RESCHEDULE_PENDING_MESSAGE, now_ms(),
        ),
        Err(error) if is_obsolete_feishu_snapshot(&error) => transition(
            app_data, &running, Phase::Cancelled, now_ms(), OBSOLETE_FEISHU_CLOSED_MESSAGE,
        ),
        Err(error) if pre_submit_upload_failed => {
            retry_pre_submit_upload(app_data, &running, Phase::Queued, &error, now_ms())
        }
        Err(error) => {
            if let Err(log_error) = schedule_log(app_data, &job.approval.project_id, "warn",
                format!("《{}》提交状态待核对：{error}", job.title))
            {
                eprintln!("排期日志暂无法保存：{log_error}");
            }
            transition(app_data, &running, Phase::Review, now_ms(), &error)
        }
    }
}

fn pre_download(
    backend: &Backend,
    job: &Job,
    scope_is_current: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let app_data = &backend.engine.app_data;
    let draft = &job.approval;
    let guard = || {
        scope_is_current()?;
        policy::enabled(backend)?;
        let (_, queue) = read_queue(app_data)?;
        if !queue.jobs.get(&job.id).is_some_and(|live| {
            live.phase == Phase::PendingDownload && &live.approval == draft
        }) {
            return Err("原排期已变化".into());
        }
        Ok(())
    };
    guard()?;
    // The worker lock covers preparation while the persisted phase remains PendingDownload.
    let prepared = conversation_download(backend, &draft.project_id, &draft.id, &guard)
        .and_then(|_| schedule_preview(
            backend, &draft.project_id, &draft.id, &draft.record_id, &draft.platform, false, &guard,
        ));
    guard()?;
    let now = now_ms();
    match prepared {
        Ok((_, approval)) => promote_pending_download(app_data, job, approval, now),
        Err(error) => record_pre_download_failure(app_data, job, &error, now),
    }
}

fn promote_pending_download(app_data: &Path, original: &Job, approval: Submit, now: i64) -> Result<(), String> {
    update_job(app_data, original, |job| {
        job.set_phase(Phase::Queued, now);
        job.approval = approval;
        job.next_at = job.due_at.max(now);
        job.followup_failures = 0;
        job.recheck_failures = 0;
        job.message = "素材已准备，等待发布".into();
    })
}

fn record_pre_download_failure(app_data: &Path, original: &Job, message: &str, now: i64) -> Result<(), String> {
    if is_obsolete_feishu_snapshot(message) || matches!(message,
        "飞书记录已不再待发布"
            | "飞书记录或数据表已变化，请重新扫描后核对"
            | "飞书原数据表已变化"
            | "准备任务已取消"
    ) {
        return transition(app_data, original, Phase::Cancelled, now, OBSOLETE_FEISHU_CLOSED_MESSAGE);
    }
    update_job(app_data, original, |job| {
        job.followup_failures = job.followup_failures.saturating_add(1);
        let delay_steps = job.followup_failures.saturating_sub(1).min(MAX_FOLLOWUP_FAILURES - 1);
        job.next_at = now + FOLLOWUP_MS * (1 << delay_steps);
        job.message = format!("预下载素材暂无法完成：{message}");
        if job.followup_failures >= MAX_FOLLOWUP_FAILURES {
            job.set_phase(Phase::Review, now);
        }
    })
}

fn recover_job(backend: &Backend, dir: &Dir, job: &Job, guard: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    use std::cell::{Cell, RefCell};
    let app = &backend.engine.app_data;
    transition(app, job, Phase::Running, now_ms(), "正在核对蚁小二原任务")?;
    let mut running = job.clone();
    running.phase = Phase::Running;
    let reservation = RefCell::new(None::<cadence::Reservation>);
    let delayed = Cell::new(None);
    let allow_outside_window = job.manual_override;
    let current = || {
        guard()?;
        policy::enabled(backend)?;
        if let Some(lease) = reservation.borrow().as_ref() {
            if !allow_outside_window {
                policy::open_now(backend)?;
            }
            lease.current(dir)?;
        }
        let (_, queue) = read_queue(app)?;
        if !queue.jobs.get(&job.id).is_some_and(|row| row.phase == Phase::Running && row.approval == job.approval) {
            return Err("原排期已变化".into());
        }
        Ok(())
    };
    let result = retry_original(backend, job.approval.clone(), &current, || {
        if !allow_outside_window {
            policy::open_now(backend)?;
        }
        match cadence::reserve(app, dir, &job.account, now_ms())? {
            cadence::Decision::Reserved(lease) => { reservation.replace(Some(lease)); Ok(()) }
            cadence::Decision::Wait(until) => { delayed.set(Some(until)); Err("等待账号发布间隔".into()) }
        }
    });
    let pre_submit_upload_failed = result
        .as_ref()
        .err()
        .is_some_and(|error| is_pre_submit_upload_failure(error));
    if let Some(lease) = reservation.into_inner() {
        let may_have_sent = match &result {
            Ok(reply) => reply["receipt"]["state"] != "failed_confirmed",
            Err(_) => !pre_submit_upload_failed,
        };
        lease.finish(app, dir, may_have_sent, now_ms())?;
    }
    if let Some(until) = delayed.get() {
        return transition(app, &running, Phase::RetryQueued, until, "等待账号发布间隔后核对原任务");
    }
    match result {
        Ok(reply) => handle_receipt(backend, &running, &reply["receipt"], guard),
        Err(error) if is_obsolete_feishu_snapshot(&error) => transition(
            app, &running, Phase::Cancelled, now_ms(), OBSOLETE_FEISHU_CLOSED_MESSAGE,
        ),
        Err(error) if pre_submit_upload_failed => {
            retry_pre_submit_upload(app, &running, Phase::RetryQueued, &error, now_ms())
        }
        Err(error) => transition(app, &running, Phase::Review, now_ms(), &error),
    }
}

fn handle_receipt(backend: &Backend, job: &Job, receipt: &Value, guard: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    let app = &backend.engine.app_data;
    match receipt["state"].as_str() {
        Some("accepted") => {
            let synced = scheduled_receipt(backend, &job.approval.project_id, &job.approval.id, &job.approval.record_id,
                &job.approval.platform, ReceiptAction::SyncFeishu, guard);
            let message = match synced {
                Ok(_) => "已受理，飞书已同步发布中，等待原任务结果".into(),
                Err(error) => format!("已受理，飞书发布中待同步：{error}"),
            };
            transition(app, job, Phase::Following, now_ms() + INITIAL_FOLLOWUP_MS, &message)
        }
        Some("published" | "failed_confirmed") => follow(backend, job, guard),
        _ => transition(app, job, Phase::Review, now_ms(), receipt["reason"].as_str().unwrap_or("蚁小二提交结果待核对")),
    }
}

fn next_job_with_budget<'a>(
    queue: &'a Queue,
    now: i64,
    window_open: bool,
    consecutive_followups: &mut u8,
) -> Option<&'a Job> {
    let job = next_job(
        queue,
        now,
        window_open,
        *consecutive_followups >= MAX_CONSECUTIVE_FOLLOWUPS,
    );
    *consecutive_followups = if job.is_some_and(|job| job.phase == Phase::Following) {
        consecutive_followups.saturating_add(1)
    } else {
        0
    };
    job
}

fn is_deferred_queued_recheck(job: &Job) -> bool {
    job.phase == Phase::Queued
        && (job.message == RESCHEDULE_PENDING_MESSAGE
            || job.message.starts_with(RECHECK_FAILED_PREFIX))
}

fn next_job(queue: &Queue, now: i64, window_open: bool, defer_following: bool) -> Option<&Job> {
    queue
        .jobs
        .values()
        .filter(|job| job.waiting(now) && job.window_allows(window_open))
        .min_by_key(|job| {
            let (rank, primary_time, phase_subrank, secondary_time) = match job.phase {
                Phase::Running => (0u8, job.next_at, 0u8, job.due_at),
                Phase::Following if defer_following => (6, job.next_at, 0, job.due_at),
                Phase::Following => (1, job.next_at, 0, job.due_at),
                Phase::Queued if is_deferred_queued_recheck(job) => (5, job.next_at, 0, job.due_at),
                Phase::Queued => (2, job.due_at, 0, job.next_at),
                Phase::RetryQueued => (2, job.due_at, 1, job.next_at),
                Phase::PendingDownload => (4, job.next_at, 0, job.due_at),
                _ => (u8::MAX, job.next_at, u8::MAX, job.due_at),
            };
            (rank, primary_time, phase_subrank, secondary_time, job.id.as_str())
        })
}

fn follow(
    backend: &Backend,
    job: &Job,
    scope_is_current: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let app_data = &backend.engine.app_data;
    scope_is_current()?;
    policy::enabled(backend)?;
    let check = |action| {
        scheduled_receipt(
            backend,
            &job.approval.project_id,
            &job.approval.id,
            &job.approval.record_id,
            &job.approval.platform,
            action,
            &|| {
                scope_is_current()?;
                policy::enabled(backend)
            },
        )
    };
    let outcome = check(ReceiptAction::Reconcile);
    scope_is_current()?;
    match outcome {
        Ok(reply) if reply["receiptState"] == "aborted" => {
            let reason = reply["reason"]
                .as_str()
                .unwrap_or("原发布尝试已在提交前中止");
            if is_obsolete_feishu_snapshot(reason) {
                transition(
                    app_data,
                    job,
                    Phase::Cancelled,
                    now_ms(),
                    OBSOLETE_FEISHU_CLOSED_MESSAGE,
                )
            } else {
                transition(app_data, job, Phase::Review, now_ms(), reason)
            }
        }
        Ok(reply) if reply["status"] == "pending" => transition(
            app_data,
            job,
            Phase::Following,
            now_ms() + PENDING_FOLLOWUP_MS,
            "原任务仍在处理",
        ),
        Ok(reply) if reply["recorded"] == true && matches!(reply["status"].as_str(), Some("published" | "failed")) => {
            let synced = check(ReceiptAction::SyncFeishu);
            match synced {
                Ok(synced) => complete_synced_job(
                    app_data,
                    job,
                    reply["status"] == "published",
                    reply["taskId"].as_str(),
                    || {
                    if synced["status"] != "published" || synced["synced"] != true
                        || synced["attemptId"] != reply["attemptId"]
                    {
                        return Err("飞书回写与本次发布成功回执不一致".into());
                    }
                    let project = &job.approval.project_id;
                    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, error)| error)?;
                    let guard = || {
                        scope_is_current()?;
                        policy::enabled(backend)?;
                        super::verify_scope(backend, &anchor, project)
                    };
                    guard()?;
                    clean_published_materials(&anchor.open_directory()?, &job.approval, guard)
                }),
                Err(error) => retry_followup(backend, job, &error),
            }
        }
        Ok(reply) if reply["taskId"].is_string() => {
            retry_followup(backend, job, "原渠道回执待核对")
        }
        Ok(_) => transition(app_data, job, Phase::Review, now_ms(), "原回执待核对"),
        Err(error) => retry_followup(backend, job, &error),
    }
}

fn complete_synced_job(
    app_data: &Path,
    job: &Job,
    published: bool,
    task_id: Option<&str>,
    clean: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let message = if published {
        if AUTOMATIC_PLATFORMS.contains(&job.approval.platform.as_str()) {
            if let Err(error) = clean() {
                let warning = format!("《{}》已发布，素材清理未完成：{error}", job.title);
                if let Err(error) = schedule_log(app_data, &job.approval.project_id, "warn", warning) {
                    eprintln!("排期日志暂无法保存：{error}");
                }
            }
        }
        "发布成功，飞书已同步"
    } else {
        FAILED_SYNCED_MESSAGE
    };
    transition_with_task_id(app_data, job, Phase::Completed, now_ms(), message, task_id)
}

fn retry_followup(backend: &Backend, original: &Job, message: &str) -> Result<(), String> {
    policy::enabled(backend)?;
    if is_obsolete_feishu_snapshot(message) {
        return transition(
            &backend.engine.app_data,
            original,
            Phase::Cancelled,
            now_ms(),
            OBSOLETE_FEISHU_CLOSED_MESSAGE,
        );
    }
    update_job(&backend.engine.app_data, original, |job| {
        job.followup_failures = job.followup_failures.saturating_add(1);
        job.message = message.to_owned();
        job.phase = if job.followup_failures <= MAX_FOLLOWUP_FAILURES {
            Phase::Following
        } else {
            Phase::Review
        };
        let delay_steps = job
            .followup_failures
            .saturating_sub(1)
            .min(MAX_FOLLOWUP_FAILURES - 1);
        job.next_at = now_ms() + FOLLOWUP_MS * (1 << delay_steps);
    })
}

fn retry_pre_submit_upload(
    app_data: &Path,
    original: &Job,
    return_phase: Phase,
    message: &str,
    now: i64,
) -> Result<(), String> {
    update_job(app_data, original, |job| {
        job.followup_failures = job.followup_failures.saturating_add(1);
        if job.followup_failures <= MAX_UPLOAD_RETRIES {
            let shift = job.followup_failures.saturating_sub(1).min(MAX_UPLOAD_RETRIES - 1);
            let delay = UPLOAD_RETRY_BASE_MS * (1i64 << shift);
            job.set_phase(return_phase, now);
            job.next_at = now + delay;
            job.message = format!(
                "素材上传网络波动，等待第 {} 次自动重传：{message}",
                job.followup_failures
            );
        } else {
            job.set_phase(Phase::Review, now);
            job.next_at = now;
            job.message = format!("素材连续重传 {MAX_UPLOAD_RETRIES} 次仍未完成：{message}");
        }
    })
}

fn defer_queued_recheck(
    app_data: &Path,
    original: &Job,
    message: &str,
    now: i64,
) -> Result<(), String> {
    update_job(app_data, original, |job| {
        job.recheck_failures = job.recheck_failures.saturating_add(1);
        let shift = job.recheck_failures.saturating_sub(1).min(3);
        let delay = FOLLOWUP_MS
            .saturating_mul(1i64 << shift)
            .min(MAX_RECHECK_BACKOFF_MS);
        job.set_phase(Phase::Queued, now);
        job.next_at = now + delay;
        job.message = message.into();
    })
}

fn transition(
    app_data: &Path,
    original: &Job,
    phase: Phase,
    next_at: i64,
    message: &str,
) -> Result<(), String> {
    transition_with_task_id(app_data, original, phase, next_at, message, None)
}

fn transition_with_task_id(
    app_data: &Path,
    original: &Job,
    phase: Phase,
    next_at: i64,
    message: &str,
    task_id: Option<&str>,
) -> Result<(), String> {
    update_job_with_task_id(app_data, original, task_id, |current| {
        current.set_phase(phase, now_ms());
        current.next_at = next_at;
        current.message = message.into();
        current.recheck_failures = 0;
        if phase != Phase::Running {
            current.followup_failures = 0;
        }
    })
}

fn update_job(
    app_data: &Path,
    original: &Job,
    update: impl FnOnce(&mut Job),
) -> Result<(), String> {
    update_job_with_task_id(app_data, original, None, update)
}

fn update_job_with_task_id(
    app_data: &Path,
    original: &Job,
    task_id: Option<&str>,
    update: impl FnOnce(&mut Job),
) -> Result<(), String> {
    edit_queue_preserving_with_audit(app_data, Some(&original.id), task_id, |queue| {
        let current = queue
            .jobs
            .get_mut(&original.id)
            .filter(|current| {
                current.phase == original.phase && current.approval == original.approval
            })
            .ok_or("排期已被更新")?;
        let before = (current.phase, current.message.clone());
        update(current);
        if before != (current.phase, current.message.clone()) {
            let level = if current.phase == Phase::Review || current.message.contains("失败")
                || current.message.contains("暂无法") { "warn" } else { "info" };
            let message = format!("《{}》{}", current.title, current.message);
            queue.log(&original.approval.project_id, level, message);
        }
        Ok(((), true))
    })
}

fn read_queue(app_data: &Path) -> Result<(Dir, Queue), String> {
    use crate::file_identity::{export_directory_is_current, identify};
    let dir =
        Dir::open_ambient_dir(app_data, ambient_authority()).map_err(|_| "排期目录不可读取")?;
    let identity = identify(
        &dir.try_clone()
            .map_err(|_| "排期目录无法核对")?
            .into_std_file(),
    )
    .map_err(|_| "排期目录无法核对")?;
    let queue: Queue = match optional_json(Some(&dir), QUEUE)? {
        Some(value) => serde_json::from_value(value).map_err(|_| "原排期记录已损坏")?,
        None => Queue {
            version: 1,
            jobs: BTreeMap::new(),
            logs: Vec::new(),
        },
    };
    if !export_directory_is_current(app_data, &identity)
        || queue.version != 1
        || queue
            .jobs
            .iter()
            .any(|(key, job)| key != &job.id || !super::is_thread_id(key))
    {
        return Err("排期目录或记录身份无法核对".into());
    }
    Ok((dir, queue))
}

fn edit_queue<T>(
    app_data: &Path,
    action: impl FnOnce(&mut Queue) -> Result<(T, bool), String>,
) -> Result<T, String> {
    edit_queue_preserving(app_data, None, action)
}

fn edit_queue_preserving<T>(
    app_data: &Path,
    preserve_id: Option<&str>,
    action: impl FnOnce(&mut Queue) -> Result<(T, bool), String>,
) -> Result<T, String> {
    edit_queue_preserving_with_audit(app_data, preserve_id, None, action)
}

fn edit_queue_preserving_with_audit<T>(
    app_data: &Path,
    preserve_id: Option<&str>,
    audit_task_id: Option<&str>,
    action: impl FnOnce(&mut Queue) -> Result<(T, bool), String>,
) -> Result<T, String> {
    use crate::backend::publishing::audit_log::{self, AuditEvent};
    let mut audits: Vec<AuditEvent> = Vec::new();
    let result = {
        let (dir, _) = read_queue(app_data)?;
        let _lease = lock(&dir, ".publishing-schedule-write.lock")?;
        let (_, mut queue) = read_queue(app_data)?;
        let before: std::collections::HashMap<String, (Phase, u8)> = queue
            .jobs
            .iter()
            .map(|(id, job)| (id.clone(), (job.phase, job.followup_failures)))
            .collect();
        let (result, changed) = action(&mut queue)?;
        if changed {
            for (id, job) in &queue.jobs {
                let (prev_phase, prev_failures) = before
                    .get(id)
                    .copied()
                    .map_or((None, 0), |(phase, failures)| (Some(phase), failures));
                if prev_phase == Some(job.phase) {
                    continue;
                }
                let outcome = match job.phase {
                    Phase::Completed if job.failed_completed() => "failed",
                    Phase::Completed => "succeeded",
                    Phase::Review => "review",
                    Phase::Cancelled => "cancelled",
                    _ => continue,
                };
                let task_id = if preserve_id == Some(id.as_str()) {
                    audit_task_id.map(str::to_owned)
                } else {
                    None
                };
                audits.push(AuditEvent {
                    action: if job.manual_override {
                        "publish_manual"
                    } else {
                        "publish_auto"
                    },
                    outcome,
                    project_id: job.approval.project_id.clone(),
                    platform: job.approval.platform.clone(),
                    account: job.account.clone(),
                    record_id: job.approval.record_id.clone(),
                    title: job.title.clone(),
                    scheduled_at: audit_log::format_beijing_ms(job.due_at),
                    media: None,
                    retries: prev_failures.max(job.followup_failures),
                    task_id,
                    error: if outcome == "succeeded" {
                        None
                    } else {
                        Some(job.message.clone())
                    },
                });
            }
            queue.prune_terminal(now_ms(), preserve_id);
            save(app_data, &dir, QUEUE, &queue)?;
        }
        result
    };
    for event in audits {
        audit_log::record(app_data, event);
    }
    Ok(result)
}

fn lock(dir: &Dir, name: &str) -> Result<File, String> {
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
    let file = dir
        .open_with(name, &options)
        .map_err(|_| "无法锁定发布排期")?
        .into_std();
    if !file.metadata().is_ok_and(|info| info.is_file())
        || !crate::file_identity::identify(&file).is_ok_and(|id| id.links == 1)
    {
        return Err("发布排期锁无效".into());
    }
    file.try_lock().map_err(|_| "正在处理原发布排期")?;
    Ok(file)
}

fn save(app_data: &Path, dir: &Dir, name: &str, state: &impl Serialize) -> Result<(), String> {
    let opened = dir
        .try_clone()
        .map_err(|_| "排期目录无法核对")?
        .into_std_file();
    let identity = crate::file_identity::identify(&opened).map_err(|_| "排期目录无法核对")?;
    if !crate::file_identity::export_directory_is_current(app_data, &identity) {
        return Err("排期目录已变化".into());
    }
    let data = serde_json::to_value(state).map_err(|_| "发布排期记录无法保存")?;
    write_json(&app_data.join(name), &data).map_err(|_| "发布排期记录无法保存")?;
    crate::file_identity::sync_directory(dir).map_err(|_| "发布排期记录无法同步")?;
    Ok(())
}

fn epoch_ms(time: OffsetDateTime) -> i64 {
    (time.unix_timestamp_nanos() / 1_000_000) as i64
}

fn now_ms() -> i64 {
    epoch_ms(OffsetDateTime::now_utc())
}

#[cfg(test)]
#[test]
fn zhifa_dispatch_selects_only_the_project_record_and_platform() {
    let now = 1_780_000_000_000;
    let this_project = Uuid::new_v4().to_string();
    let other_project = Uuid::new_v4().to_string();
    let job = |project: &str, record: &str, platform: &str, due, next, phase| Job {
        id: Uuid::new_v4().to_string(),
        approval: Submit {
            project_id: project.into(),
            id: Uuid::new_v4().to_string(),
            record_id: record.into(),
            platform: platform.into(),
            dispatch_fingerprint: Some("a".repeat(64)),
            confirmed: Some(true),
            approved_music: None,
        },
        account: "测试账号".into(),
        title: "隔离排期".into(),
        due_at: due,
        next_at: next,
        phase,
        message: String::new(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    };
    let mut queue = Queue {
        version: 1,
        logs: Vec::new(),
        jobs: [
            job(&other_project, "foreign", "xiaohongshu", now - 100, now - 100, Phase::Queued),
            job(&this_project, "same", "xiaohongshu", now - 30, now - 30, Phase::Queued),
            job(&this_project, "same", "douyin", now - 10, now - 10, Phase::Queued),
            job(&this_project, "future", "xiaohongshu", now + 1, now + 1, Phase::Queued),
            job(&this_project, "following", "xiaohongshu", now - 1, now + 1, Phase::Following),
            job(&this_project, "done", "xiaohongshu", now - 2, now - 2, Phase::Completed),
            job(&this_project, "cancelled", "xiaohongshu", now - 3, now - 3, Phase::Cancelled),
        ]
        .into_iter()
        .map(|job| (job.id.clone(), job))
        .collect(),
    };
    let select = |target, window_open| zhifa_job(&queue, &this_project, target, now, window_open);
    assert_eq!(
        next_job(&queue, now, true, false)
            .unwrap()
            .approval
            .record_id,
        "foreign"
    );
    let general = select(None, true).unwrap().unwrap();
    assert_eq!(general.approval.record_id, "same");
    assert_eq!(general.approval.platform, "xiaohongshu");
    let target = select(Some(("same", Some("douyin"))), true).unwrap().unwrap();
    assert_eq!(target.approval.project_id, this_project);
    assert_eq!(target.approval.platform, "douyin");
    assert!(select(Some(("same", None)), true).is_err());
    assert!(select(Some(("foreign", None)), true).is_err());
    assert!(select(Some(("future", None)), true).is_err());
    assert!(select(Some(("cancelled", None)), true).is_err());
    assert!(select(Some(("same", Some("douyin"))), false).is_err());
    let following = select(Some(("following", None)), false).unwrap().unwrap();
    assert!(!following.waiting(now));
    assert_eq!(following.progress()["stage"], "checking");
    let done = select(Some(("done", None)), true).unwrap().unwrap();
    assert!(!done.waiting(now));
    assert_eq!(done.progress()["stage"], "completed");
    let mut failed = done.clone();
    failed.id = Uuid::new_v4().to_string();
    failed.approval.record_id = "failed".into();
    failed.message = "发布失败，飞书已同步".into();
    queue.jobs.insert(failed.id.clone(), failed);
    assert_eq!(
        request_recovery(&mut queue, &this_project, now, false, |_| true),
        (1, true)
    );
    assert_eq!(
        request_recovery(&mut queue, &this_project, now, false, |_| true),
        (0, false)
    );
    // Manual override should also upgrade already-RetryQueued jobs so they can run outside the window.
    assert_eq!(
        request_recovery(&mut queue, &this_project, now, true, |_| true),
        (1, true)
    );
    assert_eq!(
        request_recovery(&mut queue, &this_project, now, true, |_| true),
        (0, false)
    );
    assert_eq!(
        next_job(&queue, now, false, false).unwrap().phase,
        Phase::RetryQueued
    );
    let recovered: Vec<_> = queue
        .jobs
        .values()
        .filter(|job| job.phase == Phase::RetryQueued)
        .map(|job| job.approval.record_id.as_str())
        .collect();
    assert_eq!(recovered, ["same"]);
    let failed = zhifa_job(
        &queue,
        &this_project,
        Some(("failed", Some("xiaohongshu"))),
        now,
        true,
    )
    .unwrap()
    .unwrap();
    assert_eq!(failed.phase, Phase::Completed);
    assert_eq!(failed.message, FAILED_SYNCED_MESSAGE);
    assert_eq!(
        next_job(&queue, now + 80_000, true, false).unwrap().phase,
        Phase::Following
    );
}

#[cfg(test)]
#[test]
fn scheduled_queue_reopens_without_resubmitting_a_running_job() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let now = 1_780_000_000_000;
    let approval = Submit {
        project_id: Uuid::new_v4().to_string(),
        id: Uuid::new_v4().to_string(),
        record_id: "record-a".into(),
        platform: "xiaohongshu".into(),
        dispatch_fingerprint: Some("a".repeat(64)),
        confirmed: Some(true),
        approved_music: None,
    };
    let job = Job {
        id: Uuid::new_v4().to_string(),
        approval,
        account: "原账号".into(),
        title: "排期".into(),
        due_at: now,
        next_at: now,
        phase: Phase::Queued,
        message: String::new(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    };
    let mut douyin = job.approval.clone();
    douyin.platform = "douyin".into();
    assert!(job.matches_original(&job.approval));
    assert!(!job.matches_original(&douyin));
    edit_queue(&path, |queue| {
        queue.jobs.insert(job.id.clone(), job.clone());
        Ok(((), true))
    })
    .unwrap();
    let (_, queued) = read_queue(&path).unwrap();
    assert!(next_job(&queued, now - 1, true, false).is_none());
    assert!(next_job(&queued, now, false, false).is_none());
    assert_eq!(
        next_job(&queued, now, true, false).unwrap().phase,
        Phase::Queued
    );
    assert_eq!(
        next_job(&queued, now + 80_000, true, false).unwrap().phase,
        Phase::Queued
    );
    transition(&path, &job, Phase::Running, now, "running").unwrap();
    assert!(transition(&path, &job, Phase::Queued, now, "stale").is_err());
    let (_, reopened) = read_queue(&path).unwrap();
    let recovering = next_job(&reopened, now, false, false).unwrap();
    assert_eq!(recovering.phase, Phase::Running);
    transition(
        &path,
        recovering,
        Phase::Following,
        now + FOLLOWUP_MS,
        "receipt pending",
    )
    .unwrap();
    let (_, following) = read_queue(&path).unwrap();
    assert!(next_job(&following, now, true, false).is_none());
    assert_eq!(
        next_job(&following, now + FOLLOWUP_MS, true, false)
            .unwrap()
            .phase,
        Phase::Following
    );
}

#[cfg(test)]
#[test]
fn feishu_reschedule_replaces_only_the_unsubmitted_original_and_persists_logs() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let due = 1_780_000_000_000;
    let original = Job {
        id: Uuid::new_v4().to_string(),
        approval: Submit {
            project_id: Uuid::new_v4().to_string(),
            id: Uuid::new_v4().to_string(),
            record_id: "original-record".into(),
            platform: "xiaohongshu".into(),
            dispatch_fingerprint: Some("a".repeat(64)),
            confirmed: Some(true),
            approved_music: None,
        },
        account: "已授权账号".into(),
        title: "原笔记".into(),
        due_at: due,
        next_at: due,
        phase: Phase::Queued,
        message: String::new(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    };
    edit_queue(&path, |queue| {
        store_job(
            queue,
            original.clone(),
            Some(Discovered {
                due,
                replaces: None,
                recover_original: false,
            }),
        )
    })
    .unwrap();
    let cooling_until = due + 30 * 60_000;
    transition(&path, &original, Phase::Queued, cooling_until, "等待账号发布间隔").unwrap();
    let mut duplicate = original.clone();
    duplicate.id = Uuid::new_v4().to_string();
    assert!(edit_queue(&path, |queue| store_job(
        queue,
        duplicate,
        Some(Discovered {
            due,
            replaces: None,
            recover_original: false
        })
    ))
    .is_err());
    let (_, cooling) = read_queue(&path).unwrap();
    assert_eq!(cooling.jobs.len(), 1);
    assert_eq!(cooling.jobs[&original.id].next_at, cooling_until);
    let mut replacement = original.clone();
    replacement.id = Uuid::new_v4().to_string();
    replacement.approval.id = Uuid::new_v4().to_string();
    replacement.approval.dispatch_fingerprint = Some("b".repeat(64));
    replacement.due_at += 3_600_000;
    replacement.next_at = replacement.due_at;
    let changed = || Discovered {
        due: replacement.due_at,
        replaces: Some(&original),
        recover_original: false,
    };
    edit_queue(&path, |queue| {
        store_job(queue, replacement.clone(), Some(changed()))
    })
    .unwrap();
    let (_, reopened) = read_queue(&path).unwrap();
    assert_eq!(reopened.jobs.len(), 1);
    assert!(next_job(&reopened, due, true, false).is_none());
    let current = next_job(&reopened, replacement.due_at, true, false).unwrap();
    assert_eq!(current.id, original.id);
    assert!(current.approval == replacement.approval);
    assert!(reopened.logs.last().unwrap().message.contains("飞书改期"));
    assert!(transition(&path, &original, Phase::Running, due, "旧排期").is_err());
    for phase in [Phase::RetryQueued, Phase::Running, Phase::Following, Phase::Completed, Phase::Review, Phase::Cancelled] {
        let mut blocked = original.clone();
        blocked.phase = phase;
        let mut queue = Queue { version: 1, jobs: BTreeMap::from([(blocked.id.clone(), blocked)]), logs: Vec::new() };
        assert!(store_job(&mut queue, replacement.clone(), Some(changed())).is_err());
        assert_eq!(queue.jobs[&original.id].phase, phase);
    }
}

#[cfg(test)]
fn scheduler_fixture_job(now: i64) -> Job {
    Job {
        id: Uuid::new_v4().to_string(),
        approval: Submit {
            project_id: Uuid::new_v4().to_string(),
            id: Uuid::new_v4().to_string(),
            record_id: "rec-example".into(),
            platform: "xiaohongshu".into(),
            dispatch_fingerprint: Some("a".repeat(64)),
            confirmed: Some(true),
            approved_music: None,
        },
        account: "原账号".into(),
        title: "原笔记".into(),
        due_at: now - 60_000,
        next_at: now,
        phase: Phase::Queued,
        message: String::new(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    }
}

#[cfg(test)]
fn pending_download_fixture(now: i64, due: i64) -> Job {
    let fixture = scheduler_fixture_job(now);
    let mut draft = fixture.approval;
    draft.dispatch_fingerprint = None;
    draft.confirmed = None;
    Job::pending_download(draft, due, fixture.account, fixture.title)
}

#[cfg(test)]
#[test]
fn pending_download_is_visible_waits_for_lead_time_and_can_be_cancelled() {
    let now = now_ms();
    let due = now + PRE_DOWNLOAD_LEAD_MS + 4_200;
    let job = pending_download_fixture(now, due);
    let project = &job.approval.project_id;
    let mut queue = Queue {
        version: 1,
        jobs: BTreeMap::from([(job.id.clone(), job.clone())]),
        logs: Vec::new(),
    };
    assert_eq!(job.view()["phase"], "pending_download");
    assert_eq!(job.next_at, due - PRE_DOWNLOAD_LEAD_MS);
    assert!(!job.waiting(now));
    assert!(job.waiting(job.next_at));
    assert_eq!(compute_sleep_secs(&queue, now), 5);
    assert_eq!(job.progress()["stage"], "queued");
    assert_eq!(job.progress()["active"], false);
    let view = zhifa_scheduler_view(false, Some(&queue), project, Value::Null, &json!({}));
    assert_eq!(view["scheduledCount"], 1);
    assert_eq!(view["scheduledTasks"][0]["publishTime"], due);
    assert_eq!(request_recovery(&mut queue, project, due, true, |_| true), (0, false));
    assert_eq!(request_immediate_dispatch(&mut queue, project, now, |_| true), ((0, 0), false));
    let (view, changed) = cancel_job(&mut queue, project, &job.id, |approval| {
        assert!(approval == &job.approval);
        Ok(true)
    }).unwrap();
    assert!(changed);
    assert_eq!(view["phase"], "cancelled");
    assert!(queue.jobs[&job.id].revision_cancelled);
    assert!(queue.jobs[&job.id].finished_at.is_some());
}

#[cfg(test)]
#[test]
fn worker_prioritizes_receipts_before_submissions_and_pre_downloads() {
    let now = now_ms();
    let pending = pending_download_fixture(now, now + PRE_DOWNLOAD_LEAD_MS);
    let mut queue = Queue {
        version: 1,
        jobs: BTreeMap::from([(pending.id.clone(), pending.clone())]),
        logs: Vec::new(),
    };
    let order = [Phase::Running, Phase::Following, Phase::Queued, Phase::RetryQueued];
    for (index, phase) in order.into_iter().enumerate() {
        let mut job = scheduler_fixture_job(now);
        job.phase = phase;
        job.next_at = now - index as i64;
        queue.jobs.insert(job.id.clone(), job);
    }
    assert_eq!(
        next_job(&queue, now, false, false).unwrap().phase,
        Phase::Running
    );
    assert_eq!(
        next_job(&queue, now, true, true).unwrap().phase,
        Phase::Running
    );
    for phase in order {
        let selected = next_job(&queue, now, true, false).unwrap();
        assert_eq!(selected.phase, phase);
        let id = selected.id.clone();
        queue.jobs.remove(&id);
    }
    assert_eq!(next_job(&queue, now, false, false).unwrap().id, pending.id);
    assert!(pending.window_allows(false));
}

#[cfg(test)]
#[test]
fn worker_yields_to_ready_submissions_and_downloads_with_a_continuous_receipt_backlog() {
    let now = now_ms();
    let mut queue = Queue {
        version: 1,
        jobs: BTreeMap::new(),
        logs: Vec::new(),
    };
    for _ in 0..31 {
        let mut following = scheduler_fixture_job(now);
        following.phase = Phase::Following;
        queue.jobs.insert(following.id.clone(), following);
    }
    let queued = scheduler_fixture_job(now);
    let pending = pending_download_fixture(now, now + PRE_DOWNLOAD_LEAD_MS);
    for job in [&queued, &pending] {
        queue.jobs.insert(job.id.clone(), job.clone());
    }

    let mut streak = 0;
    let mut selections = Vec::new();
    for step in 0..12 {
        let at = now + step * PENDING_FOLLOWUP_MS;
        let job = next_job_with_budget(&queue, at, true, &mut streak)
            .unwrap()
            .clone();
        selections.push(job.phase);
        if job.phase == Phase::Following {
            queue.jobs.get_mut(&job.id).unwrap().next_at = at + PENDING_FOLLOWUP_MS;
        } else {
            queue.jobs.remove(&job.id);
            assert_eq!(streak, 0);
        }
    }
    assert_eq!(selections[3], Phase::Queued);
    assert_eq!(selections[7], Phase::PendingDownload);
    assert_eq!(queue.jobs.len(), 31);
    assert!(next_job_with_budget(&queue, now - 1, true, &mut streak).is_none());
    assert_eq!(streak, 0);
}

#[cfg(test)]
#[test]
fn pre_download_retries_and_settles_without_a_running_attempt() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let now = now_ms();
    let original = pending_download_fixture(now, now + 100);
    let mut obsolete = pending_download_fixture(now, now + 200);
    obsolete.approval.record_id = "record-obsolete".into();
    edit_queue(&path, |queue| {
        for job in [&original, &obsolete] {
            queue.jobs.insert(job.id.clone(), job.clone());
        }
        Ok(((), true))
    }).unwrap();
    for failure in 1..=MAX_FOLLOWUP_FAILURES {
        let attempt_at = now + i64::from(failure) * FOLLOWUP_MS;
        record_pre_download_failure(&path, &original, "模拟下载网络失败", attempt_at).unwrap();
        let (_, queue) = read_queue(&path).unwrap();
        let waiting = &queue.jobs[&original.id];
        assert_eq!(waiting.followup_failures, failure);
        assert_eq!(waiting.next_at, attempt_at + FOLLOWUP_MS * (1 << (failure - 1)));
        assert_eq!(waiting.phase, if failure == MAX_FOLLOWUP_FAILURES {
            Phase::Review
        } else {
            Phase::PendingDownload
        });
    }
    record_pre_download_failure(&path, &obsolete, "飞书记录已不再待发布", now).unwrap();
    let (_, mut queue) = read_queue(&path).unwrap();
    assert_eq!(queue.jobs[&obsolete.id].phase, Phase::Cancelled);
    assert_eq!(queue.jobs[&obsolete.id].message, OBSOLETE_FEISHU_CLOSED_MESSAGE);
    assert_eq!(
        request_recovery(&mut queue, &original.approval.project_id, now + FOLLOWUP_MS, true, |_| true),
        (0, false)
    );
}

#[cfg(test)]
#[test]
fn overdue_pre_download_upgrades_draft_and_preserves_manual_dispatch() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let now = now_ms();
    let mut draft = pending_download_fixture(now, now - 10_000);
    draft.next_at = now + FOLLOWUP_MS;
    draft.followup_failures = 1;
    let project = &draft.approval.project_id;
    edit_queue(&path, |queue| {
        queue.jobs.insert(draft.id.clone(), draft.clone());
        Ok(((), true))
    }).unwrap();
    let selected = edit_queue(&path, |queue| Ok(request_immediate_dispatch(queue, project, now, |_| true))).unwrap();
    assert_eq!(selected, (1, 0));
    let (_, queue) = read_queue(&path).unwrap();
    let waiting = next_job(&queue, now, false, false).unwrap();
    assert_eq!(waiting.phase, Phase::PendingDownload);
    assert_eq!(waiting.next_at, now);
    let mut approved = draft.approval.clone();
    approved.dispatch_fingerprint = Some("b".repeat(64));
    approved.confirmed = Some(true);
    promote_pending_download(&path, &draft, approved.clone(), now).unwrap();
    let (_, queue) = read_queue(&path).unwrap();
    let ready = next_job(&queue, now, false, false).unwrap();
    assert_eq!(ready.phase, Phase::Queued);
    assert_eq!(ready.next_at, now);
    assert_eq!(ready.followup_failures, 0);
    assert!(ready.manual_override);
    assert!(ready.approval == approved);
    assert!(promote_pending_download(&path, &draft, approved, now).is_err());
}

#[cfg(test)]
#[test]
fn only_synced_publication_cleans_materials_and_cleanup_failure_still_completes() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let now = now_ms();
    let mut failed = scheduler_fixture_job(now);
    failed.phase = Phase::Following;
    let mut published = scheduler_fixture_job(now);
    published.phase = Phase::Following;
    edit_queue(&path, |queue| {
        queue.jobs.insert(failed.id.clone(), failed.clone());
        queue.jobs.insert(published.id.clone(), published.clone());
        Ok(((), true))
    }).unwrap();
    complete_synced_job(&path, &failed, false, Some("task-fail-1"), || panic!("失败回执无需清理")).unwrap();
    complete_synced_job(&path, &published, true, Some("task-ok-1"), || Err("模拟清理失败".into())).unwrap();
    let (_, queue) = read_queue(&path).unwrap();
    assert_eq!(queue.jobs[&failed.id].phase, Phase::Completed);
    assert_eq!(queue.jobs[&failed.id].message, FAILED_SYNCED_MESSAGE);
    assert_eq!(queue.jobs[&published.id].phase, Phase::Completed);
    assert!(queue.logs.iter().any(|log| log.level == "warn" && log.message.contains("模拟清理失败")));
}

#[cfg(test)]
#[test]
fn immediate_xiaohongshu_dispatch_preserves_queued_round_outside_window() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let now = now_ms();
    let job = scheduler_fixture_job(now);
    let variant = |record: &str| {
        let mut other = job.clone();
        other.id = Uuid::new_v4().to_string();
        other.approval.record_id = record.into();
        other
    };
    let mut cooling = variant("cooling");
    cooling.next_at = now + 30 * 60_000;
    let mut future = variant("future");
    future.due_at = now + 60_000;
    future.next_at = future.due_at;
    let mut douyin = variant(&job.approval.record_id);
    douyin.approval.platform = "douyin".into();
    let foreign = scheduler_fixture_job(now);
    edit_queue(&path, |queue| {
        for other in [&cooling, &future, &douyin, &foreign] {
            queue.jobs.insert(other.id.clone(), other.clone());
        }
        store_job(
            queue,
            job.clone(),
            Some(Discovered {
                due: job.due_at,
                replaces: None,
                recover_original: false,
            }),
        )
    })
    .unwrap();

    let project = &job.approval.project_id;
    let target = Some((job.approval.record_id.as_str(), Some("xiaohongshu")));
    let (_, queue) = read_queue(&path).unwrap();
    assert!(next_job(&queue, now, false, false).is_none());
    assert!(zhifa_job(&queue, project, target, now, false).is_err());
    let picked = &zhifa_job(&queue, project, target, now, true).unwrap().unwrap().id;
    assert_eq!(
        edit_queue(&path, |queue| Ok(request_immediate_dispatch(queue, project, now, |job| &job.id == picked))).unwrap(),
        (1, 0)
    );
    let (_, queue) = read_queue(&path).unwrap();
    assert_eq!(
        next_job(&queue, now, false, false).unwrap().phase,
        Phase::Queued
    );
    for selection in [target, None] {
        let selected = zhifa_job(&queue, project, selection, now, false).unwrap().unwrap();
        assert_eq!(selected.id, job.id);
        assert_eq!(selected.phase, Phase::Queued);
        assert!(selected.manual_override);
        assert_eq!(selected.next_at, job.next_at);
    }
    assert!(!queue.jobs[&cooling.id].manual_override);

    assert_eq!(
        edit_queue(&path, |queue| Ok(request_immediate_dispatch(queue, project, now, |_| true))).unwrap(),
        (1, 0)
    );
    let (_, queue) = read_queue(&path).unwrap();
    assert!(queue.jobs[&cooling.id].manual_override);
    assert_eq!(queue.jobs[&cooling.id].next_at, cooling.next_at);
    assert!(!queue.jobs[&cooling.id].waiting(now));
    for untouched in [&future, &douyin, &foreign] {
        assert!(!queue.jobs[&untouched.id].manual_override);
    }
}

#[cfg(test)]
#[test]
fn scheduled_round_ignores_cancelled_history_and_retires_old_attention_jobs() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let now = now_ms();
    let new = scheduler_fixture_job(now);
    let previous = |phase, message: &str| {
        let mut old = new.clone();
        old.id = Uuid::new_v4().to_string();
        old.approval.id = Uuid::new_v4().to_string();
        old.set_phase(phase, now - 1);
        old.message = message.into();
        old
    };
    let review = previous(Phase::Review, "待核对");
    let failed = previous(Phase::Completed, FAILED_SYNCED_MESSAGE);
    let successful = previous(Phase::Completed, "发布成功，飞书已同步");
    let cancelled = previous(Phase::Cancelled, "已取消排期");
    let reviewed = previous(Phase::Cancelled, "已人工核对收口");
    edit_queue(&path, |queue| {
        for old in [&review, &failed, &successful, &cancelled, &reviewed] {
            queue.jobs.insert(old.id.clone(), old.clone());
        }
        Ok(((), true))
    })
    .unwrap();
    let discover = || {
        Some(Discovered {
            due: new.due_at,
            replaces: None,
            recover_original: false,
        })
    };
    let mut same_review = new.clone();
    same_review.approval.id = review.approval.id.clone();
    assert!(review.approval.dispatch_fingerprint.is_some());
    let existing = edit_queue(&path, |queue| store_job(queue, same_review, discover())).unwrap();
    assert_eq!(existing["id"], review.id);
    assert_eq!(existing["phase"], "review");
    assert!(!read_queue(&path).unwrap().1.jobs.contains_key(&new.id));
    for old in [&cancelled, &reviewed] {
        let mut same_revision = new.clone();
        same_revision.approval.id = old.approval.id.clone();
        assert!(edit_queue(&path, |queue| store_job(queue, same_revision, discover())).is_err());
    }
    edit_queue(&path, |queue| store_job(queue, new.clone(), discover())).unwrap();
    let (_, reopened) = read_queue(&path).unwrap();
    for old in [&review, &failed] {
        let closed = &reopened.jobs[&old.id];
        assert_eq!(closed.phase, Phase::Cancelled);
        assert_eq!(closed.message, SUPERSEDED_MESSAGE);
        assert!(closed.finished_at.is_some());
    }
    for old in [&cancelled, &reviewed, &successful] {
        assert_eq!(reopened.jobs[&old.id].phase, old.phase);
        assert_eq!(reopened.jobs[&old.id].message, old.message);
    }
    let selected = zhifa_job(&reopened, &new.approval.project_id,
        Some((&new.approval.record_id, Some("xiaohongshu"))), now, true).unwrap().unwrap();
    assert_eq!(selected.id, new.id);
    assert_eq!(selected.phase, Phase::Queued);
}

#[cfg(test)]
#[test]
fn queue_writes_prune_expired_and_excess_terminal_jobs_without_losing_processed_job_or_logs() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let (dir, mut queue) = read_queue(&path).unwrap();
    let now = now_ms();
    let active = scheduler_fixture_job(now - TERMINAL_RETENTION_MS * 2);
    let old_jobs = |phase, finished_at| {
        let mut job = active.clone();
        job.id = Uuid::new_v4().to_string();
        job.phase = phase;
        job.finished_at = finished_at;
        job
    };
    let expired = old_jobs(Phase::Completed, Some(now - TERMINAL_RETENTION_MS - 60_000));
    let expired_legacy = old_jobs(Phase::Cancelled, None);
    let manual_cancellation = |message: &str, finished_at, revision_cancelled| {
        let mut job = old_jobs(Phase::Cancelled, finished_at);
        job.message = message.into();
        job.revision_cancelled = revision_cancelled;
        job
    };
    let expired_manual = manual_cancellation("已取消排期", None, false);
    let recent_manual = manual_cancellation(
        "已人工核对收口",
        Some(now - TERMINAL_RETENTION_MS / 2),
        false,
    );
    let expired_new_manual =
        manual_cancellation("已取消排期", Some(now - TERMINAL_RETENTION_MS - 1), true);
    let recent_new_manual = manual_cancellation(
        "已人工核对收口",
        Some(now - TERMINAL_RETENTION_MS / 2 - 1),
        true,
    );
    let protected = old_jobs(Phase::Cancelled, Some(now - TERMINAL_RETENTION_MS - 60_000));
    let review = old_jobs(Phase::Review, None);
    let oldest_recent = old_jobs(Phase::Completed, Some(now - TERMINAL_RETENTION_MS / 2));
    let recent_legacy = {
        let mut job = old_jobs(Phase::Completed, None);
        job.next_at = now;
        job
    };
    for job in [
        &active,
        &expired,
        &expired_legacy,
        &protected,
        &review,
        &oldest_recent,
        &recent_legacy,
        &expired_manual,
        &recent_manual,
        &expired_new_manual,
        &recent_new_manual,
    ] {
        queue.jobs.insert(job.id.clone(), job.clone());
    }
    for index in 0..MAX_TERMINAL_JOBS - 2 {
        let job = old_jobs(Phase::Completed, Some(now - index as i64));
        queue.jobs.insert(job.id.clone(), job);
    }
    queue.log(&active.approval.project_id, "info", "历史日志".into());
    save(&path, &dir, QUEUE, &queue).unwrap();
    edit_queue_preserving(&path, Some(&protected.id), |_| Ok(((), true))).unwrap();
    let (_, trimmed) = read_queue(&path).unwrap();
    assert_eq!(
        trimmed
            .jobs
            .values()
            .filter(|job| job.prunable_terminal())
            .count(),
        MAX_TERMINAL_JOBS
    );
    for retained in [
        &active,
        &review,
        &protected,
        &recent_legacy,
        &expired_manual,
        &recent_manual,
    ] {
        assert!(trimmed.jobs.contains_key(&retained.id));
    }
    for removed in [
        &expired,
        &expired_legacy,
        &oldest_recent,
        &expired_new_manual,
        &recent_new_manual,
    ] {
        assert!(!trimmed.jobs.contains_key(&removed.id));
    }
    let legacy = &trimmed.jobs[&expired_manual.id];
    assert!(!legacy.revision_cancelled);
    assert!(legacy.cancelled_revision(&active.approval.id));
    assert!(serde_json::to_value(legacy)
        .unwrap()
        .get("revisionCancelled")
        .is_none());
    assert!(serde_json::to_value(&trimmed.jobs[&recent_legacy.id])
        .unwrap()
        .get("finishedAt")
        .is_none());
    assert_eq!(trimmed.logs.len(), 1);
    assert_eq!(trimmed.logs[0].message, "历史日志");
    transition(&path, &active, Phase::Completed, now, "发布成功，飞书已同步").unwrap();
    let (_, completed) = read_queue(&path).unwrap();
    assert!(completed.jobs[&active.id].finished_at.is_some_and(|at| at >= now));
    assert!(!completed.jobs.contains_key(&protected.id));
}

#[cfg(test)]
#[test]
fn deleted_feishu_record_closes_review_and_skips_recovery() {
    let now = 1_780_000_000_000;
    let project = Uuid::new_v4().to_string();
    let deleted = Job {
        id: Uuid::new_v4().to_string(),
        approval: Submit {
            project_id: project.clone(),
            id: Uuid::new_v4().to_string(),
            record_id: "deleted-record".into(),
            platform: "xiaohongshu".into(),
            dispatch_fingerprint: Some("c".repeat(64)),
            confirmed: Some(true),
            approved_music: None,
        },
        account: "示例账号".into(),
        title: "已删笔记".into(),
        due_at: now - 60_000,
        next_at: now - 60_000,
        phase: Phase::Review,
        message: "飞书原记录已删除或移出当前数据表，已跳过核对".into(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    };
    let mut rescheduled = deleted.clone();
    rescheduled.id = Uuid::new_v4().to_string();
    rescheduled.approval.record_id = "rescheduled-record".into();
    rescheduled.message = "飞书排期时间已调整，请重新扫描排期".into();
    let mut queue = Queue {
        version: 1,
        jobs: BTreeMap::from([
            (deleted.id.clone(), deleted.clone()),
            (rescheduled.id.clone(), rescheduled.clone()),
        ]),
        logs: Vec::new(),
    };
    let queued = request_recovery(&mut queue, &project, now, true, |_| true);
    assert_eq!(queued, (0, true), "已删或改期的旧飞书记录应收口，且不应再进入补发核对");
    assert_eq!(queue.jobs[&deleted.id].phase, Phase::Cancelled);
    assert_eq!(queue.jobs[&deleted.id].finished_at, Some(now));
    assert_eq!(queue.jobs[&deleted.id].message, OBSOLETE_FEISHU_CLOSED_MESSAGE);
    assert_eq!(queue.jobs[&rescheduled.id].phase, Phase::Cancelled);
    assert_eq!(queue.jobs[&rescheduled.id].message, OBSOLETE_FEISHU_CLOSED_MESSAGE);
}

#[cfg(test)]
#[test]
fn compute_sleep_secs_clamps_to_next_future_deadline() {
    let now = 1_780_000_000_000;
    let project = Uuid::new_v4().to_string();
    let make_job = |record: &str, next_at: i64, phase: Phase| Job {
        id: Uuid::new_v4().to_string(),
        approval: Submit {
            project_id: project.clone(),
            id: Uuid::new_v4().to_string(),
            record_id: record.into(),
            platform: "xiaohongshu".into(),
            dispatch_fingerprint: Some("d".repeat(64)),
            confirmed: Some(true),
            approved_music: None,
        },
        account: "测试账号".into(),
        title: "休眠测试".into(),
        due_at: now,
        next_at,
        phase,
        message: String::new(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    };

    let empty = Queue { version: 1, jobs: BTreeMap::new(), logs: Vec::new() };
    assert_eq!(compute_sleep_secs(&empty, now), 15);
    assert_eq!(INITIAL_FOLLOWUP_MS, 20_000);
    assert_eq!(PENDING_FOLLOWUP_MS, 30_000);
    assert_eq!(FOLLOWUP_MS, 60_000);

    // 4.2 秒后到点 -> 精准睡 5 秒
    let soon = make_job("soon", now + 4_200, Phase::Following);
    let far = make_job("far", now + 25_000, Phase::Queued);
    let past_blocked = make_job("past", now - 5_000, Phase::Queued);
    let q = Queue {
        version: 1,
        jobs: BTreeMap::from([
            (soon.id.clone(), soon),
            (far.id.clone(), far),
            (past_blocked.id.clone(), past_blocked),
        ]),
        logs: Vec::new(),
    };
    assert_eq!(compute_sleep_secs(&q, now), 5);

    // 只有 25 秒后的任务 -> 夹在 15 秒
    let far_only = make_job("far2", now + 25_000, Phase::Following);
    let q_far = Queue {
        version: 1,
        jobs: BTreeMap::from([(far_only.id.clone(), far_only)]),
        logs: Vec::new(),
    };
    assert_eq!(compute_sleep_secs(&q_far, now), 15);

    // 只有已过时被阻塞（如非发布时段）的任务 -> 回退 15 秒避免 1s 空转
    let blocked_only = make_job("blocked", now - 1_000, Phase::Queued);
    let q_blocked = Queue {
        version: 1,
        jobs: BTreeMap::from([(blocked_only.id.clone(), blocked_only)]),
        logs: Vec::new(),
    };
    assert_eq!(compute_sleep_secs(&q_blocked, now), 15);
}

#[cfg(test)]
#[test]
fn pre_submit_upload_failure_auto_retries_three_times_then_reviews() {
    assert!(is_pre_submit_upload_failure("素材上传未完成"));
    assert!(is_pre_submit_upload_failure("蚁小二图片上传中断（连接错误 28），尚未提交发布任务"));
    assert!(!is_pre_submit_upload_failure("蚁小二提交结果待核对（HTTP 403，业务错误码 403）"));
    assert!(!is_pre_submit_upload_failure("原回执待核对"));

    let temp = tempfile::tempdir().unwrap();
    let app_data = dunce::canonicalize(temp.path()).unwrap();
    let project = Uuid::new_v4().to_string();
    let job_id = Uuid::new_v4().to_string();
    let approval = Submit {
        project_id: project.clone(),
        id: Uuid::new_v4().to_string(),
        record_id: "recUploadRetry".into(),
        platform: "xiaohongshu".into(),
        dispatch_fingerprint: Some("a".repeat(64)),
        confirmed: Some(true),
        approved_music: None,
    };
    let initial = Job {
        id: job_id.clone(),
        approval: approval.clone(),
        account: "测试账号".into(),
        title: "上传重传单测".into(),
        due_at: 1_780_000_000_000,
        next_at: 1_780_000_000_000,
        phase: Phase::Queued,
        message: "等待发布".into(),
        followup_failures: 0,
        recheck_failures: 0,
        manual_override: false,
        revision_cancelled: false,
        finished_at: None,
    };
    edit_queue(&app_data, |queue| {
        queue.jobs.insert(job_id.clone(), initial);
        Ok(((), true))
    })
    .unwrap();

    for expected_attempt in 1..=3u8 {
        let live = read_queue(&app_data).unwrap().1.jobs.remove(&job_id).unwrap();
        assert_eq!(live.phase, Phase::Queued);
        transition(&app_data, &live, Phase::Running, 1_780_000_100_000, "正在执行原排期").unwrap();
        let running = read_queue(&app_data).unwrap().1.jobs.remove(&job_id).unwrap();
        assert_eq!(running.followup_failures, expected_attempt - 1);
        let now = 1_780_000_200_000;
        retry_pre_submit_upload(&app_data, &running, Phase::Queued, "素材上传未完成", now).unwrap();
        let after = read_queue(&app_data).unwrap().1.jobs.remove(&job_id).unwrap();
        assert_eq!(after.phase, Phase::Queued);
        assert_eq!(after.followup_failures, expected_attempt);
        assert_eq!(after.next_at, now + UPLOAD_RETRY_BASE_MS * (1i64 << (expected_attempt - 1)));
    }

    // 第 4 次失败才落入 Review 交人工核对
    let live = read_queue(&app_data).unwrap().1.jobs.remove(&job_id).unwrap();
    transition(&app_data, &live, Phase::Running, 1_780_000_300_000, "正在执行原排期").unwrap();
    let running = read_queue(&app_data).unwrap().1.jobs.remove(&job_id).unwrap();
    retry_pre_submit_upload(&app_data, &running, Phase::Queued, "素材上传未完成", 1_780_000_400_000).unwrap();
    let final_job = read_queue(&app_data).unwrap().1.jobs.remove(&job_id).unwrap();
    assert_eq!(final_job.phase, Phase::Review);
    assert!(final_job.message.contains("连续重传 3 次仍未完成"));
}

#[cfg(test)]
#[test]
fn deferred_queued_rechecks_yield_to_retry_queued_and_back_off_exponentially() {
    assert!(is_obsolete_feishu_snapshot("飞书原数据表已变化"));

    let temp = tempfile::tempdir().unwrap();
    let app_data = dunce::canonicalize(temp.path()).unwrap();
    let now = 1_797_475_000_000i64;
    let mut queue = Queue {
        version: 1,
        jobs: BTreeMap::new(),
        logs: Vec::new(),
    };

    // 22 条因改期或瞬时核对失败留在 Queued 的旧排期，due_at/next_at 均更早
    for idx in 0..22 {
        let mut stale = scheduler_fixture_job(now);
        stale.approval.record_id = format!("rec-stale-{idx}");
        stale.due_at = now - 86_400_000 + idx * 1_000;
        stale.next_at = now - 60_000 + idx * 1_000;
        stale.phase = Phase::Queued;
        stale.message = if idx % 2 == 0 {
            RESCHEDULE_PENDING_MESSAGE.into()
        } else {
            format!("{RECHECK_FAILED_PREFIX}飞书临时超时")
        };
        queue.jobs.insert(stale.id.clone(), stale);
    }

    let mut ready_queued = scheduler_fixture_job(now);
    ready_queued.approval.record_id = "rec-ready-queued".into();
    ready_queued.due_at = now;
    ready_queued.next_at = now;
    ready_queued.phase = Phase::Queued;
    ready_queued.message = "素材已准备，等待发布".into();

    let mut retry = scheduler_fixture_job(now);
    retry.approval.record_id = "rec-retry".into();
    retry.due_at = now;
    retry.next_at = now;
    retry.phase = Phase::RetryQueued;
    retry.message = "已安排核对原发布任务".into();

    let pending = pending_download_fixture(now, now + PRE_DOWNLOAD_LEAD_MS);
    for job in [&ready_queued, &retry, &pending] {
        queue.jobs.insert(job.id.clone(), job.clone());
    }

    // 调度优先级：正常 Queued -> RetryQueued -> PendingDownload -> 退避重检态 Queued，绝不饿死 RetryQueued
    assert_eq!(
        next_job(&queue, now, true, false).unwrap().id,
        ready_queued.id
    );
    queue.jobs.remove(&ready_queued.id);
    assert_eq!(next_job(&queue, now, true, false).unwrap().id, retry.id);
    queue.jobs.remove(&retry.id);
    assert_eq!(next_job(&queue, now, true, false).unwrap().id, pending.id);
    queue.jobs.remove(&pending.id);
    assert!(is_deferred_queued_recheck(
        next_job(&queue, now, true, false).unwrap()
    ));

    // defer_queued_recheck 指数退避：60s -> 120s -> 240s -> 300s 封顶，不误转 Review
    let tracked = scheduler_fixture_job(now);
    let tracked_id = tracked.id.clone();
    edit_queue(&app_data, |q| {
        q.jobs.insert(tracked_id.clone(), tracked);
        Ok(((), true))
    })
    .unwrap();

    for (attempt, expected_delay) in [(1u8, 60_000i64), (2, 120_000), (3, 240_000), (4, 300_000), (5, 300_000)] {
        let current = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
        let tick_at = now + i64::from(attempt) * 10_000;
        defer_queued_recheck(&app_data, &current, RESCHEDULE_PENDING_MESSAGE, tick_at).unwrap();
        let updated = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
        assert_eq!(updated.phase, Phase::Queued);
        assert_eq!(updated.recheck_failures, attempt);
        assert_eq!(updated.followup_failures, 0);
        assert_eq!(updated.next_at, tick_at + expected_delay);
        assert!(is_deferred_queued_recheck(&updated));
    }

    // 经历 5 次退避重检后恢复发布，首次及前 3 次上传失败仍须享有完整 3 次自动重传，不提前落入 Review
    for upload_attempt in 1..=MAX_UPLOAD_RETRIES {
        let current = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
        transition(&app_data, &current, Phase::Running, now + 900_000, "正在执行原排期").unwrap();
        let running = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
        assert_eq!(running.recheck_failures, 0);
        assert_eq!(running.followup_failures, upload_attempt - 1);
        retry_pre_submit_upload(&app_data, &running, Phase::Queued, "素材上传未完成", now + 910_000).unwrap();
        let after = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
        assert_eq!(after.phase, Phase::Queued);
        assert_eq!(after.followup_failures, upload_attempt);
        assert!(!is_deferred_queued_recheck(&after));
    }
    let current = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
    transition(&app_data, &current, Phase::Running, now + 950_000, "正在执行原排期").unwrap();
    let running = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
    retry_pre_submit_upload(&app_data, &running, Phase::Queued, "素材上传未完成", now + 960_000).unwrap();
    let reviewed = read_queue(&app_data).unwrap().1.jobs.remove(&tracked_id).unwrap();
    assert_eq!(reviewed.phase, Phase::Review);
    assert!(reviewed.message.contains("连续重传 3 次仍未完成"));
}

#[cfg(test)]
#[test]
fn douyin_music_approval_is_required_for_images_but_not_for_videos() {
    assert!(requires_douyin_music_approval(
        "douyin",
        &json!({"imageCount": 3, "approvedMusic": {"type": "silent"}})
    ));
    assert!(!requires_douyin_music_approval(
        "douyin",
        &json!({"imageCount": 0, "videoCount": 1, "approvedMusic": null})
    ));
    assert!(!requires_douyin_music_approval(
        "xiaohongshu",
        &json!({"imageCount": 3, "approvedMusic": null})
    ));
    assert!(!requires_douyin_music_approval(
        "xiaohongshu",
        &json!({"imageCount": 0, "videoCount": 1, "approvedMusic": null})
    ));
}

#[cfg(test)]
#[test]
fn overdue_jobs_take_priority_over_newer_due_jobs_and_emit_audit_on_terminal_transitions() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = dunce::canonicalize(temp.path()).unwrap();
    let now = 1_797_830_400_000i64; // 2026-12-21T13:20:00+08:00

    let mut overdue_retry = scheduler_fixture_job(now);
    overdue_retry.approval.record_id = "rec-overdue-retry".into();
    overdue_retry.due_at = now - 3_600_000; // 1 小时前已过期
    overdue_retry.next_at = now - 1_000; // 冷却刚结束，next_at 比新任务晚
    overdue_retry.phase = Phase::RetryQueued;
    overdue_retry.manual_override = true;

    let project_id = overdue_retry.approval.project_id.clone();

    let mut fresh_queued = scheduler_fixture_job(now);
    fresh_queued.approval.project_id = project_id.clone();
    fresh_queued.approval.record_id = "rec-fresh-queued".into();
    fresh_queued.due_at = now - 10_000; // 刚到点
    fresh_queued.next_at = now - 10_000;
    fresh_queued.phase = Phase::Queued;

    let mut review_job = scheduler_fixture_job(now);
    review_job.approval.project_id = project_id.clone();
    review_job.approval.record_id = "rec-review".into();
    review_job.phase = Phase::Review;
    review_job.next_at = now + 120_000; // 遗留的未来 next_at

    let mut following_job = scheduler_fixture_job(now);
    following_job.approval.project_id = project_id;
    following_job.approval.record_id = "rec-following".into();
    following_job.phase = Phase::Following;
    following_job.next_at = now + 60_000;

    let mut queue = Queue {
        version: 1,
        jobs: BTreeMap::from([
            (overdue_retry.id.clone(), overdue_retry.clone()),
            (fresh_queued.id.clone(), fresh_queued.clone()),
            (review_job.id.clone(), review_job.clone()),
            (following_job.id.clone(), following_job.clone()),
        ]),
        logs: Vec::new(),
    };

    // 1. 过期 RetryQueued 必须优先于刚到点的 Queued
    let picked = next_job(&queue, now, true, false).unwrap();
    assert_eq!(picked.approval.record_id, "rec-overdue-retry");

    // 2. 视图中 Review 态 nextCheckAt 必须为 null，Following 保留 nextCheckAt，manual_override 返回 manual
    let view = zhifa_scheduler_view(
        true,
        Some(&queue),
        &overdue_retry.approval.project_id,
        Value::Null,
        &json!({}),
    );
    let active = view["activeJobs"].as_array().unwrap();
    let rev = active.iter().find(|item| item["recordId"] == "rec-review").unwrap();
    assert!(rev["nextCheckAt"].is_null());
    let fol = active.iter().find(|item| item["recordId"] == "rec-following").unwrap();
    assert_eq!(fol["nextCheckAt"], now + 60_000);
    let tasks = view["scheduledTasks"].as_array().unwrap();
    let overdue_view = tasks.iter().find(|item| item["recordId"] == "rec-overdue-retry").unwrap();
    assert_eq!(overdue_view["triggerMode"], "manual");
    assert_eq!(overdue_view["nextCheckAt"], now - 1_000);

    // 3. 终态跃迁（包含 3 次重传失败直接走 update_job 转 Review + complete_synced_job 透传 taskId）自动落盘审计 JSONL
    queue.jobs.clear();
    let mut upload_job = scheduler_fixture_job(now);
    upload_job.approval.record_id = "rec-upload-fail".into();
    upload_job.phase = Phase::Running;
    upload_job.followup_failures = MAX_UPLOAD_RETRIES;
    upload_job.manual_override = true;
    let upload_id = upload_job.id.clone();

    let mut done_job = scheduler_fixture_job(now);
    done_job.approval.record_id = "rec-done".into();
    done_job.phase = Phase::Following;
    done_job.followup_failures = 2;
    let done_id = done_job.id.clone();

    queue.jobs.insert(upload_id.clone(), upload_job.clone());
    queue.jobs.insert(done_id.clone(), done_job.clone());
    write_json(&app_data.join(QUEUE), &serde_json::to_value(&queue).unwrap()).unwrap();

    retry_pre_submit_upload(&app_data, &upload_job, Phase::Queued, "网络波动", now).unwrap();
    complete_synced_job(&app_data, &done_job, true, Some("yxe-task-9527"), || Ok(())).unwrap();

    let audit_dir = app_data.join("zhifa/audit-logs");
    let mut entries = std::fs::read_dir(&audit_dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().and_then(|s| s.to_str()) == Some("jsonl"))
        .collect::<Vec<_>>();
    assert_eq!(entries.len(), 1);
    let text = std::fs::read_to_string(entries.pop().unwrap()).unwrap();
    let rows: Vec<Value> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(rows.len(), 2);

    let review_row = rows.iter().find(|r| r["recordId"] == "rec-upload-fail").unwrap();
    assert_eq!(review_row["action"], "publish_manual");
    assert_eq!(review_row["outcome"], "review");
    assert_eq!(review_row["retries"], MAX_UPLOAD_RETRIES + 1);

    let ok_row = rows.iter().find(|r| r["recordId"] == "rec-done").unwrap();
    assert_eq!(ok_row["action"], "publish_auto");
    assert_eq!(ok_row["outcome"], "succeeded");
    assert_eq!(ok_row["retries"], 2);
    assert_eq!(ok_row["taskId"], "yxe-task-9527");
}

#[cfg(test)]
#[test]
fn pre_download_review_resets_to_pending_download_while_keeping_recovery_guard() {
    let now = 1_797_840_000_000i64;
    let mut overdue_frozen = pending_download_fixture(now, now - 600_000);
    overdue_frozen.approval.record_id = "rec-overdue-frozen".into();
    overdue_frozen.phase = Phase::Review;
    overdue_frozen.followup_failures = MAX_FOLLOWUP_FAILURES;
    overdue_frozen.message = "预下载素材暂无法完成：蚁小二账号已冻结，请解除冻结后重新安排发布".into();

    let project = overdue_frozen.approval.project_id.clone();

    let mut future_frozen = pending_download_fixture(now, now + 900_000);
    future_frozen.approval.project_id = project.clone();
    future_frozen.approval.record_id = "rec-future-frozen".into();
    future_frozen.phase = Phase::Review;
    future_frozen.followup_failures = MAX_FOLLOWUP_FAILURES;
    future_frozen.message = "预下载素材暂无法完成：蚁小二账号已冻结，请解除冻结后重新安排发布".into();

    let mut obsolete_draft = pending_download_fixture(now, now - 300_000);
    obsolete_draft.approval.project_id = project.clone();
    obsolete_draft.approval.record_id = "rec-obsolete-draft".into();
    obsolete_draft.phase = Phase::Review;
    obsolete_draft.message = "飞书原记录已不存在".into();

    let mut queue = Queue {
        version: 1,
        jobs: BTreeMap::from([
            (overdue_frozen.id.clone(), overdue_frozen.clone()),
            (future_frozen.id.clone(), future_frozen.clone()),
            (obsolete_draft.id.clone(), obsolete_draft.clone()),
        ]),
        logs: Vec::new(),
    };

    // 1. request_recovery 依然硬拦截所有未确认草稿（绝不进入 RetryQueued）
    assert_eq!(request_recovery(&mut queue, &project, now, true, |_| true), (0, false));

    // 2. zhifa_job 允许单条选中未到点的预下载失败 Review
    let picked_future = zhifa_job(
        &queue,
        &project,
        Some(("rec-future-frozen", Some("xiaohongshu"))),
        now,
        true,
    )
    .unwrap()
    .unwrap();
    assert_eq!(picked_future.id, future_frozen.id);

    // 3. 单条触发重置未来预下载失败 Review -> 回到 PendingDownload 且不置 manual_override（防止提前发帖）
    let ((d1, r1, c1), changed1) = request_immediate_dispatch_detailed(
        &mut queue,
        &project,
        now,
        true,
        |job| job.id == future_frozen.id,
    );
    assert_eq!(((d1, r1, c1), changed1), ((1, 0, 0), true));
    let f = &queue.jobs[&future_frozen.id];
    assert_eq!(f.phase, Phase::PendingDownload);
    assert_eq!(f.next_at, now);
    assert_eq!(f.followup_failures, 0);
    assert!(!f.manual_override);

    // 4. 全量/到期触发 -> 过期预下载 Review 重置回 PendingDownload（带 manual_override），过期飞书快照直接收口 Cancelled 并计 closed=1
    let ((d2, r2, c2), changed2) =
        request_immediate_dispatch_detailed(&mut queue, &project, now, false, |_| true);
    assert_eq!(((d2, r2, c2), changed2), ((1, 0, 1), true));
    let o = &queue.jobs[&overdue_frozen.id];
    assert_eq!(o.phase, Phase::PendingDownload);
    assert_eq!(o.next_at, now);
    assert_eq!(o.followup_failures, 0);
    assert!(o.manual_override);
    let obs = &queue.jobs[&obsolete_draft.id];
    assert_eq!(obs.phase, Phase::Cancelled);
    assert_eq!(obs.message, OBSOLETE_FEISHU_CLOSED_MESSAGE);
}
