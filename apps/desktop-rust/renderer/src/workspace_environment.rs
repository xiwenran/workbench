use super::{get, next_request, set_markup, set_text, transcript::escape, workspace_git_action};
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
    can_write: bool,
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
            state.can_write = false;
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
        state.can_write = false;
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
        state.can_write = false;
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

#[no_mangle]
pub unsafe extern "C" fn create_worktree_conversation(ptr: *mut u8, len: usize) -> bool {
    open_worktree_conversation(ptr, len, None)
}

#[no_mangle]
pub unsafe extern "C" fn create_workspace_worktree_conversation(ptr: *mut u8, len: usize) -> bool {
    open_worktree_conversation(ptr, len, Some("request"))
}

#[no_mangle]
pub unsafe extern "C" fn create_auto_review_worktree_conversation(
    ptr: *mut u8,
    len: usize,
) -> bool {
    open_worktree_conversation(ptr, len, Some("auto"))
}

unsafe fn open_worktree_conversation(ptr: *mut u8, len: usize, mode: Option<&str>) -> bool {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(cwd) = std::str::from_utf8(&bytes) else {
        return false;
    };
    let input = PANEL.with(|state| {
        let state = state.borrow();
        (state.can_write
            && state.pending.is_none()
            && cwd != state.cwd
            && state.worktrees.contains(cwd))
        .then(|| {
            let mut input = serde_json::json!({"cwd":cwd,"worktreeOf":state.cwd});
            super::select_workspace_access(&mut input, mode);
            input
        })
    });
    input.is_some_and(super::request_conversation)
}

#[no_mangle]
pub unsafe extern "C" fn request_workspace_git_action(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(action) = input["action"].as_str().filter(|action| {
        matches!(
            *action,
            "switch" | "createWorktree" | "commit" | "push" | "removeWorktree"
        )
    }) else {
        return;
    };
    let argument = match action {
        "commit" => Some(("message", 200)),
        "push" => None,
        "removeWorktree" => Some(("target", 4096)),
        _ => Some(("branch", 81)),
    };
    if super::selected_thread().is_some_and(|id| {
        super::COMPOSER.with(|composer| composer.borrow().get(&id).is_some_and(|draft| draft.busy))
    }) {
        show("<p role=\"status\">当前会话仍在运行，请在回合结束后操作。</p>");
        return;
    }
    PANEL.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending.is_some() || !state.can_write {
            return;
        }
        let cwd = if action == "removeWorktree" {
            &state.cwd
        } else {
            state.viewing.as_deref().unwrap_or(&state.cwd)
        };
        let mut payload = serde_json::json!({"action":action,"cwd":cwd});
        if let Some((field, limit)) = argument {
            let Some(value) = input[field]
                .as_str()
                .filter(|value| !value.trim().is_empty() && value.chars().count() <= limit)
            else {
                return;
            };
            payload[field] = value.into();
        }
        if action == "removeWorktree" {
            let target = payload["target"].as_str().unwrap_or_default();
            if target == state.cwd || !state.worktrees.iter().any(|tree| tree == target) {
                return;
            }
            let Some(thread) = super::selected_thread() else {
                return;
            };
            payload["threadId"] = thread.into();
            state.viewing = None;
        }
        let body = payload.to_string();
        let request = next_request();
        state.pending = Some(request);
        state.can_write = false;
        show("<p role=\"status\">正在确认 Git 工作目录操作…</p>");
        workspace_git_action(body.as_ptr(), body.len(), request);
    });
}

pub(super) fn receive(request: u32, status: u32, response: Option<&Value>) -> bool {
    PANEL.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending != Some(request) {
            return false;
        }
        state.pending = None;
        if status == 204 {
            drop(state);
            load_workspace_environment();
            return true;
        }
        let mut markup =
            if let Some(data) = response.filter(|data| status == 200 && data["git"].is_boolean()) {
                state.worktrees = data["worktrees"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| row["path"].as_str().map(str::to_owned))
                    .collect();
                state.can_write = data["git"] == true;
                render(data, &state.cwd)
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

fn render(data: &Value, session_cwd: &str) -> String {
    let cwd = escape(data["cwd"].as_str().unwrap_or_default());
    let mut html = format!("<p class=\"directory-notice\">{cwd}</p>");
    if data["canOpenDirectory"] == true && !cwd.is_empty() {
        write!(
            html,
            "<div data-workspace-open-directory=\"{cwd}\"><div class=\"dialog-actions\">"
        )
        .unwrap();
        let destinations: &[(&str, &str)] = if data["directoryOpenPlatform"] == "windows" {
            &[("explorer", "文件资源管理器")]
        } else {
            &[("cursor", "Cursor"), ("vscode", "VS Code"), ("terminal", "终端"), ("finder", "访达")]
        };
        for (target, label) in destinations {
            write!(
                html,
                "<button type=\"button\" data-workspace-open=\"{target}\">{label}</button>"
            )
            .unwrap();
        }
        html.push_str("</div><p role=\"status\" data-workspace-open-status hidden></p></div>");
    }
    if data["git"] != true {
        html.push_str("<p>此目录暂无 Git 仓库。</p>");
        return html;
    }
    let branch = if data["detached"] == true {
        "分离 HEAD"
    } else {
        data["branch"].as_str().unwrap_or_default()
    };
    if let Some(notice) = data["workspaceNotice"].as_str() {
        write!(html, "<p role=\"status\">{}</p>", escape(notice)).unwrap();
    }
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
        let choices: Vec<_> = branches
            .iter()
            .filter_map(Value::as_str)
            .filter(|name| *name != branch)
            .collect();
        if !choices.is_empty() {
            html.push_str("<form class=\"dialog-actions\" data-workspace-git=\"switch\"><label>目标分支 <select name=\"branch\">");
            for name in choices {
                let label = escape(name);
                write!(html, "<option value=\"{label}\">{label}</option>").unwrap();
            }
            html.push_str("</select></label><button type=\"submit\">切换分支</button></form>");
        }
    }
    if let Some(trees) = data["worktrees"].as_array().filter(|rows| !rows.is_empty()) {
        html.push_str("<details><summary>工作树</summary><ul>");
        for row in trees {
            let current = if row["current"] == true {
                "（当前）"
            } else {
                ""
            };
            let directory = row["path"].as_str().unwrap_or_default();
            let path = escape(directory);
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
                if directory != session_cwd
                    && data["primaryWorktree"]
                        .as_str()
                        .is_some_and(|primary| primary != directory)
                {
                    write!(html, " <button type=\"button\" data-worktree-remove=\"{path}\">移除工作树</button>").unwrap();
                }
            }
            if !path.is_empty() && directory != session_cwd {
                write!(html, " <button type=\"button\" data-worktree-conversation=\"{path}\" data-worktree-writable>在此新建会话（请求批准）</button>").unwrap();
                write!(html, " <button type=\"button\" data-worktree-conversation=\"{path}\" data-auto-review>在此新建会话（帮我批准）</button>").unwrap();
                write!(html, " <button type=\"button\" data-worktree-conversation=\"{path}\">在此新建只读会话</button>").unwrap();
            }
            html.push_str("</li>");
        }
        html.push_str("</ul></details>");
    }
    html.push_str("<form class=\"dialog-actions\" data-workspace-git=\"createWorktree\"><label>新工作树名称 <input name=\"branch\" maxlength=\"64\" required></label><button type=\"submit\">创建工作树</button></form>");
    html.push_str("<form class=\"dialog-actions\" data-workspace-git=\"commit\"><label>提交说明 <input name=\"message\" maxlength=\"200\" required></label><button type=\"submit\">提交改动</button></form>");
    if data["upstream"]
        .as_str()
        .is_some_and(|branch| !branch.is_empty())
    {
        html.push_str("<form class=\"dialog-actions\" data-workspace-git=\"push\"><button type=\"submit\">推送到上游</button></form>");
    }
    html
}
