use super::{
    acquire, allows_new_round, child, digest, directory, has_unsettled_attempts, hash_name,
    latest_attempt, latest_effective_attempt, now_ms, release, root_is_current, save,
    valid_version, Attempt, BrowserOrigin, Facts, Receipt, SavedReceipt, Snapshot, State, INVALID,
    WRITE,
};
use crate::backend::publishing::{
    feishu::PublicationScope, read_json, yixiaoer::submission::AccountPreflightFailure,
};
use cap_std::fs::Dir;
use serde::{
    de::{self, MapAccess, Visitor},
    ser::SerializeMap,
    Deserialize, Deserializer, Serialize, Serializer,
};
use serde_json::{
    json,
    value::{to_raw_value, RawValue},
    Value,
};
use std::{fmt, path::Path};

pub(in crate::backend::publishing::schedule_scan) mod recovery;
mod sync;
pub(in crate::backend::publishing::schedule_scan) use sync::SyncBasis;

#[derive(Clone, Copy)]
pub(in crate::backend::publishing::schedule_scan) enum FinalOutcome {
    Published,
    Failed,
}

impl FinalOutcome {
    fn state(self) -> &'static str {
        match self {
            Self::Published => "published",
            Self::Failed => "failed_confirmed",
        }
    }
}

pub(super) struct NewRound {
    document: OrderedObject,
    permits: OrderedObject,
    attempts: OrderedObject,
    baseline: Option<OrderedObject>,
    previous_attempt: String,
    permit_id: String,
    source: &'static str,
    observed_version: i64,
    pub(super) before_hash: String,
}

impl NewRound {
    pub(super) fn open(
        root: &Dir,
        scope_hash: &str,
        scope: &PublicationScope,
        snapshot: &Snapshot<'_>,
        allow_repeat: bool,
    ) -> Result<Self, String> {
        let dir = child(root, scope_hash)?.ok_or(INVALID)?;
        let raw: Box<RawValue> = read_json(Some(&dir), "state.json")?.ok_or(INVALID)?;
        let prior: Value = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
        let document: OrderedObject = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
        let stored_scope: Box<RawValue> = document.read("scope")?;
        if prior["schema"] != 1
            || legacy_bytes(&stored_scope)? != serde_json::to_vec(scope).map_err(|_| INVALID)?
        {
            return Err(INVALID.into());
        }
        let latest = latest_attempt(&prior)?.ok_or(INVALID)?;
        let effective = latest_effective_attempt(&prior)?;
        let resumes_aborted = latest["state"] == "aborted"
            && effective.is_none()
            && prior["baseline"].is_null()
            && !has_unsettled_attempts(&prior)?;
        if !resumes_aborted && !allow_repeat {
            return Err("已有发布许可或尝试，请核对原记录".into());
        }
        if !resumes_aborted
            && !allows_new_round(
                &prior,
                snapshot.status,
                Some(snapshot.publish_time_ms),
                snapshot.observed_version,
            )?
        {
            return Err("原尝试尚未同步，或飞书记录未超过发布水位线".into());
        }
        let previous_attempt = latest["attemptId"].as_str().ok_or(INVALID)?;
        let observed_version = snapshot
            .observed_version
            .filter(|version| valid_version(*version))
            .ok_or(INVALID)?;
        let baseline = if effective.is_some_and(|attempt| attempt["state"] == "published")
            && prior["baseline"].is_object()
        {
            Some(document.read("baseline")?)
        } else {
            None
        };
        let source = if baseline.is_some() {
            "baseline"
        } else {
            "manual"
        };
        let permit_id = digest(
            &serde_json::to_vec(&(scope, source, previous_attempt, observed_version))
                .map_err(|_| WRITE)?,
        );
        if prior["permits"].get(&permit_id).is_some() {
            return Err("该飞书版本的发布许可已使用".into());
        }
        Ok(Self {
            permits: document.read("permits")?,
            attempts: document.read("attempts")?,
            document,
            baseline,
            previous_attempt: previous_attempt.to_owned(),
            permit_id,
            source,
            observed_version,
            before_hash: digest(&legacy_bytes(&raw)?),
        })
    }

    pub(super) fn encode(
        &self,
        snapshot: &Snapshot<'_>,
        receipt: &Receipt,
        created_at: i64,
        events: &[Value],
        browser_origin: Option<&BrowserOrigin>,
        preflight_failure: Option<AccountPreflightFailure>,
    ) -> Result<Vec<u8>, String> {
        let mut document = self.document.clone();
        let mut permits = self.permits.clone();
        let mut attempts = self.attempts.clone();
        let mut permit = json!({
            "permitId": self.permit_id,
            "round": permits.0.len() + 1,
            "source": self.source,
            "previousAttemptId": self.previous_attempt,
            "observedVersion": self.observed_version,
            "issuedAt": created_at,
            "attemptId": receipt.attempt_id
        });
        if let Some(mut baseline) = self.baseline.clone() {
            permit["baselineVersion"] = baseline.read("version")?;
            permit["baselineAttemptId"] = baseline.read("attemptId")?;
            if receipt.state != State::Aborted {
                baseline.set("consumedByPermit", &self.permit_id)?;
                document.replace("baseline", &baseline)?;
            }
        }
        permits.set(&self.permit_id, &permit)?;
        attempts.set(
            &receipt.attempt_id,
            &Attempt {
                receipt,
                permit_id: &self.permit_id,
                snapshot,
                created_at,
                events,
                sync: json!({"state":"pending"}),
                browser_origin,
                preflight_failure: preflight_failure
                    .map(|failure| json!({"code": failure.code(), "reason": failure.reason()})),
            },
        )?;
        document.replace("currentPermitId", &self.permit_id)?;
        document.replace("permits", &permits)?;
        document.replace("attempts", &attempts)?;
        legacy_bytes(&to_raw_value(&document).map_err(|_| WRITE)?)
    }
}

impl Facts {
    pub(in crate::backend::publishing::schedule_scan) fn record_final_outcome(
        &self,
        app_data: &Path,
        scope_hash: &str,
        expected: &SavedReceipt,
        outcome: FinalOutcome,
        guard: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let task_id = expected
            .task_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or(INVALID)?;
        if !matches!(
            expected.state.as_str(),
            "accepted" | "unknown" | "submitting"
        ) {
            return Err("当前发布尝试不能保存渠道终态".into());
        }
        if !expected.sync["feishuWrite"].is_null() {
            return Err("飞书原发布中回写结果待核对，请先恢复原回写".into());
        }
        self.edit_current_receipt(app_data, scope_hash, expected, |raw, _checkpoint| {
            let bytes = append_outcome(raw, &expected.attempt_id, task_id, outcome)?;
            guard()?;
            Ok(Some(bytes))
        })
    }

    fn edit_current_receipt(
        &self,
        app_data: &Path,
        scope_hash: &str,
        expected: &SavedReceipt,
        edit: impl FnOnce(
            &RawValue,
            &mut dyn FnMut(&[u8]) -> Result<(), String>,
        ) -> Result<Option<Vec<u8>>, String>,
    ) -> Result<(), String> {
        if !hash_name(scope_hash) {
            return Err(INVALID.into());
        }
        let root = self.attempts.as_ref().ok_or(INVALID)?;
        if !root_is_current(app_data, root)? {
            return Err(WRITE.into());
        }
        let (scope, _) = read_current(root, scope_hash, expected)?;
        let retired = directory(root, "retired-locks")?;
        let owner = acquire(root, &retired, &scope)?;
        let next = (|| {
            let (latest_scope, raw) = read_current(root, scope_hash, expected)?;
            if latest_scope != scope || !root_is_current(app_data, root)? {
                return Err(WRITE.into());
            }
            let fields: OrderedObject = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            let stored_scope: Box<RawValue> = fields.read("scope")?;
            if legacy_bytes(&stored_scope)? != serde_json::to_vec(&scope).map_err(|_| INVALID)? {
                return Err("发布归属无法按旧版格式核对".into());
            }
            let normalized_before = legacy_bytes(&raw)?;
            Ok((digest(&normalized_before), raw))
        })();
        let (mut before, raw) = match next {
            Ok(updated) => updated,
            Err(error) => {
                release(root, &retired, &owner)?;
                return Err(error);
            }
        };
        let mut interrupted_write = false;
        let edited = edit(&raw, &mut |bytes| {
            interrupted_write = true;
            save(
                root,
                &retired,
                scope_hash,
                &scope,
                &owner,
                Some(before.clone()),
                bytes,
            )?;
            before = digest(bytes);
            interrupted_write = false;
            Ok(())
        });
        let bytes = match edited {
            Ok(bytes) => bytes,
            Err(error) => {
                if !interrupted_write {
                    release(root, &retired, &owner)?;
                }
                return Err(error);
            }
        };
        if let Some(bytes) = bytes {
            save(
                root,
                &retired,
                scope_hash,
                &scope,
                &owner,
                Some(before),
                &bytes,
            )?;
        }
        release(root, &retired, &owner)
    }
}

fn read_current(
    root: &Dir,
    scope_hash: &str,
    expected: &SavedReceipt,
) -> Result<(PublicationScope, Box<RawValue>), String> {
    let dir = child(root, scope_hash)?.ok_or(INVALID)?;
    let raw: Box<RawValue> = read_json(Some(&dir), "state.json")?.ok_or(INVALID)?;
    let document: Value = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
    let scope: PublicationScope =
        serde_json::from_value(document["scope"].clone()).map_err(|_| INVALID)?;
    let attempt = latest_attempt(&document)?.ok_or(INVALID)?;
    if document["schema"] != 1
        || scope.digest()? != scope_hash
        || digest(raw.get().as_bytes()) != expected.revision
        || attempt["attemptId"] != expected.attempt_id
        || attempt["state"] != expected.state
        || attempt["taskId"].as_str() != expected.task_id.as_deref()
    {
        return Err("原发布尝试或任务号已变化，请重新核对".into());
    }
    Ok((scope, raw))
}

fn append_outcome(
    raw: &RawValue,
    attempt_id: &str,
    task_id: &str,
    outcome: FinalOutcome,
) -> Result<Vec<u8>, String> {
    let mut document: OrderedObject = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
    let mut attempts: OrderedObject = document.read("attempts")?;
    let mut attempt: OrderedObject = attempts.read(attempt_id)?;
    let mut events: Vec<Box<RawValue>> = attempt.read("events")?;
    let state = outcome.state();
    let mut event = json!({"state":state,"at":now_ms(),"taskId":task_id});
    if matches!(outcome, FinalOutcome::Failed) {
        event["reason"] = json!(super::FAILED_TASK);
    }
    events.push(to_raw_value(&event).map_err(|_| WRITE)?);
    attempt.replace("state", state)?;
    attempt.replace("events", &events)?;
    mark_final_sync_pending(&mut attempt)?;
    attempts.replace(attempt_id, &attempt)?;
    document.replace("attempts", &attempts)?;
    legacy_bytes(&to_raw_value(&document).map_err(|_| WRITE)?)
}

fn legacy_bytes(raw: &RawValue) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    write_legacy_json(raw, &mut output)?;
    Ok(output)
}

fn mark_final_sync_pending(attempt: &mut OrderedObject) -> Result<(), String> {
    let Some((_, raw)) = attempt.0.iter().find(|(name, _)| name == "sync") else {
        return Ok(());
    };
    let prior: Value = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
    if prior["state"] != "synced" {
        return Ok(());
    }
    let mut sync: OrderedObject = attempt.read("sync")?;
    sync.set("state", &"pending")?;
    attempt.replace("sync", &sync)
}

fn write_legacy_json(raw: &RawValue, output: &mut Vec<u8>) -> Result<(), String> {
    match raw.get().as_bytes().first() {
        Some(b'{') => {
            let mut fields: OrderedObject = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            // JSON.stringify orders array-index property names before other keys.
            fields.0.sort_by_key(|(key, _)| {
                key.parse::<u32>()
                    .ok()
                    .filter(|index| index.to_string() == *key)
                    .unwrap_or(u32::MAX)
            });
            output.push(b'{');
            for (index, (key, value)) in fields.0.into_iter().enumerate() {
                if index != 0 {
                    output.push(b',');
                }
                serde_json::to_writer(&mut *output, &key).map_err(|_| INVALID)?;
                output.push(b':');
                write_legacy_json(&value, output)?;
            }
            output.push(b'}');
        }
        Some(b'[') => {
            let items: Vec<Box<RawValue>> = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            output.push(b'[');
            for (index, item) in items.into_iter().enumerate() {
                if index != 0 {
                    output.push(b',');
                }
                write_legacy_json(&item, output)?;
            }
            output.push(b']');
        }
        _ => {
            let parsed: Value = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            let canonical = match parsed {
                Value::Number(number) => {
                    let integer = number
                        .as_f64()
                        .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
                        .ok_or("账本含超出旧版发布事实范围的数值，已保留原记录")?
                        as i64;
                    Value::from(integer)
                }
                value => value,
            };
            serde_json::to_writer(output, &canonical).map_err(|_| INVALID)?;
        }
    }
    Ok(())
}

// Legacy lock recovery hashes JSON.stringify(parsedState). Keep existing keys
// and untouched subtrees in their original order when appending an outcome.
#[derive(Clone)]
struct OrderedObject(Vec<(String, Box<RawValue>)>);

impl OrderedObject {
    fn read<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<T, String> {
        let (_, value) = self
            .0
            .iter()
            .find(|(field, _)| field == key)
            .ok_or(INVALID)?;
        serde_json::from_str(value.get()).map_err(|_| INVALID.into())
    }

    fn replace(&mut self, key: &str, value: &(impl Serialize + ?Sized)) -> Result<(), String> {
        let (_, current) = self
            .0
            .iter_mut()
            .find(|(field, _)| field == key)
            .ok_or(INVALID)?;
        *current = to_raw_value(value).map_err(|_| WRITE)?;
        Ok(())
    }

    fn set(&mut self, key: &str, value: &(impl Serialize + ?Sized)) -> Result<(), String> {
        let encoded = to_raw_value(value).map_err(|_| WRITE)?;
        if let Some((_, current)) = self.0.iter_mut().find(|(field, _)| field == key) {
            *current = encoded;
        } else {
            self.0.push((key.to_owned(), encoded));
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for OrderedObject {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        struct Fields;
        impl<'de> Visitor<'de> for Fields {
            type Value = OrderedObject;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an ordered publication record")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut fields = Vec::new();
                let mut keys = std::collections::HashSet::new();
                while let Some((key, value)) = map.next_entry::<String, Box<RawValue>>()? {
                    if !keys.insert(key.clone()) {
                        return Err(de::Error::custom("duplicate publication field"));
                    }
                    fields.push((key, value));
                }
                Ok(OrderedObject(fields))
            }
        }
        input.deserialize_map(Fields)
    }
}

impl Serialize for OrderedObject {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (key, value) in &self.0 {
            map.serialize_entry(key, value)?;
        }
        map.end()
    }
}

#[cfg(test)]
#[test]
fn final_outcome_keeps_legacy_attempt_order_and_fields() {
    let raw: Box<RawValue> = serde_json::from_str(r#"{"schema":1,"scope":{"baseToken":"app","tableId":"table","recordId":"record","platform":"xiaohongshu"},"attempts":{"z-earlier":{"state":"failed_confirmed","futureField":{"z":1,"a":2}},"a-current":{"taskId":"task","state":"accepted","events":[{"state":"accepted","at":1}],"sync":{"state":"pending"}}}}"#).unwrap();
    let bytes = append_outcome(&raw, "a-current", "task", FinalOutcome::Failed).unwrap();
    let rendered = String::from_utf8(bytes).unwrap();
    assert!(rendered.contains(r#""attempts":{"z-earlier":{"state":"failed_confirmed","futureField":{"z":1,"a":2}},"a-current":{"taskId":"task","state":"failed_confirmed""#));
    assert!(rendered.contains(r#""scope":{"baseToken":"app","tableId":"table","recordId":"record","platform":"xiaohongshu"}"#));
    let result: Value = serde_json::from_str(&rendered).unwrap();
    assert_eq!(
        result["attempts"]["a-current"]["events"][1]["taskId"],
        "task"
    );
    assert_eq!(result["attempts"]["a-current"]["sync"]["state"], "pending");
    let formatted: Box<RawValue> = serde_json::from_str(
        r#"{"value" : [1.0, -0.0, 3e2, "\u897f", "\/"], "2": true, "1": null, "01":5}"#,
    )
    .unwrap();
    assert_eq!(
        String::from_utf8(legacy_bytes(&formatted).unwrap()).unwrap(),
        r#"{"1":null,"2":true,"value":[1,0,300,"西","/"],"01":5}"#
    );
}
