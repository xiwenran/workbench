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
const COLLAGE_SOURCES: u32 = 53;
const CLEAN_SOURCES: u32 = 54;
const PAGE_VIDEO_PREVIEW:u32=55;
const EMBED_VIDEO_SOURCES:u32=56;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Request {
    Templates,
    Start,
    Poll,
    Cancel,
    History,
    Selected,
    CollagePreview,
    PageVideoPreview,
}

#[derive(Default)]
struct Page {
    opened: bool,
    project: Option<String>,
    templates: Vec<String>,
    catalogue_loaded: bool,
    requests: HashMap<u32, Request>,
    sources: Vec<(String, String)>,
    videos: Vec<(String,String)>,
    video_overrides:HashMap<String,Vec<String>>,
    screen_templates:Vec<(String,String)>,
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
    collage_items: Vec<(usize, bool)>,
    collage_current: Option<usize>,
    collage_page: usize,
    page_video_preview_current:bool,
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
                page.videos.clear();
                page.video_overrides.clear();
                markup_for(EMBED_VIDEO_SOURCES,"");
                page.collage_items.clear();
                page.collage_current = None;
                page.collage_page = 0;
                markup_for(COLLAGE_SOURCES, "");
                page.render_clean_sources();
                page.page_video_preview_current=false;
                markup_for(PAGE_VIDEO_PREVIEW,"");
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
        if request == Request::PageVideoPreview {
            if std::mem::take(&mut page.page_video_preview_current) {
                let preview=value.filter(|data|status==201 && data["status"]=="completed"
                    && data["kind"]=="page-video" && page.project.as_deref()==data["projectId"].as_str());
                if let Some(id)=preview.and_then(|data|data["previewId"].as_str()).filter(|id|thread_id(id)){
                    let track=preview.and_then(|data|data["music"].as_str()).map(escape);
                    let mut output=format!("<video src=\"/api/rongjing/previews/{id}\" controls preload=\"metadata\" playsinline aria-label=\"快速翻页预览\"></video>");
                    if let Some(track)=track{write!(output,"<p>配乐 · {track}</p>").unwrap();}
                    markup_for(PAGE_VIDEO_PREVIEW,&output);
                } else {
                    let error=value.and_then(|data|data["error"].as_str()).unwrap_or("翻页预览未生成");
                    markup_for(PAGE_VIDEO_PREVIEW,&format!("<p>{}</p>",escape(error)));
                }
            }
            return true;
        }
        if request == Request::CollagePreview {
            if std::mem::take(&mut page.collage_response_current) {
                let preview = value.filter(|data| status == 200 &&
                    page.project.as_deref() == data["projectId"].as_str());
                if let Some((preview_id, index, total)) = preview.and_then(|data| {
                    let preview_id = data["previewId"].as_str().filter(|id| thread_id(id))?;
                    let index = data["pageIndex"].as_u64()?;
                    let total = data["totalPages"].as_u64()?;
                    (index < total && total <= 200 && index as usize == page.collage_page)
                        .then_some((preview_id, index, total))
                }) {
                    let mut markup = format!("<img src=\"/api/rongjing/previews/{preview_id}\" alt=\"拼图预览\">");
                    if total > 1 {
                        let previous = if index == 0 { " disabled" } else { "" };
                        let next = if index + 1 >= total { " disabled" } else { "" };
                        write!(markup,"<div class=\"rongjing-collage-pages\"><button type=\"button\" data-collage-action=\"page\" data-collage-index=\"{}\"{previous}>上一张</button><span>{} / {total}</span><button type=\"button\" data-collage-action=\"page\" data-collage-index=\"{}\"{next}>下一张</button></div>",
                            index.saturating_sub(1),index+1,index+1).unwrap();
                    }
                    markup_for(COLLAGE_PREVIEW, &markup);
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
            markup_for(TEMPLATES, "<p>正在读取模板…</p>");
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
        page.page_video_preview_current=false;
        markup_for(PAGE_VIDEO_PREVIEW,"");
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
                page.collage_items = (0..page.sources.len()).map(|index| (index, true)).collect();
                page.collage_current = None;
                page.collage_page = 0;
                page.render_collage_sources();
                page.render_clean_sources();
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
        let available=match value["mode"].as_str(){
            Some("ai-background")=>true,
            Some("video")=>!page.videos.is_empty(),
            _=>!page.sources.is_empty(),
        };
        if !page.can_submit() || !available { return; }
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
        } else if value["mode"] == "video" {
            let assignments=match page.video_plan(&value["templateKeys"]){
                Ok(plan)=>plan,
                Err(error)=>{
                    page.notice=error;
                    page.render_controls();
                    return;
                }
            };
            json!({"kind":"video","submissionId":id,"assignments":assignments,
                "maxWidth":value["maxWidth"].as_str().and_then(|text|text.parse::<u32>().ok()).unwrap_or(0),
                "realismEnabled":value["realismEnabled"]=="on",
                "realismStrength":value["realismStrength"].as_str().and_then(|text|text.parse::<u8>().ok()).unwrap_or(0)})
        } else if value["mode"] == "page-video" {
            let keys: Vec<_> = value["templateKeys"].as_array().into_iter().flatten().filter_map(Value::as_str)
                .filter(|key| page.templates.iter().any(|template| template == key)).collect();
            if keys.is_empty() {
                page.notice="请先选择翻页用的屏幕模板。".into();
                page.render_controls();
                return;
            }
            let sources: Vec<_> = page.sources.iter().map(|(id,_)|json!({"sourceId":id})).collect();
            let time=|key:&str| value[key].as_str().and_then(|text|text.parse::<f64>().ok());
            let mut payload=page_video_settings(&value);
            payload["submissionId"]=json!(id);
            payload["groups"]=json!([{"id":"rongjing","name":page.group,"sources":sources,"templateKeys":keys}]);
            payload["holdSeconds"]=json!(time("pageHold"));
            payload["turnSeconds"]=json!(time("pageTurn"));
            payload["fps"]=json!(value["pageFps"].as_str().and_then(|text|text.parse::<u8>().ok()));
            payload["maxWidth"]=json!(value["maxWidth"].as_str().and_then(|text|text.parse::<u32>().ok()).unwrap_or(0));
            payload
        } else if value["mode"] == "ai-background" {
            let Some(count) = value["aiCount"].as_str().and_then(|text|text.parse::<u8>().ok()).filter(|count|(1..=8).contains(count)) else {
                page.notice="生成张数须为 1 至 8。".into();
                page.render_controls();
                return;
            };
            json!({"kind":"ai-background","submissionId":id,
                "target":value["aiTarget"],"device":value["aiDevice"],"scene":value["aiScene"],
                "decor":value["aiDecor"],"light":value["aiLight"],"angle":value["aiAngle"],"extra":value["aiExtra"],
                "greenscreen":value["aiGreen"]=="on","aspectRatio":value["aiRatio"],"count":count})
        } else if value["mode"] == "dewatermark" {
            let sources: Vec<_> = page.sources.iter().map(|(id,name)|json!({"sourceId":id,"name":name})).collect();
            json!({"kind":"dewatermark","submissionId":id,"sources":sources,
                "strength":value["cleanStrength"],"format":value["cleanFormat"]})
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
                "diversify":value["batchDiversify"],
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

fn page_video_settings(value:&Value)->Value {
    json!({"kind":"page-video","direction":value["pageDirection"],
        "realismEnabled":value["realismEnabled"]=="on",
        "realismStrength":value["realismStrength"].as_str().and_then(|text|text.parse::<u8>().ok()).unwrap_or(0),
        "musicMode":value["pageMusicMode"],"musicIds":value["pageMusicIds"],
        "musicVolume":value["pageMusicVolume"].as_str().and_then(|text|text.parse::<u8>().ok()).unwrap_or(35)})
}

#[no_mangle]
pub unsafe extern "C" fn finish_rongjing_video_import(ptr:*mut u8,len:usize) {
    let bytes=Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr,len));
    let Ok(value)=serde_json::from_slice::<Value>(&bytes)else{return;};
    PAGE.with(|page|{
        let mut page=page.borrow_mut();
        if !page.importing{return;}
        page.importing=false;
        if page.project.as_deref()==value["project"].as_str(){
            let files=value["files"].as_array().into_iter().flatten().filter_map(|file|{
                let id=file["assetId"].as_str()?;
                let (uuid,ext)=id.rsplit_once('.')?;
                if !thread_id(uuid) || !matches!(ext,"mp4"|"mov"|"m4v"|"avi"|"mkv"|"webm"){return None;}
                Some((id.to_owned(),file["name"].as_str()?.to_owned()))
            }).collect::<Vec<_>>();
            if !files.is_empty(){
                page.videos=files;
                page.video_overrides.clear();
            }
            page.notice=value["error"].as_str().unwrap_or_default().to_owned();
        }
        page.render_video_sources();
        page.render_controls();
    });
}

#[no_mangle]
pub unsafe extern "C" fn set_rongjing_video_templates(ptr:*mut u8,len:usize) {
    let bytes=Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr,len));
    let Ok(value)=serde_json::from_slice::<Value>(&bytes)else{return;};
    PAGE.with(|page|{
        let mut page=page.borrow_mut();
        let Some(id)=value["assetId"].as_str().filter(|id|page.videos.iter().any(|(asset,_)|asset==id))else{return;};
        if value["custom"]!=true{
            page.video_overrides.remove(id);
            return;
        }
        let Some(keys)=value["keys"].as_array()else{return;};
        let selected:Vec<_>=keys.iter().filter_map(Value::as_str)
            .filter(|key|page.screen_templates.iter().any(|(known,_)|known==key)).map(str::to_owned).collect();
        page.video_overrides.insert(id.to_owned(),selected);
    });
}

#[no_mangle]
pub unsafe extern "C" fn preview_rongjing_page_video(ptr:*mut u8,len:usize){
    let bytes=Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr,len));
    let Ok(value)=serde_json::from_slice::<Value>(&bytes) else{return;};
    PAGE.with(|page|{
        let mut page=page.borrow_mut();
        let Some(project)=page.project.clone() else{return;};
        if page.pending(Request::PageVideoPreview) {
            markup_for(PAGE_VIDEO_PREVIEW,"<p>上一份短样还在生成，结束后可重新预览。</p>");
            return;
        }
        if page.importing || page.running() || page.pending(Request::Start) {
            markup_for(PAGE_VIDEO_PREVIEW,"<p>请等待当前任务结束。</p>");
            return;
        }
        let keys:Vec<_>=value["templateKeys"].as_array().into_iter().flatten().filter_map(Value::as_str)
            .filter(|key|page.templates.iter().any(|template|template==key)).collect();
        if page.sources.len()<2 || keys.is_empty(){
            markup_for(PAGE_VIDEO_PREVIEW,"<p>请选择至少两张页面和一个屏幕模板。</p>");
            return;
        }
        let mut payload=page_video_settings(&value);
        payload["sources"]=json!(page.sources.iter().take(2).map(|(id,_)|json!({"sourceId":id})).collect::<Vec<_>>());
        payload["templateKeys"]=json!(keys);
        page.page_video_preview_current=true;
        markup_for(PAGE_VIDEO_PREVIEW,"<p>正在生成翻页短样…</p>");
        page.write(Request::PageVideoPreview,&format!("/api/projects/{project}/rongjing/preview-jobs"),payload);
    });
}

#[no_mangle]
pub extern "C" fn clear_rongjing_page_video_preview(){
    PAGE.with(|page|page.borrow_mut().page_video_preview_current=false);
    markup_for(PAGE_VIDEO_PREVIEW,"");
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
            if value["keepPage"] != true {
                page.collage_page = 0;
                if page.collage_current.take().is_some() {
                    page.render_collage_sources();
                }
            }
            if page.show_original() {
                return;
            }
            match page.collage_payload(&value) {
                Ok(mut payload) => {
                    payload["previewPage"] = json!(page.collage_page);
                    page.next_collage_preview = Some(payload);
                    markup_for(COLLAGE_PREVIEW, "<p>正在生成预览…</p>");
                    page.request_collage_preview();
                }
                Err(error) => markup_for(COLLAGE_PREVIEW, &format!("<p>{}</p>", escape(&error))),
            }
        }
    });
}

#[no_mangle]
pub unsafe extern "C" fn edit_rongjing_collage_sources(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else { return; };
    PAGE.with(|page| {
        let mut page = page.borrow_mut();
        if page.importing { return; }
        let index = value["index"].as_u64().and_then(|index| usize::try_from(index).ok());
        match (value["action"].as_str(),index) {
            (Some("view"),Some(index)) if index < page.sources.len() => page.collage_current = Some(index),
            (Some("composite"),_) => page.collage_current = None,
            (Some("page"),Some(index)) if index < 200 => {
                page.collage_page = index;
                page.collage_current = None;
            }
            (Some("include"),Some(index)) => {
                if let (Some(item),Some(included)) = (
                    page.collage_items.iter_mut().find(|item|item.0==index),value["included"].as_bool(),
                ) { item.1 = included; }
                page.collage_page = 0;
            }
            (Some("move"),Some(index)) => {
                let Some(from) = page.collage_items.iter().position(|item|item.0==index) else { return; };
                let to = value["target"].as_u64().and_then(|target| {
                    page.collage_items.iter().position(|item|item.0==target as usize)
                }).or_else(|| value["step"].as_i64().filter(|step| matches!(*step, -1 | 1)).and_then(|step| {
                    from.checked_add_signed(step as isize).filter(|to| *to < page.collage_items.len())
                }));
                if let Some(to) = to {
                    let item = page.collage_items.remove(from);
                    page.collage_items.insert(to,item);
                    page.collage_page = 0;
                }
            }
            _ => return,
        }
        page.render_collage_sources();
        page.render_controls();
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
        self.can_submit() && !self.sources.is_empty()
    }

    fn can_submit(&self) -> bool {
        self.project.is_some()
            && self.history_loaded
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

    fn collage_payload(&self, value: &Value) -> Result<Value, String> {
        if !self.collage_items.iter().any(|(_,included)| *included) {
            return Err("请先选择拼图图片。".into());
        }
        if let Some(error) = value["collageTextError"].as_str() {
            return Err(error.to_owned());
        }
        let template = value["collageTemplate"].as_object().ok_or("请填写拼图布局。")?;
        let background = value["collageBackground"].as_str().unwrap_or("auto");
        let background_id = if background == "image" {
            Some(value["collageBackgroundId"].as_str().filter(|id| !id.is_empty())
                .ok_or("请先选择并上传背景图。")?)
        } else { None };
        let sources: Vec<_> = self.collage_items.iter().filter(|(_,included)|*included)
            .map(|(index,_)|json!({"sourceId":self.sources[*index].0})).collect();
        Ok(json!({"kind":"collage","format":value["format"],"sources":sources,"appearance":{"background":background,"textLayer":value["collageTextLayer"]},
            "diversify":value["collageDiversify"],"variationKey":value["variationKey"],
            "backgroundId":background_id,"backgroundBlur":value["collageBlur"].as_str().and_then(|text| text.parse::<u32>().ok()).unwrap_or(32),
            "sourceName":format!("{}-拼图",self.group),"template":template}))
    }

    fn show_original(&self) -> bool {
        let Some(project) = self.project.as_deref() else { return false; };
        let Some((source,name)) = self.collage_current.and_then(|index|self.sources.get(index)) else { return false; };
        markup_for(COLLAGE_PREVIEW, &format!("<img src=\"/api/projects/{project}/rongjing/sources/{source}\" alt=\"{}\"><div class=\"rongjing-collage-pages\"><button type=\"button\" data-collage-action=\"composite\">返回拼图预览</button></div>",escape(name)));
        true
    }

    fn render_collage_sources(&self) {
        let Some(project) = self.project.as_deref() else { return; };
        let mut markup = String::new();
        for (position, (index,included)) in self.collage_items.iter().enumerate() {
            let (source,name) = &self.sources[*index];
            let name = escape(name);
            let checked = if *included { " checked" } else { "" };
            let selected = self.collage_current == Some(*index);
            let first = if position == 0 { " disabled" } else { "" };
            let last = if position + 1 == self.collage_items.len() { " disabled" } else { "" };
            write!(markup,"<li data-collage-tile=\"{index}\"><button type=\"button\" draggable=\"true\" data-collage-action=\"view\" data-collage-index=\"{index}\" aria-current=\"{selected}\" title=\"{name}\"><img loading=\"lazy\" decoding=\"async\" src=\"/api/projects/{project}/rongjing/sources/{source}/thumbnail\" alt=\"\"><span>{name}</span></button><label><input type=\"checkbox\" data-collage-action=\"include\" data-collage-index=\"{index}\"{checked}>参与拼图</label><div><button type=\"button\" data-collage-action=\"move\" data-collage-index=\"{index}\" data-step=\"-1\" aria-label=\"将{name}左移\"{first}>←</button><button type=\"button\" data-collage-action=\"move\" data-collage-index=\"{index}\" data-step=\"1\" aria-label=\"将{name}右移\"{last}>→</button></div></li>").unwrap();
        }
        markup_for(COLLAGE_SOURCES,&markup);
    }

    fn render_clean_sources(&self) {
        let options: String = if self.sources.is_empty() {
            "<option value=\"\">选择图片后预览</option>".into()
        } else {
            self.sources.iter().map(|(id,name)|format!("<option value=\"{id}\">{}</option>",escape(name))).collect()
        };
        markup_for(CLEAN_SOURCES,&options);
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
        self.screen_templates.clear();
        self.catalogue_loaded = true;
        let mut grouped: Vec<(String, Vec<(String, String, String, String)>)> = Vec::new();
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
            if template["templateType"]=="screen" {
                self.screen_templates.push((key.to_owned(),name.to_owned()));
            }
            let key_value = escape(key);
            let url = url_value(key);
            let name_escaped = escape(name);
            let cat_raw = template["category"].as_str().unwrap_or("未分类").trim();
            let cat = if cat_raw.is_empty() { "未分类" } else { cat_raw };
            if let Some((_, list)) = grouped.iter_mut().find(|(c, _)| c == cat) {
                list.push((key_value, url, name_escaped, escape(cat)));
            } else {
                grouped.push((cat.to_owned(), vec![(key_value, url, name_escaped, escape(cat))]));
            }
        }
        for (cat, items) in &grouped {
            write!(markup, "<div class=\"rj-tpl-group\"><h4 class=\"rj-tpl-group__title\">{}</h4>", escape(cat)).unwrap();
            for (key_value, url, name_escaped, cat_escaped) in items {
                write!(
                    &mut markup,
                    "<div class=\"rongjing-card\" data-rongjing-card=\"{key_value}\"><label class=\"rongjing-card__pick\"><input name=\"templateKeys\" type=\"checkbox\" value=\"{key_value}\"></label><button type=\"button\" class=\"rongjing-card__open\" data-rongjing-edit=\"{key_value}\" aria-label=\"编辑 {name_escaped}\" title=\"{name_escaped}\"><img src=\"/api/rongjing/templates/{url}/background\" alt=\"\" loading=\"lazy\"><span class=\"rongjing-card__name\">{name_escaped}</span><small class=\"rongjing-card__cat\">{cat_escaped}</small></button></div>"
                )
                .unwrap();
            }
            markup.push_str("</div>");
        }
        if self.templates.is_empty() {
            if let Some(count) = value["unreadableKeys"].as_array().map(Vec::len).filter(|count| *count > 0) {
                write!(markup, "<p role=\"status\">有 {count} 个模板无法读取。</p>").unwrap();
            } else {
                markup.push_str("<p class=\"empty-sessions\">暂无模板</p>");
            }
        }
        markup_for(TEMPLATES, &markup);
        self.render_video_sources();
    }

    fn video_plan(&self, shared:&Value)->Result<Vec<Value>,String> {
        let shared:Vec<_>=shared.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        self.videos.iter().map(|(id,name)|{
            let selected=self.video_overrides.get(id).map_or_else(||shared.clone(), |keys|keys.iter().map(String::as_str).collect());
            if selected.is_empty(){
                return Err(format!("请为「{name}」选择屏幕模板。"));
            }
            if selected.len()>100 {
                return Err(format!("「{name}」最多可选 100 个屏幕模板。"));
            }
            if selected.iter().any(|key|!self.screen_templates.iter().any(|(screen,_)|screen==key)){
                return Err(format!("「{name}」含不可用的屏幕模板，请重新选择。"));
            }
            Ok(json!({"assetId":id,"templateKeys":selected}))
        }).collect()
    }

    fn render_video_sources(&self) {
        let mut markup=String::new();
        for (id,name) in &self.videos {
            let choice=self.video_overrides.get(id);
            let checked=if choice.is_some(){" checked"} else {""};
            let hidden=if choice.is_some(){""} else {" hidden"};
            write!(markup,"<fieldset class=\"rongjing-video-source\" data-rongjing-video-asset=\"{id}\"><legend>{}</legend><label><input type=\"checkbox\" data-video-override{checked}> 单独选模板</label><div class=\"rongjing-video-template-options\" data-video-options{hidden}>",escape(name)).unwrap();
            if self.screen_templates.is_empty() {
                markup.push_str("<p>当前没有可用的屏幕模板。</p>");
            }
            if choice.is_some_and(|keys|keys.iter().any(|key|!self.screen_templates.iter().any(|(screen,_)|screen==key))){
                markup.push_str("<p>部分模板已失效，请重新选择。</p>");
            }
            for (key,name) in &self.screen_templates {
                let selected=if choice.is_some_and(|keys|keys.contains(key)){" checked"}else{""};
                write!(markup,"<label><input type=\"checkbox\" data-video-template value=\"{}\"{selected}> {}</label>",escape(key),escape(name)).unwrap();
            }
            markup.push_str("</div></fieldset>");
        }
        markup_for(EMBED_VIDEO_SOURCES,&markup);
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
        let collage = if self.can_start() && self.collage_items.iter().any(|(_,included)|*included) { "" } else { " disabled" };
        let batch = if self.can_start() && !self.templates.is_empty() { "" } else { " disabled" };
        let clean = if self.can_start() { "" } else { " disabled" };
        let background = if self.can_submit() { "" } else { " disabled" };
        let embed=if self.can_submit()&&!self.videos.is_empty()&&!self.screen_templates.is_empty(){""}else{" disabled"};
        let mut output = format!("<div class=\"rongjing-actions\"><input type=\"hidden\" name=\"project\" value=\"{project}\"><button type=\"submit\" value=\"batch\" class=\"btn-primary\" formnovalidate{batch}>开始合成</button><button type=\"submit\" value=\"collage\" class=\"btn-primary\"{collage}>开始导出</button><button type=\"submit\" value=\"dewatermark\" class=\"btn-primary\" formnovalidate{clean}>开始处理</button><button type=\"submit\" value=\"ai-background\" class=\"btn-primary\" formnovalidate{background}>开始生成</button><button type=\"submit\" value=\"page-video\" class=\"btn-primary\" formnovalidate{batch}>导出翻页视频</button><button type=\"submit\" value=\"video\" class=\"btn-primary\" formnovalidate{embed}>导出套模板视频</button>");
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
        let background = self.job["kind"] == "ai-background";
        let status = match self.job["status"].as_str() {
            Some("running") if self.job["kind"] == "page-video" => "正在生成翻页视频",
            Some("running") if self.job["kind"] == "video" => "正在将视频套入屏幕模板",
            Some("running") if background => "正在生成背景",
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
                if result["kind"] == "video" {
                    write!(markup,"<div class=\"rongjing-video-result\"><video src=\"{path}\" controls preload=\"metadata\" playsinline aria-label=\"{alt}\"></video><a href=\"{path}\" download=\"{alt}\">下载视频</a></div>").unwrap();
                } else if background {
                    write!(markup,"<div class=\"rongjing-background-result\"><a href=\"{path}\" download=\"{alt}\"><img src=\"{path}\" alt=\"{alt}\" loading=\"lazy\"></a><button type=\"button\" data-rongjing-use-background=\"{path}\">用作模板背景</button></div>").unwrap();
                } else {
                    write!(markup,"<a href=\"{path}\" download=\"{alt}\"><img src=\"{path}\" alt=\"{alt}\" loading=\"lazy\"></a>").unwrap();
                }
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
