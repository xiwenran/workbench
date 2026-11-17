use serde_json::Value;

#[link(wasm_import_module = "workbench_dom")]
extern "C" {
    fn set_text(element: u32, bytes: *const u8, len: usize);
    fn get(uri: *const u8, len: usize, request: u32);
}

const ACCOUNT: u32 = 1;
const BOOTSTRAP: u32 = 2;
const ACCOUNT_NOTICE: u32 = 1;
const WORKSPACE_TITLE: u32 = 2;

#[no_mangle]
pub extern "C" fn start() {
    unsafe {
        for (path, id) in [
            ("/api/codex/account/status", ACCOUNT),
            ("/api/bootstrap", BOOTSTRAP),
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
    if request == BOOTSTRAP {
        if let (200, Ok(state)) = (status, result) {
            if let Some(name) = state["settings"]["workspaceName"].as_str() {
                set_text(WORKSPACE_TITLE, name.as_ptr(), name.len());
            }
        }
        return;
    }
    if request != ACCOUNT {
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
