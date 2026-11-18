use super::{get, next_request, set_markup, thread_id, transcript::escape};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::Value;
use std::{cell::RefCell, fmt::Write};

const PAGE: u32 = 49;
const REMOTE_PLATFORMS: [(&str, &str); 2] = [("xiaohongshu", "小红书"), ("douyin", "抖音")];
const REMOTE_STATUSES: [&str; 4] = ["", "待发布", "发布失败", "已发布"];

#[derive(Default)]
struct Page {
    project: Option<String>,
    opened: bool,
    pending: Option<u32>,
    data: Option<Value>,
    error: String,
    panel: u8,
    activity: bool,
    feishu: RemoteRecords,
    yixiaoer: Accounts,
}

#[derive(Default)]
struct Accounts {
    pending: Option<u32>,
    page: Option<Value>,
    error: String,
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
    let refresh = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.project.as_deref() == id {
            return false;
        }
        page.project = id.map(str::to_owned);
        page.pending = None;
        page.data = None;
        page.error.clear();
        page.feishu = RemoteRecords::default();
        page.yixiaoer = Accounts::default();
        page.opened
    });
    if refresh {
        reload_publishing();
    }
}

#[no_mangle]
pub extern "C" fn open_publishing() {
    STATE.with(|state| state.borrow_mut().opened = true);
    reload_publishing();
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
        page.render();
    });
}

#[no_mangle]
pub extern "C" fn load_yixiaoer_accounts() {
    let request = STATE.with(|state| {
        let mut page = state.borrow_mut();
        if page.panel != 7 || page.yixiaoer.pending.is_some() {
            return None;
        }
        let path = format!("/api/zhifa/accounts?projectId={}", page.project.as_ref()?);
        let request = next_request();
        page.yixiaoer.pending = Some(request);
        page.yixiaoer.page = None;
        page.yixiaoer.error.clear();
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
        page.render();
    });
}

pub(super) fn receive(request: u32, status: u32, value: Option<&Value>) -> bool {
    STATE.with(|state| {
        let mut page = state.borrow_mut();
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
        let mut html = String::from(
            "<aside class=\"publishing-overview\" aria-label=\"运行总览\"><h2>运行总览</h2>",
        );
        for (panel, name) in ["运行概况", "当前任务", "排期与动态", "排期窗口"]
            .into_iter()
            .enumerate()
        {
            write!(html, "<button type=\"button\" data-publishing-panel=\"{panel}\" aria-pressed=\"{}\">{name}</button>",
                u8::try_from(panel).ok() == Some(self.panel)).unwrap();
        }
        write!(html, "<button type=\"button\" data-publishing-panel=\"6\" aria-pressed=\"{}\">飞书记录</button>",
            self.panel == 6).unwrap();
        write!(html, "<button type=\"button\" data-publishing-panel=\"7\" aria-pressed=\"{}\">发布账号</button>",
            self.panel == 7).unwrap();
        html.push_str("</aside><section class=\"publishing-detail\" aria-label=\"发布记录\" aria-live=\"polite\">");
        if self.panel == 6 {
            render_feishu(&mut html, &self.feishu, self.project.as_deref());
            html.push_str("</section>");
            return html;
        }
        if self.panel == 7 {
            render_yixiaoer(&mut html, &self.yixiaoer, self.project.as_deref());
            html.push_str("</section>");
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
                2 => render_schedule(&mut html, data, self.activity),
                _ => render_windows(&mut html, data),
            }
        } else if self.project.is_none() {
            html.push_str("<p>发布工作区尚未登记，或原目录不可用。</p>");
        }
        html.push_str("</section>");
        html
    }
}

fn render_yixiaoer(html: &mut String, state: &Accounts, project: Option<&str>) {
    html.push_str("<h2>蚁小二账号</h2>");
    let Some(project) = project else {
        html.push_str("<p>发布工作区尚未登记，或原目录不可用。</p>");
        return;
    };
    let disabled = if state.pending.is_some() {
        " disabled"
    } else {
        ""
    };
    write!(html, "<div class=\"publishing-tabs\"><button type=\"button\" data-yixiaoer-read{disabled}>读取账号</button><button type=\"button\" data-yixiaoer-settings=\"{}\">连接设置</button></div>",
        escape(project)).unwrap();
    if state.pending.is_some() {
        html.push_str("<p role=\"status\">正在读取蚁小二账号…</p>");
    }
    if !state.error.is_empty() {
        write!(html, "<p role=\"alert\">{}</p>", escape(&state.error)).unwrap();
    }
    let Some(data) = &state.page else { return };
    let accounts = rows(&data["accounts"]);
    if accounts.is_empty() {
        html.push_str("<p>蚁小二未返回账号。</p>");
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
        let permission = authorization(account, accounts, &data["authorization"]);
        write!(html, "<li><strong>{name}</strong><span>{platform} · {status}</span><small>{permission}</small></li>").unwrap();
    }
    html.push_str("</ul>");
}

fn authorization(account: &Value, accounts: &[Value], authorization: &Value) -> &'static str {
    let platform = |row: &Value| match row["platformName"].as_str() {
        Some("小红书" | "xiaohongshu") => "xiaohongshu",
        Some("抖音" | "douyin") => "douyin",
        _ => "",
    };
    let key = platform(account);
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
            .filter(|row| platform(row) == key && rows(&row["aliases"]).contains(name))
            .count();
        if count > 1 {
            return "授权名称待核对";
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
    let status = if data["schedulerRunning"] == true {
        "运行中"
    } else {
        "本应用未启动"
    };
    write!(html, "<h2>运行概况</h2><dl class=\"publishing-meta\"><dt>调度</dt><dd>{status}</dd><dt>本地排队</dt><dd>{} 条</dd><dt>本地草稿</dt><dd>{} 篇</dd></dl><h3>已登记账号</h3>",
        tasks.iter().filter(|row| row["status"] == "queued").count(),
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
    render_tasks(html, &incomplete, "暂无待核对的准备或提交记录。", false);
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
        write!(html, "<details class=\"publishing-draft\"><summary>{title}</summary><small>{created} · {images} 张图</small><p>{body}</p></details>").unwrap();
    }
}

fn render_schedule(html: &mut String, data: &Value, activity: bool) {
    write!(html, "<h2>排期与动态</h2><div class=\"publishing-tabs\" role=\"group\" aria-label=\"排期与动态\"><button type=\"button\" data-publishing-panel=\"4\" aria-pressed=\"{}\">即将发布</button><button type=\"button\" data-publishing-panel=\"5\" aria-pressed=\"{activity}\">最近动态</button></div>", !activity).unwrap();
    let tasks = rows(&data["tasks"]);
    if activity {
        let mut entries: Vec<_> = tasks.iter().collect();
        entries.sort_by(|a, b| raw(b, "updatedAt").cmp(raw(a, "updatedAt")));
        render_tasks(html, &entries, "暂无本地发布动态。", true);
        return;
    }
    let mut queued: Vec<_> = tasks
        .iter()
        .filter(|row| row["status"] == "queued")
        .collect();
    queued.sort_by(|a, b| raw(a, "scheduledAt").cmp(raw(b, "scheduledAt")));
    render_tasks(html, &queued, "暂无本地已排队任务。", false);
    let plans = rows(&data["localSchedule"]);
    if !plans.is_empty() {
        html.push_str(
            "<h3>本地计划</h3><p>这些时间来自保存的排期草稿。</p><ul class=\"publishing-rows\">",
        );
        for plan in plans {
            write!(
                html,
                "<li><strong>{}</strong><span>{} · {} · {}</span></li>",
                text(plan, "title", "草稿标题未读取"),
                platform(plan),
                text(plan, "account", "账号未读取"),
                text(plan, "scheduledTime", "时间未知")
            )
            .unwrap();
        }
        html.push_str("</ul>");
    }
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
