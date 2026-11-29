use super::super::{
    materials::conversation_download, plan_file, prepare, submission::conversation_preview, Create,
    Key, ProjectAnchor, Store,
};
use super::{
    enqueue, epoch_ms, now_ms, policy, read_queue, Backend, Ordering, AUTOMATIC_PLATFORMS,
};
use crate::backend::publishing::schedule_scan::{scan_for_preparation, Stored};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{sync::Weak, thread, time::Duration};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use uuid::Uuid;

// The previous publisher queued notes up to one day ahead.
const SCHEDULE_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;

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
            .and_then(|scan| prepare_future(backend, &scan));
        if let Err(error) = result {
            errors.push(format!("{platform}：{error}"));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

fn prepare_future(backend: &Backend, scan: &Stored) -> Result<(), String> {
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
        policy::open_now(backend)?;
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
        let Some(record) = future_record(row, now_ms()) else {
            continue;
        };
        // A cancelled job remains a hold on this record. Only manual approval can reopen it.
        if queue.jobs.values().any(|job| {
            job.approval.project_id == *project
                && job.approval.record_id == record.record_id
                && job.approval.platform == record.platform
        }) {
            continue;
        }
        let result = (|| {
            let id = preparation_id(project, &record, row);
            let existing = match Store::open(&directory, false)? {
                Some(store) => plan_file(&store.dir, project, &id)?,
                None => None,
            };
            if let Some(plan) = existing {
                if plan.phase == super::super::Phase::Cancelled {
                    return Ok(());
                }
                if !matches!(plan.rows.as_slice(), [entry] if entry.key == record
                    && row["scopeHash"] == entry.scope_hash
                    && row["recordFingerprint"] == entry.fingerprint
                    && entry.channel == "蚁小二")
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
                    &guard,
                )?;
            }
            conversation_download(backend, project, &id, &guard)?;
            let (_, approval) = conversation_preview(
                backend,
                project,
                &id,
                &record.record_id,
                &record.platform,
                &guard,
            )?;
            enqueue(backend, approval, &guard).map(|_| ())
        })();
        if let Err(error) = result {
            errors.push(format!("{}：{error}", record.record_id));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

fn future_record(row: &Value, now: i64) -> Option<Key> {
    if row["status"] != "waiting" || row["contentType"] != "图文" || row["channel"] != "蚁小二"
    {
        return None;
    }
    let time = OffsetDateTime::parse(row["publishTime"].as_str()?, &Rfc3339).ok()?;
    let due = epoch_ms(time);
    if due <= now || due > now.saturating_add(SCHEDULE_WINDOW_MS) {
        return None;
    }
    Some(Key {
        record_id: row["recordId"].as_str()?.into(),
        platform: row["platform"].as_str()?.into(),
    })
}

fn preparation_id(project: &str, key: &Key, row: &Value) -> String {
    let mut digest = Sha256::new();
    digest.update(b"feishu-scheduled-v1\0");
    for part in [
        project,
        &key.platform,
        &key.record_id,
        row["scopeHash"].as_str().unwrap_or_default(),
        row["recordFingerprint"].as_str().unwrap_or_default(),
    ] {
        digest.update(part.as_bytes());
        digest.update(b"\0");
    }
    let hash = digest.finalize();
    Uuid::from_bytes(hash[..16].try_into().expect("SHA-256 contains 32 bytes")).to_string()
}

#[cfg(test)]
#[test]
fn discovery_skips_overdue_uncertain_and_unsupported_records() {
    use serde_json::json;
    let row = json!({"recordId":"recOne","platform":"xiaohongshu","publishTime":"2026-11-29T10:16:00+08:00",
        "status":"waiting","contentType":"图文","channel":"蚁小二","scopeHash":"scope","recordFingerprint":"first"});
    let due =
        epoch_ms(OffsetDateTime::parse(row["publishTime"].as_str().unwrap(), &Rfc3339).unwrap());
    let key = future_record(&row, due - 1).unwrap();
    assert!(future_record(&row, due).is_none());
    assert!(future_record(&row, due - SCHEDULE_WINDOW_MS).is_some());
    assert!(future_record(&row, due - SCHEDULE_WINDOW_MS - 1).is_none());
    for (field, value) in [
        ("status", "due"),
        ("status", "review"),
        ("contentType", "视频"),
        ("channel", "比特浏览器"),
    ] {
        let mut changed = row.clone();
        changed[field] = json!(value);
        assert!(future_record(&changed, due - 1).is_none());
    }
    let id = preparation_id("project", &key, &row);
    assert_eq!(id, preparation_id("project", &key, &row));
    let mut changed = row;
    changed["recordFingerprint"] = json!("second");
    assert_ne!(id, preparation_id("project", &key, &changed));
}
