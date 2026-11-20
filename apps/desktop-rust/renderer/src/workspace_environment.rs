use super::{get, next_request, set_markup, set_text, transcript::escape};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::Value;
use std::{cell::RefCell, collections::HashSet, fmt::Write};

const CONTROL: u32 = 94;
const CONTENT: u32 = 95;

#[derive(Default)]
struct Panel {
    cwd: String,
    viewing: Option<String>,
    worktrees: HashSet<String>,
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
            state.viewing = None;
            state.worktrees.clear();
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
            utf8_percent_encode(
                state.viewing.as_deref().unwrap_or(&state.cwd),
                NON_ALPHANUMERIC
            )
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
    PANEL.with(|state| {
        let mut state = state.borrow_mut();
        state.pending = None;
        state.viewing = None;
        state.worktrees.clear();
    });
    show("");
}

#[no_mangle]
pub unsafe extern "C" fn inspect_workspace_worktree(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(path) = std::str::from_utf8(&bytes) else {
        return;
    };
    let changed = PANEL.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending.is_some()
            || state.cwd.is_empty()
            || (!path.is_empty() && !state.worktrees.contains(path))
        {
            return false;
        }
        state.viewing = (!path.is_empty()).then(|| path.into());
        state.worktrees.clear();
        true
    });
    if changed {
        load_workspace_environment();
    }
}

pub(super) fn receive(request: u32, status: u32, response: Option<&Value>) -> bool {
    PANEL.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending != Some(request) {
            return false;
        }
        state.pending = None;
        let mut markup =
            if let Some(data) = response.filter(|data| status == 200 && data["git"].is_boolean()) {
                state.worktrees = data["worktrees"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| row["path"].as_str().map(str::to_owned))
                    .collect();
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
        if state.viewing.is_some() {
            markup
                .push_str("<button type=\"button\" data-worktree-view=\"\">返回会话目录</button>");
        }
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
            let path = escape(row["path"].as_str().unwrap_or_default());
            write!(
                html,
                "<li>{}{} · {path}",
                escape(row["branch"].as_str().unwrap_or_default()),
                current
            )
            .unwrap();
            if row["current"] != true && !path.is_empty() {
                write!(
                    html,
                    " <button type=\"button\" data-worktree-view=\"{path}\">查看状态</button>"
                )
                .unwrap();
            }
            html.push_str("</li>");
        }
        html.push_str("</ul></details>");
    }
    html
}
