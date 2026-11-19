use super::{history::writes::existing, write_json, Workspace};
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Value};
use std::{collections::HashSet, error::Error, path::Path};

const FILE: &str = "codex-managed-skill-registrations.json";
const LIMIT: usize = 500;
const MAX_BYTES: u64 = 24 * 1024 * 1024;

pub(crate) enum RegistrationChange {
    Save(Value),
    Remove(String),
}

#[derive(Debug)]
pub(crate) enum RegistrationError {
    Full,
    Storage(Box<dyn Error>),
}

impl RegistrationChange {
    pub(crate) fn parse(input: &Value, save: bool) -> Result<Self, &'static str> {
        if save {
            return registration(input).map(Self::Save);
        }
        if !input.as_object().is_some_and(|record| record.len() == 1) {
            return Err("移出技能登记只接受 path");
        }
        Ok(Self::Remove(path(input)?.to_owned()))
    }
}

impl Workspace {
    pub(crate) fn skill_registrations(&self) -> Result<Value, Box<dyn Error>> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| "技能登记暂不可读取")?;
        Ok(json!({"registrations":self.read_skill_registrations()?}))
    }

    pub(crate) fn update_skill_registrations(
        &self,
        change: RegistrationChange,
    ) -> Result<Value, RegistrationError> {
        let _guard = self
            .settings_guard
            .lock()
            .map_err(|_| RegistrationError::Storage("技能登记暂不可保存".into()))?;
        let mut entries = self
            .read_skill_registrations()
            .map_err(RegistrationError::Storage)?;
        match change {
            RegistrationChange::Save(entry) => {
                if let Some(previous) = entries.iter_mut().find(|row| row["path"] == entry["path"])
                {
                    *previous = entry;
                } else {
                    if entries.len() >= LIMIT {
                        return Err(RegistrationError::Full);
                    }
                    entries.push(entry);
                }
            }
            RegistrationChange::Remove(path) => {
                entries.retain(|entry| entry["path"] != path);
            }
        }
        write_json(&self.app_data.join(FILE), &json!(entries))
            .map_err(RegistrationError::Storage)?;
        Ok(json!({"registrations":entries}))
    }

    fn read_skill_registrations(&self) -> Result<Vec<Value>, Box<dyn Error>> {
        let root = Dir::open_ambient_dir(&self.app_data, ambient_authority())?;
        let Some(bytes) = existing(&root, FILE, MAX_BYTES)? else {
            return Ok(Vec::new());
        };
        let invalid = "技能登记文件格式错误";
        let raw: Vec<Value> = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
        if raw.len() > LIMIT {
            return Err(invalid.into());
        }
        let mut seen = HashSet::new();
        let mut entries = Vec::new();
        for entry in &raw {
            if !seen.insert(path(entry).map_err(|_| invalid)?) {
                return Err(invalid.into());
            }
            entries.push(registration(entry).map_err(|_| invalid)?);
        }
        Ok(entries)
    }
}

fn bounded(value: &Value, limit: usize) -> Option<&str> {
    value.as_str().filter(|text| {
        !text.trim().is_empty() && text.encode_utf16().count() <= limit && !text.contains('\0')
    })
}

fn path(value: &Value) -> Result<&str, &'static str> {
    bounded(&value["path"], 4096)
        .filter(|text| Path::new(text).is_absolute())
        .ok_or("技能路径必须是有效的绝对路径")
}

fn registration(input: &Value) -> Result<Value, &'static str> {
    let fields = input.as_object().ok_or("技能登记必须是对象")?;
    if fields.keys().any(|key| {
        !matches!(
            key.as_str(),
            "name" | "source" | "path" | "version" | "inWorkbench"
        )
    }) {
        return Err("技能登记包含未知字段");
    }
    let name = bounded(&input["name"], 160).ok_or("技能登记名称无效")?;
    let source = bounded(&input["source"], 2048).ok_or("技能登记来源无效")?;
    let mut entry = json!({"name":name.trim(),"source":source.trim(),"path":path(input)?});
    if let Some(version) = fields.get("version") {
        let version = bounded(version, 160).ok_or("技能登记版本无效")?;
        entry["version"] = json!(version.trim());
    }
    if let Some(shown) = fields.get("inWorkbench") {
        entry["inWorkbench"] = json!(shown.as_bool().ok_or("工作台展示状态必须是布尔值")?);
    }
    Ok(entry)
}

#[cfg(test)]
#[test]
fn skill_registrations_keep_legacy_metadata_by_path() {
    let fixture = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(fixture.path()).unwrap();
    let app = crate::profile::safe_subdir(&home, "app").unwrap();
    let project = crate::profile::safe_subdir(&home, "project").unwrap();
    let skill = home.join("SKILL.md");
    std::fs::write(&skill, "原文件").unwrap();
    let original =
        json!({"name":"本地技能","path":skill,"source":"https://example.invalid","version":"1"});
    let record = app.join(FILE);
    write_json(&record, &json!([original])).unwrap();
    let workspace = Workspace::new(app.clone(), project.clone());
    assert_eq!(
        workspace.skill_registrations().unwrap()["registrations"][0],
        original
    );
    let mut updated = original;
    updated["version"] = json!(" 2 ");
    workspace
        .update_skill_registrations(RegistrationChange::parse(&updated, true).unwrap())
        .unwrap();
    let reopened = Workspace::new(app, project);
    let registrations = reopened.skill_registrations().unwrap();
    assert_eq!(registrations["registrations"].as_array().unwrap().len(), 1);
    assert_eq!(registrations["registrations"][0]["version"], "2");
    let removed = RegistrationChange::parse(&json!({"path":skill}), false).unwrap();
    assert_eq!(
        reopened.update_skill_registrations(removed).unwrap()["registrations"],
        json!([])
    );
    assert_eq!(std::fs::read_to_string(&skill).unwrap(), "原文件");
    assert!(RegistrationChange::parse(&json!({"path":"relative"}), false).is_err());
    std::fs::write(&record, "broken").unwrap();
    assert!(reopened
        .update_skill_registrations(RegistrationChange::parse(&updated, true).unwrap())
        .is_err());
    assert_eq!(std::fs::read_to_string(&record).unwrap(), "broken");
}
