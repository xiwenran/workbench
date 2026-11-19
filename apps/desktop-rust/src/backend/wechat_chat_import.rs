use crate::{conversations::is_thread_id, workspace::read_scoped_bytes};
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc};
use std::{collections::HashSet, error::Error, path::Path};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
#[path = "wechat_chat_analysis.rs"]
mod analysis;
#[path = "wechat_chat_handoff.rs"]
mod handoff;
#[path = "wechat_chat_text.rs"]
mod text;
pub(super) use handoff::{configure, scan};

const FILE: &str = "wechat-chat-import.json";
const MAX_STATUS: u64 = 8 * 1024 * 1024;

pub(super) async fn receive_in_background(backend: Arc<super::Backend>) {
    let mut ticks = tokio::time::interval(std::time::Duration::from_millis(2500));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticks.tick().await;
        if backend.closing.load(Ordering::Acquire) {
            return;
        }
        let current = Arc::clone(&backend);
        let result = tokio::task::spawn_blocking(move || {
            let Ok(_scan) = current.wechat_scan.try_lock() else {
                return;
            };
            if current.closing.load(Ordering::Acquire) {
                return;
            }
            let error = handoff::scan_if_enabled(&current.engine.app_data, &current.engine.home)
                .and_then(|_| analysis::advance(&current))
                .err()
                .map(|error| error.to_string());
            if let Ok(mut saved) = current.wechat_scan_error.lock() {
                *saved = error;
            }
        })
        .await;
        if result.is_err() {
            if let Ok(mut saved) = backend.wechat_scan_error.lock() {
                *saved = Some("后台检查微信接收记录时发生错误。".into());
            }
        }
    }
}

pub(super) fn status(
    app_data: &Path,
    home: &Path,
    production: bool,
) -> Result<Value, Box<dyn Error>> {
    let root =
        Dir::open_ambient_dir(app_data, ambient_authority()).map_err(|_| "微信接收记录无法读取")?;
    let Some(bytes) =
        read_scoped_bytes(&root, FILE, MAX_STATUS).map_err(|_| "微信接收记录无法读取")?
    else {
        return Ok(handoff::receiver_status(
            result(None, Vec::new()),
            None,
            home,
            production,
        ));
    };
    let saved: Value = serde_json::from_slice(&bytes).map_err(|_| "微信接收记录格式有误")?;
    Ok(handoff::receiver_status(
        view(&saved)?,
        Some(&saved),
        home,
        production,
    ))
}

fn view(saved: &Value) -> Result<Value, Box<dyn Error>> {
    let enabled = saved["enabled"].as_bool().ok_or("微信接收设置格式有误")?;
    if !saved["activation"].is_string() {
        return Err("微信接收设置格式有误".into());
    }
    let rows = saved["tasks"].as_array().ok_or("微信接收记录格式有误")?;
    let mut seen = HashSet::new();
    let mut tasks = Vec::with_capacity(rows.len());
    for row in rows {
        let id = row["id"]
            .as_str()
            .filter(|id| is_thread_id(id) && seen.insert(id.to_ascii_lowercase()))
            .ok_or("微信接收任务编号无效或重复")?;
        let received_at = row["receivedAt"]
            .as_str()
            .filter(|time| OffsetDateTime::parse(time, &Rfc3339).is_ok())
            .ok_or("微信接收时间格式有误")?;
        let state = match row["state"].as_str() {
            Some("analysing")
                if row["nativeAnalysis"] == true
                    && row["turnId"].as_str().is_some_and(is_thread_id) =>
            {
                "analysing"
            }
            Some("importing" | "submitting" | "analysing") => "uncertain",
            Some("received") if !row["digest"].as_str().is_some_and(text::valid_digest) => {
                "uncertain"
            }
            Some(
                state @ ("received" | "waiting" | "needs_answer" | "replied" | "failed"
                | "uncertain" | "duplicate"),
            ) => state,
            _ => return Err("微信接收任务状态无效".into()),
        };
        let mut task = json!({"id":id,"receivedAt":received_at,"state":state});
        if state == "replied" && row["nativeAnalysis"] == true {
            task["analysisReply"] = true.into();
        }
        if let Some(files) = row["files"].as_u64() {
            task["files"] = files.into();
        }
        if row["preparedImport"].is_object() {
            task["prepared"] = true.into();
        }
        if let Some(thread) = row["threadId"].as_str().filter(|id| is_thread_id(id)) {
            task["threadId"] = thread.into();
        }
        tasks.push(task);
    }
    Ok(result(Some(enabled), tasks))
}

fn result(previously_enabled: Option<bool>, tasks: Vec<Value>) -> Value {
    json!({"supported":cfg!(target_os = "macos"), "enabled":false,
        "canScan":false,
        "previouslyEnabled":previously_enabled,"tasks":tasks})
}

#[test]
fn wechat_import_status_reads_legacy_receipts_without_restarting_or_exposing_private_fields() {
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    assert_eq!(
        status(fixture.path(), fixture.path(), true).unwrap()["tasks"],
        json!([])
    );
    let path = fixture.path().join(FILE);
    let active = "00000000-0000-4000-8000-000000000011";
    let thread = "00000000-0000-4000-8000-000000000012";
    let finished = "00000000-0000-4000-8000-000000000013";
    let stored = json!({"enabled":true,"activation":"opaque",
        "tasks":[{"id":active,"receivedAt":"2026-10-29T02:00:00Z","state":"submitting","threadId":thread,"files":1,
            "identity":"样本身份","participants":["样本参与者"],"error":"样本原始错误"},
            {"id":finished,"receivedAt":"2026-10-29T01:00:00.125Z","state":"replied"}]}).to_string();
    fs::write(&path, &stored).unwrap();
    let value = status(fixture.path(), fixture.path(), true).unwrap();
    assert_eq!(value["enabled"], false);
    assert_eq!(value["previouslyEnabled"], true);
    assert_eq!(
        value["tasks"][0],
        json!({"id":active,"receivedAt":"2026-10-29T02:00:00Z",
        "state":"uncertain","threadId":thread,"files":1})
    );
    assert_eq!(value["tasks"][1]["state"], "replied");
    assert_eq!(fs::read_to_string(&path).unwrap(), stored);
    assert!(!value.to_string().contains("opaque"));
    fs::write(&path, b"{").unwrap();
    assert!(status(fixture.path(), fixture.path(), true).is_err());
}
