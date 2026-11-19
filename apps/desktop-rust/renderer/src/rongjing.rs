use crate::{
    get, next_request, post, set_markup, thread_id,
    transcript::{escape, url_value},
};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::HashMap, fmt::Write};

const ACTIONS: u32 = 14;
const TEMPLATES: u32 = 15;
const SOURCES: u32 = 16;
const OUTPUT: u32 = 17;
const HISTORY: u32 = 18;
const COLLAGE_PREVIEW: u32 = 52;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Request {
    Templates,
    Start,
    Poll,
    Cancel,
    History,
    Selected,
    CollagePreview,
}

#[derive(Default)]
struct Page {
    opened: bool,
    project: Option<String>,
    templates: Vec<String>,
    catalogue_loaded: bool,
    requests: HashMap<u32, Request>,
    sources: Vec<(String, String)>,
    group: String,
    importing: bool,
    uncertain: bool,
    submission: Option<Value>,
    history_loaded: bool,
    job: Value,
    notice: String,
    collage_open: bool,
    next_collage_preview: Option<Value>,
    collage_response_current: bool,
}

thread_local! { static PAGE: RefCell<Page> = RefCell::new(Page::default()); }

pub(super) fn workspace(value: &Value) {
    let project = &value["businessWorkspaces"]["rongjing"];
    if let Some(id) = project["id"]
        .as_str()
        .filter(|id| thread_id(id) && project["status"] != "missing")
    {
        PAGE.with(|page| {
            let mut page = page.borrow_mut();
            if page.project.as_deref() != Some(id) {
                page.project = Some(id.to_owned());
                page.sources.clear();
                page.group.clear();
                page.job = Value::Null;
                page.submission = None;
                page.uncertain = false;
                page.history_loaded = false;
                page.next_collage_preview = None;
                page.collage_response_current = false;
                markup_for(COLLAGE_PREVIEW, "");
            }
            page.render_controls();
            if page.opened {
                page.history();
            }
        });
    }
}

pub(super) fn receive(id: u32, status: u32, value: Option<&Value>) -> bool {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        let Some(request) = page.requests.remove(&id) else {
            return false;
        };
        if request == Request::CollagePreview {
            if std::mem::take(&mut page.collage_response_current) {
                let preview = value.filter(|data| status == 200 &&
                    page.project.as_deref() == data["projectId"].as_str());
                if let Some(id) = preview.and_then(|data| data["previewId"].as_str()).filter(|id| thread_id(id)) {
                    markup_for(COLLAGE_PREVIEW, &format!("<img src=\"/api/rongjing/previews/{id}\" alt=\"拼图第一页预览\">"));
                } else {
                    let error = value.and_then(|data| data["error"].as_str()).unwrap_or("拼图预览未生成");
                    markup_for(COLLAGE_PREVIEW, &format!("<p>{}</p>", escape(error)));
                }
            }
            page.request_collage_preview();
            return true;
        }
        if let Some(value) = value.filter(|_| matches!(status, 200 | 201)) {
            match request {
                Request::Templates => page.receive_templates(value),
                Request::History => {
                    page.history_loaded = value["jobs"].is_array();
                    if !page.running() && !page.uncertain && !page.pending(Request::Start) {
                        if let Some(job) =
                            value["jobs"].as_array().into_iter().flatten().find(|job| {
                                job["status"] == "running"
                                    && page.project.as_deref() == job["projectId"].as_str()
                                    && job["id"].as_str().is_some_and(thread_id)
                            })
                        {
                            page.job = job.clone();
                            page.render_job();
                        }
                    }
                    page.render_history(value);
                }
                _ => {
                    if page.project.as_deref() == value["projectId"].as_str()
                        && value["id"].as_str().is_some_and(thread_id)
                    {
                        if page.job["id"] == value["id"]
                            && !page.running()
                            && !page.uncertain
                            && value["status"] == "running"
                        {
                            page.render_controls();
                            return true;
                        }
                        let refresh_history = value["status"] != "running"
                            && matches!(request, Request::Poll | Request::Cancel | Request::Start);
                        page.job = value.clone();
                        if request == Request::Start || page.uncertain && request == Request::Poll {
                            page.uncertain = false;
                            page.submission = None;
                            page.notice.clear();
                        }
                        page.render_job();
                        if refresh_history {
                            page.history();
                        }
                    } else if request == Request::Start {
                        page.confirm_submission();
                    }
                }
            }
        } else {
            if request == Request::Start && (status == 0 || status >= 500) {
                page.confirm_submission();
            } else if page.uncertain && request == Request::Poll {
                // An absent receipt is not proof that an in-flight submission was rejected.
            } else {
                if request == Request::Start {
                    page.submission = None;
                    page.uncertain = false;
                    if page.job["status"] == "confirming" {
                        page.job = Value::Null;
                    }
                }
                page.notice = value
                    .and_then(|value| value["error"].as_str())
                    .unwrap_or("暂时无法连接融景，请稍后查看。")
                    .into();
            }
        }
        page.render_controls();
        true
    })
}

#[no_mangle]
pub extern "C" fn open_rongjing() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        page.opened = true;
        if !page.catalogue_loaded {
            page.read(Request::Templates, "/api/rongjing/templates");
        }
        page.history();
        page.render_controls();
    });
}

#[no_mangle]
pub extern "C" fn poll_rongjing() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.running() || page.uncertain {
            page.job_request(Request::Poll, "");
        }
    });
}

#[no_mangle]
pub extern "C" fn refresh_rongjing_templates() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        page.requests.retain(|_, request| *request != Request::Templates);
        page.read(Request::Templates, "/api/rongjing/templates");
    });
}

#[no_mangle]
pub extern "C" fn begin_rongjing_import() -> u32 {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.project.is_none()
            || page.importing
            || page.running()
            || page.pending(Request::Start)
        {
            return 0;
        }
        page.importing = true;
        page.next_collage_preview = None;
        page.collage_response_current = false;
        if page.collage_open {
            markup_for(COLLAGE_PREVIEW, "<p>正在导入图片…</p>");
        }
        page.notice = "正在导入图片…".into();
        page.render_controls();
        1
    })
}

#[no_mangle]
pub unsafe extern "C" fn finish_rongjing_import(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if !page.importing {
            return;
        }
        page.importing = false;
        if page.project.as_deref() == value["project"].as_str() {
            let files = value["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|file| {
                    let id = file["sourceId"].as_str()?;
                    let (uuid, extension) = id.rsplit_once('.')?;
                    if !thread_id(uuid)
                        || !matches!(extension, "png" | "jpg" | "webp" | "bmp" | "tif" | "tiff")
                    {
                        return None;
                    }
                    Some((id.to_owned(), file["name"].as_str()?.to_owned()))
                })
                .collect::<Vec<_>>();
            if !files.is_empty() {
                page.sources = files;
                page.group = value["group"]
                    .as_str()
                    .filter(|name| !name.is_empty())
                    .unwrap_or(&page.sources[0].1)
                    .to_owned();
            }
            page.notice = value["error"].as_str().unwrap_or_default().into();
        }
        page.render_controls();
    });
}

#[no_mangle]
pub unsafe extern "C" fn submit_rongjing(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if !page.can_start() { return; }
        let Some(id) = value["submissionId"].as_str().filter(|id| thread_id(id)) else { return; };
        let payload = if value["mode"] == "collage" {
            match page.collage_payload(&value) {
                Ok(mut payload) => {
                    payload["submissionId"] = json!(id);
                    payload
                }
                Err(error) => {
                    page.notice = error.into();
                    page.render_controls();
                    return;
                }
            }
        } else {
            let sources: Vec<_> = page.sources.iter().map(|(id,_)| json!({"sourceId":id})).collect();
            let keys: Vec<_> = value["templateKeys"].as_array().into_iter().flatten().filter_map(Value::as_str)
                .filter(|key| page.templates.iter().any(|template| template == key)).collect();
            if keys.is_empty() {
                page.notice = "请先选择模板。".into();
                page.render_controls();
                return;
            }
            json!({"submissionId":id,"groups":[{"id":"rongjing","name":page.group,"sources":sources,"templateKeys":keys}],
                "fit":value["fit"],"format":value["format"],"maxWidth":value["maxWidth"].as_str().and_then(|width| width.parse::<u32>().ok()).unwrap_or(0),
                "realismEnabled":value["realismEnabled"] == "on",
                "realismStrength":value["realismStrength"].as_str().and_then(|strength| strength.parse::<u8>().ok()).filter(|strength|*strength<=100).unwrap_or(0)})
        };
        if let Some(path) = page.jobs_path() {
            page.notice.clear();
            page.submission = Some(payload.clone());
            page.write(Request::Start, &path, payload);
            page.render_controls();
        }
    });
}

#[no_mangle]
pub unsafe extern "C" fn preview_rongjing_collage(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else { return; };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        page.collage_open = value.is_object();
        page.next_collage_preview = None;
        page.collage_response_current = false;
        if !page.collage_open {
            markup_for(COLLAGE_PREVIEW, "");
        } else if page.importing {
            markup_for(COLLAGE_PREVIEW, "<p>正在导入图片…</p>");
        } else {
            match page.collage_payload(&value) {
                Ok(payload) => {
                    page.next_collage_preview = Some(payload);
                    markup_for(COLLAGE_PREVIEW, "<p>正在生成预览…</p>");
                    page.request_collage_preview();
                }
                Err(error) => markup_for(COLLAGE_PREVIEW, &format!("<p>{}</p>", escape(error))),
            }
        }
    });
}

#[no_mangle]
pub extern "C" fn retry_rongjing() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if !page.uncertain {
            return;
        }
        let (Some(path), Some(payload)) = (page.jobs_path(), page.submission.clone()) else {
            return;
        };
        page.write(Request::Start, &path, payload);
        page.render_controls();
    });
}

#[no_mangle]
pub extern "C" fn cancel_rongjing() {
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.running() {
            page.job_request(Request::Cancel, "/cancel");
            page.render_controls();
        }
    });
}

#[no_mangle]
pub extern "C" fn history_rongjing() {
    PAGE.with(|page| page.borrow_mut().history());
}

#[no_mangle]
pub unsafe extern "C" fn select_rongjing(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Some(id) = std::str::from_utf8(&bytes).ok().filter(|id| thread_id(id)) else {
        return;
    };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if !page.running()
            && !page.uncertain
            && !page.pending(Request::Start)
            && !page.pending(Request::Cancel)
            && !page.pending(Request::Poll)
        {
            if let Some(path) = page.jobs_path() {
                page.read(Request::Selected, &format!("{path}/{id}"));
            }
        }
    });
}

impl Page {
    fn running(&self) -> bool {
        self.job["status"] == "running"
    }

    fn pending(&self, request: Request) -> bool {
        self.requests.values().any(|value| *value == request)
    }

    fn confirm_submission(&mut self) {
        self.uncertain = true;
        self.notice = "提交结果未确认。可以按原任务编号重试。".into();
        self.job = json!({"id":self.submission.as_ref().map(|input| &input["submissionId"]),"projectId":self.project,"status":"confirming"});
        self.history();
    }

    fn can_start(&self) -> bool {
        self.project.is_some()
            && self.history_loaded
            && !self.sources.is_empty()
            && !self.importing
            && !self.running()
            && !self.uncertain
            && !self.pending(Request::Start)
            && !self.pending(Request::Cancel)
            && !self.pending(Request::Poll)
            && !self.pending(Request::Selected)
    }

    fn jobs_path(&self) -> Option<String> {
        self.project
            .as_ref()
            .map(|id| format!("/api/projects/{id}/rongjing/jobs"))
    }

    fn collage_payload(&self, value: &Value) -> Result<Value, &'static str> {
        if self.sources.is_empty() {
            return Err("请先选择拼图图片。");
        }
        let number = |key:&str| value[key].as_str().and_then(|text| text.parse::<u32>().ok());
        let (Some(rows),Some(cols),Some(gap),Some(padding)) = (
            number("collageRows"),number("collageCols"),number("collageGap"),number("collagePadding"),
        ) else { return Err("请填写拼图的行列、间距和边距。"); };
        let background = value["collageBackground"].as_str().unwrap_or("auto");
        let background_id = if background == "image" {
            Some(value["collageBackgroundId"].as_str().filter(|id| !id.is_empty())
                .ok_or("请先选择并上传背景图。")?)
        } else { None };
        let sources: Vec<_> = self.sources.iter().map(|(id,_)| json!({"sourceId":id})).collect();
        Ok(json!({"kind":"collage","format":value["format"],"sources":sources,"appearance":{"background":background},
            "backgroundId":background_id,"backgroundBlur":number("collageBlur").unwrap_or(32),
            "sourceName":format!("{}-拼图",self.group),"template":{"layout":value["collageLayout"],
                "rows":rows,"cols":cols,"gap":gap,"padding":padding,"backgroundColor":value["collageColor"],
                "cellAspectRatio":0,"outputWidth":1200,"outputHeight":1600}}))
    }

    fn request_collage_preview(&mut self) {
        if self.pending(Request::CollagePreview) || self.importing || !self.collage_open {
            return;
        }
        if let (Some(project), Some(payload)) = (&self.project, self.next_collage_preview.take()) {
            let path = format!("/api/projects/{project}/rongjing/collage-preview");
            self.collage_response_current = true;
            self.write(Request::CollagePreview, &path, payload);
        }
    }

    fn history(&mut self) {
        if let Some(path) = self.jobs_path() {
            self.read(Request::History, &path);
        }
    }

    fn read(&mut self, request: Request, path: &str) {
        if self.pending(request) {
            return;
        }
        let id = next_request();
        self.requests.insert(id, request);
        unsafe { get(path.as_ptr(), path.len(), id) };
    }

    fn write(&mut self, request: Request, path: &str, body: Value) {
        if self.pending(request) {
            return;
        }
        let id = next_request();
        self.requests.insert(id, request);
        let body = body.to_string();
        unsafe { post(path.as_ptr(), path.len(), body.as_ptr(), body.len(), id) };
    }

    fn job_request(&mut self, request: Request, suffix: &str) {
        let Some(id) = self.job["id"].as_str().filter(|id| thread_id(id)) else {
            return;
        };
        let Some(base) = self.jobs_path() else {
            return;
        };
        let path = format!("{base}/{id}{suffix}");
        if request == Request::Cancel {
            self.write(request, &path, json!({}));
        } else if !self.pending(Request::Cancel) {
            self.read(request, &path);
        }
    }

    fn receive_templates(&mut self, value: &Value) {
        let mut markup = String::new();
        self.templates.clear();
        self.catalogue_loaded = true;
        for template in value["templates"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| {
                matches!(
                    entry["templateType"].as_str(),
                    Some("screen" | "document_paper")
                )
            })
        {
            let (Some(key), Some(name)) = (template["key"].as_str(), template["name"].as_str())
            else {
                continue;
            };
            self.templates.push(key.to_owned());
            let key_value = escape(key);
            let url = url_value(key);
            let name = escape(name);
            let category = escape(template["category"].as_str().unwrap_or_default());
            write!(&mut markup,"<div class=\"rongjing-card\"><label><img src=\"/api/rongjing/templates/{url}/background\" alt=\"\" loading=\"lazy\"><span><input name=\"templateKeys\" type=\"checkbox\" value=\"{key_value}\">{name}</span><small>{category}</small></label><button type=\"button\" data-rongjing-edit=\"{key_value}\" aria-label=\"编辑 {name}\">编辑</button></div>").unwrap();
        }
        if self.templates.is_empty() {
            markup.push_str("<p>当前没有可用的模板。</p>");
        }
        markup_for(TEMPLATES, &markup);
    }

    fn render_controls(&self) {
        let source_count = self.sources.len();
        let names: Vec<_> = self.sources.iter().map(|(_, name)| escape(name)).collect();
        if source_count > 0 {
            let names = names.join("、");
            markup_for(
                SOURCES,
                &format!("<p title=\"{names}\">已导入 {source_count} 张图片</p>"),
            );
        } else {
            markup_for(SOURCES, "");
        }
        let project = self.project.as_deref().unwrap_or_default();
        let collage = if self.can_start() { "" } else { " disabled" };
        let batch = if self.can_start() && !self.templates.is_empty() { "" } else { " disabled" };
        let mut output = format!("<div class=\"rongjing-actions\"><input type=\"hidden\" name=\"project\" value=\"{project}\"><button type=\"submit\" value=\"batch\" formnovalidate{batch}>合成图片</button><button type=\"submit\" value=\"collage\"{collage}>生成拼图</button>");
        if self.running() {
            let dis = if self.pending(Request::Cancel) {
                " disabled"
            } else {
                ""
            };
            write!(
                output,
                "<button type=\"button\" data-rongjing-stop{dis}>停止</button>"
            )
            .unwrap();
        }
        if self.uncertain {
            let dis = if self.pending(Request::Start) {
                " disabled"
            } else {
                ""
            };
            write!(
                output,
                "<button type=\"button\" data-rongjing-retry{dis}>重试提交</button>"
            )
            .unwrap();
        }
        let notice = if self.project.is_none() {
            "融景工作区不可用。"
        } else {
            &self.notice
        };
        if !notice.is_empty() {
            write!(output, "<p role=\"status\">{}</p>", escape(notice)).unwrap();
        }
        output.push_str("</div>");
        markup_for(ACTIONS, &output);
    }

    fn render_job(&self) {
        let Some(base) = self.jobs_path() else {
            return;
        };
        let Some(id) = self.job["id"].as_str().filter(|id| thread_id(id)) else {
            return;
        };
        let status = match self.job["status"].as_str() {
            Some("running") => "正在合成",
            Some("completed") => "已完成",
            Some("failed") => "合成失败",
            Some("cancelled") => "已停止",
            _ => return,
        };
        let total = self.job["total"].as_u64().unwrap_or_default();
        let done = self.job["completed"].as_u64().unwrap_or_default();
        let mut markup = format!("<div role=\"status\"><p>{status} · {done}/{total} 张</p></div>");
        if let Some(error) = self.job["error"].as_str() {
            write!(markup, "<p>{}</p>", escape(error)).unwrap();
        }
        if !self.running()
            && self.job["outputDirectory"].is_null()
            && self.job["results"].as_array().is_some_and(|images| {
                images.iter().any(|image| image["previewUrl"].as_str().is_some_and(|url| !url.is_empty()))
            })
        {
            if let Some(project) = self.project.as_deref() {
                write!(markup, "<div class=\"rongjing-actions\"><button type=\"button\" data-rongjing-export=\"{id}\" data-project=\"{project}\">保存成品到目录</button><p data-rongjing-export-notice role=\"status\"></p></div>").unwrap();
            }
        }
        markup.push_str("<div class=\"rongjing-gallery\">");
        for (index, result) in self.job["results"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let path = format!("{base}/{id}/results/{index}");
            if result["previewUrl"] == path {
                let alt = escape(
                    result["imagePath"]
                        .as_str()
                        .and_then(|name| name.rsplit('/').next())
                        .unwrap_or("合成图片"),
                );
                write!(markup,"<a href=\"{path}\" download=\"{alt}\"><img src=\"{path}\" alt=\"{alt}\" loading=\"lazy\"></a>").unwrap();
            }
        }
        markup.push_str("</div>");
        markup_for(OUTPUT, &markup);
    }

    fn render_history(&self, value: &Value) {
        let mut markup = String::new();
        for job in value["jobs"].as_array().into_iter().flatten() {
            let Some(id) = job["id"].as_str().filter(|id| thread_id(id)) else {
                continue;
            };
            let name = escape(
                job["results"][0]["sourceName"]
                    .as_str()
                    .unwrap_or("图片合成"),
            );
            let count = job["completed"].as_u64().unwrap_or_default();
            write!(
                markup,
                "<button type=\"button\" data-rongjing-job=\"{id}\">{name} · {count} 张</button>"
            )
            .unwrap();
        }
        if markup.is_empty() {
            markup.push_str("<p>暂无合成记录。</p>");
        }
        markup_for(HISTORY, &markup);
    }
}

fn markup_for(element: u32, markup: &str) {
    unsafe { set_markup(element, markup.as_ptr(), markup.len()) };
}
