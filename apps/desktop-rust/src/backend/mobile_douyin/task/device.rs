use super::{
    check_receipt_identity, child, directory_current, note_mut, note_run, read, Backend, Host,
    Project, Runner,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{ErrorKind, Read, Seek},
    process::{Command, Stdio},
    sync::atomic::Ordering,
    thread,
    time::{Duration, Instant},
};

const ADB_PORT: &str = "5038";
const PROBE_LIMIT: u64 = 64 * 1024;

pub(super) struct Binding {
    pub(super) serial: String,
    pub(super) receipt_sha256: Option<String>,
}

pub(super) fn pin(
    backend: &Backend,
    project_id: &str,
    note_id: &str,
    run: &str,
    runner: &Runner,
) -> Result<Option<Binding>, String> {
    let host = Host::open(&backend.engine.app_data)?;
    let project = Project::open(backend, &host, project_id)?;
    let mut notes = host.project_state(&project)?;
    let note = note_mut(&mut notes, note_id)?;
    if note_run(note)? != run || !note["cleanup"].is_null() {
        return Err("原笔记的手机任务归属已变化".into());
    }
    let path = host.path.join("states");
    let states = child(&host.dir, "states")?.ok_or("本次手机任务记录缺失")?;
    directory_current(&path, &states)?;
    let _lock = super::approval::workflow_lock(&states)?;
    let receipt_name = format!("{run}.json");
    let (prior, receipt_sha256) = match states.symlink_metadata(&receipt_name) {
        Ok(_) => {
            let bytes = super::super::read_limited(&states, &receipt_name, super::super::LIMIT)?;
            let prior: Value = serde_json::from_slice(&bytes).map_err(|_| "原手机回执格式无效")?;
            if !prior.is_object() {
                return Err("原手机回执格式无效".into());
            }
            (prior, Some(format!("{:x}", Sha256::digest(bytes))))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => (Value::Null, None),
        Err(_) => return Err("原手机回执无法读取".into()),
    };
    let launch_name = format!("{run}.launch.json");
    let mut launch = read(&states, &launch_name, Value::Null)?;
    if !prior.is_null() {
        check_receipt_identity(&host, note, &prior)?;
        if matches!(
            prior["status"].as_str(),
            Some("content_verified" | "verified")
        ) {
            return Ok(None);
        }
        if !prior["adb_port"].is_null() && prior["adb_port"] != 5038 {
            return Err("原手机任务连接不属于本工作台的独立端口".into());
        }
    }
    let expected = prior_device(&prior, &launch)?;
    project.current(backend)?;
    let serial = usb_ready(runner, expected, &backend.closing)?;
    project.current(backend)?;
    if prior.is_null() && expected.is_none() {
        launch["device_serial"] = json!(serial);
        host.save(&states, &path, &launch_name, &launch)?;
    }
    Ok(Some(Binding {
        serial,
        receipt_sha256,
    }))
}

fn valid_serial(serial: &str) -> bool {
    !serial.is_empty()
        && serial.len() <= 128
        && !serial.starts_with('-')
        && serial
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn prior_device<'a>(receipt: &'a Value, launch: &'a Value) -> Result<Option<&'a str>, String> {
    let pinned = match launch.get("device_serial") {
        None => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|serial| valid_serial(serial))
                .ok_or("原预检设备记录无效")?,
        ),
    };
    if receipt.is_null() {
        if launch["phase"] != "preflight" {
            return Err("原手机任务状态缺失且无法证明尚未开始，请保留手机现场".into());
        }
        return Ok(pinned);
    }
    let serial = receipt["serial"]
        .as_str()
        .filter(|serial| valid_serial(serial))
        .ok_or("原手机任务缺少有效设备编号")?;
    if pinned.is_some_and(|prior| prior != serial) {
        return Err("原手机记录和预检设备不一致".into());
    }
    Ok(Some(serial))
}

fn select(rows: &str, expected: Option<&str>) -> Result<String, String> {
    let mut devices = rows.lines().filter_map(|line| {
        let mut fields = line.split_whitespace();
        let serial = fields.next()?;
        if !valid_serial(serial)
            || fields.next()? != "device"
            || !fields.any(|field| {
                field
                    .strip_prefix("usb:")
                    .is_some_and(|port| !port.is_empty())
            })
        {
            return None;
        }
        expected
            .is_none_or(|wanted| wanted == serial)
            .then_some(serial)
    });
    match (devices.next(), devices.next()) {
        (Some(serial), None) => Ok(serial.into()),
        _ if expected.is_some() => Err("请重新连接原任务的手机，并确认 USB 调试授权".into()),
        _ => Err("请只连接一台手机，并确认 USB 调试授权".into()),
    }
}

fn supported_size(output: &str) -> bool {
    let mut physical = None;
    let mut override_size = None;
    for line in output.lines().map(str::trim) {
        if let Some(size) = line.strip_prefix("Physical size:") {
            if physical.replace(size.trim()).is_some() {
                return false;
            }
        } else if let Some(size) = line.strip_prefix("Override size:") {
            if override_size.replace(size.trim()).is_some() {
                return false;
            }
        }
    }
    physical.is_some() && override_size.or(physical) == Some("1200x2670")
}

pub(super) fn usb_ready(
    runner: &Runner,
    expected: Option<&str>,
    closing: &std::sync::atomic::AtomicBool,
) -> Result<String, String> {
    let rows = command(runner, &["devices", "-l"], None, closing)?;
    let serial = select(&rows, expected)?;
    let size = command(
        runner,
        &["-s", &serial, "shell", "wm", "size"],
        None,
        closing,
    )?;
    if !supported_size(&size) {
        return Err("当前手机的有效屏幕不是 1200×2670，已停止控制".into());
    }
    Ok(serial)
}

pub(super) fn command(
    runner: &Runner,
    args: &[&str],
    input: Option<File>,
    closing: &std::sync::atomic::AtomicBool,
) -> Result<String, String> {
    if closing.load(Ordering::Acquire) {
        return Err("工作台已关闭，保留手机原任务".into());
    }
    let mut output = tempfile::tempfile_in(&runner.root).map_err(|_| "手机预检输出无法创建")?;
    let mut child = Command::new(&runner.adb)
        .args(["-P", ADB_PORT])
        .args(args)
        .current_dir(&runner.root)
        .env_clear()
        .env("PATH", &runner.path)
        .envs(runner.home.as_ref().map(|home| ("HOME", home)))
        .stdin(input.map_or_else(Stdio::null, Stdio::from))
        .stderr(Stdio::null())
        .stdout(output.try_clone().map_err(|_| "手机预检输出无法开启")?)
        .spawn()
        .map_err(|_| "无法启动 ADB 手机预检")?;
    let deadline = Instant::now() + Duration::from_secs(30);
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success().then_some(()).ok_or("ADB 手机预检失败"),
            Ok(None)
                if Instant::now() < deadline
                    && !closing.load(Ordering::Acquire)
                    && output
                        .metadata()
                        .is_ok_and(|meta| meta.len() <= PROBE_LIMIT) =>
            {
                thread::sleep(Duration::from_millis(25));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break Err("ADB 手机预检超时或已中断");
            }
        }
    };
    result?;
    output.rewind().map_err(|_| "无法读取 ADB 手机预检结果")?;
    let mut text = String::new();
    let length = output
        .take(PROBE_LIMIT + 1)
        .read_to_string(&mut text)
        .map_err(|_| "ADB 手机预检结果格式无效")?;
    if length as u64 > PROBE_LIMIT {
        return Err("ADB 手机预检结果超出大小限制".into());
    }
    Ok(text)
}

#[cfg(test)]
#[test]
fn mobile_douyin_device_keeps_the_original_serial_and_checks_the_effective_size() {
    let rows = "List of devices attached\nsample-1 device usb:1-1 model:one\n192.0.2.1:5555 device product:other\nlocked unauthorized usb:1-2\n";
    assert_eq!(select(rows, None).unwrap(), "sample-1");
    assert!(select(rows, Some("locked")).is_err());
    let multiple = format!("{rows}sample-2 device usb:1-3\n");
    assert!(select(&multiple, None).is_err());
    assert_eq!(select(&multiple, Some("sample-1")).unwrap(), "sample-1");
    assert!(supported_size("Physical size: 1200x2670\n"));
    assert!(!supported_size(
        "Physical size: 1200x2670\nOverride size: 1080x2400\n"
    ));
    assert!(!supported_size("Physical size: 1200x26700\n"));
    assert!(prior_device(&Value::Null, &json!({"phase":"runner_entered"})).is_err());
    assert!(prior_device(
        &json!({"serial":"sample-2"}),
        &json!({"device_serial":"sample-1"})
    )
    .is_err());
    let launch = json!({"phase":"preflight","device_serial":"sample-1"});
    assert_eq!(
        prior_device(&Value::Null, &launch).unwrap(),
        Some("sample-1")
    );
}
