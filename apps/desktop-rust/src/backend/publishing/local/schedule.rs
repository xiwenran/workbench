use super::Store;
use icu_normalizer::ComposingNormalizer;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

// Values from the bundled Zhifa local planner, with no provider reservations.
pub(in crate::backend::publishing) const ACCOUNT_INTERVAL: i64 = 361;
pub(in crate::backend::publishing) const CROSS_STORE_INTERVAL: i64 = 2880;
pub(in crate::backend::publishing) const TEMPLATE_INTERVAL: i64 = 10080;
pub(in crate::backend::publishing) const SHORT_WINDOW: i64 = 7;
pub(in crate::backend::publishing) const LONG_WINDOW: i64 = 30;
pub(in crate::backend::publishing) const TOPIC_MAX: usize = 10;

struct Entry {
    draft: String,
    account: String,
    account_key: String,
    store: String,
    store_key: String,
    platform: &'static str,
    time: String,
    minute: i64,
    topic: String,
    index: usize,
}

pub(super) fn preview(store: &Store, input: &Value, verify_contents: bool) -> Result<Value, String> {
    let raw = input["entries"]
        .as_array()
        .filter(|entries| (1..=500).contains(&entries.len()))
        .ok_or("计划须包含 1 至 500 条排期")?;
    let mut source_drafts = Vec::new();
    let mut topics = HashMap::<String, String>::new();
    let mut groups = HashMap::new();
    let mut entries = Vec::new();
    for (index, item) in raw.iter().enumerate() {
        let draft = item["draftId"]
            .as_str()
            .filter(|id| crate::conversations::is_thread_id(id))
            .ok_or("草稿编号无效")?;
        let platform = match item["account"]["platform"].as_str() {
            Some("xiaohongshu") => "xiaohongshu",
            Some("douyin") => "douyin",
            _ => return Err("请选择小红书或抖音".into()),
        };
        let account = label(&item["account"]["label"], "账号名称")?;
        let store_group = label(&item["account"]["storeGroup"], "店铺分组")?;
        let account_key = account.to_lowercase();
        if groups
            .insert(account_key.clone(), store_group.clone())
            .is_some_and(|previous| previous != store_group)
        {
            return Err("同一账号名称的店铺分组须一致".into());
        }
        let (time, minute) = scheduled_time(&item["scheduledAt"])?;
        if !topics.contains_key(draft) {
            let topic = store.read_draft(draft, verify_contents)?.artifact_id;
            if topic.trim().is_empty() {
                return Err("无法确定草稿主题".into());
            }
            topics.insert(draft.into(), topic);
            source_drafts.push(draft);
        }
        entries.push(Entry {
            draft: draft.into(),
            platform,
            account,
            account_key,
            store_key: normalized(&store_group).to_lowercase(),
            store: store_group,
            time,
            minute,
            topic: topics[draft].clone(),
            index,
        });
    }

    let by_topic = validate(&entries)?;
    let (approvals, topic_volume, warnings) = evaluate_topics(by_topic)?;
    let schedule = entries.iter().map(|entry| {
        json!({"platform":entry.platform,"account":entry.account,"noteKey":format!("{}/{}",entry.topic,entry.draft),
            "publishTime":entry.time})
    }).collect::<Vec<_>>();
    let input_entries = entries.iter().map(|entry| json!({
        "draftId":entry.draft,"account":{"label":entry.account,"platform":entry.platform,"storeGroup":entry.store},
        "scheduledAt":entry.time,
    })).collect::<Vec<_>>();
    Ok(json!({
        "entries": input_entries,"sourceDrafts":source_drafts,
        "validation": {
            "ok":true,"schedule":schedule,"approvals":approvals,"topicVolume":topic_volume,
            "stats":{"scheduledCount":entries.len(),"coverageStrategy":"minimum","warnings":warnings,
                     "topicVolumeWindowDays":SHORT_WINDOW,"topicVolumeLongWindowDays":LONG_WINDOW},
            "constraints":{"minSameAccountIntervalMinutes":ACCOUNT_INTERVAL,
                "minCrossStoreTopicIntervalMinutes":CROSS_STORE_INTERVAL,
                "topicVolumeWindowDays":SHORT_WINDOW,"topicVolumeLongWindowDays":LONG_WINDOW,
                "topicVolumeMaxCount":TOPIC_MAX,"templateReuseIntervalMinutes":TEMPLATE_INTERVAL,
                "uniqueMinuteAcrossBatch":true,"seed":""},
        }
    }))
}

fn validate(entries: &[Entry]) -> Result<BTreeMap<(&str, String), Vec<&Entry>>, String> {
    let mut minutes = HashSet::new();
    let mut notes = HashSet::new();
    let mut accounts = BTreeMap::<_, Vec<_>>::new();
    let mut topics = BTreeMap::<_, Vec<_>>::new();
    for entry in entries {
        if !minutes.insert(entry.minute) {
            return Err(violation(format!("发布分钟 {} 重复", minute_text(entry))));
        }
        if !notes.insert((entry.platform, entry.draft.as_str())) {
            return Err(violation(format!(
                "同一篇草稿在 {} 平台重复排期",
                entry.platform
            )));
        }
        accounts
            .entry((entry.platform, &entry.account_key))
            .or_default()
            .push(entry);
        topics
            .entry((entry.platform, normalized(&entry.topic).to_lowercase()))
            .or_default()
            .push(entry);
    }
    for mut account in accounts.into_values() {
        account.sort_by_key(|entry| entry.minute);
        for pair in account.windows(2) {
            let [a, b] = pair else { continue };
            if b.minute - a.minute < ACCOUNT_INTERVAL {
                return Err(violation(format!(
                    "账号 {} 的两条记录间隔须至少 {ACCOUNT_INTERVAL} 分钟",
                    b.account
                )));
            }
        }
    }
    Ok(topics)
}

fn evaluate_topics(
    topics: BTreeMap<(&str, String), Vec<&Entry>>,
) -> Result<(Vec<Value>, Vec<Value>, Vec<String>), String> {
    let mut approvals = Vec::new();
    let mut volume = Vec::new();
    let mut warnings = Vec::new();
    for ((platform, _), mut entries) in topics {
        entries.sort_by_key(|entry| entry.minute);
        for (index, a) in entries.iter().enumerate() {
            for b in &entries[index + 1..] {
                if a.account_key == b.account_key {
                    continue;
                }
                let distance = b.minute - a.minute;
                if a.store_key == b.store_key {
                    approvals.push(json!({
                        "rule":"topic_spacing_approval","platform":platform,"topicKey":a.topic,"storeGroup":a.store_key,
                        "accounts":[a.account,b.account],"items":[format!("schedule[{}]", a.index),format!("schedule[{}]", b.index)],
                        "message":format!("同店铺同主题跨账号需人工审批：{}（{}）与 {}（{}）间隔 {distance} 分钟",
                            a.account, minute_text(a), b.account, minute_text(b)),
                    }));
                } else if distance < CROSS_STORE_INTERVAL {
                    return Err(violation(format!(
                        "跨店铺同主题的 {} 与 {} 间隔须至少 {CROSS_STORE_INTERVAL} 分钟",
                        a.account, b.account
                    )));
                }
            }
        }
        let count = volume_in_window(&entries, SHORT_WINDOW);
        let long_count = volume_in_window(&entries, LONG_WINDOW);
        let topic = &entries[0].topic;
        volume.push(
            json!({"platform":platform,"topicKey":topic,"windowDays":SHORT_WINDOW,
            "count":count,"longWindowDays":LONG_WINDOW,"longCount":long_count}),
        );
        if count > TOPIC_MAX {
            warnings.push(format!("平台 {platform} 主题「{topic}」在 {SHORT_WINDOW} 天内累计 {count} 条，超出 {TOPIC_MAX} 条上限"));
        }
    }
    warnings.push("正式导入时仍需核对可信模板与历史排期，并校验同选题同模板的 7 天间隔。".into());
    Ok((approvals, volume, warnings))
}

fn volume_in_window(entries: &[&Entry], days: i64) -> usize {
    let mut first = 0;
    let mut count = 0;
    for (last, entry) in entries.iter().enumerate() {
        while entry.minute - entries[first].minute > days * 1440 {
            first += 1;
        }
        count = count.max(last - first + 1);
    }
    count
}

pub(in crate::backend::publishing) fn scheduled_time(value: &Value) -> Result<(String, i64), String> {
    let input = value
        .as_str()
        .filter(|time| {
            time.is_ascii()
                && (time.len() == 22 || time.len() == 25)
                && time.ends_with("+08:00")
                && time.as_bytes().get(10) == Some(&b'T')
                && (time.len() == 22 || &time[16..19] == ":00")
        })
        .ok_or("排期时间须为北京时间，精确到分钟（+08:00）")?;
    let normalized = format!("{}:00+08:00", &input[..16]);
    let date = OffsetDateTime::parse(&normalized, &Rfc3339).map_err(|_| "排期日期或时间不正确")?;
    Ok((normalized, date.unix_timestamp().div_euclid(60)))
}

fn label(value: &Value, name: &str) -> Result<String, String> {
    value
        .as_str()
        .filter(|text| {
            text.encode_utf16().count() <= 100 && !text.chars().any(|c| c.is_ascii_control())
        })
        .map(normalized)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| format!("{name}不正确"))
}

pub(in crate::backend::publishing) fn normalized(text: &str) -> String {
    ComposingNormalizer::new_nfkc()
        .normalize(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn minute_text(entry: &Entry) -> String {
    entry.time[..16].replace('T', " ")
}

fn violation(message: String) -> String {
    format!("排期校验未通过：{message}")
}
