use super::{
    body_json,
    receipts::{scheduled_receipt, ReceiptAction},
    respond,
    submission::{submit, Submit},
    ProjectAnchor,
};
use crate::{
    backend::{
        publishing::{feishu::read_settings_root, optional_json},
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
mod policy;

const QUEUE: &str = "publishing-scheduled-approvals.json";
const FOLLOWUP_MS: i64 = 60_000;
const MAX_FOLLOWUP_FAILURES: u8 = 3;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::backend) enum ScheduleAction {
    Queue,
    List,
    Cancel,
    Start,
    Stop,
    Dispatch,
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
    Queued,
    Running,
    Following,
    Completed,
    Review,
    Cancelled,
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
}

impl Job {
    fn matches_original(&self, approval: &Submit) -> bool {
        self.approval.project_id == approval.project_id
            && self.approval.id == approval.id
            && self.approval.record_id == approval.record_id
            && self.approval.platform == approval.platform
    }

    fn view(&self) -> Value {
        json!({"id":self.id,"preparationId":self.approval.id,"recordId":self.approval.record_id,
            "projectId":self.approval.project_id,"account":self.account,"title":self.title,"platform":self.approval.platform,
            "publishTimeMs":self.due_at,"nextCheckMs":self.next_at,"phase":self.phase,
            "message":self.message,"followupFailures":self.followup_failures})
    }

    fn waiting(&self, now: i64) -> bool {
        matches!(
            self.phase,
            Phase::Queued | Phase::Running | Phase::Following
        ) && self.next_at <= now
    }
}

#[derive(Deserialize, Serialize)]
struct Queue {
    version: u8,
    jobs: BTreeMap<String, Job>,
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    body: Incoming,
    action: ScheduleAction,
) -> Response<Body> {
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
    guard()?;
    let digest = approval
        .dispatch_fingerprint
        .as_deref()
        .filter(|value| super::hex_digest(value))
        .ok_or("请先生成原发布任务的确认摘要")?;
    if approval.confirmed != Some(true) {
        return Err("请明确确认此任务的自动发布排期".into());
    }
    if approval.platform == "douyin" && approval.approved_music.is_none() {
        return Err("请先核对抖音图文的配乐预览".into());
    }
    let mut preview = approval.clone();
    preview.confirmed = None;
    preview.dispatch_fingerprint = None;
    let checked = submit(backend, preview, false, &|| {
        guard()?;
        policy::enabled(backend)
    })?;
    if checked["dispatchFingerprint"] != digest {
        return Err("发布准备或账号已变化，请重新确认".into());
    }
    let due = checked["publishTime"]
        .as_str()
        .and_then(|raw| OffsetDateTime::parse(raw, &Rfc3339).ok())
        .map(epoch_ms)
        .ok_or("原任务缺少有效发布时间")?;
    if due <= now_ms() {
        return Err("自动排期需要未来的原发布时间".into());
    }
    let app_data = &backend.engine.app_data;
    edit_queue(app_data, |queue| {
        guard()?;
        policy::enabled(backend)?;
        if let Some(existing) = queue
            .jobs
            .values()
            .find(|job| job.matches_original(&approval) && job.phase != Phase::Cancelled)
        {
            if existing.approval.dispatch_fingerprint != approval.dispatch_fingerprint {
                return Err("该原任务已有排期，请检查现有记录".into());
            }
            return Ok((existing.view(), false));
        }
        let job = Job {
            id: Uuid::new_v4().to_string(),
            approval,
            account: checked["account"]
                .as_str()
                .ok_or("原发布账号不可读取")?
                .to_owned(),
            title: checked["title"]
                .as_str()
                .ok_or("原发布标题不可读取")?
                .to_owned(),
            due_at: due,
            next_at: due,
            phase: Phase::Queued,
            message: String::new(),
            followup_failures: 0,
        };
        let view = job.view();
        queue.jobs.insert(job.id.clone(), job);
        Ok((view, true))
    })
}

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
    edit_queue(app_data, |queue| {
        super::verify_scope(backend, &anchor, &input.project_id)?;
        let job = queue
            .jobs
            .get_mut(id)
            .filter(|job| job.approval.project_id == input.project_id)
            .ok_or("未找到本项目排期")?;
        if !matches!(job.phase, Phase::Queued | Phase::Cancelled) {
            return Err("任务已进入执行或核对，请查询原回执".into());
        }
        let changed = job.phase != Phase::Cancelled;
        if changed {
            job.phase = Phase::Cancelled;
            job.next_at = now_ms();
            job.message = "已取消排期".into();
        }
        Ok((job.view(), changed))
    })
}

pub(in crate::backend) fn start(backend: &Arc<Backend>) -> std::io::Result<std::thread::JoinHandle<()>> {
    let app = Arc::downgrade(backend);
    std::thread::Builder::new()
        .name("publishing-scheduler".into())
        .spawn(move || {
            let mut previous_error = None;
            while let Some(backend) = app.upgrade() {
                if backend.closing.load(Ordering::Acquire) {
                    break;
                }
                if backend.engine.app_data.join(QUEUE).exists() {
                    let failure = tick(&backend).err();
                    if failure != previous_error {
                        if let Some(error) = &failure {
                            eprintln!("发布排期暂无法推进：{error}");
                        }
                        previous_error = failure;
                    }
                }
                drop(backend);
                std::thread::park_timeout(std::time::Duration::from_secs(15));
            }
        })
}

pub(in crate::backend::publishing) fn state(backend: &Backend) -> &'static str {
    if backend.closing.load(Ordering::Acquire)
        || backend.publishing_scheduler.get().is_none_or(|worker| worker.is_finished())
    {
        return "stopped";
    }
    match policy::active(backend) {
        Ok(true) => "running",
        Ok(false) => "disabled",
        Err(_) => "unknown",
    }
}

fn control_scheduler(backend: &Backend, action: ScheduleAction) -> Result<Value, String> {
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    if matches!(action, ScheduleAction::Start | ScheduleAction::Stop) {
        let enabled = action == ScheduleAction::Start;
        let app_data = &backend.engine.app_data;
        let (mut settings, _) = read_settings_root(app_data)?;
        if !settings.is_object() {
            settings = json!({});
        }
        let integrations = settings
            .as_object_mut()
            .unwrap()
            .entry("integrations")
            .or_insert_with(|| json!({}));
        if !integrations.is_object() {
            *integrations = json!({});
        }
        let zhifa = integrations
            .as_object_mut()
            .unwrap()
            .entry("zhifa")
            .or_insert_with(|| json!({}));
        if !zhifa.is_object() {
            *zhifa = json!({});
        }
        let schedule = zhifa
            .as_object_mut()
            .unwrap()
            .entry("schedule")
            .or_insert_with(|| json!({}));
        if !schedule.is_object() {
            *schedule = json!({});
        }
        schedule
            .as_object_mut()
            .unwrap()
            .insert("isMasterPublisher".into(), json!(enabled));
        write_json(&app_data.join("settings.json"), &settings)
            .map_err(|err| format!("保存发布调度设置失败：{err}"))?;
    }
    if matches!(action, ScheduleAction::Start | ScheduleAction::Dispatch) {
        if let Some(worker) = backend.publishing_scheduler.get() {
            worker.thread().unpark();
        }
        if action == ScheduleAction::Dispatch && backend.engine.app_data.join(QUEUE).exists() {
            let _ = tick(backend);
        }
    }
    let current = state(backend);
    Ok(json!({
        "ok": true,
        "schedulerState": current,
        "schedulerRunning": current == "running"
    }))
}

fn tick(backend: &Backend) -> Result<(), String> {
    let app_data = &backend.engine.app_data;
    let (dir, queue) = read_queue(app_data)?;
    let now = now_ms();
    if !queue.jobs.values().any(|job| job.waiting(now)) || !policy::active(backend)? {
        return Ok(());
    }
    let _worker = lock(&dir, ".publishing-schedule-worker.lock")?;
    let (_, queue) = read_queue(app_data)?;
    let job = next_job(&queue, now, policy::window(backend)?);
    let Some(job) = job else { return Ok(()) };
    if job.phase != Phase::Queued {
        return follow(backend, job);
    }
    let reservation = if job.approval.platform == "xiaohongshu" {
        match cadence::reserve(app_data, &dir, &job.account, now)? {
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
            reservation.finish(app_data, &dir, false, now_ms())?;
        }
        return Err(error);
    }
    let mut running = job.clone();
    running.phase = Phase::Running;
    let current =
        || {
            policy::open_now(backend)?;
            if let Some(reservation) = &reservation {
                reservation.current(&dir)?;
            }
            let (_, latest) = read_queue(app_data)?;
            if !latest.jobs.get(&running.id).is_some_and(|live| {
                live.phase == Phase::Running && live.approval == running.approval
            }) {
                return Err("原排期的批准或状态已变化".into());
            }
            Ok(())
        };
    let result = submit(backend, job.approval.clone(), true, &current);
    let may_have_sent = match &result {
        Ok(response) => response["receipt"]["state"] != "failed_confirmed",
        Err(_) => true,
    };
    if let Some(reservation) = reservation {
        reservation.finish(app_data, &dir, may_have_sent, now_ms())?;
    }
    match result {
        Ok(response) if response["receipt"]["state"] == "accepted" => transition(
            app_data,
            &running,
            Phase::Following,
            now_ms() + FOLLOWUP_MS,
            "已受理，等待原任务结果",
        ),
        Ok(_) => transition(
            app_data,
            &running,
            Phase::Review,
            now_ms(),
            "请核对原发布尝试",
        ),
        Err(_) => follow(backend, &running),
    }
}

fn next_job(queue: &Queue, now: i64, (window_open, periodic_check): (bool, bool)) -> Option<&Job> {
    queue
        .jobs
        .values()
        .filter(|job| job.waiting(now))
        .filter(|job| {
            // Start on time while the app is running. Recover overdue jobs at a configured check.
            job.phase != Phase::Queued
                || (window_open && (periodic_check || now.saturating_sub(job.next_at) < 60_000))
        })
        .min_by_key(|job| (job.next_at, job.due_at))
}

fn follow(backend: &Backend, job: &Job) -> Result<(), String> {
    let app_data = &backend.engine.app_data;
    policy::enabled(backend)?;
    let check = |action| {
        scheduled_receipt(
            backend,
            &job.approval.project_id,
            &job.approval.id,
            &job.approval.record_id,
            &job.approval.platform,
            action,
            &|| policy::enabled(backend),
        )
    };
    let outcome = check(ReceiptAction::Reconcile);
    match outcome {
        Ok(reply) if reply["status"] == "pending" => transition(
            app_data,
            job,
            Phase::Following,
            now_ms() + FOLLOWUP_MS,
            "原任务仍在处理",
        ),
        Ok(reply) if reply["recorded"] == true && reply["taskId"].is_string() => {
            let synced = check(ReceiptAction::SyncFeishu);
            match synced {
                Ok(_) => transition(
                    app_data,
                    job,
                    Phase::Completed,
                    now_ms(),
                    if reply["status"] == "published" {
                        "发布成功，飞书已同步"
                    } else {
                        "发布失败，飞书已同步"
                    },
                ),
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

fn retry_followup(backend: &Backend, original: &Job, message: &str) -> Result<(), String> {
    policy::enabled(backend)?;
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

fn transition(
    app_data: &Path,
    original: &Job,
    phase: Phase,
    next_at: i64,
    message: &str,
) -> Result<(), String> {
    update_job(app_data, original, |current| {
        current.phase = phase;
        current.next_at = next_at;
        current.message = message.into();
        current.followup_failures = 0;
    })
}

fn update_job(
    app_data: &Path,
    original: &Job,
    update: impl FnOnce(&mut Job),
) -> Result<(), String> {
    edit_queue(app_data, |queue| {
        let current = queue
            .jobs
            .get_mut(&original.id)
            .filter(|current| {
                current.phase == original.phase && current.approval == original.approval
            })
            .ok_or("排期已被更新")?;
        update(current);
        Ok(((), true))
    })
}

fn read_queue(app_data: &Path) -> Result<(Dir, Queue), String> {
    use crate::{backend::rongjing::export_directory_is_current, file_identity::identify};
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
    let (dir, _) = read_queue(app_data)?;
    let _lease = lock(&dir, ".publishing-schedule-write.lock")?;
    let (_, mut queue) = read_queue(app_data)?;
    let (result, changed) = action(&mut queue)?;
    if changed {
        save(app_data, &dir, QUEUE, &queue)?;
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
    if !crate::backend::rongjing::export_directory_is_current(app_data, &identity) {
        return Err("排期目录已变化".into());
    }
    let data = serde_json::to_value(state).map_err(|_| "发布排期记录无法保存")?;
    write_json(&app_data.join(name), &data).map_err(|_| "发布排期记录无法保存")?;
    #[cfg(unix)]
    opened.sync_all().map_err(|_| "发布排期记录无法同步")?;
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
    assert!(next_job(&queued, now - 1, (true, true)).is_none());
    assert!(next_job(&queued, now, (false, false)).is_none());
    assert_eq!(
        next_job(&queued, now, (true, false)).unwrap().phase,
        Phase::Queued
    );
    assert!(next_job(&queued, now + 60_000, (true, false)).is_none());
    assert_eq!(
        next_job(&queued, now + 60_000, (true, true)).unwrap().phase,
        Phase::Queued
    );
    transition(&path, &job, Phase::Running, now, "running").unwrap();
    assert!(transition(&path, &job, Phase::Queued, now, "stale").is_err());
    let (_, reopened) = read_queue(&path).unwrap();
    let recovering = next_job(&reopened, now, (false, false)).unwrap();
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
    assert!(next_job(&following, now, (true, false)).is_none());
    assert_eq!(
        next_job(&following, now + FOLLOWUP_MS, (true, false))
            .unwrap()
            .phase,
        Phase::Following
    );
}
