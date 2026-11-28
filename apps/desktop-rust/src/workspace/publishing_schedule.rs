use super::{write_json, Workspace, PERSISTENCE_FILE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PublishingPeriod {
    start_time: String,
    end_time: String,
    interval_minutes: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PublishingSchedule {
    pub(crate) is_master_publisher: bool,
    pub(crate) periods: Vec<PublishingPeriod>,
}

impl PublishingSchedule {
    fn default_periods() -> Vec<PublishingPeriod> {
        vec![PublishingPeriod {
            start_time: "06:00".into(),
            end_time: "22:00".into(),
            interval_minutes: 30,
        }]
    }

    pub(crate) fn from_stored(raw: &Value) -> Result<Self, String> {
        if !raw.is_null() && !raw.is_object() {
            return Err("发布排期设置格式无效".into());
        }
        let is_master_publisher = match raw.get("isMasterPublisher") {
            None => false,
            Some(value) => value.as_bool().ok_or("发布主机开关格式无效")?,
        };
        let periods = match raw.get("periods") {
            None => Self::default_periods(),
            Some(value) => serde_json::from_value(value.clone()).map_err(|_| "发布时段格式无效")?,
        };
        let schedule = Self {
            is_master_publisher,
            periods,
        };
        schedule.validate()?;
        Ok(schedule)
    }

    fn validate(&self) -> Result<(), String> {
        if self.periods.len() > 24 {
            return Err("发布时段最多可保存 24 个".into());
        }
        for period in &self.periods {
            period.range()?;
            if !(1..=1440).contains(&period.interval_minutes) {
                return Err("检查间隔须为 1–1440 分钟".into());
            }
        }
        Ok(())
    }

    pub(crate) fn dispatch_window(&self, minute: u16) -> (bool, bool) {
        self.periods
            .iter()
            .filter_map(|period| {
                period
                    .range()
                    .ok()
                    .map(|(start, end)| (start, end, period.interval_minutes))
            })
            .fold((false, false), |state, (start, end, interval)| {
                if !(start..=end).contains(&minute) {
                    return state;
                }
                (true, state.1 || (minute - start) % interval == 0)
            })
    }
}

impl PublishingPeriod {
    fn range(&self) -> Result<(u16, u16), String> {
        Ok((
            clock_minutes(&self.start_time)?,
            clock_minutes(&self.end_time)?,
        ))
    }
}

fn clock_minutes(raw: &str) -> Result<u16, String> {
    let bytes = raw.as_bytes();
    match bytes {
        [hour_a, hour_b, b':', minute_a, minute_b]
            if [hour_a, hour_b, minute_a, minute_b]
                .into_iter()
                .all(|byte| byte.is_ascii_digit()) =>
        {
            let hours = u16::from(*hour_a - b'0') * 10 + u16::from(*hour_b - b'0');
            let minutes = u16::from(*minute_a - b'0') * 10 + u16::from(*minute_b - b'0');
            if hours < 24 && minutes < 60 {
                return Ok(hours * 60 + minutes);
            }
        }
        _ => (),
    }
    Err("发布时段须填写 24 小时制的时间".into())
}

fn revision(zhifa: &Value) -> Result<String, String> {
    let input = serde_json::to_vec(&(&zhifa["schedule"], &zhifa["scheduleRevision"]))
        .map_err(|_| "发布设置无法核对")?;
    Ok(format!("{:x}", Sha256::digest(input)))
}

fn view(settings: &Value) -> Result<Value, String> {
    let zhifa = &settings["integrations"]["zhifa"];
    let schedule = PublishingSchedule::from_stored(&zhifa["schedule"])?;
    Ok(json!({"schedule":schedule,"revision":revision(zhifa)?}))
}

impl Workspace {
    pub(crate) fn publishing_schedule(&self) -> Result<Value, String> {
        let settings = self.load_settings().map_err(|_| "发布时段无法读取")?;
        view(&settings)
    }

    pub(crate) fn save_publishing_schedule(
        &self,
        proposed: PublishingSchedule,
        expected_revision: &str,
        before_write: impl FnOnce() -> Result<(), String>,
    ) -> Result<Value, String> {
        proposed.validate()?;
        self.update_publishing_schedule(
            Some(proposed.is_master_publisher),
            Some(proposed.periods),
            expected_revision,
            before_write,
        )
    }

    pub(crate) fn set_publishing_host(
        &self,
        enabled: bool,
        expected_revision: &str,
        before_write: impl FnOnce() -> Result<(), String>,
    ) -> Result<Value, String> {
        self.update_publishing_schedule(Some(enabled), None, expected_revision, before_write)
    }

    pub(crate) fn save_publishing_periods(
        &self,
        periods: Value,
        expected_revision: &str,
        before_write: impl FnOnce() -> Result<(), String>,
    ) -> Result<Value, String> {
        let periods = serde_json::from_value(periods).map_err(|_| "发布时段格式无效")?;
        self.update_publishing_schedule(None, Some(periods), expected_revision, before_write)
    }

    fn update_publishing_schedule(
        &self,
        master: Option<bool>,
        periods: Option<Vec<PublishingPeriod>>,
        expected_revision: &str,
        before_write: impl FnOnce() -> Result<(), String>,
    ) -> Result<Value, String> {
        let _lease = self
            .settings_guard
            .lock()
            .map_err(|_| "工作台设置暂不可写")?;
        let mut settings = self.load_settings().map_err(|_| "发布时段无法读取")?;
        let mut zhifa = &mut settings;
        for key in ["integrations", "zhifa"] {
            zhifa = zhifa
                .as_object_mut()
                .ok_or("工作台设置格式无效")?
                .entry(key)
                .or_insert_with(|| json!({}));
        }
        if revision(zhifa)? != expected_revision {
            return Err("发布设置已变化，请重新读取".into());
        }
        let zhifa = zhifa.as_object_mut().ok_or("发布设置格式无效")?;
        let entry = zhifa.entry("schedule").or_insert_with(|| json!({}));
        if entry.is_null() {
            *entry = json!({});
        }
        let current = entry.as_object_mut().ok_or("发布排期设置格式无效")?;
        if let Some(master) = master {
            current.insert("isMasterPublisher".into(), json!(master));
        }
        if let Some(periods) = periods {
            current.insert("periods".into(), json!(periods));
        }
        zhifa.insert(
            "scheduleRevision".into(),
            json!(uuid::Uuid::new_v4().to_string()),
        );
        let result = view(&settings)?;
        before_write()?;
        let state = crate::profile::safe_subdir(&self.app_data, "state")
            .map_err(|_| "发布设置目录无法核对")?;
        write_json(&state.join(PERSISTENCE_FILE), &settings).map_err(|_| "发布时段未保存")?;
        Ok(result)
    }
}

#[cfg(test)]
#[test]
fn publishing_schedule_defaults_off_and_rejects_stale_reenable() {
    let temporary = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(temporary.path()).unwrap();
    let workspace = Workspace::new(path.clone(), path.join("projects"));
    let isolated = crate::profile::safe_subdir(&path, "state")
        .unwrap()
        .join(PERSISTENCE_FILE);
    write_json(
        &isolated,
        &json!({"integrations":{"zhifa":{
        "feishu":{"appId":"fixture-app"},"schedule":{"retainedField":true,
            "periods":[{"startTime":"21:00","endTime":"06:00","intervalMinutes":30}]}
    }},"hiddenSidebarModules":["research"]}),
    )
    .unwrap();
    let first = workspace.publishing_schedule().unwrap();
    assert_eq!(first["schedule"]["isMasterPublisher"], false);
    let original: PublishingSchedule = serde_json::from_value(first["schedule"].clone()).unwrap();
    assert_eq!(original.dispatch_window(21 * 60), (false, false));
    let enabled = PublishingSchedule {
        is_master_publisher: true,
        ..original.clone()
    };
    let changed = workspace
        .save_publishing_schedule(enabled.clone(), first["revision"].as_str().unwrap(), || {
            Ok(())
        })
        .unwrap();
    assert_eq!(changed["schedule"]["isMasterPublisher"], true);
    let disabled = workspace
        .save_publishing_schedule(original, changed["revision"].as_str().unwrap(), || Ok(()))
        .unwrap();
    assert_ne!(disabled["revision"], first["revision"]);
    assert!(workspace
        .save_publishing_schedule(enabled, first["revision"].as_str().unwrap(), || Ok(()))
        .is_err());
    assert_eq!(workspace.publishing_schedule().unwrap(), disabled);
    let saved: Value = serde_json::from_slice(&std::fs::read(isolated).unwrap()).unwrap();
    assert_eq!(
        saved["integrations"]["zhifa"]["schedule"]["retainedField"],
        true
    );
    assert_eq!(
        saved["integrations"]["zhifa"]["feishu"]["appId"],
        "fixture-app"
    );
    assert_eq!(saved["hiddenSidebarModules"], json!(["research"]));
}

#[cfg(test)]
#[test]
fn publishing_host_and_period_changes_preserve_each_others_fields() {
    let temporary = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(temporary.path()).unwrap();
    let workspace = Workspace::new(path.clone(), path.join("projects"));
    let initial = workspace.publishing_schedule().unwrap();
    let initial_revision = initial["revision"].as_str().unwrap();
    let periods = json!([{"startTime":"08:20","endTime":"23:04","intervalMinutes":10}]);
    let edited = workspace.save_publishing_periods(periods.clone(), initial_revision, || Ok(())).unwrap();
    assert_eq!(edited["schedule"]["isMasterPublisher"], false);
    assert!(workspace.set_publishing_host(true, initial_revision, || Ok(())).is_err());
    let enabled = workspace
        .set_publishing_host(true, edited["revision"].as_str().unwrap(), || Ok(()))
        .unwrap();
    assert_eq!(enabled["schedule"]["periods"], periods);
    assert_eq!(enabled["schedule"]["isMasterPublisher"], true);
    let edited_again = workspace
        .save_publishing_periods(json!([]), enabled["revision"].as_str().unwrap(), || Ok(()))
        .unwrap();
    assert_eq!(edited_again["schedule"]["isMasterPublisher"], true);
    assert_eq!(edited_again["schedule"]["periods"], json!([]));
}
