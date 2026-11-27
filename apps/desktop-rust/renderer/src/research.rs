use super::{get, next_request, post, set_markup, set_text, thread_id, transcript::escape};
use serde_json::Value;
use std::{cell::RefCell, fmt::Write};

const LIST: u32 = 57;
const DETAIL: u32 = 58;
const CLIPBOARD: u32 = 59;
const NAV_VISIBILITY: u32 = 60;
const NOTICE: u32 = 61;
const ACCOUNT_FORM_STATE: u32 = 62;
const LINK_FORM_STATE: u32 = 63;

#[path = "research_feedback.rs"]
mod feedback;
#[path = "research_topics.rs"]
mod topics;

#[derive(Default)]
struct Research {
    project: Option<String>,
    workspace_loaded: bool,
    opened: bool,
    jobs: bool,
    pending: Option<(u32, bool)>,
    adding: Option<(u32, String)>,
    collecting: Option<(u32, String)>,
    job_action: Option<(u32, String, String, bool)>,
    records: Vec<Value>,
    selected: Option<String>,
    detail: Option<Value>,
}

thread_local! {
    static STATE: RefCell<Research> = RefCell::new(Research::default());
}

pub(super) fn workspace(data: Option<&Value>) {
    feedback::workspace(data);
    if let Some(data) = data {
        let hidden = data["settings"]["hiddenSidebarModules"]
            .as_array()
            .is_some_and(|modules| modules.iter().any(|module| module == "research"));
        let visibility = if hidden { "hidden" } else { "visible" };
        unsafe { set_text(NAV_VISIBILITY, visibility.as_ptr(), visibility.len()) };
    }
    let opened = STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.workspace_loaded = true;
        state.project = data
            .and_then(|data| data["businessWorkspaces"]["research"]["id"].as_str())
            .filter(|id| thread_id(id))
            .map(str::to_owned);
        state.opened
    });
    if opened {
        open_research();
    }
}

#[no_mangle]
pub extern "C" fn open_research() {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.opened = true;
        state.pending = None;
        state.records.clear();
        state.detail = None;
        markup(DETAIL, "");
        let Some(project) = &state.project else {
            markup(
                LIST,
                if state.workspace_loaded {
                    "<p>内容雷达保存位置不可用，请核对业务资料目录。</p>"
                } else {
                    "<p>正在读取保存位置…</p>"
                },
            );
            return;
        };
        let table = if state.jobs { "jobs" } else { "accounts" };
        let path = format!("/api/research/projects/{project}/{table}");
        let request = next_request();
        state.pending = Some((request, false));
        markup(LIST, "<p>正在读取记录…</p>");
        unsafe { get(path.as_ptr(), path.len(), request) };
    });
}

#[no_mangle]
pub extern "C" fn select_research_tab(jobs: u32) {
    STATE.with(|state| state.borrow_mut().jobs = jobs == 1);
    open_research();
}

#[no_mangle]
pub extern "C" fn select_research_job(index: usize) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let Some(id) = state
            .records
            .get(index)
            .and_then(|row| row["id"].as_str())
            .filter(|id| state.jobs && thread_id(id))
            .map(str::to_owned)
        else {
            return;
        };
        let Some(project) = &state.project else {
            return;
        };
        let path = format!("/api/research/projects/{project}/jobs/{id}");
        let request = next_request();
        state.selected = Some(id);
        state.detail = None;
        state.pending = Some((request, true));
        markup(LIST, &list(&state));
        markup(DETAIL, "<p>正在读取作品…</p>");
        unsafe { get(path.as_ptr(), path.len(), request) };
    });
}

#[no_mangle]
pub unsafe extern "C" fn submit_research_account(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.adding.is_some() || state.jobs {
            return;
        }
        let Some(project) = state.project.clone() else {
            set(NOTICE, "内容雷达保存位置暂不可用。");
            return;
        };
        let request = next_request();
        let path = format!("/api/research/projects/{project}/accounts");
        state.adding = Some((request, project));
        set(ACCOUNT_FORM_STATE, "pending");
        set(NOTICE, "正在登记账号…");
        post(
            path.as_ptr(),
            path.len(),
            bytes.as_ptr(),
            bytes.len(),
            request,
        );
    });
}

#[no_mangle]
pub unsafe extern "C" fn submit_research_link(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.collecting.is_some() || !state.jobs {
            return;
        }
        let Some(project) = state.project.clone() else {
            set(NOTICE, "内容雷达保存位置暂不可用。");
            return;
        };
        let request = next_request();
        let path = format!("/api/research/projects/{project}/jobs");
        state.collecting = Some((request, project));
        set(LINK_FORM_STATE, "pending");
        set(NOTICE, "正在登记采集…");
        post(
            path.as_ptr(),
            path.len(),
            bytes.as_ptr(),
            bytes.len(),
            request,
        );
    });
}

#[no_mangle]
pub extern "C" fn poll_research_link() {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending.is_some()
            || !state.jobs
            || !state
                .detail
                .as_ref()
                .is_some_and(|detail| detail["status"] == "running")
        {
            return;
        }
        let (Some(project), Some(id)) = (&state.project, &state.selected) else {
            return;
        };
        let path = format!("/api/research/projects/{project}/jobs/{id}");
        let request = next_request();
        state.pending = Some((request, true));
        unsafe { get(path.as_ptr(), path.len(), request) };
    });
}

#[no_mangle]
pub extern "C" fn research_job_action(retry: u32) {
    let retry = retry == 1;
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.job_action.is_some() {
            return;
        }
        let (Some(project), Some(id), Some(detail)) =
            (&state.project, &state.selected, &state.detail)
        else {
            return;
        };
        if detail["id"] != *id
            || detail["projectId"] != *project
            || !matches!(detail["source"].as_str(), Some("link" | "downloads"))
            || if retry {
                !matches!(
                    detail["status"].as_str(),
                    Some("failed" | "partial" | "cancelled" | "blocked")
                )
            } else {
                detail["status"] != "running"
            }
        {
            return;
        }
        let operation = if retry { "retry" } else { "cancel" };
        let path = format!("/api/research/projects/{project}/jobs/{id}/{operation}");
        let request = next_request();
        state.job_action = Some((request, project.clone(), id.clone(), retry));
        set(
            NOTICE,
            if retry {
                "正在登记重试…"
            } else {
                "正在停止任务…"
            },
        );
        unsafe { post(path.as_ptr(), path.len(), b"{}".as_ptr(), 2, request) };
    });
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    if feedback::receive(request, status, data) {
        return true;
    }
    if topics::receive(request, status, data) {
        return true;
    }
    let job_action = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state
            .job_action
            .as_ref()
            .is_some_and(|(pending, _, _, _)| *pending == request)
        {
            state.job_action.take()
        } else {
            None
        }
    });
    if let Some((_, project, old, retry)) = job_action {
        if let Some(record) = data.filter(|record| {
            record["projectId"] == project
                && if retry {
                    status == 202 && record["id"].as_str().is_some_and(thread_id)
                } else {
                    matches!(status, 200 | 202) && record["id"] == old
                }
        }) {
            let message = if retry {
                "重试已开始。"
            } else if record["status"] == "cancelled" {
                "任务已停止，已保存文件保留。"
            } else if record["status"] == "running" {
                "停止请求已发出，正在等待任务退出。"
            } else if record["status"] == "unknown" {
                "任务退出状态待确认，请核对记录。"
            } else {
                "任务已有结果，已更新记录。"
            };
            set(NOTICE, message);
            let reload = STATE.with(|state| {
                let mut state = state.borrow_mut();
                if state.jobs
                    && state.project.as_deref() == Some(project.as_str())
                    && state.selected.as_deref() == Some(old.as_str())
                {
                    state.selected = record["id"].as_str().map(str::to_owned);
                    true
                } else {
                    false
                }
            });
            if reload {
                open_research();
            }
        } else {
            set(
                NOTICE,
                data.and_then(|data| data["error"].as_str())
                    .unwrap_or("任务操作结果未确认，请刷新后核对。"),
            );
        }
        return true;
    }
    let collect = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state
            .collecting
            .as_ref()
            .is_some_and(|(pending, _)| *pending == request)
        {
            state.collecting.take().map(|(_, project)| project)
        } else {
            None
        }
    });
    if let Some(project) = collect {
        let id = data
            .filter(|record| status == 202 && record["projectId"] == project)
            .and_then(|record| record["id"].as_str())
            .filter(|id| thread_id(id));
        if let Some(id) = id {
            set(LINK_FORM_STATE, "saved");
            set(NOTICE, "采集已开始，可在作品分析中查看状态。");
            let reload = STATE.with(|state| {
                let mut state = state.borrow_mut();
                if state.project.as_deref() == Some(&project) {
                    state.selected = Some(id.to_owned());
                    state.jobs
                } else {
                    false
                }
            });
            if reload {
                open_research();
            }
        } else {
            set(LINK_FORM_STATE, "failed");
            let message = data
                .and_then(|data| data["error"].as_str())
                .unwrap_or("采集结果未确认，请刷新作品分析后核对。");
            set(NOTICE, message);
        }
        return true;
    }
    let add = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state
            .adding
            .as_ref()
            .is_some_and(|(pending, _)| *pending == request)
        {
            state.adding.take().map(|(_, project)| project)
        } else {
            None
        }
    });
    if let Some(project) = add {
        if status == 201
            && data.is_some_and(|account| {
                account["projectId"] == project && account["id"].as_str().is_some_and(thread_id)
            })
        {
            set(ACCOUNT_FORM_STATE, "saved");
            set(NOTICE, "账号已登记。");
            if STATE.with(|state| {
                let state = state.borrow();
                !state.jobs && state.project.as_deref() == Some(project.as_str())
            }) {
                open_research();
            }
        } else {
            set(ACCOUNT_FORM_STATE, "failed");
            let message = data
                .and_then(|data| data["error"].as_str())
                .unwrap_or("登记结果未确认，请刷新账号库后重试。");
            set(NOTICE, message);
        }
        return true;
    }
    let Some(detail) = STATE.with(|state| {
        let mut state = state.borrow_mut();
        state
            .pending
            .filter(|(expected, _)| *expected == request)
            .map(|(_, detail)| {
                state.pending = None;
                detail
            })
    }) else {
        return false;
    };
    if detail {
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            if let Some(record) = data.filter(|value| {
                status == 200
                    && value["id"].as_str() == state.selected.as_deref()
                    && value["projectId"].as_str() == state.project.as_deref()
                    && value["items"].is_array()
            }) {
                markup(DETAIL, &render_detail(record));
                state.detail = Some(record.clone());
                if let Some(summary) = state
                    .records
                    .iter_mut()
                    .find(|row| row["id"] == record["id"])
                {
                    if summary["status"] != record["status"] || summary["title"] != record["title"]
                    {
                        summary["status"] = record["status"].clone();
                        summary["title"] = record["title"].clone();
                        markup(LIST, &list(&state));
                    }
                }
            } else {
                state.detail = None;
                markup(DETAIL, &error(data));
            }
        });
        return true;
    }
    let Some(rows) = data.filter(|_| status == 200).and_then(Value::as_array) else {
        markup(LIST, &error(data));
        return true;
    };
    let selected = STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.records = rows.clone();
        if !state.jobs || rows.is_empty() {
            markup(LIST, &list(&state));
            return None;
        }
        Some(
            rows.iter()
                .position(|row| row["id"].as_str() == state.selected.as_deref())
                .unwrap_or(0),
        )
    });
    if let Some(index) = selected {
        select_research_job(index);
    }
    true
}

fn error(value: Option<&Value>) -> String {
    let message = value
        .and_then(|value| value["error"].as_str())
        .unwrap_or("记录读取失败，请刷新后重试。");
    format!("<p role=\"alert\">{}</p>", escape(message))
}

fn label(status: &Value) -> &str {
    match status.as_str() {
        Some("running") => "采集中",
        Some("complete") => "已完成",
        Some("partial") => "部分完成",
        Some("blocked") => "待处理",
        Some("failed") => "失败",
        Some("cancelled") => "已取消",
        _ => "状态待确认",
    }
}

fn list(state: &Research) -> String {
    if state.records.is_empty() {
        return if state.jobs {
            "<p class=\"empty-sessions\">暂无采集记录。</p>"
        } else {
            "<p class=\"empty-sessions\">账号库暂无记录。</p>"
        }
        .into();
    }
    let mut html = String::new();
    if !state.jobs {
        write!(
            html,
            "<div class=\"research-accounts-head\"><strong>关注账号</strong><span>{}</span></div>",
            state.records.len()
        )
        .unwrap();
    }
    html.push_str("<ul>");
    for (index, row) in state.records.iter().enumerate() {
        if state.jobs {
            let title = field(row, "title", "采集记录");
            let selected = row["id"].as_str() == state.selected.as_deref();
            let status = label(&row["status"]);
            let date = field(row, "createdAt", "");
            let date = date.split('T').next().unwrap_or_default();
            write!(html, "<li><button type=\"button\" data-research-job=\"{index}\" aria-pressed=\"{selected}\"><strong>{title}</strong><small>{date} · {status}</small></button></li>").unwrap();
        } else {
            let raw_name = row["name"].as_str().unwrap_or("未命名账号");
            let initial = raw_name.chars().next().map(|c| c.to_string()).unwrap_or_else(|| "账".to_owned());
            let name = escape(raw_name);
            let platform_code = row["platform"].as_str().unwrap_or("xhs");
            let platform = if platform_code == "xhs" {
                "小红书"
            } else {
                "抖音"
            };
            let url = field(row, "url", "");
            let id = field(row, "id", "");
            write!(
                html,
                "<li class=\"research-account\" data-research-account-id=\"{id}\" data-account-name=\"{name}\" data-account-platform=\"{platform}\" data-account-url=\"{url}\" title=\"{url}\"><button type=\"button\" class=\"research-account__btn\" data-research-account-pick=\"{index}\"><span class=\"research-account__avatar\" aria-hidden=\"true\">{}</span><div class=\"research-account__meta\"><strong>{name}</strong><small>{platform}</small></div><span class=\"research-account__cta\">查看数据 ›</span></button></li>",
                escape(&initial)
            )
            .unwrap();
        }
    }
    html.push_str("</ul>");
    html
}

fn render_detail(record: &Value) -> String {
    let title = field(record, "title", "采集记录");
    let message = field(record, "message", "");
    let status = label(&record["status"]);
    let mut html = format!("<h2>{title}</h2><p>{status} · {message}</p>");
    if matches!(record["source"].as_str(), Some("link" | "downloads")) {
        match record["status"].as_str() {
            Some("running") => html.push_str(
                "<button type=\"button\" data-research-action=\"cancel\">停止任务</button>",
            ),
            Some("failed" | "partial" | "cancelled" | "blocked") => html.push_str(
                "<button type=\"button\" data-research-action=\"retry\">重试未完成项</button>",
            ),
            _ => (),
        }
    }
    if let Some(downloads) = record["downloads"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    {
        html.push_str("<h3>下载记录</h3><ul>");
        let owner = record["projectId"]
            .as_str()
            .filter(|id| thread_id(id))
            .zip(record["id"].as_str().filter(|id| thread_id(id)));
        for (row_index, row) in downloads.iter().take(10).enumerate() {
            let title = field(row, "title", "作品");
            let files = row["files"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            let status = match row["status"].as_str() {
                Some("downloaded") => "已保存",
                Some("partial") => "部分保存",
                Some("duplicate") => "重复，已跳过",
                Some("failed") => "未完成",
                Some("pending" | "downloading") if record["status"] == "unknown" => "状态待确认",
                Some("downloading") => "正在下载",
                _ => "待处理",
            };
            write!(html, "<li><strong>{title}</strong> · {status}").unwrap();
            if let Some(message) = row["error"].as_str().filter(|text| !text.is_empty()) {
                write!(html, "<p>{}</p>", escape(message)).unwrap();
            }
            if let Some((project, id)) = owner.filter(|_| !files.is_empty()) {
                html.push_str("<ul>");
                for (file_index, file) in files.iter().take(50).enumerate() {
                    let name = field(file, "name", "下载文件");
                    write!(html, "<li><a href=\"/api/research/projects/{project}/jobs/{id}/downloads/{row_index}/files/{file_index}\" download>{name}</a></li>").unwrap();
                }
                html.push_str("</ul>");
            }
            html.push_str("</li>");
        }
        html.push_str("</ul>");
    }
    if let Some(items) = record["items"].as_array().filter(|items| !items.is_empty()) {
        write!(html, "<button type=\"button\" id=\"research-copy\" data-project=\"{}\" data-job=\"{}\">复制分析材料</button>",
            field(record, "projectId", ""), field(record, "id", "")).unwrap();
        for item in items {
            let title = field(item, "title", "作品");
            let text = field(item, "text", "本次未取得可展示的文字。");
            write!(html, "<article><h3>{title}</h3>").unwrap();
            if ["likesRaw", "savesRaw", "commentsRaw"]
                .iter()
                .any(|name| !item[*name].is_null())
            {
                let likes = metric(item, "likesRaw");
                let saves = metric(item, "savesRaw");
                let comments = metric(item, "commentsRaw");
                write!(html, "<p>点赞 {likes} · 收藏 {saves} · 评论 {comments}</p>").unwrap();
            }
            let source = field(item, "url", "");
            if source.starts_with("https://") || source.starts_with("http://") {
                write!(html, "<p class=\"research-source\"><a href=\"{source}\" title=\"{source}\" target=\"_blank\" rel=\"noopener noreferrer\" data-research-source data-project=\"{}\" data-job=\"{}\">来源链接 ↗</a></p>",
                    field(record, "projectId", ""), field(record, "id", "")).unwrap();
            }
            write!(html, "<pre>{text}</pre>").unwrap();
            if let Some(rows) = item["comments"].as_array().filter(|rows| !rows.is_empty()) {
                write!(
                    html,
                    "<details><summary>{} 条评论样本</summary>",
                    rows.len()
                )
                .unwrap();
                render_comments(&mut html, rows, 0);
                html.push_str("</details>");
            }
            html.push_str("</article>");
        }
    }
    html
}

fn render_comments(html: &mut String, rows: &[Value], depth: usize) {
    html.push_str("<ol>");
    for row in rows {
        let author = field(row, "author", "未提供作者");
        let time = field(row, "time", "");
        let text = field(row, "text", "");
        write!(html, "<li><strong>{author}</strong> {time}<p>{text}</p>").unwrap();
        if depth < 8 {
            if let Some(replies) = row["replies"].as_array().filter(|rows| !rows.is_empty()) {
                render_comments(html, replies, depth + 1);
            }
        }
        html.push_str("</li>");
    }
    html.push_str("</ol>");
}

fn field(value: &Value, name: &str, default: &str) -> String {
    escape(
        value[name]
            .as_str()
            .filter(|text| !text.is_empty())
            .unwrap_or(default),
    )
}

fn metric(item: &Value, name: &str) -> String {
    if item[name].is_number() {
        item[name].to_string()
    } else {
        field(item, name, "未取得")
    }
}

fn markup(target: u32, html: &str) {
    unsafe { set_markup(target, html.as_ptr(), html.len()) }
}

fn set(target: u32, text: &str) {
    unsafe { set_text(target, text.as_ptr(), text.len()) }
}

#[no_mangle]
pub extern "C" fn copy_research_material() {
    STATE.with(|state| {
        let state = state.borrow();
        let Some(record) = &state.detail else { return; };
        if let Some(text) = crate::research_material::analysis_text(record) {
            unsafe { set_text(CLIPBOARD, text.as_ptr(), text.len()) };
        }
    });
}
