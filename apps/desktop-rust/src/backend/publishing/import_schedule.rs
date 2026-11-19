use super::{
    cli_workspace,
    feishu::{self, Platform, ProjectAnchor},
    local::schedule::{
        normalized, scheduled_time, ACCOUNT_INTERVAL, CROSS_STORE_INTERVAL, LONG_WINDOW,
        SHORT_WINDOW, TEMPLATE_INTERVAL, TOPIC_MAX,
    },
    optional_json,
    sources::scan_topics,
    Backend, Body,
};
use crate::backend::{error, json_response};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{atomic::Ordering, Arc},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

#[path = "schedule_facts.rs"]
mod facts;

#[derive(Clone)]
struct Slot {
    platform: Platform,
    account: String,
    time: i64,
    label: String,
    topic: String,
    note: Option<String>,
    store: String,
}

impl Slot {
    fn account_key(&self) -> String {
        self.account.trim().to_lowercase()
    }
    fn topic_key(&self) -> String {
        group_key(&self.topic)
    }
    fn store_key(&self) -> String {
        group_key(&self.store)
    }
    fn template(&self) -> Option<&str> {
        self.note
            .as_deref()
            .and_then(note_parts)
            .map(|(_, template)| template)
    }
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let Ok(bytes) = Limited::new(body, 2 * 1024 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "排期校验参数过大");
    };
    let Ok(Value::Object(mut input)) = serde_json::from_slice::<Value>(&bytes.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "排期校验参数无效");
    };
    let Some(project) = input.remove("projectId").and_then(|id| {
        id.as_str()
            .filter(|id| crate::conversations::is_thread_id(id))
            .map(str::to_owned)
    }) else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    match tokio::task::spawn_blocking(move || validate(&backend, &project, Value::Object(input)))
        .await
    {
        Ok(Ok(result)) => json_response(StatusCode::OK, result),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "排期校验未完成"),
    }
}

pub(in crate::backend) fn validate(
    backend: &Backend,
    project: &str,
    input: Value,
) -> Result<Value, String> {
    let input = input.as_object().ok_or("排期校验参数无效")?;
    if input.keys().any(|key| {
        !matches!(
            key.as_str(),
            "schedule" | "allowPartialSchedule" | "confirmation" | "minBatchIntervalMinutes"
        )
    }) {
        return Err("排期校验仅采信本机和飞书的已有排期".into());
    }
    if input
        .get("allowPartialSchedule")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err("部分排期选项须为布尔值".into());
    }
    let schedule = input
        .get("schedule")
        .and_then(Value::as_array)
        .filter(|rows| (1..=500).contains(&rows.len()))
        .ok_or("请选择 1 至 500 条排期")?;
    let owner = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let current = || {
        if backend.closing.load(Ordering::Acquire) || !owner.current(backend, project) {
            return Err("发布工作区已变化，请重新校验排期".into());
        }
        Ok(())
    };
    current()?;
    let workspace = cli_workspace(backend, project)?;
    let groups = account_groups(&workspace["state"])?;
    let topics = scan_topics(backend, project)?;
    let pending = schedule
        .iter()
        .enumerate()
        .map(|(index, value)| {
            candidate(
                index,
                value,
                &topics,
                &workspace["state"]["topicOverrides"],
                &groups,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let required: Vec<_> = pending.iter().map(|slot| slot.platform).collect();
    let remote = feishu::schedule_rows(backend, project, &required, &current)?;
    current()?;
    let existing = facts::reservations(&owner, project, &groups, &remote, &[])?;
    let result = evaluate(schedule, &pending, &existing)?;
    current()?;
    if cli_workspace(backend, project)? != workspace {
        return Err("排期草稿已变化，请重新校验".into());
    }
    Ok(result)
}

pub(super) fn validate_prepared(
    owner: &ProjectAnchor,
    project: &str,
    workspace: &Value,
    schedule: &[Value],
    topics: &HashMap<String, String>,
    remote: &[feishu::ScheduleRow],
    recovering: &[(Platform, String)],
) -> Result<Value, String> {
    let groups = account_groups(&workspace["state"])?;
    let pending = schedule
        .iter()
        .enumerate()
        .map(|(index, value)| candidate(index, value, topics, &Value::Null, &groups))
        .collect::<Result<Vec<_>, _>>()?;
    let existing = facts::reservations(owner, project, &groups, remote, recovering)?;
    evaluate(schedule, &pending, &existing)
}

pub(super) fn platform(value: &Value) -> Result<Platform, String> {
    match value.as_str() {
        Some("xiaohongshu") => Ok(Platform::Xiaohongshu),
        Some("douyin") => Ok(Platform::Douyin),
        _ => Err("请选择小红书或抖音".into()),
    }
}

fn group_key(value: &str) -> String {
    normalized(value).to_lowercase()
}

fn field<'a>(value: &'a Value, limit: usize, label: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| {
            !text.is_empty()
                && text.encode_utf16().count() <= limit
                && !text.chars().any(char::is_control)
        })
        .ok_or_else(|| format!("{label}无效"))
}

fn note_parts(value: &str) -> Option<(&str, &str)> {
    let (topic, template) = value.rsplit_once('/')?;
    let topic = topic.trim();
    let template = template.trim();
    (!topic.is_empty() && !template.is_empty()).then_some((topic, template))
}

fn time_of(value: &Value) -> Result<i64, String> {
    let value = field(value, 25, "排期时间")?;
    if !value.is_ascii() {
        return Err("排期时间须为北京时间，精确到分钟".into());
    }
    let normalized = match value.len() {
        16 if value.as_bytes()[10] == b' ' => format!("{}T{}+08:00", &value[..10], &value[11..]),
        22 | 25 if value.as_bytes()[10] == b' ' => format!("{}T{}", &value[..10], &value[11..]),
        _ => value.to_owned(),
    };
    scheduled_time(&json!(normalized)).map(|(_, minute)| minute)
}

fn account_groups(state: &Value) -> Result<HashMap<String, String>, String> {
    let mut groups = HashMap::new();
    for account in state["accounts"].as_array().into_iter().flatten() {
        let Some(store) = account["storeGroup"]
            .as_str()
            .map(str::trim)
            .filter(|store| !store.is_empty())
        else {
            continue;
        };
        let label = field(&account["label"], 200, "原排期账号")?.to_lowercase();
        if groups
            .insert(label, store.to_owned())
            .is_some_and(|previous| group_key(&previous) != group_key(store))
        {
            return Err("原工作区同名账号的店铺分组有冲突".into());
        }
    }
    Ok(groups)
}

fn candidate(
    index: usize,
    value: &Value,
    topics: &HashMap<String, String>,
    overrides: &Value,
    stores: &HashMap<String, String>,
) -> Result<Slot, String> {
    let platform = platform(&value["platform"])?;
    let account = field(&value["account"], 200, "排期账号")?.to_owned();
    field(&value["noteKey"], 4096, "笔记编号")?;
    let key = value["noteKey"].as_str().ok_or("笔记编号无效")?;
    let (path_topic, template) = note_parts(key).ok_or("笔记编号缺少主题或模板")?;
    let topic = topics
        .get(key)
        .map(String::as_str)
        .ok_or("笔记未在当前素材扫描中，请重新扫描后校验")?;
    let topic = overrides[topic]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .unwrap_or(topic)
        .to_owned();
    let store = stores
        .get(&account.to_lowercase())
        .cloned()
        .ok_or_else(|| format!("账号「{account}」缺少已保存的店铺分组"))?;
    Ok(Slot {
        platform,
        account,
        time: time_of(&value["publishTime"])?,
        label: format!("schedule[{index}]"),
        topic,
        note: Some(format!("{path_topic}/{template}")),
        store,
    })
}

fn evaluate(schedule: &[Value], pending: &[Slot], existing: &[Slot]) -> Result<Value, String> {
    let mut approvals = Vec::new();
    let mut pending_ids = HashSet::new();
    let mut warnings = Vec::new();
    let occupied: HashSet<_> = existing.iter().map(|slot| slot.time).collect();
    let mut accounts = HashMap::<(&str, String), Vec<i64>>::new();
    let mut topics = HashMap::<(&str, String), Vec<&Slot>>::new();
    if existing.iter().any(|slot| slot.note.is_none()) {
        warnings.push("部分历史记录缺少可信模板身份，已采用保守规则。".to_owned());
    }
    for slot in existing {
        accounts
            .entry((slot.platform.key(), slot.account_key()))
            .or_default()
            .push(slot.time);
        let key = slot.topic_key();
        if !key.is_empty() {
            if slot.store_key().is_empty() {
                return Err(format!(
                    "已有排期的账号「{}」缺少可信店铺分组，无法校验同主题占用",
                    slot.account
                ));
            }
            topics
                .entry((slot.platform.key(), key))
                .or_default()
                .push(slot);
        }
    }
    for (index, left) in pending.iter().enumerate() {
        if !pending_ids.insert((left.platform.key(), left.note.as_deref())) {
            return Err("同一篇笔记在该平台有重复排期".into());
        }
        if occupied.contains(&left.time) {
            return Err(occupied_minute(left.time));
        }
        if accounts
            .get(&(left.platform.key(), left.account_key()))
            .into_iter()
            .flatten()
            .any(|minute| (left.time - minute).abs() < ACCOUNT_INTERVAL)
        {
            return Err(format!(
                "账号「{}」与已有排期间隔不足 {ACCOUNT_INTERVAL} 分钟",
                left.account
            ));
        }
        let previous = topics
            .get(&(left.platform.key(), left.topic_key()))
            .into_iter()
            .flatten()
            .copied();
        for right in pending[index + 1..].iter().chain(previous) {
            compare(left, right, &mut approvals)?;
        }
    }
    let mut volume = BTreeMap::<(&str, String), (&str, Vec<i64>)>::new();
    for row in pending
        .iter()
        .chain(existing)
        .filter(|entry| !entry.topic_key().is_empty())
    {
        volume
            .entry((row.platform.key(), row.topic_key()))
            .or_insert_with(|| (row.topic.as_str(), Vec::new()))
            .1
            .push(row.time);
    }
    let mut topic_volume = Vec::new();
    for ((platform, _), (topic, mut timeline)) in volume {
        timeline.sort_unstable();
        let count = volume_in_window(&timeline, SHORT_WINDOW);
        let long = volume_in_window(&timeline, LONG_WINDOW);
        topic_volume.push(
            json!({"platform":platform,"topicKey":topic,"windowDays":SHORT_WINDOW,
            "count":count,"longWindowDays":LONG_WINDOW,"longCount":long}),
        );
        if count > TOPIC_MAX {
            warnings.push(format!("平台 {platform} 主题「{topic}」在 {SHORT_WINDOW} 天内累计 {count} 条，超过 {TOPIC_MAX} 条"));
        }
    }
    Ok(
        json!({"ok":true,"schedule":schedule,"approvals":approvals,"topicVolume":topic_volume,
        "stats":{"warnings":warnings,"scheduledCount":pending.len(),"coverageStrategy":"minimum",
            "topicVolumeWindowDays":SHORT_WINDOW,"topicVolumeLongWindowDays":LONG_WINDOW},
        "constraints":{"minSameAccountIntervalMinutes":ACCOUNT_INTERVAL,"minCrossStoreTopicIntervalMinutes":CROSS_STORE_INTERVAL,
            "topicVolumeWindowDays":SHORT_WINDOW,"topicVolumeLongWindowDays":LONG_WINDOW,"topicVolumeMaxCount":TOPIC_MAX,
            "templateReuseIntervalMinutes":TEMPLATE_INTERVAL,"uniqueMinuteAcrossBatch":true,"seed":""}}),
    )
}

fn compare(left: &Slot, right: &Slot, approvals: &mut Vec<Value>) -> Result<(), String> {
    let diff = (left.time - right.time).abs();
    if diff == 0 {
        return Err(occupied_minute(left.time));
    }
    if left.platform != right.platform {
        return Ok(());
    }
    let same_account = left.account_key() == right.account_key();
    if same_account && diff < ACCOUNT_INTERVAL {
        return Err(format!(
            "账号「{}」的排期间隔不足 {ACCOUNT_INTERVAL} 分钟",
            left.account
        ));
    }
    if left.topic_key() != right.topic_key() || right.topic_key().is_empty() {
        return Ok(());
    }
    if same_account {
        if diff < TEMPLATE_INTERVAL
            && (left.template() == right.template() || right.template().is_none())
        {
            return Err(format!(
                "账号「{}」同主题原模板在 7 天内已有排期，或历史模板无法核对",
                left.account
            ));
        }
        return Ok(());
    }
    if left.store_key() == right.store_key() {
        let (first, second) = if left.time <= right.time {
            (left, right)
        } else {
            (right, left)
        };
        approvals.push(json!({"rule":"topic_spacing_approval","platform":left.platform.key(),
            "topicKey":left.topic,"storeGroup":left.store_key(),"accounts":[first.account,second.account],
            "items":[first.label,second.label],"message":format!("同店铺同主题跨账号需人工审批：{} 与 {} 间隔 {diff} 分钟",first.account,second.account)}));
    } else if diff < CROSS_STORE_INTERVAL {
        return Err(format!(
            "跨店铺同主题须相隔至少 {CROSS_STORE_INTERVAL} 分钟"
        ));
    }
    Ok(())
}

fn occupied_minute(minute: i64) -> String {
    let time = OffsetDateTime::from_unix_timestamp(minute * 60)
        .ok()
        .and_then(|value| value.format(&Rfc3339).ok())
        .map(|timestamp| super::display_time(&timestamp))
        .unwrap_or_default();
    format!("发布分钟 {time} 已被占用")
}

fn volume_in_window(minutes: &[i64], days: i64) -> usize {
    let mut first = 0;
    let mut maximum = 0;
    for (last, value) in minutes.iter().enumerate() {
        while value - minutes[first] > days * 1440 {
            first += 1;
        }
        maximum = maximum.max(last - first + 1);
    }
    maximum
}

#[cfg(test)]
#[test]
fn import_schedule_checks_real_slots_topics_and_legacy_template_identity() {
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let project = uuid::Uuid::new_v4().to_string();
    let runtime = path.join(".zhifa/runtime");
    let plans = path.join(".zhifa/plans");
    fs::create_dir_all(&runtime).unwrap();
    fs::create_dir_all(&plans).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    fs::write(plans.join(format!("{id}.json")),json!({"schemaVersion":1,"id":id,"projectId":project,
        "entries":[{"account":{"platform":"douyin","label":"抖音账号"},"scheduledAt":"2026-11-20T10:00+08:00"}]}).to_string()).unwrap();
    fs::write(
        runtime.join(format!("job-{}.json", uuid::Uuid::new_v4())),
        json!({"projectId":project,
        "results":[{"status":"created","recordId":"old_record","noteKey":"旧编号/模板一"}]})
        .to_string(),
    )
    .unwrap();
    let remote = feishu::ScheduleRow {
        platform: Platform::Xiaohongshu,
        record: json!({"recordId":"old_record","xiaohongshuAccount":"老师一","xiaohongshuStatus":"已发布",
            "publishTime":"2026-11-20T00:00:00Z","topic":"同主题"}),
        fingerprint: String::new(),
    };
    let another_topic = feishu::ScheduleRow {
        platform: Platform::Xiaohongshu,
        record: json!({"recordId":"another_record","xiaohongshuAccount":"老师一","xiaohongshuStatus":"待发布",
            "publishTime":"2026-11-20T00:00:00Z","topic":"另一个主题"}),
        fingerprint: String::new(),
    };
    let old_douyin = feishu::ScheduleRow {
        platform: Platform::Douyin,
        record: json!({"recordId":"old_douyin","douyinAccount":"抖音账号","douyinStatus":"",
            "publishTime":"2026-11-20T05:00:00Z"}),
        fingerprint: "a".repeat(64),
    };
    let groups = HashMap::from([
        ("老师一".into(), "同店".into()),
        ("老师二".into(), "同店".into()),
        ("老师三".into(), "别店".into()),
    ]);
    let anchor = ProjectAnchor::fixture(&path);
    let existing = facts::reservations(
        &anchor,
        &project,
        &groups,
        &[remote, another_topic, old_douyin],
        &[],
    )
    .unwrap();
    assert_eq!(existing.len(), 4);
    let slot = |account: &str, note: &str, time: &str, label: &str| Slot {
        platform: Platform::Xiaohongshu,
        account: account.into(),
        time: time_of(&json!(time)).unwrap(),
        label: label.into(),
        topic: "同主题".into(),
        note: Some(note.into()),
        store: groups.get(account).unwrap().clone(),
    };
    let used = slot("老师二", "新编号/模板二", "2026-11-20 10:00", "schedule[0]");
    assert!(evaluate(&[], &[used], &existing)
        .unwrap_err()
        .contains("占用"));
    let old_minute = slot("老师二", "新编号/模板二", "2026-11-20 13:00", "schedule[0]");
    assert!(evaluate(&[], &[old_minute], &existing)
        .unwrap_err()
        .contains("占用"));
    let duplicate = slot(
        "老师一",
        "新编号/模板一",
        "2026-11-21T10:00+08:00",
        "schedule[0]",
    );
    assert!(evaluate(&[], &[duplicate], &existing)
        .unwrap_err()
        .contains("原模板"));
    let same_store = slot(
        "老师二",
        "新编号/模板二",
        "2026-11-21T11:00+08:00",
        "schedule[0]",
    );
    assert_eq!(
        evaluate(&[], &[same_store], &existing).unwrap()["approvals"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let another = slot(
        "老师三",
        "新编号/模板二",
        "2026-11-21T11:00+08:00",
        "schedule[0]",
    );
    assert!(evaluate(&[], &[another], &existing)
        .unwrap_err()
        .contains("跨店铺"));
    let mut other_topic = slot(
        "老师三",
        "新编号/模板三",
        "2026-11-21T11:00+08:00",
        "schedule[0]",
    );
    other_topic.topic = "另一个主题".into();
    assert!(evaluate(&[], &[other_topic], &existing)
        .unwrap_err()
        .contains("跨店铺"));
    let stale = json!({"platform":"xiaohongshu","account":"老师一",
        "noteKey":"失效来源/主题/模板一","publishTime":"2026-11-21T11:00+08:00"});
    assert!(candidate(0, &stale, &HashMap::new(), &Value::Null, &groups).is_err());
}
