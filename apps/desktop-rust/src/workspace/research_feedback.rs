use super::{
    current_directory, identify, is_thread_id, record_write, Anchor, Dir, ErrorKind, Workspace,
};
use crate::workspace::history::open_file;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    error::Error,
    io::{BufReader, Read},
    path::Path,
};
use time::{
    format_description::well_known::Rfc3339, macros::format_description, OffsetDateTime, UtcOffset,
};

const DIRECTORY: &str = "operations-feedback";
const METRICS: &[&str] = &[
    "views",
    "impressions",
    "likes",
    "comments",
    "shares",
    "saves",
    "followersGained",
    "profileClicks",
    "linkClicks",
];

pub(crate) fn route(path: &str) -> Option<&str> {
    path.strip_prefix("/api/operations-feedback/projects/")
        .filter(|id| is_thread_id(id))
}

#[path = "research_feedback_import.rs"]
pub(crate) mod import;
#[path = "research_feedback_write.rs"]
mod writes;
pub(crate) use writes::schedule;
pub(crate) use writes::trend_accounts;
pub(crate) use writes::{
    add_account, confirm, edit_metadata, preview, source_account, BitFeedbackBinding, Prepared, RemoteEvidence, RemoteSource,
    SourceAccount,
};

pub(crate) fn view(workspace: &Workspace, project: &str) -> Result<Value, Box<dyn Error>> {
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "运营反馈暂不可读取")?;
    let root = Anchor::for_business(workspace, "feedback", project)?;
    let expected = workspace.feedback_directory_inode(project)?;
    let result = if let Some(dir) = record_write::directory(&root.dir, DIRECTORY)? {
        let location = root.path.join(DIRECTORY);
        let identity = identify(&dir.try_clone()?.into_std_file())?;
        if expected != Some(identity.inode)
            || root.identity.device != identity.device
            || !current_directory(&location, &identity)
        {
            return Err("运营反馈目录与登记不符，请刷新工作区后核对".into());
        }
        let result = read(&dir)?
            .map(projection)
            .transpose()?
            .unwrap_or_else(empty);
        if !current_directory(&location, &identity)
            || workspace.feedback_directory_inode(project)? != expected
        {
            return Err("运营反馈目录已变化".into());
        }
        result
    } else {
        if expected.is_some() {
            return Err("已登记的运营反馈目录暂不可用".into());
        }
        empty()
    };
    root.check(workspace, project)?;
    Ok(result)
}

fn read(dir: &Dir) -> Result<Option<Value>, Box<dyn Error>> {
    let file = match open_file(dir, Path::new("state.json")) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return writes::read_recovery(dir),
        Err(error) => return Err(error.into()),
    };
    let before = file.metadata()?;
    let modified = before.modified()?;
    let mut reader = BufReader::new((&file).take(before.len().saturating_add(1)));
    let value: Value = serde_json::from_reader(&mut reader)?;
    let after = file.metadata()?;
    if reader.get_ref().limit() != 1 || after.len() != before.len() || after.modified()? != modified
    {
        return Err("运营反馈文件在读取时已变化，请刷新后重试".into());
    }
    Ok(Some(value))
}

fn empty() -> Value {
    json!({"accounts":[],"publications":[],"summaries":[],"snapshotCount":0,"collectionPlans":[]})
}

fn array(state: &mut Value, field: &str) -> Result<Vec<Value>, Box<dyn Error>> {
    state
        .get_mut(field)
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .ok_or_else(|| format!("运营反馈字段 {field} 无法读取").into())
}

fn key(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn timestamp(value: &Value) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(value.as_str()?, &Rfc3339).ok()
}

fn projection(mut state: Value) -> Result<Value, Box<dyn Error>> {
    if state["version"] != 1 || !state["imports"].is_array() {
        return Err("运营反馈记录格式无效".into());
    }
    let accounts = array(&mut state, "accounts")?;
    let mut publications = array(&mut state, "publications")?;
    let snapshots = array(&mut state, "snapshots")?;
    let plans = if state.get("collectionPlans").is_some() {
        array(&mut state, "collectionPlans")?
    } else {
        Vec::new()
    };
    let mut account_ids = HashSet::new();
    for account in &accounts {
        let id = key(&account["id"]).ok_or("运营反馈账号编号无效")?;
        if !matches!(account["platform"].as_str(), Some("xhs" | "douyin" | "x"))
            || !account_ids.insert(id)
        {
            return Err("运营反馈账号平台或归属无效".into());
        }
    }
    for plan in &plans {
        if !key(&plan["accountId"]).is_some_and(|account| account_ids.contains(account))
            || !plan["enabled"].is_boolean()
            || !matches!(plan["intervalHours"].as_u64(), Some(6 | 12 | 24))
            || !plan["mapping"].is_object()
        {
            return Err("运营反馈的回收计划归属无效".into());
        }
    }
    let mut joined = HashMap::<String, Vec<(OffsetDateTime, OffsetDateTime, Value)>>::new();
    let snapshot_count = snapshots.len();
    for mut item in snapshots {
        let publication = key(&item["publicationId"])
            .ok_or("运营反馈快照缺少作品编号")?
            .to_owned();
        if !item["metrics"].is_object()
            || !matches!(item["basis"].as_str(), Some("lifetime" | "period"))
        {
            return Err("运营反馈快照指标或口径无效".into());
        }
        let observed = timestamp(&item["observedAt"]).ok_or("运营反馈快照采集时间无效")?;
        let imported = timestamp(&item["importedAt"]).ok_or("运营反馈快照导入时间无效")?;
        item["observedMillis"] = json!(timestamp_millis(observed));
        joined
            .entry(publication)
            .or_default()
            .push((observed, imported, item));
    }
    let mut seen = HashSet::new();
    for publication in &mut publications {
        let id = key(&publication["id"]).ok_or("运营反馈作品编号无效")?;
        if !seen.insert(id.to_owned())
            || !publication.is_object()
            || !key(&publication["accountId"]).is_some_and(|account| account_ids.contains(account))
        {
            return Err("运营反馈作品归属无效".into());
        }
        let mut history = joined.remove(id).unwrap_or_default();
        history.sort_by(|(a, b, l), (c, d, r)| {
            timestamp_millis(*a)
                .cmp(&timestamp_millis(*c))
                .then_with(|| timestamp_millis(*b).cmp(&timestamp_millis(*d)))
                .then_with(|| l["id"].as_str().cmp(&r["id"].as_str()))
        });
        let cumulative: Vec<_> = history
            .iter()
            .rev()
            .filter(|(_, _, item)| item["basis"] == "lifetime")
            .collect();
        let current = cumulative.first().copied();
        let previous = current.and_then(|(observed, _, _)| {
            cumulative
                .iter()
                .copied()
                .find(|(earlier, _, _)| timestamp_millis(*earlier) < timestamp_millis(*observed))
        });
        let comparisons = METRICS
            .iter()
            .map(|metric| {
                let latest = current.map(|(_, _, row)| &row["metrics"][*metric]);
                let earlier = previous.map(|(_, _, row)| &row["metrics"][*metric]);
                (
                    (*metric).to_owned(),
                    comparable(latest, earlier, cumulative.len()),
                )
            })
            .collect::<Map<_, _>>();
        let beijing = UtcOffset::from_hms(8, 0, 0)?;
        let published = timestamp(&publication["publishedAt"]).map(|time| time.to_offset(beijing));
        let date = published.and_then(|time| {
            time.format(format_description!("[year]-[month]-[day]"))
                .ok()
        });
        let hour = published.map(|time| format!("{:02}", time.hour()));
        let local = published.and_then(|time| {
            time.format(format_description!("[year]-[month]-[day]T[hour]:[minute]"))
                .ok()
        });
        publication["analysis"] = json!({"publishDate":date,"publishHour":hour,"publishLocal":local,"growth":comparisons});
        publication["latest"] = current
            .map(|(_, _, item)| item.clone())
            .unwrap_or(Value::Null);
        publication["history"] =
            Value::Array(history.into_iter().map(|(_, _, item)| item).collect());
    }
    if !joined.is_empty() {
        return Err("运营反馈含有无法归属的快照".into());
    }
    let mut grouped = HashMap::<&str, Vec<&Value>>::new();
    for publication in &publications {
        if let Some(id) = key(&publication["accountId"]) {
            grouped.entry(id).or_default().push(publication);
        }
    }
    let summaries: Vec<_> = accounts.iter().map(|account| {
        let entries = account["id"].as_str().and_then(|id|grouped.get(id)).map(Vec::as_slice).unwrap_or_default();
        let metrics = METRICS.iter().map(|metric| {
            let (value, known, exact) = entries.iter()
                .filter_map(|row| number(&row["latest"]["metrics"][*metric]))
                .fold((0.0, 0usize, true), |(sum, count, all_exact), (value, exact)| (sum+value,count+1,all_exact && exact));
            ((*metric).into(), json!({"value":(known > 0).then_some(value), "known":known,"total":entries.len(),"exact":exact}))
        }).collect::<Map<_,_>>();
        let observed = entries.iter().flat_map(|p|p["history"].as_array().into_iter().flatten())
            .filter_map(|row| timestamp(&row["observedAt"]).map(|time| (time,&row["observedAt"])))
            .max_by_key(|(time,_)| *time).map(|(_, value)| value);
        json!({"account":account,"publicationCount":entries.len(),"latestObservedAt":observed,"metrics":metrics})
    }).collect();
    Ok(
        json!({"accounts":accounts,"publications":publications,"summaries":summaries,
        "snapshotCount":snapshot_count,"collectionPlans":plans}),
    )
}

fn number(value: &Value) -> Option<(f64, bool)> {
    let number = value["value"]
        .as_f64()
        .filter(|number| number.is_finite() && *number >= 0.0)?;
    if value["status"] != "available" {
        return None;
    }
    Some((number, value["exact"] == true))
}

fn comparable(current: Option<&Value>, previous: Option<&Value>, snapshots: usize) -> Value {
    let unavailable = |reason| json!({"value":null,"reason":reason});
    let Some(current) = current else {
        return unavailable("尚无累计数据");
    };
    let Some((after, after_exact)) = number(current) else {
        return unavailable("本次指标未取得");
    };
    let Some(previous) = previous else {
        return unavailable(if snapshots > 1 {
            "同一采集时刻没有更早的累计记录"
        } else {
            "尚无更早的累计记录"
        });
    };
    let Some((before, before_exact)) = number(previous) else {
        return unavailable("上次指标未取得");
    };
    if !after_exact || !before_exact {
        return unavailable("包含近似数值，无法精确比较");
    }
    if after < before {
        return unavailable("累计值下降，无法按增长比较");
    }
    json!({"value":after-before,"reason":null})
}

fn timestamp_millis(time: OffsetDateTime) -> i64 {
    time.unix_timestamp_nanos().div_euclid(1_000_000) as i64
}

#[cfg(test)]
#[test]
fn research_feedback_keeps_legacy_owners_and_lifetime_metrics() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = crate::profile::safe_subdir(&root, "app").unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let workspace = Workspace::new(app, projects);
    let original = workspace
        .create_project(&json!({"name":"旧反馈项目"}))
        .unwrap();
    let project = original["project"]["id"].as_str().unwrap();
    let directory = Path::new(original["project"]["path"].as_str().unwrap()).join(DIRECTORY);
    std::fs::create_dir(&directory).unwrap();
    let snapshot = |id, basis, observed, metric| {
        json!({"id":id,"basis":basis,"observedAt":observed,"importedAt":"2026-11-19T12:00:00Z",
        "publicationId":"old-work","metrics":{"views":{"value":metric,"status":"available","exact":true}}})
    };
    let state = json!({"version":1,"accounts":[{"id":"old-account","platform":"xhs","name":"旧账号"}],
        "publications":[{"id":"old-work","accountId":"old-account","title":"旧作品","publishedAt":"2026-11-18T17:00:00Z"}],"imports":[],
        "snapshots":[snapshot("new","lifetime","2026-11-19T11:00:00Z",30), snapshot("period","period","2026-11-19T11:30:00Z",999),
            snapshot("old","lifetime","2026-11-19T09:00:00Z",0)]});
    let file = directory.join("state.json");
    std::fs::write(&file, state.to_string()).unwrap();
    let boot = workspace.bootstrap().unwrap();
    assert_eq!(boot["businessWorkspaces"]["feedback"]["id"], project);
    assert!(view(
        &workspace,
        boot["businessWorkspaces"]["research"]["id"]
            .as_str()
            .unwrap()
    )
    .is_err());
    let result = view(&workspace, project).unwrap();
    assert_eq!(result["publications"][0]["latest"]["id"], "new");
    assert_eq!(
        result["publications"][0]["analysis"]["growth"]["views"]["value"],
        30.0
    );
    assert_eq!(
        result["publications"][0]["analysis"]["publishDate"],
        "2026-11-19"
    );
    assert_eq!(result["publications"][0]["analysis"]["publishHour"], "01");
    let approx = json!({"status":"available","value":30,"exact":false});
    let exact = json!({"status":"available","value":20,"exact":true});
    assert!(comparable(Some(&approx), Some(&exact), 2)["value"].is_null());
    assert_eq!(result["publications"][0]["history"][0]["id"], "old");
    assert_eq!(result["snapshotCount"], 3);
    assert_eq!(result["summaries"][0]["metrics"]["views"]["value"], 30.0);
    assert!(result["summaries"][0]["metrics"]["likes"]["value"].is_null());
    assert_eq!(std::fs::read_to_string(file).unwrap(), state.to_string());
    let backup = directory.with_file_name("held-feedback");
    std::fs::rename(&directory, &backup).unwrap();
    std::fs::create_dir(&directory).unwrap();
    std::fs::write(directory.join("state.json"), state.to_string()).unwrap();
    workspace.bootstrap().unwrap();
    assert!(view(&workspace, project).is_err());

    let clean_app = crate::profile::safe_subdir(&root, "freshApp").unwrap();
    let clean_projects = crate::profile::safe_subdir(&root, "freshProjects").unwrap();
    let clean = Workspace::new(clean_app, clean_projects);
    let boot = clean.bootstrap().unwrap();
    let saved = &boot["businessWorkspaces"]["feedback"];
    let id = saved["id"].as_str().unwrap();
    assert_eq!(view(&clean, id).unwrap(), empty());
    let unexpected = Path::new(saved["path"].as_str().unwrap()).join(DIRECTORY);
    std::fs::create_dir(&unexpected).unwrap();
    std::fs::write(unexpected.join("state.json"), state.to_string()).unwrap();
    clean.bootstrap().unwrap();
    assert!(view(&clean, id).is_err());
}
