use super::{
    legacy_bytes, mark_final_sync_pending, now_ms, read_current, Facts, OrderedObject,
    SavedReceipt, INVALID, WRITE,
};
use crate::backend::publishing::schedule_scan::attempt::{
    self, Attempt, Receipt, Snapshot, State, WireReceipt, FAILED_TASK,
};
use serde::Serialize;
use serde_json::{
    json,
    value::{to_raw_value, RawValue},
    Value,
};
use std::path::Path;
use uuid::Uuid;

pub(in crate::backend::publishing::schedule_scan) enum RetryEvidence {
    ConfirmedFailure,
    Absent {
        task_list_hash: String,
        checked_at: i64,
    },
}

pub(in crate::backend::publishing::schedule_scan) struct RetryRound<'a> {
    pub(in crate::backend::publishing::schedule_scan) expected: &'a SavedReceipt,
    pub(in crate::backend::publishing::schedule_scan) evidence: RetryEvidence,
    pub(in crate::backend::publishing::schedule_scan) snapshot: Snapshot<'a>,
}

pub(in crate::backend::publishing::schedule_scan) fn check_retry_basis(
    expected: &SavedReceipt,
    snapshot: &Snapshot<'_>,
    evidence: &RetryEvidence,
) -> Result<(), String> {
    recovery_evidence(expected, snapshot, evidence, now_ms()).map(|_| ())
}

impl Facts {
    pub(in crate::backend::publishing::schedule_scan) fn recover_task(
        &self,
        app_data: &Path,
        scope_hash: &str,
        expected: &SavedReceipt,
        task_id: &str,
        state: State,
        guard: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        if !matches!(expected.state.as_str(), "unknown" | "submitting")
            || expected.task_id.as_deref().is_some_and(|id| id != task_id)
            || expected.browser_origin.is_some()
            || !matches!(
                state,
                State::Accepted | State::FailedConfirmed | State::Published
            )
        {
            return Err(INVALID.into());
        }
        let root = self.attempts.as_ref().ok_or(INVALID)?;
        self.edit_current_receipt(app_data, scope_hash, expected, |raw, _| {
            guard()?;
            if expected.task_id.is_none() && !attempt::checked_task(root, task_id)? {
                return Err("渠道任务号已登记到其他发布尝试".into());
            }
            let mut document: OrderedObject =
                serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            let mut attempts: OrderedObject = document.read("attempts")?;
            let mut item: OrderedObject = attempts.read(&expected.attempt_id)?;
            let mut events: Vec<Box<RawValue>> = item.read("events")?;
            let mut event =
                json!({"state":state,"at":now_ms(),"taskId":task_id,"source":"task-lookup"});
            if state == State::FailedConfirmed {
                event["reason"] = json!(FAILED_TASK);
            }
            events.push(to_raw_value(&event).map_err(|_| WRITE)?);
            item.replace("events", &events)?;
            item.replace("taskId", task_id)?;
            item.replace("state", &state)?;
            if matches!(state, State::FailedConfirmed | State::Published) {
                mark_final_sync_pending(&mut item)?;
            }
            attempts.replace(&expected.attempt_id, &item)?;
            document.replace("attempts", &attempts)?;
            encode(&document).map(Some)
        })
    }

    pub(in crate::backend::publishing::schedule_scan) fn submit_retry(
        &self,
        app_data: &Path,
        scope_hash: &str,
        retry: RetryRound<'_>,
        before_claim: impl FnOnce() -> Result<(), String>,
        before_wire: impl FnOnce() -> Result<(), String>,
        post: impl FnOnce() -> WireReceipt,
    ) -> Result<Receipt, String> {
        let RetryRound {
            expected,
            evidence,
            snapshot,
        } = retry;
        let root = self.attempts.as_ref().ok_or(INVALID)?;
        let (scope, _) = read_current(root, scope_hash, expected)?;
        let mut receipt = Receipt {
            attempt_id: Uuid::new_v4().to_string(),
            state: State::Submitting,
            task_id: None,
            reason: None,
        };
        let mut wire_error = None;
        self.edit_current_receipt(app_data, scope_hash, expected, |raw, checkpoint| {
            let mut document: OrderedObject =
                serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            let mut attempts: OrderedObject = document.read("attempts")?;
            let mut permits: OrderedObject = document.read("permits")?;
            let prior: Value = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            let created_at = now_ms();
            if attempt::validated_attempts(&prior)?
                .iter()
                .any(|(id, entry)| id != &expected.attempt_id && !attempt::terminal(entry))
                || attempt::duplicate_content(
                    root,
                    &scope,
                    snapshot.content_hash,
                    None,
                    created_at,
                )?
            {
                return Err("其他发布尝试仍保留原内容，请核对后重试".into());
            }
            let recovery = recovery_evidence(expected, &snapshot, &evidence, created_at)?;
            if matches!(evidence, RetryEvidence::Absent { .. })
                && expected.state != "failed_confirmed"
            {
                let mut old: OrderedObject = attempts.read(&expected.attempt_id)?;
                let mut old_events: Vec<Box<RawValue>> = old.read("events")?;
                old_events.push(
                    to_raw_value(&json!({
                        "state":"failed_confirmed","at":created_at,"recovery":recovery
                    }))
                    .map_err(|_| WRITE)?,
                );
                old.replace("state", "failed_confirmed")?;
                old.replace("events", &old_events)?;
                attempts.replace(&expected.attempt_id, &old)?;
            }
            let intent_id = format!("recovery:{}", expected.attempt_id);
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Intent<'a> {
                scope: &'a crate::backend::publishing::feishu::PublicationScope,
                source: &'static str,
                intent_id: &'a str,
            }
            let permit_id = attempt::digest(
                &serde_json::to_vec(&Intent {
                    scope: &scope,
                    source: "manual",
                    intent_id: &intent_id,
                })
                .map_err(|_| WRITE)?,
            );
            if prior["permits"].get(&permit_id).is_some() {
                return Err("原发布尝试的补发许可已使用".into());
            }
            permits.set(&permit_id, &json!({
                "permitId":permit_id,"round":permits.0.len() + 1,"source":"manual",
                "intentId":intent_id,"previousAttemptId":expected.attempt_id,"recovery":recovery,
                "baselineVersion":prior["baseline"]["version"],
                "baselineAttemptId":prior["baseline"]["attemptId"],
                "issuedAt":created_at,"attemptId":receipt.attempt_id
            }))?;
            document.replace("currentPermitId", &permit_id)?;
            document.replace("permits", &permits)?;
            let baseline = prior["baseline"]
                .is_object()
                .then(|| document.read::<OrderedObject>("baseline"))
                .transpose()?;
            if let Some(baseline) = &baseline {
                let mut consumed = baseline.clone();
                consumed.set("consumedByPermit", &json!(permit_id))?;
                document.replace("baseline", &consumed)?;
            }
            let mut events = vec![json!({"state":State::Submitting,"at":created_at})];
            let store_attempt =
                |current: &mut OrderedObject, receipt: &Receipt, events: &[Value]| {
                    current.set(
                        &receipt.attempt_id,
                        &serde_json::to_value(Attempt {
                            receipt,
                            permit_id: &permit_id,
                            snapshot: &snapshot,
                            created_at,
                            events,
                            sync: json!({"state":"pending"}),
                            browser_origin: None,
                            preflight_failure: None,
                        })
                        .map_err(|_| WRITE)?,
                    )
                };
            store_attempt(&mut attempts, &receipt, &events)?;
            document.replace("attempts", &attempts)?;
            before_claim()?;
            recovery_evidence(expected, &snapshot, &evidence, now_ms())?;
            checkpoint(&encode(&document)?)?;
            match before_wire() {
                Ok(()) => events.push(attempt::wire_event(root, &mut receipt, &Ok(post()))?),
                Err(error) => {
                    events.push(attempt::abort_event(&mut receipt, &error));
                    if let Some(baseline) = &baseline {
                        document.replace("baseline", baseline)?;
                    }
                    wire_error = Some(error);
                }
            }
            store_attempt(&mut attempts, &receipt, &events)?;
            document.replace("attempts", &attempts)?;
            encode(&document).map(Some)
        })?;
        if let Some(error) = wire_error {
            return Err(error);
        }
        Ok(receipt)
    }
}

fn encode(document: &OrderedObject) -> Result<Vec<u8>, String> {
    legacy_bytes(&to_raw_value(document).map_err(|_| WRITE)?)
}

const MANUAL_REVIEW_CHANGED: &str = "飞书原发布版本、排期、账号或内容已变化，请重新核对";

fn recovery_evidence(
    expected: &SavedReceipt,
    snapshot: &Snapshot<'_>,
    evidence: &RetryEvidence,
    now: i64,
) -> Result<Value, String> {
    let evidence_result = match evidence {
        RetryEvidence::ConfirmedFailure if expected.state == "failed_confirmed" => {
            Ok(json!({"source":"confirmed-failure"}))
        }
        RetryEvidence::Absent {
            task_list_hash,
            checked_at,
        } if matches!(expected.state.as_str(), "unknown" | "submitting")
            && expected.task_id.is_none()
            && attempt::hash_name(task_list_hash)
            && (expected.created_at.unwrap_or(now)..=now).contains(checked_at)
            && expected
                .created_at
                .and_then(|start| now.checked_sub(start))
                .is_some_and(|age| age >= 300_000) =>
        {
            Ok(
                json!({"source":"task-lookup-absent","taskListHash":task_list_hash,"checkedAt":checked_at}),
            )
        }
        _ => Err("尚未取得可补发的原任务结果，五分钟后重新核对".into()),
    };

    // 有浏览器来源或飞书写入残留时，一律留待人工核对，不得自动收口。
    if expected.browser_origin.is_some() || !expected.sync["feishuWrite"].is_null() {
        return Err(MANUAL_REVIEW_CHANGED.into());
    }

    let deleted = expected.sync["state"] == "record_deleted";
    let already_published = snapshot.status == "已发布";
    let schedule_changed = expected.snapshot["publishTimeMs"] != snapshot.publish_time_ms
        || !(1..=now).contains(&snapshot.publish_time_ms);
    let account_changed = expected.snapshot["accountId"] != snapshot.account_id
        || expected.snapshot["accountName"] != snapshot.account_name;
    let content_changed = expected.snapshot["contentHash"] != snapshot.content_hash;
    let status_invalid = !matches!(snapshot.status, "待发布" | "发布中" | "发布失败");
    let version_changed = expected.sync["expectedVersion"]
        .as_i64()
        .or_else(|| expected.snapshot["observedVersion"].as_i64())
        != snapshot.observed_version
        || snapshot
            .observed_version
            .is_none_or(|version| !(1..=9_007_199_254_740_991).contains(&version));
    let expected_status_changed = expected.sync["expectedStatus"]
        .as_str()
        .or_else(|| expected.snapshot["status"].as_str())
        != Some(snapshot.status);

    // 原任务已确认未发出且无残留写入时，仅因飞书已删除/已发布/排期/账号/内容变更，拆出明确过时文案自动收口。
    if evidence_result.is_ok() {
        if deleted {
            return Err("飞书原记录已删除或移出当前数据表".into());
        }
        if already_published {
            return Err("飞书该条已标记发布".into());
        }
        if schedule_changed {
            return Err("飞书排期时间已调整，请重新扫描排期".into());
        }
        if account_changed {
            return Err("飞书发布账号已变更，请重新扫描排期".into());
        }
        if content_changed {
            return Err("飞书原图文内容或附件已更新，请重新扫描排期".into());
        }
    }

    if deleted
        || status_invalid
        || schedule_changed
        || account_changed
        || content_changed
        || version_changed
        || expected_status_changed
    {
        return Err(MANUAL_REVIEW_CHANGED.into());
    }

    if expected.state == "failed_confirmed" && !attempt::synced(&expected.sync) {
        return Err("原发布失败尚未回写飞书，请先同步原回执".into());
    }

    evidence_result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_receipt(state: &str, created_at: i64) -> SavedReceipt {
        SavedReceipt {
            attempt_id: "attempt-1".into(),
            state: state.into(),
            task_id: None,
            created_at: Some(created_at),
            snapshot: json!({
                "accountId": "acc-1",
                "accountName": "测试账号",
                "contentHash": "hash-a",
                "publishTimeMs": created_at - 60_000,
                "observedVersion": 1,
                "status": "待发布"
            }),
            sync: json!({
                "state": "pending",
                "feishuWrite": null,
                "expectedVersion": 1,
                "expectedStatus": "待发布"
            }),
            browser_origin: None,
            reason: None,
            revision: "rev-1".into(),
        }
    }

    fn sample_snapshot(publish_time_ms: i64) -> Snapshot<'static> {
        Snapshot {
            account_id: "acc-1",
            account_name: "测试账号",
            content_hash: "hash-a",
            publish_time_ms,
            observed_version: Some(1),
            preparation_id: None,
            status: "待发布",
        }
    }

    #[test]
    fn confirmed_unsent_with_obsolete_feishu_returns_specific_close_reason() {
        let now = 1_780_000_600_000;
        let created_at = now - 600_000;
        let evidence = RetryEvidence::ConfirmedFailure;

        let mut deleted = sample_receipt("failed_confirmed", created_at);
        deleted.sync["state"] = json!("record_deleted");
        assert_eq!(
            recovery_evidence(
                &deleted,
                &sample_snapshot(created_at - 60_000),
                &evidence,
                now
            )
            .unwrap_err(),
            "飞书原记录已删除或移出当前数据表"
        );

        let base = sample_receipt("failed_confirmed", created_at);
        let mut published = sample_snapshot(created_at - 60_000);
        published.status = "已发布";
        assert_eq!(
            recovery_evidence(&base, &published, &evidence, now).unwrap_err(),
            "飞书该条已标记发布"
        );

        let rescheduled = sample_snapshot(now + 3_600_000);
        assert_eq!(
            recovery_evidence(&base, &rescheduled, &evidence, now).unwrap_err(),
            "飞书排期时间已调整，请重新扫描排期"
        );

        let mut reaccounted = sample_snapshot(created_at - 60_000);
        reaccounted.account_name = "新账号";
        assert_eq!(
            recovery_evidence(&base, &reaccounted, &evidence, now).unwrap_err(),
            "飞书发布账号已变更，请重新扫描排期"
        );

        let mut edited = sample_snapshot(created_at - 60_000);
        edited.content_hash = "hash-b";
        assert_eq!(
            recovery_evidence(&base, &edited, &evidence, now).unwrap_err(),
            "飞书原图文内容或附件已更新，请重新扫描排期"
        );
    }

    #[test]
    fn ambiguous_or_dirty_write_stays_manual_review() {
        let now = 1_780_000_600_000;
        let created_at = now - 600_000;
        let rescheduled = sample_snapshot(now + 3_600_000);

        let mut with_write = sample_receipt("failed_confirmed", created_at);
        with_write.sync["feishuWrite"] = json!({"status": "发布中"});
        assert_eq!(
            recovery_evidence(
                &with_write,
                &rescheduled,
                &RetryEvidence::ConfirmedFailure,
                now
            )
            .unwrap_err(),
            MANUAL_REVIEW_CHANGED
        );

        let mut with_browser = sample_receipt("failed_confirmed", created_at);
        with_browser.browser_origin = Some(attempt::BrowserOrigin {
            preparation_id: "prep-1".into(),
            binding_id: "bind-1".into(),
            profile_id: "prof-1".into(),
        });
        assert_eq!(
            recovery_evidence(
                &with_browser,
                &rescheduled,
                &RetryEvidence::ConfirmedFailure,
                now
            )
            .unwrap_err(),
            MANUAL_REVIEW_CHANGED
        );

        let too_fresh = sample_receipt("submitting", now - 60_000);
        let absent = RetryEvidence::Absent {
            task_list_hash: "a".repeat(64),
            checked_at: now,
        };
        assert_eq!(
            recovery_evidence(&too_fresh, &rescheduled, &absent, now).unwrap_err(),
            MANUAL_REVIEW_CHANGED
        );
    }

    #[test]
    fn confirmed_failure_must_be_synced_before_retry() {
        let now = 1_780_000_600_000;
        let created_at = now - 600_000;
        let mut failed = sample_receipt("failed_confirmed", created_at);
        let snapshot = sample_snapshot(created_at - 60_000);
        let evidence = RetryEvidence::ConfirmedFailure;
        assert_eq!(
            recovery_evidence(&failed, &snapshot, &evidence, now).unwrap_err(),
            "原发布失败尚未回写飞书，请先同步原回执"
        );
        failed.sync["state"] = json!("synced");
        assert!(recovery_evidence(&failed, &snapshot, &evidence, now).is_ok());
    }
}
