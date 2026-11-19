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
use std::sync::atomic::Ordering;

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

pub(in crate::backend) fn with_feedback_binding<T>(
    backend: &Backend,
    account: &str,
    expected: &BitFeedbackBinding,
    save: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let (project, anchor) = publishing_project(backend, account)?;
    let legacy = LegacyLease::for_workspace(&anchor)?;
    let connections = backend
        .publishing_bitbrowser
        .connections
        .lock()
        .map_err(|_| "比特连接设置暂不可用")?;
    let connection = connections.get(&project).cloned().unwrap_or_default();
    if backend.closing.load(Ordering::Acquire)
        || !anchor.current(backend, &project)
        || &resolve(&anchor, &project, account, &connection)?.1 != expected
    {
        return Err("比特账号绑定已变化，请重新取数".into());
    }
    legacy.verify()?;
    save()
}

pub(in crate::backend) fn feedback_contents(
    backend: &Backend,
    account: &str,
    check: impl Fn() -> Result<(), String>,
) -> Result<(FeedbackBatch, BitFeedbackBinding), String> {
    let (project, anchor) = publishing_project(backend, account)?;
    let connection = local_connection(backend, &project)?;
    let (binding, expected) = resolve(&anchor, &project, account, &connection)?;
    let profile = binding["profileId"].as_str().ok_or("原比特窗口编号无效")?;
    let lease = AccountLease::for_backend(backend, "xiaohongshu", account)?;
    let guard = || {
        check()?;
        lease.verify()?;
        if backend.closing.load(Ordering::Acquire)
            || !anchor.current(backend, &project)
            || resolve(
                &anchor,
                &project,
                account,
                &local_connection(backend, &project)?,
            )?
            .1 != expected
        {
            return Err("比特账号绑定或连接在取数期间变化".into());
        }
        Ok(())
    };
    let operation = backend
        .publishing_bitbrowser
        .windows
        .take(&backend.engine.app_data, profile)?;
    let runtime = runtime()?;
    let window = runtime.block_on(operation.acquire(&connection, &guard))?;
    let result = match cdp::read_feedback(&window.endpoint, account, &guard) {
        Ok(batch) => Ok(batch),
        Err(cdp::FeedbackError::Read(message)) => Err(message),
        Err(cdp::FeedbackError::Stopped(reason)) => {
            lease
                .pause(reason)
                .map_err(|error| format!("{reason}。{error}，请先核对账号"))?;
            return Err(format!("{reason}。账号已暂停，已保留本次核验页"));
        }
    };
    let released = runtime.block_on(operation.release(&connection, window, &guard));
    let batch = result?;
    released?;
    guard()?;
    Ok((batch, expected))
}
