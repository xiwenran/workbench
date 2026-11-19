use super::{address, connection, get_yixiaoer, Backend, Reply, Url};
use crate::workspace::research::feedback::SourceAccount;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::atomic::Ordering,
    thread,
};
use time::{
    format_description::well_known::Rfc3339, macros::format_description, Date, OffsetDateTime,
    UtcOffset,
};

const FIELDS: &[(&str, &str)] = &[
    ("views", "playTotal"),
    ("likes", "likesTotal"),
    ("saves", "favoritesTotal"),
    ("comments", "commentsTotal"),
    ("followers", "fansTotal"),
    ("publications", "publishTotal"),
];

pub(in crate::backend) fn trend(
    backend: &Backend,
    platform: &str,
    from: &str,
    to: &str,
    accounts: &[SourceAccount],
) -> Result<Value, String> {
    let selected = connection(backend)?;
    let check = || -> Result<(), String> {
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭，趋势读取已停止".into());
        }
        if connection(backend)? != selected {
            return Err("蚁小二连接已变化，请重新读取趋势".into());
        }
        Ok(())
    };
    let ids: Vec<_> = accounts
        .iter()
        .map(|account| account.external.as_str())
        .collect();
    let result = fetch(platform, from, to, &ids, |url| {
        check()?;
        get_yixiaoer(url, &selected.key)
            .map_err(|_| "平台历史读取失败，请检查蚁小二连接和账号状态".into())
    })?;
    check()?;
    Ok(result)
}

fn day(value: &str) -> Result<Date, String> {
    if value.len() != 10 || value.starts_with("0000") {
        return Err("趋势日期格式无效".into());
    }
    Date::parse(value, format_description!("[year]-[month]-[day]"))
        .map_err(|_| "趋势日期无效".into())
}

fn url(platform: &str, from: &str, to: &str) -> Result<Url, String> {
    let platform = match platform {
        "xhs" => "小红书",
        "douyin" => "抖音",
        _ => return Err("请选择小红书或抖音".into()),
    };
    let (start, end) = (day(from)?, day(to)?);
    if start > end || (end - start).whole_days() > 90 {
        return Err("请选择不超过 91 天的有效日期范围".into());
    }
    let offset = UtcOffset::from_hms(8, 0, 0).map_err(|_| "北京时间格式无效")?;
    let from = start.midnight().assume_offset(offset).unix_timestamp() * 1000;
    let to = end.midnight().assume_offset(offset).unix_timestamp() * 1000 + 86_399_999;
    let mut url = address("/api/overview/incremental")?;
    url.query_pairs_mut()
        .append_pair("platform", platform)
        .append_pair("startTime", &from.to_string())
        .append_pair("endTime", &to.to_string());
    Ok(url)
}

#[derive(Clone)]
struct Account {
    id: String,
    name: String,
}

struct Page {
    accounts: Vec<Account>,
    points: BTreeMap<String, [Option<f64>; 6]>,
}

fn fetch(
    platform: &str,
    from: &str,
    to: &str,
    ids: &[&str],
    request: impl Fn(&Url) -> Result<Reply, String> + Sync,
) -> Result<Value, String> {
    let address = url(platform, from, to)?;
    if ids.is_empty() || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err("所选账号归属无法确认".into());
    }
    let overview = parse(request(&address)?, from, to)?;
    let by_id: HashMap<_, _> = overview
        .accounts
        .iter()
        .map(|account| (account.id.as_str(), account))
        .collect();
    let selected = ids
        .iter()
        .map(|id| {
            by_id
                .get(id)
                .copied()
                .cloned()
                .ok_or("平台未返回所选账号，请核对账号编号")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let points = if selected.len() == overview.accounts.len() {
        overview.points
    } else {
        let mut pages = Vec::new();
        for accounts in selected.chunks(2) {
            let received = thread::scope(|scope| {
                let handles = accounts
                    .iter()
                    .map(|account| {
                        let request = &request;
                        let mut url = address.clone();
                        scope.spawn(move || {
                            url.query_pairs_mut().append_pair("name", &account.name);
                            let page = parse(request(&url)?, from, to)?;
                            if page.accounts.len() != 1 || page.accounts[0].id != account.id {
                                return Err("平台名称对应的账号范围不符，请核对同名账号".into());
                            }
                            Ok::<_, String>(page)
                        })
                    })
                    .collect::<Vec<_>>();
                handles
                    .into_iter()
                    .map(|handle| {
                        handle
                            .join()
                            .map_err(|_| "平台账号趋势读取未完成".to_owned())?
                    })
                    .collect::<Result<Vec<_>, String>>()
            })?;
            pages.extend(received);
        }
        combine(&pages)
    };
    let observed = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|_| "趋势查询时间无效")?;
    let points: Vec<_> = points
        .into_iter()
        .map(|(date, values)| {
            let mut point = json!({"date":date});
            for ((key, _), value) in FIELDS.iter().zip(values) {
                point[*key] = json!(value);
            }
            point
        })
        .collect();
    let accounts: Vec<_> = selected
        .into_iter()
        .map(|item| json!({"id":item.id,"name":item.name}))
        .collect();
    Ok(
        json!({"startDate":from,"endDate":to,"observedAt":observed,"accounts":accounts,"points":points}),
    )
}

fn parse(reply: Reply, from: &str, to: &str) -> Result<Page, String> {
    if !(200..300).contains(&reply.status)
        || reply.data["statusCode"]
            .as_f64()
            .is_some_and(|status| status != 0.0)
    {
        return Err("平台历史查询未成功，请检查蚁小二连接".into());
    }
    let data = &reply.data["data"];
    let list = data["accounts"]
        .as_array()
        .ok_or("平台历史账号字段无法读取")?;
    let mut ids = HashSet::new();
    let accounts = list
        .iter()
        .map(|item| {
            let id = item["platformAccountId"]
                .as_str()
                .filter(|id| !id.trim().is_empty() && id.len() <= 512)
                .ok_or("平台账号编号不可确认")?;
            let name = item["platformAccountName"]
                .as_str()
                .filter(|name| {
                    !name.trim().is_empty()
                        && name.encode_utf16().count() <= 80
                        && !name.chars().any(char::is_control)
                })
                .ok_or("平台账号名称不可确认")?;
            if !ids.insert(id) {
                return Err("平台返回重复账号，无法确认数据范围");
            }
            Ok(Account {
                id: id.into(),
                name: name.into(),
            })
        })
        .collect::<Result<Vec<_>, &str>>()?;
    let mut points = BTreeMap::new();
    for row in data["trends"]
        .as_array()
        .ok_or("平台历史日期字段无法读取")?
    {
        let date = row["date"].as_str().ok_or("平台历史缺少日期")?;
        day(date)?;
        if date < from || date > to {
            return Err("平台历史日期超出查询范围".into());
        }
        let mut values = [None; 6];
        for (index, (field, source)) in FIELDS.iter().enumerate() {
            let value = &row[*source];
            if !value.is_null() {
                values[index] = Some(
                    value
                        .as_f64()
                        .filter(|value| {
                            value.is_finite() && (*field == "followers" || *value >= 0.0)
                        })
                        .ok_or("平台历史指标格式无效")?,
                );
            }
        }
        if points.insert(date.to_owned(), values).is_some() {
            return Err("平台历史返回了重复日期".into());
        }
    }
    Ok(Page { accounts, points })
}

fn combine(pages: &[Page]) -> BTreeMap<String, [Option<f64>; 6]> {
    let mut totals = BTreeMap::<String, ([Option<f64>; 6], usize)>::new();
    for page in pages {
        for (date, values) in &page.points {
            let (sum, count) = totals.entry(date.clone()).or_insert(([Some(0.0); 6], 0));
            *count += 1;
            for (total, value) in sum.iter_mut().zip(values) {
                *total = total
                    .zip(*value)
                    .map(|(a, b)| a + b)
                    .filter(|value| value.is_finite());
            }
        }
    }
    totals
        .into_iter()
        .map(|(date, (sum, count))| (date, if count == pages.len() { sum } else { [None; 6] }))
        .collect()
}

#[cfg(test)]
#[test]
fn research_feedback_trend_scopes_accounts_and_propagates_missing_days() {
    let result=fetch("douyin","2026-11-01","2026-11-02",&["one","two"],|url|{
        let settings:HashMap<_,_>=url.query_pairs().into_owned().collect();
        let payload=match settings.get("name").map(String::as_str){
            None=>json!({"accounts":[{"platformAccountId":"one","platformAccountName":"账号甲"},{"platformAccountId":"two","platformAccountName":"账号乙"},
                {"platformAccountId":"other","platformAccountName":"其他账号"}],"trends":[{"date":"2026-11-01","playTotal":9000}]}),
            Some("账号甲")=>json!({"accounts":[{"platformAccountId":"one","platformAccountName":"账号甲"}],"trends":[
                {"date":"2026-11-01","playTotal":0,"fansTotal":-2},{"date":"2026-11-02","playTotal":15}]}),
            Some("账号乙")=>json!({"accounts":[{"platformAccountId":"two","platformAccountName":"账号乙"}],"trends":[
                {"date":"2026-11-01","playTotal":10,"fansTotal":1}]}),
            _=>return Err("unexpected fixture name".into()),
        };
        Ok(Reply{status:200,data:json!({"statusCode":0,"data":payload})})
    }).unwrap();
    assert_eq!(result["accounts"].as_array().unwrap().len(), 2);
    assert_eq!(result["points"][0]["views"], 10.0);
    assert_eq!(result["points"][0]["followers"], -1.0);
    assert!(result["points"][1]["views"].is_null());
    assert!(url("douyin", "2026-02-29", "2026-03-01").is_err());
}
