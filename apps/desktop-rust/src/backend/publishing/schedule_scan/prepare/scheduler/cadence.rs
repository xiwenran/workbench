use super::{lock, optional_json, save, Dir, Path};
use icu_normalizer::ComposingNormalizer;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const FILE: &str = "publishing-account-cadence.json";
const LOCK: &str = ".publishing-account-cadence.lock";
const WINDOW_MS: i64 = 10 * 60_000;
const DELAY_MS: i64 = 30 * 60_000;

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    submissions: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    in_flight_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workbench_reservation_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delayed_until: Option<i64>,
}

pub(super) enum Decision {
    Wait(i64),
    Reserved(Reservation),
}

pub(super) struct Reservation {
    key: String,
    reserved_at: i64,
}

pub(super) fn reserve(
    app_data: &Path,
    dir: &Dir,
    account: &str,
    now: i64,
) -> Result<Decision, String> {
    let name = ComposingNormalizer::new_nfc().normalize(account);
    let name = name.trim();
    if name.is_empty() {
        return Err("自动排期缺少原账号".into());
    }
    let key = format!("{:x}", Sha256::digest(name.as_bytes()));
    let _lease = lock(dir, LOCK)?;
    let mut all = load(dir)?;
    let entry = all.entry(key.clone()).or_default();
    if let Some(until) = entry.delayed_until.filter(|until| *until > now) {
        return Ok(Decision::Wait(until));
    }
    entry.delayed_until = None;
    // The previous process may have exited immediately after sending.
    if let Some(in_flight) = entry.in_flight_at {
        if entry.workbench_reservation_at != Some(in_flight) {
            return Ok(Decision::Wait(now + super::FOLLOWUP_MS));
        }
        entry.submissions.push(now);
    }
    entry.in_flight_at = None;
    entry.workbench_reservation_at = None;
    entry
        .submissions
        .retain(|at| now.saturating_sub(*at) < WINDOW_MS);
    if entry.submissions.len() >= 2 {
        let until = now + DELAY_MS;
        entry.delayed_until = Some(until);
        save(app_data, dir, FILE, &all)?;
        return Ok(Decision::Wait(until));
    }
    entry.in_flight_at = Some(now);
    entry.workbench_reservation_at = Some(now);
    save(app_data, dir, FILE, &all)?;
    Ok(Decision::Reserved(Reservation {
        key,
        reserved_at: now,
    }))
}

impl Reservation {
    pub(super) fn current(&self, dir: &Dir) -> Result<(), String> {
        if !load(dir)?
            .get(&self.key)
            .is_some_and(|entry| self.owns(entry))
        {
            return Err("原账号的发布节奏记录已变化".into());
        }
        Ok(())
    }

    fn owns(&self, entry: &Account) -> bool {
        entry.in_flight_at == Some(self.reserved_at)
            && entry.workbench_reservation_at == Some(self.reserved_at)
    }

    pub(super) fn finish(
        self,
        app_data: &Path,
        dir: &Dir,
        may_have_sent: bool,
        now: i64,
    ) -> Result<(), String> {
        let _lease = lock(dir, LOCK)?;
        let mut all = load(dir)?;
        let entry = all
            .get_mut(&self.key)
            .filter(|entry| self.owns(entry))
            .ok_or("原账号的发布节奏记录已变化")?;
        entry.in_flight_at = None;
        entry.workbench_reservation_at = None;
        if may_have_sent {
            entry.submissions.push(now);
        }
        save(app_data, dir, FILE, &all)
    }
}

fn load(dir: &Dir) -> Result<BTreeMap<String, Account>, String> {
    let Some(value) = optional_json(Some(dir), FILE)? else {
        return Ok(BTreeMap::new());
    };
    let all: BTreeMap<String, Account> =
        serde_json::from_value(value).map_err(|_| "原账号发布计数不可读取")?;
    if all.keys().any(|key| !super::super::hex_digest(key)) {
        return Err("原账号发布计数身份无效".into());
    }
    Ok(all)
}

#[cfg(test)]
#[test]
fn timed_publishing_reuses_the_legacy_account_limit_across_restart() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let dir = Dir::open_ambient_dir(&path, cap_std::ambient_authority()).unwrap();
    let now = 1_780_000_000_000;
    let Decision::Reserved(first) = reserve(&path, &dir, " Cafe\u{301} ", now).unwrap() else {
        panic!("first submission must be allowed");
    };
    first.finish(&path, &dir, true, now).unwrap();
    let Decision::Reserved(_interrupted) = reserve(&path, &dir, "Café", now + 1).unwrap() else {
        panic!("second submission must be allowed");
    };
    let reopened = Dir::open_ambient_dir(&path, cap_std::ambient_authority()).unwrap();
    let Decision::Wait(until) = reserve(&path, &reopened, "Café", now + 2).unwrap() else {
        panic!("recovered unresolved submission must count");
    };
    assert_eq!(until, now + 2 + DELAY_MS);
    assert!(matches!(
        reserve(&path, &reopened, "Café", until).unwrap(),
        Decision::Reserved(_)
    ));
}
