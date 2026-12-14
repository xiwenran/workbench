use super::{
    body_json, feishu, plan_file, respond, saved_authorization, verify_scope, Facts, Phase,
    PlanRow, Platform, ProjectAnchor, Store,
};
#[cfg(feature = "desktop")]
use crate::backend::publishing::bitbrowser;
use crate::backend::{
    publishing::{
        schedule_scan::attempt::{BrowserOrigin, FinalOutcome, SyncBasis},
        yixiaoer::receipts::{lookup, Status},
    },
    Backend, Body,
};
use hyper::{body::Incoming, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

mod sync;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::backend) enum ReceiptAction {
    Lookup,
    Reconcile,
    SyncFeishu,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Check {
    project_id: String,
    id: String,
    record_id: String,
    platform: String,
    confirmed: Option<bool>,
}

pub(super) fn scheduled_receipt(
    backend: &Backend,
    project: &str,
    preparation: &str,
    record: &str,
    platform: &str,
    action: ReceiptAction,
    schedule_is_current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    check(
        backend,
        Check {
            project_id: project.to_owned(),
            id: preparation.to_owned(),
            record_id: record.to_owned(),
            platform: platform.into(),
            confirmed: Some(true),
        },
        action,
        schedule_is_current,
    )
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    body: Incoming,
    action: ReceiptAction,
) -> Response<Body> {
    let input = match body_json::<Check>(body).await {
        Ok(input) => input,
        Err(reply) => return reply,
    };
    respond("发布回执无法核对", move || {
        check(&backend, input, action, &|| Ok(()))
    })
    .await
}

fn selected<'a>(rows: &'a [PlanRow], input: &Check) -> Result<&'a PlanRow, String> {
    rows.iter()
        .find(|row| row.key.record_id == input.record_id && row.key.platform == input.platform)
        .filter(|row| {
            row.channel == "蚁小二"
                || (row.channel == "比特浏览器" && input.platform == "xiaohongshu")
        })
        .ok_or_else(|| "所选发布任务不在本准备清单中".into())
}

fn check(
    backend: &Backend,
    input: Check,
    action: ReceiptAction,
    schedule_is_current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if !super::is_thread_id(&input.project_id)
        || !super::is_thread_id(&input.id)
        || !super::valid_record_id(&input.record_id)
    {
        return Err("准备任务或发布平台无效".into());
    }
    if action == ReceiptAction::SyncFeishu && input.confirmed != Some(true) {
        return Err("请确认向飞书原发布记录同步渠道状态".into());
    }
    let platform = super::platform(&input.platform)?;
    let anchor = ProjectAnchor::open(backend, &input.project_id).map_err(|(_, error)| error)?;
    let dir = anchor.open_directory()?;
    let store = Store::open(&dir, false)?.ok_or("准备任务不存在")?;
    let plan = plan_file(&store.dir, &input.project_id, &input.id)?.ok_or("准备任务不存在")?;
    if plan.phase == Phase::Cancelled {
        return Err("准备任务已取消".into());
    }
    let row = selected(&plan.rows, &input)?;
    let original = serde_json::to_value(&plan).map_err(|_| "准备任务无法核对")?;
    let (_, generation) = feishu::current_scope_hash(backend, platform, &input.record_id)?;
    let (authorization, revision, mappings) = saved_authorization(&dir)?;
    if !authorization[&input.platform]
        .as_array()
        .is_some_and(|accounts| accounts.iter().any(|name| name == &row.account))
        || mappings[&input.platform][&row.account] != row.account_id
    {
        return Err("原发布账号授权已变化，请核对当前绑定".into());
    }
    #[cfg(feature = "desktop")]
    let browser = (row.channel == "比特浏览器")
        .then(|| {
            bitbrowser::bindings_for_preview(backend, &anchor, &input.project_id, &row.account)
        })
        .transpose()?;
    #[cfg(not(feature = "desktop"))]
    let browser: Option<(Value, u64)> = if row.channel == "比特浏览器" {
        return Err("无头发布服务不支持比特浏览器渠道，请使用蚁小二云发布".into());
    } else {
        None
    };
    let browser_origin = browser
        .as_ref()
        .map(|(binding, _)| BrowserOrigin::for_binding(&input.id, binding))
        .transpose()?;
    let account_id = if let Some((binding, _)) = &browser {
        binding["accountId"].as_str().ok_or("原比特账号编号缺失")?
    } else {
        &row.account_id
    };
    let current = || {
        schedule_is_current()?;
        verify_scope(backend, &anchor, &input.project_id)?;
        store.current()?;
        let (scope, latest_generation) =
            feishu::current_scope_hash(backend, platform, &input.record_id)?;
        if scope != row.scope_hash || latest_generation != generation {
            return Err("发布连接或原数据表已变化，请重新核对".into());
        }
        if saved_authorization(&dir)?.1 != revision {
            return Err("原发布账号授权已变化，请核对当前绑定".into());
        }
        #[cfg(feature = "desktop")]
        if let Some(original) = &browser {
            if &bitbrowser::bindings_for_preview(backend, &anchor, &input.project_id, &row.account)?
                != original
            {
                return Err("原比特账号或连接已变化，请重新核对".into());
            }
        }
        let observed = plan_file(&store.dir, &input.project_id, &input.id)?
            .ok_or("准备任务已变化，请重新读取")?;
        if serde_json::to_value(observed).map_err(|_| "准备任务无法核对")? != original {
            return Err("准备任务已变化，请重新读取".into());
        }
        Ok(())
    };
    let facts = || Facts::open(&backend.engine.app_data, &dir, &input.project_id);
    let saved = || {
        let receipt = facts()?.saved_receipt(
            &row.scope_hash,
            &input.platform,
            &input.record_id,
            account_id,
            &row.account,
            Some(&input.id),
        )?;
        if receipt
            .as_ref()
            .is_some_and(|receipt| receipt.browser_origin != browser_origin)
        {
            return Err("原回执未登记同一渠道、准备清单和账号绑定，请核对原尝试".into());
        }
        Ok::<_, String>(receipt)
    };
    current()?;
    let mut receipt = saved()?;
    if action == ReceiptAction::SyncFeishu {
        let original = receipt.as_ref().ok_or("未找到原发布尝试")?;
        if browser.is_some() && original.state != "published" {
            return Err("请先从创作者中心核对原作品的发布终态".into());
        }
        let _prevent_cancel = store.lock_plan(&input.id)?;
        facts()?.sync_final_outcome(
            &backend.engine.app_data,
            &row.scope_hash,
            original,
            |basis, mark_write| {
                sync::synchronize(backend, platform, row, basis, &current, mark_write)
            },
        )?;
        return Ok(
            json!({"projectId":input.project_id,"id":input.id,"recordId":input.record_id,
            "platform":input.platform,"attemptId":original.attempt_id,"taskId":original.task_id,
            "synced":true,"status":original.state}),
        );
    }
    if action == ReceiptAction::Reconcile && browser.is_none() {
        if let Some(original) = receipt.as_ref().filter(|item| {
            item.state == "accepted" && item.sync["feishuWrite"]["target"] == "发布中"
        }) {
            let _prevent_cancel = store.lock_plan(&input.id)?;
            facts()?.sync_final_outcome(
                &backend.engine.app_data,
                &row.scope_hash,
                original,
                |basis, mark_write| {
                    sync::synchronize(backend, platform, row, basis, &current, mark_write)
                },
            )?;
            receipt = saved()?;
        }
    }
    let (status, source) = match &receipt {
        Some(receipt) => match receipt.state.as_str() {
            "published" => (Status::Published, "saved"),
            "failed_confirmed" => (Status::Failed, "saved"),
            _ => match &receipt.task_id {
                #[cfg(feature = "desktop")]
                Some(post_id) if browser.is_some() => {
                    let (binding, connection_revision) =
                        browser.as_ref().ok_or("原比特绑定已变化")?;
                    let submitted_at = receipt.created_at.ok_or("原比特回执缺少提交时间")?;
                    let found = bitbrowser::observe_publication(
                        backend,
                        &input.project_id,
                        binding,
                        *connection_revision,
                        post_id,
                        &row.title,
                        submitted_at,
                        &current,
                    )?;
                    if found {
                        (Status::Published, "creator-published-list")
                    } else {
                        (Status::Pending, "xiaohongshu-create-response")
                    }
                }
                Some(task_id) => (
                    lookup(backend, platform, task_id, account_id, &current)?,
                    "yixiaoer",
                ),
                None => (Status::Unknown, "saved"),
            },
        },
        None => (Status::Unknown, "missing_receipt"),
    };
    if saved()? != receipt {
        return Err("原发布回执已变化，请重新核对".into());
    }
    current()?;
    if action == ReceiptAction::Reconcile && status == Status::Pending && browser.is_none() {
        if let Some(original) = receipt.as_ref().filter(|item| {
            item.state == "accepted" && item.sync["expectedStatus"] != "发布中"
        }) {
            let _prevent_cancel = store.lock_plan(&input.id)?;
            facts()?.sync_final_outcome(
                &backend.engine.app_data, &row.scope_hash, original,
                |basis, mark_write| sync::synchronize(backend, platform, row, basis, &current, mark_write),
            )?;
        }
    }
    let outcome = match status {
        Status::Published => Some(FinalOutcome::Published),
        Status::Failed => Some(FinalOutcome::Failed),
        Status::Pending | Status::Unknown => None,
    };
    let mut recorded = source == "saved" && outcome.is_some();
    if action == ReceiptAction::Reconcile && matches!(source, "yixiaoer" | "creator-published-list")
    {
        if let (Some(outcome), Some(original)) = (outcome, &receipt) {
            let _prevent_cancel = store.lock_plan(&input.id)?;
            facts()?.record_final_outcome(
                &backend.engine.app_data,
                &row.scope_hash,
                original,
                outcome,
                current,
            )?;
            receipt = saved()?;
            recorded = true;
        }
    }
    Ok(
        json!({"projectId":input.project_id,"id":input.id,"recordId":input.record_id,
        "platform":input.platform,"status":status,"source":source,"recorded":recorded,
        "receiptState":receipt.as_ref().map(|item| &item.state),
        "reason":receipt.as_ref().and_then(|item| item.reason.as_deref()),
        "attemptId":receipt.as_ref().map(|item| &item.attempt_id),
        "taskId":receipt.and_then(|item| item.task_id)}),
    )
}
