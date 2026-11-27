use super::{address, connection, get_yixiaoer, Backend, Connection, Reply, Url, Value};
use serde_json::Map;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::Ordering,
};
use time::{
    format_description::well_known::Rfc3339, macros::format_description, OffsetDateTime,
    PrimitiveDateTime, UtcOffset,
};

const PAGE_SIZE: usize = 100;
const MAX_BYTES: usize = 2_000_000;

pub(in crate::backend) struct FeedbackBatch {
    pub text: String,
    pub observed_at: String,
    pub file_name: String,
    pub coverage: String,
    pub updates: HashMap<String, String>,
}

pub(in crate::backend) fn contents(
    backend: &Backend,
    platform: &str,
    account: &str,
) -> Result<(FeedbackBatch, [u8; 32]), String> {
    contents_checked(backend, platform, account, || Ok(()))
}

pub(in crate::backend) fn contents_checked(
    backend: &Backend,
    platform: &str,
    account: &str,
    check: impl Fn() -> Result<(), String>,
) -> Result<(FeedbackBatch, [u8; 32]), String> {
    let selected = connection(backend)?;
    let guard = || -> Result<(), String> {
        check()?;
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭，蚁小二取数已停止".into());
        }
        if connection(backend)? != selected {
            return Err("蚁小二连接在取数期间已变化，请重新取数".into());
        }
        Ok(())
    };
    let observed_at = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|_| "蚁小二采集时间不可用".to_owned())?;
    let result = fetch(platform, account, observed_at, |url| {
        guard()?;
        get_yixiaoer(url, &selected.key)
            .map_err(|_| "蚁小二取数未完成，请检查连接和账号状态".into())
    })?;
    guard()?;
    Ok((result, binding(&selected)))
}

pub(in crate::backend) fn current_binding(backend: &Backend) -> Result<[u8; 32], String> {
    Ok(binding(&connection(backend)?))
}

fn binding(connection: &Connection) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(connection.generation.to_be_bytes());
    for field in [&connection.team, &connection.key] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    hash.finalize().into()
}

fn fetch(
    platform: &str,
    account: &str,
    observed_at: String,
    mut request: impl FnMut(&Url) -> Result<Reply, String>,
) -> Result<FeedbackBatch, String> {
    let name = match platform {
        "xhs" => "小红书",
        "douyin" => "抖音",
        _ => return Err("蚁小二取数仅支持小红书和抖音账号".into()),
    };
    if account.trim().is_empty()
        || account.encode_utf16().count() > 200
        || account.chars().any(char::is_control)
    {
        return Err("所选账号编号无效".into());
    }
    let mut rows = Vec::new();
    let mut columns = HashSet::new();
    let mut pages = HashSet::new();
    let mut updates = HashMap::new();
    let mut bytes = 2usize;
    for page in 1..=10 {
        let mut url = address("/api/contents/overviews")?;
        url.query_pairs_mut()
            .append_pair("platform", name)
            .append_pair("platformAccountId", account)
            .append_pair("page", &page.to_string())
            .append_pair("size", &PAGE_SIZE.to_string());
        let response = request(&url)?;
        if !(200..300).contains(&response.status) {
            return Err("蚁小二查询未成功，请检查连接和账号状态".into());
        }
        let raw = response.data;
        if !raw.is_object() || raw["statusCode"].as_i64().is_some_and(|code| code != 0) {
            return Err("蚁小二返回的作品数据无法读取".into());
        }
        let data = raw["data"]
            .as_array()
            .or_else(|| raw["data"]["data"].as_array())
            .ok_or("蚁小二返回的作品数据格式尚未支持")?;
        if data.len() > PAGE_SIZE {
            return Err("蚁小二单页作品超出支持范围".into());
        }
        let mut signatures = Vec::new();
        for row in data {
            let row_account = match &row["platformAccountId"] {
                Value::Null => None,
                Value::String(text) => Some(text.as_str().to_owned()),
                Value::Number(num) => Some(num.to_string()),
                _ => Some(String::new()),
            };
            if let Some(observed) = row_account {
                if observed != account {
                    return Err("蚁小二返回的作品账号与所选账号不符".into());
                }
            }
            let object = row.as_object().ok_or("蚁小二作品字段无效")?;
            let mut flat = Map::new();
            for (key, value) in object {
                flatten(value, key, 0, &mut flat)?;
            }
            if !flat.contains_key("published_at") {
                if let Some(published) = flat.get("contentData.date").and_then(beijing_time) {
                    flat.insert("published_at".into(), Value::from(published));
                }
            }
            if let (Some(id), Some(time)) = (
                flat.get("contentData.id").and_then(Value::as_str),
                flat.get("updatedAt").and_then(updated_time),
            ) {
                updates.insert(id.to_owned(), time);
            }
            columns.extend(flat.keys().cloned());
            if columns.len() > 100 {
                return Err("蚁小二作品字段超过 100 列，请改用文件导入".into());
            }
            let encoded = serde_json::to_vec(&flat).map_err(|_| "蚁小二作品无法整理")?;
            bytes += encoded.len() + 1;
            if bytes > MAX_BYTES {
                return Err("蚁小二导入内容超过 2 MB，请改用文件导入".into());
            }
            signatures.push(format!("{:x}", Sha256::digest(&encoded)));
            rows.push(Value::Object(flat));
        }
        signatures.sort_unstable();
        if !signatures.is_empty() && !pages.insert(signatures) {
            return Err("蚁小二返回重复分页，请稍后重试".into());
        }
        if data.len() < PAGE_SIZE {
            let text = serde_json::to_string(&rows).map_err(|_| "蚁小二作品无法整理")?;
            let coverage=format!("本次读取 {page} 页、{} 篇作品，范围为接口当前保留数据。无时区的发布时间按北京时间解释，来源更新时间另行记录。",rows.len());
            return Ok(FeedbackBatch {
                text,
                observed_at,
                file_name: format!("蚁小二-{name}-作品数据.json"),
                coverage,
                updates,
            });
        }
    }
    Err("蚁小二连续 10 页均已取满，请缩小范围或改用文件导入".into())
}

fn flatten(
    value: &Value,
    key: &str,
    depth: usize,
    output: &mut Map<String, Value>,
) -> Result<(), String> {
    if depth > 20 || key.is_empty() || key.len() > 300 {
        return Err("蚁小二作品字段结构超过支持范围".into());
    }
    if key.split('.').any(private_field) {
        return Ok(());
    }
    if let Some(object) = value.as_object() {
        for (leaf, child) in object {
            flatten(child, &format!("{key}.{leaf}"), depth + 1, output)?;
        }
    } else {
        let scalar = if value.is_array() {
            Value::from(scrubbed(value, depth)?.to_string())
        } else {
            value.clone()
        };
        if output.insert(key.into(), scalar).is_some() {
            return Err("蚁小二作品字段路径冲突".into());
        }
    }
    Ok(())
}

fn private_field(key: &str) -> bool {
    let name = key.to_ascii_lowercase().replace(['_', '-'], "");
    [
        "authorization",
        "apikey",
        "token",
        "accesstoken",
        "refreshtoken",
        "cookie",
        "cookies",
        "password",
        "secret",
        "credentials",
    ]
    .contains(&name.as_str())
}

fn scrubbed(value: &Value, depth: usize) -> Result<Value, String> {
    if depth > 20 {
        return Err("蚁小二作品字段结构超过支持范围".into());
    }
    match value {
        Value::Object(children) => children
            .iter()
            .filter(|(key, _)| !private_field(key))
            .map(|(key, value)| scrubbed(value, depth + 1).map(|value| (key.clone(), value)))
            .collect::<Result<Map<_, _>, _>>()
            .map(Value::Object),
        Value::Array(children) => children
            .iter()
            .map(|value| scrubbed(value, depth + 1))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array),
        _ => Ok(value.clone()),
    }
}

fn beijing_time(value: &Value) -> Option<String> {
    let date = PrimitiveDateTime::parse(
        value.as_str()?,
        format_description!("[year]-[month]-[day] [hour]:[minute]:[second]"),
    )
    .ok()?;
    date.assume_offset(UtcOffset::from_hms(8, 0, 0).ok()?)
        .to_offset(UtcOffset::UTC)
        .format(&Rfc3339)
        .ok()
}

fn updated_time(value: &Value) -> Option<String> {
    let millis = value.as_u64().or_else(|| {
        value
            .as_str()
            .filter(|value| value.len() == 13)
            .and_then(|value| value.parse().ok())
    });
    let date = if let Some(millis) =
        millis.filter(|t| (1_000_000_000_000..10_000_000_000_000).contains(t))
    {
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(millis) * 1_000_000).ok()?
    } else {
        OffsetDateTime::parse(value.as_str()?, &Rfc3339).ok()?
    };
    date.to_offset(UtcOffset::UTC).format(&Rfc3339).ok()
}

#[cfg(test)]
#[test]
fn research_feedback_source_matches_account_and_keeps_provider_time() {
    let result=fetch("xhs","wanted","2026-11-19T20:00:00Z".into(),|url|{
        assert_eq!(url.host_str(),Some("www.yixiaoer.cn"));
        assert!(url.query_pairs().any(|(name,value)|name=="platformAccountId" && value=="wanted"));
        Ok(Reply{status:200,data:serde_json::json!({"statusCode":0,"data":{"data":[
            {"platformAccountId":"wanted","updatedAt":"2026-11-19T20:00:00+08:00","contentData":{"id":"post","date":"2026-11-19 18:30:00","read":0}}
        ]}})})
    }).unwrap();
    let rows: Value = serde_json::from_str(&result.text).unwrap();
    assert_eq!(rows[0]["published_at"], "2026-11-19T10:30:00Z");
    assert_eq!(result.updates.get("post").unwrap(), "2026-11-19T12:00:00Z");
    let first = Connection {
        team: "team-one".into(),
        key: "fixture".into(),
        generation: 1,
    };
    let second = Connection {
        team: "team-two".into(),
        key: "fixture".into(),
        generation: 1,
    };
    assert_ne!(binding(&first), binding(&second));
    assert!(
        fetch("douyin", "wanted", "2026-11-19T20:00:00Z".into(), |_| Ok(
            Reply {
                status: 200,
                data: serde_json::json!({"data":[{"platformAccountId":"someone_else"}]})
            }
        ))
        .is_err()
    );
}
