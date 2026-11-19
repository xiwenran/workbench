use super::{next_request, post, set_markup, transcript::escape};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

const LIST: u32 = 78;
const DIALOG: u32 = 79;

struct Plugin {
    id: String,
    name: String,
    title: String,
    description: String,
    path: String,
    installed: bool,
    revision: Option<String>,
}

#[derive(Default)]
struct View {
    plugins: Vec<Plugin>,
    pending: Option<(u32, Operation)>,
    staged: Option<usize>,
}

enum Operation {
    List(String),
    Detail(String, String),
    Change,
}

thread_local! { static VIEW: RefCell<View> = RefCell::new(View::default()); }

fn markup(target: u32, text: &str) {
    unsafe { set_markup(target, text.as_ptr(), text.len()) };
}

fn request(view: &mut View, action: &str, input: Value, operation: Operation) {
    let id = next_request();
    let path = format!("/api/conversations/global/native/{action}");
    let input = input.to_string();
    view.pending = Some((id, operation));
    unsafe { post(path.as_ptr(), path.len(), input.as_ptr(), input.len(), id) };
}

fn load(view: &mut View, refresh: bool, message: String) {
    view.plugins.clear();
    view.staged = None;
    markup(LIST, "<p role=\"status\">正在读取本地插件…</p>");
    request(
        view,
        if refresh {
            "plugins-refresh"
        } else {
            "plugins"
        },
        json!({}),
        Operation::List(message),
    );
}

#[no_mangle]
pub extern "C" fn load_plugins(refresh: bool) {
    VIEW.with(|view| {
        let mut view = view.borrow_mut();
        if view.pending.is_none() {
            load(&mut view, refresh, String::new());
        }
    });
}

#[no_mangle]
pub extern "C" fn open_plugin(index: usize, change: bool) -> bool {
    VIEW.with(|view| {
        let mut view = view.borrow_mut();
        if view.pending.is_some() {
            return false;
        }
        let Some(plugin) = view.plugins.get(index) else { return false };
        if change {
            if !plugin.installed && plugin.revision.is_none() {
                return false;
            }
            let action = if plugin.installed { "卸载" } else { "安装" };
            let details = if plugin.installed { "卸载后，此插件提供的技能和工具将不可用。" }
                else { "安装到工作台独立目录。插件可能增加工具和外部连接。" };
            markup(DIALOG, &format!("<h2>{action}「{}」</h2><p>{details}</p><div class=\"dialog-actions\"><button type=\"button\" data-plugin-close>取消</button><button type=\"button\" data-plugin-confirm>{action}</button></div>", escape(&plugin.title)));
            view.staged = Some(index);
        } else {
            let title = plugin.title.clone();
            let fallback = plugin.description.clone();
            let input = json!({"pluginName":plugin.name,"marketplacePath":plugin.path});
            markup(DIALOG, "<p role=\"status\">正在读取插件说明…</p><button type=\"button\" data-plugin-close>关闭</button>");
            request(&mut view, "plugin-read", input, Operation::Detail(title, fallback));
        }
        true
    })
}

#[no_mangle]
pub extern "C" fn cancel_plugin_change() {
    VIEW.with(|view| view.borrow_mut().staged = None);
}

#[no_mangle]
pub extern "C" fn confirm_plugin_change() -> bool {
    VIEW.with(|view| {
        let mut view = view.borrow_mut();
        let Some(plugin) = view.staged.take().and_then(|index| view.plugins.get(index)) else {
            return false;
        };
        let (action, input) = if plugin.installed {
            (
                "plugin-uninstall",
                json!({"pluginId":plugin.id,"confirmed":true}),
            )
        } else {
            (
                "plugin-install",
                json!({"pluginName":plugin.name,"marketplacePath":plugin.path,"pluginId":plugin.id,
                    "revision":plugin.revision,"confirmed":true}),
            )
        };
        markup(LIST, "<p role=\"status\">正在处理插件…</p>");
        request(&mut view, action, input, Operation::Change);
        true
    })
}

fn plugins(result: &Value) -> Option<Vec<Plugin>> {
    let mut entries = Vec::new();
    for market in result["marketplaces"].as_array()? {
        let path = market["path"].as_str()?;
        for item in market["plugins"].as_array()? {
            let name = item["name"].as_str()?;
            let title = item["interface"]["displayName"]
                .as_str()
                .filter(|text| !text.is_empty())
                .unwrap_or(name);
            let desc = item["interface"]["shortDescription"]
                .as_str()
                .or_else(|| item["interface"]["longDescription"].as_str())
                .unwrap_or("");
            entries.push(Plugin {
                path: path.to_owned(),
                name: name.to_owned(),
                title: title.to_owned(),
                description: desc.to_owned(),
                id: item["id"].as_str()?.to_owned(),
                installed: item["installed"].as_bool()?,
                revision: item["revision"].as_str().map(str::to_owned),
            });
        }
    }
    Some(entries)
}

pub(super) fn receive(id: u32, status: u32, result: Option<&Value>) -> bool {
    VIEW.with(|view| {
        let mut view = view.borrow_mut();
        if !view.pending.as_ref().is_some_and(|(pending, _)| *pending == id) {
            return false;
        }
        let (_, operation) = view.pending.take().unwrap();
        let success = result.filter(|_| status == 200);
        let error = result.and_then(|e| e["error"].as_str()).unwrap_or("插件操作结果未确认。");
        match operation {
            Operation::Change => {
                let message = if success.is_some() { "插件状态已更新。" } else { error };
                load(&mut view, false, message.to_owned());
            }
            Operation::Detail(title, fallback) => {
                let details = success.map(|result| result["plugin"]["description"].as_str()
                    .filter(|text| !text.is_empty()).unwrap_or(&fallback)).unwrap_or(error);
                markup(DIALOG, &format!("<h2>{}</h2><p>{}</p><div class=\"dialog-actions\"><button type=\"button\" data-plugin-close>关闭</button></div>", escape(&title), escape(details)));
            }
            Operation::List(message) => {
                let mut html = String::from("<button type=\"button\" data-plugins-refresh>刷新本地目录</button>");
                if !message.is_empty() {
                    write!(html, "<p role=\"status\">{}</p>", escape(&message)).unwrap();
                }
                if let Some(entries) = success.and_then(plugins) {
                    if entries.is_empty() {
                        html.push_str("<p>当前没有可管理的本地插件。</p>");
                    }
                    for (index, plugin) in entries.iter().enumerate() {
                        let action = if plugin.installed { "卸载" } else { "安装" };
                        let availability = if !plugin.installed && plugin.revision.is_none() {
                            " disabled title=\"本地插件来源无法核对\""
                        } else { "" };
                        write!(html, "<article><div><h2>{}</h2><p>{}</p></div><div><button type=\"button\" data-plugin-detail=\"{index}\">说明</button> <button type=\"button\" data-plugin-change=\"{index}\"{availability}>{action}</button></div></article>",
                            escape(&plugin.title), escape(&plugin.description)).unwrap();
                    }
                    view.plugins = entries;
                } else {
                    write!(html, "<p role=\"alert\">{}</p>", escape(error)).unwrap();
                }
                markup(LIST, &html);
            }
        }
        true
    })
}
