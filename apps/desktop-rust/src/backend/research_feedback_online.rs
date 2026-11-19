use super::{feedback, reserve_preview, Backend, LIFETIME};
use crate::backend::publishing::{
    bit_feedback_contents, feedback_connection_binding, feedback_contents,
    with_bit_feedback_binding, FeedbackBatch, FeedbackSourceError,
};
use feedback::RemoteSource;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Instant,
};

pub(in crate::backend) type RemotePending = HashMap<String, Remote>;

pub(in crate::backend) struct Remote {
    project: String,
    account: feedback::SourceAccount,
    batch: FeedbackBatch,
    source: RemoteSource,
    expires: Instant,
}

pub(in crate::backend) type ActiveReads = HashMap<String, ActiveRead>;

pub(in crate::backend) struct ActiveRead {
    stop: Arc<AtomicBool>,
    collection: bool,
}

pub(super) struct Flight<'a> {
    backend: &'a Backend,
    key: String,
    stop: Arc<AtomicBool>,
}

impl<'a> Flight<'a> {
    pub(super) fn start(
        backend: &'a Backend,
        project: &str,
        account: &str,
        collection: bool,
    ) -> Result<Self, String> {
        let key = format!("{project}/{account}");
        let mut running = backend
            .feedback_fetching
            .lock()
            .map_err(|_| "运营反馈取数状态不可用")?;
        if running.len() >= 2 || running.contains_key(&key) {
            return Err("已有运营反馈正在取数，请稍后重试".into());
        }
        let stop = Arc::new(AtomicBool::new(false));
        running.insert(
            key.clone(),
            ActiveRead {
                stop: Arc::clone(&stop),
                collection,
            },
        );
        Ok(Self { backend, key, stop })
    }

    pub(super) fn ensure_running(&self) -> Result<(), String> {
        if self.stop.load(Ordering::Acquire) {
            Err("回收计划已变化或停止".into())
        } else {
            Ok(())
        }
    }
}

pub(super) fn collection_control(
    backend: &Backend,
    project: &str,
    account: &str,
) -> Option<Arc<AtomicBool>> {
    backend
        .feedback_fetching
        .lock()
        .ok()?
        .get(&format!("{project}/{account}"))
        .filter(|read| read.collection)
        .map(|read| Arc::clone(&read.stop))
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        if let Ok(mut running) = self.backend.feedback_fetching.lock() {
            running.remove(&self.key);
        }
    }
}

pub(super) fn fetch(
    backend: &Backend,
    project: &str,
    input: &Value,
    from_bit: bool,
) -> Result<Value, String> {
    let id = input["accountId"]
        .as_str()
        .filter(|id| !id.trim().is_empty() && id.encode_utf16().count() <= 150)
        .ok_or("请选择运营反馈账号")?;
    let account = feedback::source_account(&backend.workspace, project, id)
        .map_err(|error| error.to_string())?;
    let flight = Flight::start(backend, project, id, false)?;
    let (batch, source) = if from_bit {
        if account.platform != "xhs" {
            return Err("比特取数目前仅支持小红书账号".into());
        }
        let (batch, binding) =
            bit_feedback_contents(backend, &account.external, None, || flight.ensure_running())
                .map_err(|error| error.message().to_owned())?;
        (batch, RemoteSource::BitBrowser(binding))
    } else {
        let (batch, connection) = feedback_contents(backend, &account.platform, &account.external)?;
        (batch, RemoteSource::Yixiaoer(connection))
    };
    if batch.text == "[]" {
        return Err("本次没有返回作品，已有历史保留".into());
    }
    if feedback::source_account(&backend.workspace, project, id)
        .map_err(|error| error.to_string())?
        != account
    {
        return Err("取数期间账号归属已变化，请重新取数".into());
    }
    let mut result =
        feedback::import::inspect_with_samples(&json!({"format":"json","text":batch.text}), 3)?;
    let mut remote = backend
        .feedback_remote
        .lock()
        .map_err(|_| "本次取数暂不可保存")?;
    let now = Instant::now();
    remote.retain(|_, item| item.expires > now);
    if remote.len() >= 20 {
        return Err("待核对取数较多，请先完成已有预览".into());
    }
    let token = uuid::Uuid::new_v4().to_string();
    result["token"] = json!(token);
    result["source"] = json!(source.kind());
    result["coverage"] = json!(batch.coverage);
    result["observedAt"] = json!(batch.observed_at);
    remote.insert(
        token,
        Remote {
            project: project.into(),
            account,
            batch,
            source,
            expires: now + LIFETIME,
        },
    );
    Ok(result)
}

pub(super) fn preview(
    backend: &Backend,
    project: &str,
    input: &Value,
    from_bit: bool,
) -> Result<Value, String> {
    let token = input["token"]
        .as_str()
        .filter(|token| crate::conversations::is_thread_id(token))
        .ok_or("请先取数后预览")?;
    if input["basis"] != "lifetime" || input["confirmedCumulative"] != true {
        return Err("请先确认这些字段确实是作品累计指标".into());
    }
    let (request, evidence) = {
        let remote = backend
            .feedback_remote
            .lock()
            .map_err(|_| "本次取数暂不可读取")?;
        let item = remote
            .get(token)
            .filter(|item| {
                item.project == project
                    && item.expires > Instant::now()
                    && matches!(item.source, RemoteSource::BitBrowser(_)) == from_bit
            })
            .ok_or("取数已过期或不属于当前项目")?;
        let request = json!({"accountId":item.account.id,"fileName":item.batch.file_name,
            "format":"json","text":item.batch.text,"mapping":input["mapping"],"basis":"lifetime",
            "observedAt":item.batch.observed_at});
        let evidence = feedback::RemoteEvidence {
            account: item.account.clone(),
            coverage: item.batch.coverage.clone(),
            updates: item.batch.updates.clone(),
            source: item.source.clone(),
        };
        (request, evidence)
    };
    with_current(backend, &evidence.account, &evidence.source, false, || {
        Ok(())
    })
    .map_err(|error| error.message().to_owned())?;
    if feedback::source_account(&backend.workspace, project, &evidence.account.id)
        .map_err(|error| error.to_string())?
        != evidence.account
    {
        return Err("账号归属已变化，请重新取数".into());
    }
    let mut prepared = feedback::preview(&backend.workspace, project, &request)
        .map_err(|error| error.to_string())?;
    prepared.remote = Some(evidence);
    reserve_preview(backend, prepared, &request["accountId"])
}

pub(super) fn with_current<T>(
    backend: &Backend,
    account: &feedback::SourceAccount,
    source: &RemoteSource,
    from_plan: bool,
    save: impl FnOnce() -> Result<T, String>,
) -> Result<T, FeedbackSourceError> {
    match source {
        RemoteSource::Yixiaoer(expected) => {
            let _gate = backend
                .yixiaoer_connection_gate
                .lock()
                .map_err(|_| "蚁小二连接状态不可用".to_owned())?;
            if feedback_connection_binding(backend)? != *expected {
                return Err("蚁小二连接已变化，请重新取数".to_owned().into());
            }
            save().map_err(Into::into)
        }
        RemoteSource::BitBrowser(expected) => {
            with_bit_feedback_binding(backend, &account.external, expected, from_plan, save)
        }
    }
}
