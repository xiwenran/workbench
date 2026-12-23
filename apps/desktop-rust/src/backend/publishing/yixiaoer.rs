use super::feishu::{get_yixiaoer, integration_state, read_settings_root, ProjectAnchor, Reply};
use crate::{
    backend::{error, json_response, Backend, Body},
    conversations::is_thread_id,
    workspace::PublishingSchedule,
};
use hyper::{Response, StatusCode, Uri};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc};
use url::Url;

mod authorization;
#[cfg(feature = "desktop")]
#[path = "yixiaoer/feedback.rs"]
mod feedback;
#[cfg(feature = "desktop")]
#[path = "yixiaoer/trend.rs"]
mod trend;
mod products;
pub(super) mod music_library;
pub(in crate::backend) use products::handle as product_cards;
#[cfg(feature = "desktop")]
pub(in crate::backend::publishing) use products::{
    preview_card, read_approved_card, save_approved_card, ApprovedCard, CardQuery, CardSelection,
};
#[cfg(not(feature = "desktop"))]
pub(in crate::backend::publishing) use products::read_approved_card;
#[cfg(feature = "desktop")]
pub(in crate::backend) use trend::trend as feedback_trend;
#[cfg(feature = "desktop")]
pub(in crate::backend) use feedback::{contents as feedback_contents, current_binding as feedback_connection_binding, FeedbackBatch};
#[cfg(feature = "desktop")]
pub(in crate::backend) use feedback::contents_checked as feedback_contents_checked;
pub(super) mod receipts;
pub(super) mod submission;
pub(in crate::backend) use authorization::update as authorize;
pub(super) use authorization::snapshot as saved_authorization;

const UPLINK: &str = "https://www.yixiaoer.cn";
const PAGE_SIZE: usize = 200;

pub(super) fn cli_configured(backend: &Backend) -> bool {
    connection(backend).is_ok()
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum SettingsAction {
    Read,
    SaveFields { team_id: String, client_id: String },
    SetKey { input: String, remember: bool },
    RestoreSaved,
    Check,
    ReadSchedule,
    SaveSchedule { schedule: PublishingSchedule, expected_revision: String },
    SetPublishingHost { enabled: bool, expected_revision: String },
    SaveSchedulePeriods { periods: Value, expected_revision: String },
}

#[derive(PartialEq, Eq)]
struct Connection {
    team: String,
    key: String,
    generation: u64,
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, uri: &Uri) -> Response<Body> {
    let project = uri
        .query()
        .and_then(|query| Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
        .and_then(|url| {
            let mut params = url.query_pairs().filter(|(key, _)| key == "projectId");
            let project = params.next()?.1.into_owned();
            (is_thread_id(&project) && params.next().is_none()).then_some(project)
        });
    let Some(project) = project else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    match tokio::task::spawn_blocking(move || accounts(&backend, &project)).await {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err((status, msg))) => error(status, &msg),
        Err(_) => error(StatusCode::BAD_GATEWAY, "蚁小二账号查询未完成"),
    }
}

pub(super) fn accounts(backend: &Backend, project: &str) -> Result<Value, (StatusCode, String)> {
    let scope = ProjectAnchor::open(backend, project)?;
    let scoped = || {
        if !scope.current(backend, project) {
            return Err((
                StatusCode::CONFLICT,
                "发布工作区已变化，请刷新后查询".into(),
            ));
        }
        Ok(())
    };
    let connection =
        connection(backend).map_err(|message| (StatusCode::SERVICE_UNAVAILABLE, message))?;
    scoped()?;
    let remote = read_accounts(&connection, get_yixiaoer)
        .map_err(|message| (StatusCode::BAD_GATEWAY, message))?;
    scoped()?;
    let directory = scope
        .open_directory()
        .map_err(|message| (StatusCode::CONFLICT, message))?;
    let (authorization, revision, bindings) =
        authorization::snapshot(&directory).map_err(|message| (StatusCode::CONFLICT, message))?;
    scoped()?;
    if integration_state(backend)
        .ok()
        .is_none_or(|state| state.generation() != connection.generation)
    {
        return Err((
            StatusCode::CONFLICT,
            "发布连接已更新，请重新读取账号".into(),
        ));
    }
    Ok(json!({"accounts": remote, "authorization": authorization,
        "authorizationRevision":revision,"authorizationBindings":bindings}))
}

fn connection(backend: &Backend) -> Result<Connection, String> {
    let settings = integration_state(backend)?;
    let (profile, vault) = read_settings_root(&backend.engine.app_data)?;
    let team = profile["integrations"]["zhifa"]["yixiaoer"]["teamId"]
        .as_str()
        .filter(|value| id(value))
        .ok_or("请先保存蚁小二团队编号")?
        .to_owned();
    let key = settings
        .read_slot(vault.as_ref().map(Option::as_ref), "yixiaoerApiKey")?
        .ok_or("请先在发布账号设置中配置蚁小二 API Key")?;
    Ok(Connection {
        team,
        key,
        generation: settings.generation(),
    })
}

pub(in crate::backend) fn apply_settings(
    backend: &Backend,
    project: &str,
    action: SettingsAction,
) -> Result<Value, String> {
    let _connection_gate = if matches!(action, SettingsAction::SaveFields { .. } | SettingsAction::SetKey { .. } | SettingsAction::RestoreSaved) {
        Some(backend.yixiaoer_connection_gate.lock().map_err(|_|"蚁小二连接状态不可用")?)
    } else { None };
    if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let project_scope = ProjectAnchor::open(backend, project).map_err(|(_, error)| error)?;
    let current = || {
        if !backend.closing.load(std::sync::atomic::Ordering::Acquire)
            && project_scope.current(backend, project)
        {
            Ok(())
        } else {
            Err("发布工作区已变化，请重新打开账号设置".to_owned())
        }
    };
    let root = &backend.engine.app_data;
    if matches!(action, SettingsAction::Check) {
        let configured = connection(backend)?;
        current()?;
        verify_team(&configured, &get_yixiaoer)?;
        current()?;
        if integration_state(backend)?.generation() != configured.generation {
            return Err("发布连接已更新，请重新检查".into());
        }
        return Ok(json!({"connected":true}));
    }
    let mut settings = integration_state(backend)?;
    current()?;
    match action {
        SettingsAction::Read => (),
        SettingsAction::SaveFields { team_id, client_id } => {
            let team = team_id.trim();
            let client = client_id.trim();
            if (!team.is_empty() && !id(team)) || (!client.is_empty() && !id(client)) {
                return Err("蚁小二团队或客户端编号无效".into());
            }
            backend
                .workspace
                .save_publishing_yixiaoer_fields(team, client)
                .map_err(|_| "蚁小二编号未保存")?;
            settings.change_generation();
        }
        SettingsAction::SetKey { input, remember } => {
            settings.set_yixiaoer_key(root, &input, remember)?
        }
        SettingsAction::RestoreSaved => settings.restore_yixiaoer_key(),
        SettingsAction::ReadSchedule => return backend.workspace.publishing_schedule(),
        SettingsAction::SaveSchedule { schedule, expected_revision } => {
            let saved = backend.workspace.save_publishing_schedule(schedule, &expected_revision, current)?;
            return Ok(schedule_saved(backend, &mut settings, saved));
        }
        SettingsAction::SetPublishingHost { enabled, expected_revision } => {
            let saved = backend.workspace.set_publishing_host(enabled, &expected_revision, current)?;
            return Ok(schedule_saved(backend, &mut settings, saved));
        }
        SettingsAction::SaveSchedulePeriods { periods, expected_revision } => {
            let saved = backend.workspace.save_publishing_periods(periods, &expected_revision, current)?;
            return Ok(schedule_saved(backend, &mut settings, saved));
        }
        SettingsAction::Check => unreachable!(),
    }
    let (data, vault) = read_settings_root(root)?;
    let config = &data["integrations"]["zhifa"]["yixiaoer"];
    let config_id = |field| {
        config[field]
            .as_str()
            .filter(|text| id(text))
            .unwrap_or_default()
    };
    let state = if settings.is_yixiaoer_session() {
        "session"
    } else {
        match settings.read_slot(vault.as_ref().map(Option::as_ref), "yixiaoerApiKey") {
            Ok(Some(_)) => "saved",
            Ok(None) => "absent",
            Err(_) => "unreadable",
        }
    };
    Ok(json!({"teamId":config_id("teamId"),"clientId":config_id("clientId"),"entry":state}))
}

fn schedule_saved(backend: &Backend, connection: &mut super::feishu::ConnectionState, saved: Value) -> Value {
    connection.change_generation();
    if let Some(worker) = backend.publishing_scheduler.get() {
        worker.thread().unpark();
    }
    saved
}

pub(super) fn json_id(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if id(text) => Some(text.clone()),
        Value::Number(num) => {
            let text = num.to_string();
            id(&text).then_some(text)
        }
        _ => None,
    }
}

fn verify_team(
    profile: &Connection,
    request: &impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<bool, String> {
    let url = address("/api/teams")?;
    let data = body(request(&url, &profile.key)?)?;
    let teams = items(data).ok_or("蚁小二团队列表格式无效")?;
    let teams = teams
        .iter()
        .map(|team| json_id(&team["id"]).ok_or("蚁小二团队列表缺少有效编号"))
        .collect::<Result<HashSet<_>, _>>()?;
    if teams.contains(profile.team.as_str()) {
        Ok(teams.len() == 1)
    } else {
        Err("蚁小二授权未包含所选团队".into())
    }
}

fn read_accounts(
    profile: &Connection,
    request: impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<Vec<Value>, String> {
    Ok(read_account_rows(profile, request)?
        .iter()
        .map(|row| {
            let row_id = json_id(&row["id"]).unwrap_or_default();
            account(row, &row_id)
        })
        .collect())
}

fn read_account_rows(
    profile: &Connection,
    request: impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<Vec<Value>, String> {
    read_account_rows_from(profile, "/api/v2/platform/accounts", request)
}

fn read_account_rows_from(
    profile: &Connection,
    mut route: &str,
    request: impl Fn(&Url, &str) -> Result<Reply, String>,
) -> Result<Vec<Value>, String> {
    let _one_team = verify_team(profile, &request)?;
    let mut found = Vec::new();
    let mut ids = HashSet::new();
    let mut page = 1usize;
    loop {
        let fetch = |origin| {
            let mut url = address(origin)?;
            url.query_pairs_mut()
                .append_pair("page", &page.to_string())
                .append_pair("size", &PAGE_SIZE.to_string());
            request(&url, &profile.key)
        };
        let mut response = fetch(route)?;
        if page == 1 && response.status == 404 && route == "/api/v2/platform/accounts" {
            route = "/api/platform-accounts";
            response = fetch(route)?;
        }
        let data = body(response)?;
        if let Some(observed) = number(&data["page"]).filter(|value| *value > 0) {
            if observed != page {
                return Err("蚁小二账号分页返回了不同的页码".into());
            }
        }
        let total = number(&data["totalSize"]).filter(|total| *total > 0);
        let effective_size = number(&data["size"])
            .filter(|size| (1..=PAGE_SIZE).contains(size))
            .unwrap_or(PAGE_SIZE);
        let rows = items(data).ok_or("蚁小二账号列表格式无效")?;
        let size = rows.len();
        for row in rows {
            let account_id = json_id(&row["id"]).ok_or("蚁小二账号编号无效")?;
            if !ids.insert(account_id) {
                return Err("蚁小二账号列表出现重复记录".into());
            }
            // 与原版 Node 逻辑一致：若接口返回了 teamId（兼容字符串或数字）则按所选团队过滤；
            // 若接口本身不返回 teamId 字段（Null/缺失），在已通过 /api/teams 校验的前提下正常接收。
            if let Some(team) = json_id(&row["teamId"]) {
                if team != profile.team {
                    continue;
                }
            }
            found.push(row);
        }
        if total.is_some_and(|total| ids.len() >= total)
            || (total.is_none() && size < effective_size)
        {
            return Ok(found);
        }
        if size == 0 {
            return Err("蚁小二账号分页不完整，请刷新后重试".into());
        }
        page = page.checked_add(1).ok_or("蚁小二账号分页超出范围")?;
    }
}

fn address(path: &str) -> Result<Url, String> {
    Url::parse(&format!("{UPLINK}{path}")).map_err(|_| "蚁小二连接地址无效".into())
}

fn body(reply: Reply) -> Result<Value, String> {
    if !(200..300).contains(&reply.status) {
        return Err(format!("蚁小二查询失败（HTTP {}）", reply.status));
    }
    if reply.data["statusCode"]
        .as_i64()
        .is_some_and(|code| code != 0)
    {
        return Err("蚁小二账号查询未成功，请检查连接状态".into());
    }
    let mut data = reply.data;
    if let Some(fields) = data.as_object_mut() {
        if fields.contains_key("statusCode")
            || fields.contains_key("code")
            || fields.get("data").is_some_and(Value::is_object)
        {
            return Ok(fields.remove("data").unwrap_or(data));
        }
    }
    Ok(data)
}

fn items(value: Value) -> Option<Vec<Value>> {
    if let Value::Array(items) = value {
        Some(items)
    } else {
        value["data"].as_array().cloned()
    }
}

fn number(value: &Value) -> Option<usize> {
    value
        .as_u64()
        .and_then(|number| usize::try_from(number).ok())
        .or_else(|| value.as_str()?.parse().ok())
}

fn id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn account(row: &Value, id: &str) -> Value {
    let mut seen = HashSet::new();
    let aliases = [
        "platformAccountName",
        "accountName",
        "name",
        "nick",
        "nickname",
        "nickName",
        "userName",
        "displayName",
        "remark",
        "remarkName",
        "memo",
        "platformAccountNickname",
        "platformAccountRemark",
        "platformAccountAlias",
        "alias",
    ]
    .into_iter()
    .filter_map(|field| row[field].as_str().map(str::trim))
    .filter(|value| !value.is_empty() && seen.insert(value.to_lowercase()))
    .collect::<Vec<_>>();
    let login = row
        .get("status")
        .filter(|value| !value.is_null())
        .or_else(|| row.get("loginStatus"));
    let login = login.filter(|value| value.is_string() || value.is_number());
    let mut account = json!({"id":id,"platformName":row["platformName"].as_str().unwrap_or_default(),
        "platformAccountName":row["platformAccountName"].as_str().unwrap_or_default(),
        "aliases":aliases,"frozen":truthy(row.get("isFreeze").filter(|value| !value.is_null()).unwrap_or(&row["frozen"]))});
    if let Some(login) = login {
        account["loginStatus"] = login.clone();
    }
    for key in ["operable", "authenticated"] {
        if let Some(value) = row.get(key) {
            account[key] = json!(truthy(value));
        }
    }
    account
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

#[cfg(test)]
#[test]
fn yixiaoer_account_read_checks_team_pages_and_preserves_legacy_authorization() {
    use std::cell::RefCell;

    let profile = Connection {
        team: "team-ok".into(),
        key: "fixture-entry".into(),
        generation: 0,
    };
    let requests = RefCell::new(Vec::new());
    let query = |url: &Url, key: &str| {
        assert_eq!(url.host_str(), Some("www.yixiaoer.cn"));
        assert_eq!(key, "fixture-entry");
        let path = url.path().to_owned();
        let page = url
            .query_pairs()
            .find(|(key, _)| key == "page")
            .map(|(_, value)| value.into_owned());
        requests.borrow_mut().push((path.clone(), page.clone()));
        let (status, data) = match (path.as_str(), page.as_deref()) {
            ("/api/teams", None) => (
                200,
                json!({"statusCode":0,"data":[{"id":"team-ok"},{"id":"team-other"}]}),
            ),
            ("/api/v2/platform/accounts", Some("1")) => (404, Value::Null),
            ("/api/platform-accounts", Some("1")) => (
                200,
                json!({"data":{"page":1,"size":2,"totalSize":3,"data":[
                    {"id":"id-1","teamId":"team-ok","platformName":"小红书","platformAccountName":"样例号",
                     "memo":"旧别名","status":1,"operable":false,"privateField":"fixture-entry"},
                    {"id":"excluded","teamId":"team-other","platformName":"抖音","platformAccountName":"其他团队"}
                ]}}),
            ),
            ("/api/platform-accounts", Some("2")) => (
                200,
                json!({"page":2,"size":2,"totalSize":3,"data":[
                    {"id":"id-2","teamId":"team-ok","platformName":"抖音","platformAccountName":"抖音样例","isFreeze":true}
                ]}),
            ),
            _ => panic!("unexpected endpoint"),
        };
        Ok(Reply { status, data })
    };
    let accounts = read_accounts(&profile, query).unwrap();
    assert_eq!(requests.borrow().len(), 4);
    assert_eq!(accounts.len(), 2);
    assert_eq!(accounts[0]["aliases"], json!(["样例号", "旧别名"]));
    assert_eq!(accounts[0]["loginStatus"], 1);
    assert_eq!(accounts[0]["operable"], false);
    assert_eq!(accounts[1]["frozen"], true);
    assert!(!json!(accounts).to_string().contains("fixture-entry"));
    let root = tempfile::tempdir().unwrap();
    let runtime = root.path().join(".zhifa/runtime");
    std::fs::create_dir_all(&runtime).unwrap();
    let legacy = json!({"xiaohongshu":["旧别名"],"douyin":[]});
    std::fs::write(runtime.join("authorization.json"), legacy.to_string()).unwrap();
    let directory =
        cap_std::fs::Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
    assert_eq!(authorization::snapshot(&directory).unwrap().0, legacy);
    for teams in [
        json!([{"id":"team-ok"}]),
        json!([{"id":"team-ok"},{"id":"team-other"}]),
    ] {
        let loaded = read_accounts(&profile, |url, _| {
            let data = if url.path().ends_with("/teams") {
                json!({"data":teams})
            } else {
                json!({"data":[{"id":"id-old","platformName":"抖音"}]})
            };
            Ok(Reply { status: 200, data })
        });
        assert!(loaded.is_ok());
        assert_eq!(loaded.unwrap().len(), 1);
    }
    let wrong = Connection {
        team: "not-authorized".into(),
        ..profile
    };
    let seen = RefCell::new(0);
    let failed = read_accounts(&wrong, |url, _| {
        *seen.borrow_mut() += 1;
        assert!(url.path().ends_with("/teams"));
        Ok(Reply {
            status: 200,
            data: json!({"data":[{"id":"team-ok"}]}),
        })
    });
    assert!(failed.unwrap_err().contains("未包含"));
    assert_eq!(*seen.borrow(), 1);
}
