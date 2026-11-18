use super::{get, knowledge_markdown, next_request, set_markup, set_text, transcript::{escape, url_value}};
use serde_json::Value;
use std::{cell::RefCell, fmt::Write};

const LIBRARIES: u32 = 33;
const ROOTS: u32 = 34;
const DIRECTORY: u32 = 35;
const PAGE: u32 = 36;
const CONTENTS: u32 = 37;
const STATUS: u32 = 38;
const RESOLVE: u32 = 39;

struct Reader {
    books: Vec<Value>,
    current: Option<usize>,
    root: String,
    path: String,
    order: String,
    items: Vec<Value>,
    cursor: Option<String>,
    libraries: Option<u32>,
    list: Option<u32>,
    page: Option<(u32, String)>,
    resolve: Option<u32>,
    document: String,
}

impl Default for Reader {
    fn default() -> Self {
        Self { books:Vec::new(), current:None, root:String::new(), path:String::new(), order:"name".into(),
            items:Vec::new(), cursor:None, libraries:None, list:None, page:None, resolve:None, document:String::new() }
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
    let request = next_request();
    READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        reader.libraries = Some(request);
        reader.list = None;
        reader.page = None;
        reader.resolve = None;
        reader.document.clear();
        reader.cursor = None;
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
            if let Ok(index) = value.parse() { choose_book(index); }
        }
        Some("root") => {
            let accepted = READER.with(|reader| {
                let mut reader = reader.borrow_mut();
                if !reader.book().and_then(|book| book["directories"].as_array())
                    .is_some_and(|directories| directories.iter().any(|item| item == value)) { return false; }
                reader.root = value.to_owned();
                reader.page = None;
                reader.resolve = None;
                reader.document.clear();
                true
            });
            if accepted { clear_page(); list(value, false); }
        }
        Some("directory") => list(value, false),
        Some("order") if matches!(value, "name" | "modified") => {
            if let Some(path) = READER.with(|reader| {
                let mut reader = reader.borrow_mut();
                reader.order = value.to_owned();
                (!reader.path.is_empty()).then(|| reader.path.clone())
            }) { list(&path, false); }
        }
        Some("more") => {
            let path = READER.with(|reader| reader.borrow().path.clone());
            list(&path, true);
        }
        Some("file") => read_page(value),
        Some("wiki") => resolve(value),
        _ => (),
    }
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
        reader.document.clear();
        Some(root)
    });
    if let Some(root) = root { clear_page(); render_controls(); list(&root, false); }
}

fn list(path: &str, append: bool) {
    let request = next_request();
    let url = READER.with(|state| {
        let mut state = state.borrow_mut();
        let query = state.query()?;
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

fn read_page(path: &str) {
    if path.is_empty() { return; }
    let request = next_request();
    let url = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let query = reader.query()?;
        reader.page = Some((request, path.to_owned()));
        reader.resolve = None;
        reader.document.clear();
        Some(format!("/api/knowledge/read?{query}&path={}",url_value(path)))
    });
    if let Some(url) = url { clear_page(); markup(PAGE, "<p role=\"status\">正在读取正文…</p>"); get_path(&url, request); }
}

fn resolve(target: &str) {
    let request = next_request();
    let url = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        let query = reader.query()?;
        if reader.document.is_empty() { return None; }
        let url = format!("/api/knowledge/resolve?{query}&document={}&wiki={}",url_value(&reader.document),url_value(target));
        reader.resolve = Some(request);
        Some(url)
    });
    if let Some(url) = url { status("正在定位知识页…"); get_path(&url, request); }
}

pub(super) fn receive(request: u32, status_code: u32, result: Option<&Value>) -> bool {
    let target = READER.with(|reader| {
        let mut reader = reader.borrow_mut();
        if reader.libraries == Some(request) { reader.libraries = None; return Some((LIBRARIES,None)); }
        if reader.list == Some(request) { reader.list = None; return Some((DIRECTORY,None)); }
        if reader.resolve == Some(request) { reader.resolve = None; return Some((RESOLVE,None)); }
        if reader.page.as_ref().is_some_and(|(pending,_)| *pending == request) {
            return Some((PAGE, reader.page.take().map(|(_, path)| path)));
        }
        None
    });
    let Some((target,path)) = target else { return false; };
    let Some(data) = result.filter(|_| status_code == 200) else {
        let message = result.and_then(|data| data["error"].as_str()).unwrap_or("知识库内容暂不可读。");
        if target == PAGE { markup(PAGE, &format!("<p role=\"alert\">{}</p>",escape(message))); }
        else { status(message); }
        return true;
    };
    if target == RESOLVE {
        if let Some(path) = data["path"].as_str() { status(""); read_page(path); }
        else { status("引用未能唯一定位。"); }
    } else if target == LIBRARIES {
        let selected = READER.with(|reader| {
            let mut reader = reader.borrow_mut();
            reader.books = data["libraries"].as_array().cloned().unwrap_or_default();
            reader.current = None;
            reader.items.clear();
            reader.books.iter().position(|row| row["id"] == data["activeId"] && row["enabled"] == true)
                .or_else(|| reader.books.iter().position(|row| row["enabled"] == true))
        });
        if let Some(index) = selected { choose_book(index); }
        else {
            render_controls(); clear_page(); markup(DIRECTORY, "");
            status("当前配置没有启用的知识库。");
        }
    } else if target == DIRECTORY {
        READER.with(|reader| {
            let mut reader = reader.borrow_mut();
            reader.items.extend(data["entries"].as_array().into_iter().flatten().cloned());
            reader.cursor = data["nextCursor"].as_str().map(str::to_owned);
        });
        status("");
        render_directory();
    } else if let Some(path) = path.filter(|path| &data["path"] == path) {
        let query = READER.with(|reader| reader.borrow().query()).unwrap_or_default();
        let title = path.rsplit('/').next().unwrap_or_default();
        if let Some(text) = data["content"].as_str() {
            READER.with(|reader| reader.borrow_mut().document = path.clone());
            let (body, headings) = knowledge_markdown::render(text, &path, &query);
            markup(PAGE,&format!("<header class=\"knowledge-title\"><h2>{}</h2></header>{body}",escape(title)));
            markup(CONTENTS, &headings);
        }
    }
    true
}

fn render_controls() {
    READER.with(|reader| {
        let reader = reader.borrow();
        let mut books = String::new();
        for (index, book) in reader.books.iter().enumerate() {
            let selected = if reader.current == Some(index) { " selected" } else { "" };
            let disabled = if book["enabled"] != true { " disabled" } else { "" };
            let name = escape(book["name"].as_str().unwrap_or_default());
            write!(books,"<option value=\"{index}\"{selected}{disabled}>{name}</option>").unwrap();
        }
        let mut roots = String::new();
        for root in reader.book().and_then(|book| book["directories"].as_array()).into_iter().flatten().filter_map(Value::as_str) {
            let label = if root == "." { "库根目录" } else { root };
            let selected = if reader.root == root { " selected" } else { "" };
            write!(roots,"<option value=\"{}\"{selected}>{}</option>",escape(root),escape(label)).unwrap();
        }
        markup(LIBRARIES,&books);
        markup(ROOTS,&roots);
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

fn clear_page() { markup(PAGE,""); markup(CONTENTS,""); }
fn get_path(path: &str, id: u32) { unsafe { get(path.as_ptr(),path.len(),id) } }
fn markup(element: u32, value: &str) { unsafe { set_markup(element,value.as_ptr(),value.len()) } }
fn status(value: &str) { unsafe { set_text(STATUS,value.as_ptr(),value.len()) } }
