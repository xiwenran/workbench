use super::{Backend, Ordering};
use crate::backend::publishing::feishu::read_settings_root;
use crate::workspace::PublishingSchedule;

pub(super) fn active(backend: &Backend) -> Result<bool, String> {
    if crate::backend::publishing::require_master_publisher_host().is_err() {
        return Ok(false);
    }
    Ok(configured(backend)?.is_master_publisher)
}

pub(super) fn enabled(backend: &Backend) -> Result<(), String> {
    if active(backend)? {
        Ok(())
    } else {
        Err("本机未启用发布主机".into())
    }
}

pub(super) fn open_now(backend: &Backend) -> Result<(), String> {
    if window(backend)?.0 {
        Ok(())
    } else {
        Err("当前不在配置的发布时段".into())
    }
}

pub(super) fn window(backend: &Backend) -> Result<(bool, bool), String> {
    let schedule = configured(backend)?;
    if !schedule.is_master_publisher {
        return Ok((false, false));
    }
    Ok(schedule.dispatch_window(local_minute()?))
}

fn configured(backend: &Backend) -> Result<PublishingSchedule, String> {
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let (settings, _) = read_settings_root(&backend.engine.app_data)?;
    PublishingSchedule::from_stored(&settings["integrations"]["zhifa"]["schedule"])
}

pub(super) fn next_check(schedule: &serde_json::Value, now_ms: i64) -> Option<String> {
    let schedule = PublishingSchedule::from_stored(schedule).ok()?;
    let minute = local_minute().ok()?;
    let ahead = (1..=1440).find(|offset| schedule.dispatch_window((minute + offset) % 1440).1)?;
    let unix = (now_ms.div_euclid(60_000) + i64::from(ahead)) * 60;
    time::OffsetDateTime::from_unix_timestamp(unix).ok()?
        .format(&time::format_description::well_known::Rfc3339).ok()
}

#[cfg(unix)]
fn local_minute() -> Result<u16, String> {
    let mut raw = std::mem::MaybeUninit::<libc::tm>::uninit();
    let now = time::OffsetDateTime::now_utc().unix_timestamp() as libc::time_t;
    if unsafe { libc::localtime_r(&now, raw.as_mut_ptr()) }.is_null() {
        return Err("无法读取本机发布时间".into());
    }
    let clock = unsafe { raw.assume_init() };
    Ok((clock.tm_hour * 60 + clock.tm_min) as u16)
}

#[cfg(windows)]
fn local_minute() -> Result<u16, String> {
    use windows_sys::Win32::{Foundation::SYSTEMTIME, System::SystemInformation::GetLocalTime};
    let mut clock = std::mem::MaybeUninit::<SYSTEMTIME>::uninit();
    unsafe { GetLocalTime(clock.as_mut_ptr()) };
    let clock = unsafe { clock.assume_init() };
    Ok(clock.wHour * 60 + clock.wMinute)
}

#[cfg(test)]
#[test]
fn scheduled_queue_preserves_configured_windows_and_scan_intervals() {
    use serde_json::json;
    let read = |settings| PublishingSchedule::from_stored(&settings).unwrap();
    assert_eq!(read(json!({})).dispatch_window(6 * 60), (true, true));
    assert_eq!(read(json!({})).dispatch_window(22 * 60 + 1), (false, false));
    let custom = read(json!({"periods":[
        {"startTime":"08:00","endTime":"09:00","intervalMinutes":15},
        {"startTime":"14:30","endTime":"16:00","intervalMinutes":30}
    ]}));
    assert_eq!(custom.dispatch_window(14 * 60 + 30), (true, true));
    assert_eq!(custom.dispatch_window(14 * 60 + 31), (true, false));
    assert_eq!(custom.dispatch_window(9 * 60 + 1), (false, false));
    assert_eq!(
        read(json!({"periods":[]})).dispatch_window(12 * 60),
        (false, false)
    );
    assert!(PublishingSchedule::from_stored(&json!({"periods":"invalid"})).is_err());
}
