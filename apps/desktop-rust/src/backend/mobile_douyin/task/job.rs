use super::{
    approval,
    bridge::{Phone, Result},
    check_receipt_identity, child, directory_current, note_mut, note_run, read, Backend, Host,
    Project, Runner,
};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    os::fd::AsRawFd,
    path::Path,
    sync::OnceLock,
    time::{Duration, Instant},
};
mod evidence;
pub(super) use evidence::profile_account;

#[derive(PartialEq, Eq, Debug)]
enum Step {
    Open,
    Select,
    Music,
    Fill,
    Save,
    Verify,
    Complete,
}

fn plan(state: &Value) -> Result<Step> {
    match state["status"].as_str() {
        Some("staged_verified") => Ok(Step::Open),
        Some("ui_started" | "album_open") => Ok(Step::Select),
        Some("images_selected" | "music_search" | "music_use_requested") => Ok(Step::Music),
        Some("music_selected" | "filling") => Ok(Step::Fill),
        Some("filled_verified") => Ok(Step::Save),
        Some("save_requested" | "saved_unverified") => {
            let attempts = match state.get("verification_attempts") {
                Some(value) => value.as_u64().ok_or("原草稿回查次数无效")?,
                None => 0,
            };
            Ok(if attempts > 0 {
                Step::Complete
            } else {
                Step::Verify
            })
        }
        Some("content_verified" | "verified") => Ok(Step::Complete),
        _ => Err("原草稿状态不能开始或重复存稿".into()),
    }
}

pub(super) fn resume(
    backend: &Backend,
    project_id: &str,
    note_id: &str,
    run: &str,
    runner: &Runner,
    serial: &str,
    digest: &str,
    started: Instant,
    clock: &str,
) -> std::result::Result<(), String> {
    let result = (|| -> Result<()> {
        let host = Host::open(&backend.engine.app_data)?;
        let project = Project::open(backend, &host, project_id)?;
        let active = || -> Result<()> {
            project.current(backend)?;
            Ok(())
        };
        let mut notes = host.project_state(&project)?;
        let note = note_mut(&mut notes, note_id)?;
        if note_run(note)? != run || !note["cleanup"].is_null() {
            return Err("原手机任务归属已变化".into());
        }
        let states = child(&host.dir, "states")?.ok_or("原手机回执目录缺失")?;
        let states_path = host.path.join("states");
        directory_current(&states_path, &states)?;
        let _lock = approval::workflow_lock(&states)?;
        let name = format!("{run}.json");
        let raw = read_state(&states, &name)?;
        if format!("{:x}", Sha256::digest(&raw)) != digest {
            return Err("手机任务回执已变化，保留原任务".into());
        }
        let state: Value = serde_json::from_slice(&raw)?;
        check_receipt_identity(&host, note, &state)?;
        if state["serial"] != serial || (!state["adb_port"].is_null() && state["adb_port"] != 5038)
        {
            return Err("原草稿回执与设备不符".into());
        }
        if plan(&state)? == Step::Complete {
            return Ok(());
        }
        let failure_name = format!("{run}.last-failure.json");
        let last = read(&states, &failure_name, Value::Null)?;
        let code = code_digest()?;
        if last["repeat_count"]
            .as_u64()
            .is_some_and(|count| count >= 2)
            && last["code_sha256"] == code
            && last["status"] == state["status"]
        {
            return Err("同一草稿断点已失败两次，请核对原任务".into());
        }
        let mut record = Record {
            host: &host,
            guard: &active,
            states: &states,
            path: &states_path,
            name: &name,
            raw,
            state,
        };
        let output = (|| -> Result<()> {
            let mut phone = Phone::open(runner, serial, &states, &states_path, run, &active)?;
            drive(backend, runner, serial, &mut phone, &mut record, &active)
        })();
        if let Err(error) = &output {
            let error = error.to_string();
            let existing = last["error"] == error
                && last["status"] == record.state["status"]
                && last["code_sha256"] == code;
            let attempts = if existing {
                last["repeat_count"].as_u64().unwrap_or(0) + 1
            } else {
                1
            };
            record.write_sidecar(
                &failure_name,
                &json!({"error":error,"status":record.state["status"],"repeat_count":attempts,
                "code_sha256":code,"time":stamp()?}),
            )?;
        }
        record.finish(started, clock, code, output.is_err())?;
        output
    })();
    result.map_err(|error| error.to_string())
}

fn drive(
    backend: &Backend,
    runner: &Runner,
    serial: &str,
    phone: &mut Phone,
    record: &mut Record<'_>,
    active: &impl Fn() -> Result<()>,
) -> Result<()> {
    // A new task can cross each stage once. The persisted phase chooses any resumed path.
    let recovering = plan(&record.state)? == Step::Verify;
    for _ in 0..8 {
        active()?;
        match plan(&record.state)? {
            Step::Open => {
                let until = Instant::now() + Duration::from_secs(15);
                evidence::home(phone, &record.state, until, active)?;
                record.change(Some("ui_started"), json!({}))?;
                phone.tap(595, 2540, until, active)?;
            }
            Step::Select => record.timed("selection", |record| {
                evidence::selection(backend, runner, serial, phone, record, active)
            })?,
            Step::Music => {
                record.timed("music", |record| evidence::music(phone, record, active))?
            }
            Step::Fill => record.timed("text", |record| {
                evidence::fill(phone, record, false, active)
            })?,
            Step::Save => {
                evidence::fill(phone, record, true, active)?;
                record.timed("save", |record| evidence::save(phone, record, active))?;
            }
            Step::Verify => record.timed("verification", |record| {
                evidence::verify(phone, record, recovering, active)
            })?,
            Step::Complete => return Ok(()),
        }
    }
    Err("手机任务阶段超出范围，保留原回执".into())
}

struct Record<'a> {
    host: &'a Host,
    guard: &'a dyn Fn() -> Result<()>,
    states: &'a Dir,
    path: &'a Path,
    name: &'a str,
    raw: Vec<u8>,
    state: Value,
}

impl Record<'_> {
    fn change(&mut self, status: Option<&str>, fields: Value) -> Result<()> {
        let mut updated = self.state.clone();
        if let Some(status) = status.filter(|status| updated["status"] != *status) {
            updated["status"] = json!(status);
            if status != "saved_unverified" {
                array(&mut updated, "history")?.push(json!({"status":status,"time":stamp()?}));
            }
        }
        let changes = fields.as_object().ok_or("手机任务状态更新格式无效")?;
        updated
            .as_object_mut()
            .ok_or("原手机回执格式无效")?
            .extend(changes.clone());
        self.persist(updated)
    }

    fn persist(&mut self, updated: Value) -> Result<()> {
        (self.guard)()?;
        if read_state(self.states, self.name)? != self.raw {
            return Err("原草稿回执已变化，不覆盖新状态".into());
        }
        self.host
            .save(self.states, self.path, self.name, &updated)?;
        if unsafe { libc::fsync(self.states.as_raw_fd()) } != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        self.raw = read_state(self.states, self.name)?;
        self.state = updated;
        Ok(())
    }

    fn write_sidecar(&self, name: &str, data: &Value) -> Result<()> {
        (self.guard)()?;
        Ok(self.host.save(self.states, self.path, name, data)?)
    }

    fn timed(&mut self, phase: &str, action: impl FnOnce(&mut Self) -> Result<()>) -> Result<()> {
        let started = Instant::now();
        let start = stamp()?;
        let result = action(self);
        let mut state = self.state.clone();
        let timing = state
            .as_object_mut()
            .ok_or("任务回执格式无效")?
            .entry("timing")
            .or_insert_with(|| json!({}));
        array(timing,"steps")?.push(json!({"phase":phase,"started_at":start,"completed":result.is_ok(),"seconds":secs(started)}));
        self.persist(state)?;
        result
    }

    fn finish(&mut self, started: Instant, clock: &str, code: &str, failed: bool) -> Result<()> {
        let mut state = self.state.clone();
        let status = state["status"].clone();
        let timing = state
            .as_object_mut()
            .ok_or("任务回执格式无效")?
            .entry("timing")
            .or_insert_with(|| json!({}));
        array(timing, "executions")?.push(
            json!({"action":"resume","started_at":clock,"seconds":secs(started),
            "failed":failed,"status":status,"code_sha256":code}),
        );
        let report = approval::execution_report(&state, &stamp()?, &status)?;
        self.persist(state)?;
        if let Some(report) = report {
            let run = self
                .name
                .strip_suffix(".json")
                .ok_or("原草稿任务编号无效")?;
            self.write_sidecar(&format!("{run}.timing.json"), &report)?;
        }
        Ok(())
    }
}

fn array<'a>(value: &'a mut Value, field: &str) -> Result<&'a mut Vec<Value>> {
    value
        .as_object_mut()
        .ok_or("原任务回执格式无效")?
        .entry(field)
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| "原任务记录列表格式无效".into())
}

fn read_state(dir: &Dir, name: &str) -> Result<Vec<u8>> {
    Ok(super::super::read_limited(dir, name, super::super::LIMIT)?)
}

pub(super) fn stamp() -> Result<String> {
    Ok(
        approval::local_time_at(time::OffsetDateTime::now_utc())?.format(
            time::macros::format_description!(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]"
            ),
        )?,
    )
}

fn secs(started: Instant) -> f64 {
    (started.elapsed().as_secs_f64() * 1_000.0).round() / 1_000.0
}

fn code_digest() -> Result<&'static str> {
    static CODE: OnceLock<String> = OnceLock::new();
    if let Some(code) = CODE.get() {
        return Ok(code);
    }
    let mut file = std::fs::File::open(std::env::current_exe()?)?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest)?;
    Ok(CODE.get_or_init(|| format!("{:x}", digest.finalize())))
}

#[cfg(test)]
#[test]
fn mobile_job_saved_and_uncertain_phases_never_schedule_a_second_save() {
    assert_eq!(
        plan(&json!({"status":"filled_verified"})).unwrap(),
        Step::Save
    );
    for phase in ["save_requested", "saved_unverified"] {
        assert_eq!(plan(&json!({"status":phase})).unwrap(), Step::Verify);
        assert_eq!(
            plan(&json!({"status":phase,"verification_attempts":1})).unwrap(),
            Step::Complete
        );
    }
    assert_eq!(
        plan(&json!({"status":"music_use_requested"})).unwrap(),
        Step::Music
    );
    assert_eq!(
        plan(&json!({"status":"content_verified"})).unwrap(),
        Step::Complete
    );
    assert!(plan(&json!({"status":"validated"})).is_err());
}
