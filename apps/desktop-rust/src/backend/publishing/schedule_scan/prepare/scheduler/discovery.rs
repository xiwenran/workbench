use super::super::{
    feishu, materials::conversation_download, now, plan_file, platform, prepare,
    submission::{schedule_preview, Submit}, Create, Facts, Key, Plan, ProjectAnchor, Store,
};
use super::{
    enqueue_checked, epoch_ms, now_ms, policy, read_queue, schedule_log, Backend, Discovered, Job,
    Ordering, Phase, AUTOMATIC_PLATFORMS,
};
use crate::backend::publishing::schedule_scan::{scan_for_preparation, Stored};
use cap_std::fs::Dir;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{sync::Weak, thread, time::Duration};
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
    for platform in AUTOMATIC_PLATFORMS {
        policy::enabled(backend)?;
        let result = scan_for_preparation(backend, &project, vec![platform.into()])
            .and_then(|scan| prepare_schedules(backend, &scan, None));
        if let Err(error) = result {
            errors.push(format!("{platform}：{error}"));
        }
    }
    if errors.is_empty() {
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
        let Some((record, due)) = candidate(row, now_ms()) else {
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
            }) {
                return Ok(());
            }
            let mut previous_account = None;
            let replaces = match active.as_slice() {
                [] => None,
                [job] if job.phase == Phase::Queued && job.due_at != due => {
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
                        || row["account"] != entry.account
                    {
                        return Ok(());
                    }
                    previous_account = Some(entry.account_id.clone());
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
            enqueue_checked(
                backend,
                approval,
                Some(Discovered { due, replaces }),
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

fn candidate(row: &Value, now: i64) -> Option<(Key, i64)> {
    let platform = row["platform"].as_str()?;
    if !matches!(row["status"].as_str(), Some("waiting" | "due"))
        || row["platformStatus"] != "待发布"
        || row["contentType"] != "图文"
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
) -> Result<(), String> {
    let Some(store) = Store::open(directory, false)? else {
        return Ok(());
    };
    let _lock = store.lock()?;
    if let Some(mut plan) = plan_file(&store.dir, &approval.project_id, &approval.id)? {
        if is_automatic(&plan)
            && plan.phase != super::super::Phase::Cancelled
            && matches!(plan.rows.as_slice(), [row] if row.key.record_id == approval.record_id
                && row.key.platform == approval.platform)
        {
            plan.phase = super::super::Phase::Cancelled;
            plan.cancelled_at = Some(now()?);
            store.write(&plan, true, guard)?;
        }
    }
    Ok(())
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
    if due.is_none_or(|due| approval.platform == "douyin" && due <= now_ms()) {
        return Err("飞书排期时间已调整，请重新扫描排期".into());
    }
    // Every provider request is preceded by a durable attempt. An accepted, unknown or
    // in-flight attempt, or any unreadable ledger, cannot be cleared by a new Feishu date.
    let facts = Facts::open(&backend.engine.app_data, &root, &approval.project_id)?;
    Ok(facts.record(&source, &approval.record_id, remote)?.is_none())
}

fn preparation_id(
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
    for (field, value) in [
        ("status", json!("review")),
        ("platformStatus", json!("已发布")),
        ("contentType", json!("视频")),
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
    cancel_automatic_revision(
        &directory,
        &Submit {
            project_id: project.into(),
            id: id.clone(),
            record_id: key.record_id.clone(),
            platform: key.platform.clone(),
            dispatch_fingerprint: None,
            confirmed: None,
            approved_music: None,
        },
        || Ok(()),
    )
    .unwrap();
    let reopened = plan_file(&store.dir, project, &id).unwrap().unwrap();
    assert!(reopened.phase == super::super::Phase::Cancelled);
    assert!(reopened.cancelled_at.is_some());
    let next = preparation_id(project, &key, &scope, &core, Some(101));
    assert_ne!(next, id);
    assert!(plan_file(&store.dir, project, &next).unwrap().is_none());
}
