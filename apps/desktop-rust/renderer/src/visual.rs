use super::{
    get, history, next_request, post, set_markup, set_text,
    transcript::{escape, url_value},
    visual_catalog,
};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

const FORM: u32 = 30;
const NOTICE: u32 = 31;
const PREVIEW: u32 = 32;

#[derive(Default)]
struct Visual {
    settings: Value,
    origin: Option<Value>,
    loading: Option<u32>,
    starting: Option<u32>,
    retry: Option<(Value, String)>,
    ready: Option<Value>,
    preview: Option<(&'static Value, usize)>,
}

thread_local! {
    static STATE: RefCell<Visual> = RefCell::new(Visual::default());
}

fn first_settings() -> Value {
    json!({"skillName":"tuyan-cards","aspectRatio":"3:4","dimensions":{},"sourceMode":"paste",
        "sourceText":"","extraRequirements":""})
}

#[no_mangle]
pub extern "C" fn open_visual() {
    let initial = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.settings.is_object() {
            return false;
        }
        state.settings = first_settings();
        true
    });
    if initial {
        render();
    }
}

#[no_mangle]
pub unsafe extern "C" fn open_visual_history(ptr: *mut u8, len: usize) {
    let Some(input) = take_json(ptr, len) else {
        return;
    };
    let (Some(project), Some(id)) = (input["projectId"].as_str(), input["id"].as_str()) else {
        return;
    };
    let request = next_request();
    let accepted = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.starting.is_some() {
            return false;
        }
        state.origin = None;
        state.settings = first_settings();
        state.retry = None;
        state.loading = Some(request);
        true
    });
    if accepted {
        form("<p role=\"status\">正在读取原参数…</p>");
        notice("");
        let path = format!(
            "/api/visual/history?projectId={}&id={}",
            url_value(project),
            url_value(id)
        );
        get(path.as_ptr(), path.len(), request);
    }
}

#[no_mangle]
pub unsafe extern "C" fn select_visual_template(ptr: *mut u8, len: usize) {
    let Some(mut settings) = take_json(ptr, len) else {
        return;
    };
    let Some(skill) = settings["skillName"]
        .as_str()
        .and_then(visual_catalog::find)
    else {
        return;
    };
    settings["dimensions"] = json!({});
    settings["aspectRatio"] = default_ratio(skill).into();
    STATE.with(|state| state.borrow_mut().settings = settings);
    render();
}

#[no_mangle]
pub extern "C" fn reset_visual() {
    if STATE.with(|state| state.borrow().starting.is_some()) {
        return;
    }
    STATE.with(|state| {
        *state.borrow_mut() = Visual {
            settings: first_settings(),
            ..Default::default()
        }
    });
    notice("");
    render();
}

#[no_mangle]
pub unsafe extern "C" fn start_visual(ptr: *mut u8, len: usize) {
    let Some(input) = take_json(ptr, len) else {
        return;
    };
    let Some(proposal) = input["requestId"]
        .as_str()
        .filter(|id| super::thread_id(id))
    else {
        return;
    };
    let request = next_request();
    let body = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.starting.is_some() || state.loading.is_some() {
            return None;
        }
        let mut body = json!({"settings":input["settings"]});
        if let Some(origin) = &state.origin {
            body["origin"] = json!({"projectId":origin["projectId"],"id":origin["id"]});
        }
        let selected = state
            .retry
            .as_ref()
            .filter(|(previous, _)| previous == &body)
            .map(|(_, id)| id.as_str())
            .unwrap_or(proposal)
            .to_owned();
        state.retry = Some((body.clone(), selected.clone()));
        state.settings = input["settings"].clone();
        state.starting = Some(request);
        body["requestId"] = selected.into();
        Some(body.to_string())
    });
    if let Some(body) = body {
        notice("正在准备图片创作会话…");
        let path = "/api/visual/start";
        post(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    }
}

pub(super) fn receive(request: u32, status: u32, result: Option<&Value>) -> bool {
    let state = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.loading == Some(request) {
            state.loading = None;
            return Some(true);
        }
        if state.starting == Some(request) {
            state.starting = None;
            return Some(false);
        }
        None
    });
    let Some(restoring) = state else {
        return false;
    };
    let valid = result.filter(|_| status == 200);
    if restoring {
        if let Some(data) = valid.filter(|data| {
            data["item"]["tool"]
                .as_str()
                .and_then(visual_catalog::find)
                .is_some()
        }) {
            let previous = data["settings"].is_object();
            STATE.with(|state| {
                let mut state = state.borrow_mut();
                state.origin = Some(data["item"].clone());
                if previous {
                    state.settings = data["settings"].clone();
                } else {
                    let tool = data["item"]["tool"].as_str().unwrap_or_default();
                    state.settings["skillName"] = tool.into();
                    state.settings["aspectRatio"] = visual_catalog::find(tool)
                        .map(default_ratio)
                        .unwrap_or_default()
                        .into();
                }
            });
            notice(data["notice"].as_str().unwrap_or(if previous {
                "已恢复原创作参数和同批成品。"
            } else {
                "请重新选择创作参数。"
            }));
        } else {
            notice(error(result, "无法读取旧图片创作参数。"));
        }
        render();
    } else if let Some(data) = valid.filter(|data| {
        data["link"]["rustReadOnly"] == true && data["draftState"]["draft"].is_string()
    }) {
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            state.retry = None;
            state.ready = Some(data.clone());
        });
        notice("");
    } else {
        notice(error(result, "图片创作会话暂未确认，请重试。"));
    }
    true
}

#[no_mangle]
pub extern "C" fn open_visual_conversation() -> bool {
    STATE
        .with(|state| state.borrow_mut().ready.take())
        .is_some_and(history::open_project_conversation)
}

#[no_mangle]
pub unsafe extern "C" fn open_visual_preview(ptr: *mut u8, len: usize) -> bool {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(style) = std::str::from_utf8(&bytes) else {
        return false;
    };
    let ready = STATE.with(|state| {
        let mut state = state.borrow_mut();
        let Some(option) = state.settings["skillName"]
            .as_str()
            .and_then(visual_catalog::find)
            .and_then(style_options)
            .and_then(|options| options.iter().find(|item| item["value"] == style))
        else {
            return false;
        };
        if preview_page(option, 0).is_none() {
            return false;
        }
        state.preview = Some((option, 0));
        true
    });
    if ready {
        render_preview();
    }
    ready
}

#[no_mangle]
pub extern "C" fn step_visual_preview(direction: i32) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if let Some((option, page)) = state.preview {
            let next = if direction < 0 {
                page.saturating_sub(1)
            } else {
                page.saturating_add(1)
            };
            if preview_page(option, next).is_some() {
                state.preview = Some((option, next));
            }
        }
    });
    render_preview();
}

fn style_options(catalogue: &Value) -> Option<&Vec<Value>> {
    catalogue["dimensions"]
        .as_array()?
        .iter()
        .find(|field| field["key"] == "style")?["options"]
        .as_array()
}

fn preview_page(option: &Value, index: usize) -> Option<(&str, &str)> {
    let (url, label) = if let Some(pages) = option["previewPages"].as_array() {
        let page = pages.get(index)?;
        (page["url"].as_str()?, page["label"].as_str()?)
    } else if index == 0 {
        (option["previewUrl"].as_str()?, option["label"].as_str()?)
    } else {
        return None;
    };
    visual_catalog::preview_file(url).map(|_| (url, label))
}

fn render_preview() {
    let html = STATE.with(|state| {
        let state = state.borrow();
        let (option, index) = state.preview?;
        let (url, label) = preview_page(option, index)?;
        let title = field(&option["label"]);
        let style = field(&option["value"]);
        let label = escape(label);
        let pages = option["previewPages"].as_array().map_or(1, Vec::len);
        let paging = if pages > 1 {
            let previous = if index == 0 { " disabled" } else { "" };
            let next = if index + 1 >= pages { " disabled" } else { "" };
            format!("<div class=\"visual-preview-paging\"><button type=\"button\" data-preview-step=\"-1\"{previous}>上一页</button><span>{} / {pages}</span><button type=\"button\" data-preview-step=\"1\"{next}>下一页</button></div>", index + 1)
        } else { String::new() };
        Some(format!("<header><h2>{title}</h2><span>{label}</span></header><img src=\"{}\" alt=\"{title} {label}\">{paging}<button type=\"button\" data-use-visual-style=\"{style}\">使用此风格</button>", escape(url)))
    });
    if let Some(html) = html {
        unsafe { set_markup(PREVIEW, html.as_ptr(), html.len()) };
    }
}

fn render() {
    let html = STATE.with(|state| {
        let state = state.borrow();
        let settings = &state.settings;
        let Some(catalogue) = settings["skillName"].as_str().and_then(visual_catalog::find) else { return String::new(); };
        let mut html = String::from("<form id=\"visual-settings\" class=\"visual-workbench\"><aside class=\"visual-middle\" aria-label=\"风格参考与参数\">");
        if let Some(options) = style_options(catalogue) {
            let current_style = settings["dimensions"]["style"].as_str().unwrap_or("");
            html.push_str("<section class=\"visual-gallery\"><h2>风格参考</h2><div class=\"visual-gallery__grid\">");
            for item in options {
                let Some((url, _)) = preview_page(item, 0) else { continue; };
                let title = field(&item["label"]);
                let style = field(&item["value"]);
                let selected = if item["value"].as_str() == Some(current_style) { " aria-pressed=\"true\"" } else { "" };
                write!(html, "<button type=\"button\" data-visual-preview=\"{style}\"{selected}><img src=\"{}\" alt=\"{title}\" loading=\"lazy\" decoding=\"async\"><span>{title}</span></button>", escape(url)).unwrap();
            }
            html.push_str("</div></section>");
        }
        html.push_str("<section class=\"visual-params\"><h2>做图设置</h2><div class=\"visual-options\"><label class=\"visually-hidden\">创作类型<select name=\"skillName\">");
        for tool in visual_catalog::catalogs() {
            option(&mut html, &tool["skillName"], &tool["displayName"], &catalogue["skillName"]);
        }
        html.push_str("</select></label>");
        for dimension in catalogue["dimensions"].as_array().into_iter().flatten() {
            let Some(key) = dimension["key"].as_str() else { continue; };
            let configured = &settings["dimensions"][key];
            if matches!(key, "count" | "slides") && configured.is_null() { continue; }
            let selected = if configured.is_null() { &dimension["default"] } else { configured };
            write!(html,"<label>{}<select data-visual-dimension=\"{}\">",field(&dimension["label"]),escape(key)).unwrap();
            for choice in dimension["options"].as_array().into_iter().flatten() {
                option(&mut html, &choice["value"], &choice["label"], selected);
            }
            html.push_str("</select></label>");
        }
        html.push_str("<label>画幅<select name=\"aspectRatio\">");
        for ratio in catalogue["aspectRatios"].as_array().into_iter().flatten() {
            option(&mut html, &ratio["value"], &ratio["label"], &settings["aspectRatio"]);
        }
        html.push_str("</select></label><label>正文来源<select name=\"sourceMode\">");
        option(&mut html,&json!("project"),&json!("项目正文"),&settings["sourceMode"]);
        option(&mut html,&json!("paste"),&json!("粘贴正文"),&settings["sourceMode"]);
        html.push_str("</select></label></div></section></aside><section class=\"visual-main\" aria-label=\"创作内容\">");
        if let Some(origin) = &state.origin {
            write!(html,"<section class=\"visual-sources\"><h2>{}</h2><div class=\"visual-sources__grid\">",field(&origin["projectName"])).unwrap();
            let project = origin["projectId"].as_str().unwrap_or_default();
            let id = origin["id"].as_str().unwrap_or_default();
            for file in origin["files"].as_array().into_iter().flatten() {
                let Some(name) = file["name"].as_str() else { continue; };
                if file["image"] == true {
                    let url = format!("/api/history/file?projectId={}&id={}&name={}",url_value(project),url_value(id),url_value(name));
                    write!(html,"<img src=\"{}\" alt=\"{}\" loading=\"lazy\">",escape(&url),escape(name)).unwrap();
                }
            }
            html.push_str("</div></section>");
        }
        write!(html,"<div class=\"visual-editor-card\"><label>参考正文<textarea name=\"sourceText\" rows=\"10\" placeholder=\"粘贴或导入要生成图片的正文内容…\">{}</textarea></label><label>补充要求<textarea name=\"extraRequirements\" rows=\"4\" placeholder=\"可选：补充字数、重点、配色或受众要求…\">{}</textarea></label><div class=\"visual-submit-row\"><button type=\"submit\">按当前配置发起创作</button></div></div></section></form>",field(&settings["sourceText"]),field(&settings["extraRequirements"])).unwrap();
        html
    });
    form(&html);
}

fn default_ratio(catalogue: &Value) -> &str {
    catalogue["aspectRatios"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|ratio| ratio["default"] == true)
        .and_then(|ratio| ratio["value"].as_str())
        .unwrap_or("3:4")
}

fn option(html: &mut String, value: &Value, label: &Value, selected: &Value) {
    let selected = if value == selected { " selected" } else { "" };
    write!(
        html,
        "<option value=\"{}\"{selected}>{}</option>",
        field(value),
        field(label)
    )
    .unwrap();
}

fn field(value: &Value) -> String {
    escape(value.as_str().unwrap_or_default())
}
fn error<'a>(result: Option<&'a Value>, fallback: &'a str) -> &'a str {
    result
        .and_then(|data| data["error"].as_str())
        .unwrap_or(fallback)
}
fn form(html: &str) {
    unsafe { set_markup(FORM, html.as_ptr(), html.len()) }
}
fn notice(message: &str) {
    unsafe { set_text(NOTICE, message.as_ptr(), message.len()) }
}
unsafe fn take_json(ptr: *mut u8, len: usize) -> Option<Value> {
    serde_json::from_slice(&Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len))).ok()
}
