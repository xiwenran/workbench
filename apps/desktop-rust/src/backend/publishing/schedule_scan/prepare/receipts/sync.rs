use super::{feishu, PlanRow, Platform, SyncBasis};
use crate::backend::Backend;
use serde_json::Value;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(super) fn synchronize(
    backend: &Backend,
    platform: Platform,
    row: &PlanRow,
    basis: &SyncBasis,
    guard: &impl Fn() -> Result<(), String>,
    mark_write: &mut dyn FnMut() -> Result<(), String>,
) -> Result<i64, String> {
    let id = row.key.record_id.as_str();
    let load = || {
        guard()?;
        let batch = feishu::MediaBatch::open(backend, platform, &[id.into()])?;
        if batch.source.scope_hash(id)? != row.scope_hash {
            return Err("飞书原数据表已变化".into());
        }
        let remote = batch.source.records.first().ok_or("飞书原记录不存在")?;
        let title = remote["title"].as_str().ok_or("飞书原标题不可核对")?;
        let description = remote["description"].as_str().ok_or("飞书原正文不可核对")?;
        let content_hash = batch.legacy_content_hash(id, title, description)?;
        let (status, version) = versioned_status(remote, platform, &content_hash, basis)?;
        let note = remote["note"].as_str().ok_or("飞书原备注不可核对")?;
        let note_present = basis
            .failure_note
            .as_ref()
            .is_none_or(|required| note.contains(required));
        let note = basis.failure_note.as_ref().map(|line| {
            if note_present {
                note.to_owned()
            } else if note.is_empty() {
                line.clone()
            } else {
                format!("{note}\n{line}")
            }
        });
        guard()?;
        Ok(((batch, note), status, version, note_present))
    };
    sync_remote(basis, load, mark_write, |current| {
        guard()?;
        current
            .0
            .write_status_once_with_note(id, basis.target, current.1.as_deref())
    })
}

fn sync_remote<T>(
    basis: &SyncBasis,
    load: impl Fn() -> Result<(T, String, i64, bool), String>,
    mark_write: &mut dyn FnMut() -> Result<(), String>,
    write_once: impl FnOnce(&T) -> Result<(), String>,
) -> Result<i64, String> {
    let (_, status, version, note_present) = load()?;
    if ready_to_write(&status, version, note_present, basis)? {
        let (current, fresh_status, fresh_version, _) = load()?;
        if fresh_status != status || fresh_version != version {
            return Err("飞书原状态在回写前已变化，本机回执仍保留".into());
        }
        mark_write()?;
        // Even a lost write response is resolved only by reading the original record.
        let sent = write_once(&current);
        let (_, readback, observed, note_present) = load()?;
        if readback != basis.target || observed <= version || !note_present {
            let context = if sent.is_err() {
                "飞书回写结果待核对"
            } else {
                "飞书未读回新状态与版本"
            };
            return Err(context.into());
        }
        return Ok(observed);
    }
    Ok(version)
}

fn versioned_status(
    record: &Value,
    platform: Platform,
    content_hash: &str,
    basis: &SyncBasis,
) -> Result<(String, i64), String> {
    let (account_key, status_key) = match platform {
        Platform::Xiaohongshu => ("xiaohongshuAccount", "xiaohongshuStatus"),
        Platform::Douyin => ("douyinAccount", "douyinStatus"),
    };
    let time = record["publishTime"]
        .as_str()
        .and_then(|raw| OffsetDateTime::parse(raw, &Rfc3339).ok())
        .map(|time| time.unix_timestamp_nanos() / 1_000_000);
    if record[account_key] != basis.account
        || time != Some(i128::from(basis.publish_time_ms))
        || content_hash != basis.content_hash
    {
        return Err("飞书原账号、内容或排期已变化，本机回执仍保留".into());
    }
    let status = record[status_key]
        .as_str()
        .ok_or("无法核对飞书原发布状态")?;
    let version = record["serverModifiedTime"]
        .as_i64()
        .filter(|version| (1..=9_007_199_254_740_991).contains(version))
        .ok_or("飞书未返回可核对的原记录版本")?;
    Ok((status.to_owned(), version))
}

fn ready_to_write(
    status: &str,
    version: i64,
    note_present: bool,
    basis: &SyncBasis,
) -> Result<bool, String> {
    if status == basis.target
        && note_present
        && ((basis.write_pending && version > basis.version)
            || (basis.status == basis.target && version == basis.version))
    {
        return Ok(false);
    }
    if basis.write_pending {
        return Err("飞书回写结果待核对，保留原尝试".into());
    }
    if status == basis.status
        && version == basis.version
        && matches!(status, "待发布" | "发布中" | "发布失败")
    {
        return Ok(true);
    }
    Err("飞书原状态或版本已变化，本机回执仍保留".into())
}

#[cfg(test)]
#[test]
fn synchronization_accepts_exact_version_or_verified_readback() {
    let mut basis = SyncBasis {
        status: "待发布".into(),
        version: 100,
        target: "已发布",
        account: "原账号".into(),
        content_hash: "legacy-content".into(),
        publish_time_ms: 1_700_000_000_000,
        write_pending: false,
        failure_note: None,
    };
    assert_eq!(ready_to_write("待发布", 100, true, &basis), Ok(true));
    assert!(ready_to_write("待发布", 101, true, &basis).is_err());
    assert!(ready_to_write("发布失败", 100, true, &basis).is_err());
    assert!(ready_to_write("已发布", 100, true, &basis).is_err());
    assert!(ready_to_write("已发布", 101, true, &basis).is_err());
    let mut source = serde_json::json!({"xiaohongshuAccount":"原账号","xiaohongshuStatus":"待发布",
        "publishTime":"2023-11-14T22:13:20Z","serverModifiedTime":100});
    assert_eq!(
        versioned_status(&source, Platform::Xiaohongshu, "legacy-content", &basis),
        Ok(("待发布".into(), 100))
    );
    source["xiaohongshuAccount"] = serde_json::json!("其他账号");
    assert!(versioned_status(&source, Platform::Xiaohongshu, "legacy-content", &basis).is_err());

    let reads = std::cell::Cell::new(0);
    let writes = std::cell::Cell::new(0);
    let simulate = |readback: &str, version| {
        reads.set(0);
        writes.set(0);
        sync_remote(
            &basis,
            || {
                reads.set(reads.get() + 1);
                let (status, observed) = if reads.get() <= 2 {
                    ("待发布", 100)
                } else {
                    (readback, version)
                };
                Ok(((), status.to_owned(), observed, true))
            },
            &mut || Ok(()),
            |_| {
                writes.set(writes.get() + 1);
                Err("lost response".into())
            },
        )
    };
    assert_eq!(simulate("已发布", 101), Ok(101));
    assert_eq!((reads.get(), writes.get()), (3, 1));
    assert!(simulate("待发布", 100).is_err());
    assert_eq!((reads.get(), writes.get()), (3, 1));
    basis.write_pending = true;
    assert!(ready_to_write("待发布", 100, true, &basis).is_err());
    assert_eq!(
        sync_remote(
            &basis,
            || Ok(((), "已发布".into(), 101, true)),
            &mut || { panic!("write was already recorded") },
            |_| { panic!("readback already confirms the target") }
        ),
        Ok(101)
    );
    basis.target = "发布失败";
    basis.failure_note = Some("【原账号发布失败】蚁小二确认原任务发布失败".into());
    assert!(sync_remote(
        &basis,
        || Ok(((), "发布失败".into(), 101, false)),
        &mut || panic!("原回写已登记"),
        |_| panic!("缺少失败备注只能继续核对"),
    )
    .is_err());
    assert_eq!(
        sync_remote(
            &basis,
            || Ok(((), "发布失败".into(), 101, true)),
            &mut || panic!("失败备注和版本已确认"),
            |_| panic!("已经读回无需重复回写"),
        ),
        Ok(101)
    );
}
