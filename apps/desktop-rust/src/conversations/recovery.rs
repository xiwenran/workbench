use super::{index, is_thread_id, public_value};
use crate::{backend::Engine, workspace::write_json};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    io::ErrorKind,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

pub fn resume(
    engine: &Engine,
    id: &str,
    _requested: &Value,
    closing: &AtomicBool,
) -> Result<Value, String> {
    if closing.load(Ordering::Acquire) {
        return Err("工作台正在关闭，未发送恢复请求".into());
    }
    let path = engine.app_data.join("conversation-recovery.json");
    let mut rows = records(&path)?;
    let position = rows
        .iter()
        .position(|row| row["id"] == id && row["stopped"] != true)
        .ok_or("该会话已处理或没有可核对的回合")?;
    let thread_id = rows[position]["threadId"]
        .as_str()
        .filter(|tid| is_thread_id(tid))
        .ok_or("恢复记录缺少有效会话编号")?
        .to_owned();
    let cwd = rows[position]["cwd"]
        .as_str()
        .filter(|path| !path.is_empty())
        .ok_or("恢复记录缺少有效工作目录")?;
    if dunce::canonicalize(cwd).is_err() || !Path::new(cwd).is_dir() {
        return Err("原会话工作目录不可用".into());
    }
    rows[position]["stopped"] = true.into();
    write_json(&path, &json!(rows)).map_err(|error| error.to_string())?;
    Ok(json!({
        "threadId": thread_id,
        "message": "已标记恢复记录为已核对，请打开原会话继续对话。"
    }))
}

pub fn list(engine: &Engine) -> Result<Value, String> {
    let path = engine.app_data.join("conversation-recovery.json");
    let mut records = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(json!([])),
        _ => records(&path)?,
    };
    records.sort_by(|a, b| b["startedAt"].as_str().cmp(&a["startedAt"].as_str()));
    if records.is_empty() {
        return Ok(json!([]));
    }
    list_candidates(engine, &records)
}

pub fn dismiss(engine: &Engine, ids: &Value) -> Result<Value, String> {
    let ids = ids
        .as_array()
        .filter(|ids| (1..=200).contains(&ids.len()))
        .ok_or("请选择有效的会话恢复提醒")?;
    let mut requested = HashSet::new();
    for id in ids {
        let id = id
            .as_str()
            .filter(|id| recovery_id(id))
            .ok_or("请选择有效的会话恢复提醒")?;
        if !requested.insert(id) {
            return Err("请选择有效的会话恢复提醒".into());
        }
    }
    let path = engine.app_data.join("conversation-recovery.json");
    let mut records = records(&path)?;
    let mut dismissed = HashSet::new();
    records.retain(|row| {
        let Some(id) = row["id"].as_str() else {
            return true;
        };
        let can_dismiss = requested.contains(id) && row["stopped"] != true;
        if can_dismiss {
            dismissed.insert(id.to_owned());
        }
        !can_dismiss
    });
    if !dismissed.is_empty() {
        write_json(&path, &json!(records)).map_err(|error| error.to_string())?;
    }
    let confirmed: Vec<&Value> = ids
        .iter()
        .filter(|id| id.as_str().is_some_and(|raw| dismissed.contains(raw)))
        .collect();
    Ok(json!({ "dismissed": confirmed }))
}

pub(crate) fn recovery_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) fn process_exited(pid: u32) -> bool {
    if pid == 0 {
        return true;
    }
    #[cfg(unix)]
    {
        let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if result == 0 {
            return false;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return true;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            ok == 0 || code != STILL_ACTIVE as u32
        }
    }
}

fn records(path: &Path) -> Result<Vec<Value>, String> {
    let records = index::json_array(path, "会话恢复记录")?;
    let mut seen = HashSet::new();
    for row in &records {
        for field in ["id", "epoch", "threadId", "cwd", "startedAt"] {
            if !row[field].as_str().is_some_and(|value| !value.is_empty()) {
                return Err("会话恢复记录格式错误".into());
            }
        }
        let Some(thread_id) = row["threadId"].as_str() else {
            return Err("会话恢复记录格式错误".into());
        };
        let Some(row_id) = row["id"].as_str() else {
            return Err("会话恢复记录格式错误".into());
        };
        if !is_thread_id(thread_id)
            || !seen.insert(row_id)
            || row.get("processId").is_some_and(|value| {
                !value
                    .as_u64()
                    .is_some_and(|pid| (1..=i32::MAX as u64).contains(&pid))
            })
            || row.get("turnId").is_some_and(|value| !value.is_string())
            || ["review", "stopped"]
                .iter()
                .any(|field| row.get(field).is_some_and(|value| !value.is_boolean()))
        {
            return Err("会话恢复记录格式错误".into());
        }
    }
    Ok(records)
}

fn list_candidates(engine: &Engine, records: &[Value]) -> Result<Value, String> {
    let links = index::links(engine)?;
    let mut candidates = Vec::new();
    for row in records {
        let Some(id) = row["threadId"].as_str() else {
            continue;
        };
        if row["stopped"] == true {
            continue;
        }
        let Some(link) = links.get(id) else {
            continue;
        };
        if link["cwd"] != row["cwd"] {
            continue;
        }
        let title = row["cwd"]
            .as_str()
            .and_then(|cwd| Path::new(cwd).file_name())
            .and_then(|name| name.to_str())
            .unwrap_or("会话")
            .to_owned();
        candidates.push(json!({
            "id": row["id"],
            "threadId": id,
            "cwd": row["cwd"],
            "title": public_value(&title.into(), 0),
            "startedAt": row["startedAt"],
            "state": "review",
            "reason": "上次会话已中断，请打开原会话查看进度。",
            "canReview": false,
        }));
    }
    Ok(json!(candidates))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_rejects_missing_required_fields_without_panicking() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let file = root.join("recovery.json");
        fs::write(&file, r#"[{"id":"r1","epoch":"1","threadId":"not-a-uuid","cwd":"/tmp","startedAt":"2026-01-01T00:00:00Z"}]"#).unwrap();
        assert!(records(&file).is_err());

        fs::write(
            &file,
            r#"[{"id":"r1","epoch":"1","threadId":"00000000-0000-4000-8000-000000000001","cwd":"/tmp","startedAt":"2026-01-01T00:00:00Z"}]"#,
        )
        .unwrap();
        assert_eq!(records(&file).unwrap().len(), 1);
    }
}
