use super::{get, next_request, post, selected_thread, set_markup, transcript::escape, COMPOSER};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

const PAGE: u32 = 24;
const PICKER: u32 = 25;
const PATH: &str = "/api/conversations/skills";

#[derive(Default)]
struct Inventory {
    page: Option<u32>,
    page_skills: Vec<Value>,
    picker: Option<(u32, String)>,
    choices: Option<(String, Vec<Value>)>,
}

thread_local! {
    static INVENTORY: RefCell<Inventory> = RefCell::new(Inventory::default());
}

#[no_mangle]
pub extern "C" fn load_skills(picker: bool) {
    let request = next_request();
    let mut path = PATH.to_owned();
    if picker {
        let Some(thread) = selected_thread() else {
            return;
        };
        write!(path, "?threadId={thread}").unwrap();
        INVENTORY.with(|state| {
            let mut state = state.borrow_mut();
            state.choices = None;
            state.picker = Some((request, thread));
        });
    } else {
        if !INVENTORY.with(|state| {
            let mut state = state.borrow_mut();
            if state.page.is_some() {
                return false;
            }
            state.page_skills.clear();
            state.page = Some(request);
            true
        }) {
            return;
        }
    }
    let loading = "<p role=\"status\">正在读取技能…</p>";
    unsafe {
        set_markup(
            if picker { PICKER } else { PAGE },
            loading.as_ptr(),
            loading.len(),
        );
        get(path.as_ptr(), path.len(), request);
    }
}

#[no_mangle]
pub extern "C" fn toggle_skill(index: usize) {
    let request = next_request();
    let input = INVENTORY.with(|state| {
        let mut state = state.borrow_mut();
        if state.page.is_some() {
            return None;
        }
        let skill = state
            .page_skills
            .get(index)
            .filter(|skill| skill["configWritable"] == true)?;
        let previous = skill["enabled"].as_bool()?;
        let data =
            json!({"path":skill["path"].as_str()?, "previous":previous, "enabled":!previous});
        state.page = Some(request);
        state.page_skills.clear();
        Some(data.to_string())
    });
    if let Some(input) = input {
        let path = "/api/conversations/skills/config";
        let status = "<p role=\"status\">正在保存技能状态…</p>";
        unsafe {
            set_markup(PAGE, status.as_ptr(), status.len());
            post(
                path.as_ptr(),
                path.len(),
                input.as_ptr(),
                input.len(),
                request,
            );
        }
    }
}

pub(super) fn receive(request: u32, status: u32, result: Option<&Value>) -> bool {
    let target = INVENTORY.with(|state| {
        let mut state = state.borrow_mut();
        if state.page == Some(request) {
            state.page = None;
            Some((PAGE, None))
        } else if state
            .picker
            .as_ref()
            .is_some_and(|(pending, _)| *pending == request)
        {
            Some((PICKER, state.picker.take().map(|(_, thread)| thread)))
        } else {
            None
        }
    });
    let Some((target, thread)) = target else {
        return false;
    };
    let mut markup = String::new();
    if let Some(data) = result.filter(|_| status == 200) {
        if let Some(rows) = data["skills"].as_array() {
            let picking = thread.is_some();
            let skills: Vec<_> = rows
                .iter()
                .filter(|item| !picking || item["enabled"] == true)
                .cloned()
                .collect();
            for (index, skill) in skills.iter().enumerate() {
                let name = escape(skill["name"].as_str().unwrap_or_default());
                let description = escape(skill["description"].as_str().unwrap_or_default());
                if picking {
                    write!(markup, "<article><div><h2>{name}</h2><p>{description}</p></div><button type=\"button\" data-skill-index=\"{index}\">添加</button></article>").unwrap();
                } else {
                    let source = match skill["scope"].as_str() {
                        _ if skill["pluginId"].is_string() => "插件",
                        Some("system") => "内置",
                        Some("repo") => "项目",
                        Some("user") => "个人",
                        Some("admin") => "管理员",
                        _ => "来源未知",
                    };
                    let status = match skill["enabled"].as_bool() {
                        Some(true) => "已启用",
                        Some(false) => "已停用",
                        None => "状态未知",
                    };
                    let scope_raw = skill["scope"].as_str().unwrap_or("");
                    let path_raw = escape(skill["path"].as_str().unwrap_or_default());
                    write!(markup, "<article data-skill-path=\"{path_raw}\" data-skill-scope=\"{}\"><div><h2>{name}</h2><p>{description}</p><small>{source} · {status}</small></div>", escape(scope_raw)).unwrap();
                    if skill["configWritable"] == true {
                        if let Some(enabled) = skill["enabled"].as_bool() {
                            let label = if enabled { "停用" } else { "启用" };
                            write!(markup, "<button type=\"button\" data-skill-toggle=\"{index}\" aria-label=\"{label} {name}\">{label}</button>").unwrap();
                        }
                    }
                    markup.push_str("</article>");
                }
            }
            if skills.is_empty() {
                markup.push_str("<p role=\"status\">当前目录没有可用技能。</p>");
            }
            for error in data["errors"].as_array().into_iter().flatten() {
                if let Some(message) = error["message"].as_str() {
                    write!(markup, "<p role=\"status\">{}</p>", escape(message)).unwrap();
                }
            }
            if let Some(thread) = thread {
                INVENTORY.with(|state| state.borrow_mut().choices = Some((thread, skills)));
            } else {
                INVENTORY.with(|state| state.borrow_mut().page_skills = skills);
            }
        }
    }
    if markup.is_empty() {
        let message = result
            .and_then(|data| data["error"].as_str())
            .unwrap_or("技能状态未确认，请重新读取清单。");
        write!(
            markup,
            "<p role=\"alert\">{}</p><button type=\"button\" data-reload-skills>重新读取</button>",
            escape(message)
        )
        .unwrap();
    }
    unsafe { set_markup(target, markup.as_ptr(), markup.len()) };
    true
}

#[no_mangle]
pub extern "C" fn choose_skill(index: usize) -> bool {
    let Some(thread) = selected_thread() else {
        return false;
    };
    let Some(skill) = INVENTORY.with(|state| {
        let state = state.borrow();
        let (owner, choices) = state.choices.as_ref()?;
        (owner == &thread)
            .then(|| choices.get(index).cloned())
            .flatten()
    }) else {
        return false;
    };
    let chosen = COMPOSER.with(|composer| {
        let mut composer = composer.borrow_mut();
        composer.change_attachments(
            &thread,
            &json!({"files":[{
                "type":"skill", "name":skill["name"], "path":skill["path"]
            }]}),
        );
        composer.get(&thread).is_some_and(|draft| {
            draft
                .attachments
                .iter()
                .any(|item| item["type"] == "skill" && item["path"] == skill["path"])
        })
    });
    super::render_composer();
    super::flush_drafts();
    chosen
}
