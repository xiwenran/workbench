use super::{error, json_response, Backend, Body};
use crate::workspace::research::feedback;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(super) type Pending = HashMap<String, (Instant, feedback::Prepared)>;
const LIFETIME: Duration = Duration::from_secs(10 * 60);
#[path = "research_feedback_online.rs"]
mod online;
pub(super) use online::{ActiveReads, RemotePending};
#[path = "research_feedback_scheduler.rs"]
mod scheduler;
pub(super) use scheduler::run as run_feedback_scheduler;

pub(super) enum Action {
    Account,
    Inspect,
    Preview,
    Confirm,
    Metadata(String),
    RemoteFetch(bool),
    RemotePreview(bool),
    PlatformTrend,
    Schedule,
    Collect,
}

pub(super) fn route(path: &str) -> Option<(&str, Action)> {
    for (source, bitbrowser) in [("yixiaoer", false), ("bitbrowser", true)] {
        if let Some((base, remote)) = path.rsplit_once(&format!("/{source}/")) {
            let action = match remote {
                "fetch" => Action::RemoteFetch(bitbrowser),
                "preview" => Action::RemotePreview(bitbrowser),
                _ => return None,
            };
            return Some((feedback::route(base)?, action));
        }
    }
    if let Some((base, encoded)) = path
        .strip_suffix("/metadata")
        .and_then(|path| path.rsplit_once("/publications/"))
    {
        let id = percent_encoding::percent_decode_str(encoded)
            .decode_utf8()
            .ok()?;
        if !id.is_empty() && id.encode_utf16().count() <= 128 && !id.contains('\0') {
            return Some((feedback::route(base)?, Action::Metadata(id.into_owned())));
        }
        return None;
    }
    let (base, action) = path.rsplit_once('/')?;
    let project = feedback::route(base)?;
    Some((
        project,
        match action {
            "accounts" => Action::Account,
            "inspect" => Action::Inspect,
            "preview" => Action::Preview,
            "confirm" => Action::Confirm,
            "platform-trend" => Action::PlatformTrend,
            "schedule" => Action::Schedule,
            "collect" => Action::Collect,
            _ => return None,
        },
    ))
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    project: String,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    let bytes = match Limited::new(body, 2_100_000).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => {
            return error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "运营反馈导入文件超出大小限制",
            )
        }
    };
    let input: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "运营反馈导入请求格式无效"),
    };
    let keys: &[&str] = match action {
        Action::Account => &["name", "platform", "platformAccountId"],
        Action::Inspect => &["text", "format"],
        Action::Preview => &[
            "accountId",
            "fileName",
            "text",
            "format",
            "mapping",
            "observedAt",
            "basis",
            "periodStart",
            "periodEnd",
        ],
        Action::Confirm => &["token", "confirmed"],
        Action::Metadata(_) => &["topic", "publishedAt"],
        Action::RemoteFetch(_) => &["accountId"],
        Action::RemotePreview(_) => &["token", "mapping", "basis", "confirmedCumulative"],
        Action::PlatformTrend => &["platform", "accountId", "startDate", "endDate"],
        Action::Schedule => &["accountId", "enabled", "intervalHours"],
        Action::Collect => &["accountId"],
    };
    if !input
        .as_object()
        .is_some_and(|object| object.keys().all(|key| keys.contains(&key.as_str())))
    {
        return error(StatusCode::BAD_REQUEST, "运营反馈导入参数无效");
    }
    let status = if matches!(action, Action::Account) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    match tokio::task::spawn_blocking(move || run(&backend, &project, action, &input)).await {
        Ok(Ok(value)) => json_response(status, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "运营反馈导入结果未确认"),
    }
}

fn run(backend: &Backend, project: &str, action: Action, input: &Value) -> Result<Value, String> {
    let workspace = &backend.workspace;
    match action {
        Action::Schedule => scheduler::set(backend, project, input),
        Action::Collect => scheduler::manual(backend, project, input),
        Action::PlatformTrend => platform_trend(backend, project, input),
        Action::RemoteFetch(bitbrowser) => online::fetch(backend, project, input, bitbrowser),
        Action::RemotePreview(bitbrowser) => online::preview(backend, project, input, bitbrowser),
        Action::Metadata(id) => feedback::edit_metadata(workspace, project, &id, input)
            .map_err(|error| error.to_string()),
        Action::Account => {
            feedback::add_account(workspace, project, input).map_err(|error| error.to_string())
        }
        Action::Inspect => {
            workspace
                .registered_business("feedback", project)
                .map_err(|error| error.to_string())?
                .ok_or("运营反馈保存位置未登记")?;
            feedback::import::inspect(input)
        }
        Action::Preview => {
            let prepared =
                feedback::preview(workspace, project, input).map_err(|error| error.to_string())?;
            reserve_preview(backend, prepared, &input["accountId"])
        }
        Action::Confirm => {
            let token = input["token"]
                .as_str()
                .filter(|token| {
                    crate::conversations::is_thread_id(token) && input["confirmed"] == true
                })
                .ok_or("请先预览并确认本次导入")?;
            let mut pending = backend
                .feedback_previews
                .lock()
                .map_err(|_| "导入预览暂不可读取")?;
            let (expires, prepared) = pending.get(token).ok_or("导入预览已过期，请重新预览")?;
            if *expires <= Instant::now() || prepared.owner != project {
                return Err("导入预览已过期或不属于当前项目".into());
            }
            let save = || {
                feedback::confirm(workspace, project, prepared).map_err(|error| error.to_string())
            };
            let result = if let Some(remote) = &prepared.remote {
                online::with_current(backend, &remote.account, &remote.source, false, save)
                    .map_err(|error| error.message().to_owned())?
            } else {
                save()?
            };
            pending.remove(token);
            Ok(result)
        }
    }
}

fn platform_trend(backend: &Backend, project: &str, input: &Value) -> Result<Value, String> {
    let platform = input["platform"]
        .as_str()
        .filter(|platform| matches!(*platform, "xhs" | "douyin"))
        .ok_or("请选择小红书或抖音")?;
    let id = match input.get("accountId") {
        Some(value) => Some(
            value
                .as_str()
                .filter(|id| id.encode_utf16().count() <= 150)
                .ok_or("账号筛选无效")?,
        ),
        None => None,
    }
    .filter(|id| !id.is_empty());
    let from = input["startDate"].as_str().ok_or("请选择趋势起始日期")?;
    let to = input["endDate"].as_str().ok_or("请选择趋势结束日期")?;
    let accounts = feedback::trend_accounts(&backend.workspace, project, platform, id)
        .map_err(|error| error.to_string())?;
    let result = super::publishing::feedback_trend(backend, platform, from, to, &accounts)?;
    if feedback::trend_accounts(&backend.workspace, project, platform, id)
        .map_err(|error| error.to_string())?
        != accounts
    {
        return Err("运营反馈账号范围已变化，请重新读取趋势".into());
    }
    Ok(result)
}

fn reserve_preview(
    backend: &Backend,
    prepared: feedback::Prepared,
    account: &Value,
) -> Result<Value, String> {
    let mut pending = backend
        .feedback_previews
        .lock()
        .map_err(|_| "导入预览暂不可保存")?;
    let now = Instant::now();
    pending.retain(|_, (expires, _)| *expires > now);
    if pending.len() >= 30 {
        return Err("待确认预览较多，请先完成已有导入".into());
    }
    let token = uuid::Uuid::new_v4().to_string();
    let expires = (OffsetDateTime::now_utc() + time::Duration::minutes(10))
        .format(&Rfc3339)
        .map_err(|_| "导入预览时间不可用")?;
    let mut document = prepared.data.clone();
    document["token"] = json!(token);
    document["accountId"] = account.clone();
    document["expiresAt"] = json!(expires);
    document["duplicate"] = json!(prepared.duplicate);
    if let Some(remote) = &prepared.remote {
        document["source"] = json!(remote.source.kind());
    }
    pending.insert(token, (now + LIFETIME, prepared));
    Ok(document)
}
