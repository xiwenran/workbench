use super::{error, json_response, Backend, Body};
use crate::{conversations::is_thread_id, file_identity::identify};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufReader, ErrorKind},
    path::{Path, PathBuf},
    sync::Arc,
};
use time::{
    format_description::well_known::Rfc3339,
    macros::{format_description, offset},
    OffsetDateTime,
};

mod account_safety;
mod audit_log;
#[cfg(feature = "publish-server")]
pub(super) use account_safety::verify_ledger_home;
#[cfg(feature = "desktop")]
pub(super) use conversation::{import_route, handle_import as handle_conversation_import};
mod legacy_tasks;
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) use legacy_tasks::status as legacy_publication_status;
#[cfg(feature = "desktop")]
pub(super) mod backup;
#[cfg(feature = "desktop")]
pub(super) use backup::{handle as handle_zhifa_backup, route as zhifa_backup_route, ZhifaBackupPreviews};
mod local;
mod media_order;
#[cfg(feature = "desktop")]
pub(in crate::backend::publishing) mod sources;
#[cfg(feature = "desktop")]
mod import_schedule;
#[cfg(feature = "desktop")]
mod import_preview;
#[cfg(feature = "desktop")]
mod import_confirm;
#[cfg(feature = "desktop")]
mod workspace_state;
#[cfg(feature = "desktop")]
pub(super) use workspace_state::{read as cli_workspace, handle as handle_workspace_state};
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) use workspace_state::save as save_cli_workspace;
#[cfg(feature = "desktop")]
pub(super) use import_confirm::{handle_confirm, handle_job, job_route, Jobs as ImportJobs};
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) use import_confirm::{confirm as confirm_import_command, job as import_job_command};
mod collation;
#[cfg(feature = "desktop")]
pub(super) use import_preview::{handle as handle_import_preview, Previews as ImportPreviews};
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) use import_preview::preview as preview_import_command;
#[cfg(feature = "desktop")]
pub(super) use import_schedule::handle as validate_import_schedule;
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) use import_schedule::validate as validate_import_schedule_command;
#[cfg(feature = "desktop")]
pub(super) use sources::{handle as handle_sources, media as source_media, Action as SourceAction, Scans as SourceScans};
#[cfg(feature = "desktop")]
pub(super) use sources::handle_file as handle_source_upload;
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) use sources::{receive_file as receive_source_file, MAX_FILE_BYTES as SOURCE_UPLOAD_LIMIT};
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) use sources::execute as execute_source_command;
#[cfg(feature = "desktop")]
pub(super) use local::{handle as local_handle, route as local_route};
mod feishu;
mod schedule_scan;
mod yixiaoer;
pub(super) mod settings_routes;
#[cfg(feature = "desktop")]
mod conversation;
#[cfg(feature = "desktop")]
mod bitbrowser;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::{feedback_contents as bit_feedback_contents,
    with_feedback_binding as with_bit_feedback_binding, FeedbackSourceError};
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::verify_local_product_browser;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::read_qianfan_product;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::read_qianfan_promotion;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::fill_qianfan_promotion;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::{submit_qianfan_promotion,observe_qianfan_promotion_task,verify_qianfan_promotion};
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::apply_qianfan_sku;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::open_qianfan_draft_editor;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::upload_qianfan_draft_images;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::{save_qianfan_draft,read_saved_qianfan_draft};
#[cfg(feature = "desktop")]
pub(super) use feishu::product_records;
#[cfg(feature = "desktop")]
pub(super) use feishu::ProductRecords;
pub(super) use feishu::{account_slot, persist_account_slot, private_new_file, read_settings_root, system_command, verify_system_curl};
#[cfg(feature = "desktop")]
pub(crate) use bitbrowser::Action as BitBrowserSettingsAction;
#[cfg(feature = "desktop")]
pub(super) use bitbrowser::{apply as update_bitbrowser_settings, Settings as BitBrowserSettings};
#[cfg(feature = "desktop")]
pub(crate) use conversation::spec as conversation_tool_spec;
#[cfg(feature = "desktop")]
pub(super) use conversation::bind as bind_conversation_tool;
#[cfg(feature = "desktop")]
pub(super) use conversation::{approval_route, handle_approval as handle_conversation_approval, Board as PublishingApprovals};
pub(super) use feishu::handle as feishu_records;
pub(super) use yixiaoer::{apply_settings as update_yixiaoer_settings, handle as yixiaoer_accounts};
pub(super) use yixiaoer::product_cards as yixiaoer_product_cards;
#[cfg(feature = "desktop")]
pub(super) use yixiaoer::{feedback_connection_binding, feedback_contents, feedback_contents_checked, feedback_trend, FeedbackBatch};
pub(super) use yixiaoer::authorize as authorize_yixiaoer_accounts;
pub(crate) use yixiaoer::SettingsAction as YixiaoerSettingsAction;
pub(super) use feishu::{apply_settings as update_feishu_settings, ConnectionState as FeishuConnection};
pub(crate) use feishu::SettingsAction as FeishuSettingsAction;
pub(super) use schedule_scan::{handle as scan_schedule,latest as schedule_scan_latest,
    route as schedule_scan_route,State as ScheduleScanState};
pub(super) use schedule_scan::{cancel_preparation, check_receipt, create_preparation, list_preparations, preparation_route,download_materials,submit_preparation,ReceiptAction,manage_schedule,recover_records,start_schedule,ScheduleAction};
#[cfg(feature = "publish-server")]
pub(super) use schedule_scan::{queue_summary, scheduler_state};

pub(super) fn route(method: &Method, path: &str) -> Option<String> {
    let id = path
        .strip_prefix("/api/publishing/projects/")?
        .strip_suffix("/overview")?;
    (method == Method::GET && is_thread_id(id)).then(|| id.to_owned())
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(super) fn cli_status(backend: &Backend, project: &str) -> Result<Value, String> {
    let owner = feishu::ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let feishu = feishu::cli_configured(backend);
    let yixiaoer = yixiaoer::cli_configured(backend);
    if !owner.current(backend, project) {
        return Err("发布工作区已变化，请重新读取".into());
    }
    Ok(json!({"capabilities":{"sourceScan":true,"remoteAccounts":true,"remoteRecords":true,
        "import":true,"publisherControl":false,"musicValidation":false,"schedulerPlatforms":[]},
        "configured":{"feishu":feishu,"yixiaoer":yixiaoer},
        "scheduler":{"state":"not_exposed_by_cli"}}))
}

pub(super) async fn zhifa_status(backend: Arc<Backend>, uri: &hyper::Uri) -> Response<Body> {
    let project_id = url::Url::parse(&format!("http://localhost{uri}"))
        .ok()
        .and_then(|url| {
            url.query_pairs()
                .find(|(k, _)| k == "projectId")
                .map(|(_, v)| v.into_owned())
        })
        .unwrap_or_default();
    let result = tokio::task::spawn_blocking(move || {
        let feishu_ok = feishu::cli_configured(&backend);
        let yixiaoer_ok = yixiaoer::cli_configured(&backend);
        let remote_master = remote_master_status();
        let publisher_control = !remote_master.blocked;
        let scheduler = schedule_scan::zhifa_scheduler_status(&backend, &project_id)?;
        Ok::<Value, String>(json!({
            "capabilities": {
                "sourceScan": true,
                "remoteAccounts": true,
                "remoteRecords": true,
                "import": true,
                "publisherControl": publisher_control,
                "musicValidation": true,
                "schedulerPlatforms": ["xiaohongshu", "douyin"]
            },
            "remoteMaster": {
                "active": remote_master.blocked,
                "reachable": remote_master.reachable,
                "hostLabel": remote_master.host_label
            },
            "configured": { "feishu": feishu_ok, "yixiaoer": yixiaoer_ok },
            "scheduler": scheduler,
            "imports": []
        }))
    })
    .await;
    match result {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "发布状态暂不可读取"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::backend::publishing) struct RemoteMasterStatus {
    pub blocked: bool,
    pub reachable: bool,
    pub host_label: Option<String>,
}

#[cfg(not(feature = "publish-server"))]
static REMOTE_PROBE_CACHE: std::sync::OnceLock<
    std::sync::Mutex<Option<(std::time::Instant, String, Option<String>)>>,
> = std::sync::OnceLock::new();

pub(in crate::backend::publishing) fn remote_master_status() -> RemoteMasterStatus {
    #[cfg(feature = "publish-server")]
    {
        RemoteMasterStatus {
            blocked: false,
            reachable: false,
            host_label: None,
        }
    }
    #[cfg(not(feature = "publish-server"))]
    {
        let allow_local = std::env::var("WORKBENCH_ALLOW_LOCAL_PUBLISH")
            .ok()
            .as_deref()
            == Some("1");
        let custom_url = std::env::var("WORKBENCH_REMOTE_PUBLISH_HEALTH_URL").ok();
        let force_non_master = std::env::var("WORKBENCH_FORCE_NON_MASTER")
            .ok()
            .as_deref()
            == Some("1");
        #[cfg(test)]
        if custom_url.is_none() && !force_non_master {
            return RemoteMasterStatus {
                blocked: false,
                reachable: false,
                host_label: None,
            };
        }
        remote_master_status_for(allow_local, custom_url.as_deref(), 2000, 7000)
    }
}

#[cfg(not(feature = "publish-server"))]
fn remote_master_status_for(
    allow_local: bool,
    custom_url: Option<&str>,
    connect_ms: u64,
    read_ms: u64,
) -> RemoteMasterStatus {
    if allow_local {
        return RemoteMasterStatus {
            blocked: false,
            reachable: false,
            host_label: None,
        };
    }
    let url_str = custom_url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("http://127.0.0.1:18769/health");
    let host_label = if url_str.eq_ignore_ascii_case("off") {
        None
    } else {
        cached_probe_remote_master(url_str, connect_ms, read_ms)
    };
    let reachable = host_label.is_some();
    // 非发布主机（桌面端）采用 fail-closed：无论云端隧道探测成功、超时还是未连通，一律停用本机发布写操作。
    RemoteMasterStatus {
        blocked: true,
        reachable,
        host_label,
    }
}

pub(in crate::backend::publishing) fn require_master_publisher_host() -> Result<(), String> {
    gate_from_status(&remote_master_status())
}

fn gate_from_status(status: &RemoteMasterStatus) -> Result<(), String> {
    if !status.blocked {
        return Ok(());
    }
    if let Some(ref host) = status.host_label {
        Err(format!(
            "当前由云端发布主机（{host}）接管，本机非发布主机已停用发布操作（不影响上传与刷新查看）"
        ))
    } else {
        Err(
            "当前设备非发布主机（云端发布主机暂未连通或探测超时），为防止重复发布已停用本机发布操作（不影响上传与刷新查看）"
                .into(),
        )
    }
}

#[cfg(not(feature = "publish-server"))]
fn cached_probe_remote_master(url_str: &str, connect_ms: u64, read_ms: u64) -> Option<String> {
    use std::time::{Duration, Instant};
    #[cfg(not(test))]
    {
        let cache = REMOTE_PROBE_CACHE.get_or_init(|| std::sync::Mutex::new(None));
        if let Ok(guard) = cache.lock() {
            if let Some((at, cached_url, cached_label)) = guard.as_ref() {
                if cached_url == url_str && at.elapsed() < Duration::from_secs(20) {
                    return cached_label.clone();
                }
            }
        }
        let probed = probe_remote_master_health(url_str, connect_ms, read_ms);
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((Instant::now(), url_str.to_string(), probed.clone()));
        }
        probed
    }
    #[cfg(test)]
    {
        let _ = (&REMOTE_PROBE_CACHE, Duration::from_secs(0), Instant::now());
        probe_remote_master_health(url_str, connect_ms, read_ms)
    }
}

#[cfg(not(feature = "publish-server"))]
fn probe_remote_master_health(url_str: &str, connect_ms: u64, read_ms: u64) -> Option<String> {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;
    let parsed = url::Url::parse(url_str).ok()?;
    let host = parsed.host_str()?;
    if host != "127.0.0.1" && host != "localhost" {
        return None;
    }
    let port = parsed.port_or_known_default()?;
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(connect_ms)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(read_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(connect_ms)));
    let path = parsed.path();
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::with_capacity(1024);
    stream.take(16 * 1024).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n")?;
    if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
        return None;
    }
    let payload: Value = serde_json::from_str(body.trim()).ok()?;
    if payload["isMasterPublisher"].as_bool() == Some(true)
        && payload["mode"].as_str() == Some("publish-server")
    {
        let label = payload["hostLabel"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("cloud")
            .to_string();
        return Some(label);
    }
    None
}

pub(super) async fn handle(backend: Arc<Backend>, project_id: String) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || {
        let root = publishing_root(&backend, &project_id)?;
        let mut view = snapshot(&root, &project_id)
            .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        let state = schedule_scan::scheduler_state(&backend);
        view["schedulerState"] = json!(state);
        view["schedulerRunning"] = json!(state == "running");
        match schedule_scan::list_scheduled_jobs(&backend, &project_id) {
            Ok(mut response) => {
                let mut jobs = response["jobs"].take();
                for job in jobs.as_array_mut().into_iter().flatten() {
                    job["scheduledTime"] = job["publishTimeMs"].as_i64()
                        .and_then(|ms| OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000).ok())
                        .and_then(|stamp| stamp.format(&Rfc3339).ok())
                        .map(|stamp| json!(display_time(&stamp)))
                        .unwrap_or(Value::Null);
                }
                view["scheduledJobs"] = jobs;
            }
            Err(error) => view["scheduledQueueError"] = json!(error),
        }
        Ok(view)
    })
    .await;
    match result {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "发布记录无法读取"),
    }
}

fn publishing_root(backend: &Backend, id: &str) -> Result<PathBuf, (StatusCode, String)> {
    let registered = backend
        .workspace
        .registered_business("publishing", id)
        .map_err(|_| (StatusCode::CONFLICT, "发布工作区归属无法核对".into()))?
        .ok_or_else(|| (StatusCode::NOT_FOUND, "发布工作区未登记".into()))?;
    let path = registered["path"]
        .as_str()
        .ok_or_else(|| (StatusCode::CONFLICT, "发布工作区路径不可读".into()))?;
    let matches = backend
        .workspace
        .projects()
        .map_err(|_| (StatusCode::CONFLICT, "项目目录无法核对".into()))?;
    if matches
        .iter()
        .any(|entry| entry["id"] == id && entry["path"] != path)
    {
        return Err((StatusCode::CONFLICT, "项目与发布工作区编号冲突".into()));
    }
    Ok(PathBuf::from(path))
}

fn snapshot(root: &Path, project: &str) -> Result<Value, String> {
    let directory =
        Dir::open_ambient_dir(root, ambient_authority()).map_err(|_| "发布工作区不可读取")?;
    let opened = directory
        .try_clone()
        .map_err(|_| "发布工作区不可读取")?
        .into_std_file();
    let identity = identify(&opened).map_err(|_| "发布工作区不可读取")?;
    if !crate::file_identity::export_directory_is_current(root, &identity) {
        return Err("发布工作区已变化".into());
    }
    let publications = child(&directory, ".publishing")?;
    let planning = child(&directory, ".zhifa")?;
    let store = legacy_tasks::read(publications.as_ref(), root, project)?;
    let (revision, mut accounts, tasks) = if let Some(store) = store {
        let names: HashMap<_, _> = store.bindings
            .iter()
            .filter_map(|item| Some((item["id"].as_str()?, item["name"].as_str()?)))
            .collect();
        (
            store.revision,
            store.bindings.iter().map(binding_view).collect(),
            store.tasks
                .iter()
                .map(|task| task_view(task, &names))
                .collect::<Result<Vec<_>, _>>()?,
        )
    } else {
        (0, Vec::new(), Vec::new())
    };

    let workspace = optional_json(planning.as_ref(), "workspace.json")?;
    let mut windows = Vec::new();
    let mut interval = None;
    if let Some(workspace) = &workspace {
        let state = &workspace["state"];
        if !state.is_null() {
            if state["schemaVersion"] != 1 {
                return Err("发布排期配置版本无法读取".into());
            }
            for account in state["accounts"].as_array().into_iter().flatten() {
                let Some(label) = account["label"].as_str() else {
                    continue;
                };
                let platform = platform(&account["platform"]);
                if !accounts
                    .iter()
                    .any(|other| other["name"] == label && other["platform"] == platform)
                {
                    accounts.push(json!({"name":label,"platform":platform,"origin":"排期设置"}));
                }
            }
            windows = state["windows"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| {
                    Some(json!({"start":entry["start"].as_str()?,"end":entry["end"].as_str()?}))
                })
                .collect();
            interval = state["intervalMin"].as_u64();
        }
    }
    let drafts = match &planning {
        Some(root) => child(root, "drafts")?,
        None => None,
    };
    let plans = match &planning {
        Some(root) => child(root, "plans")?,
        None => None,
    };
    let (mut drafts, skipped_drafts) = documents(drafts.as_ref(), project, draft_view)?;
    drafts.sort_by(|a, b| stamp(b, "createdAt").cmp(stamp(a, "createdAt")));
    let draft_titles: HashMap<_, _> = drafts
        .iter()
        .filter_map(|draft| Some((draft["id"].as_str()?, draft["title"].as_str()?)))
        .collect();
    let (plans, skipped_plans) = documents(plans.as_ref(), project, |plan| {
        plan_view(plan, &draft_titles)
    })?;
    let mut local_schedule: Vec<Value> = plans
        .into_iter()
        .flat_map(|plan| plan.as_array().cloned().unwrap_or_default())
        .collect();
    local_schedule.sort_by(|a, b| stamp(a, "scheduledAt").cmp(stamp(b, "scheduledAt")));
    if !crate::file_identity::export_directory_is_current(root, &identity) {
        return Err("发布工作区已变化，请刷新".into());
    }
    Ok(json!({
       "projectId":project,"revision":revision,"accounts":accounts,
       "tasks":tasks,"localDrafts":drafts,"localSchedule":local_schedule,
       "windows":windows,"intervalMin":interval,"unreadableLocalRecords":skipped_drafts + skipped_plans,
    }))
}

fn binding_view(item: &Value) -> Value {
    json!({
        "id":item["id"].as_str(),"name":item["name"].as_str(),"platform":platform(&item["platform"]),
        "channel":item["channel"].as_str(),"enabled":item["enabled"].as_bool(),
        "lastVerified":item["verifiedAt"].as_str().map(display_time),"origin":"发布账号",
    })
}

fn task_view(item: &Value, names: &HashMap<&str, &str>) -> Result<Value, String> {
    let id = item["id"].as_str().ok_or("发布任务缺少编号")?;
    let status = item["status"].as_str().ok_or("发布任务缺少状态")?;
    let title = item["task"]["title"].as_str().ok_or("发布任务缺少标题")?;
    let binding = item["bindingId"].as_str();
    let schedule = item["scheduledAt"].as_str();
    let updated = item["updatedAt"].as_str();
    let evidence = &item["record"]["evidence"];
    Ok(json!({
        "id":id,"title":title,"status":status,"bindingId":binding,
        "platform":platform(&item["task"]["platform"]),
        "account":binding.and_then(|id| names.get(id).copied()),
        "scheduledAt":schedule,"scheduledTime":schedule.map(display_time),
        "updatedAt":updated,"updatedTime":updated.map(display_time),
        "recordedEvidence":evidence["status"].as_str(),
        "loginRequired":item["requiredAction"] == "login",
    }))
}

fn draft_view(draft: &Value) -> Option<Value> {
    let images = draft["images"].as_array()?;
    let cover = usize::try_from(draft["coverIndex"].as_u64()?).ok()?;
    images.get(cover)?;
    let created = draft["createdAt"].as_str()?;
    Some(json!({
        "id":draft["id"].as_str()?,"title":draft["title"].as_str()?,"body":draft["body"].as_str()?,
        "createdAt":created,"createdTime":display_time(created),"imageCount":images.len(),
    }))
}

fn plan_view(plan: &Value, names: &HashMap<&str, &str>) -> Option<Value> {
    if plan["status"] != "local" {
        return None;
    }
    let plan_id = plan["id"].as_str()?;
    let entries = plan["entries"].as_array()?.iter().map(|entry| {
        let draft = entry["draftId"].as_str()?;
        let time = entry["scheduledAt"].as_str()?;
        let account = &entry["account"];
        Some(json!({
            "planId":plan_id,"draftId":draft,"title":names.get(draft).copied(),"scheduledAt":time,"scheduledTime":display_time(time),
            "account":account["label"].as_str()?,"platform":platform(&account["platform"]),
        }))
    }).collect::<Option<Vec<_>>>()?;
    Some(json!(entries))
}

fn platform(value: &Value) -> &str {
    match value.as_str() {
        Some("xiaohongshu") => "xiaohongshu",
        Some("douyin") => "douyin",
        Some("x") => "x",
        _ => "",
    }
}

fn stamp<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}

fn display_time(value: &str) -> String {
    let Ok(parsed) = OffsetDateTime::parse(value, &Rfc3339) else {
        return value.replace('T', " ");
    };
    parsed
        .to_offset(offset!(+8))
        .format(format_description!("[year]-[month]-[day] [hour]:[minute]"))
        .unwrap_or_else(|_| value.to_owned())
}

fn documents(
    directory: Option<&Dir>,
    project: &str,
    project_fields: impl Fn(&Value) -> Option<Value>,
) -> Result<(Vec<Value>, usize), String> {
    let Some(directory) = directory else {
        return Ok((Vec::new(), 0));
    };
    let mut rows = Vec::new();
    let mut unreadable = 0;
    for entry in directory.entries().map_err(|_| "本地发布目录不可读取")? {
        let entry = entry.map_err(|_| "本地发布目录不可读取")?;
        let name = entry.file_name();
        let Some(file) = name.to_str() else {
            continue;
        };
        let Some(id) = file.strip_suffix(".json").filter(|id| is_thread_id(id)) else {
            continue;
        };
        let row = optional_json(Some(directory), file)
            .ok()
            .flatten()
            .and_then(|record| {
                if record["schemaVersion"] != 1
                    || record["id"] != id
                    || record["projectId"] != project
                {
                    return None;
                }
                project_fields(&record)
            });
        if let Some(row) = row {
            rows.push(row);
        } else {
            unreadable += 1;
        }
    }
    Ok((rows, unreadable))
}

fn child(root: &Dir, name: &str) -> Result<Option<Dir>, String> {
    match root.open_dir_nofollow(name) {
        Ok(directory) => Ok(Some(directory)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err("发布资料目录包含异常链接或无法读取".into()),
    }
}

fn optional_json(directory: Option<&Dir>, name: &str) -> Result<Option<Value>, String> {
    read_json(directory, name)
}

fn read_json<T: serde::de::DeserializeOwned>(
    directory: Option<&Dir>,
    name: &str,
) -> Result<Option<T>, String> {
    read_anchored_json(directory, name, 1)
}

fn read_anchored_json<T: serde::de::DeserializeOwned>(
    directory: Option<&Dir>,
    name: &str,
    max_links: u64,
) -> Result<Option<T>, String> {
    let Some(directory) = directory else {
        return Ok(None);
    };
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let open = || {
        directory
            .open_with(name, &options)
            .map(|file| file.into_std())
    };
    let file = match open() {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("发布资料包含异常链接或无法读取".into()),
    };
    let before = file.metadata().map_err(|_| "发布记录无法读取")?;
    let identity = identify(&file).map_err(|_| "发布记录无法读取")?;
    if !before.is_file() || !(1..=max_links).contains(&identity.links) {
        return Err("发布记录必须是普通文件".into());
    }
    let value = serde_json::from_reader(BufReader::new(&file)).map_err(|_| "发布记录格式无效")?;
    let current = open().map_err(|_| "发布记录已变化，请刷新")?;
    let after = current.metadata().map_err(|_| "发布记录已变化，请刷新")?;
    if identify(&current).ok().as_ref() != Some(&identity)
        || before.modified().ok() != after.modified().ok()
        || before.len() != after.len()
    {
        return Err("发布记录已变化，请刷新".into());
    }
    Ok(Some(value))
}

#[cfg(test)]
#[test]
fn publishing_overview_reads_legacy_records_without_modifying_them() {
    use std::fs;

    let temporary = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temporary.path()).unwrap();
    let publishing = root.join(".publishing");
    let zhifa = root.join(".zhifa");
    fs::create_dir(&publishing).unwrap();
    fs::create_dir_all(zhifa.join("drafts")).unwrap();
    fs::create_dir_all(zhifa.join("plans")).unwrap();
    let project = "10111213-1415-4617-8819-202122232425";
    let other = "21222324-2526-4728-9920-313233343536";
    let draft = "01020304-0506-4708-8910-111213141516";
    let plan = "61626364-6566-4768-8960-717273747576";
    let binding = "91929394-9596-4798-8990-a1a2a3a4a5a6";
    let workspace = json!({
        "version":1,"projectId":project,"projectRoot":root,"revision":7,"privateField":"hidden-example-value",
        "bindings":[{"id":binding,"name":"旧小红书号","channel":"bitbrowser","platform":"xiaohongshu","enabled":true}],
        "tasks":[
            {"id":"queued","bindingId":binding,"status":"queued","scheduledAt":"2026-11-19T10:10:00.000Z",
                "task":{"title":"已排队的笔记","platform":"xiaohongshu","images":["/tmp/private-local-image.png"]}},
            {"id":"unknown","bindingId":binding,"status":"unknown","requiredAction":"login",
                "task":{"title":"待核对的笔记","platform":"xiaohongshu"},
                "record":{"evidence":{"status":"pending"}}}
        ]
    }).to_string();
    let store = publishing.join("workspace.json");
    fs::write(&store, &workspace).unwrap();
    fs::write(zhifa.join("workspace.json"), json!({
        "revision":2,"state":{"schemaVersion":1,"accounts":[
            {"label":"旧小红书号","platform":"xiaohongshu"},{"label":"旧抖音号","platform":"douyin"}
        ], "windows":[{"start":"09:00","end":"12:00"}],"intervalMin":30}
    }).to_string()).unwrap();
    for (id, owner) in [(draft, project), (other, other)] {
        fs::write(zhifa.join("drafts").join(format!("{id}.json")), json!({
            "id":id,"projectId":owner,"schemaVersion":1,"title":"导入前的草稿","body":"旧草稿正文",
            "createdAt":"2026-11-18T08:00:00Z","images":[{"name":"one.png","path":"/tmp/private-local-image.png"}],"coverIndex":0,
        }).to_string()).unwrap();
    }
    fs::write(zhifa.join("plans").join(format!("{plan}.json")), json!({
         "id":plan,"projectId":project,"schemaVersion":1,"status":"local",
         "entries":[{"draftId":draft,"scheduledAt":"2026-11-19T12:30","account":{"label":"旧抖音号","platform":"douyin"}}]
    }).to_string()).unwrap();

    let view = snapshot(&root, project).unwrap();
    assert_eq!(view["revision"], 7);
    assert_eq!(view["accounts"].as_array().unwrap().len(), 2);
    assert_eq!(view["tasks"][0]["scheduledTime"], "2026-11-19 18:10");
    assert_eq!(view["tasks"][1]["status"], "unknown");
    assert_eq!(view["tasks"][1]["recordedEvidence"], "pending");
    assert_eq!(view["tasks"][1]["loginRequired"], true);
    assert_eq!(view["localDrafts"].as_array().unwrap().len(), 1);
    assert_eq!(view["localDrafts"][0]["body"], "旧草稿正文");
    assert_eq!(view["localSchedule"][0]["title"], "导入前的草稿");
    assert_eq!(
        view["localSchedule"][0]["scheduledTime"],
        "2026-11-19 12:30"
    );
    assert_eq!(view["unreadableLocalRecords"], 1);
    assert_eq!(view["intervalMin"], 30);
    assert_eq!(fs::read_to_string(store).unwrap(), workspace);
    assert!(snapshot(&root, other).is_err());
    let rendered = view.to_string();
    assert!(!rendered.contains("hidden-example-value"));
    assert!(!rendered.contains("private-local-image"));
}

#[cfg(all(test, not(feature = "publish-server")))]
#[test]
fn non_master_desktop_gate_stays_closed_when_tunnel_ok_or_timed_out() {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    // 场景 1：云端健康隧道正常返回 cloud-oracle + isMasterPublisher=true
    let ok_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let ok_port = ok_listener.local_addr().unwrap().port();
    let ok_handle = thread::spawn(move || {
        if let Ok((mut stream, _)) = ok_listener.accept() {
            let mut req = [0u8; 512];
            let _ = stream.read(&mut req);
            let body = r#"{"hostLabel":"cloud-oracle","isMasterPublisher":true,"mode":"publish-server","ok":true}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let ok_url = format!("http://127.0.0.1:{ok_port}/health");
    let ok_status = remote_master_status_for(false, Some(&ok_url), 500, 1000);
    assert_eq!(ok_status.blocked, true);
    assert_eq!(ok_status.reachable, true);
    assert_eq!(ok_status.host_label.as_deref(), Some("cloud-oracle"));
    let ok_err = gate_from_status(&ok_status).unwrap_err();
    assert!(ok_err.contains("cloud-oracle"));
    let _ = ok_handle.join();

    // 场景 2：隧道故意超时不返回正文 —— 必须 fail-closed 继续拒绝发布写操作
    let slow_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let slow_port = slow_listener.local_addr().unwrap().port();
    let slow_handle = thread::spawn(move || {
        if let Ok((_stream, _)) = slow_listener.accept() {
            thread::sleep(Duration::from_millis(350));
        }
    });
    let slow_url = format!("http://127.0.0.1:{slow_port}/health");
    let timeout_status = remote_master_status_for(false, Some(&slow_url), 200, 100);
    assert_eq!(timeout_status.blocked, true);
    assert_eq!(timeout_status.reachable, false);
    assert!(timeout_status.host_label.is_none());
    let timeout_err = gate_from_status(&timeout_status).unwrap_err();
    assert!(timeout_err.contains("非发布主机"));
    let _ = slow_handle.join();
}
