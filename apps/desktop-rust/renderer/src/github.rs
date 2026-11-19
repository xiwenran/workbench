use super::{get, next_request, put, set_markup, transcript::escape};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

#[path = "github_backup.rs"]
mod backup;
const PANEL: u32 = 90;
const MAPPINGS: &str = "/api/github/mappings";

#[derive(Default)]
struct Settings {
    backup: backup::Backup,
    status: Option<Value>,
    mappings: Option<Value>,
    status_request: Option<u32>,
    mappings_request: Option<u32>,
    page_request: Option<(u32, u32)>,
    save_request: Option<u32>,
    repositories: Vec<Value>,
    next_page: Option<u32>,
    picking: bool,
    project: String,
    repository: String,
    error: String,
    notice: String,
}

impl Settings {
    fn busy(&self) -> bool {
        self.status_request.is_some()
            || self.mappings_request.is_some()
            || self.page_request.is_some()
            || self.save_request.is_some()
    }

    fn rows(&self, field: &str) -> &[Value] {
        self.mappings
            .as_ref()
            .and_then(|value| value[field].as_array())
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn previous(&self) -> Option<&Value> {
        self.rows("mappings")
            .iter()
            .find(|row| row["localProjectId"] == self.project)
    }

    fn chosen(&self) -> Option<(&Value, &Value)> {
        let project = self
            .rows("localProjects")
            .iter()
            .find(|row| row["id"] == self.project)?;
        let repo = self.repository.parse::<u64>().ok()?;
        let repo = self.repositories.iter().find(|row| row["id"] == repo)?;
        Some((project, repo))
    }
}

thread_local! {
    static SETTINGS: RefCell<Option<Settings>> = const { RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn open_github_settings() {
    SETTINGS.with(|settings| {
        let mut opened = Settings::default();
        opened.backup.refresh();
        *settings.borrow_mut() = Some(opened);
    });
    refresh();
}

#[no_mangle]
pub extern "C" fn close_github_settings() {
    SETTINGS.with(|settings| *settings.borrow_mut() = None);
}

#[no_mangle]
pub unsafe extern "C" fn github_settings_action(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    match input["kind"].as_str() {
        Some("refresh") => refresh(),
        Some("read") => load_page(true),
        Some("next") => load_page(false),
        Some("project" | "repository") => {
            if let Some(value) = input["value"].as_str() {
                SETTINGS.with(|settings| {
                    if let Some(settings) = settings
                        .borrow_mut()
                        .as_mut()
                        .filter(|settings| !settings.busy())
                    {
                        if input["kind"] == "project" {
                            settings.project = value.into();
                        } else {
                            settings.repository = value.into();
                        }
                    }
                });
                render();
            }
        }
        Some("save") => save(),
        Some("backup-project" | "backup-refresh" | "backup-snapshots" | "backup-preview" | "backup-confirm" | "backup-approved" | "backup-reconcile" | "backup-restore-preview" | "backup-restore-confirm") => {
            SETTINGS.with(|settings| {
                let mut settings = settings.borrow_mut();
                let Some(settings) = settings.as_mut() else {
                    return;
                };
                match input["kind"].as_str() {
                    Some("backup-project") => settings
                        .backup
                        .select(input["value"].as_str().unwrap_or_default()),
                    Some("backup-refresh") => settings.backup.refresh(),
                    Some("backup-reconcile") => settings.backup.reconcile(input["value"].as_str().unwrap_or_default()),
                    Some("backup-restore-preview") if !settings.busy() => settings.backup.restore_preview(input["value"].as_str().unwrap_or_default()),
                    Some("backup-restore-confirm") if !settings.busy() => settings.backup.restore_confirm(),
                    Some("backup-approved") => settings.backup.approve(input["value"] == "true"),
                    Some("backup-snapshots" | "backup-preview") => {
                        let project = &settings.backup.project;
                        if settings
                            .rows("mappings")
                            .iter()
                            .any(|row| row["localProjectId"] == *project)
                            && settings
                                .rows("localProjects")
                                .iter()
                                .any(|row| row["id"] == *project)
                        {
                            if input["kind"] == "backup-preview" {
                                settings.backup.read_preview();
                            } else {
                                settings.backup.read_snapshots();
                            }
                        }
                    }
                    Some("backup-confirm") if !settings.busy() => settings.backup.confirm(),
                    _ => (),
                }
            });
            render();
        }
        Some("cancel") => {
            SETTINGS.with(|settings| {
                if let Some(settings) = settings
                    .borrow_mut()
                    .as_mut()
                    .filter(|settings| !settings.busy())
                {
                    settings.picking = false;
                    settings.error.clear();
                }
            });
            render();
        }
        _ => (),
    }
}

fn refresh() {
    let status = next_request();
    let mappings = next_request();
    let started = SETTINGS.with(|settings| {
        let mut value = settings.borrow_mut();
        let Some(settings) = value.as_mut().filter(|settings| !settings.busy()) else {
            return false;
        };
        settings.status_request = Some(status);
        settings.mappings_request = Some(mappings);
        settings.mappings = None;
        settings.backup.clear_project_results();
        settings.repositories.clear();
        settings.repository.clear();
        settings.next_page = None;
        settings.picking = false;
        settings.error.clear();
        settings.notice.clear();
        true
    });
    if started {
        render();
        request("/api/github/status", status);
        request(MAPPINGS, mappings);
    }
}

fn load_page(first: bool) {
    let id = next_request();
    let page = SETTINGS.with(|settings| {
        let mut value = settings.borrow_mut();
        let settings = value.as_mut().filter(|settings| !settings.busy())?;
        if settings
            .status
            .as_ref()
            .and_then(|status| status["available"].as_bool())
            != Some(true)
        {
            return None;
        }
        let page = if first { 1 } else { settings.next_page? };
        if first {
            settings.repositories.clear();
            settings.repository.clear();
            settings.next_page = None;
        }
        settings.picking = true;
        settings.error.clear();
        settings.notice.clear();
        settings.page_request = Some((id, page));
        Some(page)
    });
    if let Some(page) = page {
        render();
        request(&format!("/api/github/repositories?page={page}"), id);
    }
}

fn save() {
    let id = next_request();
    let body = SETTINGS.with(|settings| {
        let mut value = settings.borrow_mut();
        let settings = value
            .as_mut()
            .filter(|settings| !settings.busy() && settings.picking)?;
        let (project, repository) = settings.chosen()?;
        let body = json!({"localProjectId":project["id"],"repositoryId":repository["id"],
            "fullName":repository["fullName"],"expectedMapping":settings.previous()});
        settings.save_request = Some(id);
        settings.error.clear();
        settings.notice.clear();
        Some(body.to_string())
    });
    if let Some(body) = body {
        render();
        unsafe {
            put(
                MAPPINGS.as_ptr(),
                MAPPINGS.len(),
                body.as_ptr(),
                body.len(),
                id,
            )
        };
    }
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    let accepted = SETTINGS.with(|settings| {
        let mut value = settings.borrow_mut();
        let Some(settings) = value.as_mut() else {
            return false;
        };
        if settings.backup.receive(request, status, data) {
            return true;
        }
        let reply = data.filter(|_| status == 200);
        let applied = if settings.status_request == Some(request) {
            settings.status_request = None;
            settings.status = reply
                .filter(|reply| reply["available"].is_boolean())
                .cloned();
            settings.status.is_some()
        } else if settings.mappings_request == Some(request)
            || settings.save_request == Some(request)
        {
            let saved = settings.save_request == Some(request);
            if saved {
                settings.save_request = None;
            } else {
                settings.mappings_request = None;
            }
            if let Some(reply) = reply
                .filter(|reply| reply["localProjects"].is_array() && reply["mappings"].is_array())
            {
                settings.mappings = Some(reply.clone());
                settings.backup.clear_project_results();
                if saved {
                    settings.picking = false;
                    settings.notice = "项目关联已保存。".into();
                }
                true
            } else {
                false
            }
        } else if let Some((_, page)) = settings.page_request.filter(|(id, _)| *id == request) {
            settings.page_request = None;
            if let Some(rows) = reply
                .filter(|reply| reply["page"] == page)
                .and_then(|reply| reply["repositories"].as_array())
            {
                for row in rows {
                    if !settings
                        .repositories
                        .iter()
                        .any(|existing| existing["id"] == row["id"])
                    {
                        settings.repositories.push(row.clone());
                    }
                }
                settings.next_page = reply
                    .and_then(|reply| reply["nextPage"].as_u64())
                    .filter(|&next| next == u64::from(page) + 1 && next <= 100)
                    .map(|next| next as u32);
                true
            } else {
                false
            }
        } else {
            return false;
        };
        if !applied {
            settings.error = data
                .and_then(|data| data["error"].as_str())
                .unwrap_or("GitHub 操作未确认，请刷新后重试。")
                .into();
        }
        true
    });
    if accepted {
        render();
    }
    accepted
}

fn request(path: &str, id: u32) {
    unsafe { get(path.as_ptr(), path.len(), id) };
}

fn render() {
    let html = SETTINGS.with(|value| {
        let value = value.borrow();
        value.as_ref().map(markup).unwrap_or_default()
    });
    unsafe { set_markup(PANEL, html.as_ptr(), html.len()) };
}

fn markup(settings: &Settings) -> String {
    let disabled = if settings.busy() { " disabled" } else { "" };
    let available = settings
        .status
        .as_ref()
        .and_then(|status| status["available"].as_bool());
    let notice = match available {
        Some(true) => "可用",
        Some(false) => "未找到 GitHub CLI",
        None if settings.status_request.is_some() => "正在读取…",
        None => "状态暂不可用",
    };
    let mut html = format!("<section class=\"settings-card\" aria-labelledby=\"github-settings-title\"><h2 id=\"github-settings-title\">GitHub</h2><div class=\"settings-row\"><span>工具状态</span><span role=\"status\">{notice}</span></div>");
    if settings.mappings.is_some() && settings.rows("mappings").is_empty() {
        html.push_str(
            "<div class=\"settings-row\"><span>项目关联</span><span>尚未关联</span></div>",
        );
    }
    for mapping in settings.rows("mappings") {
        let project = settings
            .rows("localProjects")
            .iter()
            .find(|row| row["id"] == mapping["localProjectId"]);
        let name = project
            .and_then(|row| row["name"].as_str())
            .unwrap_or("未登记项目");
        let full = mapping["fullName"].as_str().unwrap_or_default();
        let link = format!("https://github.com/{full}");
        let open = if mapping["url"] == link {
            format!(
                " <a href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">打开</a>",
                escape(&link)
            )
        } else {
            String::new()
        };
        write!(
            html,
            "<div class=\"settings-row\"><span>{}</span><span>{}{open}</span></div>",
            escape(name),
            escape(full)
        )
        .unwrap();
    }
    if !settings.error.is_empty() {
        write!(
            html,
            "<p class=\"directory-notice\" role=\"alert\">{}</p>",
            escape(&settings.error)
        )
        .unwrap();
    }
    if !settings.notice.is_empty() {
        write!(html, "<p role=\"status\">{}</p>", escape(&settings.notice)).unwrap();
    }
    html.push_str("<details><summary>连接帮助</summary><p><a href=\"https://cli.github.com/\" target=\"_blank\" rel=\"noopener noreferrer\">安装 GitHub CLI</a>。在本机终端运行 <code>gh auth login</code>，完成登录后读取仓库。</p></details>");
    if settings.picking {
        html.push_str(&picker(settings, disabled));
    } else {
        let read_disabled = if available == Some(true) && settings.mappings.is_some() {
            disabled
        } else {
            " disabled"
        };
        write!(html,"<div class=\"dialog-actions\"><button type=\"button\" data-github-action=\"refresh\"{disabled}>刷新状态</button><button type=\"button\" class=\"settings-primary\" data-github-action=\"read\"{read_disabled}>关联仓库</button></div>").unwrap();
    }
    html.push_str("</section>");
    html.push_str(
        &settings
            .backup
            .markup(settings.rows("localProjects"), settings.rows("mappings")),
    );
    html
}

fn picker(settings: &Settings, disabled: &str) -> String {
    let mut html = format!("<form id=\"github-mapping-form\"><label class=\"settings-row\"><span>本地项目</span><select name=\"project\"{disabled}>");
    html.push_str(if settings.rows("localProjects").is_empty() {
        "<option value=\"\">尚未登记项目</option>"
    } else {
        "<option value=\"\">选择项目</option>"
    });
    for item in settings.rows("localProjects") {
        if let Some(id) = item["id"].as_str() {
            option(
                &mut html,
                id,
                item["name"].as_str().unwrap_or_default(),
                &settings.project,
            );
        }
    }
    write!(html,"</select></label><label class=\"settings-row\"><span>GitHub 仓库</span><select name=\"repository\"{disabled}>").unwrap();
    let placeholder = if settings.page_request.is_some() {
        "正在读取仓库…"
    } else if settings.repositories.is_empty() {
        "暂无可选仓库"
    } else {
        "选择仓库"
    };
    option(&mut html, "", placeholder, &settings.repository);
    for item in &settings.repositories {
        if let Some(id) = item["id"].as_u64() {
            let full = item["fullName"].as_str().unwrap_or_default();
            let label = if item["visibility"] == "private" {
                format!("{full} · 私有")
            } else {
                full.to_owned()
            };
            option(&mut html, &id.to_string(), &label, &settings.repository);
        }
    }
    html.push_str("</select></label>");
    if let Some(old) = settings.previous() {
        write!(
            html,
            "<div class=\"settings-row\"><span>当前关联</span><span>{}</span></div>",
            escape(old["fullName"].as_str().unwrap_or_default())
        )
        .unwrap();
    }
    html.push_str("<div class=\"dialog-actions\">");
    if settings.next_page.is_some() {
        write!(
            html,
            "<button type=\"button\" data-github-action=\"next\"{disabled}>加载更多</button>"
        )
        .unwrap();
    } else if settings.repositories.is_empty() {
        write!(
            html,
            "<button type=\"button\" data-github-action=\"read\"{disabled}>重新读取仓库</button>"
        )
        .unwrap();
    }
    if !settings.error.is_empty() {
        write!(
            html,
            "<button type=\"button\" data-github-action=\"refresh\"{disabled}>刷新状态</button>"
        )
        .unwrap();
    }
    let save_disabled = if settings.chosen().is_some() {
        disabled
    } else {
        " disabled"
    };
    let label = if settings.save_request.is_some() {
        "正在保存…"
    } else if settings.previous().is_some() {
        "更换关联"
    } else {
        "保存关联"
    };
    write!(html,"<button type=\"button\" data-github-action=\"cancel\"{disabled}>取消</button><button class=\"settings-primary\" type=\"submit\"{save_disabled}>{label}</button></div></form>").unwrap();
    html
}

fn option(html: &mut String, value: &str, label: &str, selected: &str) {
    let flag = if value == selected { " selected" } else { "" };
    write!(
        html,
        "<option value=\"{}\"{flag}>{}</option>",
        escape(value),
        escape(label)
    )
    .unwrap();
}
