use super::{get, next_request, post, set_markup, thread_id, transcript::escape};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

const CONTENT: u32 = 50;
const PREVIEW: u32 = 51;
const API: &str = "/api/xiaohongshu-products/";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Load,
    Add,
    Trash,
    Batch,
}

#[derive(Default)]
struct Page {
    project: Option<(String, String)>,
    visible: bool,
    pending: Option<(u32, Action)>,
    workspace: Option<Value>,
    notice: String,
    error: String,
}

thread_local! {
    static PAGE: RefCell<Page> = RefCell::new(Page::default());
}

pub(super) fn workspace(bootstrap: &Value) {
    let value = &bootstrap["businessWorkspaces"]["products"];
    let current = value["id"]
        .as_str()
        .filter(|id| thread_id(id) && value["status"] != "missing")
        .zip(value["path"].as_str())
        .map(|(id, path)| (id.to_owned(), path.to_owned()));
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.project == current {
            return;
        }
        let visible = page.visible;
        *page = Page {
            project: current,
            visible,
            ..Page::default()
        };
        if visible {
            page.load();
        }
    });
}

#[no_mangle]
pub extern "C" fn open_products() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        page.visible = true;
        page.load();
    });
}

#[no_mangle]
pub unsafe extern "C" fn update_products(ptr: *mut u8, size: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, size));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.pending.is_some() {
            return;
        }
        let Some((project, _)) = page.project.as_ref() else { return };
        let (action, path, body) = match input["action"].as_str() {
            Some("add") => (Action::Add, format!("{API}templates"), json!({
                "projectId": project, "name": input["name"], "referencePath": input["referencePath"]
            })),
            Some("batch") => (Action::Batch, format!("{API}batches"), json!({
                "projectId": project, "productName": input["productName"]
            })),
            Some("trash") => {
                let Some(id) = input["id"].as_str().filter(|id| safe_id(id)) else { return };
                if !page.templates().iter().flat_map(|group| images(group)).any(|item|
                    item["id"] == id && item["custom"] == true) {
                    return;
                }
                (Action::Trash, format!("{API}templates/{id}/trash"), json!({}))
            }
            _ => return,
        };
        let request = next_request();
        let body = body.to_string();
        page.pending = Some((request, action));
        page.notice.clear();
        page.error.clear();
        page.render();
        post(path.as_ptr(), path.len(), body.as_ptr(), body.len(), request);
    });
}

#[no_mangle]
pub unsafe extern "C" fn open_product_preview(ptr: *mut u8, size: usize) -> bool {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, size));
    let Ok(id) = std::str::from_utf8(&bytes) else {
        return false;
    };
    PAGE.with(|page| {
        let page = page.borrow();
        let Some(group) = page.templates().iter().find(|group| group["id"] == id) else {
            return false;
        };
        let mut html = String::from("<div class=\"product-preview-images\">");
        for item in images(group) {
            let Some(url) = preview_url(item) else {
                continue;
            };
            let title = item["name"].as_str().unwrap_or_default();
            write!(
                html,
                "<figure><img src=\"{}\" alt=\"{}\" loading=\"lazy\"><figcaption>{}</figcaption>",
                escape(url),
                escape(title),
                escape(title)
            )
            .unwrap();
            if item["custom"] == true {
                trash_button(&mut html, item, page.pending.is_some());
            }
            html.push_str("</figure>");
        }
        html.push_str("</div>");
        set_markup(PREVIEW, html.as_ptr(), html.len());
        true
    })
}

pub(super) fn receive(request: u32, status: u32, result: Option<&Value>) -> bool {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        let Some((expected, action)) = page.pending.filter(|(expected, _)| *expected == request)
        else {
            return false;
        };
        debug_assert_eq!(expected, request);
        page.pending = None;
        if let Some(result) = result.filter(|_| matches!(status, 200 | 201)) {
            match action {
                Action::Load
                    if result["templates"].is_array()
                        && page
                            .project
                            .as_ref()
                            .is_some_and(|(id, _)| result["projectId"] == *id) =>
                {
                    page.workspace = Some(result.clone());
                }
                Action::Add if result["custom"] == true && result["id"].is_string() => {
                    page.notice = "模板已登记。".into();
                    page.load();
                    return true;
                }
                Action::Trash if result["trashed"] == true => {
                    page.notice = "模板已移入回收区。".into();
                    page.load();
                    return true;
                }
                Action::Batch
                    if result["batchDirectory"].is_string()
                        && result["directories"].is_object() =>
                {
                    page.notice = format!(
                        "已创建商品批次：{}",
                        result["batchDirectory"].as_str().unwrap_or_default()
                    );
                }
                _ => page.error = "商品工作台未收到有效回执，请刷新核对。".into(),
            }
        } else {
            page.error = result
                .and_then(|value| value["error"].as_str())
                .unwrap_or("商品工作台操作未完成，请重试。")
                .into();
        }
        page.render();
        true
    })
}

impl Page {
    fn load(&mut self) {
        if self.pending.is_none() {
            self.error.clear();
            if let Some((project, _)) = &self.project {
                let url = format!("{API}workspace?projectId={project}");
                let request = next_request();
                self.pending = Some((request, Action::Load));
                unsafe { get(url.as_ptr(), url.len(), request) };
            }
        }
        self.render();
    }

    fn templates(&self) -> &[Value] {
        self.workspace
            .as_ref()
            .and_then(|data| data["templates"].as_array())
            .map_or(&[], Vec::as_slice)
    }

    fn render(&self) {
        let mut html = String::new();
        if self.project.is_none() {
            html.push_str("<p>商品工作区尚未登记。</p>");
        }
        if self.pending.is_some() {
            html.push_str("<p role=\"status\">正在处理商品工作区…</p>");
        }
        if !self.notice.is_empty() {
            write!(html, "<p role=\"status\">{}</p>", escape(&self.notice)).unwrap();
        }
        if !self.error.is_empty() {
            write!(html, "<p role=\"alert\">{}</p>", escape(&self.error)).unwrap();
        }
        if let Some(data) = &self.workspace {
            if let Some(path) = data["outputDirectory"].as_str() {
                write!(
                    html,
                    "<p class=\"product-output\">商品保存位置 <span>{}</span></p>",
                    escape(path)
                )
                .unwrap();
            }
            html.push_str("<div class=\"product-templates\">");
            for group in self.templates() {
                let Some(id) = group["id"].as_str().filter(|id| safe_id(id)) else {
                    continue;
                };
                let Some(url) = preview_url(group) else {
                    continue;
                };
                let title = group["name"].as_str().unwrap_or_default();
                write!(html, "<article><button type=\"button\" class=\"product-template\" data-product-preview=\"{id}\"><img src=\"{}\" loading=\"lazy\" alt=\"\"><span>{}</span><small>{} 张</small></button>",
                    escape(url), escape(title), images(group).len()).unwrap();
                if group["custom"] == true && images(group).len() == 1 {
                    trash_button(&mut html, group, self.pending.is_some());
                }
                html.push_str("</article>");
            }
            html.push_str("</div>");
        }
        unsafe { set_markup(CONTENT, html.as_ptr(), html.len()) };
    }
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 50
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn images(group: &Value) -> &[Value] {
    group["images"].as_array().map_or(&[], Vec::as_slice)
}

fn preview_url(template: &Value) -> Option<&str> {
    let id = template["id"].as_str().filter(|id| safe_id(id))?;
    template["previewUrl"]
        .as_str()
        .filter(|url| *url == format!("{API}templates/{id}/preview"))
}

fn trash_button(html: &mut String, template: &Value, busy: bool) {
    if let Some(id) = template["id"].as_str().filter(|id| safe_id(id)) {
        let name = escape(template["name"].as_str().unwrap_or_default());
        let disabled = if busy { " disabled" } else { "" };
        write!(html, "<button type=\"button\" data-product-trash=\"{id}\" data-product-name=\"{name}\"{disabled}>移入回收区</button>").unwrap();
    }
}
