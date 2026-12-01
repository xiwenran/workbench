use super::{
    legacy_bytes, now_ms, read_current, Facts, OrderedObject, SavedReceipt, INVALID, WRITE,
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
            if attempt::validated_attempts(&prior)?
                .iter()
                .any(|(id, entry)| {
                    id != &expected.attempt_id && entry["state"] != "failed_confirmed"
                })
                || attempt::existing_attempt(root, |other, entry| {
                    other.platform == scope.platform
                        && other != &scope
                        && entry["state"] != "failed_confirmed"
                        && entry["snapshot"]["contentHash"] == snapshot.content_hash
                })?
            {
                return Err("其他发布尝试仍保留原内容，请核对后重试".into());
            }
            let created_at = now_ms();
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
            if prior["baseline"].is_object() {
                let mut baseline: OrderedObject = document.read("baseline")?;
                baseline.set("consumedByPermit", &json!(permit_id))?;
                document.replace("baseline", &baseline)?;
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
            let outcome = before_wire().map(|_| post());
            events.push(attempt::wire_event(root, &mut receipt, &outcome)?);
            wire_error = outcome.err();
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

fn recovery_evidence(
    expected: &SavedReceipt,
    snapshot: &Snapshot<'_>,
    evidence: &RetryEvidence,
    now: i64,
) -> Result<Value, String> {
    if expected.browser_origin.is_some()
        || !expected.sync["feishuWrite"].is_null()
        || expected.sync["state"] == "record_deleted"
        || !matches!(snapshot.status, "待发布" | "发布中" | "发布失败")
        || !(1..=now).contains(&snapshot.publish_time_ms)
        || expected.snapshot["accountId"] != snapshot.account_id
        || expected.snapshot["accountName"] != snapshot.account_name
        || expected.snapshot["contentHash"] != snapshot.content_hash
        || expected.snapshot["publishTimeMs"] != snapshot.publish_time_ms
        || expected.sync["expectedVersion"]
            .as_i64()
            .or_else(|| expected.snapshot["observedVersion"].as_i64())
            != snapshot.observed_version
        || expected.sync["expectedStatus"]
            .as_str()
            .or_else(|| expected.snapshot["status"].as_str())
            != Some(snapshot.status)
        || snapshot
            .observed_version
            .is_none_or(|version| !(1..=9_007_199_254_740_991).contains(&version))
    {
        return Err("飞书原发布版本、排期、账号或内容已变化，请重新核对".into());
    }
    match evidence {
        RetryEvidence::ConfirmedFailure if expected.state == "failed_confirmed" => {
            Ok(json!({"source":"confirmed-failure"}))
        }
        RetryEvidence::Absent {
            task_list_hash,
            checked_at,
        } if matches!(
            expected.state.as_str(),
            "unknown" | "submitting"
        ) && expected.task_id.is_none() && attempt::hash_name(task_list_hash)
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
    }
}
