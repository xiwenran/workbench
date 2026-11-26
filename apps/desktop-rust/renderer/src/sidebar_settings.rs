use super::{next_request, patch, set_markup, set_text, transcript::escape};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::HashSet, fmt::Write};

const MODULES: &[(&str, &str)] = &[
    ("content-creation", "图片创作"),
    ("video", "视频制作"),
    ("rongjing", "图文合成"),
    ("zhifa", "发布排期"),
    ("mobile-douyin", "抖音草稿"),
    ("products", "商品管理"),
    ("research", "内容雷达"),
    ("knowledge", "知识库"),
    ("history", "创作记录"),
    ("skills", "扩展技能"),
];
const VISIBILITY: u32 = 92;
const SETTINGS: u32 = 93;

struct Change {
    request: u32,
    module: String,
    visible: bool,
}

#[derive(Default)]
struct Sidebar {
    saved: Option<HashSet<String>>,
    pending: Option<Change>,
    error: String,
}

thread_local! {
    static SIDEBAR: RefCell<Sidebar> = RefCell::new(Sidebar::default());
}

pub(super) fn bootstrap(settings: &Value) {
    if !settings.is_object() {
        return;
    }
    SIDEBAR.with(|side| {
        let mut state = side.borrow_mut();
        if state.pending.is_some() {
            return;
        }
        state.saved = Some(hidden(&settings["hiddenSidebarModules"]).unwrap_or_default());
        state.render();
    });
}

#[no_mangle]
pub unsafe extern "C" fn sidebar_visibility_action(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(module) = input["module"].as_str().filter(|id| known(id)) else {
        return;
    };
    let Some(visible) = input["visible"].as_bool() else {
        return;
    };
    SIDEBAR.with(|side| {
        let mut state = side.borrow_mut();
        let Some(saved) = state.saved.as_ref() else {
            return;
        };
        let current_visibility = !saved.contains(module);
        if state.pending.is_some() || visible == current_visibility {
            return;
        }
        let request = next_request();
        state.pending = Some(Change {
            request,
            module: module.into(),
            visible,
        });
        state.error.clear();
        state.render();
        let path = "/api/settings/sidebar-navigation";
        let body = json!({"module":module,"visible":visible}).to_string();
        patch(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    });
}

pub(super) fn receive(request: u32, status: u32, reply: Option<&Value>) -> bool {
    SIDEBAR.with(|side| {
        let mut state = side.borrow_mut();
        if !state
            .pending
            .as_ref()
            .is_some_and(|pending| pending.request == request)
        {
            return false;
        }
        state.pending = None;
        if let Some(saved) = reply
            .filter(|_| status == 200)
            .and_then(|value| hidden(&value["hiddenSidebarModules"]))
        {
            state.saved = Some(saved);
        } else {
            state.error = reply
                .and_then(|value| value["error"].as_str())
                .unwrap_or("侧栏显示设置未保存。")
                .into();
        }
        state.render();
        true
    })
}

fn known(module: &str) -> bool {
    MODULES.iter().any(|(id, _)| *id == module)
}

fn hidden(value: &Value) -> Option<HashSet<String>> {
    value
        .as_array()?
        .iter()
        .map(|module| module.as_str().filter(|id| known(id)).map(str::to_owned))
        .collect()
}

impl Sidebar {
    fn render(&self) {
        let Some(saved) = self.saved.as_ref() else {
            return;
        };
        let mut html = String::from("<section class=\"settings-card\" aria-labelledby=\"sidebar-settings-title\"><h2 id=\"sidebar-settings-title\">侧栏导航</h2>");
        if !self.error.is_empty() {
            write!(
                html,
                "<p role=\"alert\" class=\"directory-notice\">{}</p>",
                escape(&self.error)
            )
            .unwrap();
        }
        let disabled = if self.pending.is_some() {
            " disabled"
        } else {
            ""
        };
        let mut hidden = Vec::new();
        for (id, label) in MODULES {
            let visible = self
                .pending
                .as_ref()
                .filter(|pending| pending.module == *id)
                .map_or(!saved.contains(*id), |pending| pending.visible);
            if !visible {
                hidden.push(id);
            }
            let checked = if visible { " checked" } else { "" };
            write!(html,"<label class=\"settings-row settings-row--switch\"><span>{label}</span><input type=\"checkbox\" class=\"sc-switch-input\" data-sidebar-control=\"{id}\"{checked}{disabled}></label>").unwrap();
        }
        html.push_str("</section>");
        let data = serde_json::to_string(&hidden).unwrap();
        unsafe {
            set_text(VISIBILITY, data.as_ptr(), data.len());
            set_markup(SETTINGS, html.as_ptr(), html.len());
        }
    }
}
