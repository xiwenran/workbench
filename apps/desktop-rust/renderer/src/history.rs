use super::{
    get, next_request, set_markup,
    transcript::{escape, url_value},
};
use serde_json::Value;
use std::{cell::RefCell, fmt::Write};

const LIST: u32 = 26;
const DETAIL: u32 = 27;

#[derive(Default)]
struct History {
    list_request: Option<u32>,
    detail_request: Option<u32>,
    selected: Option<usize>,
    records: Vec<Value>,
    errors: Vec<String>,
}

thread_local! {
    static STATE: RefCell<History> = RefCell::new(History::default());
}

#[no_mangle]
pub extern "C" fn open_history() {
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
