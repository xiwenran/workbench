use super::{bindings, cdp, local_connection, runtime, Backend, Connection, ProjectAnchor};
use crate::{
    backend::publishing::{
        account_safety::{AccountLease, LegacyLease},
        FeedbackBatch,
    },
    workspace::research::feedback::BitFeedbackBinding,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{cell::Cell, sync::atomic::Ordering};

pub(in crate::backend) enum FeedbackSourceError {
    Unavailable(String),
    Paused(String),
}

impl From<String> for FeedbackSourceError {
    fn from(message: String) -> Self {
        Self::Unavailable(message)
    }
}

impl FeedbackSourceError {
    pub(in crate::backend) fn message(&self) -> &str {
        match self {
            Self::Unavailable(message) | Self::Paused(message) => message,
        }
    }
}

fn resolve(
    anchor: &ProjectAnchor,
    project: &str,
    account: &str,
    connection: &Connection,
) -> Result<(Value, BitFeedbackBinding), String> {
    let mut matched = bindings(anchor, project)?
        .into_iter()
        .filter(|row| row["enabled"] == true && row["accountId"] == account);
    let binding = matched
        .next()
        .filter(|_| matched.next().is_none())
        .ok_or("请选择拥有唯一已启用比特发布绑定的小红书账号")?;
    let profile = binding["profileId"].as_str().ok_or("原比特窗口编号无效")?;
    let id = binding["id"].as_str().ok_or("原比特账号绑定编号无效")?;
    let address = if connection.revision == 0 {
        connection.address().trim_end_matches('/')
    } else {
        connection.address()
    };
    let key = format!(
        "{:x}",
        Sha256::digest(json!([project, account, id, profile, address]).to_string())
    );
    let directory = crate::file_identity::identify(&anchor.open_directory()?.into_std_file())
        .map_err(|_| "比特发布目录无法核对")?;
    let scope = Sha256::digest(
        json!([key, directory.device, directory.inode, connection.revision]).to_string(),
    )
    .into();
    Ok((binding, BitFeedbackBinding { key, scope }))
}

fn publishing_project(backend: &Backend, account: &str) -> Result<(String, ProjectAnchor), String> {
    if account.len() != 24
        || !account
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
    {
        return Err("比特运营数据需要已绑定的小红书账号 UID".into());
    }
    let project = backend
        .workspace
        .registered_business_id("publishing")
        .map_err(|error| error.to_string())?
        .ok_or("发布工作区未登记")?;
    let anchor = ProjectAnchor::open(backend, &project).map_err(|(_, message)| message)?;
    Ok((project, anchor))
}

fn require_active(lease: &AccountLease) -> Result<(), FeedbackSourceError> {
    if lease.paused()? {
        return Err(FeedbackSourceError::Paused(
            "原发布账本已暂停该账号，请核对账号状态后再回收".into(),
        ));
    }
    Ok(())
}

pub(in crate::backend) fn with_feedback_binding<T>(
    backend: &Backend,
    account: &str,
    expected: &BitFeedbackBinding,
    from_plan: bool,
    save: impl FnOnce() -> Result<T, String>,
) -> Result<T, FeedbackSourceError> {
    let (project, anchor) =
        publishing_project(backend, account).map_err(FeedbackSourceError::Paused)?;
    let legacy = LegacyLease::for_workspace(&anchor)?;
    let connections = backend
        .publishing_bitbrowser
        .connections
        .lock()
        .map_err(|_| "比特连接设置暂不可用".to_owned())?;
    let connection = connections.get(&project).cloned().unwrap_or_default();
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，本次取数未保存".to_owned().into());
    }
    if !anchor.current(backend, &project)
        || &resolve(&anchor, &project, account, &connection)
            .map_err(FeedbackSourceError::Paused)?
            .1
            != expected
    {
        return Err(FeedbackSourceError::Paused(
            "比特账号绑定已变化，请重新取数".into(),
        ));
    }
    legacy.verify()?;
    let _account = if from_plan {
        let lease = AccountLease::for_backend(backend, "xiaohongshu", account)?;
        require_active(&lease)?;
        Some(lease)
    } else {
        None
    };
    save().map_err(Into::into)
}

pub(in crate::backend) fn feedback_contents(
    backend: &Backend,
    account: &str,
    expected_key: Option<&str>,
    check: impl Fn() -> Result<(), String>,
) -> Result<(FeedbackBatch, BitFeedbackBinding), FeedbackSourceError> {
    let (project, anchor) =
        publishing_project(backend, account).map_err(FeedbackSourceError::Paused)?;
    let connection = local_connection(backend, &project)?;
    let (binding, expected) =
        resolve(&anchor, &project, account, &connection).map_err(FeedbackSourceError::Paused)?;
    if expected_key.is_some_and(|key| key != expected.key) {
        return Err(FeedbackSourceError::Paused(
            "比特账号绑定已变化，请重新取数核对".into(),
        ));
    }
    let profile = binding["profileId"]
        .as_str()
        .ok_or_else(|| "原比特窗口编号无效".to_owned())?;
    let lease = AccountLease::for_backend(backend, "xiaohongshu", account)?;
    if expected_key.is_some() {
        require_active(&lease)?;
    }
    let changed = Cell::new(false);
    let guard = || {
        check()?;
        lease.verify()?;
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭，本次取数已停止".into());
        }
        let current = local_connection(backend, &project)?;
        if !anchor.current(backend, &project)
            || !resolve(&anchor, &project, account, &current)
                .is_ok_and(|(_, current)| current == expected)
        {
            changed.set(true);
            return Err("比特账号绑定或连接在取数期间变化".into());
        }
        Ok(())
    };
    let operation = backend
        .publishing_bitbrowser
        .windows
        .take(&backend.engine.app_data, profile)?;
    let runtime = runtime()?;
    let classified = |message| {
        if changed.get() {
            FeedbackSourceError::Paused(message)
        } else {
            FeedbackSourceError::Unavailable(message)
        }
    };
    let window = runtime
        .block_on(operation.acquire(&connection, &guard))
        .map_err(classified)?;
    let result = match cdp::read_feedback(&window.endpoint, account, &guard) {
        Ok(batch) => Ok(batch),
        Err(cdp::FeedbackError::Read(message)) => Err(classified(message)),
        Err(cdp::FeedbackError::Stopped(reason)) => {
            let message = match lease.pause(reason) {
                Ok(()) => format!("{reason}。账号已暂停，已保留本次核验页"),
                Err(error) => format!("{reason}。{error}，请先核对账号"),
            };
            return Err(FeedbackSourceError::Paused(message));
        }
    };
    let released = runtime.block_on(operation.release(&connection, window, &guard));
    let batch = result?;
    released.map_err(classified)?;
    guard().map_err(classified)?;
    Ok((batch, expected))
}
