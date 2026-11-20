use super::{get, next_request, set_markup, transcript, COMPOSER, TRANSCRIPT};
use serde_json::Value;
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
};

#[derive(Default)]
struct History {
    thread: String,
    turns: Vec<Value>,
    before: HashMap<String, Rc<str>>,
    linked: bool,
    next: Option<String>,
    pending: Option<(u32, String)>,
    error: Option<String>,
}

thread_local! {
    static WINDOW: RefCell<History> = RefCell::new(History::default());
}

pub(super) fn clear(thread: &str) {
    WINDOW.with(|state| {
        state.replace(History {
            thread: thread.into(),
            ..History::default()
        })
    });
}

pub(super) fn recent(thread: &str, data: &mut Value) {
    WINDOW.with(|state| {
        let mut state = state.borrow_mut();
        if state.thread != thread {
            return;
        }
        let Value::Array(turns) = data["turns"].take() else {
            return;
        };
        let first = turns.first().and_then(|turn| turn["id"].as_str());
        let keep = first
            .and_then(|first| state.turns.iter().position(|turn| turn["id"] == first))
            .unwrap_or(0);
        let History {
            turns: existing,
            before,
            ..
        } = &mut *state;
        for turn in existing.drain(keep..) {
            if let Some(id) = turn["id"].as_str() {
                before.remove(id);
            }
        }
        state.turns.extend(turns);
        state.linked = data["link"].is_object();
        if keep == 0 {
            let next = data["nextCursor"].as_str().map(str::to_owned);
            if state.next != next {
                state.pending = None;
                state.error = None;
                state.next = next;
            }
        }
        state.render();
    });
}

pub(super) fn before_for_turn(thread: &str, turn: &str) -> Option<String> {
    WINDOW.with(|state| {
        let state = state.borrow();
        if state.thread != thread {
            return None;
        }
        state.before.get(turn).map(|cursor| cursor.to_string())
    })
}

#[no_mangle]
pub extern "C" fn load_older_conversation() {
    WINDOW.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending.is_some() {
            return;
        }
        let Some(cursor) = state.next.clone() else {
            return;
        };
        let path = format!(
            "/api/conversations/{}?before={}",
            state.thread,
            transcript::url_value(&cursor)
        );
        let request = next_request();
        state.pending = Some((request, cursor));
        state.error = None;
        state.render();
        unsafe { get(path.as_ptr(), path.len(), request) };
    });
}

pub(super) fn receive(request: u32, status: u32, value: Option<&Value>) -> bool {
    WINDOW.with(|state| {
        let mut state = state.borrow_mut();
        if !state.pending.as_ref().is_some_and(|(id, _)| *id == request) {
            return false;
        }
        let (_, cursor) = state.pending.take().unwrap();
        let page = value.filter(|page| {
            status == 200
                && page["threadId"] == state.thread
                && page["turns"].is_array()
                && page["nextCursor"].as_str() != Some(cursor.as_str())
        });
        if let Some(page) = page {
            let mut known: HashSet<_> = state
                .turns
                .iter()
                .filter_map(|turn| turn["id"].as_str())
                .collect();
            let mut earlier = page["turns"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|turn| turn["id"].as_str().is_some_and(|id| known.insert(id)))
                .cloned()
                .collect::<Vec<_>>();
            let before = Rc::<str>::from(cursor);
            for id in earlier.iter().filter_map(|turn| turn["id"].as_str()) {
                state.before.insert(id.to_owned(), Rc::clone(&before));
            }
            earlier.append(&mut state.turns);
            state.turns = earlier;
            state.next = page["nextCursor"].as_str().map(str::to_owned);
        } else {
            state.error = Some("更早记录读取失败，请重试。".into());
        }
        state.render();
        true
    })
}

impl History {
    fn render(&self) {
        let mut html = String::new();
        if self.next.is_some() {
            if self.pending.is_some() {
                html.push_str("<button type=\"button\" data-older-conversation disabled>正在读取更早记录…</button>");
            } else {
                html.push_str(
                    "<button type=\"button\" data-older-conversation>读取更早记录</button>",
                );
            }
        }
        if let Some(error) = &self.error {
            html.push_str("<p role=\"alert\">");
            html.push_str(error);
            html.push_str("</p>");
        }
        html.push_str(&COMPOSER.with(|composer| {
            let composer = composer.borrow();
            transcript::render(
                &self.thread,
                &self.turns,
                self.linked,
                composer
                    .get(&self.thread)
                    .map(|draft| &draft.preview_tokens),
            )
        }));
        unsafe { set_markup(TRANSCRIPT, html.as_ptr(), html.len()) };
    }
}
