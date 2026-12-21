use super::super::{
    feishu, materials::conversation_download, now, plan_file, platform, prepare,
    submission::{schedule_preview, Submit}, Create, Facts, Key, Plan, ProjectAnchor, Store,
};
use super::{
    edit_queue, enqueue_checked, epoch_ms, now_ms, policy, read_queue, schedule_log, store_job,
    Backend, Discovered, Job, Ordering, Phase, Queue, AUTOMATIC_PLATFORMS,
    OBSOLETE_FEISHU_CLOSED_MESSAGE, PRE_DOWNLOAD_LEAD_MS,
};
use crate::backend::publishing::schedule_scan::{scan_for_preparation, Stored};
use cap_std::fs::Dir;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::Weak, thread, time::Duration};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use uuid::Uuid;

// The previous publisher queued notes up to one day ahead.
pub(super) const SCHEDULE_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;

pub(super) fn start(app: Weak<Backend>) -> std::io::Result<()> {
    thread::Builder::new()
        .name("publishing-feishu-discovery".into())
        .spawn(move || {
            let mut last_scan_minute = None;
            let mut retry_scan = false;
            let mut previous_error = None;
            while let Some(backend) = app.upgrade() {
                if backend.closing.load(Ordering::Acquire) {
                    break;
                }
                let minute = now_ms() / 60_000;
                let result = policy::window(&backend).and_then(|(open, check)| {
                    if !open {
                        last_scan_minute = None;
                        retry_scan = false;
                        return Ok(());
                    }
                    let scheduled =
                        last_scan_minute != Some(minute) && (check || last_scan_minute.is_none());
                    if !scheduled && !retry_scan {
                        return Ok(());
                    }
                    last_scan_minute = Some(minute);
                    let result = discover(&backend);
                    retry_scan = scheduled && result.is_err();
                    result
                });
                let failure = result.err();
                if failure != previous_error {
                    if let Some(error) = &failure {
                        eprintln!("飞书排期暂无法入队：{error}");
                    }
                    previous_error = failure;
                }
                drop(backend);
                thread::park_timeout(Duration::from_secs(15));
            }
        })
        .map(drop)
}

fn discover(backend: &Backend) -> Result<(), String> {
    let Some(project) = backend
        .workspace
        .registered_business_id("publishing")
        .map_err(|_| "发布工作区归属无法核对")?
    else {
        return Ok(());
    };
    let mut errors = Vec::new();
    let mut scanned = 0usize;
    for platform_name in AUTOMATIC_PLATFORMS {
        policy::enabled(backend)?;
        let parsed = platform(platform_name)?;
        match feishu::platform_configured(backend, parsed) {
            Ok(false) => continue,
            Ok(true) => {}
            Err(error) => {
                errors.push(format!("{platform_name}：{error}"));
                continue;
            }
        }
        scanned += 1;
        let result = scan_for_preparation(backend, &project, vec![platform_name.into()]).and_then(|scan| {
            let prepared = prepare_schedules(backend, &scan, None);
            if platform_name == "xiaohongshu" {
                close_missing_pending_downloads(backend, &scan)?;
            }
            prepared
        });
        if let Err(error) = result {
            errors.push(format!("{platform_name}：{error}"));
        }
    }
    if errors.is_empty() {
        if scanned == 0 {
            return Ok(());
        }
        schedule_log(
            &backend.engine.app_data,
            &project,
            "info",
            "飞书排期扫描完成".into(),
        )
    } else {
        let error = errors.join("；");
        schedule_log(
            &backend.engine.app_data,
            &project,
            "warn",
            format!("飞书排期暂无法入队：{error}"),
        )?;
        Err(error)
    }
}

pub(super) fn discover_overdue(backend: &Backend, project: &str, record: Option<&str>) -> Result<(), String> {
    let scan = scan_for_preparation(backend, project, vec!["xiaohongshu".into()])?;
    prepare_schedules(backend, &scan, Some(record))
}

fn prepare_schedules(backend: &Backend, scan: &Stored, overdue: Option<Option<&str>>) -> Result<(), String> {
    let project = &scan.project;
    let scan_id = scan.snapshot["scanId"]
        .as_str()
        .ok_or("排期扫描编号不可读取")?;
    let rows = scan.snapshot["rows"]
        .as_array()
        .ok_or("排期扫描结果不可读取")?;
    let (_, queue) = read_queue(&backend.engine.app_data)?;
    let scope = ProjectAnchor::open(backend, project).map_err(|(_, error)| error)?;
    let directory = scope.open_directory()?;
    let guard = || {
        if overdue.is_some() {
            policy::enabled(backend)?;
        } else {
            policy::open_now(backend)?;
        }
        if backend
            .workspace
            .registered_business_id("publishing")
            .map_err(|_| "发布工作区归属无法核对")?
            .as_ref()
            != Some(project)
        {
            return Err("登记的发布工作区已变化".into());
        }
        super::super::verify_scope(backend, &scope, project)
    };
    let mut errors = Vec::new();
    for row in rows {
        guard()?;
        let now = now_ms();
        let Some((record, due)) = candidate(row, now) else {
            continue;
        };
        if let Some(selected) = overdue {
            if row["status"] != "due" || selected.is_some_and(|id| id != record.record_id) {
                continue;
            }
        }
        let matching = queue.jobs.values().filter(|job| {
            job.approval.project_id == *project
                && job.approval.record_id == record.record_id
                && job.approval.platform == record.platform
        });
        let active = matching.clone().filter(|job| job.phase.active_slot()).collect::<Vec<_>>();
        let result = (|| {
            let scope_hash = row["scopeHash"].as_str().ok_or("飞书记录归属不可读取")?;
            let legacy_fingerprint = row["recordFingerprint"]
                .as_str()
                .ok_or("飞书记录版本不可读取")?;
            let fingerprint = row["coreFingerprint"].as_str().unwrap_or(legacy_fingerprint);
            let version = row["serverModifiedTime"].as_i64();
            let legacy_id = preparation_id(project, &record, scope_hash, legacy_fingerprint, None);
            let id = preparation_id(
                project,
                &record,
                scope_hash,
                fingerprint,
                version,
            );
            if matching.clone().any(|job| {
                job.cancelled_revision(&id)
                    || (job.cancelled_revision(&legacy_id)
                        && version.is_none_or(|version| version <= job.terminal_time()))
                    || job.reviews_revision(&id)
            }) {
                return Ok(());
            }
            let mut previous_account = None;
            let replaces = match active.as_slice() {
                [] => None,
                [job] if replaces_pending_revision(job, due, &id) => {
                    let store = Store::open(&directory, false)?.ok_or("原准备目录不存在")?;
                    let old = plan_file(&store.dir, project, &job.approval.id)?
                        .ok_or("原排期准备不存在")?;
                    let [entry] = old.rows.as_slice() else {
                        return Ok(());
                    };
                    if old.phase == super::super::Phase::Cancelled
                        || !is_automatic(&old)
                        || entry.key != record
                        || row["scopeHash"] != entry.scope_hash
                    {
                        return Ok(());
                    }
                    if job.phase == Phase::Queued {
                        if row["account"] != entry.account {
                            return Ok(());
                        }
                        previous_account = Some(entry.account_id.clone());
                    }
                    Some(*job)
                }
                _ => return Ok(()),
            };
            let existing = if let Some(store) = Store::open(&directory, false)? {
                if id != legacy_id
                    && plan_file(&store.dir, project, &legacy_id)?.is_some_and(|plan| {
                        plan.phase == super::super::Phase::Cancelled
                            && version.is_none_or(|version| {
                                plan.cancelled_at.as_deref().and_then(time_ms)
                                    .is_none_or(|cancelled_at| version <= cancelled_at)
                            })
                    })
                {
                    return Ok(());
                }
                plan_file(&store.dir, project, &id)?
            } else {
                None
            };
            if let Some(plan) = existing {
                if plan.phase == super::super::Phase::Cancelled {
                    return Ok(());
                }
                if !matches!(plan.rows.as_slice(), [entry] if entry.key == record
                    && row["scopeHash"] == entry.scope_hash
                    && entry.matches_fingerprint(row)
                    && entry.channel == "蚁小二"
                    && is_automatic(&plan))
                {
                    return Err("原排期准备与飞书记录不一致".into());
                }
            } else {
                prepare(
                    backend,
                    Create {
                        project_id: project.clone(),
                        request_id: id.clone(),
                        scan_id: scan_id.into(),
                        records: vec![record.clone()],
                    },
                    Some(scan.clone()),
                    true,
                    &guard,
                )?;
            }
            if let Some(original_account) = previous_account {
                let store = Store::open(&directory, false)?.ok_or("原准备目录不存在")?;
                let plan = plan_file(&store.dir, project, &id)?.ok_or("新排期准备不存在")?;
                if !matches!(plan.rows.as_slice(), [row] if row.account_id == original_account) {
                    return Err("改期后的账号绑定已变化，请重新确认".into());
                }
            }
            if should_delay_download(&record.platform, due, now, overdue.is_some()) {
                let draft = Submit {
                    project_id: project.clone(),
                    id,
                    record_id: record.record_id.clone(),
                    platform: record.platform.clone(),
                    dispatch_fingerprint: None,
                    confirmed: None,
                    approved_music: None,
                };
                let job = Job::pending_download(
                    draft,
                    due,
                    row["account"].as_str().ok_or("原发布账号不可读取")?.into(),
                    row["title"].as_str().ok_or("原发布标题不可读取")?.into(),
                );
                return edit_queue(&backend.engine.app_data, |queue| {
                    guard()?;
                    store_job(
                        queue,
                        job,
                        Some(Discovered {
                            due,
                            replaces,
                            recover_original: false,
                        }),
                    )
                })
                .map(|_| ());
            }
            conversation_download(backend, project, &id, &guard)?;
            let (_, approval) = schedule_preview(
                backend,
                project,
                &id,
                &record.record_id,
                &record.platform,
                false,
                &guard,
            )?;
            let recover_original =
                needs_original_lookup(&record.platform, due, now_ms(), replaces, || {
                    Facts::open(&backend.engine.app_data, &directory, project)?
                        .has_attempt_state(scope_hash)
                })?;
            enqueue_checked(
                backend,
                approval,
                Some(Discovered {
                    due,
                    replaces,
                    recover_original,
                }),
                &guard,
            )
            .map(|_| ())
        })();
        if let Err(error) = result {
            errors.push(format!("{}：{error}", record.record_id));
        }
    }
    super::close_obsolete_reviews(&backend.engine.app_data, project)?;
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

fn needs_original_lookup(
    platform: &str,
    due: i64,
    now: i64,
    replaces: Option<&Job>,
    has_attempt: impl FnOnce() -> Result<bool, String>,
) -> Result<bool, String> {
    Ok(platform == "xiaohongshu" && due <= now && replaces.is_none() && !has_attempt()?)
}

fn should_delay_download(platform: &str, due: i64, now: i64, overdue: bool) -> bool {
    platform == "xiaohongshu" && !overdue && due > now.saturating_add(PRE_DOWNLOAD_LEAD_MS)
}

fn replaces_pending_revision(job: &Job, due: i64, preparation_id: &str) -> bool {
    match job.phase {
        Phase::Queued => job.due_at != due,
        Phase::PendingDownload => job.due_at != due || job.approval.id != preparation_id,
        _ => false,
    }
}

fn close_missing_pending_downloads(backend: &Backend, scan: &Stored) -> Result<(), String> {
    let project = &scan.project;
    let scanned = scan.snapshot["rows"].as_array().ok_or("排期扫描结果不可读取")?
        .iter().map(|row| row["recordId"].as_str().ok_or("飞书记录缺少编号"))
        .collect::<Result<HashSet<_>, _>>()?;
    let app_data = &backend.engine.app_data;
    let (_, queue) = read_queue(app_data)?;
    let missing = queue.jobs.values().filter(|job| {
        job.approval.project_id == *project
            && job.approval.platform == "xiaohongshu"
            && job.phase == Phase::PendingDownload
            && !scanned.contains(job.approval.record_id.as_str())
    }).collect::<Vec<_>>();
    if missing.is_empty() {
        return Ok(());
    }
    let scope = ProjectAnchor::open(backend, project).map_err(|(_, error)| error)?;
    let directory = scope.open_directory()?;
    let store = Store::open(&directory, false)?.ok_or("原准备目录不存在")?;
    let guard = || -> Result<(), String> {
        policy::enabled(backend)?;
        super::super::verify_scope(backend, &scope, project)?;
        if backend.workspace.registered_business_id("publishing")
            .map_err(|_| "发布工作区归属无法核对")?.as_ref() != Some(project)
        {
            return Err("登记的发布工作区已变化".into());
        }
        if feishu::integration_state(backend)?.generation() != scan.generation {
            return Err("飞书连接已变化，请重新扫描".into());
        }
        store.current()
    };
    let mut pending = Vec::new();
    for job in missing {
        let Some(plan) = plan_file(&store.dir, project, &job.approval.id)? else {
            continue;
        };
        if let [row] = plan.rows.as_slice() {
            if is_automatic(&plan) && row.key.record_id == job.approval.record_id
                && row.key.platform == job.approval.platform
                && row.channel == "蚁小二"
            {
                pending.push((job, row.scope_hash.clone()));
            }
        }
    }
    let expired = verify_missing_pending(&pending, |ids| {
        guard()?;
        feishu::selected_records_allow_missing(backend, feishu::Platform::Xiaohongshu, ids)
    })?;
    if expired.is_empty() {
        return Ok(());
    }
    edit_queue(app_data, |queue| {
        guard()?;
        let count = cancel_expired_pending(queue, &expired, now_ms());
        if count > 0 {
            queue.log(project, "info", format!("已收口 {count} 条失效的素材预下载排期"));
        }
        Ok(((), count > 0))
    })
}

fn verify_missing_pending<'a>(
    pending: &[(&'a Job, String)],
    mut readback: impl FnMut(&[String]) -> Result<feishu::ScanSource, String>,
) -> Result<Vec<&'a Job>, String> {
    let mut expired = Vec::new();
    for batch in pending.chunks(100) {
        let ids = batch.iter().map(|(job, _)| job.approval.record_id.clone()).collect::<Vec<_>>();
        let source = readback(&ids)?;
        for (job, scope_hash) in batch {
            let id = &job.approval.record_id;
            let remote = source.records.iter().find(|row| row["recordId"] == *id);
            if remote.is_none_or(|row| row["xiaohongshuStatus"] != "待发布")
                || source.scope_hash(id)? != *scope_hash
            {
                expired.push(*job);
            }
        }
    }
    Ok(expired)
}

fn cancel_expired_pending(queue: &mut Queue, expired: &[&Job], now: i64) -> usize {
    let mut count = 0;
    for original in expired {
        if let Some(live) = queue.jobs.get_mut(&original.id).filter(|job| {
            job.phase == Phase::PendingDownload && job.approval == original.approval
        }) {
            live.set_phase(Phase::Cancelled, now);
            live.next_at = now;
            live.message = OBSOLETE_FEISHU_CLOSED_MESSAGE.into();
            count += 1;
        }
    }
    count
}

fn candidate(row: &Value, now: i64) -> Option<(Key, i64)> {
    let platform = row["platform"].as_str()?;
    if !matches!(row["status"].as_str(), Some("waiting" | "due"))
        || row["platformStatus"] != "待发布"
        || !matches!(row["contentType"].as_str(), Some("图文" | "视频"))
        || row["channel"] != "蚁小二"
    {
        return None;
    }
    let due = time_ms(row["publishTime"].as_str()?)?;
    if due <= 0
        || due > now.saturating_add(SCHEDULE_WINDOW_MS)
        || (platform != "xiaohongshu"
            && (platform != "douyin" || row["status"] != "waiting" || due <= now))
    {
        return None;
    }
    Some((
        Key {
            record_id: row["recordId"].as_str()?.into(),
            platform: platform.into(),
        },
        due,
    ))
}

fn time_ms(raw: &str) -> Option<i64> {
    OffsetDateTime::parse(raw, &Rfc3339).ok().map(epoch_ms)
}

pub(in crate::backend::publishing::schedule_scan::prepare) fn is_automatic(plan: &Plan) -> bool {
    let [row] = plan.rows.as_slice() else {
        return false;
    };
    let legacy = preparation_id(&plan.project_id, &row.key, &row.scope_hash, &row.fingerprint, None);
    legacy == plan.id
        || preparation_id(
            &plan.project_id,
            &row.key,
            &row.scope_hash,
            row.core_fingerprint.as_deref().unwrap_or(&row.fingerprint),
            row.server_modified_time,
        ) == plan.id
}

// Keep the cancelled revision in its preparation after the queue entry is pruned.
pub(super) fn cancel_automatic_revision(
    directory: &Dir,
    approval: &Submit,
    guard: impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    let Some(store) = Store::open(directory, false)? else {
        return Ok(false);
    };
    let _lock = store.lock_plan(&approval.id)?;
    let Some(mut plan) = plan_file(&store.dir, &approval.project_id, &approval.id)? else {
        return Ok(false);
    };
    if !is_automatic(&plan)
        || !matches!(plan.rows.as_slice(), [row] if row.key.record_id == approval.record_id
            && row.key.platform == approval.platform)
    {
        return Ok(false);
    }
    if plan.phase != super::super::Phase::Cancelled {
        plan.phase = super::super::Phase::Cancelled;
        plan.cancelled_at = Some(now()?);
        store.write(&plan, true, guard)?;
    }
    Ok(true)
}

pub(super) fn changed(backend: &Backend, job: &Job) -> Result<bool, String> {
    let approval = &job.approval;
    let scope = ProjectAnchor::open(backend, &approval.project_id).map_err(|(_, error)| error)?;
    let root = scope.open_directory()?;
    let store = Store::open(&root, false)?.ok_or("原排期准备目录不存在")?;
    let plan =
        plan_file(&store.dir, &approval.project_id, &approval.id)?.ok_or("原排期准备不存在")?;
    if !is_automatic(&plan) {
        return Ok(false);
    }
    let row = &plan.rows[0];
    if row.key.platform != approval.platform || row.key.record_id != approval.record_id {
        return Err("发布队列和原飞书记录不一致".into());
    }
    let source = feishu::selected_records(
        backend,
        platform(&approval.platform)?,
        std::slice::from_ref(&approval.record_id),
    )?;
    if source.scope_hash(&approval.record_id)? != row.scope_hash {
        return Err("飞书原数据表已变化".into());
    }
    let remote = source.records.first().ok_or("飞书原记录已不存在")?;
    if remote["recordId"] != approval.record_id {
        return Err("飞书回读的记录与原排期不一致".into());
    }
    let due = remote["publishTime"].as_str().and_then(time_ms).filter(|due| *due > 0);
    if due == Some(job.due_at) {
        return Ok(false);
    }
    // Every provider request is preceded by a durable attempt. An accepted, unknown or
    // in-flight attempt, or any unreadable ledger, cannot be cleared by a new Feishu date.
    let facts = Facts::open(&backend.engine.app_data, &root, &approval.project_id)?;
    let no_prior_fact = facts.record(&source, &approval.record_id, remote)?.is_none();
    classify_rescheduled_remote(
        &approval.platform,
        &row.account,
        remote,
        due,
        now_ms(),
        no_prior_fact,
    )
}

fn classify_rescheduled_remote(
    platform_key: &str,
    expected_account: &str,
    remote: &Value,
    due: Option<i64>,
    now: i64,
    no_prior_fact: bool,
) -> Result<bool, String> {
    if !no_prior_fact {
        return Ok(false);
    }
    let account_field = if platform_key == "xiaohongshu" {
        "xiaohongshuAccount"
    } else {
        "douyinAccount"
    };
    if remote
        .get(account_field)
        .and_then(Value::as_str)
        .is_some_and(|account| account != expected_account)
    {
        return Err("飞书发布账号已变更，请重新扫描排期".into());
    }
    let status = if platform_key == "xiaohongshu" {
        &remote["xiaohongshuStatus"]
    } else {
        &remote["douyinStatus"]
    };
    let inactive_status = status != "待发布"
        || (platform_key == "douyin" && remote["published"] == true);
    let outside_window = due.is_none_or(|due| {
        due > now.saturating_add(SCHEDULE_WINDOW_MS)
            || (platform_key == "douyin" && due <= now)
    });
    if inactive_status || outside_window {
        return Err("飞书排期时间已调整，请重新扫描排期".into());
    }
    Ok(true)
}

pub(in crate::backend::publishing::schedule_scan::prepare) fn preparation_id(
    project: &str,
    key: &Key,
    scope: &str,
    fingerprint: &str,
    server_modified_time: Option<i64>,
) -> String {
    let mut digest = Sha256::new();
    digest.update(b"feishu-scheduled-v1\0");
    for part in [project, &key.platform, &key.record_id, scope, fingerprint] {
        digest.update(part.as_bytes());
        digest.update(b"\0");
    }
    if let Some(version) = server_modified_time {
        digest.update(version.to_be_bytes());
    }
    let hash = digest.finalize();
    Uuid::from_bytes(hash[..16].try_into().expect("SHA-256 contains 32 bytes")).to_string()
}

#[cfg(test)]
#[test]
fn discovery_parses_approved_candidates_within_the_existing_scan_horizon() {
    use serde_json::json;
    let row = json!({"recordId":"recOne","platform":"xiaohongshu","publishTime":"2026-11-29T10:16:00+08:00",
        "status":"waiting","platformStatus":"待发布","contentType":"图文","channel":"蚁小二",
        "scopeHash":"scope","recordFingerprint":"first"});
    let due =
        epoch_ms(OffsetDateTime::parse(row["publishTime"].as_str().unwrap(), &Rfc3339).unwrap());
    let (key, parsed) = candidate(&row, due - 1).unwrap();
    assert_eq!(due, parsed);
    assert!(candidate(&row, due - SCHEDULE_WINDOW_MS).is_some());
    assert!(candidate(&row, due - SCHEDULE_WINDOW_MS - 1).is_none());
    let mut video_row = row.clone();
    video_row["contentType"] = json!("视频");
    assert_eq!(candidate(&video_row, due - 1).unwrap().1, due);
    for (field, value) in [
        ("status", json!("review")),
        ("platformStatus", json!("已发布")),
        ("contentType", json!("文章")),
        ("channel", json!("比特浏览器")),
        ("publishTime", Value::Null),
        ("publishTime", json!("无效日期")),
    ] {
        let mut changed = row.clone();
        changed[field] = value;
        assert!(candidate(&changed, due - 1).is_none());
    }
    let mut overdue = row.clone();
    overdue["status"] = json!("due");
    assert_eq!(candidate(&overdue, due + 1).unwrap().1, due);
    overdue["platform"] = json!("douyin");
    assert!(candidate(&overdue, due + 1).is_none());
    overdue["status"] = json!("waiting");
    assert!(candidate(&overdue, due).is_none());
    assert!(candidate(&overdue, due - 1).is_some());

    let legacy = preparation_id("project", &key, "scope", "first", None);
    let first = preparation_id("project", &key, "scope", "first", Some(1));
    assert_ne!(legacy, first);
    assert_ne!(first, preparation_id("project", &key, "scope", "first", Some(2)));
    assert_ne!(first, preparation_id("project", &key, "scope", "second", Some(1)));
    for (id, extra) in [
        (legacy, json!({})),
        (first, json!({"coreFingerprint":"first","serverModifiedTime":1})),
    ] {
        let mut entry = json!({"key":{"platform":"xiaohongshu","recordId":"recOne"},"title":"测试",
            "account":"测试账号","accountId":"a1","channel":"蚁小二","publishTime":row["publishTime"],
            "scopeHash":"scope","fingerprint":"first"});
        entry.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let plan: Plan = serde_json::from_value(json!({"version":1,"id":id,"projectId":"project",
            "scanId":"scan","createdAt":"2026-11-29T09:00:00Z","phase":"materials_ready",
            "cancelledAt":null,"rows":[entry]})).unwrap();
        assert!(is_automatic(&plan));
    }
}

#[cfg(test)]
#[test]
fn discovery_recovers_overdue_first_takeover_and_dispatches_a_new_round_directly() {
    use serde_json::json;
    use std::fs;

    let fixture = tempfile::tempdir().unwrap();
    let data = dunce::canonicalize(fixture.path()).unwrap();
    let project_dir = Dir::open_ambient_dir(&data, cap_std::ambient_authority()).unwrap();
    let now = now_ms();
    let first = super::scheduler_fixture_job(now);
    let mut reround = first.clone();
    reround.id = Uuid::new_v4().to_string();
    reround.approval.record_id = "rec-reround".into();
    let project = &first.approval.project_id;
    let source = feishu::ScanSource::fixture();
    let id = &reround.approval.record_id;
    let path = data
        .join("zhifa/publish-facts/publish-attempts")
        .join(source.scope_hash(id).unwrap());
    fs::create_dir_all(&path).unwrap();
    fs::write(
        path.join("state.json"),
        json!({
            "schema":1,"scope":source.publication_scope(id),"currentPermitId":"permit",
            "permits":{"permit":{"permitId":"permit","source":"initial","attemptId":"previous"}},
            "attempts":{"previous":{"attemptId":"previous","permitId":"permit","state":"published",
                "snapshot":{"observedVersion":100},"sync":{"state":"synced","expectedVersion":101}}}
        })
        .to_string(),
    )
    .unwrap();
    let facts = Facts::open(&data, &project_dir, project).unwrap();
    let mut queue = Queue {
        version: 1,
        jobs: Default::default(),
        logs: Vec::new(),
    };
    for (job, expected) in [(&first, Phase::RetryQueued), (&reround, Phase::Queued)] {
        let due = job.due_at;
        let record_id = &job.approval.record_id;
        let row = json!({
            "publishTime":OffsetDateTime::from_unix_timestamp(due / 1_000).unwrap().format(&Rfc3339).unwrap(),
            "xiaohongshuStatus":"待发布","xiaohongshuPublishChannel":"蚁小二","contentType":"图文",
            "serverModifiedTime":102
        });
        assert!(facts.record(&source, record_id, &row).unwrap().is_none());
        let scope = source.scope_hash(record_id).unwrap();
        let recover_original = needs_original_lookup("xiaohongshu", due, now, None, || {
            facts.has_attempt_state(&scope)
        })
        .unwrap();
        store_job(
            &mut queue,
            job.clone(),
            Some(Discovered {
                due,
                replaces: None,
                recover_original,
            }),
        )
        .unwrap();
        let live = &queue.jobs[&job.id];
        assert_eq!(live.phase, expected);
        assert!(!live.window_allows(false));
    }
    assert_eq!(
        super::request_immediate_dispatch(&mut queue, project, now, |job| job.id == first.id),
        ((0, 1), true)
    );
    let live = super::next_job(&queue, now, false, false).unwrap();
    assert_eq!(live.phase, Phase::RetryQueued);
    assert!(live.manual_override);
    assert_eq!(
        super::request_immediate_dispatch(&mut queue, project, now, |job| job.id == reround.id),
        ((1, 0), true)
    );
    assert_eq!(queue.jobs[&reround.id].phase, Phase::Queued);
    assert!(queue.jobs[&reround.id].manual_override);
    assert!(
        !needs_original_lookup("xiaohongshu", first.due_at, now, Some(&first), || {
            panic!("Replacing an existing schedule is not a first takeover")
        })
        .unwrap()
    );
}

#[cfg(test)]
#[test]
fn discovery_defers_xiaohongshu_download_and_replaces_pending_revision_in_the_same_slot() {
    let now = now_ms();
    let due = now + PRE_DOWNLOAD_LEAD_MS + 1;
    assert!(should_delay_download("xiaohongshu", due, now, false));
    assert!(!should_delay_download("xiaohongshu", due - 1, now, false));
    assert!(!should_delay_download("xiaohongshu", due, now, true));
    assert!(!should_delay_download("douyin", due, now, false));

    let mut draft = super::scheduler_fixture_job(now).approval;
    draft.dispatch_fingerprint = None;
    draft.confirmed = None;
    let make_job = |draft, due| Job::pending_download(draft, due, "图片号".into(), "样例".into());
    let first = make_job(draft.clone(), due);
    let mut queue = Queue {
        version: 1,
        jobs: Default::default(),
        logs: Vec::new(),
    };
    store_job(
        &mut queue,
        first.clone(),
        Some(Discovered {
            due,
            replaces: None,
            recover_original: false,
        }),
    )
    .unwrap();
    assert!(!replaces_pending_revision(&first, due, &draft.id));
    assert!(replaces_pending_revision(&first, due + 1, &draft.id));
    draft.id = Uuid::new_v4().to_string();
    assert!(replaces_pending_revision(&first, due, &draft.id));
    let replacement = make_job(draft.clone(), due);
    store_job(
        &mut queue,
        replacement,
        Some(Discovered {
            due,
            replaces: Some(&first),
            recover_original: false,
        }),
    )
    .unwrap();
    assert_eq!(queue.jobs.len(), 1);
    let live = &queue.jobs[&first.id];
    assert!(live.approval == draft);
    assert_eq!(live.phase, Phase::PendingDownload);
    assert!(store_job(
        &mut queue,
        first.clone(),
        Some(Discovered {
            due,
            replaces: Some(&first),
            recover_original: false
        })
    )
    .is_err());
}

#[cfg(test)]
#[test]
fn pre_download_expiry_requires_successful_readback_and_current_revision() {
    use serde_json::json;
    let now = now_ms();
    let make_job = |id: &str| {
        let mut draft = super::scheduler_fixture_job(now).approval;
        draft.record_id = id.into();
        draft.dispatch_fingerprint = None;
        draft.confirmed = None;
        Job::pending_download(draft, now + PRE_DOWNLOAD_LEAD_MS + 1, "图片号".into(), "样例".into())
    };
    let deleted = make_job("rec-deleted");
    let no_longer_pending = make_job("rec-done");
    let still_pending = make_job("rec-pending");
    let other_scope = make_job("rec-other-table");
    let mut source = feishu::ScanSource::fixture();
    source.records = vec![
        json!({"recordId":"rec-done","xiaohongshuStatus":"已发布"}),
        json!({"recordId":"rec-pending","xiaohongshuStatus":"待发布"}),
        json!({"recordId":"rec-other-table","xiaohongshuStatus":"待发布"}),
    ];
    let jobs = [&deleted, &no_longer_pending, &still_pending, &other_scope];
    let pending = jobs.iter().map(|job| {
        let scope = if job.id == other_scope.id {
            "a".repeat(64)
        } else {
            source.scope_hash(&job.approval.record_id).unwrap()
        };
        (*job, scope)
    }).collect::<Vec<_>>();
    let mut queue = Queue {
        version: 1,
        jobs: jobs.into_iter().map(|job| (job.id.clone(), job.clone())).collect(),
        logs: Vec::new(),
    };
    assert!(verify_missing_pending(&pending, |_| Err("模拟回读失败".into())).is_err());
    assert!(queue.jobs.values().all(|job| job.phase == Phase::PendingDownload));
    let mut response = Some(source);
    let expired = verify_missing_pending(&pending, |ids| {
        assert_eq!(ids.len(), 4);
        Ok(response.take().unwrap())
    }).unwrap();
    assert_eq!(expired.len(), 3);
    queue.jobs.get_mut(&other_scope.id).unwrap().approval.id = Uuid::new_v4().to_string();
    assert_eq!(cancel_expired_pending(&mut queue, &expired, now), 2);
    for job in [&deleted, &no_longer_pending] {
        let live = &queue.jobs[&job.id];
        assert_eq!(live.phase, Phase::Cancelled);
        assert_eq!(live.finished_at, Some(now));
    }
    for job in [&still_pending, &other_scope] {
        assert_eq!(queue.jobs[&job.id].phase, Phase::PendingDownload);
    }

    let many = (0..101).map(|index| make_job(&format!("rec-{index}"))).collect::<Vec<_>>();
    let mut batches = Vec::new();
    let pending = many.iter().map(|job| (job, "a".repeat(64))).collect::<Vec<_>>();
    assert!(verify_missing_pending(&pending, |ids| {
        batches.push(ids.len());
        if ids.len() == 100 { Ok(feishu::ScanSource::fixture()) } else { Err("模拟第二批失败".into()) }
    }).is_err());
    assert_eq!(batches, [100, 1]);
}

#[cfg(test)]
#[test]
fn cancelled_automatic_revision_stays_closed_after_leaving_the_queue() {
    use serde_json::json;
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let directory = Dir::open_ambient_dir(root, cap_std::ambient_authority()).unwrap();
    let project = "aabbccdd-1234-4567-8000-001122334455";
    let key = Key {
        platform: "xiaohongshu".into(),
        record_id: "recOne".into(),
    };
    let scope = "a".repeat(64);
    let core = "b".repeat(64);
    let id = preparation_id(project, &key, &scope, &core, Some(100));
    let plan: Plan = serde_json::from_value(json!({
        "version":1,"id":id,"projectId":project,"scanId":"bbaa2323-4321-4567-8000-001122334455",
        "createdAt":"2026-11-29T09:00:00Z","phase":"awaiting_materials","cancelledAt":null,
        "rows":[{"key":key,"title":"样例","account":"示例号","accountId":"a1","channel":"蚁小二",
            "publishTime":"2026-11-29T10:00:00Z","scopeHash":scope,"fingerprint":"c".repeat(64),
            "coreFingerprint":core,"serverModifiedTime":100}]
    }))
    .unwrap();
    let store = Store::open(&directory, true).unwrap().unwrap();
    store.write(&plan, false, || Ok(())).unwrap();
    let mut job = super::scheduler_fixture_job(now_ms());
    job.approval.project_id = project.into();
    job.approval.id = id.clone();
    job.approval.record_id = key.record_id.clone();
    let mut queue = Queue {
        version: 1,
        jobs: [(job.id.clone(), job.clone())].into(),
        logs: Vec::new(),
    };
    let (_, changed) = super::cancel_job(&mut queue, project, &job.id, |approval| {
        cancel_automatic_revision(&directory, approval, || Ok(()))
    })
    .unwrap();
    assert!(changed);
    let cancelled = &queue.jobs[&job.id];
    assert!(cancelled.revision_cancelled);
    assert_eq!(
        serde_json::to_value(cancelled).unwrap()["revisionCancelled"],
        true
    );
    queue.prune_terminal(
        cancelled.terminal_time() + super::TERMINAL_RETENTION_MS + 1,
        None,
    );
    assert!(queue.jobs.is_empty());
    let reopened = plan_file(&store.dir, project, &id).unwrap().unwrap();
    assert!(reopened.phase == super::super::Phase::Cancelled);
    assert!(reopened.cancelled_at.is_some());
    let next = preparation_id(project, &key, &scope, &core, Some(101));
    assert_ne!(next, id);
    assert!(plan_file(&store.dir, project, &next).unwrap().is_none());
}

#[cfg(test)]
#[test]
fn rescheduled_beyond_window_or_inactive_closes_old_queued_slot() {
    use serde_json::json;
    let now = 1_797_475_000_000i64;
    let pending_xhs = json!({"xiaohongshuStatus": "待发布", "xiaohongshuAccount": "原账号"});
    let moved_account_xhs = json!({"xiaohongshuStatus": "待发布", "xiaohongshuAccount": "新账号"});
    let done_xhs = json!({"xiaohongshuStatus": "已发布", "xiaohongshuAccount": "原账号"});
    let pending_dy = json!({"douyinStatus": "待发布", "published": false, "douyinAccount": "原账号"});
    let published_dy = json!({"douyinStatus": "待发布", "published": true, "douyinAccount": "原账号"});

    // 1. 24 小时以内改期且账号未变：保持原逻辑，返回 Ok(true) 等待重排
    assert_eq!(
        classify_rescheduled_remote(
            "xiaohongshu",
            "原账号",
            &pending_xhs,
            Some(now + 3_600_000),
            now,
            true
        ),
        Ok(true)
    );
    assert_eq!(
        classify_rescheduled_remote(
            "xiaohongshu",
            "原账号",
            &pending_xhs,
            Some(now + SCHEDULE_WINDOW_MS),
            now,
            true
        ),
        Ok(true)
    );

    // 2. 改期超过 24 小时窗口（例如 12-16 改到 12-19）：返回可自动收口的过时错误，避免旧 Queued 无限空转
    let err = classify_rescheduled_remote(
        "xiaohongshu",
        "原账号",
        &pending_xhs,
        Some(now + SCHEDULE_WINDOW_MS + 60_000),
        now,
        true,
    )
    .unwrap_err();
    assert!(super::is_obsolete_feishu_snapshot(&err));

    // 3. 改期后状态不再是「待发布」、账号已变更或抖音已发布/改到过去时间：同样自动收口
    for res in [
        classify_rescheduled_remote("xiaohongshu", "原账号", &moved_account_xhs, Some(now + 3_600_000), now, true),
        classify_rescheduled_remote("xiaohongshu", "原账号", &done_xhs, Some(now + 3_600_000), now, true),
        classify_rescheduled_remote("xiaohongshu", "原账号", &pending_xhs, None, now, true),
        classify_rescheduled_remote("douyin", "原账号", &pending_dy, Some(now - 60_000), now, true),
        classify_rescheduled_remote(
            "douyin",
            "原账号",
            &pending_dy,
            Some(now + SCHEDULE_WINDOW_MS + 60_000),
            now,
            true,
        ),
        classify_rescheduled_remote("douyin", "原账号", &published_dy, Some(now + 3_600_000), now, true),
    ] {
        assert!(super::is_obsolete_feishu_snapshot(&res.unwrap_err()));
    }

    // 4. 已有未决发布事实时绝不因改期或改账号被收口
    assert_eq!(
        classify_rescheduled_remote(
            "xiaohongshu",
            "原账号",
            &moved_account_xhs,
            Some(now + SCHEDULE_WINDOW_MS + 60_000),
            now,
            false
        ),
        Ok(false)
    );
}
