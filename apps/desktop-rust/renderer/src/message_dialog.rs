use super::{
    conversation_pages::before_for_turn, get, next_request, selected_thread, set_text,
    transcript::url_value,
};
use serde_json::Value;
use std::cell::RefCell;

const CONTENT: u32 = 96;
const COPY_REPLY: u32 = 100;

struct Message {
    request: u32,
    thread: String,
    turn: String,
    item: String,
    copy: bool,
}

thread_local! {
    static PENDING: RefCell<Option<Message>> = const { RefCell::new(None) };
}

#[no_mangle]
pub unsafe extern "C" fn open_conversation_message(ptr: *mut u8, len: usize) -> bool {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let (Some(thread), Ok(input)) = (selected_thread(), serde_json::from_slice::<Value>(&bytes))
    else {
        return false;
    };
    let [Some(turn), Some(item)] = ["turnId", "itemId"].map(|key| {
        input[key]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control))
    }) else {
        return false;
    };
    let mut path = format!(
        "/api/conversations/{thread}/message-text?turnId={}&itemId={}",
        url_value(turn),
        url_value(item)
    );
    if let Some(before) = before_for_turn(&thread, turn) {
        path.push_str(&format!("&before={}", url_value(&before)));
    }
    let request = next_request();
    let copy = input["copy"] == true;
    PENDING.with(|state| {
        state.replace(Some(Message {
            request,
            thread,
            turn: turn.into(),
            item: item.into(),
            copy,
        }))
    });
    if !copy {
        display("正在读取全文…");
    }
    get(path.as_ptr(), path.len(), request);
    true
}

#[no_mangle]
pub extern "C" fn close_conversation_message() {
    PENDING.with(|state| state.replace(None));
    display("");
}

pub(super) fn receive(request: u32, status: u32, value: Option<&Value>) -> bool {
    PENDING.with(|state| {
        let mut state = state.borrow_mut();
        if !state
            .as_ref()
            .is_some_and(|message| message.request == request)
        {
            return false;
        }
        let message = state.take().unwrap();
        let content = value
            .filter(|value| {
                status == 200
                    && selected_thread().as_deref() == Some(message.thread.as_str())
                    && value["threadId"] == message.thread
                    && value["turnId"] == message.turn
                    && value["itemId"] == message.item
            })
            .and_then(|value| value["text"].as_str());
        if message.copy {
            let text = content.unwrap_or_default();
            unsafe { set_text(COPY_REPLY, text.as_ptr(), text.len()) };
        } else {
            display(content.unwrap_or("全文读取失败，请关闭后重试。"));
        }
        true
    })
}

fn display(text: &str) {
    unsafe { set_text(CONTENT, text.as_ptr(), text.len()) };
}
