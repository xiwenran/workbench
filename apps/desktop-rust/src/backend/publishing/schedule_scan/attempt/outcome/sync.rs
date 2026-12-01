use super::{legacy_bytes, now_ms, Facts, OrderedObject, SavedReceipt, INVALID, WRITE};
use serde_json::{json, value::to_raw_value, Value};
use std::path::Path;

pub(in crate::backend::publishing::schedule_scan) struct SyncBasis {
    pub(in crate::backend::publishing::schedule_scan) status: String,
    pub(in crate::backend::publishing::schedule_scan) version: i64,
    pub(in crate::backend::publishing::schedule_scan) target: &'static str,
    pub(in crate::backend::publishing::schedule_scan) account: String,
    pub(in crate::backend::publishing::schedule_scan) content_hash: String,
    pub(in crate::backend::publishing::schedule_scan) publish_time_ms: i64,
    pub(in crate::backend::publishing::schedule_scan) write_pending: bool,
    pub(in crate::backend::publishing::schedule_scan) failure_note: Option<String>,
}

fn valid_version(version: i64) -> bool {
    (1..=9_007_199_254_740_991).contains(&version)
}

impl Facts {
    pub(in crate::backend::publishing::schedule_scan) fn sync_final_outcome(
        &self,
        app_data: &Path,
        scope_hash: &str,
        expected: &SavedReceipt,
        synchronize: impl FnOnce(
            &SyncBasis,
            &mut dyn FnMut() -> Result<(), String>,
        ) -> Result<i64, String>,
    ) -> Result<(), String> {
        let target = match expected.state.as_str() {
            "accepted" => "发布中",
            "published" => "已发布",
            "failed_confirmed" => "发布失败",
            _ => return Err("渠道结果未确认，暂不能回写飞书".into()),
        };
        if expected.task_id.is_none() && expected.state != "failed_confirmed" {
            return Err("原尝试缺少渠道任务号".into());
        }
        self.edit_current_receipt(app_data, scope_hash, expected, |raw, checkpoint| {
            let mut root: OrderedObject = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            let mut attempts: OrderedObject = root.read("attempts")?;
            let mut attempt: OrderedObject = attempts.read(&expected.attempt_id)?;
            let snapshot: Value = attempt.read("snapshot")?;
            let mut sync: OrderedObject = attempt.read("sync")?;
            let prior: Value = attempt.read("sync")?;
            if prior["state"] == "record_deleted" {
                return Err("飞书原记录已被标记为删除".into());
            }
            let account = snapshot["accountName"].as_str().ok_or(INVALID)?;
            let failure_note = (expected.state == "failed_confirmed").then(|| {
                let reason = expected.reason.clone().unwrap_or_else(|| {
                    expected.task_id.as_ref().map_or_else(
                        || "发布失败，原因待核查".into(),
                        |id| format!("蚁小二确认任务 {id} 发布失败"),
                    )
                });
                format!("【{account}发布失败】{reason}")
            });
            let basis = SyncBasis {
                status: prior["expectedStatus"]
                    .as_str()
                    .or_else(|| snapshot["status"].as_str())
                    .filter(|status| matches!(*status, "待发布" | "发布中" | "已发布" | "发布失败"))
                    .ok_or(INVALID)?
                    .into(),
                version: prior["expectedVersion"]
                    .as_i64()
                    .or_else(|| snapshot["observedVersion"].as_i64())
                    .filter(|version| valid_version(*version))
                    .ok_or("原尝试缺少可核对的飞书记录版本")?,
                target,
                account: account.into(),
                content_hash: snapshot["contentHash"].as_str().ok_or(INVALID)?.into(),
                publish_time_ms: snapshot["publishTimeMs"]
                    .as_i64()
                    .filter(|value| valid_version(*value))
                    .ok_or(INVALID)?,
                write_pending: !prior["feishuWrite"].is_null(),
                failure_note,
            };
            if basis.write_pending
                && (prior["feishuWrite"]["target"] != target
                    || prior["feishuWrite"]["version"] != basis.version
                    || prior["feishuWrite"]["status"] != basis.status)
            {
                return Err("原飞书待核对回执归属不符".into());
            }
            let current: Value = serde_json::from_str(raw.get()).map_err(|_| INVALID)?;
            let baseline = &current["baseline"];
            if target == "已发布"
                && !baseline.is_null()
                && baseline["attemptId"] != expected.attempt_id
                && baseline["version"]
                    .as_i64()
                    .is_none_or(|version| version > basis.version)
            {
                return Err("飞书原回执早于已保存的发布版本".into());
            }

            let mut marked_once = false;
            let mut mark_write = || {
                if basis.write_pending || marked_once {
                    return Err("飞书原回写已登记，需先核对".into());
                }
                let mut marked = sync.clone();
                marked.set(
                    "feishuWrite",
                    &json!({"target":target,"status":basis.status,"version":basis.version}),
                )?;
                let mut staged_root = root.clone();
                let mut staged_attempts = attempts.clone();
                let mut staged_attempt = attempt.clone();
                staged_attempt.replace("sync", &marked)?;
                staged_attempts.replace(&expected.attempt_id, &staged_attempt)?;
                staged_root.replace("attempts", &staged_attempts)?;
                checkpoint(&legacy_bytes(
                    &to_raw_value(&staged_root).map_err(|_| WRITE)?,
                )?)?;
                marked_once = true;
                Ok(())
            };
            let observed = synchronize(&basis, &mut mark_write)?;
            if !valid_version(observed)
                || observed < basis.version
                || (basis.status != target && observed <= basis.version)
                || (basis.status != target && !basis.write_pending && !marked_once)
            {
                return Err("飞书回读版本不足以确认写入".into());
            }
            if prior["state"] == "synced"
                && prior["expectedStatus"] == target
                && prior["expectedVersion"] == observed
                && !basis.write_pending
                && (target != "已发布" || baseline["attemptId"] == expected.attempt_id)
            {
                return Ok(None);
            }
            sync.set("state", &json!("synced"))?;
            sync.set("at", &json!(now_ms()))?;
            sync.set("expectedStatus", &json!(target))?;
            sync.set("expectedVersion", &json!(observed))?;
            sync.set("feishuWrite", &Value::Null)?;
            if prior.get("error").is_some() {
                sync.set("error", &Value::Null)?;
            }
            attempt.replace("sync", &sync)?;
            attempts.replace(&expected.attempt_id, &attempt)?;
            root.replace("attempts", &attempts)?;
            if target == "已发布" && baseline["attemptId"] != expected.attempt_id {
                if baseline["version"]
                    .as_i64()
                    .is_some_and(|previous| observed <= previous)
                {
                    return Err("飞书回读版本未超过旧发布版本".into());
                }
                let permit: String = attempt.read("permitId")?;
                root.set(
                    "baseline",
                    &json!({"version":observed,"attemptId":expected.attempt_id,
                    "permitId":permit,"consumedByPermit":null,"confirmedAt":now_ms()}),
                )?;
            }
            Ok(Some(legacy_bytes(
                &to_raw_value(&root).map_err(|_| WRITE)?,
            )?))
        })
    }
}
