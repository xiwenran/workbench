use super::{get, next_request, post, set_markup, transcript::escape};
use serde_json::Value;
use std::{cell::Cell, fmt::Write};

const PANEL: u32 = 91;
const STATUS: &str = "/api/wechat-chat-import/status";

thread_local! {
    static PENDING: Cell<Option<u32>> = const { Cell::new(None) };
}

#[no_mangle]
pub extern "C" fn load_wechat_import_status() {
    PENDING.with(|pending| {
        if pending.get().is_some() {
            return;
        }
        let id = next_request();
        pending.set(Some(id));
        render("<p role=\"status\">正在读取微信接收记录…</p>", false, false);
        unsafe { get(STATUS.as_ptr(), STATUS.len(), id) };
    });
}

#[no_mangle]
pub extern "C" fn scan_wechat_import_directory() {
    PENDING.with(|pending| {
        if pending.get().is_some() {
            return;
        }
        let id = next_request();
        pending.set(Some(id));
        render("<p role=\"status\">正在检查微信接收目录…</p>", false, false);
        let path = "/api/wechat-chat-import/scan";
        unsafe { post(path.as_ptr(), path.len(), b"{}".as_ptr(), 2, id) };
    });
}

#[no_mangle]
pub extern "C" fn close_wechat_import_status() {
    PENDING.with(|pending| pending.set(None));
    unsafe { set_markup(PANEL, b"".as_ptr(), 0) };
}

pub(super) fn receive(request: u32, status: u32, reply: Option<&Value>) -> bool {
    if !PENDING.with(|pending| {
        if pending.get() != Some(request) {
            return false;
        }
        pending.set(None);
        true
    }) {
        return false;
    }

    let Some(value) = reply.filter(|data| status == 200 && data["tasks"].is_array()) else {
        let error = reply
            .and_then(|row| row["error"].as_str())
            .unwrap_or("微信接收记录暂不可读取。");
        render(
            &format!(
                "<p role=\"alert\" class=\"directory-notice\">{}</p>",
                escape(error)
            ),
            true,
            false,
        );
        return true;
    };
    let mut content = String::new();
    if value["supported"] == false {
        content.push_str("<p>系统分享接收适用于 macOS。</p>");
    }
    if value["previouslyEnabled"] == true && value["enabled"] != true {
        content.push_str("<p>旧版接收已开启，当前可查看已有记录。</p>");
    } else if value["previouslyEnabled"] == false {
        content.push_str("<p>旧版接收已关闭。</p>");
    }
    if let Some(tasks) = value["tasks"].as_array().filter(|rows| !rows.is_empty()) {
        content.push_str("<ul aria-label=\"微信接收记录\">");
        for task in tasks {
            let when = escape(task["receivedAt"].as_str().unwrap_or_default());
            let state = label(task["state"].as_str().unwrap_or_default());
            write!(
                content,
                "<li><time datetime=\"{when}\" data-wechat-received>{when}</time> · {state}"
            )
            .unwrap();
            if let Some(count) = task["files"].as_u64().filter(|count| *count > 0) {
                write!(content, " · {count} 个文件").unwrap();
            }
            if let Some(thread) = task["threadId"].as_str() {
                write!(
                    content,
                    " <button type=\"button\" data-wechat-thread=\"{}\">打开原会话</button>",
                    escape(thread)
                )
                .unwrap();
            }
            content.push_str("</li>");
        }
        content.push_str("</ul>");
    } else {
        content.push_str("<p>暂无微信接收记录。</p>");
    }
    render(&content, true, value["canScan"] == true);
    true
}

fn render(content: &str, refresh: bool, scan: bool) {
    let mut html = format!("<section class=\"settings-card\" aria-labelledby=\"wechat-import-title\"><h2 id=\"wechat-import-title\">微信聊天导入</h2>{content}");
    if refresh {
        html.push_str("<div class=\"dialog-actions\"><button type=\"button\" data-wechat-refresh>刷新记录</button>");
        if scan {
            html.push_str("<button type=\"button\" data-wechat-scan>检查接收目录</button>");
        }
        html.push_str("</div>");
    }
    html.push_str("</section>");
    unsafe { set_markup(PANEL, html.as_ptr(), html.len()) };
}

fn label(state: &str) -> &'static str {
    match state {
        "received" => "已接收",
        "waiting" => "等待连接",
        "needs_answer" => "待回复身份",
        "replied" => "已分析",
        "failed" => "处理失败",
        "duplicate" => "重复记录",
        _ => "待核对",
    }
}
