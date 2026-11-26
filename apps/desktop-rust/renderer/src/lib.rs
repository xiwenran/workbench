use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::fmt::Write;

mod approval_forms;
#[path = "../../src/codex/approval.rs"]
mod approval_validation;
mod approvals;
mod composer;
#[path = "../../src/conversation_text.rs"]
mod conversation_text;
#[path = "../../src/research_material.rs"]
mod research_material;
mod live;
mod history;
mod github;
mod sidebar_settings;
mod workspace_environment;
mod conversation_pages;
mod process_dialog;
mod message_dialog;
mod wechat_chat_import;
mod knowledge;
mod knowledge_markdown;
mod conversation_markdown;
#[path = "../../src/model_choice.rs"]
mod model_choice;
mod publishing;
mod products;
mod research;
mod rongjing;
mod skills;
mod plugins;
mod transcript;
mod video;
mod visual;
#[path = "../../src/visual_catalog.rs"]
mod visual_catalog;

#[link(wasm_import_module = "workbench_dom")]
extern "C" {
    fn set_text(element: u32, bytes: *const u8, len: usize);
    fn set_markup(element: u32, bytes: *const u8, len: usize);
    fn get(uri: *const u8, len: usize, request: u32);
    fn subscribe_events(uri: *const u8, len: usize, generation: u32);
    fn set_composer(state: *const u8, len: usize);
    fn post(uri: *const u8, len: usize, body: *const u8, size: usize, request: u32);
    fn confirm_github_backup(body: *const u8, size: usize, request: u32);
    fn restore_github_backup(body: *const u8, size: usize, request: u32);
    fn workspace_git_action(body: *const u8, size: usize, request: u32);
    fn put(uri: *const u8, len: usize, body: *const u8, size: usize, request: u32);
    fn patch(uri: *const u8, len: usize, body: *const u8, size: usize, request: u32);
    fn delete_request(uri: *const u8, len: usize, request: u32);
    fn pick_directory();
}

const ACCOUNT: u32 = 1;
const BOOTSTRAP: u32 = 2;
const THREADS: u32 = 3;
const THREAD_SCAN: u32 = 4;
const DIRECTORIES: u32 = 5;
const ARCHIVED_THREADS: u32 = 6;
const THREAD_ACTION: u32 = 7;
const DRAFT_SNAPSHOT: u32 = 8;
const RECOVERY: u32 = 9;
const RECOVERY_DISMISS: u32 = 10;
const RECOVERY_REVIEW: u32 = 11;
const APPROVAL_REQUIREMENTS: u32 = 98;
const AUTO_REVIEW_AVAILABILITY: u32 = 99;
const ACCOUNT_NOTICE: u32 = 1;
const WORKSPACE_TITLE: u32 = 2;
const THREAD_LIST: u32 = 3;
const TRANSCRIPT: u32 = 4;
const THREAD_TITLE: u32 = 5;
const DIRECTORY_LIST: u32 = 6;
const DIRECTORY_NOTICE: u32 = 7;
const ARCHIVE_LIST: u32 = 8;
const THREAD_NOTICE: u32 = 9;
const LIVE_TRANSCRIPT: u32 = 10;
const APPROVAL_PANEL: u32 = 11;
const RECOVERY_NOTICE: u32 = 12;
const RECOVERY_ERROR: u32 = 13;
const ACCOUNT_ACTIONS: u32 = 23;
const THREAD_PROJECT: u32 = 101;
const DIRECTORY_PATH: &str = "/api/conversations/directories";
const DRAFT_PATH: &str = "/api/conversations/client-state";

thread_local! {
    static NEXT_REQUEST: Cell<u32> = const { Cell::new(100) };
    static OPEN_THREAD: RefCell<Option<(u32, String)>> = const { RefCell::new(None) };
    static LIVE: RefCell<live::Timeline> = RefCell::new(live::Timeline::default());
    static APPROVALS: RefCell<approvals::Approvals> = RefCell::new(approvals::Approvals::default());
    static COMPOSER: RefCell<composer::Composer> = RefCell::new(composer::Composer::default());
    static RECOVERY_PENDING: Cell<bool> = const { Cell::new(false) };
    static RECOVERY_TURN: RefCell<Option<String>> = const { RefCell::new(None) };
    static ACCOUNT_LOADING: Cell<bool> = const { Cell::new(false) };
    static ACCOUNT_LOGIN_PENDING: Cell<bool> = const { Cell::new(false) };
    static CAN_AUTO_REVIEW: Cell<bool> = const { Cell::new(false) };
    static CHECKING_AUTO_REVIEW: Cell<bool> = const { Cell::new(false) };
    static REFRESH_AUTO_REVIEW_AGAIN: Cell<bool> = const { Cell::new(false) };
}

#[no_mangle]
pub extern "C" fn start() {
    refresh_account();
    refresh_auto_review_requirements();
    unsafe {
        for (path, id) in [
            ("/api/bootstrap", BOOTSTRAP),
            ("/api/conversations", THREADS),
            (DIRECTORY_PATH, DIRECTORIES),
            (DRAFT_PATH, DRAFT_SNAPSHOT),
        ] {
            get(path.as_ptr(), path.len(), id);
        }
    }
    load_recovery();
}

#[no_mangle]
pub extern "C" fn refresh_auto_review_requirements() {
    if CHECKING_AUTO_REVIEW.with(|checking| checking.replace(true)) {
        REFRESH_AUTO_REVIEW_AGAIN.with(|again| again.set(true));
        return;
    }
    update_auto_review_availability(false);
    let path = "/api/conversations/approval-requirements";
    unsafe { get(path.as_ptr(), path.len(), APPROVAL_REQUIREMENTS) };
}

fn update_auto_review_availability(allowed: bool) {
    CAN_AUTO_REVIEW.with(|value| value.set(allowed));
    let available = if allowed { "true" } else { "false" };
    unsafe { set_text(AUTO_REVIEW_AVAILABILITY, available.as_ptr(), available.len()) };
}

#[no_mangle]
pub extern "C" fn refresh_account() {
    if !ACCOUNT_LOADING.with(|loading| loading.replace(true)) {
        let path = "/api/codex/account/status";
        unsafe { get(path.as_ptr(), path.len(), ACCOUNT) };
    }
}

#[no_mangle]
pub extern "C" fn poll_account_login() {
    if ACCOUNT_LOGIN_PENDING.with(|pending| pending.get()) {
        refresh_account();
    }
}

#[no_mangle]
pub extern "C" fn load_recovery() {
    let path = "/api/conversations/recovery";
    unsafe { get(path.as_ptr(), path.len(), RECOVERY) };
}

#[no_mangle]
pub unsafe extern "C" fn dismiss_recovery(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(ids) = serde_json::from_slice::<Vec<String>>(&bytes) else { return };
    if ids.is_empty() || RECOVERY_PENDING.with(|pending| pending.replace(true)) {
        return;
    }
    set_text(RECOVERY_ERROR, "".as_ptr(), 0);
    let path = "/api/conversations/recovery/dismiss";
    let body = serde_json::json!({"ids":ids,"confirmed":true}).to_string();
    post(path.as_ptr(), path.len(), body.as_ptr(), body.len(), RECOVERY_DISMISS);
}

#[no_mangle]
pub unsafe extern "C" fn review_recovery(ptr: *mut u8, len: usize) {
    submit_recovery(ptr, len, "review", "正在发起进度核对…");
}

#[no_mangle]
pub unsafe extern "C" fn continue_recovery(ptr: *mut u8, len: usize) {
    submit_recovery(ptr, len, "continue", "正在继续原会话…");
}

unsafe fn submit_recovery(ptr: *mut u8, len: usize, mode: &str, message: &str) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(id) = std::str::from_utf8(&bytes) else { return };
    if !recovery_id(id) || RECOVERY_PENDING.with(|pending| pending.replace(true)) {
        return;
    }
    set_text(RECOVERY_ERROR, message.as_ptr(), message.len());
    let path = format!("/api/conversations/recovery/{id}");
    let body = serde_json::json!({"confirmed":true,"mode":mode}).to_string();
    post(path.as_ptr(), path.len(), body.as_ptr(), body.len(), RECOVERY_REVIEW);
}

#[no_mangle]
pub extern "C" fn allocate(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast::<u8>()
}

#[no_mangle]
pub unsafe extern "C" fn receive(request: u32, status: u32, ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let result = serde_json::from_slice::<Value>(&bytes);
    if rongjing::receive(request, status, result.as_ref().ok()) { return; }
    if video::receive(request, status, result.as_ref().ok()) { return; }
    if skills::receive(request, status, result.as_ref().ok()) { return; }
    if plugins::receive(request, status, result.as_ref().ok()) { return; }
    if history::receive(request, status, result.as_ref().ok()) { return; }
    if github::receive(request, status, result.as_ref().ok()) { return; }
    if sidebar_settings::receive(request, status, result.as_ref().ok()) { return; }
    if workspace_environment::receive(request, status, result.as_ref().ok()) { return; }
    if conversation_pages::receive(request, status, result.as_ref().ok()) { return; }
    if process_dialog::receive(request, status, result.as_ref().ok()) { return; }
    if message_dialog::receive(request, status, result.as_ref().ok()) { return; }
    if wechat_chat_import::receive(request, status, result.as_ref().ok()) { return; }
    if visual::receive(request, status, result.as_ref().ok()) { return; }
    if knowledge::receive(request, status, result.as_ref().ok()) { return; }
    if publishing::receive(request, status, result.as_ref().ok()) { return; }
    if products::receive(request, status, result.as_ref().ok()) { return; }
    if research::receive(request, status, result.as_ref().ok()) { return; }
    if request == APPROVAL_REQUIREMENTS {
        CHECKING_AUTO_REVIEW.with(|checking| checking.set(false));
        if REFRESH_AUTO_REVIEW_AGAIN.with(|again| again.replace(false)) {
            refresh_auto_review_requirements();
            return;
        }
        update_auto_review_availability(status == 200 && result.is_ok_and(|value| value["canAutoReview"] == true));
        return;
    }
    if request == RECOVERY_REVIEW {
        if let (201, Ok(ref reply)) = (status, &result) {
            if let (Some(thread), Some(turn)) = (reply["threadId"].as_str(), reply["turnId"].as_str()) {
                RECOVERY_TURN.with(|current| current.replace(Some(turn.to_owned())));
                request_thread(thread);
                load_recovery();
                return;
            }
        }
        RECOVERY_PENDING.with(|pending| pending.set(false));
        let message = result.as_ref().ok().and_then(|data| data["error"].as_str())
            .unwrap_or("核对回合未确认，请打开原会话查看。");
        set_text(RECOVERY_ERROR, message.as_ptr(), message.len());
        return;
    }
    if request == RECOVERY_DISMISS {
        if !RECOVERY_PENDING.with(|pending| pending.get()) {
            return;
        }
        if status == 200 && result.as_ref().is_ok_and(|value| value["dismissed"].is_array()) {
            load_recovery();
        } else {
            RECOVERY_PENDING.with(|pending| pending.set(false));
            let message = "提醒未确认忽略，请重试。";
            set_text(RECOVERY_ERROR, message.as_ptr(), message.len());
        }
        return;
    }
    if request == RECOVERY {
        RECOVERY_PENDING.with(|pending| pending.set(false));
        let rows = result.as_ref().ok().and_then(Value::as_array);
        let html = match (status, rows) {
            (200, Some(rows)) => recovery_notice(rows),
            _ => "<p role=\"status\">无法检查上次会话。 <button type=\"button\" data-recheck-recovery>重新检查</button></p>".into(),
        };
        set_markup(RECOVERY_NOTICE, html.as_ptr(), html.len());
        return;
    }
    if request == DRAFT_SNAPSHOT {
        COMPOSER.with(|composer| {
            let mut composer = composer.borrow_mut();
            match result {
                Ok(ref value) if status == 200 => composer.restore(value),
                _ => composer.load_failed = true,
            }
        });
        render_composer();
        flush_drafts();
        return;
    }
    let saved = status == 200 && result.as_ref().is_ok_and(|value| value["saved"] == true);
    let error = result
        .as_ref()
        .ok()
        .and_then(|value| value["error"].as_str())
        .unwrap_or("草稿未保存，当前输入仍保留。");
    if COMPOSER.with(|composer| composer.borrow_mut().finish_save(request, saved, error)) {
        render_composer();
        if saved {
            flush_drafts();
        }
        return;
    }
    if receive_composer(request, status, result.as_ref().ok()) {
        return;
    }
    let error = result
        .as_ref()
        .ok()
        .and_then(|data| data["error"].as_str())
        .unwrap_or("审批提交失败，请核对原请求后重试。");
    let approved_response = status == 200 && result.as_ref().is_ok_and(|data| data["ok"] == true);
    if APPROVALS.with(|approvals| {
        approvals
            .borrow_mut()
            .finish(request, approved_response, error)
    }) {
        render_approvals();
        return;
    }
    if request == THREAD_ACTION {
        match (status, result) {
            (200, Ok(_)) => {
                show_thread_notice("");
                let selected =
                    OPEN_THREAD.with(|open| open.borrow().as_ref().map(|(_, id)| id.clone()));
                if let Some(id) = selected {
                    request_thread(&id);
                }
                for (path, id) in [
                    ("/api/conversations?scan=1", THREAD_SCAN),
                    ("/api/conversations?archived=1&scan=1", ARCHIVED_THREADS),
                ] {
                    get(path.as_ptr(), path.len(), id);
                }
            }
            (_, Ok(data)) => show_thread_notice(data["error"].as_str().unwrap_or("会话操作失败")),
            _ => show_thread_notice("会话操作失败"),
        }
        return;
    }
    if request == DIRECTORIES {
        match (status, result) {
            (200 | 201, Ok(data)) => show_directories(&data),
            (_, Ok(data)) => {
                show_directory_notice(data["error"].as_str().unwrap_or("目录登记未保存"))
            }
            _ => show_directory_notice("目录登记暂不可用"),
        }
        return;
    }
    if [THREADS, THREAD_SCAN, ARCHIVED_THREADS].contains(&request) {
        let archived = request == ARCHIVED_THREADS;
        match (status, result) {
            (200, Ok(data))
                if request == THREADS && data["threads"].as_array().is_some_and(Vec::is_empty) =>
            {
                let path = "/api/conversations?scan=1";
                get(path.as_ptr(), path.len(), THREAD_SCAN);
            }
            (200, Ok(data)) => show_threads(&data, archived),
            _ => set_text(
                if archived { ARCHIVE_LIST } else { THREAD_LIST },
                "会话列表读取失败".as_ptr(),
                "会话列表读取失败".len(),
            ),
        }
        return;
    }
    if request == BOOTSTRAP {
        research::workspace((status == 200).then(|| result.as_ref().ok()).flatten());
        if let (200, Ok(state)) = (status, result) {
            sidebar_settings::bootstrap(&state["settings"]);
            rongjing::workspace(&state);
            video::workspace(&state);
            publishing::workspace(&state);
            products::workspace(&state);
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
            match (status, result) {
                (200, Ok(ref mut item)) if item["thread"]["id"] == id => {
                    let cwd = item["link"]["cwd"].as_str().or_else(|| item["thread"]["cwd"].as_str());
                    workspace_environment::context(cwd);
                    let project = cwd.and_then(|cwd| cwd.rsplit(['/', '\\']).find(|part| !part.is_empty())).unwrap_or_default();
                    set_text(THREAD_PROJECT, project.as_ptr(), project.len());
                    COMPOSER.with(|composer| composer.borrow_mut().update(&id, item));
                    acknowledge_restored_queues();
                    render_composer();
                    LIVE.with(|live| live.borrow_mut().apply_history(item));
                    let title = thread_title(&item["thread"]);
                    set_text(THREAD_TITLE, title.as_ptr(), title.len());
                    conversation_pages::recent(&id, item);
                }
                _ if LIVE.with(|live| live.borrow().ready()) => {
                    show_thread_notice("会话记录刷新失败");
                    return;
                }
                _ => {
                    let error = "<p role=\"status\">会话记录读取失败。</p>";
                    set_markup(TRANSCRIPT, error.as_ptr(), error.len());
                }
            }
            render_live();
        }
        return;
    }
    ACCOUNT_LOADING.with(|loading| loading.set(false));
    let (notice, actions) = match (status, result.as_ref()) {
        (200, Ok(status)) => {
            COMPOSER.with(|composer| composer.borrow_mut().update_models(&status));
            render_composer();
            ACCOUNT_LOGIN_PENDING.with(|pending| pending.set(status["state"] == "logging-in"));
            match status["state"].as_str() {
                Some("ready") => ("已连接 AI", ""),
                Some("signed-out") => (status["error"].as_str().unwrap_or(""), "<button type=\"button\" data-codex-login>连接 AI</button>"),
                Some("logging-in") => ("请在浏览器完成登录", "<button type=\"button\" data-codex-login-cancel>取消登录</button>"),
                Some("unsupported-account") => ("当前账号类型不可用", ""),
                _ => ("内置 Codex 引擎不可用", ""),
            }
        }
        _ => ("原生账户连接失败", "<button type=\"button\" data-codex-account-retry>重试</button>"),
    };
    set_text(ACCOUNT_NOTICE, notice.as_ptr(), notice.len());
    set_markup(ACCOUNT_ACTIONS, actions.as_ptr(), actions.len());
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
    let request = next_request();
    let changed = OPEN_THREAD.with(|open| {
        open.borrow()
            .as_ref()
            .is_none_or(|(_, current)| current != id)
    });
    OPEN_THREAD.with(|open| open.replace(Some((request, id.to_owned()))));
    let path = format!("/api/conversations/{id}");
    unsafe {
        if changed {
            flush_drafts();
            conversation_pages::clear(id);
            process_dialog::close_conversation_process();
            message_dialog::close_conversation_message();
            workspace_environment::context(None);
            history::save_notice("");
            COMPOSER.with(|composer| composer.borrow_mut().selection += 1);
            render_composer();
            LIVE.with(|timeline| timeline.replace(live::Timeline::new(request)));
            APPROVALS.with(|approvals| approvals.replace(approvals::Approvals::new(request)));
            render_approvals();
            set_markup(TRANSCRIPT, "".as_ptr(), 0);
            render_live();
            let events = format!("{path}/events?recent=1");
            subscribe_events(events.as_ptr(), events.len(), request);
        }
        let history_path = format!("{path}?recent=1");
        get(history_path.as_ptr(), history_path.len(), request);
    }
}

#[no_mangle]
pub unsafe extern "C" fn receive_event(generation: u32, ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(event) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(thread) = OPEN_THREAD.with(|open| open.borrow().as_ref().map(|(_, id)| id.clone()))
    else {
        return;
    };
    if event["params"]["threadId"] != thread {
        return;
    }
    let accepted = LIVE.with(|live| live.borrow().accepts(generation, &event));
    if accepted
        && COMPOSER.with(|composer| composer.borrow_mut().event(&thread, &event))
    {
        render_composer();
    }
    if APPROVALS.with(|approvals| approvals.borrow_mut().receive(generation, &event)) {
        render_approvals();
    }
    let refresh_compact = accepted && event["method"] == "turn/started"
        && COMPOSER.with(|composer| composer.borrow().get(&thread).is_some_and(|draft| draft.compacting()));
    let refresh = LIVE.with(|live| live.borrow_mut().receive(generation, &event)) || refresh_compact;
    render_live();
    if refresh {
        request_thread(&thread);
        if event["method"] == "turn/completed" && RECOVERY_TURN.with(|current| {
            let mut current = current.borrow_mut();
            if current.as_deref().is_some_and(|turn| event["params"]["turn"]["id"] == turn) {
                current.take();
                true
            } else {
                false
            }
        }) {
            load_recovery();
        }
    }
}

fn render_live() {
    let markup = LIVE.with(|live| live.borrow().render());
    unsafe {
        set_markup(LIVE_TRANSCRIPT, markup.as_ptr(), markup.len());
    }
}

fn selected_thread() -> Option<String> {
    OPEN_THREAD.with(|open| open.borrow().as_ref().map(|(_, id)| id.clone()))
}

fn render_composer() {
    let current = selected_thread();
    let state = COMPOSER
        .with(|composer| {
            let composer = composer.borrow();
            let draft = current.as_deref().and_then(|id| composer.get(id));
        let files: Vec<_> = draft.into_iter().filter(|draft| !draft.text_only).flat_map(|draft| draft.attachments.iter().map(|item| {
            let path = item["path"].as_str().unwrap_or_default();
            let preview = if item["type"] == "localImage" {
                current.as_ref().map(|id| transcript::image_url(id,path,Some(&draft.preview_tokens)))
            } else { None };
            serde_json::json!({"name":item["name"],"preview":preview,"skill":item["type"] == "skill",
                "knowledgeReference":item["type"] == "knowledgeReference"})
        })).collect();
        serde_json::json!({"enabled":draft.is_some_and(|draft| draft.enabled),"textOnly":draft.is_some_and(|draft| draft.text_only),"selection":composer.selection,"thread":current,"attachments":files,"storedDraftReady":composer.loaded,
            "projectLinked":draft.is_some_and(|draft| draft.project_linked),
            "execution":draft.and_then(|draft| composer.execution_state(draft)),
            "legacyPermissions":draft.and_then(|draft| {
                if draft.workspace_write { Some(":workspace") }
                else if draft.rust_read_only { Some(":read-only") }
                else { draft.legacy_policy["permissions"].as_str() }
            }),
            "legacyApprovalMode":draft.and_then(|draft| if draft.workspace_auto_review { Some("auto") } else { draft.legacy_policy["approvalMode"].as_str() }),"legacyNotice":draft.map(|draft| draft.legacy_notice.as_str()),
            "disabled":draft.is_some_and(|draft| !draft.can_send()),
            "canCompact":draft.is_some_and(|draft| draft.can_compact()),
            "compacting":draft.is_some_and(|draft| draft.compacting()),
            "steering":draft.is_some_and(|draft| draft.steering()),
            "retrying":draft.is_some_and(|draft| draft.retrying()),
            "canQueue":draft.is_some_and(|draft| draft.can_queue()),
            "queue":draft.map(|draft| draft.queue_item()),
            "queueError":draft.map(|draft| draft.queue_error()),
            "cancelledQueue":draft.and_then(|draft| draft.cancelled_queue()),
            "canRestoreQueue":draft.is_some_and(|draft| draft.can_restore_cancelled()),
            "cancelling":draft.is_some_and(|draft| draft.cancelling()),
            "canStop":draft.is_some_and(|draft| draft.can_stop()),
            "stopping":draft.is_some_and(|draft| draft.stopping()),
            "text":draft.map(|draft| draft.text.as_str()).unwrap_or_default(),
            "error":draft.map(|draft| {
                if !draft.error.is_empty() { draft.error.as_str() }
                else if !draft.save_error.is_empty() { draft.save_error.as_str() }
                else if composer.load_failed { "草稿记录暂不可读，当前输入仍保留。" }
                else { "" }
            }).unwrap_or_default()})
        })
        .to_string();
    unsafe {
        set_composer(state.as_ptr(), state.len());
    }
}

#[no_mangle]
pub unsafe extern "C" fn change_attachments(selection: u32, ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let (Some(id), Ok(action)) = (selected_thread(), serde_json::from_slice(&bytes)) else {
        return;
    };
    COMPOSER.with(|composer| {
        let mut composer = composer.borrow_mut();
        if composer.selection == selection {
            composer.change_attachments(&id, &action);
        }
    });
    render_composer();
    flush_drafts();
}

fn receive_composer(request: u32, status: u32, value: Option<&Value>) -> bool {
    let message = value
        .and_then(|value| value["error"].as_str())
        .unwrap_or("提交结果未确认，请查看会话记录后重试。");
    let created = COMPOSER.with(|composer| {
        let mut composer = composer.borrow_mut();
        if composer
            .creating
            .as_ref()
            .is_some_and(|pending| pending.id == request)
        {
            return composer
                .creating
                .take()
                .map(|pending| (pending.selection == composer.selection, pending.worktree, pending.writable, pending.automatic));
        }
        None
    });
    if let Some((select, worktree, writable, automatic)) = created {
        if let Some(value) =
            value.filter(|value| status == 201 && if writable {
                value["link"]["rustWorkspaceWrite"].is_object()
                    && ((automatic && value["link"]["rustApprovalMode"] == "auto")
                        || (!automatic && value["link"]["rustApprovalMode"].is_null()))
            } else { value["link"]["rustReadOnly"] == true })
        {
            if let Some(id) = value["thread"]["id"].as_str().filter(|id| thread_id(id)) {
                COMPOSER.with(|composer| composer.borrow_mut().update(id, value));
                if worktree {
                    unsafe { get(DIRECTORY_PATH.as_ptr(), DIRECTORY_PATH.len(), DIRECTORIES) };
                    if select { show_thread_notice(""); }
                } else {
                    show_directory_notice("");
                }
                if select {
                    request_thread(id);
                }
                return true;
            }
        }
        if !worktree {
            show_directory_notice(message);
        } else if select {
            show_thread_notice(message);
        }
        if automatic { refresh_auto_review_requirements(); }
        return true;
    }
    let cancelled = value.filter(|value| status == 200 && value["cancelled"] == true);
    if let Some(owner) = COMPOSER.with(|composer| composer.borrow_mut().finish_cancel_queue(request, cancelled, status == 0, message)) {
        if selected_thread().as_deref() == Some(owner.as_str()) {
            render_composer();
            request_thread(&owner);
        }
        flush_drafts();
        return true;
    }
    let stopped = status == 200 && value.is_some_and(|value| value["ok"] == true);
    let policy_changed = status == 409 && value.is_some_and(|value| value["code"] == "legacyPolicyChanged");
    if let Some(owner) = COMPOSER.with(|composer| composer.borrow_mut().finish_compact(request, stopped, message, policy_changed)) {
        if selected_thread().as_deref() == Some(owner.as_str()) {
            render_composer();
            request_thread(&owner);
        }
        return true;
    }
    if let Some(owner) = COMPOSER.with(|composer| composer.borrow_mut().finish_stop(request, stopped)) {
        if selected_thread().as_deref() == Some(owner.as_str()) {
            let warning = value.and_then(|value| value["warning"].as_str()).unwrap_or_default();
            show_thread_notice(if stopped { warning } else { message });
            render_composer();
            request_thread(&owner);
        }
        return true;
    }
    let sent = matches!(status, 200 | 201) && value.is_some_and(|value| value["turnId"].is_string());
    let queued = status == 200 && value.is_some_and(|value| value["queued"] == true);
    if let Some(owner) =
        COMPOSER.with(|composer| composer.borrow_mut().finish(request, sent || queued, message, policy_changed))
    {
        if selected_thread().as_deref() == Some(owner.as_str()) {
            render_composer();
            if let Some(warning) = value.and_then(|value| value["warning"].as_str()) {
                show_thread_notice(warning);
            }
            if sent || queued || policy_changed {
                request_thread(&owner);
            }
        }
        flush_drafts();
        if sent {
            let list = "/api/conversations?scan=1";
            unsafe {
                get(list.as_ptr(), list.len(), THREAD_SCAN);
            }
        }
        return true;
    }
    false
}

#[no_mangle]
pub extern "C" fn flush_drafts() {
    acknowledge_restored_queues();
    let saves = COMPOSER.with(|composer| composer.borrow_mut().saves());
    for (request, value) in saves {
        let body = value.to_string();
        unsafe {
            patch(
                DRAFT_PATH.as_ptr(),
                DRAFT_PATH.len(),
                body.as_ptr(),
                body.len(),
                request,
            );
        }
    }
}

fn acknowledge_restored_queues() {
    let restored = COMPOSER.with(|composer| composer.borrow_mut().restored_queue_acks());
    for (thread, queue) in restored {
        let path = format!("/api/conversations/{thread}/queue?id={queue}&restored=1");
        unsafe { delete_request(path.as_ptr(), path.len(), next_request()) };
    }
}

#[no_mangle]
pub unsafe extern "C" fn create_conversation(ptr: *mut u8, len: usize) {
    create_directory_conversation(ptr, len, None);
}

#[no_mangle]
pub unsafe extern "C" fn create_workspace_conversation(ptr: *mut u8, len: usize) {
    create_directory_conversation(ptr, len, Some("request"));
}

#[no_mangle]
pub unsafe extern "C" fn create_auto_review_conversation(ptr: *mut u8, len: usize) {
    create_directory_conversation(ptr, len, Some("auto"));
}

fn select_workspace_access(input: &mut Value, mode: Option<&str>) {
    if let Some(mode) = mode {
        input["access"] = "workspace".into();
        if mode == "auto" { input["approvalMode"] = "auto".into(); }
    }
}

unsafe fn create_directory_conversation(ptr: *mut u8, len: usize, mode: Option<&str>) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(cwd) = std::str::from_utf8(&bytes) else {
        return;
    };
    if cwd.is_empty() {
        return;
    }
    let mut input = serde_json::json!({"cwd":cwd});
    select_workspace_access(&mut input, mode);
    request_conversation(input);
}

#[no_mangle]
pub unsafe extern "C" fn create_publishing_conversation(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else { return };
    if input["projectId"].as_str().is_some_and(thread_id) && input["cwd"].as_str().is_some() {
        request_conversation(input);
    }
}

fn request_conversation(input: Value) -> bool {
    let automatic = input["approvalMode"] == "auto";
    if automatic && !CAN_AUTO_REVIEW.with(Cell::get) { return false; }
    let request = next_request();
    let worktree = input.get("worktreeOf").is_some();
    let writable = input["access"] == "workspace";
    let accepted = COMPOSER.with(|composer| {
        let mut composer = composer.borrow_mut();
        if composer.creating.is_some() {
            return false;
        }
        composer.creating = Some(composer::CreateRequest { id: request, selection: composer.selection, worktree, writable, automatic });
        true
    });
    if !accepted {
        return false;
    }
    if worktree {
        show_thread_notice("正在新建工作树会话…");
    } else {
        show_directory_notice("正在新建会话…");
    }
    send_approval(
        "/api/conversations",
        &input.to_string(),
        request,
    );
    true
}

#[no_mangle]
pub unsafe extern "C" fn set_draft(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    if let (Some(id), Ok(text)) = (selected_thread(), std::str::from_utf8(&bytes)) {
        let updating_queue = COMPOSER.with(|composer| {
            let mut composer = composer.borrow_mut();
            composer.set_text(&id, text);
            composer.get(&id).is_some_and(|draft| draft.cancelled_queue().is_some())
        });
        if updating_queue { render_composer(); }
    }
}

#[no_mangle]
pub unsafe extern "C" fn select_execution(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let (Some(id), Ok(value)) = (selected_thread(), serde_json::from_slice::<Value>(&bytes)) else { return; };
    COMPOSER.with(|composer| composer.borrow_mut().select_execution(&id, &value));
    render_composer();
    flush_drafts();
}

#[no_mangle]
pub unsafe extern "C" fn send_draft(ptr: *mut u8, len: usize) {
    submit_draft(ptr, len, false);
}

#[no_mangle]
pub unsafe extern "C" fn queue_draft(ptr: *mut u8, len: usize) {
    submit_draft(ptr, len, true);
}

unsafe fn submit_draft(ptr: *mut u8, len: usize, queue: bool) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let (Some(id), Ok(submission)) = (selected_thread(), std::str::from_utf8(&bytes)) else {
        return;
    };
    if !thread_id(submission) {
        return;
    }
    let request = next_request();
    if let Some((action, body)) =
        COMPOSER.with(|composer| composer.borrow_mut().send(&id, submission, request, queue))
    {
        render_composer();
        send_approval(
            &format!("/api/conversations/{id}/{action}"),
            &body.to_string(),
            request,
        );
    }
}

#[no_mangle]
pub extern "C" fn cancel_queued_turn() {
    let Some(id) = selected_thread() else { return; };
    if COMPOSER.with(|composer| composer.borrow_mut().restore_cancelled_queue(&id)) {
        render_composer();
        flush_drafts();
        return;
    }
    let request = next_request();
    if let Some(queue) = COMPOSER.with(|composer| composer.borrow_mut().cancel_queue(&id, request)) {
        render_composer();
        let path = format!("/api/conversations/{id}/queue?id={queue}");
        unsafe { delete_request(path.as_ptr(), path.len(), request) };
    }
}

#[no_mangle]
pub extern "C" fn stop_turn() {
    let Some(id) = selected_thread() else { return; };
    let request = next_request();
    if let Some(turn) = COMPOSER.with(|composer| composer.borrow_mut().stop(&id, request)) {
        render_composer();
        send_approval(&format!("/api/conversations/{id}/interrupt"),
            &serde_json::json!({"expectedTurnId":turn}).to_string(), request);
    }
}

#[no_mangle]
pub extern "C" fn compact_thread() {
    let Some(id) = selected_thread() else { return; };
    let request = next_request();
    if let Some(input) = COMPOSER.with(|composer| composer.borrow_mut().compact(&id, request)) {
        render_composer();
        send_approval(&format!("/api/conversations/{id}/compact"), &input.to_string(), request);
    }
}

fn next_request() -> u32 {
    NEXT_REQUEST.with(|next| {
        let request = next.get();
        next.set(request.checked_add(1).unwrap_or(100));
        request
    })
}

fn render_approvals() {
    let markup = APPROVALS.with(|approvals| approvals.borrow().render());
    unsafe {
        set_markup(APPROVAL_PANEL, markup.as_ptr(), markup.len());
    }
}

#[no_mangle]
pub extern "C" fn respond_to_approval(generation: u32, key: u32, decision: u32) {
    let Some(thread) = OPEN_THREAD.with(|open| open.borrow().as_ref().map(|(_, id)| id.clone()))
    else {
        return;
    };
    let request = next_request();
    let Some((path, body)) = APPROVALS.with(|approvals| {
        approvals
            .borrow_mut()
            .submit(&thread, generation, key, decision, request)
    }) else {
        return;
    };
    render_approvals();
    send_approval(&path, &body, request);
}

#[no_mangle]
pub extern "C" fn finish_mcp_verification(generation: u32, key: u32) {
    if APPROVALS.with(|approvals| approvals.borrow_mut().finish_mcp_verification(generation, key)) {
        render_approvals();
    }
}

#[no_mangle]
pub unsafe extern "C" fn submit_approval_form(generation: u32, key: u32, ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(fields) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(thread) = OPEN_THREAD.with(|open| open.borrow().as_ref().map(|(_, id)| id.clone()))
    else {
        return;
    };
    let request = next_request();
    let reply = APPROVALS.with(|approvals| {
        approvals
            .borrow_mut()
            .submit_form(&thread, generation, key, &fields, request)
    });
    render_approvals();
    if let Some((path, body)) = reply {
        send_approval(&path, &body, request);
    }
}

fn send_approval(path: &str, body: &str, request: u32) {
    unsafe {
        post(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    }
}

fn recovery_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn recovery_notice(rows: &[Value]) -> String {
    let mut list = String::new();
    let mut count = 0;
    for row in rows {
        let Some(id) = row["threadId"].as_str().filter(|id| thread_id(id)) else {
            continue;
        };
        let title = transcript::escape(row["title"].as_str().unwrap_or("会话"));
        let reason = transcript::escape(row["reason"].as_str().unwrap_or("请查看原会话。"));
        write!(&mut list, "<li><button type=\"button\" class=\"session-item\" data-thread=\"{id}\">{title}</button> <span>{reason}</span>").unwrap();
        if let Some(id) = row["id"].as_str().filter(|id| recovery_id(id)) {
            if row["canReview"] == true {
                let (action, label) = if row["state"] == "ready" {
                    ("continue", "继续任务")
                } else { ("review", "核对进度") };
                write!(&mut list, " <button type=\"button\" data-{action}-recovery=\"{id}\">{label}</button>").unwrap();
            }
            write!(&mut list, " <button type=\"button\" data-dismiss-recovery=\"{id}\" aria-label=\"忽略 {title}\">忽略</button>").unwrap();
        }
        list.push_str("</li>");
        count += 1;
    }
    if count == 0 {
        return String::new();
    }
    format!("<details><summary>查看待恢复会话（{count}）</summary><ul>{list}</ul><button type=\"button\" data-dismiss-all-recovery>全部忽略</button><p id=\"recovery-error\" role=\"status\"></p></details>")
}

fn show_threads(data: &Value, archived: bool) {
    let Some(threads) = data["threads"].as_array() else {
        return;
    };
    let mut first = None;
    let mut order: Vec<String> = Vec::new();
    let mut groups: std::collections::HashMap<String, Vec<&Value>> = std::collections::HashMap::new();
    for thread in threads {
        let Some(id) = thread["id"].as_str().filter(|id| thread_id(id)) else {
            continue;
        };
        if !archived && generated_image_thread(thread) { continue; }
        first.get_or_insert(id);
        let cwd = thread["cwd"].as_str().unwrap_or("").to_owned();
        if !groups.contains_key(&cwd) { order.push(cwd.clone()); }
        groups.entry(cwd).or_default().push(thread);
    }
    let mut list = String::new();
    for cwd in order {
        let name = cwd.rsplit(|c: char| c == '/' || u32::from(c) == 92).find(|part| !part.is_empty()).unwrap_or("未归组");
        let cwd_attr = transcript::escape(&cwd);
        write!(&mut list, "<section class='session-group' data-cwd='{cwd_attr}'><button type='button' class='session-group__title' data-toggle-group aria-expanded='true'><span class='session-group__arrow' aria-hidden='true'>⌄</span><span class='session-group__folder' aria-hidden='true'><svg viewBox='0 0 16 16'><path d='M2 4.3A1.3 1.3 0 0 1 3.3 3h2.9l1.2 1.4h5.3A1.3 1.3 0 0 1 14 5.7v6A1.3 1.3 0 0 1 12.7 13H3.3A1.3 1.3 0 0 1 2 11.7z'/></svg></span><span>{}</span></button><div class='session-group__items'>", transcript::escape(name)).unwrap();
        for thread in groups.get(&cwd).into_iter().flatten() {
            let Some(id) = thread["id"].as_str().filter(|id| thread_id(id)) else {
                continue;
            };
            write!(&mut list, "<div class='session-row' data-cwd='{cwd_attr}'><button type='button' class='session-item' data-thread='{id}'>{}</button>", transcript::escape(thread_title(thread))).expect("string formatting");
            if archived {
                write!(&mut list, "<button type='button' data-action='restore' data-id='{id}'>恢复</button>").unwrap();
            } else {
                write!(&mut list, "<button type='button' data-action='rename' data-id='{id}'>重命名</button><button type='button' data-action='archive' data-id='{id}'>归档</button>").unwrap();
            }
            list.push_str("</div>");
        }
        list.push_str("</div></section>");
    }
    if list.is_empty() {
        list = "<p class='empty-sessions'>暂无会话</p>".to_owned();
    }
    unsafe {
        set_markup(if archived { ARCHIVE_LIST } else { THREAD_LIST }, list.as_ptr(), list.len());
    }
    if !archived && OPEN_THREAD.with(|open| open.borrow().is_none()) {
        if let Some(first) = first {
            request_thread(first);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn manage_thread(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(id) = input["id"].as_str().filter(|id| thread_id(id)) else {
        return;
    };
    let action = input["action"].as_str().unwrap_or_default();
    let body = match action {
        "rename" => serde_json::json!({"name":input["name"]}),
        "archive" => serde_json::json!({"confirmed":input["confirmed"]}),
        "restore" => serde_json::json!({}),
        _ => return,
    }
    .to_string();
    let path = format!("/api/conversations/{id}/native/{action}");
    post(
        path.as_ptr(),
        path.len(),
        body.as_ptr(),
        body.len(),
        THREAD_ACTION,
    );
}

fn show_thread_notice(text: &str) {
    unsafe {
        set_text(THREAD_NOTICE, text.as_ptr(), text.len());
    }
}

#[no_mangle]
pub extern "C" fn load_archived_threads() {
    let path = "/api/conversations?archived=1&scan=1";
    unsafe {
        get(path.as_ptr(), path.len(), ARCHIVED_THREADS);
    }
}

fn thread_title(thread: &Value) -> &str {
    if let Some(name) = thread["name"].as_str().map(str::trim).filter(|name| !name.is_empty()) {
        return name;
    }
    let preview = thread["preview"].as_str().unwrap_or_default().trim();
    if generated_image_thread(thread) {
        return "图片生成";
    }
    conversation_text::visible_user_part(preview, 1)
        .and_then(|visible| visible.lines().find(|line| !line.trim().is_empty()))
        .map(str::trim)
        .unwrap_or("新会话")
}

fn generated_image_thread(thread: &Value) -> bool {
    thread["name"].as_str().is_none_or(|name| name.trim().is_empty())
        && thread["preview"].as_str().is_some_and(|preview| preview.trim().starts_with("Use the native image generation tool to create the requested raster image."))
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

#[no_mangle]
pub extern "C" fn request_directory() {
    unsafe {
        pick_directory();
    }
}

#[no_mangle]
pub unsafe extern "C" fn directory_picked(ptr: *mut u8, len: usize, success: bool) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    if !success {
        show_directory_notice("无法打开项目目录选择器");
        return;
    }
    if let Ok(path) = std::str::from_utf8(&bytes) {
        if !path.is_empty() {
            let data = serde_json::json!({"cwd":path}).to_string();
            post(
                DIRECTORY_PATH.as_ptr(),
                DIRECTORY_PATH.len(),
                data.as_ptr(),
                data.len(),
                DIRECTORIES,
            );
        }
    }
}

fn show_directories(data: &Value) {
    let mut list = String::new();
    for directory in data["directories"].as_array().into_iter().flatten() {
        let Some(name) = directory["name"].as_str() else {
            continue;
        };
        let title = directory["cwd"].as_str().unwrap_or("");
        write!(
            list,
            "<section class='project-card' title='{}'><div class='project-card__head'><strong>{}</strong></div>",
            transcript::escape(title),
            transcript::escape(name)
        )
        .expect("string formatting");
        if directory["status"] == "available" && !title.is_empty() {
            list.push_str("<div class='project-card__actions'>");
            write!(list, "<button type='button' data-create-workspace-cwd='{}'>请求批准</button>", transcript::escape(title)).unwrap();
            write!(list, "<button type='button' data-create-workspace-cwd='{}' data-auto-review>帮我批准</button>", transcript::escape(title)).unwrap();
            write!(list, "<button type='button' data-create-cwd='{}'>只读</button>", transcript::escape(title)).unwrap();
            list.push_str("</div>");
        }
        list.push_str("</section>");
    }
    unsafe {
        set_markup(DIRECTORY_LIST, list.as_ptr(), list.len());
    }
    show_directory_notice("");
}

fn show_directory_notice(text: &str) {
    unsafe {
        set_text(DIRECTORY_NOTICE, text.as_ptr(), text.len());
    }
}
