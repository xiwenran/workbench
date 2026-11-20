use super::{get, next_request, set_markup, set_text, transcript::escape};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::Value;
use std::{cell::RefCell, fmt::Write};

const CONTROL: u32 = 94;
const CONTENT: u32 = 95;

#[derive(Default)]
struct Panel {
    cwd: String,
    pending: Option<u32>,
}

thread_local! {
    static PANEL: RefCell<Panel> = RefCell::new(Panel::default());
}

pub(super) fn context(value: Option<&str>) {
    PANEL.with(|state| {
        let mut state = state.borrow_mut();
        let cwd = value.filter(|path| !path.is_empty()).unwrap_or_default();
        if cwd != state.cwd {
            state.cwd = cwd.into();
            state.pending = None;
        }
        let flag = if cwd.is_empty() { "" } else { "ready" };
        unsafe { set_text(CONTROL, flag.as_ptr(), flag.len()) };
    });
}

#[no_mangle]
pub extern "C" fn load_workspace_environment() -> bool {
    PANEL.with(|state| {
        let mut state = state.borrow_mut();
        if state.cwd.is_empty() {
            return false;
        }
        if state.pending.is_some() {
            return true;
        }
        let path = format!(
            "/api/workspace/environment?cwd={}",
            utf8_percent_encode(&state.cwd, NON_ALPHANUMERIC)
        );
        let request = next_request();
        state.pending = Some(request);
        show("<p role=\"status\">正在读取工作目录…</p>");
        unsafe { get(path.as_ptr(), path.len(), request) };
        true
    })
}

#[no_mangle]
pub extern "C" fn close_workspace_environment() {
    PANEL.with(|state| state.borrow_mut().pending = None);
    show("");
}

pub(super) fn receive(request: u32, status: u32, response: Option<&Value>) -> bool {
    PANEL.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending != Some(request) {
            return false;
        }
        state.pending = None;
        let markup =
            if let Some(data) = response.filter(|data| status == 200 && data["git"].is_boolean()) {
                render(data)
            } else {
                let message = response
                    .and_then(|data| data["error"].as_str())
                    .unwrap_or("工作目录暂不可读取。");
                format!(
                    "<p role=\"alert\" class=\"directory-notice\">{}</p>",
                    escape(message)
                )
            };
        show(&markup);
        true
    })
}

fn show(markup: &str) {
    unsafe { set_markup(CONTENT, markup.as_ptr(), markup.len()) };
}

fn render(data: &Value) -> String {
    let mut html = format!(
        "<p class=\"directory-notice\">{}</p>",
        escape(data["cwd"].as_str().unwrap_or_default())
    );
    if data["git"] != true {
        html.push_str("<p>此目录暂无 Git 仓库。</p>");
        return html;
    }
    let branch = if data["detached"] == true {
        "分离 HEAD"
    } else {
        data["branch"].as_str().unwrap_or_default()
    };
    write!(html, "<p>当前分支　<strong>{}</strong></p>", escape(branch)).unwrap();
    if let Some(upstream) = data["upstream"].as_str().filter(|value| !value.is_empty()) {
        write!(
            html,
            "<p>上游 {} · 领先 {} · 落后 {}</p>",
            escape(upstream),
            data["ahead"].as_u64().unwrap_or_default(),
            data["behind"].as_u64().unwrap_or_default()
        )
        .unwrap();
    }
    let changed = data["changedFiles"].as_u64().unwrap_or_default();
    let files = data["files"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if files.is_empty() {
        html.push_str("<p>暂无本地改动。</p>");
    } else {
        write!(
            html,
            "<details><summary>{changed} 个变更文件 · 新增 {} 行 · 删除 {} 行</summary><ul>",
            data["insertions"].as_u64().unwrap_or_default(),
            data["deletions"].as_u64().unwrap_or_default()
        )
        .unwrap();
        for file in files {
            write!(
                html,
                "<li><code>{}</code> {}</li>",
                escape(file["status"].as_str().unwrap_or_default()),
                escape(file["path"].as_str().unwrap_or_default())
            )
            .unwrap();
        }
        html.push_str("</ul>");
        if changed > files.len() as u64 {
            write!(html, "<p>显示前 {} 个文件。</p>", files.len()).unwrap();
        }
        html.push_str("</details>");
    }
    if let Some(branches) = data["branches"].as_array().filter(|rows| !rows.is_empty()) {
        html.push_str("<details><summary>本地分支</summary><ul>");
        for branch in branches.iter().filter_map(Value::as_str) {
            write!(html, "<li>{}</li>", escape(branch)).unwrap();
        }
        html.push_str("</ul></details>");
    }
    if let Some(trees) = data["worktrees"].as_array().filter(|rows| !rows.is_empty()) {
        html.push_str("<details><summary>工作树</summary><ul>");
        for row in trees {
            let current = if row["current"] == true {
                "（当前）"
            } else {
                ""
            };
            write!(
                html,
                "<li>{}{} · {}</li>",
                escape(row["branch"].as_str().unwrap_or_default()),
                current,
                escape(row["path"].as_str().unwrap_or_default())
            )
            .unwrap();
        }
        html.push_str("</ul></details>");
    }
    html
}
