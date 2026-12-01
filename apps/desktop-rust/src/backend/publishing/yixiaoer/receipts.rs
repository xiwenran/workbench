use super::{address, connection, get_yixiaoer, id, number, read_accounts, Backend, Reply};
use crate::backend::publishing::feishu::Platform;
use serde::Serialize;
use serde_json::Value;
use tauri::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::backend::publishing) enum Status {
    Published,
    Failed,
    Pending,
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
    let allowed = read_accounts(&profile, request)?
        .into_iter()
        .any(|account| {
            account["id"] == account_id
                && account["platformName"].as_str().is_some_and(|name| {
                    name == platform.name() || name.eq_ignore_ascii_case(platform.key())
                })
        });
    if !allowed {
        return Err("当前蚁小二团队未包含原发布账号".into());
    }
    let result = read_task(task_id, account_id, &profile.team, |url| {
        request(url, &profile.key)
    })?;
    current()?;
    Ok(result)
}

fn read_task(
    task_id: &str,
    account_id: &str,
    team: &str,
    request: impl Fn(&Url) -> Result<Reply, String>,
) -> Result<Status, String> {
    const PAGE_SIZE: usize = 100;
    let mut seen = std::collections::HashSet::new();
    let mut route = "/api/v2/taskSets";
    for page in 1..=20 {
        let fetch = |route| {
            let mut url = address(route)?;
            url.query_pairs_mut()
                .append_pair("page", &page.to_string())
                .append_pair("size", &PAGE_SIZE.to_string());
            request(&url)
        };
        let mut reply = fetch(route)?;
        if page == 1 && reply.status == 404 {
            route = "/api/taskSets";
            reply = fetch(route)?;
        }
        if !(200..300).contains(&reply.status) {
            return Err(format!("蚁小二原任务核对失败（HTTP {}）", reply.status));
        }
        for key in ["statusCode", "code"] {
            if let Some(value) = reply.data.get(key) {
                if number(value) != Some(0) {
                    return Err("蚁小二原任务核对未成功".into());
                }
            }
        }
        let page_data = reply.data["data"]
            .as_object()
            .map_or(&reply.data, |_| &reply.data["data"]);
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
            let key = row["id"]
                .as_str()
                .filter(|valid| id(valid))
                .or_else(|| row["taskSetId"].as_str().filter(|valid| id(valid)))
                .ok_or("蚁小二任务缺少有效编号")?;
            if !seen.insert(key.to_owned()) {
                return Err("蚁小二任务分页出现重复编号".into());
            }
            if key == task_id || row["taskSetId"] == task_id {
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

fn json_id_matches(value: &Value, expected: &str) -> bool {
    match value {
        Value::String(text) => text == expected,
        Value::Number(num) => num.to_string() == expected,
        _ => false,
    }
}

fn task_status(task: &Value, account_id: &str, team: &str) -> Result<Status, String> {
    let account = &task["platformAccountId"];
    if task
        .get("teamId")
        .is_some_and(|value| !value.is_null() && !json_id_matches(value, team))
        || (!account.is_null() && !json_id_matches(account, account_id))
    {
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
    Ok(match task["taskSetStatus"].as_str() {
        Some("allsuccessful") => Status::Published,
        Some("allfailed") => Status::Failed,
        Some("pending" | "publishing") => Status::Pending,
        _ => Status::Unknown,
    })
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
                    {"id":"unrelated","taskSetStatus":"allsuccessful"},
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
}
