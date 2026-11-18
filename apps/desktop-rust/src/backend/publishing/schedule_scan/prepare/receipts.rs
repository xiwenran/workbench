use super::{
    body_json, feishu, plan_file, respond, saved_authorization, verify_scope, Facts, Phase,
    PlanRow, ProjectAnchor, Store,
};
use crate::backend::{
    publishing::yixiaoer::receipts::{lookup, Status},
    Backend, Body,
};
use hyper::{body::Incoming, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Check {
    project_id: String,
    id: String,
    record_id: String,
    platform: String,
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let input = match body_json::<Check>(body).await {
        Ok(input) => input,
        Err(reply) => return reply,
    };
    respond("发布回执无法读取", move || check(&backend, input)).await
}

fn selected<'a>(rows: &'a [PlanRow], input: &Check) -> Result<&'a PlanRow, String> {
    rows.iter()
        .find(|row| row.key.record_id == input.record_id && row.key.platform == input.platform)
        .filter(|row| row.channel == "蚁小二")
        .ok_or_else(|| "所选记录不在本准备清单的蚁小二任务中".into())
}

fn check(backend: &Backend, input: Check) -> Result<Value, String> {
    if !super::is_thread_id(&input.project_id)
        || !super::is_thread_id(&input.id)
        || !super::valid_record_id(&input.record_id)
    {
        return Err("准备任务或发布平台无效".into());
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
    let current = || {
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
        let observed = plan_file(&store.dir, &input.project_id, &input.id)?
            .ok_or("准备任务已变化，请重新读取")?;
        if serde_json::to_value(observed).map_err(|_| "准备任务无法核对")? != original {
            return Err("准备任务已变化，请重新读取".into());
        }
        Ok(())
    };
    let saved = || {
        Facts::open(&backend.engine.app_data, &dir, &input.project_id)?.saved_receipt(
            &row.scope_hash,
            &input.platform,
            &input.record_id,
            &row.account_id,
            &row.account,
        )
    };
    current()?;
    let receipt = saved()?;
    let (status, source) = match &receipt {
        Some(receipt) => match receipt.state.as_str() {
            "published" => (Status::Published, "saved"),
            "failed_confirmed" => (Status::Failed, "saved"),
            _ => match &receipt.task_id {
                Some(task_id) => (
                    lookup(backend, platform, task_id, &row.account_id, &current)?,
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
    Ok(
        json!({"projectId":input.project_id,"id":input.id,"recordId":input.record_id,
        "platform":input.platform,"status":status,"source":source,
        "attemptId":receipt.as_ref().map(|item| &item.attempt_id),
        "taskId":receipt.and_then(|item| item.task_id)}),
    )
}
