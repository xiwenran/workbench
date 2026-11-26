use super::{
    get, next_request, post, selected_thread, set_markup, set_text,
    transcript::{escape, url_value},
};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
};

const LIST: u32 = 26;
const DETAIL: u32 = 27;
const SAVE_NOTICE: u32 = 28;
const TOOLS: u32 = 29;

#[derive(Default)]
struct History {
    list_request: Option<u32>,
    detail_request: Option<u32>,
    confirmation: Option<(u32, usize)>,
    continuing: Option<(u32, usize)>,
    continuation_attempts: BTreeMap<(String, String), String>,
    selected: Option<usize>,
    records: Vec<Value>,
    errors: Vec<String>,
    since: u64,
    tool: String,
}

thread_local! {
    static STATE: RefCell<History> = RefCell::new(History::default());
    static SAVING_REPLY: RefCell<Option<(u32, String)>> = const { RefCell::new(None) };
    static CONTINUED: RefCell<Option<Value>> = const { RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn open_history() {
    if STATE.with(|state| {
        let state = state.borrow();
        state.confirmation.is_some() || state.continuing.is_some()
    }) {
        return;
    }
    let request = next_request();
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.list_request = Some(request);
        state.detail_request = None;
        state.selected = None;
        state.records.clear();
        state.errors.clear();
    });
    markup(LIST, "<p role=\"status\">正在读取记录…</p>");
    markup(DETAIL, "");
    request_get("/api/history", request);
}

#[no_mangle]
pub unsafe extern "C" fn filter_history(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let (Some(tool), Some(since)) = (input["tool"].as_str(), input["since"].as_u64()) else {
        return;
    };
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.since = since;
        state.tool = tool.to_owned();
    });
    apply_filters();
}

fn visible(state: &History, item: &Value) -> bool {
    (state.tool.is_empty() || item["tool"] == state.tool)
        && item["timestamp"].as_u64().unwrap_or(0) >= state.since
}

fn apply_filters() {
    let next = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.list_request.is_some() {
            return None;
        }
        if state
            .selected
            .is_some_and(|index| visible(&state, &state.records[index]))
        {
            return Some((state.selected, false));
        }
        state.selected = None;
        state.detail_request = None;
        Some((
            state.records.iter().position(|item| visible(&state, item)),
            true,
        ))
    });
    match next {
        Some((Some(index), true)) => select_history(index),
        Some((None, _)) => {
            render_list();
            markup(DETAIL, "");
        }
        Some(_) => render_list(),
        None => (),
    }
}

#[no_mangle]
pub unsafe extern "C" fn continue_history(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(proposed) = std::str::from_utf8(&bytes) else {
        return;
    };
    let request = next_request();
    let input = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.continuing.is_some() || state.confirmation.is_some() {
            return None;
        }
        let index = state.selected?;
        let item = state.records.get(index)?;
        let project = item["projectId"].as_str()?.to_owned();
        let id = item["id"].as_str()?.to_owned();
        if id.starts_with("visual:") || !super::thread_id(proposed) {
            return None;
        }
        let submission = state
            .continuation_attempts
            .entry((project.clone(), id.clone()))
            .or_insert_with(|| proposed.to_owned())
            .clone();
        let body = json!({"projectId":project,"id":id,"requestId":submission});
        state.continuing = Some((request, index));
        state.detail_request = None;
        Some(body)
    });
    if let Some(input) = input {
        markup(DETAIL, "<p role=\"status\">正在打开编辑会话…</p>");
        request_post("/api/history/continue", &input, request);
    }
}

#[no_mangle]
pub extern "C" fn open_history_conversation() -> bool {
    let Some(history) = CONTINUED.with(|state| state.borrow_mut().take()) else {
        return false;
    };
    open_project_conversation(history)
}

#[no_mangle]
pub unsafe extern "C" fn open_mobile_conversation(ptr: *mut u8, len: usize) -> bool {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    serde_json::from_slice::<Value>(&bytes).is_ok_and(open_project_conversation)
}

pub(super) fn open_project_conversation(history: Value) -> bool {
    let Some(thread) = history["thread"]["id"]
        .as_str()
        .filter(|id| super::thread_id(id))
    else {
        return false;
    };
    super::COMPOSER.with(|composer| {
        let mut composer = composer.borrow_mut();
        composer.restore(&json!({(thread):history["draftState"]}));
        composer.update(thread, &history);
    });
    super::request_thread(thread);
    true
}

#[no_mangle]
pub unsafe extern "C" fn save_history_reply(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let (Some(thread), Ok(data)) = (selected_thread(), serde_json::from_slice::<Value>(&bytes))
    else {
        return;
    };
    let (Some(turn), Some(item)) = (data["turnId"].as_str(), data["itemId"].as_str()) else {
        return;
    };
    let request = next_request();
    if !SAVING_REPLY.with(|state| {
        let mut state = state.borrow_mut();
        if state.is_some() {
            return false;
        }
        *state = Some((request, thread.clone()));
        true
    }) {
        return;
    }
    save_notice("正在保存这段文字…");
    let mut input = json!({"threadId":thread,"turnId":turn,"itemId":item});
    if let Some(before) = super::conversation_pages::before_for_turn(&thread, turn) {
        input["before"] = before.into();
    }
    request_post(
        "/api/history/save-reply",
        &input,
        request,
    );
}

#[no_mangle]
pub extern "C" fn confirm_history() {
    let request = next_request();
    let pending = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.confirmation.is_some() || state.continuing.is_some() {
            return None;
        }
        let index = state.selected?;
        let item = state.records.get(index)?;
        if item["status"] == "confirmed" {
            return None;
        }
        let body = json!({"projectId":item["projectId"].as_str()?,"id":item["id"].as_str()?});
        state.confirmation = Some((request, index));
        state.detail_request = None;
        Some(body)
    });
    if let Some(body) = pending {
        markup(DETAIL, "<p role=\"status\">正在确认成品…</p>");
        request_post("/api/history/confirm", &body, request);
    }
}

#[no_mangle]
pub extern "C" fn select_history(index: usize) {
    let request = next_request();
    let path = STATE.with(|state| {
        let mut state = state.borrow_mut();
        let item = state
            .records
            .get(index)
            .filter(|item| visible(&state, item))?;
        let query = item_query(item)?;
        state.selected = Some(index);
        state.detail_request = Some(request);
        Some(format!("/api/history/detail?{query}"))
    });
    if let Some(path) = path {
        render_list();
        markup(DETAIL, "<p role=\"status\">正在读取成品…</p>");
        request_get(&path, request);
    }
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    if receive_change(request, status, data) {
        return true;
    }
    let target = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.list_request == Some(request) {
            state.list_request = None;
            Some(LIST)
        } else if state.detail_request == Some(request) {
            state.detail_request = None;
            Some(DETAIL)
        } else {
            None
        }
    });
    let Some(target) = target else {
        return false;
    };
    if target == LIST {
        if let Some(records) = data
            .filter(|_| status == 200)
            .and_then(|row| row["items"].as_array())
        {
            STATE.with(|state| {
                let mut state = state.borrow_mut();
                state.records = records.clone();
                state.errors = data
                    .and_then(|data| data["errors"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|row| row.as_str().map(str::to_owned))
                    .collect();
            });
            render_tools();
            apply_filters();
        } else {
            error(LIST, data, "无法读取创作记录。", true);
        }
    } else if let Some(item) = data.filter(|data| status == 200 && data["item"].is_object()) {
        render_detail(item);
    } else {
        error(DETAIL, data, "无法读取成品。", false);
    }
    true
}

fn receive_change(request: u32, status: u32, data: Option<&Value>) -> bool {
    let continuing = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state
            .continuing
            .is_some_and(|(pending, _)| pending == request)
        {
            state
                .continuing
                .take()
                .map(|(_, index)| (index, state.selected == Some(index)))
        } else {
            None
        }
    });
    if let Some((index, selected)) = continuing {
        if let Some(data) = data.filter(|data| {
            status == 200
                && data["thread"]["id"].is_string()
                && data["link"]["rustReadOnly"] == true
                && data["draftState"]["draft"].is_string()
        }) {
            STATE.with(|state| {
                let mut state = state.borrow_mut();
                if let Some(key) = state.records.get(index).and_then(|item| {
                    Some((
                        item["projectId"].as_str()?.to_owned(),
                        item["id"].as_str()?.to_owned(),
                    ))
                }) {
                    state.continuation_attempts.remove(&key);
                }
            });
            CONTINUED.with(|state| state.replace(Some(data.clone())));
        } else if selected {
            error(DETAIL, data, "未能打开编辑会话，请重新打开原记录。", false);
        }
        return true;
    }
    let saved_thread = SAVING_REPLY.with(|state| {
        let mut state = state.borrow_mut();
        if state
            .as_ref()
            .is_some_and(|(pending, _)| *pending == request)
        {
            state.take().map(|(_, thread)| thread)
        } else {
            None
        }
    });
    if let Some(thread) = saved_thread {
        if selected_thread().as_deref() == Some(thread.as_str()) {
            if let Some(name) = data
                .filter(|_| status == 200)
                .and_then(|data| data["item"]["projectName"].as_str())
            {
                save_notice(&format!("已保存到「{name}」的创作记录。"));
            } else {
                save_notice(
                    data.and_then(|data| data["error"].as_str())
                        .unwrap_or("保存结果未确认，请在创作记录中查看。"),
                );
            }
        }
        return true;
    }
    let pending = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state
            .confirmation
            .is_some_and(|(pending, _)| pending == request)
        {
            state
                .confirmation
                .take()
                .map(|(_, index)| (index, state.selected == Some(index)))
        } else {
            None
        }
    });
    let Some((index, selected)) = pending else {
        return false;
    };
    if let Some(data) = data.filter(|data| status == 200 && data["item"]["status"] == "confirmed") {
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            state.records[index] = data["item"].clone();
            if selected {
                state.detail_request = None;
            }
        });
        render_list();
        if selected {
            render_detail(data);
        }
    } else if selected {
        error(DETAIL, data, "确认状态未回读，请重新打开记录。", false);
    }
    true
}

fn render_list() {
    let html = STATE.with(|state| {
        let state = state.borrow();
        let mut html = String::new();
        for error in &state.errors {
            write!(html, "<p role=\"alert\">{}</p>", escape(error)).unwrap();
        }
        if !state.records.iter().any(|item| visible(&state, item)) {
            html.push_str(if state.records.is_empty() {
                "<p>暂无创作记录。</p>"
            } else {
                "<p>没有符合当前筛选的记录。</p>"
            });
        } else {
            html.push_str("<ul>");
            for (index, item) in state.records.iter().enumerate() {
                if !visible(&state, item) { continue; }
                let raw_title = item["title"].as_str().unwrap_or_default();
                let display_title = escape(tool_label(raw_title));
                let project = text(item, "projectName");
                let selected = if state.selected == Some(index) { "true" } else { "false" };
                let confirmed = item["status"] == "confirmed";
                let badge = if confirmed {
                    "<span class=\"history-badge is-confirmed\">已确认</span>"
                } else {
                    "<span class=\"history-badge\">草稿</span>"
                };
                let thumb = item_query(item)
                    .and_then(|q| {
                        item["files"]
                            .as_array()?
                            .iter()
                            .find(|f| f["image"] == true)
                            .and_then(|f| f["name"].as_str())
                            .map(|name| format!("/api/history/file?{q}&name={}", url_value(name)))
                    })
                    .map(|src| format!("<span class=\"history-row__thumb\"><img src=\"{}\" alt=\"\" loading=\"lazy\"></span>", escape(&src)))
                    .unwrap_or_else(|| "<span class=\"history-row__thumb history-row__thumb--icon\">📄</span>".to_owned());
                write!(html, "<li><button type=\"button\" class=\"history-row-btn\" data-history-index=\"{index}\" aria-pressed=\"{selected}\">{thumb}<span class=\"history-row__main\"><span class=\"history-row__head\"><strong>{display_title}</strong>{badge}</span><small>{project}</small></span></button></li>").unwrap();
            }
            html.push_str("</ul>");
        }
        html
    });
    markup(LIST, &html);
}

fn render_tools() {
    let html = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if !state.records.iter().any(|item| item["tool"] == state.tool) {
            state.tool.clear();
        }
        let mut html = "<option value=\"\">全部工具</option>".to_owned();
        let tools: BTreeSet<_> = state
            .records
            .iter()
            .filter_map(|item| item["tool"].as_str())
            .collect();
        for tool in tools {
            let selected = if tool == state.tool { " selected" } else { "" };
            let value = escape(tool);
            let label = escape(tool_label(tool));
            write!(html, "<option value=\"{value}\"{selected}>{label}</option>").unwrap();
        }
        html
    });
    markup(TOOLS, &html);
}

fn render_detail(data: &Value) {
    let item = &data["item"];
    let Some(query) = item_query(item) else {
        return;
    };
    let raw_title = item["title"].as_str().unwrap_or_default();
    let title = escape(tool_label(raw_title));
    let tool = escape(tool_label(item["tool"].as_str().unwrap_or_default()));
    let project = text(item, "projectName");
    let timestamp = item["timestamp"].as_u64().unwrap_or_default();
    let confirmed = item["status"] == "confirmed";
    let status_text = if confirmed { "已确认成品" } else { "草稿" };
    let files = item["files"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let image_count = files.iter().filter(|f| f["image"] == true).count();

    let mut content = String::from("<div class=\"history-preview-grid\"><div class=\"history-preview-media\">");
    if let Some(body) = data["text"].as_str() {
        write!(content, "<pre class=\"history-preview-text\">{}</pre>", escape(body)).unwrap();
    }
    if let Some(message) = data["previewError"].as_str() {
        write!(content, "<p role=\"status\">{}</p>", escape(message)).unwrap();
    }
    content.push_str("<p data-history-reveal-status role=\"status\" hidden></p>");
    for file in files {
        let Some(name) = file["name"].as_str() else {
            continue;
        };
        let path = escape(&format!(
            "/api/history/file?{query}&name={}",
            url_value(name)
        ));
        let name = escape(name);
        let reveal = format!("<button type=\"button\" data-reveal-history-file data-project=\"{}\" data-item=\"{}\" data-name=\"{name}\" hidden>在访达中显示</button>",
            text(item, "projectId"), text(item, "id"));
        if file["image"] == true {
            write!(content, "<figure><img src=\"{path}\" alt=\"{name}\" loading=\"lazy\"><figcaption><a href=\"{path}&amp;download=1\" download>下载 {name}</a> {reveal}</figcaption></figure>").unwrap();
        } else {
            write!(
                content,
                "<p class=\"history-file-row\"><a href=\"{path}&amp;download=1\" download>下载 {name}</a> {reveal}</p>"
            )
            .unwrap();
        }
    }
    content.push_str("</div><section class=\"history-info\"><div class=\"history-info__head\">");
    write!(content, "<div><h3>{title}</h3><p class=\"history-info__meta\">{tool} · <time data-history-date=\"{timestamp}\"></time> · {status_text}</p></div><div class=\"history-detail__actions\">").unwrap();
    if item["id"]
        .as_str()
        .is_some_and(|id| !id.starts_with("visual:"))
    {
        content.push_str("<button type=\"button\" class=\"btn-primary\" data-continue-history>继续编辑</button>");
    } else if item["tool"]
        .as_str()
        .and_then(super::visual_catalog::find)
        .is_some()
    {
        write!(content, "<button type=\"button\" class=\"btn-primary\" data-visual-history data-project=\"{}\" data-item=\"{}\">继续编辑</button>",
            text(item, "projectId"), text(item, "id")).unwrap();
    }
    if item["id"] != "normalized" {
        write!(content, "<button type=\"button\" class=\"btn-danger\" data-history-trash data-project=\"{}\" data-item=\"{}\">移入废纸篓</button>",
            text(item, "projectId"), text(item, "id")).unwrap();
    }
    content.push_str("</div></div><section class=\"history-facts-card\"><h4>生成说明</h4><dl class=\"history-facts\">");
    write!(content, "<div><dt>工具</dt><dd>{tool}</dd></div><div><dt>项目</dt><dd>{project}</dd></div><div><dt>状态</dt><dd>{status_text}</dd></div>").unwrap();
    if image_count > 0 {
        write!(content, "<div><dt>张数</dt><dd>{image_count} 张</dd></div>").unwrap();
    }
    content.push_str("</dl><div class=\"history-detail__actions history-facts-card__actions\">");
    if !confirmed {
        content.push_str("<button type=\"button\" data-confirm-history>确认成品</button>");
    }
    if image_count > 0
        && item["id"].as_str().is_some_and(|id| id.starts_with("visual:") || id.starts_with("text-tool::"))
    {
        write!(content, "<button type=\"button\" data-local-publishing-draft data-project=\"{}\" data-artifact=\"{}\">整理本地草稿</button>",
            text(item, "projectId"), text(item, "id")).unwrap();
    }
    content.push_str("</div></section></section></div>");
    markup(DETAIL, &content);
}

fn item_query(item: &Value) -> Option<String> {
    Some(format!(
        "projectId={}&id={}",
        url_value(item["projectId"].as_str()?),
        url_value(item["id"].as_str()?)
    ))
}

fn text(item: &Value, field: &str) -> String {
    escape(item[field].as_str().unwrap_or_default())
}

fn tool_label(tool: &str) -> &str {
    match tool {
        "tuyan-cards" | "baoyu-xhs-images" => "小红书卡片",
        "tuyan-infographic" | "baoyu-infographic" => "信息图",
        "tuyan-cover" | "baoyu-cover-image" => "封面图",
        "tuyan-comic" | "baoyu-comic" => "知识漫画",
        "tuyan-illustration" | "baoyu-article-illustrator" => "文章配图",
        "tuyan-slides" | "baoyu-slide-deck" => "PPT 幻灯片",
        "ai-image" | "baoyu-image-gen" => "AI 生图",
        "translate" => "翻译",
        "format" => "整理排版",
        "html" => "转网页 HTML",
        "url-to-markdown" => "网页转 Markdown",
        "youtube" => "YouTube 字幕",
        "images" => "图片压缩",
        _ => tool,
    }
}

fn request_get(path: &str, request: u32) {
    unsafe { get(path.as_ptr(), path.len(), request) }
}

fn request_post(path: &str, body: &Value, request: u32) {
    let body = body.to_string();
    unsafe {
        post(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        )
    }
}

pub(super) fn save_notice(message: &str) {
    unsafe { set_text(SAVE_NOTICE, message.as_ptr(), message.len()) }
}

fn markup(target: u32, value: &str) {
    unsafe { set_markup(target, value.as_ptr(), value.len()) }
}

fn error(target: u32, data: Option<&Value>, fallback: &str, retry: bool) {
    let message = data
        .and_then(|data| data["error"].as_str())
        .unwrap_or(fallback);
    let retry_button = if retry {
        "<button type=\"button\" data-reload-history>重新读取</button>"
    } else {
        ""
    };
    markup(
        target,
        &format!("<p role=\"alert\">{}</p>{retry_button}", escape(message)),
    );
}
