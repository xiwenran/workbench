use super::{get, next_request, post, set_markup, thread_id, transcript::escape};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Map, Value};
use std::{cell::RefCell, fmt::Write};

const PAGE: u32 = 49;
const REMOTE_PLATFORMS: [(&str, &str); 2] = [("xiaohongshu", "小红书"), ("douyin", "抖音")];
const REMOTE_STATUSES: [&str; 4] = ["", "待发布", "发布失败", "已发布"];

#[derive(Default)]
struct Page {
    project: Option<String>,
    project_path: Option<String>,
    bitbrowser_publishing: bool,
    opened: bool,
    pending: Option<u32>,
    data: Option<Value>,
    error: String,
    panel: u8,
    activity: bool,
    feishu: RemoteRecords,
    yixiaoer: Accounts,
    scan: ScheduleScan,
    preparations: Preparations,
}

#[derive(Default)]
struct Preparations {
    pending: Option<(u32, bool)>,
    rows: Vec<Value>,
    error: String,
    notice: String,
    retry: Option<(String, String)>,
    receipt_pending: Option<(u32, String, String, bool)>,
    receipt: Option<Value>,
}

#[derive(Default)]
struct ScheduleScan {
    request: Option<(u32, bool)>,
    platform: u32,
    result: Option<Value>,
    error: String,
}

#[derive(Default)]
struct Accounts {
    pending: Option<u32>,
    page: Option<Value>,
    error: String,
    notice: String,
    authorization: Option<AuthorizationEdit>,
}

struct AuthorizationEdit {
    request: Option<u32>,
    platform: String,
    choices: Vec<Value>,
}

#[derive(Default)]
struct RemoteRecords {
    platform: usize,
    status: usize,
    pending: Option<(u32, bool)>,
    records: Vec<Value>,
    next_cursor: Option<String>,
    loaded: bool,
    error: String,
}

thread_local! {
    static STATE: RefCell<Page> = RefCell::new(Page { panel: 2, ..Page::default() });
}

pub(super) fn workspace(value: &Value) {
    let project = &value["businessWorkspaces"]["publishing"];
    let id = project["id"]
        .as_str()
        .filter(|id| thread_id(id) && project["status"] != "missing");
    let path = id.and_then(|_| project["path"].as_str());
    let refresh = STATE.with(|state| {
        let mut page = state.borrow_mut();
        page.bitbrowser_publishing = value["bitbrowserPublishing"].as_bool().unwrap_or(true);
        if page.project.as_deref() == id && page.project_path.as_deref() == path {
            return false;
        }
        page.project = id.map(str::to_owned);
        page.project_path = path.map(str::to_owned);
        page.pending = None;
        page.data = None;
        page.error.clear();
        page.feishu = RemoteRecords::default();
        page.yixiaoer = Accounts::default();
        page.scan = ScheduleScan::default();
        page.preparations = Preparations::default();
        page.opened
    });
    if refresh {
        reload_publishing();
        load_schedule_scan();
        load_preparations();
    }
}

#[no_mangle]
pub extern "C" fn open_publishing() {
    STATE.with(|state| state.borrow_mut().opened = true);
    reload_publishing();
    load_schedule_scan();
    load_preparations();
}

fn load_preparations() {
    let outgoing = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.preparations.pending.is_some() {
            return None;
        }
        let path = format!(
            "/api/publishing/projects/{}/preparations",
            page.project.as_ref()?
        );
        let request = next_request();
        page.preparations.pending = Some((request, false));
        Some((path, request))
    });
    if let Some((path, request)) = outgoing {
        unsafe { get(path.as_ptr(), path.len(), request) };
    }
}

#[no_mangle]
pub unsafe extern "C" fn update_publishing_preparations(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let outgoing = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.panel != 2
            || page.activity
            || page.preparations.pending.is_some()
            || page.preparations.receipt_pending.is_some()
        {
            return None;
        }
        let project = page.project.clone()?;
        let action = input["action"].as_str()?;
        if matches!(action, "verifyReceipt" | "syncReceipt") {
            let id = input["id"].as_str()?;
            let record = input["recordId"].as_str()?;
            let sync = action == "syncReceipt";
            let preparations = &mut page.preparations;
            if !preparations.rows.iter().any(|plan| {
                plan["id"] == id
                    && plan["phase"] == "materials_ready"
                    && rows(&plan["rows"]).iter().any(|row| {
                        row["recordId"] == record
                            && row["platform"] == "xiaohongshu"
                            && row["channel"] == "比特浏览器"
                    })
            }) || (sync
                && !preparations.receipt.as_ref().is_some_and(|receipt| {
                    receipt["id"] == id
                        && receipt["recordId"] == record
                        && receipt["recorded"] == true
                        && receipt["status"] == "published"
                        && receipt["synced"] != true
                }))
            {
                return None;
            }
            let request = next_request();
            preparations.receipt_pending = Some((request, id.into(), record.into(), sync));
            preparations.error.clear();
            preparations.notice.clear();
            page.render();
            let route = if sync {
                "/api/publishing/preparations/sync"
            } else {
                "/api/publishing/preparations/reconcile"
            };
            let body = json!({"projectId":project,"id":id,"recordId":record,
                "platform":"xiaohongshu","confirmed":sync});
            return Some((route, body.to_string(), request));
        }
        let (url, body) = match action {
            "cancel" | "materials" => {
                let id = input["id"].as_str()?;
                let materials = input["action"] == "materials";
                if !page.preparations.rows.iter().any(|plan| {
                    plan["id"] == id
                        && (plan["phase"] == "awaiting_materials"
                            || (!materials
                                && matches!(
                                    plan["phase"].as_str(),
                                    Some("materials_ready" | "materials_need_check")
                                )))
                }) {
                    return None;
                }
                (
                    if materials {
                        "/api/publishing/preparations/materials"
                    } else {
                        "/api/publishing/preparations/cancel"
                    },
                    json!({"projectId":project,"id":id}),
                )
            }
            "create" => {
                let current = page.scan.result.as_ref()?;
                let scan_id = input["scanId"].as_str()?;
                if current["scanId"] != scan_id {
                    return None;
                }
                let rows = input["records"].as_array()?;
                if rows.is_empty() {
                    page.preparations.error = "请先选择需要准备的排期记录。".into();
                    page.render();
                    return None;
                }
                let key = json!([scan_id, rows]).to_string();
                let previous = page
                    .preparations
                    .retry
                    .as_ref()
                    .filter(|(signature, _)| signature == &key)
                    .map(|(_, id)| id.clone());
                let request_id = previous.or_else(|| {
                    input["requestId"]
                        .as_str()
                        .filter(|id| thread_id(id))
                        .map(str::to_owned)
                })?;
                page.preparations.retry = Some((key, request_id.clone()));
                (
                    "/api/publishing/preparations",
                    json!({"projectId":project,
                    "scanId":scan_id,"requestId":request_id,"records":rows}),
                )
            }
            _ => return None,
        };
        let request = next_request();
        page.preparations.pending = Some((request, true));
        page.preparations.error.clear();
        page.preparations.notice.clear();
        page.render();
        Some((url, body.to_string(), request))
    });
    if let Some((url, body, request)) = outgoing {
        post(url.as_ptr(), url.len(), body.as_ptr(), body.len(), request);
    }
}

fn load_schedule_scan() {
    let outgoing = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.scan.request.is_some() {
            return None;
        }
        let path = format!(
            "/api/publishing/projects/{}/schedule-scan",
            page.project.as_ref()?
        );
        let request = next_request();
        page.scan.request = Some((request, false));
        Some((path, request))
    });
    if let Some((path, request)) = outgoing {
        unsafe { get(path.as_ptr(), path.len(), request) };
    }
}

#[no_mangle]
pub extern "C" fn scan_publishing_schedule(platform: u32) {
    let platforms = match platform {
        0 => json!(["xiaohongshu"]),
        1 => json!(["douyin"]),
        2 => json!(["xiaohongshu", "douyin"]),
        _ => return,
    };
    let outgoing = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.panel != 2 || page.activity || page.scan.request.is_some() {
            return None;
        }
        let body = json!({"projectId":page.project.as_ref()?,"platforms":platforms}).to_string();
        let request = next_request();
        page.scan.request = Some((request, true));
        page.scan.platform = platform;
        page.scan.result = None;
        page.scan.error.clear();
        page.render();
        Some((body, request))
    });
    if let Some((body, request)) = outgoing {
        let url = "/api/publishing/schedule/scan";
        unsafe { post(url.as_ptr(), url.len(), body.as_ptr(), body.len(), request) };
    }
}

#[no_mangle]
pub extern "C" fn reload_publishing() {
    let outgoing = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.pending.is_some() {
            return None;
        }
        page.error.clear();
        let outgoing = page.project.as_ref().map(|id| {
            (
                format!("/api/publishing/projects/{id}/overview"),
                next_request(),
            )
        });
        page.pending = outgoing.as_ref().map(|(_, request)| *request);
        page.render();
        outgoing
    });
    if let Some((path, request)) = outgoing {
        unsafe { get(path.as_ptr(), path.len(), request) };
    }
}

#[no_mangle]
pub extern "C" fn select_publishing_panel(panel: u32) {
    STATE.with(|state| {
        let mut page = state.borrow_mut();
        match panel {
            0..=3 | 6 | 7 => page.panel = panel as u8,
            4 | 5 => {
                page.panel = 2;
                page.activity = panel == 5;
            }
            _ => return,
        }
        page.render();
    });
}

#[no_mangle]
pub extern "C" fn load_feishu_publishing(platform: usize, status: usize, append: bool) {
    let outgoing = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.feishu.pending.is_some() || page.panel != 6 { return None; }
        let project = page.project.as_ref()?;
        let platform_key = REMOTE_PLATFORMS.get(platform)?.0;
        let status_text = REMOTE_STATUSES.get(status)?;
        let append = append && page.feishu.platform == platform && page.feishu.status == status;
        let cursor = if append { page.feishu.next_cursor.as_deref()? } else { "" };
        let path = format!("/api/zhifa/records?projectId={project}&platform={platform_key}&limit=80&cursor={}&status={}",
            utf8_percent_encode(cursor, NON_ALPHANUMERIC), utf8_percent_encode(status_text, NON_ALPHANUMERIC));
        if !append {
            page.feishu.records.clear();
            page.feishu.next_cursor = None;
            page.feishu.loaded = false;
        }
        page.feishu.error.clear();
        page.feishu.platform = platform;
        page.feishu.status = status;
        let request = next_request();
        page.feishu.pending = Some((request, append));
        page.render();
        Some((path, request))
    });
    if let Some((path, request)) = outgoing {
        unsafe { get(path.as_ptr(), path.len(), request) };
    }
}

#[no_mangle]
pub extern "C" fn invalidate_feishu_publishing() {
    STATE.with(|state| {
        let mut page = state.borrow_mut();
        let (platform, status) = (page.feishu.platform, page.feishu.status);
        page.feishu = RemoteRecords {
            platform,
            status,
            ..RemoteRecords::default()
        };
        page.scan = ScheduleScan {
            platform: page.scan.platform,
            ..ScheduleScan::default()
        };
        page.render();
    });
}

#[no_mangle]
pub extern "C" fn load_yixiaoer_accounts() {
    let request = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.panel != 7 || page.yixiaoer.pending.is_some() || page.yixiaoer.saving() {
            return None;
        }
        let path = format!("/api/zhifa/accounts?projectId={}", page.project.as_ref()?);
        let request = next_request();
        page.yixiaoer.pending = Some(request);
        page.yixiaoer.page = None;
        page.yixiaoer.error.clear();
        page.yixiaoer.notice.clear();
        page.render();
        Some((path, request))
    });
    if let Some((path, request)) = request {
        unsafe { get(path.as_ptr(), path.len(), request) };
    }
}

#[no_mangle]
pub extern "C" fn invalidate_yixiaoer_accounts() {
    STATE.with(|state| {
        let mut page = state.borrow_mut();
        page.yixiaoer = Accounts::default();
        page.scan = ScheduleScan {
            platform: page.scan.platform,
            ..ScheduleScan::default()
        };
        page.render();
    });
}

impl Accounts {
    fn saving(&self) -> bool {
        self.authorization
            .as_ref()
            .is_some_and(|edit| edit.request.is_some())
    }
}

#[no_mangle]
pub unsafe extern "C" fn authorize_yixiaoer_accounts(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(platform) = input["platform"]
        .as_str()
        .filter(|platform| REMOTE_PLATFORMS.iter().any(|(key, _)| key == platform))
    else {
        return;
    };
    let Some(choices) = input["choices"].as_array() else {
        return;
    };
    let outgoing = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.panel != 7 || page.yixiaoer.saving() || page.yixiaoer.pending.is_some() {
            return None;
        }
        let project = page.project.clone()?;
        let revision = page
            .yixiaoer
            .page
            .as_ref()
            .and_then(|data| data["authorizationRevision"].as_str())
            .map(str::to_owned);
        let mut expected = Map::new();
        let mut names = Vec::new();
        let mut valid = true;
        for choice in choices {
            let Some(name) = choice["name"].as_str() else {
                valid = false;
                break;
            };
            let Some(account) = choice["id"].as_str().filter(|id| !id.is_empty()) else {
                valid = false;
                break;
            };
            expected.insert(name.to_owned(), json!(account));
            names.push(name);
        }
        page.yixiaoer.authorization = Some(AuthorizationEdit {
            request: None,
            platform: platform.into(),
            choices: choices.to_vec(),
        });
        page.yixiaoer.notice.clear();
        page.yixiaoer.error.clear();
        let outgoing = if let Some(revision) = revision.filter(|_| valid) {
            let request = next_request();
            if let Some(edit) = page.yixiaoer.authorization.as_mut() {
                edit.request = Some(request);
            }
            Some((
                request,
                json!({"projectId":project,"platform":platform,"accountNames":names,
                "expectedRevision":revision,"expectedAccounts":expected})
                .to_string(),
            ))
        } else {
            page.yixiaoer.error = if valid {
                "请先刷新账号清单后保存。".into()
            } else {
                "有账号暂时无法核对。请刷新账号清单，或取消勾选需要移除的授权。".into()
            };
            None
        };
        page.render();
        outgoing
    });
    if let Some((request, body)) = outgoing {
        let route = "/api/zhifa/accounts/authorize";
        post(
            route.as_ptr(),
            route.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    }
}

pub(super) fn receive(request: u32, status: u32, value: Option<&Value>) -> bool {
    STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page
            .preparations
            .receipt_pending
            .as_ref()
            .is_some_and(|pending| pending.0 == request)
        {
            let (_, id, record, sync) = page.preparations.receipt_pending.take().unwrap();
            if let Some(result) = value.filter(|data| {
                status == 200
                    && data["projectId"].as_str() == page.project.as_deref()
                    && data["id"] == id
                    && data["recordId"] == record
                    && data["platform"] == "xiaohongshu"
                    && (!sync || data["synced"] == true)
            }) {
                let status = match result["status"].as_str() {
                    Some("published") if sync => "飞书已读回原记录的发布状态。",
                    Some("published") => "创作者中心已确认原作品发布。",
                    Some("pending") => "平台已受理，创作者中心尚未确认发布。",
                    Some("failed") => "本次发布尝试已确认失败。",
                    _ if result["attemptId"].is_null() => "该记录尚无发布尝试。",
                    _ => "原发布结果待核对。",
                };
                page.preparations.notice = status.into();
                page.preparations.receipt = Some(result.clone());
            } else {
                page.preparations.error = value
                    .and_then(|data| data["error"].as_str())
                    .unwrap_or("原发布结果未能核对，请重试。")
                    .into();
            }
            page.render();
            return true;
        }
        if page
            .preparations
            .pending
            .is_some_and(|(expected, _)| expected == request)
        {
            let mutation = page
                .preparations
                .pending
                .take()
                .is_some_and(|(_, mutation)| mutation);
            if let Some(data) = value.filter(|_| status == 200) {
                if mutation {
                    if let Some(id) = data["id"].as_str().filter(|id| thread_id(id)) {
                        if let Some(index) = page
                            .preparations
                            .rows
                            .iter()
                            .position(|plan| plan["id"] == id)
                        {
                            page.preparations.rows[index] = data.clone();
                        } else {
                            page.preparations.rows.insert(0, data.clone());
                        }
                        page.preparations.retry = None;
                        page.preparations.notice = if data["phase"] == "cancelled" {
                            "准备任务已取消。".into()
                        } else if data["phase"] == "materials_ready" {
                            "素材已保存并核对。".into()
                        } else {
                            "已加入准备清单。".into()
                        };
                    } else {
                        page.preparations.error = "准备清单未收到有效回执，请刷新核对。".into();
                    }
                } else if data["projectId"].as_str() == page.project.as_deref() {
                    page.preparations.rows = rows(&data["preparations"]).to_vec();
                }
            } else {
                page.preparations.error = value
                    .and_then(|data| data["error"].as_str())
                    .unwrap_or("准备清单操作未完成，请刷新核对。")
                    .into();
            }
            page.render();
            return true;
        }
        if page
            .scan
            .request
            .is_some_and(|(expected, _)| expected == request)
        {
            let scanning = page.scan.request.take().is_some_and(|(_, scan)| scan);
            if let Some(data) = value.filter(|data| {
                status == 200
                    && data["projectId"].as_str() == page.project.as_deref()
                    && data["rows"].is_array()
            }) {
                page.scan.result = Some(data.clone());
            } else if status == 200 && !scanning && value.is_some_and(Value::is_null) {
                page.scan.result = None;
            } else if scanning {
                page.scan.error = value
                    .and_then(|reply| reply["error"].as_str())
                    .unwrap_or("排期扫描未完成")
                    .into();
            }
            page.render();
            return true;
        }
        if page
            .yixiaoer
            .authorization
            .as_ref()
            .is_some_and(|edit| edit.request == Some(request))
        {
            if let Some(reply) = value.filter(|reply| {
                status == 200
                    && reply["authorizationRevision"].is_string()
                    && reply["xiaohongshu"].is_array()
                    && reply["douyin"].is_array()
            }) {
                if let Some(data) = page.yixiaoer.page.as_mut() {
                    data["authorization"] =
                        json!({"xiaohongshu":reply["xiaohongshu"],"douyin":reply["douyin"]});
                    data["authorizationRevision"] = reply["authorizationRevision"].clone();
                    data["authorizationBindings"] = reply["authorizationBindings"].clone();
                }
                page.yixiaoer.authorization = None;
                page.yixiaoer.notice = "账号授权已保存。".into();
                page.scan = ScheduleScan {
                    platform: page.scan.platform,
                    ..ScheduleScan::default()
                };
            } else {
                if let Some(edit) = page.yixiaoer.authorization.as_mut() {
                    edit.request = None;
                }
                page.yixiaoer.error = value
                    .and_then(|reply| reply["error"].as_str())
                    .unwrap_or("账号授权保存未确认，请重新读取。")
                    .into();
            }
            page.render();
            return true;
        }
        if page.yixiaoer.pending == Some(request) {
            page.yixiaoer.pending = None;
            if let Some(data) = value.filter(|data| status == 200 && data["accounts"].is_array()) {
                page.yixiaoer.page = Some(data.clone());
            } else {
                page.yixiaoer.error = value
                    .and_then(|reply| reply["error"].as_str())
                    .unwrap_or("蚁小二账号查询未完成。")
                    .into();
            }
            page.render();
            return true;
        }
        if page
            .feishu
            .pending
            .is_some_and(|(expected, _)| expected == request)
        {
            let append = page.feishu.pending.take().is_some_and(|(_, append)| append);
            if let Some(page_data) =
                value.filter(|data| status == 200 && data["records"].is_array())
            {
                if !append {
                    page.feishu.records.clear();
                }
                for record in rows(&page_data["records"]) {
                    let Some(id) = record["recordId"].as_str() else {
                        continue;
                    };
                    if let Some(index) = page
                        .feishu
                        .records
                        .iter()
                        .position(|row| row["recordId"] == id)
                    {
                        page.feishu.records[index] = record.clone();
                    } else {
                        page.feishu.records.push(record.clone());
                    }
                }
                page.feishu.next_cursor = page_data["nextCursor"].as_str().map(str::to_owned);
                page.feishu.loaded = true;
            } else {
                page.feishu.error = value
                    .and_then(|reply| reply["error"].as_str())
                    .unwrap_or("飞书记录读取失败，请重试。")
                    .into();
            }
            page.render();
            return true;
        }
        if page.pending != Some(request) {
            return false;
        }
        page.pending = None;
        if let Some(data) = value.filter(|data| {
            status == 200
                && data["projectId"].as_str() == page.project.as_deref()
                && data["tasks"].is_array()
                && data["accounts"].is_array()
        }) {
            page.data = Some(data.clone());
        } else {
            page.error = value
                .and_then(|data| data["error"].as_str())
                .unwrap_or("无法读取发布记录，请刷新。")
                .to_owned();
        }
        page.render();
        true
    })
}

impl Page {
    fn render(&self) {
        let html = self.markup();
        unsafe { set_markup(PAGE, html.as_ptr(), html.len()) };
    }

    fn markup(&self) -> String {
        let status_text = if self.pending.is_some() {
            "正在读取…"
        } else if let Some(data) = &self.data {
            match data["schedulerState"].as_str() {
                Some("running") => "调度运行中",
                Some("disabled") => "本机未启用发布主机",
                Some("unknown") => "状态待确认",
                _ if data["schedulerRunning"] == true => "调度运行中",
                _ => "本应用未启动调度",
            }
        } else if self.project.is_none() {
            "发布工作区未登记"
        } else {
            "尚未读取"
        };
        let panel_title = match self.panel {
            0 => "运行概况",
            1 => "当前任务",
            2 => "排期与动态",
            6 => "飞书记录",
            7 => "发布账号",
            _ => "排期窗口",
        };
        let is_running = self.data.as_ref().is_some_and(|data| {
            data["schedulerState"].as_str() == Some("running") || data["schedulerRunning"] == true
        });
        let queued_count = self.data.as_ref().map_or(0usize, |data| {
            match data["scheduledJobs"].as_array() {
                Some(jobs) => jobs.iter().filter(|job| job["phase"] == "queued").count(),
                None => rows(&data["tasks"]).iter().filter(|row| row["status"] == "queued").count(),
            }
        });
        let active_count = self.data.as_ref().map_or(0usize, |data| {
            rows(&data["tasks"]).iter().filter(|row| {
                matches!(row["status"].as_str(), Some("preparing" | "submitting" | "unknown"))
            }).count()
        });
        let state_short = if self.pending.is_some() {
            "读取中"
        } else if is_running {
            "运行中"
        } else {
            "已停止"
        };
        let state_class = if is_running { "is-running" } else { "is-stopped" };
        let next_check = self.data.as_ref()
            .and_then(|data| data["nextCheckAt"].as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("—");
        let busy = self.pending.is_some();
        let start_disabled = if busy || is_running { " disabled" } else { "" };
        let stop_disabled = if busy || !is_running { " disabled" } else { "" };
        let dispatch_disabled = if busy { " disabled" } else { "" };
        let mut html = String::from(
            "<aside class=\"publishing-overview\" aria-label=\"运行总览\"><h2>运行总览</h2>",
        );
        write!(
            html,
            "<div class=\"publishing-summary\" id=\"publishing-overview-status\" role=\"status\"><div class=\"publishing-summary__row\"><span class=\"publishing-summary__state {state_class}\">蚁小二 {state_short}</span><span class=\"publishing-summary__num\">排队 <b>{queued_count}</b></span></div><div class=\"publishing-summary__row\"><span>下次检查</span><span>{}</span></div></div><div class=\"publishing-actions\"><button type=\"button\" data-publishing-refresh{dispatch_disabled}>刷新</button><button type=\"button\" data-publishing-scheduler=\"start\"{start_disabled}>启动</button><button type=\"button\" data-publishing-scheduler=\"stop\"{stop_disabled}>停止</button><button type=\"button\" class=\"btn-primary\" data-publishing-scheduler=\"dispatch\"{dispatch_disabled}>立即补发</button>",
            escape(next_check)
        )
        .unwrap();
        let current_badge = if active_count > 0 { format!("{active_count} 个进行中") } else { "暂无任务".to_owned() };
        let queue_badge = format!("{queued_count} 条待发布");
        html.push_str("</div><nav class=\"publishing-menu\" aria-label=\"发布视图\">");
        for (panel, name, badge) in [
            (0u8, "运行概况", state_short.to_owned()),
            (1u8, "当前任务", current_badge),
            (2u8, "排期与动态", queue_badge),
            (3u8, "扫描窗口", "查看设置".to_owned()),
            (6u8, "飞书记录", "查看".to_owned()),
            (7u8, "发布账号", "查看".to_owned()),
        ] {
            let current = self.panel == panel;
            let current_attr = if current { " aria-current=\"page\"" } else { "" };
            write!(
                html,
                "<button type=\"button\" data-publishing-panel=\"{panel}\" aria-pressed=\"{current}\"{current_attr}><span>{name}</span><small>{}</small></button>",
                escape(&badge)
            )
            .unwrap();
        }
        let _ = (status_text, panel_title);
        html.push_str("</nav></aside><section class=\"publishing-main\"><header class=\"publishing-header\">");
        html.push_str("<h1>发布排期</h1><div class=\"publishing-header__actions\">");
        if let Some(project) = self.project.as_deref() {
            let pid = escape(project);
            write!(
                html,
                "<button type=\"button\" data-yixiaoer-settings=\"{pid}\">发布账号设置</button><button type=\"button\" data-feishu-settings=\"{pid}\">飞书设置</button><button type=\"button\" data-publishing-schedule-settings=\"{pid}\">发布设置</button>"
            )
            .unwrap();
        }
        html.push_str("</div></header><div class=\"publishing-detail\" aria-label=\"发布记录\" aria-live=\"polite\">");
        if self.panel == 6 {
            render_feishu(&mut html, &self.feishu, self.project.as_deref());
            html.push_str("</div></section>");
            return html;
        }
        if self.panel == 7 {
            render_yixiaoer(&mut html, &self.yixiaoer, self.project.as_deref(), self.bitbrowser_publishing);
            html.push_str("</div></section>");
            return html;
        }
        if self.pending.is_some() {
            html.push_str("<p role=\"status\">正在读取发布记录…</p>");
        }
        if !self.error.is_empty() {
            write!(html, "<p role=\"alert\">{}</p>", escape(&self.error)).unwrap();
        }
        if let Some(data) = &self.data {
            let unreadable = data["unreadableLocalRecords"].as_u64().unwrap_or(0);
            if unreadable > 0 {
                write!(
                    html,
                    "<p role=\"status\">有 {unreadable} 条旧草稿或计划无法读取。</p>"
                )
                .unwrap();
            }
            match self.panel {
                0 => render_status(&mut html, data),
                1 => render_current(&mut html, data),
                2 => {
                    if !self.activity {
                        html.push_str("<div class=\"publishing-toolbar\">");
                        render_schedule_scan(&mut html, &self.scan, &self.preparations);
                        if let Some((project, cwd)) =
                            self.project.as_deref().zip(self.project_path.as_deref())
                        {
                            write!(html, "<button type=\"button\" class=\"publishing-chat-btn\" data-open-publishing-conversation=\"{}\" data-cwd=\"{}\">在 AI 对话中查询</button>", escape(project), escape(cwd)).unwrap();
                        }
                        html.push_str("</div>");
                        render_preparations(&mut html, &self.preparations);
                    }
                    render_schedule(&mut html, data, self.activity);
                }
                _ => render_windows(&mut html, data),
            }
        } else if self.project.is_none() {
            html.push_str("<p>发布工作区尚未登记，或原目录不可用。</p>");
        }
        html.push_str("</div></section>");
        html
    }
}

fn render_schedule_scan(html: &mut String, scan: &ScheduleScan, prepared: &Preparations) {
    let disabled = if scan.request.is_some() {
        " disabled"
    } else {
        ""
    };
    write!(html,"<section aria-label=\"飞书排期扫描\"><div class=\"publishing-tabs\"><label>扫描平台 <select data-schedule-scan-platform{disabled}>").unwrap();
    for (index, name) in ["小红书", "抖音", "小红书和抖音"].into_iter().enumerate() {
        let selected = if scan.platform as usize == index {
            " selected"
        } else {
            ""
        };
        write!(html, "<option value=\"{index}\"{selected}>{name}</option>").unwrap();
    }
    write!(html,"</select></label><button type=\"button\" data-schedule-scan{disabled}>扫描飞书排期</button></div>").unwrap();
    if scan.request.is_some_and(|(_, active)| active) {
        html.push_str("<p role=\"status\">正在扫描飞书排期…</p>");
    }
    if !scan.error.is_empty() {
        write!(html, "<p role=\"alert\">{}</p>", escape(&scan.error)).unwrap();
    }
    if let Some(result) = &scan.result {
        let time = text(result, "scannedTime", "时间未知");
        write!(
            html,
            "<h3>飞书排期</h3><p>扫描时间 {time} · 已到排期 {} 条 · 等待 {} 条 · 待核对 {} 条</p>",
            result["dueCount"].as_u64().unwrap_or(0),
            result["waitingCount"].as_u64().unwrap_or(0),
            result["reviewCount"].as_u64().unwrap_or(0)
        )
        .unwrap();
        let entries = rows(&result["rows"]);
        if entries.is_empty() {
            html.push_str("<p>当前平台暂无待发布记录。</p>");
        } else {
            let scan_id = text(result, "scanId", "");
            let selection = prepared
                .retry
                .as_ref()
                .and_then(|(key, _)| serde_json::from_str::<Value>(key).ok())
                .filter(|value| value[0] == result["scanId"]);
            write!(html,"<form class=\"publishing-prepare\" data-schedule-prepare=\"{scan_id}\"><fieldset{}><legend>选择要准备的记录</legend><ul class=\"publishing-rows\">",
                if prepared.pending.is_some() { " disabled" } else { "" }).unwrap();
            let mut available = false;
            for row in entries {
                let already = prepared
                    .rows
                    .iter()
                    .filter(|plan| plan["phase"] != "cancelled")
                    .any(|plan| {
                        rows(&plan["rows"]).iter().any(|selected| {
                            selected["platform"] == row["platform"]
                                && selected["recordId"] == row["recordId"]
                        })
                    });
                let selectable =
                    !already && matches!(row["status"].as_str(), Some("waiting" | "due"));
                available |= selectable;
                html.push_str("<li>");
                if selectable {
                    let checked = if selection.as_ref().is_some_and(|selection| {
                        rows(&selection[1]).iter().any(|selected| {
                            selected["platform"] == row["platform"]
                                && selected["recordId"] == row["recordId"]
                        })
                    }) {
                        " checked"
                    } else {
                        ""
                    };
                    write!(html,"<label><input type=\"checkbox\" data-prepare-record=\"{}\" data-platform=\"{}\"{checked}> {}</label>",
                        text(row,"recordId",""),text(row,"platform",""),text(row,"title","未命名记录")).unwrap();
                } else {
                    write!(
                        html,
                        "<strong>{}</strong>",
                        text(row, "title", "未命名记录")
                    )
                    .unwrap();
                }
                write!(
                    html,
                    "<span>{} · {} · {}</span><small>{}</small></li>",
                    platform(row),
                    text(row, "account", "账号未填写"),
                    text(row, "publishTimeDisplay", "时间未填写"),
                    if already {
                        "已加入准备清单".into()
                    } else {
                        text(row, "reason", "需核对")
                    }
                )
                .unwrap();
            }
            html.push_str("</ul>");
            if available {
                html.push_str("<button type=\"submit\">加入准备清单</button>");
            }
            html.push_str("</fieldset></form>");
        }
    }
    html.push_str("</section>");
}

fn render_preparations(html: &mut String, data: &Preparations) {
    if !data.error.is_empty() {
        write!(html, "<p role=\"alert\">{}</p>", escape(&data.error)).unwrap();
    }
    if !data.notice.is_empty() {
        write!(html, "<p role=\"status\">{}</p>", escape(&data.notice)).unwrap();
    }
    if data.pending.is_some_and(|(_, mutation)| mutation) {
        html.push_str("<p role=\"status\">正在核对准备清单…</p>");
    }
    if let Some((_, _, _, sync)) = &data.receipt_pending {
        html.push_str(if *sync {
            "<p role=\"status\">正在同步飞书…</p>"
        } else {
            "<p role=\"status\">正在核对原作品…</p>"
        });
    }
    if data.rows.is_empty() {
        return;
    }
    html.push_str("<h3>发布准备清单</h3><ul class=\"publishing-rows\">");
    for batch in &data.rows {
        let phase = match batch["phase"].as_str() {
            Some("cancelled") => "已取消",
            Some("materials_ready") => "素材已保存",
            Some("materials_need_check") => "素材待核对",
            _ => "待准备素材",
        };
        let time = text(batch, "createdTime", "时间未知");
        write!(html, "<li><strong>{phase}</strong><span>{time}</span><ul>").unwrap();
        for row in rows(&batch["rows"]) {
            write!(
                html,
                "<li>{} · {} · {}",
                text(row, "title", "未命名记录"),
                text(row, "account", "账号未填写"),
                text(row, "publishTimeDisplay", "时间未填写")
            )
            .unwrap();
            if batch["phase"] == "materials_ready"
                && row["channel"] == "比特浏览器"
                && row["platform"] == "xiaohongshu"
            {
                let id = text(batch, "id", "");
                let record = text(row, "recordId", "");
                let receipt = data.receipt.as_ref().filter(|receipt| {
                    receipt["id"] == batch["id"] && receipt["recordId"] == row["recordId"]
                });
                let disabled = if data.receipt_pending.is_some() || data.pending.is_some() {
                    " disabled"
                } else {
                    ""
                };
                if receipt.is_some_and(|receipt| receipt["synced"] == true) {
                    html.push_str(" <small>已同步飞书</small>");
                } else if receipt.is_some_and(|receipt| {
                    receipt["recorded"] == true && receipt["status"] == "published"
                }) {
                    write!(html, " <button type=\"button\" data-publishing-receipt=\"syncReceipt\" data-plan=\"{id}\" data-record=\"{record}\"{disabled}>同步飞书</button>").unwrap();
                } else {
                    write!(html, " <button type=\"button\" data-publishing-receipt=\"verifyReceipt\" data-plan=\"{id}\" data-record=\"{record}\"{disabled}>核对发布结果</button>").unwrap();
                }
            }
            html.push_str("</li>");
        }
        html.push_str("</ul>");
        if batch["phase"] == "awaiting_materials" && data.pending.is_none() {
            write!(
                html,
                "<button type=\"button\" data-download-preparation=\"{}\">准备素材</button>",
                text(batch, "id", "")
            )
            .unwrap();
        }
        if batch["phase"] == "materials_ready" {
            write!(
                html,
                "<small>{} 个文件</small>",
                batch["materialCount"].as_u64().unwrap_or(0)
            )
            .unwrap();
        }
        if batch["phase"] != "cancelled" && data.pending.is_none() {
            write!(
                html,
                "<button type=\"button\" data-cancel-preparation=\"{}\">取消准备</button>",
                text(batch, "id", "")
            )
            .unwrap();
        }
        html.push_str("</li>");
    }
    html.push_str("</ul>");
}

fn render_yixiaoer(html: &mut String, state: &Accounts, project: Option<&str>, bitbrowser_publishing: bool) {
    html.push_str("<h2>蚁小二账号</h2>");
    let Some(project) = project else {
        html.push_str("<p>发布工作区尚未登记，或原目录不可用。</p>");
        return;
    };
    let disabled = if state.pending.is_some() || state.saving() {
        " disabled"
    } else {
        ""
    };
    let project_id = escape(project);
    write!(html, "<div class=\"publishing-actions\"><button type=\"button\" class=\"publishing-btn-primary\" data-yixiaoer-read{disabled}>读取账号</button><button type=\"button\" data-yixiaoer-settings=\"{project_id}\"{disabled}>连接设置</button>").unwrap();
    if bitbrowser_publishing {
        write!(html, "<button type=\"button\" data-bitbrowser-settings=\"{project_id}\">比特浏览器</button>").unwrap();
    }
    write!(html, "<button type=\"button\" data-publishing-schedule-settings=\"{project_id}\">发布设置</button></div>").unwrap();
    if state.pending.is_some() {
        html.push_str("<p role=\"status\">正在读取蚁小二账号…</p>");
    }
    if !state.error.is_empty() {
        write!(html, "<p role=\"alert\">{}</p>", escape(&state.error)).unwrap();
    }
    if !state.notice.is_empty() {
        write!(html, "<p role=\"status\">{}</p>", escape(&state.notice)).unwrap();
    }
    let Some(data) = &state.page else { return };
    let accounts = rows(&data["accounts"]);
    if accounts.is_empty() {
        html.push_str("<p>蚁小二未返回账号。</p>");
        render_authorization(html, state, data);
        return;
    }
    html.push_str("<ul class=\"publishing-rows\">");
    for account in accounts {
        let name = text(account, "platformAccountName", "账号名称未填写");
        let platform = text(account, "platformName", "平台未填写");
        let status = if account["frozen"] == true {
            "已冻结".into()
        } else if account["operable"] == false {
            "不可操作".into()
        } else if account["authenticated"] == true {
            "已登录".into()
        } else if account["authenticated"] == false {
            "登录需核对".into()
        } else if let Some(status) = account["loginStatus"].as_str() {
            if status.is_empty() {
                "登录状态未知".into()
            } else {
                escape(status)
            }
        } else if let Some(status) = account["loginStatus"].as_i64() {
            format!("登录状态 {status}")
        } else {
            "登录状态未知".into()
        };
        let permission = authorization(
            account,
            accounts,
            &data["authorization"],
            &data["authorizationBindings"],
        );
        write!(html, "<li><strong>{name}</strong><span>{platform} · {status}</span><small>{permission}</small></li>").unwrap();
    }
    html.push_str("</ul>");
    render_authorization(html, state, data);
}

fn account_platform(row: &Value) -> &'static str {
    match row["platformName"].as_str() {
        Some("小红书" | "xiaohongshu") => "xiaohongshu",
        Some("抖音" | "douyin") => "douyin",
        _ => "",
    }
}

fn render_authorization(html: &mut String, state: &Accounts, data: &Value) {
    let disabled = if state.saving() || !data["authorizationRevision"].is_string() {
        " disabled"
    } else {
        ""
    };
    for (platform, label) in REMOTE_PLATFORMS {
        let accounts = rows(&data["accounts"])
            .iter()
            .filter(|row| account_platform(row) == platform)
            .collect::<Vec<_>>();
        let known = rows(&data["authorization"][platform]);
        let edit = state
            .authorization
            .as_ref()
            .filter(|edit| edit.platform == platform);
        if accounts.is_empty() && known.is_empty() && edit.is_none() {
            continue;
        }
        let open = if edit.is_some() { " open" } else { "" };
        write!(html, "<details class=\"publishing-authorization\"{open}><summary>{label}授权</summary><form data-yixiaoer-authorization=\"{platform}\"><fieldset{disabled}><legend>允许发布的账号</legend>").unwrap();

        let unique_id = |name: &Value| -> Option<&str> {
            let mut matches = accounts
                .iter()
                .filter(|row| rows(&row["aliases"]).contains(name));
            let id = matches.next()?.get("id").and_then(Value::as_str)?;
            matches.next().is_none().then_some(id)
        };
        let mut options: Vec<(Value, Option<&str>)> = known
            .iter()
            .map(|name| {
                let identity = unique_id(name).filter(|identity| {
                    name.as_str()
                        .and_then(|name| data["authorizationBindings"][platform][name].as_str())
                        == Some(*identity)
                });
                (name.clone(), identity)
            })
            .collect();
        for row in &accounts {
            let aliases = rows(&row["aliases"]);
            if known
                .iter()
                .any(|name| aliases.contains(name) && unique_id(name) == row["id"].as_str())
            {
                continue;
            }
            if let Some(name) = aliases.iter().find(|name| {
                unique_id(name) == row["id"].as_str()
                    && !options.iter().any(|(saved, _)| saved == *name)
            }) {
                options.push((name.clone(), unique_id(name)));
            }
        }
        if options.is_empty() {
            html.push_str("<p>当前账号名称均有歧义。</p>");
        }
        for (name, identity) in options {
            let Some(name) = name.as_str() else {
                continue;
            };
            let checked = if edit.map_or_else(
                || known.iter().any(|item| item == name),
                |edit| edit.choices.iter().any(|choice| choice["name"] == name),
            ) {
                " checked"
            } else {
                ""
            };
            let hint = if identity.is_some() {
                ""
            } else {
                " · 当前无法核对"
            };
            let name = escape(name);
            let identity = escape(identity.unwrap_or_default());
            write!(html, "<label><input type=\"checkbox\" data-account-id=\"{identity}\" value=\"{name}\"{checked}> {name}{hint}</label>").unwrap();
        }
        let caption = if state.saving() {
            "正在保存授权…"
        } else {
            "保存授权"
        };
        write!(
            html,
            "<button type=\"submit\">{caption}</button></fieldset></form></details>"
        )
        .unwrap();
    }
}

fn authorization(
    account: &Value,
    accounts: &[Value],
    authorization: &Value,
    bindings: &Value,
) -> &'static str {
    let key = account_platform(account);
    if key.is_empty() {
        return "无本地授权记录";
    }
    let aliases = rows(&account["aliases"]);
    let mut matched = false;
    for name in rows(&authorization[key])
        .iter()
        .filter(|name| aliases.contains(name))
    {
        matched = true;
        let count = accounts
            .iter()
            .filter(|row| account_platform(row) == key && rows(&row["aliases"]).contains(name))
            .count();
        if count > 1 {
            return "授权名称待核对";
        }
        let saved = name.as_str().and_then(|name| bindings[key][name].as_str());
        if saved.is_none() || saved != account["id"].as_str() {
            return "授权对应关系待核对";
        }
    }
    if matched {
        "已在本地授权清单"
    } else {
        "未在本地授权清单"
    }
}

fn render_feishu(html: &mut String, data: &RemoteRecords, project: Option<&str>) {
    let project_available = project.is_some();
    let disabled = if data.pending.is_some() || !project_available {
        " disabled"
    } else {
        ""
    };
    write!(html, "<h2>飞书发布记录</h2><div class=\"publishing-tabs\"><label>平台 <select data-feishu-platform{disabled}>").unwrap();
    for (index, (_, name)) in REMOTE_PLATFORMS.iter().enumerate() {
        let selected = if index == data.platform {
            " selected"
        } else {
            ""
        };
        write!(html, "<option value=\"{index}\"{selected}>{name}</option>").unwrap();
    }
    write!(
        html,
        "</select></label><label>发布状态 <select data-feishu-status{disabled}>"
    )
    .unwrap();
    for (index, status) in REMOTE_STATUSES.iter().enumerate() {
        let selected = if index == data.status {
            " selected"
        } else {
            ""
        };
        let label = if status.is_empty() {
            "全部状态"
        } else {
            status
        };
        write!(html, "<option value=\"{index}\"{selected}>{label}</option>").unwrap();
    }
    write!(
        html,
        "</select></label><button type=\"button\" data-feishu-read{disabled}>读取记录</button>"
    )
    .unwrap();
    if let Some(project) = project {
        write!(
            html,
            "<button type=\"button\" data-feishu-settings=\"{}\">连接设置</button>",
            escape(project)
        )
        .unwrap();
    }
    html.push_str("</div>");
    if data.pending.is_some() {
        html.push_str("<p role=\"status\">正在读取飞书记录…</p>");
    }
    if !data.error.is_empty() {
        write!(html, "<p role=\"alert\">{}</p>", escape(&data.error)).unwrap();
    }
    if !project_available {
        html.push_str("<p>发布工作区尚未登记，或原目录不可用。</p>");
    } else if data.loaded && data.records.is_empty() {
        html.push_str("<p>当前条件下没有飞书记录。</p>");
    } else if !data.records.is_empty() {
        html.push_str("<ul class=\"publishing-rows\">");
        let (account, status) = if data.platform == 0 {
            ("xiaohongshuAccount", "xiaohongshuStatus")
        } else {
            ("douyinAccount", "douyinStatus")
        };
        for record in &data.records {
            let fallback = if record["published"] == true {
                "飞书标记已发布"
            } else {
                "状态未填写"
            };
            write!(
                html,
                "<li><strong>{}</strong><span>{} · {}</span><small>{}</small>",
                text(record, "title", "未命名记录"),
                text(record, account, "账号未填写"),
                text(record, "publishTimeDisplay", "时间未填写"),
                text(record, status, fallback)
            )
            .unwrap();
            let body = text(record, "description", "");
            let attachments = rows(&record["attachments"]);
            if !body.is_empty() || !attachments.is_empty() {
                write!(
                    html,
                    "<details class=\"publishing-remote-detail\"><summary>记录详情</summary>"
                )
                .unwrap();
                if !body.is_empty() {
                    write!(html, "<p>{body}</p>").unwrap();
                }
                if !attachments.is_empty() {
                    let names = attachments
                        .iter()
                        .map(|item| text(item, "name", "未命名附件"))
                        .collect::<Vec<_>>()
                        .join("、");
                    write!(html, "<p>附件 {names}</p>").unwrap();
                }
                html.push_str("</details>");
            }
            html.push_str("</li>");
        }
        html.push_str("</ul>");
    }
    if data.next_cursor.is_some() {
        write!(
            html,
            "<button type=\"button\" data-feishu-more{disabled}>加载更多</button>"
        )
        .unwrap();
    }
}

fn render_status(html: &mut String, data: &Value) {
    let accounts = rows(&data["accounts"]);
    let tasks = rows(&data["tasks"]);
    let status = match data["schedulerState"].as_str() {
        Some("running") => "运行中",
        Some("disabled") => "本机未启用发布主机",
        Some("unknown") => "状态待确认",
        _ if data["schedulerRunning"] == true => "运行中",
        _ => "本应用未启动调度",
    };
    let queued = if data["scheduledQueueError"].is_string() {
        "暂不可读".to_owned()
    } else {
        let count = match data["scheduledJobs"].as_array() {
            Some(jobs) => jobs.iter().filter(|job| job["phase"] == "queued").count(),
            None => tasks.iter().filter(|row| row["status"] == "queued").count(),
        };
        format!("{count} 条")
    };
    write!(html, "<h2>运行概况</h2><dl class=\"publishing-meta\"><dt>调度</dt><dd>{status}</dd><dt>已确认待发布</dt><dd>{queued}</dd><dt>本地草稿</dt><dd>{} 篇</dd></dl><h3>已登记账号</h3>",
        rows(&data["localDrafts"]).len()).unwrap();
    if accounts.is_empty() {
        html.push_str("<p>暂无本地账号登记。</p>");
        return;
    }
    html.push_str("<ul class=\"publishing-rows\">");
    for account in accounts {
        let state = match account["enabled"].as_bool() {
            Some(false) => "已停用",
            Some(true) => "已启用",
            None => "排期设置",
        };
        let name = text(account, "name", "未命名账号");
        let platform = platform(account);
        write!(
            html,
            "<li><strong>{name}</strong><span>{platform} · {state}</span>"
        )
        .unwrap();
        if let Some(time) = account["lastVerified"].as_str() {
            write!(html, "<small>上次核对 {}</small>", escape(time)).unwrap();
        }
        html.push_str("</li>");
    }
    html.push_str("</ul>");
}

fn render_current(html: &mut String, data: &Value) {
    html.push_str("<h2>当前任务</h2>");
    let incomplete = rows(&data["tasks"])
        .iter()
        .filter(|row| {
            matches!(
                row["status"].as_str(),
                Some("preparing" | "submitting" | "unknown")
            )
        })
        .collect::<Vec<_>>();
    let scheduled = render_scheduled_jobs(html, data, &["running", "following", "review"], false);
    if !incomplete.is_empty() || !scheduled {
        render_tasks(html, &incomplete, "暂无待核对的准备或提交记录。", false);
    }
    html.push_str("<h3>本地草稿</h3>");
    let drafts = rows(&data["localDrafts"]);
    if drafts.is_empty() {
        html.push_str("<p>暂无本地草稿。</p>");
    }
    for draft in drafts {
        let title = text(draft, "title", "未命名草稿");
        let created = text(draft, "createdTime", "时间未知");
        let body = text(draft, "body", "");
        let images = draft["imageCount"].as_u64().unwrap_or(0);
        write!(html, "<details class=\"publishing-draft\"><summary>{title}</summary><small>{created} · {images} 张图</small><p>{body}</p>").unwrap();
        if let (Some(project), Some(id)) = (data["projectId"].as_str(), draft["id"].as_str()) {
            write!(html, "<button type=\"button\" data-publishing-local-draft=\"{}\" data-project=\"{}\">打开草稿</button>", escape(id), escape(project)).unwrap();
        }
        html.push_str("</details>");
    }
}

fn render_schedule(html: &mut String, data: &Value, activity: bool) {
    write!(html, "<h2>排期与动态</h2><div class=\"publishing-tabs\" role=\"group\" aria-label=\"排期与动态\"><button type=\"button\" data-publishing-panel=\"4\" aria-pressed=\"{}\">即将发布</button><button type=\"button\" data-publishing-panel=\"5\" aria-pressed=\"{activity}\">最近动态</button></div>", !activity).unwrap();
    let tasks = rows(&data["tasks"]);
    if activity {
        let mut entries: Vec<_> = tasks.iter().collect();
        entries.sort_by(|a, b| raw(b, "updatedAt").cmp(raw(a, "updatedAt")));
        let scheduled = render_scheduled_jobs(html, data, &["completed", "cancelled"], true);
        if !entries.is_empty() || !scheduled {
            render_tasks(html, &entries, "暂无本地发布动态。", true);
        }
        return;
    }
    let mut queued: Vec<_> = tasks
        .iter()
        .filter(|row| row["status"] == "queued")
        .collect();
    queued.sort_by(|a, b| raw(a, "scheduledAt").cmp(raw(b, "scheduledAt")));
    let scheduled = render_scheduled_jobs(html, data, &["queued"], false);
    if !queued.is_empty() || !scheduled {
        render_tasks(html, &queued, "暂无本地已排队任务。", false);
    }
    let plans = rows(&data["localSchedule"]);
    if !plans.is_empty() {
        html.push_str(
            "<h3>本地计划</h3><p>这些时间来自保存的排期草稿。</p><ul class=\"publishing-rows\">",
        );
        for plan in plans {
            write!(
                html,
                "<li><strong>{}</strong><span>{} · {} · {}</span>",
                text(plan, "title", "草稿标题未读取"),
                platform(plan),
                text(plan, "account", "账号未读取"),
                text(plan, "scheduledTime", "时间未知")
            )
            .unwrap();
            if let (Some(project), Some(id)) = (data["projectId"].as_str(), plan["planId"].as_str()) {
                write!(html, "<button type=\"button\" data-publishing-local-plan=\"{}\" data-project=\"{}\">查看计划</button>", escape(id), escape(project)).unwrap();
            }
            html.push_str("</li>");
        }
        html.push_str("</ul>");
    }
}

fn render_scheduled_jobs(html: &mut String, data: &Value, phases: &[&str], activity: bool) -> bool {
    if let Some(error) = data["scheduledQueueError"].as_str() {
        write!(html, "<p role=\"status\">已确认排期暂不可读。{}</p>", escape(error)).unwrap();
        return true;
    }
    let mut jobs: Vec<_> = rows(&data["scheduledJobs"]).iter()
        .filter(|job| job["phase"].as_str().is_some_and(|phase| phases.contains(&phase)))
        .collect();
    if jobs.is_empty() {
        return false;
    }
    if activity {
        jobs.sort_by_key(|job| std::cmp::Reverse(job["nextCheckMs"].as_i64()));
    } else {
        jobs.sort_by_key(|job| job["publishTimeMs"].as_i64());
    }
    html.push_str("<h3>已确认排期</h3><ul class=\"publishing-rows\">");
    for job in jobs {
        let phase = match job["phase"].as_str() {
            Some("queued") => "已排队",
            Some("running") => "执行中",
            Some("following") => "核对回执中",
            Some("review") => "结果待核对",
            Some("completed") => "已处理",
            Some("cancelled") => "已取消",
            _ => "状态待确认",
        };
        write!(html, "<li><strong>{}</strong><span>{} · {} · {} · {phase}</span>",
            text(job, "title", "未命名图文"), platform(job), text(job, "account", "账号未知"),
            text(job, "scheduledTime", "时间未知")).unwrap();
        if let Some(message) = job["message"].as_str().filter(|text| !text.is_empty()) {
            write!(html, "<small>{}</small>", escape(message)).unwrap();
        }
        if job["phase"] == "queued" {
            if let (Some(project), Some(id)) = (data["projectId"].as_str(), job["id"].as_str()) {
                write!(html, "<button type=\"button\" data-cancel-publishing-queue=\"{}\" data-project=\"{}\" data-title=\"{}\">取消排期</button>",
                    escape(id), escape(project), text(job, "title", "未命名图文")).unwrap();
            }
        }
        if matches!(job["phase"].as_str(), Some("following" | "review")) {
            if let (Some(project), Some(plan), Some(record), Some(channel)) = (
                data["projectId"].as_str(), job["preparationId"].as_str(),
                job["recordId"].as_str(), job["platform"].as_str(),
            ) {
                write!(html, "<button type=\"button\" data-lookup-queue-receipt data-project=\"{}\" data-plan=\"{}\" data-record=\"{}\" data-platform=\"{}\">查原回执</button><small role=\"status\" data-queue-receipt-status hidden></small>",
                    escape(project), escape(plan), escape(record), escape(channel)).unwrap();
            }
        }
        html.push_str("</li>");
    }
    html.push_str("</ul>");
    true
}

fn render_tasks(html: &mut String, tasks: &[&Value], empty: &str, activity: bool) {
    if tasks.is_empty() {
        write!(html, "<p>{empty}</p>").unwrap();
        return;
    }
    html.push_str("<ul class=\"publishing-rows\">");
    let when = if activity {
        "updatedTime"
    } else {
        "scheduledTime"
    };
    for task in tasks {
        let status = match task["status"].as_str() {
            Some("draft") => "草稿",
            Some("preparing") => "准备中",
            Some("prepared") => "已准备",
            Some("queued") => "已排队",
            Some("submitting") => "提交中",
            Some("unknown") => "结果待核对",
            Some("published") if task["recordedEvidence"] == "published" => "已确认发布",
            Some("published") => "发布历史记录",
            Some("failed") => "失败",
            Some("cancelled") => "已取消",
            _ => "状态待核对",
        };
        write!(
            html,
            "<li><strong>{}</strong><span>{} · {} · {}</span><small>{status}{}</small></li>",
            text(task, "title", "未命名任务"),
            platform(task),
            text(task, "account", "账号未读取"),
            text(task, when, "时间未知"),
            if task["loginRequired"] == true {
                " · 需登录"
            } else {
                ""
            }
        )
        .unwrap();
    }
    html.push_str("</ul>");
}

fn render_windows(html: &mut String, data: &Value) {
    html.push_str("<h2>排期窗口</h2>");
    let windows = rows(&data["windows"]);
    if windows.is_empty() {
        html.push_str("<p>暂无本地保存的时间窗口。</p>");
        return;
    }
    html.push_str("<ul class=\"publishing-rows\">");
    for window in windows {
        write!(
            html,
            "<li>{} 至 {}</li>",
            text(window, "start", "—"),
            text(window, "end", "—")
        )
        .unwrap();
    }
    html.push_str("</ul>");
    if let Some(interval) = data["intervalMin"].as_u64() {
        write!(html, "<p>本地排期间隔 {interval} 分钟。</p>").unwrap();
    }
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn raw<'a>(value: &'a Value, field: &str) -> &'a str {
    value[field].as_str().unwrap_or_default()
}

fn text(value: &Value, field: &str, fallback: &str) -> String {
    escape(
        value[field]
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(fallback),
    )
}

fn platform(row: &Value) -> &'static str {
    match row["platform"].as_str() {
        Some("xiaohongshu") => "小红书",
        Some("douyin") => "抖音",
        Some("x") => "X",
        _ => "平台未读取",
    }
}
