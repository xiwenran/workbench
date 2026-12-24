use crate::file_identity::export_directory_is_current;
use super::{child, optional_json, Facts, ScanSource};
use crate::{
    backend::{
        publishing::{
            feishu::PublicationScope, read_anchored_json, read_json,
            yixiaoer::submission::AccountPreflightFailure,
        },
    },
    file_identity::identify,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde::{Deserialize, Serialize};
use serde_json::{json, value::RawValue, Value};
use sha2::{Digest, Sha256};
use std::{io::ErrorKind, path::Path};
use time::OffsetDateTime;
use uuid::Uuid;

const BUSY: &str = "发布事实正在写入或等待恢复，请核对原尝试";
const WRITE: &str = "发布事实无法安全保存，请核对原尝试";
const INVALID: &str = "原发布事实格式无效，请核对原尝试";
const ATTEMPTS: &str = "publish-attempts";
const LOCK: &str = "mutation.lock";

mod outcome;
pub(super) use outcome::recovery::{check_retry_basis, RetryEvidence, RetryRound};
use outcome::NewRound;
pub(super) use outcome::{FinalOutcome, SyncBasis};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot<'a> {
    pub(super) status: &'a str,
    pub(super) publish_time_ms: i64,
    pub(super) account_id: &'a str,
    pub(super) account_name: &'a str,
    pub(super) content_hash: &'a str,
    pub(super) observed_version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) preparation_id: Option<&'a str>,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum State {
    Submitting,
    Accepted,
    Unknown,
    FailedConfirmed,
    Published,
    #[serde(rename = "aborted")]
    Aborted,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    attempt_id: String,
    state: State,
    task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(PartialEq, Eq)]
pub(super) struct SavedReceipt {
    pub(super) attempt_id: String,
    pub(super) state: String,
    pub(super) task_id: Option<String>,
    pub(super) created_at: Option<i64>,
    pub(super) browser_origin: Option<BrowserOrigin>,
    pub(super) snapshot: Value,
    pub(super) sync: Value,
    pub(super) reason: Option<String>,
    pub(super) revision: String,
}

impl SavedReceipt {
    pub(super) fn view(&self) -> Value {
        json!({"attemptId":self.attempt_id,"state":self.state,"taskId":self.task_id,"reason":self.reason})
    }
}

pub(super) enum WireReceipt {
    Accepted(String),
    Rejected {
        http_status: u16,
        code: &'static str,
        reason: String,
    },
    Unknown,
    UnknownWithReason(String),
    Found {
        task_id: String,
        state: State,
    },
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct BrowserOrigin {
    pub(super) preparation_id: String,
    pub(super) binding_id: String,
    pub(super) profile_id: String,
}

impl BrowserOrigin {
    #[allow(dead_code)]
    pub(super) fn for_binding(preparation: &str, binding: &Value) -> Result<Self, String> {
        Ok(Self {
            preparation_id: preparation.into(),
            binding_id: binding["id"].as_str().ok_or("原比特绑定编号缺失")?.into(),
            profile_id: binding["profileId"]
                .as_str()
                .ok_or("原比特窗口编号缺失")?
                .into(),
        })
    }
}

impl Facts {
    pub(super) fn has_attempt_state(&self, scope_hash: &str) -> Result<bool, String> {
        if !hash_name(scope_hash) {
            return Err(INVALID.into());
        }
        let Some(root) = &self.attempts else {
            return Ok(false);
        };
        Ok(child(root, scope_hash)?.is_some())
    }

    pub(super) fn saved_receipt(
        &self,
        scope_hash: &str,
        platform: &str,
        record_id: &str,
        account_id: &str,
        account: &str,
        preparation_id: Option<&str>,
    ) -> Result<Option<SavedReceipt>, String> {
        if !hash_name(scope_hash) {
            return Err(INVALID.into());
        }
        let Some(root) = &self.attempts else {
            return Ok(None);
        };
        if is_scope_locked_by_mutation(root, scope_hash)? {
            return Err(BUSY.into());
        }
        let Some(dir) = child(root, scope_hash)? else {
            return Ok(None);
        };
        let raw: Box<RawValue> = read_json(Some(&dir), "state.json")?.ok_or(INVALID)?;
        let state: Value = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
        let scope: PublicationScope =
            serde_json::from_value(state["scope"].clone()).map_err(|_| INVALID)?;
        if state["schema"] != 1
            || scope.digest()? != scope_hash
            || scope.platform != platform
            || state["scope"]["recordId"] != record_id
        {
            return Err(INVALID.into());
        }
        let attempts = validated_attempts(&state)?;
        let latest = pointed_attempt(&state, attempts)?;
        let selected = if let Some(id) = preparation_id {
            let matches = |attempt: &Value| attempt["snapshot"]["preparationId"] == id;
            latest
                .filter(|attempt| matches(attempt))
                .or_else(|| {
                    attempts
                        .values()
                        .filter(|attempt| matches(attempt))
                        .max_by_key(|attempt| {
                            let permit = attempt["permitId"].as_str().unwrap_or_default();
                            state["permits"][permit]["round"].as_u64()
                        })
                })
                .or_else(|| {
                    latest.filter(|attempt| attempt["snapshot"].get("preparationId").is_none())
                })
        } else {
            latest
        };
        if is_scope_locked_by_mutation(root, scope_hash)? {
            return Err(BUSY.into());
        }
        let Some(attempt) = selected else {
            return Ok(None);
        };
        let attempt_id = attempt["attemptId"].as_str().ok_or(INVALID)?;
        if attempt["snapshot"]["accountId"] != account_id
            || attempt["snapshot"]["accountName"] != account
        {
            return Err("原发布回执与所选账号不一致".into());
        }
        let task_id = match &attempt["taskId"] {
            Value::Null => None,
            Value::String(id) if !id.is_empty() => Some(id.clone()),
            _ => return Err(INVALID.into()),
        };
        Ok(Some(SavedReceipt {
            attempt_id: attempt_id.to_owned(),
            state: attempt["state"].as_str().ok_or(INVALID)?.to_owned(),
            task_id,
            created_at: attempt["createdAt"].as_i64(),
            browser_origin: attempt
                .get("browserOrigin")
                .map(|value| serde_json::from_value(value.clone()).map_err(|_| INVALID.to_owned()))
                .transpose()?,
            snapshot: attempt["snapshot"].clone(),
            sync: attempt["sync"].clone(),
            reason: receipt_reason(attempt),
            revision: digest(raw.get().as_bytes()),
        }))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PermitId<'a> {
    scope: &'a PublicationScope,
    source: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitialPermit<'a> {
    permit_id: &'a str,
    round: u8,
    source: &'static str,
    issued_at: i64,
    attempt_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Attempt<'a> {
    #[serde(flatten)]
    receipt: &'a Receipt,
    permit_id: &'a str,
    snapshot: &'a Snapshot<'a>,
    created_at: i64,
    events: &'a [Value],
    sync: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    browser_origin: Option<&'a BrowserOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preflight_failure: Option<Value>,
}

// Keep the JSON member order of the Electron store, including the nested scope.
// Its lock recovery compares SHA-256 of JSON.stringify(parsedState).
fn encode(
    scope: &PublicationScope,
    permit_id: &str,
    snapshot: &Snapshot<'_>,
    receipt: &Receipt,
    created_at: i64,
    events: &[Value],
    browser_origin: Option<&BrowserOrigin>,
    preflight_failure: Option<AccountPreflightFailure>,
) -> Result<Vec<u8>, String> {
    use std::collections::BTreeMap;
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Document<'a> {
        schema: u8,
        scope: &'a PublicationScope,
        current_permit_id: &'a str,
        permits: BTreeMap<&'a str, InitialPermit<'a>>,
        attempts: BTreeMap<&'a str, Attempt<'a>>,
    }
    let attempt_id = &receipt.attempt_id;
    serde_json::to_vec(&Document {
        schema: 1,
        scope,
        current_permit_id: permit_id,
        permits: BTreeMap::from([(
            permit_id,
            InitialPermit {
                permit_id,
                round: 1,
                source: "initial",
                issued_at: created_at,
                attempt_id,
            },
        )]),
        attempts: BTreeMap::from([(
            attempt_id.as_str(),
            Attempt {
                receipt,
                permit_id,
                snapshot,
                created_at,
                events,
                sync: json!({"state":"pending"}),
                browser_origin,
                preflight_failure: preflight_failure
                    .map(|failure| json!({"code": failure.code(), "reason": failure.reason()})),
            },
        )]),
    })
    .map_err(|_| WRITE.into())
}

/// The caller supplies fresh project, account and source checks and a bounded,
/// single-request POST. The shared lock spans the durable claim and receipt.
#[cfg(test)]
pub(super) fn submit_once(
    app_data: &Path,
    project: &Dir,
    project_id: &str,
    source: &ScanSource,
    record_id: &str,
    snapshot: Snapshot<'_>,
    preflight: impl Fn() -> Result<(), String>,
    before_wire: impl FnOnce() -> Result<(), String>,
    post: impl FnOnce() -> Option<String>,
) -> Result<Receipt, String> {
    submit_observed(
        app_data,
        project,
        project_id,
        source,
        record_id,
        snapshot,
        None,
        preflight,
        before_wire,
        || Ok(()),
        || Ok(post()),
    )
}

pub(super) fn submit_observed(
    app_data: &Path,
    project: &Dir,
    project_id: &str,
    source: &ScanSource,
    record_id: &str,
    snapshot: Snapshot<'_>,
    browser_origin: Option<&BrowserOrigin>,
    preflight: impl Fn() -> Result<(), String>,
    before_claim: impl FnOnce() -> Result<(), String>,
    before_wire: impl FnOnce() -> Result<(), String>,
    post: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Receipt, String> {
    submit_receipted(
        app_data,
        project,
        project_id,
        source,
        record_id,
        snapshot,
        browser_origin,
        preflight,
        before_claim,
        before_wire,
        || post().map(|id| id.map_or(WireReceipt::Unknown, WireReceipt::Accepted)),
    )
}

pub(super) fn submit_receipted(
    app_data: &Path,
    project: &Dir,
    project_id: &str,
    source: &ScanSource,
    record_id: &str,
    snapshot: Snapshot<'_>,
    browser_origin: Option<&BrowserOrigin>,
    preflight: impl Fn() -> Result<(), String>,
    before_claim: impl FnOnce() -> Result<(), String>,
    before_wire: impl FnOnce() -> Result<(), String>,
    post: impl FnOnce() -> Result<WireReceipt, String>,
) -> Result<Receipt, String> {
    submit_checked(
        app_data,
        project,
        project_id,
        source,
        record_id,
        snapshot,
        browser_origin,
        preflight,
        || before_claim().map(|_| None),
        before_wire,
        post,
    )
}

pub(super) fn submit_checked(
    app_data: &Path,
    project: &Dir,
    project_id: &str,
    source: &ScanSource,
    record_id: &str,
    snapshot: Snapshot<'_>,
    browser_origin: Option<&BrowserOrigin>,
    preflight: impl Fn() -> Result<(), String>,
    before_claim: impl FnOnce() -> Result<Option<AccountPreflightFailure>, String>,
    before_wire: impl FnOnce() -> Result<(), String>,
    post: impl FnOnce() -> Result<WireReceipt, String>,
) -> Result<Receipt, String> {
    submit_round(
        app_data,
        project,
        project_id,
        source,
        record_id,
        snapshot,
        browser_origin,
        preflight,
        before_claim,
        before_wire,
        post,
        false,
    )
}

pub(super) fn submit_new_round(
    app_data: &Path,
    project: &Dir,
    project_id: &str,
    source: &ScanSource,
    record_id: &str,
    snapshot: Snapshot<'_>,
    browser_origin: Option<&BrowserOrigin>,
    preflight: impl Fn() -> Result<(), String>,
    before_claim: impl FnOnce() -> Result<Option<AccountPreflightFailure>, String>,
    before_wire: impl FnOnce() -> Result<(), String>,
    post: impl FnOnce() -> Result<WireReceipt, String>,
) -> Result<Receipt, String> {
    if source.platform.key() != "xiaohongshu" || browser_origin.is_some() {
        return Err("只有蚁小二小红书图文支持新一轮发布".into());
    }
    submit_round(
        app_data,
        project,
        project_id,
        source,
        record_id,
        snapshot,
        browser_origin,
        preflight,
        before_claim,
        before_wire,
        post,
        true,
    )
}

fn submit_round(
    app_data: &Path,
    project: &Dir,
    project_id: &str,
    source: &ScanSource,
    record_id: &str,
    snapshot: Snapshot<'_>,
    browser_origin: Option<&BrowserOrigin>,
    preflight: impl Fn() -> Result<(), String>,
    before_claim: impl FnOnce() -> Result<Option<AccountPreflightFailure>, String>,
    before_wire: impl FnOnce() -> Result<(), String>,
    post: impl FnOnce() -> Result<WireReceipt, String>,
    new_round: bool,
) -> Result<Receipt, String> {
    let now = now_ms();
    if snapshot.status != "待发布"
        || !(1..=now).contains(&snapshot.publish_time_ms)
        || snapshot.account_id.trim().is_empty()
        || snapshot.account_name.trim().is_empty()
        || !hash_name(snapshot.content_hash)
    {
        return Err("发布快照未到期或不可核对".into());
    }
    let scope = source.publication_scope(record_id);
    let key = scope.digest()?;
    let root = root(app_data)?;
    let retired = directory(&root, "retired-locks")?;
    let permit_id = digest(
        &serde_json::to_vec(&PermitId {
            scope: &scope,
            source: "initial",
        })
        .map_err(|_| WRITE)?,
    );
    let mut receipt = Receipt {
        attempt_id: Uuid::new_v4().to_string(),
        state: State::Submitting,
        task_id: None,
        reason: None,
    };
    let lock = acquire(&root, &retired, &scope)?;
    let available = (|| {
        let facts = Facts::open(app_data, project, project_id)?;
        let prior = if new_round || child(&root, &key)?.is_some() {
            if facts.legacy {
                return Err("存在旧版发布事实，请核对原记录".into());
            }
            Some(NewRound::open(&root, &key, &scope, &snapshot, new_round)?)
        } else {
            if facts.prior_record(source, record_id)?.is_some() {
                return Err("已有发布许可或尝试，请核对原记录".into());
            }
            None
        };
        if duplicate_content(&root, &scope, snapshot.content_hash, browser_origin, now)? {
            return Err("已有发布许可、尝试或相同内容，请核对原记录".into());
        }
        preflight()?;
        // Confirm the remote Feishu version before claiming the attempt for Yixiaoer.
        // The durable attempt is still saved before the provider call.
        Ok((prior, before_claim()?))
    })();
    let (prior, failure) = match available {
        Ok(result) => result,
        Err(error) => {
            release(&root, &retired, &lock)?;
            return Err(error);
        }
    };
    if let Some(failure) = failure {
        receipt.state = State::FailedConfirmed;
        receipt.reason = Some(failure.reason().into());
    }
    let mut event = json!({"state": receipt.state, "at": now});
    if let Some(reason) = &receipt.reason {
        event["reason"] = json!(reason);
    }
    let mut events = vec![event];
    let encode_round = |receipt: &Receipt, events: &[Value], failure| match &prior {
        Some(round) => round.encode(&snapshot, receipt, now, events, browser_origin, failure),
        None => encode(
            &scope,
            &permit_id,
            &snapshot,
            receipt,
            now,
            events,
            browser_origin,
            failure,
        ),
    };
    let initial = match encode_round(&receipt, &events, failure) {
        Ok(bytes) => bytes,
        Err(error) => {
            release(&root, &retired, &lock)?;
            return Err(error);
        }
    };
    let before_hash = prior.as_ref().map(|round| round.before_hash.clone());
    save(&root, &retired, &key, &scope, &lock, before_hash, &initial)?;
    if !root_is_current(app_data, &root)? {
        return Err(WRITE.into());
    }
    if failure.is_some() {
        release(&root, &retired, &lock)?;
        return Ok(receipt);
    }
    let outcome = match before_wire() {
        Ok(()) => {
            let result = preflight().and_then(|_| post());
            events.push(wire_event(&root, &mut receipt, &result)?);
            result.map(|_| ())
        }
        Err(error) => {
            events.push(abort_event(&mut receipt, &error));
            Err(error)
        }
    };
    let updated = encode_round(&receipt, &events, None)?;
    save(
        &root,
        &retired,
        &key,
        &scope,
        &lock,
        Some(digest(&initial)),
        &updated,
    )?;
    release(&root, &retired, &lock)?;
    outcome.map(|_| receipt)
}

fn checked_task(root: &Dir, id: &str) -> Result<bool, String> {
    Ok(!id.is_empty()
        && id.len() <= 512
        && !id.chars().any(char::is_whitespace)
        && !id.chars().any(char::is_control)
        && !existing_attempt(root, |_, attempt| attempt["taskId"] == id)?)
}

const FAILED_TASK: &str = "蚁小二确认原任务发布失败";
const SUBMISSION_DIAGNOSTIC: &str = "yixiaoer-submit-diagnostic";

fn receipt_reason(attempt: &Value) -> Option<String> {
    attempt["preflightFailure"]["reason"]
        .as_str()
        .or_else(|| {
            attempt["events"]
                .as_array()?
                .iter()
                .rev()
                .find_map(|event| {
                    if event["state"] == "failed_confirmed" {
                        return event["rejection"]["message"]
                            .as_str()
                            .or_else(|| event["reason"].as_str());
                    }
                    if event["state"] == "aborted" && attempt["state"] == "aborted" {
                        return event["reason"].as_str();
                    }
                    // Older unknown events can contain raw provider errors.
                    if attempt["state"] == "unknown"
                        && event["state"] == "unknown"
                        && event["reasonSource"] == SUBMISSION_DIAGNOSTIC
                    {
                        return event["reason"].as_str();
                    }
                    None
                })
        })
        .filter(|reason| !reason.is_empty())
        .map(str::to_owned)
}

fn abort_event(receipt: &mut Receipt, error: &str) -> Value {
    receipt.state = State::Aborted;
    receipt.reason = Some(error.into());
    json!({"state":receipt.state,"at":now_ms(),"taskId":receipt.task_id,"reason":error})
}

fn wire_event(
    root: &Dir,
    receipt: &mut Receipt,
    outcome: &Result<WireReceipt, String>,
) -> Result<Value, String> {
    let mut event = json!({"at":now_ms()});
    receipt.state = match outcome {
        Ok(WireReceipt::Accepted(id)) if checked_task(root, id)? => {
            receipt.task_id = Some(id.clone());
            State::Accepted
        }
        Ok(WireReceipt::Found { task_id, state }) if checked_task(root, task_id)? => {
            receipt.task_id = Some(task_id.clone());
            if *state == State::FailedConfirmed {
                event["reason"] = json!(FAILED_TASK);
            }
            *state
        }
        Ok(WireReceipt::Rejected {
            http_status,
            code,
            reason,
        }) => {
            event["rejectionCode"] = json!(code);
            event["rejection"] = json!({"source":"provider-rejection","httpStatus":http_status,"code":code,"message":reason});
            event["reason"] = json!(reason);
            State::FailedConfirmed
        }
        Ok(WireReceipt::UnknownWithReason(reason)) => {
            event["reason"] = json!(reason);
            event["reasonSource"] = json!(SUBMISSION_DIAGNOSTIC);
            State::Unknown
        }
        Err(error) => {
            event["reason"] = json!(error);
            State::FailedConfirmed
        }
        _ => State::Unknown,
    };
    event["state"] = json!(receipt.state);
    event["taskId"] = json!(receipt.task_id);
    receipt.reason = event["reason"].as_str().map(str::to_owned);
    Ok(event)
}

fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn hash_name(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn root(path: &Path) -> Result<Dir, String> {
    let current = Dir::open_ambient_dir(path, cap_std::ambient_authority()).map_err(|_| WRITE)?;
    let handle = current.try_clone().map_err(|_| WRITE)?.into_std_file();
    let identity = identify(&handle).map_err(|_| WRITE)?;
    if !export_directory_is_current(path, &identity) {
        return Err(WRITE.into());
    }
    let storage = directory(&directory(&current, "zhifa")?, "publish-facts")?;
    let attempts = directory(&storage, ATTEMPTS)?;
    if !root_is_current(path, &attempts)? {
        return Err(WRITE.into());
    }
    Ok(attempts)
}

fn root_is_current(path: &Path, attempts: &Dir) -> Result<bool, String> {
    let handle = attempts.try_clone().map_err(|_| WRITE)?.into_std_file();
    let attempts_identity = identify(&handle).map_err(|_| WRITE)?;
    Ok(export_directory_is_current(
        &path.join("zhifa").join("publish-facts").join(ATTEMPTS),
        &attempts_identity,
    ))
}

fn directory(parent: &Dir, name: &str) -> Result<Dir, String> {
    match parent.create_dir(name) {
        Ok(()) => sync_dir(parent)?,
        Err(err) if err.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err(WRITE.into()),
    }
    child(parent, name)?.ok_or_else(|| WRITE.into())
}

fn sync_dir(dir: &Dir) -> Result<(), String> {
    crate::file_identity::sync_directory(dir).map_err(|_| WRITE.into())
}

fn stage(dir: &Dir, name: &str, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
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
    let mut file = dir.open_with(name, &options).map_err(|_| WRITE)?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| WRITE.into())
}

fn is_scope_locked_by_mutation(root: &Dir, scope_hash: &str) -> Result<bool, String> {
    if !super::exists(root, LOCK)? {
        return Ok(false);
    }
    match optional_json(Some(root), LOCK) {
        Ok(None) => Ok(false),
        Ok(Some(lock)) => {
            if let Ok(locked_scope) =
                serde_json::from_value::<PublicationScope>(lock["scope"].clone())
            {
                if let Ok(digest) = locked_scope.digest() {
                    return Ok(digest == scope_hash);
                }
            }
            Ok(true)
        }
        Err(_) => Ok(true),
    }
}

fn acquire(root: &Dir, retired: &Dir, scope: &PublicationScope) -> Result<String, String> {
    let owner = Uuid::new_v4().to_string();
    match root.symlink_metadata(LOCK) {
        Ok(_) => return Err(BUSY.into()),
        Err(error) if error.kind() == ErrorKind::NotFound => (),
        Err(_) => return Err(WRITE.into()),
    }
    // The Electron writer retains the hard link in retired-locks after creating the origin.
    let read_origin = || read_anchored_json::<Value>(Some(root), "lock-origin.json", 2);
    if read_origin()?.is_none() {
        let staged = format!("{owner}.origin.tmp");
        stage(
            retired,
            &staged,
            &serde_json::to_vec(&json!({"id": Uuid::new_v4().to_string()})).map_err(|_| WRITE)?,
        )?;
        let result = retired.hard_link(&staged, root, "lock-origin.json");
        retired.remove_file(staged).map_err(|_| WRITE)?;
        match result {
            Ok(()) => sync_dir(root)?,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
            Err(_) => return Err(WRITE.into()),
        }
    }
    let origin = read_origin()?.ok_or(INVALID)?;
    let origin = origin["id"]
        .as_str()
        .filter(|id| Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == *id))
        .ok_or(INVALID)?;
    let staged = format!("{owner}.lock");
    #[derive(Serialize)]
    struct Lock<'a> {
        schema: u8,
        origin: &'a str,
        owner: &'a str,
        pid: u32,
        at: i64,
        scope: &'a PublicationScope,
    }
    let lock = Lock {
        schema: 2,
        origin,
        owner: &owner,
        pid: std::process::id(),
        at: now_ms(),
        scope,
    };
    stage(
        retired,
        &staged,
        &serde_json::to_vec(&lock).map_err(|_| WRITE)?,
    )?;
    let result = retired.hard_link(&staged, root, LOCK);
    retired.remove_file(staged).map_err(|_| WRITE)?;
    match result {
        Ok(()) => sync_dir(root)?,
        Err(error) if error.kind() == ErrorKind::AlreadyExists => return Err(BUSY.into()),
        Err(_) => return Err(WRITE.into()),
    }
    Ok(owner)
}

fn release(root: &Dir, retired: &Dir, owner: &str) -> Result<(), String> {
    if optional_json(Some(root), LOCK)?.is_none_or(|value| value["owner"] != owner) {
        return Err(BUSY.into());
    }
    root.rename(LOCK, retired, format!("{owner}.json"))
        .map_err(|_| WRITE)?;
    sync_dir(retired)?;
    sync_dir(root)
}

fn save(
    root: &Dir,
    retired: &Dir,
    key: &str,
    scope: &PublicationScope,
    owner: &str,
    before_hash: Option<String>,
    data: &[u8],
) -> Result<(), String> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Journal<'a> {
        owner: &'a str,
        scope: &'a PublicationScope,
        before_hash: Option<String>,
        after_hash: String,
    }
    let journal = Journal {
        owner,
        scope,
        before_hash,
        after_hash: digest(data),
    };
    let staged_journal = format!("{owner}.transaction.tmp");
    stage(
        retired,
        &staged_journal,
        &serde_json::to_vec(&journal).map_err(|_| WRITE)?,
    )?;
    retired
        .rename(staged_journal, retired, format!("{owner}.transaction.json"))
        .map_err(|_| WRITE)?;
    sync_dir(retired)?;
    let staged_state = format!("{owner}.state.tmp");
    stage(retired, &staged_state, data)?;
    let dir = directory(root, key)?;
    retired
        .rename(staged_state, &dir, "state.json")
        .map_err(|_| WRITE)?;
    sync_dir(&dir)?;
    sync_dir(retired)
}

fn existing_attempt(
    root: &Dir,
    matches: impl Fn(&PublicationScope, &Value) -> bool,
) -> Result<bool, String> {
    for entry in root.entries().map_err(|_| INVALID)? {
        let entry = entry.map_err(|_| INVALID)?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| hash_name(name)) else {
            continue;
        };
        let dir = child(root, name)?.ok_or(INVALID)?;
        let state = optional_json(Some(&dir), "state.json")?.ok_or(INVALID)?;
        let scope: PublicationScope =
            serde_json::from_value(state["scope"].clone()).map_err(|_| INVALID)?;
        if state["schema"] != 1 || scope.digest()? != name {
            return Err(INVALID.into());
        }
        if validated_attempts(&state)?
            .values()
            .any(|attempt| matches(&scope, attempt))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

const CONTENT_WINDOW_MS: i64 = 24 * 60 * 60 * 1_000;

fn duplicate_content(
    root: &Dir,
    scope: &PublicationScope,
    content_hash: &str,
    browser_origin: Option<&BrowserOrigin>,
    now: i64,
) -> Result<bool, String> {
    let expires = scope.platform == "xiaohongshu" && browser_origin.is_none();
    existing_attempt(root, |other, attempt| {
        other != scope
            && other.platform == scope.platform
            && attempt["snapshot"]["contentHash"] == content_hash
            && match attempt["state"].as_str() {
                Some("failed_confirmed" | "aborted") => false,
                Some("published") if expires && attempt.get("browserOrigin").is_none() => attempt
                    ["createdAt"]
                    .as_i64()
                    .filter(|value| valid_version(*value))
                    .is_none_or(|at| at >= now - CONTENT_WINDOW_MS),
                _ => true,
            }
    })
}

fn terminal(attempt: &Value) -> bool {
    matches!(
        attempt["state"].as_str(),
        Some("published" | "failed_confirmed" | "aborted")
    )
}

pub(super) fn latest_attempt(state: &Value) -> Result<Option<&Value>, String> {
    let attempts = validated_attempts(state)?;
    pointed_attempt(state, attempts)
}

pub(super) fn latest_effective_attempt(state: &Value) -> Result<Option<&Value>, String> {
    effective_attempt(state, validated_attempts(state)?)
}

fn effective_attempt<'a>(
    state: &Value,
    attempts: &'a serde_json::Map<String, Value>,
) -> Result<Option<&'a Value>, String> {
    let Some(mut current) = pointed_attempt(state, attempts)? else {
        return Ok(None);
    };
    if current["state"] != "aborted" {
        return Ok(Some(current));
    }
    for _ in 0..attempts.len() {
        // A retry can have closed an earlier unknown attempt by confirming no task existed.
        let absent = current["state"] == "failed_confirmed"
            && current["taskId"].is_null()
            && current["events"]
                .as_array()
                .and_then(|events| events.last())
                .is_some_and(|event| event["recovery"]["source"] == "task-lookup-absent");
        if current["state"] != "aborted" && !absent {
            return Ok(Some(current));
        }
        let permit_id = current["permitId"].as_str().ok_or(INVALID)?;
        let permit = &state["permits"][permit_id];
        if permit["source"] == "initial" && permit["previousAttemptId"].is_null() {
            return Ok(None);
        }
        let previous_id = permit["previousAttemptId"].as_str().ok_or(INVALID)?;
        current = attempts.get(previous_id).ok_or(INVALID)?;
    }
    Err(INVALID.into())
}

fn pointed_attempt<'a>(
    state: &Value,
    attempts: &'a serde_json::Map<String, Value>,
) -> Result<Option<&'a Value>, String> {
    let Some(permit) = state["currentPermitId"].as_str() else {
        return Ok(None);
    };
    let Some(attempt_id) = state["permits"][permit]["attemptId"].as_str() else {
        return Ok(None);
    };
    let attempt = attempts.get(attempt_id).ok_or(INVALID)?;
    if attempt["permitId"] != permit {
        return Err(INVALID.into());
    }
    Ok(Some(attempt))
}

fn synced(sync: &Value) -> bool {
    sync["state"] == "synced"
        && sync["feishuWrite"].is_null()
        // Older builds could retain an intermediate sync after recording the final provider result.
        && sync["expectedStatus"] != "发布中"
}

pub(super) fn has_unsettled_attempts(state: &Value) -> Result<bool, String> {
    let attempts = validated_attempts(state)?;
    if attempts.values().any(|attempt| !terminal(attempt)) {
        return Ok(true);
    }
    match effective_attempt(state, attempts)? {
        Some(latest) => Ok(!synced(&latest["sync"])),
        None if pointed_attempt(state, attempts)?.is_some() => Ok(false),
        None => Ok(!attempts.is_empty() || !state["currentPermitId"].is_null()),
    }
}

pub(super) fn allows_new_round(
    state: &Value,
    status: &str,
    publish_time_ms: Option<i64>,
    observed_version: Option<i64>,
) -> Result<bool, String> {
    if state["scope"]["platform"] != "xiaohongshu"
        || status != "待发布"
        || !publish_time_ms.is_some_and(valid_version)
        || !observed_version.is_some_and(valid_version)
    {
        return Ok(false);
    }
    let attempts = validated_attempts(state)?;
    let Some(latest) = effective_attempt(state, attempts)? else {
        return Ok(false);
    };
    if !synced(&latest["sync"]) || attempts.values().any(|attempt| !terminal(attempt)) {
        return Ok(false);
    }
    let watermark = [
        &latest["sync"]["expectedVersion"],
        &latest["snapshot"]["observedVersion"],
        &state["baseline"]["version"],
    ]
    .into_iter()
    .filter_map(Value::as_i64)
    .filter(|version| valid_version(*version))
    .max();
    Ok(watermark.is_some_and(|watermark| observed_version.is_some_and(|v| v > watermark)))
}

fn valid_version(version: i64) -> bool {
    (1..=9_007_199_254_740_991).contains(&version)
}

pub(super) fn validated_attempts(state: &Value) -> Result<&serde_json::Map<String, Value>, String> {
    let permits = state["permits"].as_object().ok_or(INVALID)?;
    let attempts = state["attempts"].as_object().ok_or(INVALID)?;
    match state.get("currentPermitId") {
        Some(Value::Null) => (),
        Some(Value::String(id)) if permits.contains_key(id) => (),
        _ => return Err(INVALID.into()),
    }
    for (id, permit) in permits {
        if permit["permitId"] != *id
            || !matches!(
                permit["source"].as_str(),
                Some("initial" | "baseline" | "manual")
            )
            || (!permit["attemptId"].is_null()
                && permit["attemptId"]
                    .as_str()
                    .is_none_or(|id| !attempts.contains_key(id)))
        {
            return Err(INVALID.into());
        }
    }
    for (id, attempt) in attempts {
        if attempt["attemptId"] != *id
            || attempt["permitId"]
                .as_str()
                .is_none_or(|id| !permits.contains_key(id))
            || !matches!(
                attempt["state"].as_str(),
                Some(
                    "claimed"
                        | "submitting"
                        | "accepted"
                        | "unknown"
                        | "published"
                        | "failed_confirmed"
                        | "aborted"
                )
            )
        {
            return Err(INVALID.into());
        }
    }
    Ok(attempts)
}

#[cfg(test)]
#[test]
fn new_round_claims_a_unique_permit_after_each_synced_terminal_attempt() {
    use std::{cell::Cell, fs};

    for first_state in [State::FailedConfirmed, State::Published] {
        let fixture = tempfile::tempdir().unwrap();
        let data = dunce::canonicalize(fixture.path()).unwrap();
        let project = Dir::open_ambient_dir(&data, cap_std::ambient_authority()).unwrap();
        let source = ScanSource::fixture();
        let id = "reround-record";
        let scope = source.scope_hash(id).unwrap();
        let state_path = data
            .join("zhifa/publish-facts/publish-attempts")
            .join(&scope)
            .join("state.json");
        let content_hash = digest(b"unchanged title and images");
        let publish_time_ms = now_ms() - 60_000;
        let snapshot = |version, preparation_id| Snapshot {
            status: "待发布",
            publish_time_ms,
            account_id: "account",
            account_name: "示例账号",
            content_hash: &content_hash,
            observed_version: Some(version),
            preparation_id,
        };
        let parse = || serde_json::from_slice::<Value>(&fs::read(&state_path).unwrap()).unwrap();
        let facts = || Facts::open(&data, &project, "fixture-project").unwrap();
        let read_for = |preparation_id| {
            facts()
                .saved_receipt(
                    &scope,
                    "xiaohongshu",
                    id,
                    "account",
                    "示例账号",
                    preparation_id,
                )
                .unwrap()
        };
        let read_receipt = || read_for(None).unwrap();
        let synchronize = |version| {
            let original = read_receipt();
            facts()
                .sync_final_outcome(&data, &scope, &original, |_, write| {
                    write()?;
                    Ok(version)
                })
                .unwrap()
        };
        let first_preparation = "first-preparation";
        let first_binding = (first_state == State::Published).then_some(first_preparation);
        let first = submit_checked(
            &data,
            &project,
            "fixture-project",
            &source,
            id,
            snapshot(100, first_binding),
            None,
            || Ok(()),
            || Ok(None),
            || Ok(()),
            || {
                Ok(WireReceipt::Found {
                    task_id: "first-task".into(),
                    state: first_state,
                })
            },
        )
        .unwrap();
        let first_view = read_for(Some(first_preparation)).unwrap();
        assert_eq!(first_view.attempt_id, first.attempt_id);
        assert_eq!(first_view.task_id.as_deref(), Some("first-task"));
        assert_eq!(
            first_view
                .snapshot
                .get("preparationId")
                .and_then(Value::as_str),
            first_binding
        );
        let submissions = Cell::new(0);
        let reround = |version| {
            submit_new_round(
                &data,
                &project,
                "fixture-project",
                &source,
                id,
                snapshot(
                    version,
                    Some(if version == 104 {
                        "third-preparation"
                    } else {
                        "second-preparation"
                    }),
                ),
                None,
                || Ok(()),
                || Ok(None),
                || Ok(()),
                || {
                    let claimed = parse();
                    let attempt = latest_attempt(&claimed)?.unwrap();
                    assert_eq!(attempt["state"], "submitting");
                    assert_eq!(attempt["snapshot"]["observedVersion"], version);
                    submissions.set(submissions.get() + 1);
                    Ok(WireReceipt::Found {
                        task_id: format!("next-task-{version}"),
                        state: State::FailedConfirmed,
                    })
                },
            )
        };
        assert!(reround(102).is_err(), "尚未回写飞书终态");
        synchronize(101);
        assert!(reround(100).is_err(), "低于水位");
        assert!(reround(101).is_err(), "等于水位");
        let prior = parse();
        let second = reround(102).unwrap();
        assert_ne!(first.attempt_id, second.attempt_id);
        let second_view = read_for(Some("second-preparation")).unwrap();
        assert_eq!(second_view.attempt_id, second.attempt_id);
        assert_eq!(second_view.task_id.as_deref(), Some("next-task-102"));
        assert!(read_for(Some("unrelated-preparation")).is_none());
        if first_binding.is_some() {
            let old = read_for(Some(first_preparation)).unwrap();
            assert_eq!(old.attempt_id, first.attempt_id);
            assert_eq!(old.task_id.as_deref(), Some("first-task"));
            assert!(facts()
                .sync_final_outcome(&data, &scope, &old, |_, _| {
                    panic!("A historical receipt must not overwrite the new round in Feishu")
                })
                .is_err());
        } else {
            assert!(read_for(Some(first_preparation)).is_none());
        }
        let state = parse();
        assert_eq!(
            state["attempts"][&first.attempt_id],
            prior["attempts"][&first.attempt_id]
        );
        let permit = state["currentPermitId"].as_str().unwrap();
        assert_eq!(
            state["permits"][permit]["previousAttemptId"],
            first.attempt_id
        );
        assert_eq!(state["permits"][permit]["attemptId"], second.attempt_id);
        if first_state == State::Published {
            assert_eq!(state["permits"][permit]["source"], "baseline");
            assert_eq!(state["baseline"]["consumedByPermit"], permit);
            assert_eq!(state["baseline"]["version"], 101);
        } else {
            assert_eq!(state["permits"][permit]["source"], "manual");
        }
        synchronize(103);
        let third = reround(104).unwrap();
        let state = parse();
        let latest_permit = state["currentPermitId"].as_str().unwrap();
        assert_ne!(latest_permit, permit);
        assert_eq!(state["permits"][latest_permit]["round"], 3);
        assert_eq!(state["permits"][latest_permit]["source"], "manual");
        assert_eq!(
            state["permits"][latest_permit]["previousAttemptId"],
            second.attempt_id
        );
        assert_eq!(
            latest_attempt(&state).unwrap().unwrap()["attemptId"],
            third.attempt_id
        );
        assert_eq!(state["attempts"].as_object().unwrap().len(), 3);
        assert_eq!(submissions.get(), 2);
    }
}

#[cfg(test)]
#[test]
fn before_wire_reschedule_preserves_the_last_effective_publication_version() {
    use crate::backend::publishing::schedule_scan::Gate;
    use std::{cell::Cell, fs};

    for prior_state in [None, Some(State::Published), Some(State::FailedConfirmed)] {
        let fixture = tempfile::tempdir().unwrap();
        let data = dunce::canonicalize(fixture.path()).unwrap();
        let project = Dir::open_ambient_dir(&data, cap_std::ambient_authority()).unwrap();
        let source = ScanSource::fixture();
        let id = "rescheduled";
        let scope = source.scope_hash(id).unwrap();
        let hash = digest(b"note about to be rescheduled");
        let due = now_ms() - 60_000;
        let snapshot = |version, time| Snapshot {
            status: "待发布",
            publish_time_ms: time,
            account_id: "account",
            account_name: "示例账号",
            content_hash: &hash,
            observed_version: Some(version),
            preparation_id: None,
        };
        let facts = || Facts::open(&data, &project, "fixture-project").unwrap();
        let path = data
            .join("zhifa/publish-facts/publish-attempts")
            .join(&scope)
            .join("state.json");
        let read = || serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap();
        let prior = prior_state.map(|state| {
            let receipt = submit_checked(
                &data,
                &project,
                "fixture-project",
                &source,
                id,
                snapshot(100, due),
                None,
                || Ok(()),
                || Ok(None),
                || Ok(()),
                || {
                    Ok(WireReceipt::Found {
                        task_id: "original-task".into(),
                        state,
                    })
                },
            )
            .unwrap();
            let expected = facts()
                .saved_receipt(&scope, "xiaohongshu", id, "account", "示例账号", None)
                .unwrap()
                .unwrap();
            facts()
                .sync_final_outcome(&data, &scope, &expected, |_, mark| {
                    mark()?;
                    Ok(101)
                })
                .unwrap();
            (receipt.attempt_id, read())
        });
        let error = "飞书排期时间已调整，请重新扫描排期";
        let submit = if prior.is_some() {
            submit_new_round
        } else {
            submit_checked
        };
        let preflights = Cell::new(0);
        let result = submit(
            &data,
            &project,
            "fixture-project",
            &source,
            id,
            snapshot(103, due),
            None,
            || {
                preflights.set(preflights.get() + 1);
                Ok(())
            },
            || Ok(None),
            || Err(error.into()),
            || panic!("改期后禁止发出渠道 POST"),
        );
        assert_eq!(result.err().as_deref(), Some(error));
        assert_eq!(preflights.get(), 1);
        let saved = read();
        let aborted = latest_attempt(&saved).unwrap().unwrap();
        assert_eq!(aborted["state"], "aborted");
        assert_eq!(aborted["events"][0]["state"], "submitting");
        assert_eq!(aborted["events"][1]["reason"], error);
        assert!(aborted["taskId"].is_null());
        assert!(!has_unsettled_attempts(&saved).unwrap());
        let row = |version| {
            json!({
                "xiaohongshuStatus":"待发布", "xiaohongshuPublishChannel":"蚁小二",
                "contentType":"图文", "serverModifiedTime":version,
                "publishTime":OffsetDateTime::from_unix_timestamp((due + 1_000) / 1_000).unwrap()
                    .format(&time::format_description::well_known::Rfc3339).unwrap(),
            })
        };
        if let Some((id_of_prior, previous)) = prior {
            assert_eq!(
                saved["attempts"][&id_of_prior],
                previous["attempts"][&id_of_prior]
            );
            assert_eq!(
                saved["baseline"]["version"],
                previous["baseline"]["version"]
            );
            let gate = if prior_state == Some(State::Published) {
                Gate::Released
            } else {
                Gate::ConfirmedFailure
            };
            assert_eq!(facts().record(&source, id, &row(101)).unwrap(), Some(gate));
            assert_eq!(facts().record(&source, id, &row(102)).unwrap(), None);
        }
        assert_eq!(facts().record(&source, id, &row(104)).unwrap(), None);
        let next = submit_new_round(
            &data,
            &project,
            "fixture-project",
            &source,
            id,
            snapshot(104, due + 1_000),
            None,
            || Ok(()),
            || Ok(None),
            || Ok(()),
            || Ok(WireReceipt::Accepted("new-task".into())),
        )
        .unwrap();
        assert_eq!(next.task_id.as_deref(), Some("new-task"));
    }
}

#[cfg(test)]
#[test]
fn duplicate_content_checks_only_other_scopes_and_expires_published_history() {
    use crate::backend::publishing::feishu::Platform;
    use std::fs;

    let browser = BrowserOrigin {
        preparation_id: "fixture-preparation".into(),
        binding_id: "binding".into(),
        profile_id: "profile".into(),
    };
    for (platform, previous_browser, next_browser, expires) in [
        (Platform::Xiaohongshu, None, None, true),
        (Platform::Xiaohongshu, None, Some(&browser), false),
        (Platform::Xiaohongshu, Some(&browser), None, false),
        (Platform::Xiaohongshu, Some(&browser), Some(&browser), false),
        (Platform::Douyin, None, None, false),
    ] {
        let fixture = tempfile::tempdir().unwrap();
        let data = dunce::canonicalize(fixture.path()).unwrap();
        let project = Dir::open_ambient_dir(&data, cap_std::ambient_authority()).unwrap();
        let mut source = ScanSource::fixture();
        source.platform = platform;
        let initial_scope = source.publication_scope("initial");
        let other_scope = source.publication_scope("other");
        let content_hash = digest(b"same content");
        let receipt = submit_checked(
            &data,
            &project,
            "fixture-project",
            &source,
            "initial",
            Snapshot {
                status: "待发布",
                publish_time_ms: now_ms() - 60_000,
                account_id: "account",
                account_name: "示例号",
                content_hash: &content_hash,
                observed_version: Some(100),
                preparation_id: None,
            },
            previous_browser,
            || Ok(()),
            || Ok(None),
            || Ok(()),
            || {
                Ok(WireReceipt::Found {
                    task_id: "published-task".into(),
                    state: State::Published,
                })
            },
        )
        .unwrap();
        let root = root(&data).unwrap();
        let state_path = data
            .join("zhifa/publish-facts/publish-attempts")
            .join(initial_scope.digest().unwrap())
            .join("state.json");
        let mut state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
        let created_at = state["attempts"][&receipt.attempt_id]["createdAt"]
            .as_i64()
            .unwrap();
        let duplicate =
            |scope, now| duplicate_content(&root, scope, &content_hash, next_browser, now).unwrap();
        assert!(!duplicate(&initial_scope, created_at));
        assert!(duplicate(&other_scope, created_at + CONTENT_WINDOW_MS - 1));
        assert_eq!(
            duplicate(&other_scope, created_at + CONTENT_WINDOW_MS + 1),
            !expires
        );
        state["attempts"][&receipt.attempt_id]
            .as_object_mut()
            .unwrap()
            .remove("createdAt");
        fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
        assert!(duplicate(&other_scope, created_at + 2 * CONTENT_WINDOW_MS));
        let item = &mut state["attempts"][&receipt.attempt_id];
        item["createdAt"] = json!(created_at);
        item["state"] = json!("unknown");
        fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
        assert!(duplicate(&other_scope, created_at + 2 * CONTENT_WINDOW_MS));
        state["attempts"][&receipt.attempt_id]["state"] = json!("aborted");
        fs::write(&state_path, serde_json::to_vec(&state).unwrap()).unwrap();
        assert!(!duplicate(&other_scope, created_at));
    }
}

#[cfg(test)]
#[test]
fn scheduled_account_preflight_saves_only_confirmed_failures_and_syncs_the_original_reason() {
    let fixture = tempfile::tempdir().unwrap();
    let data = dunce::canonicalize(fixture.path()).unwrap();
    let project = Dir::open_ambient_dir(&data, cap_std::ambient_authority()).unwrap();
    let source = ScanSource::fixture();
    let scope = source.scope_hash("original").unwrap();
    let content = digest(b"original note");
    let submit = |observed: Result<Option<AccountPreflightFailure>, String>| {
        submit_checked(
            &data,
            &project,
            "fixture-project",
            &source,
            "original",
            Snapshot {
                status: "待发布",
                publish_time_ms: now_ms() - 60_000,
                account_id: "account",
                account_name: "原账号",
                content_hash: &content,
                observed_version: Some(100),
                preparation_id: None,
            },
            None,
            || Ok(()),
            || observed,
            || panic!("账号预检不能进入提交"),
            || panic!("账号预检不能提交"),
        )
    };
    let facts = || Facts::open(&data, &project, "fixture-project").unwrap();
    let saved = || {
        facts()
            .saved_receipt(&scope, "xiaohongshu", "original", "account", "原账号", None)
            .unwrap()
    };
    for error in ["蚁小二连接失败", "蚁小二账号登录状态待核验"] {
        assert_eq!(submit(Err(error.into())).err().as_deref(), Some(error));
        assert!(saved().is_none());
    }

    let failure = AccountPreflightFailure::LoginExpired;
    let receipt = submit(Ok(Some(failure))).unwrap();
    assert!(receipt.state == State::FailedConfirmed);
    assert_eq!(receipt.task_id, None);
    assert_eq!(receipt.reason.as_deref(), Some(failure.reason()));
    let saved_attempt = saved().unwrap();
    assert_eq!(saved_attempt.attempt_id, receipt.attempt_id);
    assert_eq!(saved_attempt.reason.as_deref(), Some(failure.reason()));
    assert_eq!(saved_attempt.sync["state"], "pending");
    assert!(submit(Ok(Some(AccountPreflightFailure::Frozen))).is_err());
    assert_eq!(saved().unwrap().attempt_id, receipt.attempt_id);
    facts()
        .sync_final_outcome(&data, &scope, &saved_attempt, |basis, mark_write| {
            assert_eq!(
                (basis.status.as_str(), basis.target, basis.version),
                ("待发布", "发布失败", 100)
            );
            assert_eq!(
                basis.failure_note,
                Some(format!("【原账号发布失败】{}", failure.reason()))
            );
            mark_write()?;
            Ok(101)
        })
        .unwrap();
    assert_eq!(saved().unwrap().sync["expectedStatus"], "发布失败");

    let before_wire_passed = std::cell::Cell::new(false);
    let result = submit_new_round(
        &data,
        &project,
        "fixture-project",
        &source,
        "original",
        Snapshot {
            status: "待发布",
            publish_time_ms: now_ms() - 60_000,
            account_id: "account",
            account_name: "原账号",
            content_hash: &content,
            observed_version: Some(102),
            preparation_id: Some("next-preparation"),
        },
        None,
        || {
            if before_wire_passed.get() {
                Err(failure.reason().into())
            } else {
                Ok(())
            }
        },
        || Ok(None),
        || {
            before_wire_passed.set(true);
            Ok(())
        },
        || panic!("Account preflight failed before POST"),
    );
    assert_eq!(result.err().as_deref(), Some(failure.reason()));
    let late_failure = saved().unwrap();
    assert_eq!(late_failure.state, "failed_confirmed");
    assert_eq!(late_failure.sync["state"], "pending");
    facts()
        .sync_final_outcome(&data, &scope, &late_failure, |basis, mark| {
            assert_eq!((basis.target, basis.version), ("发布失败", 102));
            mark()?;
            Ok(103)
        })
        .unwrap();
}

#[cfg(test)]
#[test]
fn aborted_recovery_does_not_block_rescheduling_after_confirmed_task_absence() {
    use std::fs;

    let fixture = tempfile::tempdir().unwrap();
    let data = dunce::canonicalize(fixture.path()).unwrap();
    let project = Dir::open_ambient_dir(&data, cap_std::ambient_authority()).unwrap();
    let source = ScanSource::fixture();
    let id = "retry-record";
    let scope = source.scope_hash(id).unwrap();
    let due = now_ms() - 360_000;
    let hash = digest(b"original note with no channel task");
    let snapshot = |version| Snapshot {
        status: "待发布",
        publish_time_ms: due,
        account_id: "account",
        account_name: "原账号",
        content_hash: &hash,
        observed_version: Some(version),
        preparation_id: Some("retry-preparation"),
    };
    let original = submit_checked(
        &data,
        &project,
        "fixture-project",
        &source,
        id,
        snapshot(100),
        None,
        || Ok(()),
        || Ok(None),
        || Ok(()),
        || Ok(WireReceipt::Unknown),
    )
    .unwrap();
    let path = data
        .join("zhifa/publish-facts/publish-attempts")
        .join(&scope)
        .join("state.json");
    let read = || serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap();
    let created_at = read()["attempts"][&original.attempt_id]["createdAt"]
        .as_i64()
        .unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    fs::write(
        &path,
        raw.replacen(
            &format!(r#""createdAt":{created_at}"#),
            &format!(r#""createdAt":{due}"#),
            1,
        ),
    )
    .unwrap();
    let facts = Facts::open(&data, &project, "fixture-project").unwrap();
    let expected = facts
        .saved_receipt(&scope, "xiaohongshu", id, "account", "原账号", None)
        .unwrap()
        .unwrap();
    let result = facts.submit_retry(
        &data,
        &scope,
        RetryRound {
            expected: &expected,
            evidence: RetryEvidence::Absent {
                task_list_hash: digest(b"no match"),
                checked_at: now_ms(),
            },
            snapshot: snapshot(100),
        },
        || Ok(()),
        || Err("飞书排期时间已调整，请重新扫描排期".into()),
        || panic!("The rescheduled retry must not send POST"),
    );
    assert!(result.is_err());
    let state = read();
    assert_eq!(latest_attempt(&state).unwrap().unwrap()["state"], "aborted");
    assert!(!has_unsettled_attempts(&state).unwrap());
    assert!(latest_effective_attempt(&state).unwrap().is_none());
    let next = submit_new_round(
        &data,
        &project,
        "fixture-project",
        &source,
        id,
        snapshot(101),
        None,
        || Ok(()),
        || Ok(None),
        || Ok(()),
        || Ok(WireReceipt::Accepted("rescheduled-task".into())),
    )
    .unwrap();
    assert_eq!(next.task_id.as_deref(), Some("rescheduled-task"));
}

#[cfg(test)]
#[test]
fn original_task_recovery_and_retry_preserve_history_and_fence_replays() {
    use std::cell::Cell;

    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let data = path.join("data");
    let project_path = path.join("project");
    std::fs::create_dir(&data).unwrap();
    std::fs::create_dir(&project_path).unwrap();
    let project = Dir::open_ambient_dir(&project_path, cap_std::ambient_authority()).unwrap();
    let source = ScanSource::fixture();
    let record_id = "original";
    let scope = source.scope_hash(record_id).unwrap();
    let content = digest(b"original note");
    let time = now_ms() - 360_000;
    let snapshot = |status, version| Snapshot {
        status,
        publish_time_ms: time,
        account_id: "account",
        account_name: "原账号",
        content_hash: &content,
        observed_version: Some(version),
        preparation_id: None,
    };
    let no_response = "无法建立 HTTPS 连接，请检查网络";
    let initial = submit_receipted(
        &data,
        &project,
        "fixture-project",
        &source,
        record_id,
        snapshot("待发布", 100),
        None,
        || Ok(()),
        || Ok(()),
        || Ok(()),
        || Ok(WireReceipt::UnknownWithReason(no_response.into())),
    )
    .unwrap();
    let facts = Facts::open(&data, &project, "fixture-project").unwrap();
    let saved = || {
        facts
            .saved_receipt(&scope, "xiaohongshu", record_id, "account", "原账号", None)
            .unwrap()
            .unwrap()
    };
    let unknown = saved();
    assert_eq!(unknown.state, "unknown");
    assert!(initial.state == State::Unknown);
    assert_eq!(initial.reason.as_deref(), Some(no_response));
    assert_eq!(unknown.reason.as_deref(), Some(no_response));
    assert_eq!(
        receipt_reason(&json!({"state":"unknown","events":[
            {"state":"unknown","reason":"旧记录未经筛选的服务原文"}
        ]})),
        None
    );
    let attempt_post = || panic!("不应重复提交原任务");
    assert!(facts
        .submit_retry(
            &data,
            &scope,
            RetryRound {
                expected: &unknown,
                evidence: RetryEvidence::Absent {
                    task_list_hash: digest(b"fixture pages"),
                    checked_at: now_ms()
                },
                snapshot: snapshot("待发布", 100),
            },
            || Ok(()),
            || Ok(()),
            attempt_post,
        )
        .is_err());
    facts
        .recover_task(&data, &scope, &unknown, "old-task", State::Accepted, || {
            Ok(())
        })
        .unwrap();
    let accepted = saved();
    assert_eq!(accepted.attempt_id, initial.attempt_id);
    assert_eq!(accepted.task_id.as_deref(), Some("old-task"));
    assert_eq!(accepted.reason, None);
    facts
        .sync_final_outcome(&data, &scope, &accepted, |basis, mark| {
            assert_eq!(
                (basis.status.as_str(), basis.target, basis.version),
                ("待发布", "发布中", 100)
            );
            mark()?;
            Ok(101)
        })
        .unwrap();
    facts
        .record_final_outcome(&data, &scope, &saved(), FinalOutcome::Failed, || Ok(()))
        .unwrap();
    let awaiting_final_sync = saved();
    assert_eq!(awaiting_final_sync.sync["state"], "pending");
    assert_eq!(awaiting_final_sync.sync["expectedStatus"], "发布中");
    facts
        .sync_final_outcome(&data, &scope, &awaiting_final_sync, |basis, mark| {
            assert_eq!(
                (basis.status.as_str(), basis.target, basis.version),
                ("发布中", "发布失败", 101)
            );
            assert!(basis.failure_note.as_deref().unwrap().contains(FAILED_TASK));
            mark()?;
            Ok(102)
        })
        .unwrap();
    let failed = saved();
    let state_path = data
        .join("zhifa/publish-facts/publish-attempts")
        .join(&scope)
        .join("state.json");
    let parse = || serde_json::from_slice::<Value>(&std::fs::read(&state_path).unwrap()).unwrap();
    let before = parse();
    let calls = Cell::new(0);
    let retry = || {
        facts.submit_retry(
            &data,
            &scope,
            RetryRound {
                expected: &failed,
                evidence: RetryEvidence::ConfirmedFailure,
                snapshot: snapshot("发布失败", 102),
            },
            || Ok(()),
            || Ok(()),
            || {
                calls.set(calls.get() + 1);
                let current = parse();
                let attempt_id = current["permits"][current["currentPermitId"].as_str().unwrap()]
                    ["attemptId"]
                    .as_str()
                    .unwrap();
                assert_eq!(current["attempts"][attempt_id]["state"], "submitting");
                WireReceipt::Accepted("new-task".into())
            },
        )
    };
    let recovered = retry().unwrap();
    assert!(retry().is_err());
    assert_eq!(calls.get(), 1);
    let after = parse();
    assert_eq!(
        before["attempts"][&failed.attempt_id],
        after["attempts"][&failed.attempt_id]
    );
    assert_ne!(failed.attempt_id, recovered.attempt_id);
    assert_eq!(
        after["permits"][after["currentPermitId"].as_str().unwrap()]["previousAttemptId"],
        failed.attempt_id
    );
    assert_eq!(saved().task_id.as_deref(), Some("new-task"));
}

#[cfg(test)]
#[test]
fn publish_once_records_attempt_before_post_and_freezes_ambiguous_result() {
    use super::Gate;
    use std::{cell::Cell, fs};

    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let data = path.join("data");
    let project_path = path.join("project");
    fs::create_dir(&data).unwrap();
    fs::create_dir(&project_path).unwrap();
    let project = Dir::open_ambient_dir(&project_path, cap_std::ambient_authority()).unwrap();
    let source = ScanSource::fixture();
    let attempts = data.join("zhifa/publish-facts/publish-attempts");
    let content = digest(b"first sample");
    let other_content = digest(b"second sample");
    let calls = Cell::new(0);
    let submit = |id: &str, hash: &str, reply: Option<&str>| {
        submit_once(
            &data,
            &project,
            "fixture-project",
            &source,
            id,
            Snapshot {
                status: "待发布",
                publish_time_ms: now_ms() - 60_000,
                account_id: "sample-account",
                account_name: "示例号",
                content_hash: hash,
                observed_version: Some(100),
                preparation_id: None,
            },
            || Ok(()),
            || Ok(()),
            || {
                calls.set(calls.get() + 1);
                assert!(attempts.join(LOCK).is_file());
                let key = source.scope_hash(id).unwrap();
                let saved = fs::read(attempts.join(key).join("state.json")).unwrap();
                let state: Value = serde_json::from_slice(&saved).unwrap();
                let attempt = state["attempts"]
                    .as_object()
                    .unwrap()
                    .values()
                    .next()
                    .unwrap();
                assert_eq!(attempt["state"], "submitting");
                assert_eq!(attempt["snapshot"]["contentHash"], hash);
                assert_eq!(attempt["taskId"], Value::Null);
                assert_eq!(state["currentPermitId"], attempt["permitId"]);
                assert!(String::from_utf8(saved).unwrap().contains(
                    "\"scope\":{\"baseToken\":\"fixture-base\",\"tableId\":\"fixture-table\"",
                ));
                reply.map(str::to_owned)
            },
        )
    };

    let accepted = submit("first", &content, Some("provider-1")).unwrap();
    assert!(accepted.state == State::Accepted);
    assert_eq!(accepted.task_id.as_deref(), Some("provider-1"));
    assert!(submit("first", &content, Some("unexpected")).is_err());
    assert!(submit("different-record", &content, Some("unexpected")).is_err());
    let unknown = submit("other-content", &other_content, Some("provider-1")).unwrap();
    assert!(unknown.state == State::Unknown);
    assert_eq!(unknown.task_id, None);
    assert!(submit("other-content", &other_content, Some("unexpected")).is_err());
    assert_eq!(calls.get(), 2);
    let moved = "time-changed-before-wire";
    let new_content = digest(b"rescheduled sample");
    assert!(submit_once(
        &data,
        &project,
        "fixture-project",
        &source,
        moved,
        Snapshot {
            status: "待发布",
            publish_time_ms: now_ms() - 1,
            account_id: "sample-account",
            account_name: "示例号",
            content_hash: &new_content,
            observed_version: Some(100),
            preparation_id: None,
        },
        || Ok(()),
        || Err("飞书发布时间变化".into()),
        || panic!("改期后不能调用原提交"),
    )
    .is_err());
    let scope = source.scope_hash(moved).unwrap();
    assert!(!attempts.join(scope).join("state.json").exists());
    assert!(submit(moved, &new_content, Some("provider-2")).is_ok());
    assert!(!attempts.join(LOCK).exists());
    let facts = Facts::open(&data, &project, "fixture-project").unwrap();
    let first_scope = source.scope_hash("first").unwrap();
    let saved = facts
        .saved_receipt(
            &first_scope,
            "xiaohongshu",
            "first",
            "sample-account",
            "示例号",
            None,
        )
        .unwrap()
        .unwrap();
    assert_eq!(saved.attempt_id, accepted.attempt_id);
    assert_eq!(saved.task_id.as_deref(), Some("provider-1"));
    assert!(facts
        .saved_receipt(
            &first_scope,
            "xiaohongshu",
            "first",
            "different",
            "示例号",
            None
        )
        .is_err());
    assert!(facts
        .saved_receipt(
            &first_scope,
            "xiaohongshu",
            "other",
            "sample-account",
            "示例号",
            None,
        )
        .is_err());
    for id in ["first", "other-content"] {
        assert_eq!(
            facts.record(&source, id, &json!({})).unwrap(),
            Some(Gate::PendingReceipt)
        );
        let key = source.scope_hash(id).unwrap();
        let saved = fs::read(attempts.join(key).join("state.json")).unwrap();
        let after = digest(&saved);
        let state: Value = serde_json::from_slice(&saved).unwrap();
        let attempt = state["attempts"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap();
        assert_eq!(attempt["events"].as_array().unwrap().len(), 2);
        assert!(fs::read_dir(attempts.join("retired-locks"))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".transaction.json")
                    && serde_json::from_slice::<Value>(&fs::read(entry.path()).unwrap()).unwrap()
                        ["afterHash"]
                        == after
            }));
    }
    let state_path = attempts.join(&first_scope).join("state.json");
    fs::hard_link(
        attempts.join("lock-origin.json"),
        attempts.join("retired-locks/legacy.origin.tmp"),
    )
    .unwrap();
    let before = fs::read(&state_path).unwrap();
    let formatted =
        String::from_utf8(before.clone())
            .unwrap()
            .replacen("\"schema\":1", "\"schema\" : 1", 1);
    fs::write(&state_path, &formatted).unwrap();
    let saved = facts
        .saved_receipt(
            &first_scope,
            "xiaohongshu",
            "first",
            "sample-account",
            "示例号",
            None,
        )
        .unwrap()
        .unwrap();
    assert!(facts
        .record_final_outcome(&data, &first_scope, &saved, FinalOutcome::Published, || {
            Err("authorization changed".into())
        })
        .is_err());
    assert_eq!(fs::read_to_string(&state_path).unwrap(), formatted);
    assert!(!attempts.join(LOCK).exists());
    facts
        .record_final_outcome(&data, &first_scope, &saved, FinalOutcome::Published, || {
            Ok(())
        })
        .unwrap();
    assert_eq!(
        facts.record(&source, "first", &json!({})).unwrap(),
        Some(Gate::PendingReceipt)
    );
    let after = fs::read(&state_path).unwrap();
    assert!(facts
        .record_final_outcome(&data, &first_scope, &saved, FinalOutcome::Failed, || Ok(()))
        .is_err());
    assert_eq!(fs::read(&state_path).unwrap(), after);
    let state: Value = serde_json::from_slice(&after).unwrap();
    let attempt = &state["attempts"][&accepted.attempt_id];
    assert_eq!(attempt["events"].as_array().unwrap().len(), 3);
    assert_eq!(attempt["events"][2]["taskId"], "provider-1");
    assert_eq!(attempt["sync"]["state"], "pending");
    let after_hash = digest(&after);
    assert!(fs::read_dir(attempts.join("retired-locks"))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry
            .file_name()
            .to_string_lossy()
            .ends_with(".transaction.json"))
        .any(|entry| {
            let journal: Value = serde_json::from_slice(&fs::read(entry.path()).unwrap()).unwrap();
            journal["beforeHash"] == digest(&before) && journal["afterHash"] == after_hash
        }));
    let read_receipt = || {
        facts
            .saved_receipt(
                &first_scope,
                "xiaohongshu",
                "first",
                "sample-account",
                "示例号",
                None,
            )
            .unwrap()
            .unwrap()
    };
    let terminal = read_receipt();
    let failed = facts.sync_final_outcome(&data, &first_scope, &terminal, |basis, mark| {
        assert_eq!(
            (basis.target, basis.version, basis.write_pending),
            ("已发布", 100, false)
        );
        mark()?;
        Err("response lost".into())
    });
    assert!(failed.is_err());
    assert!(!attempts.join(LOCK).exists());
    let pending = read_receipt();
    assert_ne!(pending.revision, terminal.revision);
    facts
        .sync_final_outcome(&data, &first_scope, &pending, |basis, _| {
            assert!(basis.write_pending);
            Ok(101)
        })
        .unwrap();
    let state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(state["baseline"]["version"], 101);
    assert_eq!(state["baseline"]["attemptId"], accepted.attempt_id);
    assert_eq!(state["baseline"]["permitId"], state["currentPermitId"]);
    let sync = &state["attempts"][&accepted.attempt_id]["sync"];
    assert_eq!(sync["state"], "synced");
    assert_eq!(sync["expectedStatus"], "已发布");
    assert_eq!(sync["expectedVersion"], 101);
    assert!(sync["feishuWrite"].is_null());
}
