use super::{read_settings_root, Backend, Ordering};
use serde_json::{json, Value};

pub(super) fn enabled(backend: &Backend) -> Result<(), String> {
    schedule(backend).map(|_| ())
}

pub(super) fn open_now(backend: &Backend) -> Result<(), String> {
    let settings = schedule(backend)?;
    if available(&settings, local_minute()?)? {
        Ok(())
    } else {
        Err("当前不在配置的发布时段".into())
    }
}

fn schedule(backend: &Backend) -> Result<Value, String> {
    if backend.closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let (settings, _) = read_settings_root(&backend.engine.app_data)?;
    let schedule = &settings["integrations"]["zhifa"]["schedule"];
    if schedule["isMasterPublisher"] != true {
        return Err("本机未启用发布主机".into());
    }
    Ok(schedule.clone())
}

fn available(schedule: &Value, minute: u16) -> Result<bool, String> {
    let defaults = json!([{"startTime":"06:00","endTime":"22:00","intervalMinutes":30}]);
    let configured = &schedule["periods"];
    let periods = if configured.is_null() {
        &defaults
    } else {
        configured
    };
    let periods = periods.as_array().ok_or("发布时段格式无效")?;
    let windows = periods
        .iter()
        .map(|period| {
            let start = clock_minutes(&period["startTime"])?;
            let end = clock_minutes(&period["endTime"])?;
            if start > end {
                return Err("发布时段的起止时间无效".into());
            }
            Ok((start, end))
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(windows
        .iter()
        .any(|&(start, end)| (start..=end).contains(&minute)))
}

fn clock_minutes(value: &Value) -> Result<u16, String> {
    let raw = value.as_str().ok_or("发布时段格式无效")?;
    let (hours, minutes) = raw.split_once(':').ok_or("发布时段格式无效")?;
    let hours = hours
        .parse::<u16>()
        .ok()
        .filter(|value| *value < 24)
        .ok_or("发布时段格式无效")?;
    let minutes = minutes
        .parse::<u16>()
        .ok()
        .filter(|value| *value < 60)
        .ok_or("发布时段格式无效")?;
    Ok(hours * 60 + minutes)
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
fn scheduled_queue_preserves_configured_windows_and_default() {
    assert_eq!(available(&json!({}), 6 * 60), Ok(true));
    assert_eq!(available(&json!({}), 22 * 60 + 1), Ok(false));
    let custom = json!({"periods":[{"startTime":"08:00","endTime":"09:00"},{"startTime":"14:30","endTime":"16:00"}]});
    assert_eq!(available(&custom, 14 * 60 + 30), Ok(true));
    assert_eq!(available(&custom, 9 * 60 + 1), Ok(false));
    assert_eq!(available(&json!({"periods":[]}), 12 * 60), Ok(false));
    assert!(available(&json!({"periods":"invalid"}), 12 * 60).is_err());
}
