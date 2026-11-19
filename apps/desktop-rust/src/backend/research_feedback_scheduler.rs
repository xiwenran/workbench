use super::{
    feedback,
    online::{collection_control, with_current, Flight},
    Backend,
};
use crate::backend::publishing::{
    bit_feedback_contents, feedback_contents_checked, FeedbackSourceError,
};
use feedback::schedule;
use serde_json::{json, Value};
use std::{
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use time::OffsetDateTime;

fn account(input: &Value) -> Result<&str, String> {
    input["accountId"]
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.encode_utf16().count() <= 150)
        .ok_or_else(|| "请选择运营反馈账号".into())
}

pub(super) fn set(backend: &Backend, project: &str, input: &Value) -> Result<Value, String> {
    let id = account(input)?;
    let enabled = input["enabled"].as_bool().ok_or("回收计划开关状态无效")?;
    let hours = input["intervalHours"].as_i64().ok_or("回收间隔无效")?;
    let _gate = backend
        .feedback_claim_gate
        .lock()
        .map_err(|_| "运营反馈回收状态不可用")?;
    let running = collection_control(backend, project, id);
    let saved = schedule::set(
        &backend.workspace,
        project,
        id,
        enabled,
        hours,
        OffsetDateTime::now_utc(),
    )
    .map_err(|error| error.to_string())?;
    if let Some(running) = running {
        running.store(true, Ordering::Release);
    }
    Ok(saved)
}

pub(super) fn manual(backend: &Backend, project: &str, input: &Value) -> Result<Value, String> {
    collect(backend, project, account(input)?, false)
}

fn collect(backend: &Backend, project: &str, id: &str, scheduled: bool) -> Result<Value, String> {
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，未启动回收".into());
    }
    let (flight, claim) = {
        let _gate = backend
            .feedback_claim_gate
            .lock()
            .map_err(|_| "运营反馈回收状态不可用")?;
        let flight = Flight::start(backend, project, id, true)?;
        flight.ensure_running()?;
        let claim = schedule::claim(
            &backend.workspace,
            project,
            id,
            scheduled,
            OffsetDateTime::now_utc(),
        )
        .map_err(|error| error.to_string())?;
        (flight, claim)
    };
    let result = perform(backend, project, &flight, &claim);
    if let Err(error) = &result {
        let pause = matches!(error, FeedbackSourceError::Paused(_));
        if schedule::fail(&backend.workspace, project, &claim, error.message(), pause).is_err() {
            return Err("回收未完成，状态写入待确认；请刷新原计划核对".into());
        }
    }
    result.map_err(|error| error.message().to_owned())
}

fn perform(
    backend: &Backend,
    project: &str,
    flight: &Flight<'_>,
    claim: &schedule::Claim,
) -> Result<Value, FeedbackSourceError> {
    let account = &claim.account;
    let (batch, source) = if let Some(key) = &claim.binding_key {
        let (batch, binding) =
            bit_feedback_contents(backend, &account.external, Some(key), || {
                flight.ensure_running()
            })?;
        (batch, feedback::RemoteSource::BitBrowser(binding))
    } else {
        let (batch, connection) =
            feedback_contents_checked(backend, &account.platform, &account.external, || {
                flight.ensure_running()
            })?;
        (batch, feedback::RemoteSource::Yixiaoer(connection))
    };
    let prepared = if batch.text == "[]" {
        None
    } else {
        let input = json!({"accountId":account.id,"fileName":batch.file_name,"text":batch.text,"format":"json",
            "observedAt":batch.observed_at,"mapping":claim.mapping,"basis":"lifetime"});
        let mut prepared = feedback::preview(&backend.workspace, project, &input)
            .map_err(|error| error.to_string())?;
        prepared.remote = Some(feedback::RemoteEvidence {
            account: account.clone(),
            coverage: batch.coverage.clone(),
            updates: batch.updates,
            source: source.clone(),
        });
        Some(prepared)
    };
    with_current(backend, account, &source, true, || {
        flight.ensure_running()?;
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭，本次回收未保存".into());
        }
        schedule::finish(
            &backend.workspace,
            project,
            claim,
            prepared.as_ref(),
            &batch.observed_at,
            &batch.coverage,
        )
        .map_err(|error| error.to_string())
    })
}

pub(in crate::backend) async fn run(backend: Arc<Backend>) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        if backend.closing.load(Ordering::Acquire) {
            return;
        }
        let state = Arc::clone(&backend);
        let completed =
            tokio::task::spawn_blocking(move || tick(&state).map_err(|error| error.to_string()))
                .await;
        if !matches!(completed, Ok(Ok(()))) {
            eprintln!("运营反馈定时检查未完成");
        }
    }
}

fn tick(backend: &Backend) -> Result<(), Box<dyn std::error::Error>> {
    let Some(project) = backend.workspace.registered_feedback_id()? else {
        return Ok(());
    };
    for id in schedule::due(&backend.workspace, &project, OffsetDateTime::now_utc())? {
        if backend.closing.load(Ordering::Acquire) {
            break;
        }
        // Failed collections record their own status; busy claims are revisited on the next tick.
        let _ = collect(backend, &project, &id, true);
    }
    Ok(())
}
