use super::{
    address, connection, get_yixiaoer, id, json_id, number, read_accounts, Backend, Reply,
};
use crate::backend::publishing::feishu::Platform;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Url;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const TASK_CACHE_TTL: Duration = Duration::from_secs(45);
const RECOVERY_CUTOFF_BUFFER_MS: i64 = 24 * 60 * 60 * 1_000;

struct TaskCache {
    scope_key: String,
    fetched_at: Instant,
    complete: bool,
    covered_cutoff_ms: Option<i64>,
    tasks: Vec<Value>,
}

fn task_cache() -> &'static Mutex<Option<TaskCache>> {
    static CACHE: OnceLock<Mutex<Option<TaskCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

pub(super) fn invalidate_task_cache() {
    if let Ok(mut guard) = task_cache().lock() {
        *guard = None;
    }
}

fn cache_scope_key(team: &str, api_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(team.as_bytes());
    hasher.update([0]);
    hasher.update(api_key.as_bytes());
    format!("{:x}", hasher.finalize())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::backend::publishing) enum Status {
    Published,
    Failed,
    Pending,
    Unknown,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::backend::publishing) enum Recovery {
    Published(String),
    Failed(String),
    Pending(String),
    Absent {
        task_list_hash: String,
        checked_at: i64,
    },
    Unknown,
}

pub(in crate::backend::publishing) fn lookup(
    backend: &Backend,
    platform: Platform,
    task_id: &str,
    account_id: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Status, String> {
    if !id(task_id) || !id(account_id) {
        return Err("原蚁小二任务或账号编号无效".into());
    }
    with_account(backend, platform, account_id, guard, |_, team, request| {
        read_task(task_id, account_id, team, request)
    })
}

pub(in crate::backend::publishing) fn lookup_recovery(
    backend: &Backend,
    task_id: Option<&str>,
    account_id: &str,
    account_name: &str,
    title: &str,
    reference_ms: Option<i64>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Recovery, String> {
    let account_name = account_name.trim();
    let title = title.trim();
    if task_id.is_some_and(|task_id| !id(task_id))
        || !id(account_id)
        || account_name.is_empty()
        || title.is_empty()
    {
        return Err("原蚁小二任务、账号或发布标题无效".into());
    }
    let profile = connection(backend)?;
    let scope_key = cache_scope_key(&profile.team, &profile.key);
    with_account(
        backend,
        Platform::Xiaohongshu,
        account_id,
        guard,
        |accounts, team, request| {
            let mut matching_names = accounts.iter().filter(|account| {
                account["aliases"]
                    .as_array()
                    .is_some_and(|names| names.iter().any(|name| name == account_name))
            });
            let nickname_unique = matching_names
                .next()
                .is_some_and(|account| account["id"] == account_id)
                && matching_names.next().is_none();
            let cutoff_ms = reference_ms
                .filter(|reference| *reference > 0)
                .map(|reference| reference.saturating_sub(RECOVERY_CUTOFF_BUFFER_MS));
            let tasks = read_tasks_cached(&scope_key, cutoff_ms, task_id, request)?;
            recover_task(
                &tasks,
                task_id,
                account_id,
                account_name,
                title,
                reference_ms,
                team,
                nickname_unique,
            )
        },
    )
}

fn with_account<T>(
    backend: &Backend,
    platform: Platform,
    account_id: &str,
    guard: &impl Fn() -> Result<(), String>,
    inspect: impl FnOnce(&[Value], &str, &dyn Fn(&Url) -> Result<Reply, String>) -> Result<T, String>,
) -> Result<T, String> {
    let profile = connection(backend)?;
    let current = || -> Result<(), String> {
        guard()?;
        if connection(backend)? != profile {
            return Err("发布连接已变化，请重新核对".into());
        }
        Ok(())
    };
    let request = |url: &Url, key: &str| {
        current()?;
        get_yixiaoer(url, key)
    };
    let accounts: Vec<_> = read_accounts(&profile, request)?
        .into_iter()
        .filter(|account| {
            account["platformName"].as_str().is_some_and(|name| {
                name == platform.name() || name.eq_ignore_ascii_case(platform.key())
            })
        })
        .collect();
    if !accounts.iter().any(|account| account["id"] == account_id) {
        return Err("当前蚁小二团队未包含原发布账号".into());
    }
    let result = inspect(&accounts, &profile.team, &|url| request(url, &profile.key))?;
    current()?;
    Ok(result)
}

fn task_page(
    page: usize,
    size: usize,
    route: &mut &str,
    request: &dyn Fn(&Url) -> Result<Reply, String>,
) -> Result<Value, String> {
    let fetch = |route| {
        let mut url = address(route)?;
        url.query_pairs_mut()
            .append_pair("page", &page.to_string())
            .append_pair("size", &size.to_string());
        request(&url)
    };
    let mut reply = fetch(route)?;
    if page == 1 && reply.status == 404 {
        *route = "/api/taskSets";
        reply = fetch(route)?;
    }
    if !(200..300).contains(&reply.status) {
        return Err(format!("蚁小二原任务核对失败（HTTP {}）", reply.status));
    }
    if ["statusCode", "code"].iter().any(|key| {
        reply
            .data
            .get(*key)
            .is_some_and(|value| number(value) != Some(0))
    }) {
        return Err("蚁小二原任务核对未成功".into());
    }
    if reply.data["data"].is_object() {
        Ok(reply.data["data"].take())
    } else {
        Ok(reply.data)
    }
}

fn read_task(
    task_id: &str,
    account_id: &str,
    team: &str,
    request: impl Fn(&Url) -> Result<Reply, String>,
) -> Result<Status, String> {
    const PAGE_SIZE: usize = 100;
    let mut seen = HashSet::new();
    let mut route = "/api/v2/taskSets";
    for page in 1..=20 {
        let page_data = task_page(page, PAGE_SIZE, &mut route, &request)?;
        if page_data
            .get("page")
            .is_some_and(|value| number(value) != Some(page))
        {
            return Err("蚁小二任务分页返回了不同的页码".into());
        }
        let rows = page_data
            .as_array()
            .or_else(|| page_data["data"].as_array())
            .filter(|rows| rows.len() <= PAGE_SIZE)
            .ok_or("蚁小二任务列表格式无效")?;
        let mut observed = None;
        for row in rows {
            let key = json_id(&row["id"])
                .or_else(|| json_id(&row["taskSetId"]))
                .ok_or("蚁小二任务缺少有效编号")?;
            if !seen.insert(key) {
                return Err("蚁小二任务分页出现重复编号".into());
            }
            if json_id_matches(&row["id"], task_id) || json_id_matches(&row["taskSetId"], task_id) {
                if observed.is_some() {
                    return Err("蚁小二任务编号归属不唯一".into());
                }
                observed = Some(task_status(row, account_id, team)?);
            }
        }
        if let Some(status) = observed {
            return Ok(status);
        }
        if rows.len() < PAGE_SIZE
            || number(&page_data["totalSize"]).is_some_and(|total| seen.len() >= total)
        {
            break;
        }
    }
    Ok(Status::Unknown)
}

fn read_tasks_cached(
    scope_key: &str,
    cutoff_ms: Option<i64>,
    exact_task_id: Option<&str>,
    request: &dyn Fn(&Url) -> Result<Reply, String>,
) -> Result<Vec<Value>, String> {
    let exact_in = |tasks: &[Value], id: &str| {
        tasks
            .iter()
            .any(|task| json_id_matches(&task["taskSetId"], id) || json_id_matches(&task["id"], id))
    };
    if let Ok(guard) = task_cache().lock() {
        if let Some(cached) = guard.as_ref() {
            let fresh = cached.fetched_at.elapsed() <= TASK_CACHE_TTL;
            let same_scope = cached.scope_key == scope_key;
            let covers_cutoff = cached.complete
                || match (cached.covered_cutoff_ms, cutoff_ms) {
                    (Some(cached_cutoff), Some(needed)) => cached_cutoff <= needed,
                    _ => false,
                };
            let covers_exact = exact_task_id.is_none_or(|id| cached.complete || exact_in(&cached.tasks, id));
            if fresh && same_scope && covers_cutoff && covers_exact {
                return Ok(cached.tasks.clone());
            }
        }
    }
    let (tasks, complete) = read_tasks_window(request, cutoff_ms, exact_task_id)?;
    if let Ok(mut guard) = task_cache().lock() {
        *guard = Some(TaskCache {
            scope_key: scope_key.to_owned(),
            fetched_at: Instant::now(),
            complete,
            covered_cutoff_ms: cutoff_ms,
            tasks: tasks.clone(),
        });
    }
    Ok(tasks)
}

#[cfg_attr(not(test), allow(dead_code))]
fn read_all_tasks(request: &dyn Fn(&Url) -> Result<Reply, String>) -> Result<Vec<Value>, String> {
    read_tasks_window(request, None, None).map(|(tasks, _)| tasks)
}

fn read_tasks_window(
    request: &dyn Fn(&Url) -> Result<Reply, String>,
    cutoff_ms: Option<i64>,
    exact_task_id: Option<&str>,
) -> Result<(Vec<Value>, bool), String> {
    const PAGE_SIZE: usize = 200;
    const MAX_PAGES: usize = 100;
    let mut route = "/api/v2/taskSets";
    let mut tasks = Vec::new();
    let mut seen = HashSet::new();
    let mut expected = None;
    let mut exact_found = false;
    for page in 1..=MAX_PAGES {
        let mut data = task_page(page, PAGE_SIZE, &mut route, request)?;
        if data
            .get("page")
            .is_some_and(|value| number(value) != Some(page))
        {
            return Err("蚁小二任务分页返回了不同的页码".into());
        }
        let size = match data.get("size") {
            Some(value) => number(value)
                .filter(|size| (1..=PAGE_SIZE).contains(size))
                .ok_or("蚁小二任务分页大小无效")?,
            None => PAGE_SIZE,
        };
        let total = number(&data["totalSize"]).ok_or("蚁小二未返回任务总数，无法确认完整核对")?;
        if expected
            .replace((total, size))
            .is_some_and(|previous| previous != (total, size))
        {
            return Err("蚁小二任务列表在核对期间发生变化".into());
        }
        let Some(Value::Array(mut rows)) = data.get_mut("data").map(Value::take) else {
            return Err("蚁小二任务列表格式无效".into());
        };
        if rows.len() != size.min(total.saturating_sub(tasks.len())) {
            return Err("蚁小二任务分页数量不一致，无法确认完整核对".into());
        }
        let mut page_has_timestamp = false;
        let mut page_all_older_than_cutoff = cutoff_ms.is_some();
        for row in &mut rows {
            let row_id = json_id(&row["id"]);
            let task_id = json_id(&row["taskSetId"]);
            if row_id.is_none() && task_id.is_none() {
                return Err("蚁小二任务缺少有效编号".into());
            }
            let second = task_id.filter(|id| row_id.as_ref() != Some(id));
            if row_id
                .into_iter()
                .chain(second)
                .any(|key| !seen.insert(key))
            {
                return Err("蚁小二任务分页出现重复编号".into());
            }
            retain_task_evidence(row);
            if let Some(target_id) = exact_task_id {
                if json_id_matches(&row["taskSetId"], target_id) || json_id_matches(&row["id"], target_id) {
                    exact_found = true;
                }
            }
            if let Some(cutoff) = cutoff_ms {
                if let Some(created_at) = task_created_at(&row["createdAt"]) {
                    page_has_timestamp = true;
                    if created_at >= cutoff {
                        page_all_older_than_cutoff = false;
                    }
                } else {
                    page_all_older_than_cutoff = false;
                }
            }
        }
        tasks.extend(rows);
        if tasks.len() == total {
            return Ok((tasks, true));
        }
        if page_has_timestamp
            && page_all_older_than_cutoff
            && exact_task_id.is_none_or(|_| exact_found)
        {
            return Ok((tasks, false));
        }
    }
    Err("蚁小二任务列表超过本次可完整核对的页数".into())
}

fn retain_task_evidence(row: &mut Value) {
    if let Some(fields) = row.as_object_mut() {
        fields.retain(|key, _| {
            matches!(
                key.as_str(),
                "id" | "taskSetId"
                    | "taskSetStatus"
                    | "title"
                    | "teamId"
                    | "platform"
                    | "platformName"
                    | "platforms"
                    | "platformAccountId"
                    | "nickName"
                    | "accountForms"
                    | "accountTotal"
                    | "createdAt"
            )
        });
    }
    if let Some(forms) = row.get_mut("accountForms").and_then(Value::as_array_mut) {
        for form in forms {
            if let Some(fields) = form.as_object_mut() {
                fields.retain(|key, _| key == "platformAccountId");
            }
        }
    }
}

fn task_key(task: &Value) -> Option<String> {
    json_id(&task["taskSetId"]).or_else(|| json_id(&task["id"]))
}

fn recover_task(
    tasks: &[Value],
    task_id: Option<&str>,
    account_id: &str,
    account_name: &str,
    title: &str,
    reference_ms: Option<i64>,
    team: &str,
    nickname_unique: bool,
) -> Result<Recovery, String> {
    let exact_id = |task: &Value| {
        task_id.is_some_and(|id| {
            json_id_matches(&task["taskSetId"], id) || json_id_matches(&task["id"], id)
        })
    };
    let mut matching_ids = tasks.iter().filter(|task| exact_id(task));
    let mut failed_id = None;
    if let Some(task) = matching_ids.next() {
        if matching_ids.next().is_some() || !xiaohongshu_task(task) {
            return Ok(Recovery::Unknown);
        }
        let id = task_id.ok_or("原蚁小二任务缺少编号")?.to_owned();
        match task_status(task, account_id, team) {
            Ok(Status::Published) => return Ok(Recovery::Published(id)),
            Ok(Status::Pending) => return Ok(Recovery::Pending(id)),
            Ok(Status::Failed) => failed_id = Some(id),
            _ => return Ok(Recovery::Unknown),
        }
    }

    // The older publisher truncated Xiaohongshu titles at 20 UTF-16 units.
    let mut units = 0;
    let legacy_title: String = title
        .chars()
        .take_while(|ch| {
            units += ch.len_utf16();
            units <= 20
        })
        .collect();
    let checked_at = epoch_ms(OffsetDateTime::now_utc());
    let reference_ms = reference_ms.filter(|reference| *reference > 0 && *reference <= checked_at);
    let mut candidate = None;
    for task in tasks.iter().filter(|task| !exact_id(task)) {
        let status = classify(task);
        if status == Status::Failed || !xiaohongshu_task(task) {
            continue;
        }
        let Some(owned) = candidate_owner(task, account_id, account_name, nickname_unique) else {
            continue;
        };
        let remote_title = task["title"]
            .as_str()
            .map(str::trim)
            .filter(|title| !title.is_empty());
        if match remote_title {
            Some(remote) => remote != title && remote != legacy_title.trim_end(),
            None => !owned && !json_id_matches(&task["platformAccountId"], account_id),
        } {
            continue;
        }
        let Some((created_at, reference)) = task_created_at(&task["createdAt"]).zip(reference_ms)
        else {
            return Ok(Recovery::Unknown);
        };
        if created_at.div_euclid(1_000) < reference.div_euclid(1_000) && status == Status::Published
        {
            continue;
        }
        // Only link a name match within the same five-minute interval used to
        // protect an unresolved submission from a premature retry.
        if created_at.div_euclid(1_000) < reference.div_euclid(1_000)
            || created_at > reference.saturating_add(300_000).min(checked_at)
            || remote_title.is_none()
            || !owned
            || !team_matches(task, team)
            || status == Status::Unknown
            || candidate.is_some()
        {
            return Ok(Recovery::Unknown);
        }
        let id = task_key(task).ok_or("蚁小二任务缺少有效编号")?;
        candidate = Some(match status {
            Status::Published => Recovery::Published(id),
            Status::Pending => Recovery::Pending(id),
            _ => return Ok(Recovery::Unknown),
        });
    }
    if let Some(candidate) = candidate {
        return Ok(candidate);
    }
    if let Some(id) = failed_id {
        return Ok(Recovery::Failed(id));
    }
    if reference_ms.is_none() {
        return Ok(Recovery::Unknown);
    }
    let bytes = serde_json::to_vec(tasks).map_err(|_| "蚁小二任务核对证据无法保存")?;
    Ok(Recovery::Absent {
        task_list_hash: format!("{:x}", Sha256::digest(bytes)),
        checked_at,
    })
}

fn epoch_ms(time: OffsetDateTime) -> i64 {
    (time.unix_timestamp_nanos() / 1_000_000) as i64
}

fn task_created_at(value: &Value) -> Option<i64> {
    let numeric = value
        .as_i64()
        .or_else(|| value.as_str()?.trim().parse().ok());
    match numeric {
        Some(seconds @ 1_000_000_000..=9_999_999_999) => Some(seconds * 1_000),
        Some(milliseconds @ 1_000_000_000_000..=9_999_999_999_999) => Some(milliseconds),
        Some(_) => None,
        None => OffsetDateTime::parse(value.as_str()?.trim(), &Rfc3339)
            .ok()
            .map(epoch_ms),
    }
}

fn xiaohongshu_task(task: &Value) -> bool {
    let xiaohongshu = |name: &str| name == "小红书" || name.eq_ignore_ascii_case("xiaohongshu");
    ["platformName", "platform"].iter().all(|key| {
        task[*key]
            .as_str()
            .is_none_or(|name| name.trim().is_empty() || xiaohongshu(name.trim()))
    }) && task["platforms"].as_array().is_none_or(|platforms| {
        platforms.is_empty()
            || platforms
                .iter()
                .filter_map(Value::as_str)
                .any(|name| xiaohongshu(name.trim()))
    })
}

fn candidate_owner(
    task: &Value,
    account_id: &str,
    account_name: &str,
    nickname_unique: bool,
) -> Option<bool> {
    let account = &task["platformAccountId"];
    let nickname = task["nickName"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let nickname_matches = nickname == Some(account_name);
    let account_matches = json_id_matches(account, account_id);
    let forms = &task["accountForms"];
    if !forms.is_null() {
        let Some(forms) = forms.as_array() else {
            return Some(false);
        };
        let form_matches = forms
            .iter()
            .any(|form| json_id_matches(&form["platformAccountId"], account_id));
        if form_matches || account_matches || nickname_matches {
            return Some(
                form_matches && forms.len() == 1 && (account.is_null() || account_matches),
            );
        }
        return (forms.is_empty()
            || forms
                .iter()
                .any(|form| json_id(&form["platformAccountId"]).is_none()))
        .then_some(false);
    }
    let single = task["accountTotal"].is_null() || number(&task["accountTotal"]) == Some(1);
    if account_matches || nickname_matches {
        return Some(single && (account_matches || (account.is_null() && nickname_unique)));
    }
    (json_id(account).is_none() && nickname.is_none()).then_some(false)
}

fn json_id_matches(value: &Value, expected: &str) -> bool {
    match value {
        Value::String(text) => text == expected,
        Value::Number(num) => num.to_string() == expected,
        _ => false,
    }
}

fn team_matches(task: &Value, team: &str) -> bool {
    task["teamId"].is_null() || json_id_matches(&task["teamId"], team)
}

fn task_status(task: &Value, account_id: &str, team: &str) -> Result<Status, String> {
    let account = &task["platformAccountId"];
    if !team_matches(task, team) || (!account.is_null() && !json_id_matches(account, account_id)) {
        return Err("蚁小二任务归属与原发布回执不一致".into());
    }
    if let Some(forms) = task.get("accountForms").filter(|forms| !forms.is_null()) {
        let forms = forms.as_array().ok_or("蚁小二任务账号格式无效")?;
        if !forms
            .iter()
            .any(|form| json_id_matches(&form["platformAccountId"], account_id))
        {
            return Err("蚁小二任务归属与原发布回执不一致".into());
        }
        if forms.len() != 1 {
            return Ok(Status::Unknown);
        }
    } else if account.is_null() && number(&task["accountTotal"]) != Some(1) {
        return Ok(Status::Unknown);
    }
    // The v2 summary can omit the account ID. Match only a single-account task
    // by the original task ID captured in our accepted submission receipt.
    Ok(classify(task))
}

fn classify(task: &Value) -> Status {
    match task["taskSetStatus"].as_str() {
        Some("allsuccessful") => Status::Published,
        Some("allfailed") => Status::Failed,
        Some("pending" | "publishing") => Status::Pending,
        _ => Status::Unknown,
    }
}

#[cfg(test)]
#[test]
fn task_status_matches_exact_id_and_checks_provider_ownership() {
    use serde_json::json;
    let lookup = |status, team, account| {
        read_task("original", "selected", "team", |url| {
            assert_eq!(url.path(), "/api/v2/taskSets");
            assert_eq!(url.query(), Some("page=1&size=100"));
            Ok(Reply {
                status: 200,
                data: json!({"statusCode":0,"data":{"data":[
                    {"id":1001,"taskSetStatus":"allsuccessful"},
                    {"taskSetId":"original","teamId":team,
                     "accountForms":[{"platformAccountId":account}],"taskSetStatus":status}
                ],"page":1,"totalSize":2}}),
            })
        })
    };
    assert_eq!(
        lookup("allsuccessful", "team", "selected"),
        Ok(Status::Published)
    );
    assert_eq!(lookup("allfailed", "team", "selected"), Ok(Status::Failed));
    assert_eq!(
        lookup("publishing", "team", "selected"),
        Ok(Status::Pending)
    );
    assert_eq!(
        lookup("partiallysuccessful", "team", "selected"),
        Ok(Status::Unknown)
    );
    assert!(lookup("allsuccessful", "different-team", "selected").is_err());
    assert!(lookup("allsuccessful", "team", "different-account").is_err());
    assert_eq!(
        task_status(
            &json!({"id":"original","taskSetStatus":"allsuccessful"}),
            "selected",
            "team"
        ),
        Ok(Status::Unknown)
    );
    assert_eq!(
        task_status(
            &json!({"id":"original","accountTotal":1,"taskSetStatus":"allsuccessful"}),
            "selected",
            "team"
        ),
        Ok(Status::Published)
    );
    assert_eq!(
        task_status(
            &json!({"id":"original","accountTotal":2,"taskSetStatus":"allsuccessful"}),
            "selected",
            "team"
        ),
        Ok(Status::Unknown)
    );
    assert_eq!(
        task_status(
            &json!({"taskSetStatus":"allsuccessful","accountForms":[
                {"platformAccountId":"selected"},{"platformAccountId":"other"}
            ]}),
            "selected",
            "team"
        ),
        Ok(Status::Unknown)
    );
    assert_eq!(
        read_task("missing", "selected", "team", |_| Ok(Reply {
            status: 200,
            data: json!([{"id":"unrelated","taskSetStatus":"allsuccessful"}]),
        })),
        Ok(Status::Unknown)
    );
    let routes = std::cell::RefCell::new(Vec::new());
    assert_eq!(
        read_task("original", "selected", "team", |url| {
            routes.borrow_mut().push(url.path().to_owned());
            if url.path() == "/api/v2/taskSets" {
                return Ok(Reply {
                    status: 404,
                    data: Value::Null,
                });
            }
            Ok(Reply {
                status: 200,
                data: json!({"data":[{
                    "id":"different-row-id","taskSetId":"original","platformAccountId":"selected",
                    "taskSetStatus":"allsuccessful"
                }]}),
            })
        }),
        Ok(Status::Published)
    );
    assert_eq!(routes.into_inner(), ["/api/v2/taskSets", "/api/taskSets"]);
    assert_eq!(
        read_task("1002", "selected", "team", |_| Ok(Reply {
            status: 200,
            data: json!([{"id":1001}, { "id":"row", "taskSetId":1002,
            "platformAccountId":"selected", "taskSetStatus":"allsuccessful" }]),
        })),
        Ok(Status::Published)
    );
}

#[cfg(test)]
#[test]
fn recovery_requires_a_complete_consistent_task_listing() {
    use serde_json::json;

    let pages_read = std::cell::Cell::new(0);
    let tasks = read_all_tasks(&|url| {
        let page = pages_read.get() + 1;
        pages_read.set(page);
        assert_eq!(url.query(), Some(format!("page={page}&size=200").as_str()));
        Ok(Reply {
            status: 200,
            data: json!({"statusCode":0,"data":{"page":page,"size":1,"totalSize":2,"data":[
                {"id":page,"title":"同标题","platformAccountId":42,"taskSetStatus":"allfailed","createdAt":"2023-11-14T22:13:20Z","description":"与任务核对无关"}
            ]}}),
        })
    })
    .unwrap();
    assert_eq!(pages_read.get(), 2);
    assert!(tasks.iter().all(|task| task.get("description").is_none()));
    assert_eq!(tasks[0]["createdAt"], "2023-11-14T22:13:20Z");
    match recover_task(
        &tasks,
        Some("missing"),
        "42",
        "原账号",
        "同标题",
        Some(1_700_000_000_000),
        "team",
        true,
    )
    .unwrap()
    {
        Recovery::Absent {
            task_list_hash,
            checked_at,
        } => {
            assert_eq!(
                task_list_hash,
                format!("{:x}", Sha256::digest(serde_json::to_vec(&tasks).unwrap()))
            );
            assert!(checked_at > 0);
        }
        other => panic!("expected absence evidence, got {other:?}"),
    }
    for data in [
        json!({"size":1,"data":[]}),
        json!({"size":1,"totalSize":2,"data":[]}),
        json!({"page":2,"size":1,"totalSize":0,"data":[]}),
    ] {
        assert!(read_all_tasks(&|_| Ok(Reply {
            status: 200,
            data: data.clone()
        }))
        .is_err());
    }
    assert!(read_all_tasks(&|_| Ok(Reply {
        status: 200,
        data: json!({"size":1,"totalSize":2,"data":[{"id":"repeated"}]}),
    }))
    .is_err());
    assert!(read_all_tasks(&|url| {
        let second = url.query() == Some("page=2&size=200");
        Ok(Reply {
            status: 200,
            data: json!({"size":1,"totalSize":2,"data":[
                {"id":if second { "second" } else { "shared" },"taskSetId":if second { "shared" } else { "first" }}
            ]}),
        })
    }).is_err());
    assert!(read_all_tasks(&|url| {
        let second = url.query() == Some("page=2&size=200");
        Ok(Reply {
            status: 200,
            data: json!({"size":1,"totalSize":if second { 3 } else { 2 },"data":[{"id":if second { "two" } else { "one" }}]}),
        })
    }).is_err());
}

#[cfg(test)]
#[test]
fn recovery_requires_one_identifiable_account_title_match() {
    use serde_json::json;

    let title = "小学语文第二单元课堂展示逐字稿教学课件资料包";
    let legacy_title = title.chars().take(20).collect::<String>();
    let reference = 1_700_000_000_500;
    let read = |tasks: &[Value], exact| {
        recover_task(
            tasks,
            exact,
            "42",
            "原账号",
            title,
            Some(reference),
            "team",
            true,
        )
        .unwrap()
    };
    let published = json!({"id":"published","title":legacy_title,"platformAccountId":42,
        "platforms":["小红书"],"taskSetStatus":"allsuccessful","createdAt":"2023-11-14T22:13:20Z"});
    let pending = json!({"taskSetId":"working","title":title,"nickName":"原账号","taskSetStatus":"pending","createdAt":1_700_000_001});
    let failed = json!({"taskSetId":"original","title":title,"accountForms":[{"platformAccountId":"42"}],"taskSetStatus":"allfailed"});
    let unknown_owner = json!({"id":"uncertain","title":title,"taskSetStatus":"allsuccessful","createdAt":reference});
    let unknown_status = json!({"id":"uncertain","title":title,"platformAccountId":42,"taskSetStatus":"other","createdAt":reference});
    assert_eq!(
        read(&[published.clone(), failed.clone()], Some("original")),
        Recovery::Published("published".into())
    );
    assert_eq!(
        read(&[pending.clone()], None),
        Recovery::Pending("working".into())
    );
    assert_eq!(
        read(&[failed.clone()], Some("original")),
        Recovery::Failed("original".into())
    );
    assert_eq!(
        read(&[published.clone(), pending.clone()], None),
        Recovery::Unknown
    );
    assert_eq!(
        read(&[published.clone(), unknown_owner], None),
        Recovery::Unknown
    );
    assert_eq!(
        read(&[published.clone(), unknown_status], None),
        Recovery::Unknown
    );
    assert_eq!(
        read(&[published.clone(), pending], Some("published")),
        Recovery::Published("published".into())
    );
    let wrong_identity = json!({"id":"published","title":title,"platformAccountId":"another","taskSetStatus":"allsuccessful"});
    assert_eq!(
        read(&[wrong_identity], Some("published")),
        Recovery::Unknown
    );
    let wrong_platform = json!({"id":"different-platform","title":title,"nickName":"原账号","platformName":"抖音","taskSetStatus":"pending"});
    assert_eq!(
        read(&[published, wrong_platform], None),
        Recovery::Published("published".into())
    );
}

#[cfg(test)]
#[test]
fn recovery_does_not_claim_a_historical_or_undated_title_match() {
    use serde_json::json;

    let reference = 1_700_000_000_500;
    let task = |id, state, time| {
        json!({"id":id, "title":"同标题", "platformAccountId":42,
        "taskSetStatus":state, "createdAt":time})
    };
    let recover = |tasks: &[Value], exact| {
        recover_task(
            tasks,
            exact,
            "42",
            "原账号",
            "同标题",
            Some(reference),
            "team",
            true,
        )
        .unwrap()
    };
    let prior = task("past", "allsuccessful", json!("2023-11-14T22:13:19Z"));
    assert!(matches!(
        recover(std::slice::from_ref(&prior), None),
        Recovery::Absent { .. }
    ));
    assert_eq!(
        recover(std::slice::from_ref(&prior), Some("past")),
        Recovery::Published("past".into())
    );
    let current = task("current", "allsuccessful", json!("1700000000500"));
    assert_eq!(
        recover(&[prior, current], None),
        Recovery::Published("current".into())
    );
    for (state, time) in [
        ("pending", json!("2023-11-14T22:13:19Z")),
        ("allsuccessful", Value::Null),
        ("allsuccessful", json!("2023-11-14 22:13:20")),
        ("allsuccessful", json!(reference + 300_001)),
    ] {
        assert_eq!(
            recover(&[task("uncertain", state, time)], None),
            Recovery::Unknown
        );
    }
    assert_eq!(
        recover_task(&[], None, "42", "原账号", "同标题", None, "team", true).unwrap(),
        Recovery::Unknown
    );
}

#[cfg(test)]
#[test]
fn recovery_stops_before_older_history_and_reuses_short_cache() {
    use serde_json::json;

    invalidate_task_cache();
    let cutoff = 1_700_000_000_000i64;
    let calls = std::cell::Cell::new(0usize);
    let fetch = |url: &Url| {
        let count = calls.get() + 1;
        calls.set(count);
        let page = if url.query() == Some("page=1&size=200") { 1 } else { 2 };
        let created = if page == 1 { cutoff + 10_000 } else { cutoff - 10_000 };
        Ok(Reply {
            status: 200,
            data: json!({"statusCode":0,"data":{"page":page,"size":1,"totalSize":50,"data":[
                {"id":format!("t-{page}"),"title":"测试","platformAccountId":42,"taskSetStatus":"allsuccessful","createdAt":created}
            ]}}),
        })
    };
    let first = read_tasks_cached("scope-test", Some(cutoff), None, &fetch).unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(calls.get(), 2, "should stop once a page is entirely older than cutoff");
    let second = read_tasks_cached("scope-test", Some(cutoff + 5_000), None, &fetch).unwrap();
    assert_eq!(second.len(), 2);
    assert_eq!(calls.get(), 2, "should reuse cached task window within TTL");
    invalidate_task_cache();
    let third = read_tasks_cached("scope-test", Some(cutoff), None, &fetch).unwrap();
    assert_eq!(third.len(), 2);
    assert_eq!(calls.get(), 4, "invalidation should force a fresh read");
}
