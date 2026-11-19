use super::{
    feishu::ScheduleRow, field, note_parts, optional_json, platform, time_of, Platform,
    ProjectAnchor, Slot,
};
use crate::conversations::is_thread_id;
use serde_json::Value;
use std::collections::HashMap;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

#[derive(Clone, PartialEq, Eq)]
struct ImportFact {
    note: Option<String>,
    topic: Option<String>,
}

#[derive(Default)]
struct Journal {
    notes: HashMap<(String, String), Option<String>>,
    imports: HashMap<(String, String), Option<ImportFact>>,
}

impl Journal {
    fn bind(&mut self, platform: &str, id: &Value, note: &Value) {
        if let (Some(id), Some(note)) = (
            id.as_str().filter(|id| valid_record(id)),
            note.as_str().filter(|note| note_parts(note).is_some()),
        ) {
            insert(
                &mut self.notes,
                (platform.into(), id.into()),
                note.to_owned(),
            );
        }
    }

    fn fallback(&self, platform: &str, id: &str, hash: &str) -> Option<&ImportFact> {
        let record = self.imports.get(&(platform.into(), id.into()));
        let digest = self.imports.get(&(platform.into(), hash.into()));
        record.or(digest).and_then(Option::as_ref)
    }

    fn note(&self, platform: &str, id: &str, fact: Option<&ImportFact>) -> Option<String> {
        if let Some(value) = self.notes.get(&(platform.into(), id.into())) {
            return value.clone();
        }
        fact.and_then(|fact| fact.note.clone()).or_else(|| {
            self.notes
                .get(&(String::new(), id.into()))
                .and_then(Clone::clone)
        })
    }
}

fn insert<T: PartialEq>(
    map: &mut HashMap<(String, String), Option<T>>,
    key: (String, String),
    incoming: T,
) {
    match map.entry(key) {
        std::collections::hash_map::Entry::Vacant(slot) => {
            slot.insert(Some(incoming));
        }
        std::collections::hash_map::Entry::Occupied(mut slot) => {
            if slot.get().as_ref() != Some(&incoming) {
                slot.insert(None);
            }
        }
    }
}

fn valid_record(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn hex(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn reservations(
    owner: &ProjectAnchor,
    project: &str,
    stores: &HashMap<String, String>,
    remote: &[ScheduleRow],
    recovering: &[(Platform, String)],
) -> Result<Vec<Slot>, String> {
    let root = owner.open_directory()?;
    let planning = super::super::child(&root, ".zhifa")?;
    let journal = journal(planning.as_ref(), project)?;
    let mut rows = Vec::new();
    for row in remote {
        if recovering
            .iter()
            .any(|(platform, id)| row.platform == *platform && row.record["recordId"] == *id)
        {
            continue;
        }
        let Some(slot) = remote_slot(row, &journal, stores)? else {
            continue;
        };
        rows.push(slot);
    }
    if let Some(planning) = &planning {
        if let Some(plans) = super::super::child(planning, "plans")? {
            for leaf in record_names(&plans, |name| {
                name.strip_suffix(".json").is_some_and(is_thread_id)
            })? {
                let data = optional_json(Some(&plans), &leaf)?.ok_or("本地排期记录已变化")?;
                if data["projectId"] != project
                    || data["schemaVersion"] != 1
                    || leaf.strip_suffix(".json") != data["id"].as_str()
                {
                    return Err("本地排期记录不属于当前工作区".into());
                }
                for entry in data["entries"].as_array().ok_or("本地排期记录格式无效")? {
                    let slot = Slot {
                        platform: platform(&entry["account"]["platform"])?,
                        account: field(&entry["account"]["label"], 200, "本地排期账号")?.to_owned(),
                        time: time_of(&entry["scheduledAt"])?,
                        label: format!("已有本地排期:{}", data["id"].as_str().unwrap_or_default()),
                        topic: String::new(),
                        note: None,
                        store: String::new(),
                    };
                    rows.push(slot);
                }
            }
        }
    }
    Ok(rows)
}

fn record_names(
    dir: &cap_std::fs::Dir,
    eligible: impl Fn(&str) -> bool,
) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for entry in dir.entries().map_err(|_| "发布事实目录无法读取")? {
        let entry = entry.map_err(|_| "发布事实目录无法读取")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if eligible(&name) {
            if names.len() >= 50_000 {
                return Err("发布事实数超过本次读取上限".into());
            }
            names.push(name);
        }
    }
    names.sort_unstable();
    Ok(names)
}

fn journal(planning: Option<&cap_std::fs::Dir>, project: &str) -> Result<Journal, String> {
    let mut facts = Journal::default();
    let Some(planning) = planning else {
        return Ok(facts);
    };
    let Some(runtime) = super::super::child(planning, "runtime")? else {
        return Ok(facts);
    };
    let names = record_names(&runtime, |name| {
        name.strip_suffix(".json").is_some_and(|name| {
            name.strip_prefix("job-").is_some_and(is_thread_id)
                || name.strip_prefix("import-").is_some_and(hex)
        })
    })?;
    for name in names {
        let document = optional_json(Some(&runtime), &name)?.ok_or("历史建档回执已变化")?;
        if name.starts_with("job-") {
            if document["projectId"] != project {
                continue;
            }
            for result in document["results"].as_array().into_iter().flatten() {
                if matches!(result["status"].as_str(), Some("created" | "skipped")) {
                    facts.bind("", &result["recordId"], &result["noteKey"]);
                }
            }
            continue;
        }
        if document.get("projectId").is_some_and(|id| id != project) {
            continue;
        }
        let Ok(platform) = platform(&document["platform"]) else {
            continue;
        };
        let platform = platform.key();
        if document["state"] == "created" {
            facts.bind(platform, &document["recordId"], &document["noteKey"]);
        }
        let key = document["recordId"]
            .as_str()
            .filter(|id| valid_record(id))
            .or_else(|| {
                matches!(document["state"].as_str(), Some("creating" | "unknown"))
                    .then(|| name.trim_start_matches("import-").trim_end_matches(".json"))
            });
        if let Some(key) = key {
            let fact = ImportFact {
                note: document["noteKey"]
                    .as_str()
                    .filter(|note| note_parts(note).is_some())
                    .map(str::to_owned),
                topic: document["topic"]
                    .as_str()
                    .map(str::trim)
                    .filter(|topic| !topic.is_empty())
                    .map(str::to_owned),
            };
            insert(&mut facts.imports, (platform.into(), key.into()), fact);
        }
    }
    Ok(facts)
}

fn remote_slot(
    row: &ScheduleRow,
    journal: &Journal,
    stores: &HashMap<String, String>,
) -> Result<Option<Slot>, String> {
    let (account, status) = match row.platform {
        Platform::Xiaohongshu => (
            &row.record["xiaohongshuAccount"],
            &row.record["xiaohongshuStatus"],
        ),
        Platform::Douyin => (&row.record["douyinAccount"], &row.record["douyinStatus"]),
    };
    let status = status.as_str().unwrap_or_default().trim();
    if matches!(status, "发布失败" | "已取消") {
        return Ok(None);
    }
    let Some(account) = account
        .as_str()
        .map(str::trim)
        .filter(|account| !account.is_empty())
    else {
        return Ok(None);
    };
    let Some(time) = row.record["publishTime"]
        .as_str()
        .and_then(|value| OffsetDateTime::parse(value, &Rfc3339).ok())
    else {
        return Ok(None);
    };
    let id = row.record["recordId"]
        .as_str()
        .filter(|id| valid_record(id))
        .ok_or("飞书排期记录编号无法核对")?;
    let key = row.platform.key();
    let fact = journal.fallback(key, id, &row.fingerprint);
    let note = journal.note(key, id, fact);
    if !matches!(status, "待处理" | "待发布" | "发布中" | "已发布")
        && !hex(&row.fingerprint)
        && fact.is_none()
        && note.is_none()
    {
        return Ok(None);
    }
    let topic = row.record["topic"]
        .as_str()
        .map(str::trim)
        .filter(|topic| !topic.is_empty())
        .or_else(|| fact.and_then(|fact| fact.topic.as_deref()))
        .unwrap_or_default()
        .to_owned();
    Ok(Some(Slot {
        platform: row.platform,
        account: account.into(),
        time: time.unix_timestamp().div_euclid(60),
        label: format!("已有飞书排期:{id}"),
        topic,
        note,
        store: stores
            .get(&account.to_lowercase())
            .cloned()
            .unwrap_or_default(),
    }))
}
