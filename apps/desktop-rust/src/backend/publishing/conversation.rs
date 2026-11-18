use super::{feishu::ProjectAnchor, schedule_scan, Backend};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub(in crate::backend) fn bind(backend: &Arc<Backend>, thread: &str) -> Result<(), String> {
    let Some((project, cwd)) =
        crate::conversations::sending::publishing_tool_project(&backend.engine, thread)?
    else {
        return Ok(());
    };
    let anchor = ProjectAnchor::open(backend, &project).map_err(|(_, error)| error)?;
    if anchor.path() != cwd || !anchor.current(backend, &project) {
        return Err("发布会话与当前发布工作区不匹配".into());
    }
    let app = Arc::downgrade(backend);
    backend.engine.server()?.bind_publishing_tool(
        thread,
        Arc::new(move |arguments| {
            let backend = app.upgrade().ok_or("原工作台已关闭")?;
            if !anchor.current(&backend, &project) {
                return Err("原发布工作区已变化，请打开对应会话".into());
            }
            read(&backend, &project, arguments)
        }),
    )
}

pub(crate) fn spec() -> Value {
    json!({"type":"function","name":crate::codex::PUBLISHING_TOOL,
        "description":"在当前发布项目查询飞书排期、现有素材准备清单，或查看已确认的排期任务。只读，不会发布。排期扫描按平台选择。",
        "inputSchema":{"type":"object","additionalProperties":false,
            "properties":{"action":{"type":"string","enum":["scan","preparations","jobs"]},
            "platform":{"type":"string","enum":["xiaohongshu","douyin","all"]}},"required":["action"]}})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    action: Action,
    platform: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Scan,
    Preparations,
    Jobs,
}

fn read(backend: &Backend, project: &str, arguments: &Value) -> Result<Value, String> {
    if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
        return Err("工作台正在关闭".into());
    }
    let input: Input = serde_json::from_value(arguments.clone()).map_err(|_| "发布查询参数无效")?;
    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let result = match input.action {
        Action::Scan => {
            let platforms = match input.platform.as_deref().unwrap_or("all") {
                "xiaohongshu" => vec!["xiaohongshu".to_owned()],
                "douyin" => vec!["douyin".to_owned()],
                "all" => vec!["xiaohongshu".to_owned(), "douyin".to_owned()],
                _ => return Err("请选择小红书或抖音".into()),
            };
            let mut report = schedule_scan::scan_project(backend, project, platforms)?;
            if let Some(fields) = report.as_object_mut() {
                fields.remove("scanId");
            }
            if let Some(rows) = report["rows"].as_array_mut() {
                report_rows(rows);
            }
            cap_rows(&mut report, "rows");
            report
        }
        Action::Preparations if input.platform.is_none() => {
            let mut data = schedule_scan::list_preparation_views(backend, project)?;
            cap_rows(&mut data, "preparations");
            if let Some(plans) = data["preparations"].as_array_mut() {
                for plan in plans {
                    cap_rows(plan, "rows");
                }
            }
            data
        }
        Action::Jobs if input.platform.is_none() => {
            let mut data = schedule_scan::list_scheduled_jobs(backend, project)?;
            cap_rows(&mut data, "jobs");
            data
        }
        _ => return Err("只有飞书排期扫描需要选择平台".into()),
    };
    if backend.closing.load(std::sync::atomic::Ordering::Acquire)
        || !anchor.current(backend, project)
    {
        return Err("发布工作区已变化，请重新查询".into());
    }
    Ok(result)
}

fn report_rows(rows: &mut [Value]) {
    for row in rows {
        if let Some(fields) = row.as_object_mut() {
            fields.remove("scopeHash");
            fields.remove("recordFingerprint");
        }
    }
}

fn cap_rows(value: &mut Value, key: &str) {
    let Some(rows) = value[key].as_array_mut() else {
        return;
    };
    const LIMIT: usize = 30;
    if rows.len() > LIMIT {
        let total = rows.len();
        rows.truncate(LIMIT);
        value[format!("{key}Total")] = json!(total);
    }
}
