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
    Start,
    Threads,
}

#[derive(Default)]
struct Page {
    project: Option<(String, String)>,
    visible: bool,
    pending: Option<(u32, Action)>,
    workspace: Option<Value>,
    notice: String,
    error: String,
    selected: Vec<String>,
    ready: Option<Value>,
    retry: Option<(Value, String)>,
    threads: Option<Vec<Value>>,
    cursor: Option<String>,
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
        let action = input["action"].as_str();
        if action == Some("toggleTemplate") {
            if let Some(id) = input["id"].as_str().filter(|id| {
                page.templates().iter().any(|group| group["id"] == *id)
            }) {
                if let Some(index) = page.selected.iter().position(|item| item == id) {
                    page.selected.remove(index);
                } else {
                    page.selected.push(id.into());
                }
                page.render();
            }
            return;
        }
        let Some((project, _)) = page.project.as_ref() else { return };
        if matches!(action, Some("history" | "historyMore")) {
            let mut url = format!("{API}conversations?projectId={project}");
            if action == Some("historyMore") {
                let Some(cursor) = page.cursor.as_deref() else { return };
                write!(url,"&cursor={}",percent_encoding::utf8_percent_encode(cursor,percent_encoding::NON_ALPHANUMERIC)).unwrap();
            } else {
                page.threads = None;
                page.cursor = None;
            }
            let request = next_request();
            page.pending = Some((request, Action::Threads));
            page.error.clear();
            page.render();
            get(url.as_ptr(), url.len(), request);
            return;
        }
        let (action, path, body) = match action {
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
            Some("start") => {
                let Some(task) = input["task"].as_str().filter(|task| matches!(*task, "templates" | "drive" | "upload")) else { return };
                let Some(received) = input["requestId"].as_str().filter(|id| thread_id(id)) else { return };
                let template_ids = if task == "templates" { page.selected.clone() } else { Vec::new() };
                let mut start = json!({"projectId":project,"task":task,"templateIds":template_ids});
                let request_id = page.retry.as_ref().filter(|(key,_)| *key == start)
                    .map(|(_,id)| id.clone()).unwrap_or_else(|| received.to_owned());
                page.retry = Some((start.clone(), request_id.clone()));
                start["requestId"] = request_id.into();
                (Action::Start, format!("{API}conversations"), start)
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
pub extern "C" fn open_product_conversation() -> bool {
    let ready = PAGE.with(|page| page.borrow_mut().ready.take());
    let Some(reply) = ready else { return false };
    let notice = reply["notice"].as_str().unwrap_or_default().to_owned();
    let opened = super::history::open_project_conversation(reply);
    if opened && !notice.is_empty() {
        super::show_directory_notice(&notice);
    }
    opened
}

#[no_mangle]
pub unsafe extern "C" fn resume_product_conversation(ptr: *mut u8, size: usize) -> bool {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, size));
    let Ok(id) = std::str::from_utf8(&bytes) else {
        return false;
    };
    let owned = PAGE.with(|page| {
        page.borrow()
            .threads
            .as_ref()
            .is_some_and(|threads| threads.iter().any(|thread| thread["id"] == id))
    });
    if owned && thread_id(id) {
        super::request_thread(id);
    }
    owned && thread_id(id)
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
                    let groups = result["templates"].as_array().unwrap();
                    page.selected
                        .retain(|id| groups.iter().any(|group| group["id"] == *id));
                    page.workspace = Some(result.clone());
                }
                Action::Start
                    if result["link"]["rustReadOnly"] == true
                        && page.project.as_ref().is_some_and(|(id, cwd)| {
                            result["link"]["projectId"] == *id && result["link"]["cwd"] == *cwd
                        })
                        && result["draftState"]["draft"].is_string()
                        && result["thread"]["id"].as_str().is_some_and(thread_id) =>
                {
                    page.notice = result["notice"].as_str().unwrap_or_default().into();
                    page.ready = Some(result.clone());
                    page.retry = None;
                }
                Action::Threads
                    if result["threads"].is_array()
                        && page
                            .project
                            .as_ref()
                            .is_some_and(|(id, _)| result["projectId"] == *id) =>
                {
                    let next = result["nextCursor"]
                        .as_str()
                        .filter(|value| !value.is_empty());
                    page.cursor = next
                        .filter(|next| page.cursor.as_deref() != Some(*next))
                        .map(str::to_owned);
                    let threads = page.threads.get_or_insert_with(Vec::new);
                    for row in result["threads"].as_array().unwrap() {
                        if row["id"].as_str().is_some_and(thread_id)
                            && !threads.iter().any(|item| item["id"] == row["id"])
                        {
                            threads.push(row.clone());
                        }
                    }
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
            let disabled = if self.pending.is_some() {
                " disabled"
            } else {
                ""
            };
            let _ = data;
            // 模板生成双栏（对齐旧版真机图 11：左侧商品模板单列竖卡 + 右侧纯白主区与底部操作输入卡）
            html.push_str("<div class=\"products-templates-split\" data-product-for=\"templates\"><aside class=\"products-tpl-rail\" aria-label=\"商品模板\"><div class=\"products-tpl-rail__head\"><h3>商品模板</h3><button type=\"button\" class=\"products-tpl-create\" data-product-toggle-create>＋ 创建</button></div><div class=\"product-templates-list\">");
            for group in self.templates() {
                let Some(id) = group["id"].as_str().filter(|id| safe_id(id)) else {
                    continue;
                };
                let Some(url) = preview_url(group) else {
                    continue;
                };
                let title = group["name"].as_str().unwrap_or_default();
                let is_checked = self.selected.iter().any(|choice| choice == id);
                let checked = if is_checked { " checked" } else { "" };
                let sel_attr = if is_checked { " data-selected=\"true\"" } else { "" };
                let kind_label = if group["custom"] == true { "自建模板" } else { "商品参考" };
                write!(html, "<article class=\"product-tpl-row\"{sel_attr}><button type=\"button\" class=\"product-tpl-row__preview\" data-product-preview=\"{id}\" title=\"点击预览模板\"><img src=\"{}\" loading=\"lazy\" alt=\"\"></button><div class=\"product-tpl-row__info\"><div class=\"product-tpl-row__title-row\"><strong class=\"product-template__title\">{}</strong><input type=\"checkbox\" class=\"product-tpl-check\" data-product-template-choice=\"{id}\"{checked}{disabled} aria-label=\"选用 {}\"></div><small>{} 张 · {kind_label}</small>",
                    escape(url), escape(title), escape(title), images(group).len()).unwrap();
                if group["custom"] == true && images(group).len() == 1 {
                    trash_button(&mut html, group, self.pending.is_some());
                }
                html.push_str("</div></article>");
            }
            if self.templates().is_empty() {
                html.push_str("<p class=\"empty-sessions\">暂无商品模板</p>");
            }
            html.push_str("</div></aside><section class=\"products-stage-main\"><div class=\"products-stage-hero\"><span class=\"workbench-mascot\" aria-hidden=\"true\"><svg viewBox=\"0 0 100 100\" focusable=\"false\"><circle class=\"workbench-mascot__body\" cx=\"50\" cy=\"52\" r=\"46\"/><path class=\"workbench-mascot__shine\" d=\"M7.93 53.47A42.1 42.1 0 0 1 51.47 9.93A48 48 0 0 0 7.93 53.47Z\"/><g class=\"workbench-mascot__gaze\"><rect class=\"workbench-mascot__eye\" x=\"33\" y=\"32\" width=\"10\" height=\"28\" rx=\"5\"/><rect class=\"workbench-mascot__eye\" x=\"57\" y=\"32\" width=\"10\" height=\"28\" rx=\"5\"/></g></svg></span><p class=\"conversation-empty__hint\">选择项目，描述创作或处理要求。</p></div><div class=\"products-composer-bar\"><div class=\"products-composer-bar__top\"><span class=\"composer-project-pill\"><svg viewBox=\"0 0 16 16\" aria-hidden=\"true\"><path d=\"M2.2 4.3A1.3 1.3 0 0 1 3.5 3h3l1.2 1.4h4.8A1.3 1.3 0 0 1 13.8 5.7v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3z\"/></svg><span>商品管理</span></span><div class=\"products-composer-bar__actions\">");
            write!(html, "<button type=\"button\" data-product-conversation=\"templates\"{disabled}>新会话</button><button type=\"button\" data-product-history{disabled}>会话记录 ⌄</button>").unwrap();
            if let Some((id, _)) = &self.project {
                write!(html, "<button type=\"button\" data-product-settings=\"{}\">商品设置</button>", escape(id)).unwrap();
            }
            write!(html, "</div></div><textarea class=\"products-composer-input\" rows=\"2\" data-product-draft=\"templates\" placeholder=\"描述要制作的商品图片，或添加参考图…\"></textarea><div class=\"products-composer-bar__foot\"><div class=\"products-composer-bar__left\"><span class=\"composer-static-plus\" aria-hidden=\"true\">＋</span><span class=\"composer-static-approval\">帮我批准</span><span class=\"products-composer-bar__hint\">已选 {} 个模板</span></div><div class=\"products-composer-bar__right\"><span class=\"composer-static-quota\" aria-hidden=\"true\"><svg class=\"quota-ring\" viewBox=\"0 0 18 18\"><circle cx=\"9\" cy=\"9\" r=\"6.5\"/></svg></span><button type=\"button\" class=\"composer-send composer-send--circle\" data-product-conversation=\"templates\"{disabled} aria-label=\"发起模板生成对话\" title=\"发起模板生成对话\"><svg viewBox=\"0 0 20 20\" aria-hidden=\"true\"><path d=\"M10 15V5M5.5 9.5L10 5l4.5 4.5\"/></svg></button></div></div></div>", self.selected.len()).unwrap();
            html.push_str("</section></div>");
            // 网盘资料 / 商品上传全宽主区（对齐真机图 12 同款底部大圆角输入框）
            html.push_str("<div class=\"products-full-stage\" data-product-for=\"drive\"><div class=\"products-stage-hero\"><span class=\"workbench-mascot\" aria-hidden=\"true\"><svg viewBox=\"0 0 100 100\" focusable=\"false\"><circle class=\"workbench-mascot__body\" cx=\"50\" cy=\"52\" r=\"46\"/><path class=\"workbench-mascot__shine\" d=\"M7.93 53.47A42.1 42.1 0 0 1 51.47 9.93A48 48 0 0 0 7.93 53.47Z\"/><g class=\"workbench-mascot__gaze\"><rect class=\"workbench-mascot__eye\" x=\"33\" y=\"32\" width=\"10\" height=\"28\" rx=\"5\"/><rect class=\"workbench-mascot__eye\" x=\"57\" y=\"32\" width=\"10\" height=\"28\" rx=\"5\"/></g></svg></span><p class=\"conversation-empty__hint\">选择项目，描述创作或处理要求。</p></div><div class=\"products-composer-bar\"><div class=\"products-composer-bar__top\"><span class=\"composer-project-pill\"><svg viewBox=\"0 0 16 16\" aria-hidden=\"true\"><path d=\"M2.2 4.3A1.3 1.3 0 0 1 3.5 3h3l1.2 1.4h4.8A1.3 1.3 0 0 1 13.8 5.7v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3z\"/></svg><span>商品管理</span></span><div class=\"products-composer-bar__actions\">");
            if let Some((id, _)) = &self.project {
                let pid = escape(id);
                write!(html, "<button type=\"button\" data-product-file-upload=\"{pid}\">上传文件</button><button type=\"button\" data-product-directory-upload=\"{pid}\">上传目录</button><button type=\"button\" data-product-share=\"{pid}\">网盘分享</button><button type=\"button\" data-product-conversation=\"drive\"{disabled}>新会话</button><button type=\"button\" data-product-history{disabled}>会话记录 ⌄</button>").unwrap();
            }
            write!(html, "</div></div><textarea class=\"products-composer-input\" rows=\"2\" data-product-draft=\"drive\" placeholder=\"告诉我需要上传、整理或分享哪些资料…\"></textarea><div class=\"products-composer-bar__foot\"><div class=\"products-composer-bar__left\"><span class=\"composer-static-plus\" aria-hidden=\"true\">＋</span><span class=\"composer-static-approval\">帮我批准</span></div><div class=\"products-composer-bar__right\"><span class=\"composer-static-quota\" aria-hidden=\"true\"><svg class=\"quota-ring\" viewBox=\"0 0 18 18\"><circle cx=\"9\" cy=\"9\" r=\"6.5\"/></svg></span><button type=\"button\" class=\"composer-send composer-send--circle\" data-product-conversation=\"drive\"{disabled} aria-label=\"发起网盘资料对话\" title=\"发起网盘资料对话\"><svg viewBox=\"0 0 20 20\" aria-hidden=\"true\"><path d=\"M10 15V5M5.5 9.5L10 5l4.5 4.5\"/></svg></button></div></div></div></div>").unwrap();
            html.push_str("<div class=\"products-full-stage\" data-product-for=\"upload\"><div class=\"products-stage-hero\"><span class=\"workbench-mascot\" aria-hidden=\"true\"><svg viewBox=\"0 0 100 100\" focusable=\"false\"><circle class=\"workbench-mascot__body\" cx=\"50\" cy=\"52\" r=\"46\"/><path class=\"workbench-mascot__shine\" d=\"M7.93 53.47A42.1 42.1 0 0 1 51.47 9.93A48 48 0 0 0 7.93 53.47Z\"/><g class=\"workbench-mascot__gaze\"><rect class=\"workbench-mascot__eye\" x=\"33\" y=\"32\" width=\"10\" height=\"28\" rx=\"5\"/><rect class=\"workbench-mascot__eye\" x=\"57\" y=\"32\" width=\"10\" height=\"28\" rx=\"5\"/></g></svg></span><p class=\"conversation-empty__hint\">选择项目，描述创作或处理要求。</p></div><div class=\"products-composer-bar\"><div class=\"products-composer-bar__top\"><span class=\"composer-project-pill\"><svg viewBox=\"0 0 16 16\" aria-hidden=\"true\"><path d=\"M2.2 4.3A1.3 1.3 0 0 1 3.5 3h3l1.2 1.4h4.8A1.3 1.3 0 0 1 13.8 5.7v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3z\"/></svg><span>商品管理</span></span><div class=\"products-composer-bar__actions\">");
            if let Some((id, _)) = &self.project {
                let pid = escape(id);
                write!(html, "<button type=\"button\" data-product-qianfan=\"{pid}\">读取千帆商品</button><button type=\"button\" data-product-conversation=\"upload\"{disabled}>新会话</button><button type=\"button\" data-product-history{disabled}>会话记录 ⌄</button>").unwrap();
            }
            write!(html, "</div></div><textarea class=\"products-composer-input\" rows=\"2\" data-product-draft=\"upload\" placeholder=\"描述要上架的商品、规格或价格核对任务…\"></textarea><div class=\"products-composer-bar__foot\"><div class=\"products-composer-bar__left\"><span class=\"composer-static-plus\" aria-hidden=\"true\">＋</span><span class=\"composer-static-approval\">帮我批准</span></div><div class=\"products-composer-bar__right\"><span class=\"composer-static-quota\" aria-hidden=\"true\"><svg class=\"quota-ring\" viewBox=\"0 0 18 18\"><circle cx=\"9\" cy=\"9\" r=\"6.5\"/></svg></span><button type=\"button\" class=\"composer-send composer-send--circle\" data-product-conversation=\"upload\"{disabled} aria-label=\"发起商品上传对话\" title=\"发起商品上传对话\"><svg viewBox=\"0 0 20 20\" aria-hidden=\"true\"><path d=\"M10 15V5M5.5 9.5L10 5l4.5 4.5\"/></svg></button></div></div></div></div>").unwrap();
            if let Some(threads) = &self.threads {
                html.push_str(
                    "<section class=\"product-history-card\" aria-label=\"商品会话记录\"><h3>会话记录</h3><ul class=\"publishing-rows\">",
                );
                for thread in threads {
                    let id = thread["id"].as_str().unwrap_or_default();
                    let label = thread["name"]
                        .as_str()
                        .filter(|name| !name.is_empty())
                        .or_else(|| thread["preview"].as_str().filter(|text| !text.is_empty()))
                        .unwrap_or("商品会话");
                    write!(
                        html,
                        "<li><button type=\"button\" data-resume-product=\"{id}\">{}</button></li>",
                        escape(label)
                    )
                    .unwrap();
                }
                if threads.is_empty() {
                    html.push_str("<li>暂无商品会话。</li>");
                }
                html.push_str("</ul>");
                if self.cursor.is_some() {
                    write!(html, "<button type=\"button\" data-product-history-more{disabled}>加载更多</button>").unwrap();
                }
                html.push_str("</section>");
            }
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
