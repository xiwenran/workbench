use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::fmt::Write;

mod transcript;

#[link(wasm_import_module = "workbench_dom")]
extern "C" {
    fn set_text(element: u32, bytes: *const u8, len: usize);
    fn set_markup(element: u32, bytes: *const u8, len: usize);
    fn get(uri: *const u8, len: usize, request: u32);
}

const ACCOUNT: u32 = 1;
const BOOTSTRAP: u32 = 2;
const THREADS: u32 = 3;
const THREAD_SCAN: u32 = 4;
const ACCOUNT_NOTICE: u32 = 1;
const WORKSPACE_TITLE: u32 = 2;
const THREAD_LIST: u32 = 3;
const TRANSCRIPT: u32 = 4;
const THREAD_TITLE: u32 = 5;

thread_local! {
    static NEXT_REQUEST: Cell<u32> = const { Cell::new(100) };
    static OPEN_THREAD: RefCell<Option<(u32, String)>> = const { RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn start() {
    unsafe {
        for (path, id) in [
            ("/api/codex/account/status", ACCOUNT),
            ("/api/bootstrap", BOOTSTRAP),
            ("/api/conversations", THREADS),
        ] {
            get(path.as_ptr(), path.len(), id);
        }
    }
}

#[no_mangle]
pub extern "C" fn allocate(len: usize) -> *mut u8 {
    Box::into_raw(vec![0; len].into_boxed_slice()) as *mut u8
}

#[no_mangle]
pub unsafe extern "C" fn receive(request: u32, status: u32, ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let result = serde_json::from_slice::<Value>(&bytes);
    if request == THREADS || request == THREAD_SCAN {
        match (status, result) {
            (200, Ok(data))
                if request == THREADS && data["threads"].as_array().is_some_and(Vec::is_empty) =>
            {
                let path = "/api/conversations?scan=1";
                get(path.as_ptr(), path.len(), THREAD_SCAN);
            }
            (200, Ok(data)) => show_threads(&data),
            _ => set_text(
                THREAD_LIST,
                "会话列表读取失败".as_ptr(),
                "会话列表读取失败".len(),
            ),
        }
        return;
    }
    if request == BOOTSTRAP {
        if let (200, Ok(state)) = (status, result) {
            if let Some(name) = state["settings"]["workspaceName"].as_str() {
                set_text(WORKSPACE_TITLE, name.as_ptr(), name.len());
            }
        }
        return;
    }
    if request != ACCOUNT {
        let selected = OPEN_THREAD.with(|open| {
            open.borrow()
                .as_ref()
                .filter(|(expected, _)| *expected == request)
                .map(|(_, id)| id.clone())
        });
        if let Some(id) = selected {
            let html;
            match (status, result) {
                (200, Ok(ref item)) if item["thread"]["id"] == id => {
                    let title = thread_title(&item["thread"]);
                    html = transcript::render(&id, item);
                    set_text(THREAD_TITLE, title.as_ptr(), title.len());
                }
                _ => html = "<p role=\"status\">会话记录读取失败。</p>".to_owned(),
            }
            set_markup(TRANSCRIPT, html.as_ptr(), html.len());
        }
        return;
    }
    let notice = match (status, result) {
        (200, Ok(status)) => match status["state"].as_str() {
            Some("ready") => "已连接 AI",
            Some("signed-out") => "连接 AI",
            Some("unsupported-account") => "当前账号类型不可用",
            _ => "内置 Codex 引擎不可用",
        },
        _ => "原生账户连接失败，请重试",
    };
    set_text(ACCOUNT_NOTICE, notice.as_ptr(), notice.len());
}

#[no_mangle]
pub unsafe extern "C" fn open_thread(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    if let Ok(id) = std::str::from_utf8(&bytes) {
        request_thread(id);
    }
}

fn request_thread(id: &str) {
    if !thread_id(id) {
        return;
    }
    let request = NEXT_REQUEST.with(|next| {
        let request = next.get();
        next.set(request.checked_add(1).unwrap_or(100));
        request
    });
    OPEN_THREAD.with(|open| open.replace(Some((request, id.to_owned()))));
    let path = format!("/api/conversations/{id}");
    unsafe {
        get(path.as_ptr(), path.len(), request);
    }
}

fn show_threads(data: &Value) {
    let Some(threads) = data["threads"].as_array() else {
        return;
    };
    let mut list = String::new();
    let mut first = None;
    for thread in threads {
        let Some(id) = thread["id"].as_str().filter(|id| thread_id(id)) else {
            continue;
        };
        first.get_or_insert(id);
        write!(
            &mut list,
            "<button type=\"button\" class=\"session-item\" data-thread=\"{id}\">{}</button>",
            transcript::escape(thread_title(thread))
        )
        .expect("string formatting");
    }
    if list.is_empty() {
        list = "<p class=\"empty-sessions\">暂无会话</p>".to_owned();
    }
    unsafe {
        set_markup(THREAD_LIST, list.as_ptr(), list.len());
    }
    if OPEN_THREAD.with(|open| open.borrow().is_none()) {
        if let Some(first) = first {
            request_thread(first);
        }
    }
}

fn thread_title(thread: &Value) -> &str {
    ["name", "preview"]
        .iter()
        .find_map(|key| {
            thread[*key]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("新会话")
}

fn thread_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, value)| {
            if [8, 13, 18, 23].contains(&index) {
                value == b'-'
            } else {
                value.is_ascii_hexdigit()
            }
        })
}
