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
pub(super) mod backup;
pub(super) use backup::{handle as handle_zhifa_backup, route as zhifa_backup_route, ZhifaBackupPreviews};
mod local;
mod sources;
mod import_schedule;
mod import_preview;
mod import_confirm;
mod workspace_state;
pub(super) use workspace_state::{read as cli_workspace, handle as handle_workspace_state};
#[cfg(target_os = "macos")]
pub(super) use workspace_state::save as save_cli_workspace;
pub(super) use import_confirm::{handle_confirm, handle_job, job_route, Jobs as ImportJobs};
#[cfg(target_os = "macos")]
pub(super) use import_confirm::{confirm as confirm_import_command, job as import_job_command};
mod collation;
pub(super) use import_preview::{handle as handle_import_preview, Previews as ImportPreviews};
#[cfg(target_os = "macos")]
pub(super) use import_preview::preview as preview_import_command;
pub(super) use import_schedule::handle as validate_import_schedule;
#[cfg(target_os = "macos")]
pub(super) use import_schedule::validate as validate_import_schedule_command;
pub(super) use sources::{handle as handle_sources, media as source_media, Action as SourceAction, Scans as SourceScans};
pub(super) use sources::handle_file as handle_source_upload;
#[cfg(target_os = "macos")]
pub(super) use sources::{receive_file as receive_source_file, MAX_FILE_BYTES as SOURCE_UPLOAD_LIMIT};
#[cfg(target_os = "macos")]
pub(super) use sources::execute as execute_source_command;
pub(super) use local::{handle as local_handle, route as local_route};
mod feishu;
mod schedule_scan;
mod yixiaoer;
mod conversation;
mod bitbrowser;
pub(super) use bitbrowser::{feedback_contents as bit_feedback_contents,
    with_feedback_binding as with_bit_feedback_binding, FeedbackSourceError};
pub(super) use bitbrowser::verify_local_product_browser;
pub(super) use bitbrowser::read_qianfan_product;
pub(super) use bitbrowser::read_qianfan_promotion;
pub(super) use bitbrowser::fill_qianfan_promotion;
pub(super) use bitbrowser::{submit_qianfan_promotion,observe_qianfan_promotion_task,verify_qianfan_promotion};
pub(super) use bitbrowser::apply_qianfan_sku;
pub(super) use bitbrowser::open_qianfan_draft_editor;
pub(super) use bitbrowser::upload_qianfan_draft_images;
pub(super) use bitbrowser::{save_qianfan_draft,read_saved_qianfan_draft};
pub(super) use feishu::product_records;
pub(super) use feishu::ProductRecords;
pub(super) use feishu::{account_slot, persist_account_slot, private_new_file, read_settings_root, system_command};
pub(crate) use bitbrowser::Action as BitBrowserSettingsAction;
pub(super) use bitbrowser::{apply as update_bitbrowser_settings, Settings as BitBrowserSettings};
pub(crate) use conversation::spec as conversation_tool_spec;
pub(super) use conversation::bind as bind_conversation_tool;
pub(super) use conversation::{approval_route, handle_approval as handle_conversation_approval, Board as PublishingApprovals};
pub(super) use feishu::handle as feishu_records;
pub(super) use yixiaoer::{apply_settings as update_yixiaoer_settings, handle as yixiaoer_accounts};
pub(super) use yixiaoer::product_cards as yixiaoer_product_cards;
pub(super) use yixiaoer::{feedback_connection_binding, feedback_contents, feedback_contents_checked, feedback_trend, FeedbackBatch};
pub(super) use yixiaoer::authorize as authorize_yixiaoer_accounts;
pub(crate) use yixiaoer::SettingsAction as YixiaoerSettingsAction;
pub(super) use feishu::{apply_settings as update_feishu_settings, ConnectionState as FeishuConnection};
pub(crate) use feishu::SettingsAction as FeishuSettingsAction;
pub(super) use schedule_scan::{handle as scan_schedule,latest as schedule_scan_latest,
    route as schedule_scan_route,State as ScheduleScanState};
pub(super) use schedule_scan::{cancel_preparation, check_receipt, create_preparation, list_preparations, preparation_route,download_materials,submit_preparation,ReceiptAction,manage_schedule,start_schedule,ScheduleAction};

pub(super) fn route(method: &Method, path: &str) -> Option<String> {
    let id = path
        .strip_prefix("/api/publishing/projects/")?
        .strip_suffix("/overview")?;
    (method == Method::GET && is_thread_id(id)).then(|| id.to_owned())
}

    #[cfg(target_os = "macos")]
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
    let project_id = tauri::Url::parse(&format!("http://localhost{uri}"))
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
        let state = schedule_scan::scheduler_state(&backend);
        let running = state == "running";
        let mut scheduled_tasks = Vec::new();
        if is_thread_id(&project_id) {
            if let Ok(resp) = schedule_scan::list_scheduled_jobs(&backend, &project_id) {
                if let Some(jobs) = resp["jobs"].as_array() {
                    let now_ms = OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
                    for job in jobs {
                        let publish_ms = job["publishTimeMs"].as_i64().unwrap_or(0);
                        scheduled_tasks.push(json!({
                            "recordId": job["recordId"].as_str().or_else(|| job["id"].as_str()).unwrap_or(""),
                            "title": job["title"].as_str().unwrap_or(""),
                            "publishTime": publish_ms,
                            "remainingMs": (publish_ms - now_ms as i64).max(0)
                        }));
                    }
                }
            }
        }
        let scheduled_count = scheduled_tasks.len();
        json!({
            "capabilities": {
                "sourceScan": true,
                "remoteAccounts": true,
                "remoteRecords": true,
                "import": true,
                "publisherControl": true,
                "musicValidation": true,
                "schedulerPlatforms": ["xiaohongshu", "douyin"]
            },
            "configured": { "feishu": feishu_ok, "yixiaoer": yixiaoer_ok },
            "scheduler": {
                "running": running,
                "activePlatforms": if running { json!(["xiaohongshu", "douyin"]) } else { json!([]) },
                "nextCheck": Value::Null,
                "scheduledCount": scheduled_count,
                "scheduledTasks": scheduled_tasks,
                "recoveryRequired": [],
                "schedule": Value::Null,
                "recentLogs": [],
                "currentProgress": Value::Null
            },
            "imports": []
        })
    })
    .await;
    match result {
        Ok(data) => json_response(StatusCode::OK, data),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "发布状态暂不可读取"),
    }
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
    if !super::rongjing::export_directory_is_current(root, &identity) {
        return Err("发布工作区已变化".into());
    }
    let publications = child(&directory, ".publishing")?;
    let planning = child(&directory, ".zhifa")?;
    let store = optional_json(publications.as_ref(), "workspace.json")?;
    let (revision, mut accounts, tasks) = if let Some(store) = store {
        let root_matches = store["projectRoot"].as_str().map(Path::new) == Some(root);
        let revision = store["revision"]
            .as_u64()
            .filter(|value| *value <= 9_007_199_254_740_991)
            .ok_or("发布记录版本无效")?;
        if store["version"] != 1 || store["projectId"] != project || !root_matches {
            return Err("发布记录版本或项目归属不符".into());
        }
        let bindings = store["bindings"].as_array().ok_or("发布账号记录格式无效")?;
        let tasks = store["tasks"].as_array().ok_or("发布任务记录格式无效")?;
        let names: HashMap<_, _> = bindings
            .iter()
            .filter_map(|item| Some((item["id"].as_str()?, item["name"].as_str()?)))
            .collect();
        (
            revision,
            bindings.iter().map(binding_view).collect(),
            tasks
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
    if !super::rongjing::export_directory_is_current(root, &identity) {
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
