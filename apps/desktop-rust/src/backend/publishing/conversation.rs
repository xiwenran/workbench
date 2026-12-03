use super::{feishu::ProjectAnchor, schedule_scan, yixiaoer, Backend};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

mod approval;
mod import;
pub(in crate::backend) use approval::{handle as handle_approval, route as approval_route, Board};
pub(in crate::backend) use import::{handle as handle_import, route as import_route};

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
    let server = backend.engine.server()?;
    let anchor = Arc::new(anchor);
    let imports = import::Session::new(Arc::downgrade(&server), Arc::clone(&anchor), &project);
    backend.publishing_approvals.imports.clear(thread)?;
    let app = Arc::downgrade(backend);
    let thread_id = thread.to_owned();
    server.bind_publishing_tool(
        thread,
        Arc::new(move |arguments, active| {
            let backend = app.upgrade().ok_or("原工作台已关闭")?;
            let alive = || {
                if !active()
                    || backend.closing.load(std::sync::atomic::Ordering::Acquire)
                    || !anchor.current(&backend, &project)
                {
                    return Err("原发布会话或工作区已变化".into());
                }
                Ok(())
            };
            run(&backend, &thread_id, &project, &imports, arguments, &alive)
        }),
    )
}

pub(crate) fn spec() -> Value {
    json!({"type":"function","name":crate::codex::PUBLISHING_TOOL,
        "description":"查询发布项目、准备资料并在会话内完成确认与建档（无前端确认卡）。新笔记用 accounts 查询账号，importSources 和 importScan 查看已登记素材，productCards 查看指定小红书账号可挂商品。建档时先用 importPreview 生成飞书建档预览并在对话里向本人核对账号、时间、商品卡与摘要；得到本人明确确认后直接调 importConfirm（传 previewId）完成建档，并用 importJob 查询结果。对已有飞书记录，比特图文用 browserPreview 打开预览、预览就绪且到期后用 browserSubmit，其他图文用 previewSchedule；得到本人对话确认后直接调 confirmApproval（传 approvalId）执行。",
        "inputSchema":{"type":"object","additionalProperties":false,
            "properties":{"action":{"type":"string","enum":["scan","preparations","jobs","prepare","download","previewSchedule","browserPreview","browserSubmit","confirmApproval","accounts","importSources","importScan","productCards","importPreview","importConfirm","importJob"]},
            "platform":{"type":"string","enum":["xiaohongshu","douyin","all"]},
            "records":{"type":"array","items":{"type":"object","additionalProperties":false,
                "properties":{"recordId":{"type":"string"},"platform":{"type":"string","enum":["xiaohongshu","douyin"]}},
                "required":["recordId","platform"]}},
            "sourceIds":{"type":"array","items":{"type":"string"},"maxItems":50,"description":"importScan 使用已登记来源编号，省略时扫描排期草稿已选的来源。"},
            "offset":{"type":"integer","minimum":0,"description":"importScan 用于查看后续笔记，沿用原 sourceIds 与上页 nextOffset。"},
            "accountName":{"type":"string","description":"productCards 使用 accounts 返回的准确小红书账号名。"},
            "keyword":{"type":"string"},"cursor":{"type":"string","description":"使用 productCards 返回的 nextPage。"},"productId":{"type":"string"},
            "notes":{"type":"array","minItems":1,"maxItems":500,"description":"importPreview 仅使用本回合 importScan 返回的来源和笔记；仅在本人要求挂商品时传 productCard，普通图文省略。","items":import::note_schema()},
            "previewId":{"type":"string","description":"importPreview 返回的预览编号，用于在本人对话确认后调用 importConfirm 建档。"},
            "approvalId":{"type":"string","description":"previewSchedule / browserPreview / browserSubmit 返回的审批编号，用于在本人对话确认后调用 confirmApproval 执行。"},
            "declaration":{"type":"object","description":"browserPreview 确认时的内容声明对象（可选）。"},
            "review":{"type":"object","description":"browserSubmit 确认时的正式发布确认对象（可选）。"},
            "jobId":{"type":"string"},
            "preparationId":{"type":"string"},"recordId":{"type":"string"}},"required":["action"]}})
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Accounts,
    ImportSources,
    ImportScan {
        source_ids: Option<Vec<String>>,
        #[serde(default)]
        offset: usize,
    },
    ProductCards {
        account_name: String,
        keyword: Option<String>,
        cursor: Option<String>,
        product_id: Option<String>,
    },
    ImportPreview {
        notes: Vec<Value>,
    },
    ImportConfirm {
        preview_id: String,
    },
    ImportJob {
        job_id: String,
    },
    Scan {
        platform: Option<String>,
    },
    Preparations,
    Jobs,
    Prepare {
        records: Value,
    },
    Download {
        preparation_id: String,
    },
    PreviewSchedule {
        preparation_id: String,
        record_id: String,
        platform: Option<String>,
    },
    BrowserPreview {
        preparation_id: String,
        record_id: String,
    },
    BrowserSubmit {
        preparation_id: String,
        record_id: String,
    },
    ConfirmApproval {
        approval_id: String,
        declaration: Option<Value>,
        review: Option<Value>,
    },
}

fn run(
    backend: &Arc<Backend>,
    thread: &str,
    project: &str,
    imports: &import::Session,
    arguments: &Value,
    alive: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    alive()?;
    let input: Action =
        serde_json::from_value(arguments.clone()).map_err(|_| "发布会话操作参数无效")?;
    let result = match input {
        Action::Accounts => {
            let data = yixiaoer::accounts(backend, project).map_err(|(_, message)| message)?;
            import::account_view(&data)
        }
        Action::ImportSources => imports.sources(backend)?,
        Action::ImportScan { source_ids, offset } => {
            imports.scan(backend, source_ids, offset, alive)?
        }
        Action::ProductCards {
            account_name,
            keyword,
            cursor,
            product_id,
        } => {
            let mut fields = serde_json::Map::new();
            fields.insert("accountName".into(), json!(account_name));
            if let Some(keyword) = keyword {
                fields.insert("keyword".into(), json!(keyword));
            }
            if let Some(cursor) = cursor {
                fields.insert("cursor".into(), json!(cursor));
            }
            if let Some(product_id) = product_id {
                fields.insert("productId".into(), json!(product_id));
            }
            yixiaoer::scoped_products(backend, project, fields, alive)?
        }
        Action::ImportPreview { notes } => imports.preview(backend, thread, notes, alive)?,
        Action::ImportConfirm { preview_id } => {
            import::confirm_in_conversation(backend, thread, &preview_id)?
        }
        Action::ImportJob { job_id } => import::job(backend, project, &job_id)?,
        Action::Scan { platform } => {
            let platforms = match platform.as_deref().unwrap_or("all") {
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
        Action::Preparations => {
            let mut data = schedule_scan::list_preparation_views(backend, project)?;
            cap_rows(&mut data, "preparations");
            if let Some(plans) = data["preparations"].as_array_mut() {
                for plan in plans {
                    cap_rows(plan, "rows");
                }
            }
            data
        }
        Action::Jobs => {
            let mut data = schedule_scan::list_scheduled_jobs(backend, project)?;
            cap_rows(&mut data, "jobs");
            data
        }
        Action::Prepare { records } => {
            schedule_scan::conversation_prepare(backend, project, &records, alive)?
        }
        Action::Download { preparation_id } => {
            schedule_scan::conversation_download(backend, project, &preparation_id, alive)?
        }
        Action::PreviewSchedule {
            preparation_id,
            record_id,
            platform,
        } => {
            let scope = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
            let (preview, approval) = schedule_scan::conversation_preview(
                backend,
                project,
                &preparation_id,
                &record_id,
                platform.as_deref().unwrap_or("xiaohongshu"),
                alive,
            )?;
            alive()?;
            let offered = backend.publishing_approvals.offer(
                thread,
                project,
                scope,
                approval::ApprovedInput::Schedule(approval),
                preview.clone(),
            )?;
            json!({"status":"needs_confirmation","approvalId":offered["approvalId"],"preview":preview})
        }
        Action::BrowserPreview {
            preparation_id,
            record_id,
        } => {
            let scope = ProjectAnchor::open(backend, project).map_err(|(_, error)| error)?;
            let (preview, approval) = schedule_scan::browser_preview_offer(
                backend,
                project,
                &preparation_id,
                &record_id,
                alive,
            )?;
            alive()?;
            let offered = backend.publishing_approvals.offer(
                thread,
                project,
                scope,
                approval::ApprovedInput::Browser(approval),
                preview.clone(),
            )?;
            json!({"status":"needs_confirmation","approvalId":offered["approvalId"],"preview":preview})
        }
        Action::BrowserSubmit {
            preparation_id,
            record_id,
        } => {
            let scope = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
            let (preview, approval) = schedule_scan::browser_submit_offer(
                backend,
                project,
                &preparation_id,
                &record_id,
                alive,
            )?;
            alive()?;
            let offered = backend.publishing_approvals.offer(
                thread,
                project,
                scope,
                approval::ApprovedInput::BrowserSubmit(approval),
                preview.clone(),
            )?;
            json!({"status":"needs_confirmation","approvalId":offered["approvalId"],"preview":preview})
        }
        Action::ConfirmApproval {
            approval_id,
            declaration,
            review,
        } => approval::confirm_in_conversation(
            backend,
            thread,
            project,
            &approval_id,
            declaration,
            review,
        )?,
    };
    alive()?;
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
