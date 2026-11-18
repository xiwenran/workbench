use super::{
    get, next_request, post, selected_thread, set_markup, set_text,
    transcript::{escape, url_value},
};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

const LIST: u32 = 26;
const DETAIL: u32 = 27;
const SAVE_NOTICE: u32 = 28;

#[derive(Default)]
struct History {
    list_request: Option<u32>,
    detail_request: Option<u32>,
    confirmation: Option<(u32, usize)>,
    selected: Option<usize>,
    records: Vec<Value>,
    errors: Vec<String>,
}

thread_local! {
    static STATE: RefCell<History> = RefCell::new(History::default());
    static SAVING_REPLY: RefCell<Option<(u32, String)>> = const { RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn open_history() {
    if STATE.with(|state| state.borrow().confirmation.is_some()) {
        return;
    }
    let request = next_request();
    STATE.with(|state| {
        *state.borrow_mut() = History {
            list_request: Some(request),
            ..Default::default()
        }
    });
    markup(LIST, "<p role=\"status\">正在读取记录…</p>");
    markup(DETAIL, "");
    request_get("/api/history", request);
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
    request_post(
        "/api/history/save-reply",
        &json!({"threadId":thread,"turnId":turn,"itemId":item}),
        request,
    );
}

#[no_mangle]
pub extern "C" fn confirm_history() {
    let request = next_request();
    let pending = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.confirmation.is_some() {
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
        let query = item_query(state.records.get(index)?)?;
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
            if records.is_empty() {
                render_list();
            } else {
                select_history(0);
            }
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
        if state.records.is_empty() {
            html.push_str("<p>暂无创作记录。</p>");
        } else {
            html.push_str("<ul>");
            for (index, item) in state.records.iter().enumerate() {
                let title = text(item, "title");
                let project = text(item, "projectName");
                let selected = if state.selected == Some(index) { "true" } else { "false" };
                let state = if item["status"] == "confirmed" { "已确认成品" } else { "草稿" };
                write!(html, "<li><button type=\"button\" data-history-index=\"{index}\" aria-pressed=\"{selected}\"><strong>{title}</strong><small>{project} · {state}</small></button></li>").unwrap();
            }
            html.push_str("</ul>");
        }
        html
    });
    markup(LIST, &html);
}

fn render_detail(data: &Value) {
    let item = &data["item"];
    let Some(query) = item_query(item) else {
        return;
    };
    let title = text(item, "title");
    let tool = text(item, "tool");
    let timestamp = item["timestamp"].as_u64().unwrap_or_default();
    let mut content = format!("<header><h2>{title}</h2><p>{tool} · <time data-history-date=\"{timestamp}\"></time></p></header>");
    if item["status"] != "confirmed" {
        content.push_str("<button type=\"button\" data-confirm-history>确认成品</button>");
    }
    if let Some(body) = data["text"].as_str() {
        write!(content, "<pre>{}</pre>", escape(body)).unwrap();
    }
    if let Some(message) = data["previewError"].as_str() {
        write!(content, "<p role=\"status\">{}</p>", escape(message)).unwrap();
    }
    for file in item["files"].as_array().into_iter().flatten() {
        let Some(name) = file["name"].as_str() else {
            continue;
        };
        let path = escape(&format!(
            "/api/history/file?{query}&name={}",
            url_value(name)
        ));
        let name = escape(name);
        if file["image"] == true {
            write!(content, "<figure><img src=\"{path}\" alt=\"{name}\" loading=\"lazy\"><figcaption><a href=\"{path}&amp;download=1\" download>下载 {name}</a></figcaption></figure>").unwrap();
        } else {
            write!(
                content,
                "<p><a href=\"{path}&amp;download=1\" download>下载 {name}</a></p>"
            )
            .unwrap();
        }
    }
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
