use super::{
    get, next_request, selected_thread, set_markup,
    transcript::{escape, url_value},
};
use serde_json::Value;
use std::{cell::RefCell, fmt::Write};

const CONTENT: u32 = 97;

#[derive(Default)]
struct Page {
    thread: String,
    turn: String,
    items: Vec<Value>,
    next: Option<String>,
    pending: Option<u32>,
    started: bool,
    failed: bool,
}

thread_local! {
    static STATE: RefCell<Page> = RefCell::new(Page::default());
}

#[no_mangle]
pub unsafe extern "C" fn open_conversation_process(ptr: *mut u8, len: usize) -> bool {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let (Some(thread), Ok(turn)) = (selected_thread(), std::str::from_utf8(&bytes)) else {
        return false;
    };
    if turn.is_empty() || turn.len() > 512 || turn.chars().any(char::is_control) {
        return false;
    }
    STATE.with(|state| {
        state.replace(Page {
            thread,
            turn: turn.into(),
            ..Page::default()
        })
    });
    load_conversation_process();
    true
}

#[no_mangle]
pub extern "C" fn close_conversation_process() {
    STATE.with(|state| state.replace(Page::default()));
    unsafe { set_markup(CONTENT, "".as_ptr(), 0) };
}

#[no_mangle]
pub extern "C" fn load_conversation_process() {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.turn.is_empty()
            || state.pending.is_some()
            || (state.started && state.next.is_none())
        {
            return;
        }
        let mut path = format!(
            "/api/conversations/{}/process?turnId={}",
            state.thread,
            url_value(&state.turn)
        );
        if let Some(cursor) = state.next.as_deref() {
            write!(path, "&cursor={}", url_value(cursor)).unwrap();
        }
        let request = next_request();
        state.pending = Some(request);
        state.failed = false;
        state.render();
        unsafe { get(path.as_ptr(), path.len(), request) };
    });
}

pub(super) fn receive(request: u32, status: u32, value: Option<&Value>) -> bool {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending != Some(request) {
            return false;
        }
        state.pending = None;
        if let Some(page) = value.filter(|page| {
            status == 200
                && page["threadId"] == state.thread
                && page["turnId"] == state.turn
                && page["items"].is_array()
                && (page["nextCursor"].is_null()
                    || page["nextCursor"].as_str() != state.next.as_deref())
        }) {
            for item in page["items"].as_array().unwrap() {
                if item["id"].is_string()
                    && !state.items.iter().any(|other| other["id"] == item["id"])
                {
                    state.items.push(item.clone());
                }
            }
            state.next = page["nextCursor"].as_str().map(str::to_owned);
            state.started = true;
        } else {
            state.failed = true;
        }
        state.render();
        true
    })
}

impl Page {
    fn render(&self) {
        let mut html = String::new();
        if !self.items.is_empty() {
            html.push_str("<ol>");
        }
        for item in &self.items {
            let title = match item["kind"].as_str() {
                Some("commandExecution") => "运行命令",
                Some("fileChange") => "修改文件",
                Some("mcpToolCall" | "dynamicToolCall") => "调用工具",
                Some("collabAgentToolCall") => "协作任务",
                Some("webSearch") => "网页搜索",
                Some("imageGeneration") => "生成图片",
                Some("imageView") => "读取图片",
                _ => continue,
            };
            write!(html, "<li><strong>{title}</strong>").unwrap();
            if let Some(name) = item["name"].as_str() {
                write!(html, "　{}", escape(name)).unwrap();
            }
            let status = match item["status"].as_str() {
                Some("inProgress") => "进行中",
                Some("completed") => "完成",
                Some("returned") => "已返回结果",
                Some("failed") => "失败",
                Some("declined") => "已拒绝",
                Some("interrupted" | "cancelled") => "已中断",
                _ => "",
            };
            if !status.is_empty() {
                write!(html, "　{status}").unwrap();
            }
            if let Some(exit) = item["exitCode"].as_i64() {
                write!(html, "　退出码 {exit}").unwrap();
            }
            if let Some(duration) = item["durationMs"].as_u64() {
                write!(html, "　{duration} ms").unwrap();
            }
            for file in item["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                write!(html, "<div><code>{}</code></div>", escape(file)).unwrap();
            }
            html.push_str("</li>");
        }
        if !self.items.is_empty() {
            html.push_str("</ol>");
        }
        if self.pending.is_some() {
            html.push_str("<p role=\"status\">正在读取执行明细…</p>");
        } else if self.failed {
            html.push_str("<p role=\"alert\">执行明细读取失败。</p><button type=\"button\" data-process-next>重试</button>");
        } else if self.next.is_some() {
            html.push_str("<button type=\"button\" data-process-next=\"more\">读取更多</button>");
        } else if self.items.is_empty() {
            html.push_str("<p>暂无已记录的工具执行。</p>");
        }
        unsafe { set_markup(CONTENT, html.as_ptr(), html.len()) };
    }
}
