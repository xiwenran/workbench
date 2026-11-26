use super::{get, history, knowledge_markdown, next_request, post, set_markup, set_text, transcript::{escape, url_value}};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

#[path = "knowledge_annotations.rs"]
mod annotations;

const LIBRARIES: u32 = 33;
const ROOTS: u32 = 34;
const DIRECTORY: u32 = 35;
const PAGE: u32 = 36;
const CONTENTS: u32 = 37;
const STATUS: u32 = 38;
const RESOLVE: u32 = 39;
const ORDER: u32 = 40;
const CONNECTIONS: u32 = 41;
const CONNECTION_UPDATED: u32 = 42;
const SORT_UPDATED: u32 = 43;
const SEARCH_RESULTS: u32 = 44;
const QUOTE_DRAFT: u32 = 45;
const EDITOR: u32 = 46;
const EDIT_PREVIEW: u32 = 47;
const EDIT_CONFIRM: u32 = 48;
const EDIT_DRAFT_LOAD: u32 = 49;
const EDIT_DRAFT_SAVE: u32 = 50;
const DRAFT_STATUS: u32 = 80;
const ANNOTATION_RANGES: u32 = 81;
const ANNOTATION_LIST: u32 = 82;
const ANNOTATION_STATUS: u32 = 83;
const ANNOTATION_UPDATE: u32 = 84;
const READING_ARCHIVE: u32 = 85;
const READING_STATUS: u32 = 86;
const READING_UPDATE: u32 = 87;

struct Reading {
    version: String,
    offset: u64,
    archived: bool,
    pending: Option<u32>,
    next_offset: Option<u64>,
    next_archive: Option<bool>,
}

impl Reading {
    fn from_value(value: &Value) -> Option<Self> {
        Some(Self {
            version: value["version"].as_str()?.into(), offset: value["offset"].as_u64()?,
            archived: value["archived"].as_bool()?, pending:None, next_offset:None, next_archive:None,
        })
    }
}

struct Edit {
    source: Value,
    original: String,
    draft: String,
    persisted_draft: String,
    submitted_draft: Option<String>,
    pending: Option<(u32,u32)>,
    preview: Option<Value>,
    draft_version: Option<Value>,
    previous_draft: Option<String>,
    notice: String,
    error: String,
}

struct Reader {
    books: Vec<Value>,
    current: Option<usize>,
    root: String,
    path: String,
    order: String,
    sort_error: String,
    items: Vec<Value>,
    cursor: Option<String>,
    libraries: Option<u32>,
    list: Option<u32>,
    page: Option<(u32, String, String)>,
    resolve: Option<(u32, String)>,
    document: String,
    document_digest: String,
    document_text: String,
    annotations: Vec<Value>,
    annotation_version: Option<String>,
    annotation_request: Option<u32>,
    annotation_ack: bool,
    reading: Option<Reading>,
    reading_ack: bool,
    edit: Option<Edit>,
    saved: bool,
    draft_ack: u32,
    search: Option<u32>,
    quote: Option<u32>,
    ready: Option<Value>,
    settings: Option<(u32, u32)>,
    connection_error: String,
}

impl Default for Reader {
    fn default() -> Self {
        Self { books:Vec::new(), current:None, root:String::new(), path:String::new(), order:"name".into(), sort_error:String::new(),
            items:Vec::new(), cursor:None, libraries:None, list:None, page:None, resolve:None, document:String::new(),
            document_digest:String::new(),document_text:String::new(),annotations:Vec::new(),annotation_version:None,
            annotation_request:None,annotation_ack:false,reading:None,reading_ack:false,edit:None,saved:false,draft_ack:0,search:None,quote:None,ready:None,settings:None,connection_error:String::new() }
    }
}

impl Reader {
    fn book(&self) -> Option<&Value> { self.books.get(self.current?) }
    fn query(&self) -> Option<String> {
        let book = self.book()?;
        Some(format!("libraryId={}&scope={}", url_value(book["id"].as_str()?),url_value(book["scope"].as_str()?)))
    }
}

thread_local! {
    static READER: RefCell<Reader> = RefCell::new(Reader::default());
}

#[no_mangle]
pub extern "C" fn open_knowledge() {
    if READER.with(|reader| { let reader = reader.borrow(); reader.settings.is_some() || reader.edit.is_some() }) { return; }
    let request = next_request();
    READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        reader.libraries = Some(request);
        reader.list = None;
        reader.page = None;
        reader.resolve = None;
        reader.search = None;
        reader.quote = None;
        reader.document.clear();
        reader.document_text.clear();
        reader.cursor = None;
        reader.current = None;
    });
    clear_page();
    markup(DIRECTORY, "");
    status("正在读取知识库…");
    get_path("/api/knowledge/libraries", request);
}

#[no_mangle]
pub unsafe extern "C" fn knowledge_action(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr,len));
    let Ok(action) = serde_json::from_slice::<Value>(&bytes) else { return; };
    let value = action["value"].as_str().unwrap_or_default();
    match action["kind"].as_str() {
        Some("book") => {
            if let Ok(index) = value.parse() { change_connection(index, false); }
        }
        Some("revoke") => {
            if let Ok(index) = value.parse() { change_connection(index, true); }
        }
        Some("root") => {
            let accepted = READER.with(|reader| {
                let mut reader = reader.borrow_mut();
                if !reader.book().and_then(|book| book["directories"].as_array())
                    .is_some_and(|directories| directories.iter().any(|item| item == value)) { return false; }
                reader.root = value.to_owned();
                reader.page = None;
                reader.resolve = None;
                reader.search = None;
                reader.quote = None;
                reader.document.clear();
                reader.document_text.clear();
                true
            });
            if accepted { clear_page(); list(value, false); }
        }
        Some("directory") => list(value, false),
        Some("order") if matches!(value, "name" | "modified") => {
            save_settings("/api/knowledge/sort-preference", &json!({"order":value}), SORT_UPDATED);
        }
        Some("more") => {
            let path = READER.with(|reader| reader.borrow().path.clone());
            list(&path, true);
        }
        Some("file") => read_page(value, action["fragment"].as_str().unwrap_or_default()),
        Some("wiki") => resolve(value, action["fragment"].as_str().unwrap_or_default()),
        Some("annotations") => {
            let ranges = READER.with(|reader| {
                let reader = reader.borrow();
                annotations::ranges(value, &reader.document_digest, &reader.annotations).to_string()
            });
            unsafe { set_text(ANNOTATION_RANGES, ranges.as_ptr(), ranges.len()) };
        }
        Some("annotate") => submit_annotation(&action["change"]),
        Some("reading-position") => {
            if let Ok(offset) = value.parse::<u64>() {
                update_reading(Some(offset), false);
            }
        }
        Some("reading-archive") => update_reading(None, true),
        Some("search") => search(value),
        Some("directory-view") => {
            let path = READER.with(|reader| reader.borrow().path.clone());
            if !path.is_empty() { list(&path,false); }
        }
        Some("quote") => open_quote(value, action["requestId"].as_str().unwrap_or_default()),
        Some("edit-preview") => edit_request(EDIT_PREVIEW, Some(value)),
        Some("edit-draft-input") => {
            READER.with(|reader| {
                if let Some(edit) = reader.borrow_mut().edit.as_mut().filter(|edit| edit.preview.is_none()) {
                    edit.draft = value.into();
                }
            });
            draft_status(if knowledge_draft_dirty() { "草稿尚未保存" } else { "" });
        }
        Some("edit-draft-save") => save_draft(),
        Some("edit-confirm") => edit_request(EDIT_CONFIRM, None),
        Some("edit-resume") => {
            READER.with(|reader| { if let Some(edit) = reader.borrow_mut().edit.as_mut() { edit.preview = None; } });
            render_editor();
        }
        Some("edit-close") => {
            if !knowledge_edit_busy() { READER.with(|reader| reader.borrow_mut().edit = None); }
        }
        _ => (),
    }
}

#[no_mangle]
pub extern "C" fn knowledge_annotation_busy() -> bool {
    READER.with(|reader| reader.borrow().annotation_request.is_some())
}

#[no_mangle]
pub extern "C" fn take_knowledge_annotation_ack() -> bool {
    READER.with(|reader| std::mem::take(&mut reader.borrow_mut().annotation_ack))
}

fn submit_annotation(change: &Value) {
    let request = next_request();
    let body = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        if reader.annotation_request.is_some() || reader.page.is_some() || reader.edit.is_some() { return None; }
        let book = reader.book()?;
        let version = reader.annotation_version.as_deref()?;
        let data = json!({"libraryId":book["id"],"scope":book["scope"],"path":reader.document,
            "expectedSourceSha256":reader.document_digest,"expectedAnnotationsVersion":version,"change":change});
        reader.annotation_request = Some(request);
        Some(data.to_string())
    });
    if let Some(body) = body {
        annotation_status("正在保存批注…");
        let path = "/api/knowledge/annotations";
        unsafe { post(path.as_ptr(), path.len(), body.as_ptr(), body.len(), request) };
    }
}

fn annotation_status(message: &str) {
    unsafe { set_text(ANNOTATION_STATUS, message.as_ptr(), message.len()) };
}

#[no_mangle]
pub extern "C" fn knowledge_reading_busy() -> bool {
    READER.with(|reader| reader.borrow().reading.as_ref().is_some_and(|reading| reading.pending.is_some()))
}

#[no_mangle]
pub extern "C" fn take_knowledge_reading_ack() -> bool {
    READER.with(|reader| std::mem::take(&mut reader.borrow_mut().reading_ack))
}

fn update_reading(offset: Option<u64>, toggle_archive: bool) {
    READER.with(|reader| {
        if let Some(reading) = reader.borrow_mut().reading.as_mut() {
            if offset.is_some() { reading.next_offset = offset; }
            if toggle_archive { reading.next_archive = Some(!reading.archived); }
        }
    });
    flush_reading();
}

fn flush_reading() {
    let request = next_request();
    let body = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let book = reader.book()?;
        let mut body = json!({"libraryId":book["id"],"scope":book["scope"],"path":reader.document});
        let reading = reader.reading.as_mut()?;
        if reading.pending.is_some() { return None; }
        let mut change = serde_json::Map::new();
        if let Some(offset) = reading.next_offset.take().filter(|offset| *offset != reading.offset) {
            change.insert("readingOffset".into(), offset.into());
        }
        if let Some(archived) = reading.next_archive.take().filter(|archived| *archived != reading.archived) {
            change.insert("archived".into(), archived.into());
        }
        if change.is_empty() { return None; }
        body["expectedVersion"] = reading.version.clone().into();
        body["change"] = Value::Object(change);
        reading.pending = Some(request);
        Some(body.to_string())
    });
    if let Some(body) = body {
        let path = "/api/knowledge/reading-state";
        unsafe { post(path.as_ptr(),path.len(),body.as_ptr(),body.len(),request) };
    }
}

#[no_mangle]
pub extern "C" fn open_knowledge_editor() -> bool {
    let request = next_request();
    let url = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        if reader.settings.is_some() || reader.edit.is_some() || reader.document.is_empty() || reader.document_digest.is_empty() { return None; }
        let book = reader.book()?;
        let source = json!({"libraryId":book["id"],"scope":book["scope"],"path":reader.document,
            "expectedSourceSha256":reader.document_digest});
        let url = format!("/api/knowledge/editor/draft?{}&path={}", reader.query()?, url_value(&reader.document));
        reader.edit = Some(Edit { source,original:reader.document_text.clone(),draft:reader.document_text.clone(),
            persisted_draft:reader.document_text.clone(),submitted_draft:None,
            pending:Some((request,EDIT_DRAFT_LOAD)),preview:None,draft_version:None,previous_draft:None,
            error:String::new(),notice:"正在读取草稿…".into() });
        reader.saved = false;
        reader.draft_ack = 0;
        Some(url)
    });
    let Some(url) = url else { return false; };
    draft_status("");
    render_editor();
    get_path(&url, request);
    true
}

#[no_mangle]
pub extern "C" fn knowledge_edit_busy() -> bool {
    READER.with(|reader| reader.borrow().edit.as_ref().is_some_and(|edit| edit.pending.is_some()))
}

#[no_mangle]
pub extern "C" fn take_knowledge_save_ack() -> bool {
    READER.with(|reader| std::mem::take(&mut reader.borrow_mut().saved))
}

#[no_mangle]
pub extern "C" fn knowledge_draft_dirty() -> bool {
    READER.with(|reader| reader.borrow().edit.as_ref().is_some_and(|edit| edit.draft != edit.persisted_draft))
}

#[no_mangle]
pub extern "C" fn knowledge_draft_ready() -> bool {
    READER.with(|reader| reader.borrow().edit.as_ref().is_some_and(|edit| edit.draft_version.is_some()))
}

#[no_mangle]
pub extern "C" fn knowledge_draft_busy() -> bool {
    READER.with(|reader| reader.borrow().edit.as_ref().and_then(|edit| edit.pending)
        .is_some_and(|(_, target)| target == EDIT_DRAFT_SAVE))
}

#[no_mangle]
pub extern "C" fn take_knowledge_draft_ack() -> u32 {
    READER.with(|reader| std::mem::take(&mut reader.borrow_mut().draft_ack))
}

fn draft_status(message: &str) {
    unsafe { set_text(DRAFT_STATUS, message.as_ptr(), message.len()) };
}

fn save_draft() {
    let request = next_request();
    let body = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let edit = reader.edit.as_mut()?;
        if edit.pending.is_some() || edit.preview.is_some() || edit.draft == edit.persisted_draft {
            return None;
        }
        let mut data = edit.source.clone();
        data["expectedVersion"] = edit.draft_version.clone()?;
        data["content"] = edit.draft.clone().into();
        edit.submitted_draft = Some(edit.draft.clone());
        edit.pending = Some((request, EDIT_DRAFT_SAVE));
        Some(data.to_string())
    });
    if let Some(body) = body {
        draft_status("正在保存草稿…");
        let path = "/api/knowledge/editor/draft";
        unsafe { post(path.as_ptr(), path.len(), body.as_ptr(), body.len(), request) };
    }
}

fn edit_request(target: u32, contents: Option<&str>) {
    let request = next_request();
    let action = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let edit = reader.edit.as_mut()?;
        if edit.pending.is_some() { return None; }
        let mut data = edit.source.clone();
        if let Some(contents) = contents {
            edit.draft = contents.to_owned();
            edit.preview = None;
            data["content"] = contents.into();
        } else {
            let preview = edit.preview.as_ref()?;
            data = json!({"previewId":preview["previewId"],"expectedPreviewHash":preview["previewHash"],"confirmed":true});
        }
        edit.error.clear();
        edit.notice.clear();
        edit.pending = Some((request,target));
        Some((target,data.to_string()))
    });
    if let Some((target,body)) = action {
        render_editor();
        let path = if target == EDIT_PREVIEW { "/api/knowledge/editor/preview" } else { "/api/knowledge/editor/confirm" };
        unsafe { post(path.as_ptr(),path.len(),body.as_ptr(),body.len(),request) };
    }
}

fn render_editor() {
    let html = READER.with(|reader| {
        let reader = reader.borrow();
        let Some(edit) = &reader.edit else { return String::new(); };
        let disabled = if edit.pending.is_some() { " disabled" } else { "" };
        let title = escape(edit.source["path"].as_str().unwrap_or_default().rsplit('/').next().unwrap_or_default());
        let mut html = format!("<header><h2>{title}</h2></header>");
        if !edit.error.is_empty() { write!(html,"<p role=\"alert\">{}</p>",escape(&edit.error)).unwrap(); }
        if !edit.notice.is_empty() { write!(html,"<p role=\"status\">{}</p>",escape(&edit.notice)).unwrap(); }
        if let Some(preview) = &edit.preview {
            let checked = escape(preview["content"].as_str().unwrap_or_default());
            let original = escape(&edit.original);
            write!(html,"<div class=\"knowledge-edit-compare\"><section><h3>原文</h3><pre>{original}</pre></section><section><h3>待保存正文</h3><pre>{checked}</pre></section></div><button type=\"button\" data-knowledge-edit=\"edit-resume\"{disabled}>返回编辑</button> <button type=\"button\" data-knowledge-edit=\"edit-confirm\"{disabled}>确认保存</button>").unwrap();
        } else {
            if let Some(previous) = &edit.previous_draft {
                write!(html,"<details><summary>查看旧草稿</summary><pre>{}</pre></details>",escape(previous)).unwrap();
            }
            let draft_disabled = if edit.draft_version.is_none() { " disabled" } else { disabled };
            write!(html,"<form id=\"knowledge-edit-form\"><label>Markdown 正文<textarea name=\"content\" rows=\"15\"{disabled}>{}</textarea></label><button type=\"submit\"{disabled}>预览修改</button> <button type=\"submit\" data-save-knowledge-draft{draft_disabled}>保存草稿</button></form>",escape(&edit.draft)).unwrap();
        }
        write!(html," <button type=\"button\" data-knowledge-editor-close{disabled}>关闭编辑</button>").unwrap();
        html
    });
    markup(EDITOR,&html);
}

fn search(value: &str) {
    let query = value.trim();
    if query.is_empty() { return; }
    let request = next_request();
    let path = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let scope = reader.query()?;
        reader.list = None;
        reader.search = Some(request);
        Some(format!("/api/knowledge/search?{scope}&q={}",url_value(query)))
    });
    if let Some(path) = path { status("正在搜索知识库…"); get_path(&path,request); }
}

fn open_quote(text: &str, request_id: &str) {
    if !super::thread_id(request_id) || text.trim().is_empty() { return; }
    let request = next_request();
    let data = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        if reader.quote.is_some() || reader.document.is_empty() || reader.document_digest.is_empty() { return None; }
        let book = reader.book()?;
        let data = json!({"libraryId":book["id"],"scope":book["scope"],"path":reader.document,
            "sourceSha256":reader.document_digest,"quote":text,"requestId":request_id});
        reader.quote = Some(request);
        Some(data.to_string())
    });
    if let Some(data) = data {
        status("正在准备知识引用草稿…");
        let path = "/api/knowledge/reference";
        unsafe { post(path.as_ptr(),path.len(),data.as_ptr(),data.len(),request) };
    }
}

#[no_mangle]
pub extern "C" fn open_knowledge_conversation() -> bool {
    READER.with(|reader| reader.borrow_mut().ready.take()).is_some_and(history::open_project_conversation)
}

fn change_connection(index: usize, revoke: bool) {
    let selected = READER.with(|reader| {
        let reader = reader.borrow();
        let row = reader.books.get(index)?;
        if !revoke && (reader.current == Some(index) || row["enabled"] != true) { return None; }
        Some(json!({"id":row["id"],"scope":row["scope"]}))
    });
    if let Some(input) = selected {
        let path = if revoke { "/api/knowledge/libraries/remove" } else { "/api/knowledge/libraries/activate" };
        save_settings(path, &input, CONNECTION_UPDATED);
    }
}

fn save_settings(path: &str, body: &Value, target: u32) {
    let request = next_request();
    let accepted = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        if reader.settings.is_some() || reader.libraries.is_some() { return false; }
        reader.settings = Some((request,target));
        reader.libraries = None;
        if target == CONNECTION_UPDATED {
            reader.list = None;
            reader.resolve = None;
            reader.page = None;
            reader.search = None;
            reader.quote = None;
            reader.ready = None;
            reader.document.clear();
            reader.document_text.clear();
            reader.items.clear();
            reader.current = None;
            reader.cursor = None;
            reader.connection_error.clear();
        }
        true
    });
    if !accepted { render_controls(); return; }
    if target == CONNECTION_UPDATED { clear_page(); markup(DIRECTORY, ""); }
    status("正在保存知识库设置…");
    let body = body.to_string();
    unsafe { post(path.as_ptr(),path.len(),body.as_ptr(),body.len(),request) };
}

fn choose_book(index: usize) {
    let root = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let book = reader.books.get(index).filter(|book| book["enabled"] == true)?;
        let root = book["directories"].as_array()?.first()?.as_str()?.to_owned();
        reader.current = Some(index);
        reader.root = root.clone();
        reader.list = None;
        reader.page = None;
        reader.resolve = None;
        reader.search = None;
        reader.quote = None;
        reader.document.clear();
        reader.document_text.clear();
        Some(root)
    });
    if let Some(root) = root { clear_page(); render_controls(); list(&root, false); }
}

fn list(path: &str, append: bool) {
    let request = next_request();
    let url = READER.with(|state| {
        let mut state = state.borrow_mut();
        if state.settings.is_some_and(|(_, target)| target == CONNECTION_UPDATED) { return None; }
        let query = state.query()?;
        state.search = None;
        let mut url = format!("/api/knowledge/directory?{query}&path={}&order={}",url_value(path),state.order);
        if append {
            if state.list.is_some() { return None; }
            write!(url, "&cursor={}", url_value(state.cursor.as_deref()?)).unwrap();
        } else {
            state.path = path.to_owned();
            state.items.clear();
            state.cursor = None;
        }
        state.list = Some(request);
        Some(url)
    });
    if let Some(url) = url { status("正在读取目录…"); render_directory(); get_path(&url, request); }
}

fn read_page(path: &str, fragment: &str) {
    if path.is_empty() { return; }
    let request = next_request();
    let url = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        if reader.settings.is_some_and(|(_, target)| target == CONNECTION_UPDATED) { return None; }
        let query = reader.query()?;
        reader.page = Some((request, path.to_owned(), fragment.to_owned()));
        reader.resolve = None;
        reader.quote = None;
        reader.document.clear();
        reader.document_text.clear();
        Some(format!("/api/knowledge/read?{query}&path={}",url_value(path)))
    });
    if let Some(url) = url { clear_page(); markup(PAGE, "<p role=\"status\">正在读取正文…</p>"); get_path(&url, request); }
}

fn resolve(target: &str, fragment: &str) {
    let request = next_request();
    let url = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        if reader.settings.is_some_and(|(_, target)| target == CONNECTION_UPDATED) { return None; }
        let query = reader.query()?;
        if reader.document.is_empty() { return None; }
        let url = format!("/api/knowledge/resolve?{query}&document={}&wiki={}",url_value(&reader.document),url_value(target));
        reader.resolve = Some((request, fragment.to_owned()));
        Some(url)
    });
    if let Some(url) = url { status("正在定位知识页…"); get_path(&url, request); }
}

pub(super) fn receive(request: u32, status_code: u32, result: Option<&Value>) -> bool {
    let target = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let simple = |target| (target, None, None);
        if reader.settings.is_some_and(|(pending, _)| pending == request) {
            return reader.settings.take().map(|(_, target)| simple(target));
        }
        if let Some(edit) = reader.edit.as_mut() {
            if edit.pending.is_some_and(|(pending,_)| pending == request) {
                return edit.pending.take().map(|(_,target)| simple(target));
            }
        }
        if reader.libraries == Some(request) { reader.libraries = None; return Some(simple(LIBRARIES)); }
        if reader.list == Some(request) { reader.list = None; return Some(simple(DIRECTORY)); }
        if reader.resolve.as_ref().is_some_and(|(pending, _)| *pending == request) {
            return reader.resolve.take().map(|(_, fragment)| (RESOLVE, None, Some(fragment)));
        }
        if reader.search == Some(request) { reader.search = None; return Some(simple(SEARCH_RESULTS)); }
        if reader.annotation_request == Some(request) {
            reader.annotation_request = None;
            return Some(simple(ANNOTATION_UPDATE));
        }
        if reader.reading.as_ref().and_then(|reading| reading.pending) == Some(request) {
            return Some(simple(READING_UPDATE));
        }
        if reader.quote == Some(request) { reader.quote = None; return Some(simple(QUOTE_DRAFT)); }
        if reader.page.as_ref().is_some_and(|(pending,_,_)| *pending == request) {
            return reader.page.take().map(|(_, path, fragment)| (PAGE, Some(path), Some(fragment)));
        }
        None
    });
    let Some((target,path,fragment)) = target else { return false; };
    if target == READING_UPDATE {
        let updated = result.filter(|_| status_code == 200).and_then(Reading::from_value);
        let archive = READER.with(|reader| {
            let mut reader = reader.borrow_mut();
            reader.reading_ack = true;
            let reading = reader.reading.as_mut()?;
            reading.pending = None;
            if let Some(updated) = updated {
                reading.version = updated.version;
                reading.offset = updated.offset;
                reading.archived = updated.archived;
                Some(reading.archived)
            } else {
                reading.next_offset = None;
                reading.next_archive = None;
                None
            }
        });
        let message = if let Some(archived) = archive {
            let value = if archived { "true" } else { "false" };
            unsafe { set_text(READING_ARCHIVE, value.as_ptr(), value.len()) };
            flush_reading();
            ""
        } else {
            result.and_then(|data| data["error"].as_str()).unwrap_or("阅读记录保存未确认。")
        };
        unsafe { set_text(READING_STATUS, message.as_ptr(), message.len()) };
        return true;
    }
    if target == ANNOTATION_UPDATE {
        if let Some((version, items)) = result.filter(|_| status_code == 200).and_then(|data| {
            data["annotationsVersion"].as_str().zip(data["annotations"].as_array())
        }) {
            READER.with(|reader| {
                let mut reader = reader.borrow_mut();
                reader.annotation_version = Some(version.into());
                reader.annotations = items.clone();
                reader.annotation_ack = true;
            });
            markup(ANNOTATION_LIST, &annotations::list(items, None));
            annotation_status("");
        } else {
            annotation_status(result.and_then(|data| data["error"].as_str()).unwrap_or("批注保存未确认。"));
        }
        return true;
    }
    if target == EDIT_DRAFT_SAVE {
        let notice = READER.with(|reader| {
            let mut reader = reader.borrow_mut();
            let Some(edit) = reader.edit.as_mut() else { return String::new(); };
            let submitted = edit.submitted_draft.take();
            if let Some((data, submitted)) = result.filter(|_| status_code == 200).zip(submitted) {
                if let Some(version) = data.get("version").filter(|version| version.is_null() || version.is_string()) {
                    if data["sourceSha256"] == edit.source["expectedSourceSha256"] {
                        edit.draft_version = Some(version.clone());
                        edit.persisted_draft = submitted;
                        let notice = if edit.draft == edit.persisted_draft { "草稿已保存到工作台。" } else { "草稿尚未保存" };
                        reader.draft_ack = 1;
                        return notice.into();
                    }
                }
            }
            reader.draft_ack = 2;
            result.and_then(|data| data["error"].as_str())
                .unwrap_or("草稿保存未确认，当前编辑内容已保留。").into()
        });
        draft_status(&notice);
        return true;
    }
    let Some(data) = result.filter(|_| status_code == 200) else {
        let message = result.and_then(|data| data["error"].as_str()).unwrap_or("知识库内容暂不可读。");
        if matches!(target,EDIT_PREVIEW | EDIT_CONFIRM | EDIT_DRAFT_LOAD) {
            READER.with(|reader| {
                if let Some(edit) = reader.borrow_mut().edit.as_mut() {
                    edit.error = message.to_owned();
                    edit.notice.clear();
                    edit.preview = None;
                }
            });
            render_editor();
            return true;
        }
        if target == PAGE { markup(PAGE, &format!("<p role=\"alert\">{}</p>",escape(message))); }
        else if target == CONNECTION_UPDATED {
            READER.with(|reader| reader.borrow_mut().connection_error = message.to_owned());
            open_knowledge();
        } else { status(message); if target == SORT_UPDATED { render_controls(); } }
        return true;
    };
    if target == EDIT_DRAFT_LOAD {
        READER.with(|reader| {
            let mut reader = reader.borrow_mut();
            let Some(edit) = reader.edit.as_mut() else { return; };
            edit.notice.clear();
            if data["sourceSha256"] != edit.source["expectedSourceSha256"] {
                edit.error = "原文已更新，请重新打开知识页。".into();
                return;
            }
            let Some(version) = data.get("version").filter(|value| value.is_null() || value.is_string()) else {
                edit.error = "草稿状态未确认，请重新打开编辑。".into();
                return;
            };
            edit.draft_version = Some(version.clone());
            if let Some(contents) = data["content"].as_str() {
                if data["baseChanged"] == true {
                    edit.previous_draft = Some(contents.into());
                    edit.notice = "原文已更新，可对照旧草稿合并。".into();
                } else {
                    edit.draft = contents.into();
                    edit.persisted_draft = contents.into();
                    edit.notice = "已恢复工作台草稿。".into();
                }
            }
        });
        render_editor();
    } else if target == EDIT_PREVIEW {
        READER.with(|reader| {
            if let Some(edit) = reader.borrow_mut().edit.as_mut() {
                if data["previewId"].is_string() && data["previewHash"].is_string() && data["content"].is_string() {
                    edit.preview = Some(data.clone());
                } else { edit.error = "正文预览未确认，请重新预览。".into(); }
            }
        });
        render_editor();
    } else if target == EDIT_CONFIRM {
        if data["status"] == "saved" {
            let path = READER.with(|reader| {
                let mut reader = reader.borrow_mut();
                reader.edit = None;
                reader.saved = true;
                reader.document.clone()
            });
            status(data["warning"].as_str().unwrap_or("正文已保存。"));
            read_page(&path, "");
        } else {
            READER.with(|reader| { if let Some(edit) = reader.borrow_mut().edit.as_mut() { edit.error = "保存结果未确认，请核对原文后再试。".into(); edit.preview = None; } });
            render_editor();
        }
    } else if target == SEARCH_RESULTS {
        render_search(data);
    } else if target == QUOTE_DRAFT {
        if data["link"]["rustReadOnly"] == true && data["draftState"]["draft"].is_string() {
            READER.with(|reader| reader.borrow_mut().ready = Some(data.clone()));
            status("");
        } else { status("知识引用草稿未确认。"); }
    } else if target == SORT_UPDATED {
        if let Some(order) = data["order"].as_str().filter(|order| matches!(*order,"name" | "modified")) {
            let path = READER.with(|reader| {
                let mut reader = reader.borrow_mut();
                reader.order = order.to_owned();
                reader.sort_error.clear();
                reader.path.clone()
            });
            render_controls();
            if path.is_empty() { status("排序已保存。"); } else { list(&path,false); }
        } else { status("排序保存状态未确认。"); }
    } else if target == RESOLVE {
        if let Some(path) = data["path"].as_str() { status(""); read_page(path, fragment.as_deref().unwrap_or_default()); }
        else { status("引用未能唯一定位。"); }
    } else if matches!(target, LIBRARIES | CONNECTION_UPDATED) {
        let selected = READER.with(|reader| {
            let mut reader = reader.borrow_mut();
            reader.books = data["libraries"].as_array().cloned().unwrap_or_default();
            reader.current = None;
            reader.items.clear();
            reader.path.clear();
            reader.root.clear();
            reader.sort_error = data["sortError"].as_str().unwrap_or_default().to_owned();
            if let Some(order) = data["sortOrder"].as_str().filter(|order| matches!(*order,"name" | "modified")) {
                reader.order = order.to_owned();
            }
            reader.books.iter().position(|row| row["id"] == data["activeId"] && row["enabled"] == true)
        });
        if let Some(index) = selected { choose_book(index); }
        else {
            render_controls(); clear_page(); markup(DIRECTORY, "");
            READER.with(|reader| {
                let reader = reader.borrow();
                status(if !reader.connection_error.is_empty() { &reader.connection_error }
                    else if reader.books.iter().any(|book| book["enabled"] == true) { "请选择要打开的知识库。" }
                    else { "当前配置没有启用的知识库。" });
            });
        }
    } else if target == DIRECTORY {
        READER.with(|reader| {
            let mut reader = reader.borrow_mut();
            reader.items.extend(data["entries"].as_array().into_iter().flatten().cloned());
            reader.cursor = data["nextCursor"].as_str().map(str::to_owned);
        });
        READER.with(|reader| {
            let reader = reader.borrow();
            status(if reader.connection_error.is_empty() { &reader.sort_error } else { &reader.connection_error });
        });
        render_directory();
    } else if let Some(path) = path.filter(|path| &data["path"] == path) {
        let query = READER.with(|reader| reader.borrow().query()).unwrap_or_default();
        let title = path.rsplit('/').next().unwrap_or_default();
        if let Some(text) = data["content"].as_str() {
            READER.with(|reader| {
                let mut reader = reader.borrow_mut();
                reader.document = path.clone();
                reader.document_digest = data["sha256"].as_str().unwrap_or_default().to_owned();
                reader.document_text = text.to_owned();
                reader.annotations = data["annotations"].as_array().cloned().unwrap_or_default();
                reader.annotation_version = data["annotationsVersion"].as_str().map(str::to_owned);
                reader.reading = Reading::from_value(&data["reading"]);
            });
            let (body, headings) = knowledge_markdown::render(text, &path, &query);
            let notes = READER.with(|reader| annotations::list(&reader.borrow().annotations, data["annotationError"].as_str()));
            let annotation_buttons = if data["annotationsVersion"].is_string() {
                " <button type=\"button\" data-highlight-knowledge disabled>荧光笔</button> <button type=\"button\" data-note-knowledge disabled>批注</button>"
            } else { "" };
            let reading = Reading::from_value(&data["reading"]);
            let (reading_attr, archive_button) = reading.map_or_else(|| (String::new(), String::new()), |reading| {
                let label = if reading.archived { "取消归档" } else { "归档" };
                (format!(" data-knowledge-reading-offset=\"{}\"", reading.offset),
                    format!(" <button type=\"button\" data-archive-knowledge aria-pressed=\"{}\">{label}</button>", reading.archived))
            });
            let reading_error = data["readingError"].as_str().map(escape).unwrap_or_default();
            let reading_hidden = if reading_error.is_empty() { " hidden" } else { "" };
            let fragment = escape(fragment.as_deref().unwrap_or_default());
            markup(PAGE,&format!("<header class=\"knowledge-title\"{reading_attr} data-knowledge-section-target=\"{fragment}\"><h2>{}</h2><div><button type=\"button\" data-edit-knowledge>编辑</button> <button type=\"button\" data-quote-knowledge disabled>引用选文</button>{annotation_buttons}{archive_button}</div></header><p data-knowledge-section-status role=\"status\" hidden></p><p data-knowledge-reading-status role=\"status\"{reading_hidden}>{reading_error}</p><p data-knowledge-annotation-status role=\"status\" hidden></p><div data-knowledge-annotation-list>{notes}</div><div class=\"knowledge-text\">{body}</div>",escape(title)));
            markup(CONTENTS, &headings);
        }
    }
    true
}

fn render_search(data: &Value) {
    let mut html = "<button type=\"button\" data-knowledge-directory-view>返回目录</button>".to_owned();
    let results = data["results"].as_array().map(Vec::as_slice).unwrap_or_default();
    if results.is_empty() { html.push_str("<p>没有匹配的知识页。</p>"); }
    else {
        html.push_str("<ul>");
        for result in results {
            let path = escape(result["path"].as_str().unwrap_or_default());
            let title = escape(result["name"].as_str().unwrap_or_default());
            let snippet = escape(result["snippet"].as_str().unwrap_or_default());
            write!(html,"<li><button type=\"button\" data-knowledge-page=\"{path}\"><strong>{title}</strong><small>{snippet}</small></button></li>").unwrap();
        }
        html.push_str("</ul>");
    }
    markup(DIRECTORY,&html);
    if data["truncated"] == true {
        status("搜索已达到范围上限，可以缩小查询。");
    } else { status(""); }
}

fn render_controls() {
    READER.with(|reader| {
        let reader = reader.borrow();
        let mut books = if reader.current.is_none() { "<option value=\"\" selected disabled>请选择知识库</option>".into() } else { String::new() };
        let mut connections = String::new();
        for (index, book) in reader.books.iter().enumerate() {
            let selected = if reader.current == Some(index) { " selected" } else { "" };
            let disabled = if book["enabled"] != true { " disabled" } else { "" };
            let name = escape(book["name"].as_str().unwrap_or_default());
            write!(books,"<option value=\"{index}\"{selected}{disabled}>{name}</option>").unwrap();
            write!(connections,"<div><span>{name}</span><button type=\"button\" data-knowledge-revoke=\"{index}\" aria-label=\"撤销 {name}\">撤销连接</button></div>").unwrap();
        }
        let mut roots = String::new();
        for root in reader.book().and_then(|book| book["directories"].as_array()).into_iter().flatten().filter_map(Value::as_str) {
            let label = if root == "." { "库根目录" } else { root };
            let selected = if reader.root == root { " selected" } else { "" };
            write!(roots,"<option value=\"{}\"{selected}>{}</option>",escape(root),escape(label)).unwrap();
        }
        markup(LIBRARIES,&books);
        markup(ROOTS,&roots);
        let order = if reader.order == "modified" {
            "<option value=\"name\">名称</option><option value=\"modified\" selected>最近修改</option>"
        } else {
            "<option value=\"name\" selected>名称</option><option value=\"modified\">最近修改</option>"
        };
        markup(ORDER, order);
        markup(CONNECTIONS, &connections);
    });
}

fn render_directory() {
    let html = READER.with(|reader| {
        let reader = reader.borrow();
        let mut output = String::new();
        if reader.path != reader.root {
            let parent = reader.path.rsplit_once('/').map_or(".",|(parent,_)| parent);
            write!(output,"<button type=\"button\" data-knowledge-folder=\"{}\">返回上一级</button>",escape(parent)).unwrap();
        }
        if reader.items.is_empty() && reader.list.is_none() { output.push_str("<p>此目录没有知识页。</p>"); }
        output.push_str("<ul>");
        for row in &reader.items {
            let folder = row["type"] == "directory";
            let path = escape(row["path"].as_str().unwrap_or_default());
            let name = escape(row["name"].as_str().unwrap_or_default());
            let kind = if folder { "folder" } else { "page" };
            write!(output,"<li><button type=\"button\" data-knowledge-{kind}=\"{path}\" title=\"{name}\">{name}{}</button></li>",if folder {" <span aria-hidden=\"true\">›</span>"} else {""}).unwrap();
        }
        output.push_str("</ul>");
        if reader.cursor.is_some() { output.push_str("<button type=\"button\" data-knowledge-more>加载更多</button>"); }
        output
    });
    markup(DIRECTORY,&html);
}

fn clear_page() {
    READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        reader.annotation_request = None;
        reader.annotation_version = None;
        reader.annotation_ack = false;
        reader.reading = None;
        reader.reading_ack = false;
    });
    markup(PAGE,"<div class=\"knowledge-empty\"><strong>选择一篇知识页开始阅读</strong><p>在左侧目录浏览或搜索，打开后支持编辑、高亮批注与引用到对话。</p></div>");
    markup(CONTENTS,"<li class=\"knowledge-contents__empty\">选择文章后显示大纲</li>");
}
fn get_path(path: &str, id: u32) { unsafe { get(path.as_ptr(),path.len(),id) } }
fn markup(element: u32, value: &str) { unsafe { set_markup(element,value.as_ptr(),value.len()) } }
fn status(value: &str) { unsafe { set_text(STATUS,value.as_ptr(),value.len()) } }
