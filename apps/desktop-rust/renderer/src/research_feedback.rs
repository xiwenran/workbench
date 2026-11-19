use super::{escape, get, markup, next_request, thread_id};
use serde_json::Value;
use std::{cell::RefCell, collections::HashMap, fmt::Write};

const OUTPUT: u32 = 67;
#[path = "research_feedback_import.rs"]
mod import;
const METRICS: &[(&str, &str)] = &[
    ("views", "浏览／播放量"),
    ("likes", "点赞"),
    ("saves", "收藏"),
    ("comments", "评论"),
    ("shares", "分享"),
];

#[derive(Default)]
struct Feedback {
    pending: Option<u32>,
    project: Option<String>,
    workspace_loaded: bool,
    opened: bool,
    view: Value,
    platform: String,
    account: String,
    keyword: String,
    selected: String,
}

thread_local! {
    static STATE: RefCell<Feedback> = RefCell::new(Feedback::default());
}

pub(super) fn workspace(data: Option<&Value>) {
    let open = STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.workspace_loaded = true;
        state.project = data
            .and_then(|data| data["businessWorkspaces"]["feedback"]["id"].as_str())
            .filter(|id| thread_id(id))
            .map(str::to_owned);
        import::scope(state.project.as_deref());
        state.opened
    });
    if open {
        open_research_feedback();
    }
}

#[no_mangle]
pub extern "C" fn open_research_feedback() {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.opened = true;
        if state.pending.is_some() {
            return;
        }
        let Some(project) = &state.project else {
            markup(
                OUTPUT,
                if state.workspace_loaded {
                    "<p role=\"status\">运营反馈保存位置不可用，请核对业务资料目录。</p>"
                } else {
                    "<p role=\"status\">正在读取运营反馈保存位置。</p>"
                },
            );
            return;
        };
        let path = format!("/api/operations-feedback/projects/{project}");
        let request = next_request();
        state.pending = Some(request);
        markup(OUTPUT, "<p role=\"status\">正在读取运营反馈…</p>");
        unsafe { get(path.as_ptr(), path.len(), request) };
    });
}

#[no_mangle]
pub unsafe extern "C" fn filter_research_feedback(ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let field = |key: &str| input[key].as_str().unwrap_or("").to_owned();
        state.platform = field("platform");
        state.account = field("account");
        state.keyword = field("keyword");
        state.selected = field("selected");
        render(&state);
    });
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    if import::receive(request, status, data) {
        return true;
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending != Some(request) {
            return false;
        }
        state.pending = None;
        if let Some(view) = data.filter(|view| {
            status == 200 && view["accounts"].is_array() && view["publications"].is_array()
        }) {
            state.view = view.clone();
            import::accounts(&state.view);
            if !state.view["accounts"].as_array().is_some_and(|accounts| {
                accounts
                    .iter()
                    .any(|account| account["id"] == state.account)
            }) {
                state.account.clear();
            }
            render(&state);
        } else {
            let message = data
                .and_then(|value| value["error"].as_str())
                .unwrap_or("运营反馈记录暂不可读取。");
            markup(
                OUTPUT,
                &format!("<p role=\"alert\">{}</p>", escape(message)),
            );
        }
        true
    })
}

fn rows<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn label(value: &Value, fallback: &str) -> String {
    escape(
        value
            .as_str()
            .filter(|value| !value.is_empty())
            .unwrap_or(fallback),
    )
}

fn platform(value: &Value) -> &'static str {
    match value.as_str() {
        Some("xhs") => "小红书",
        Some("douyin") => "抖音",
        Some("x") => "X",
        _ => "—",
    }
}

fn metric(value: &Value) -> String {
    let number = &value["value"];
    if !number.is_number() {
        return "—".into();
    }
    let raw = value["raw"].as_str().filter(|text| !text.is_empty());
    if let Some(raw) = raw {
        return escape(raw);
    }
    let number = number
        .as_f64()
        .map(|value| value.to_string())
        .unwrap_or_default();
    if value["exact"] == false {
        format!("约 {number}")
    } else {
        number
    }
}

fn local_time(value: &Value) -> String {
    let Some(value) = value.as_str() else {
        return "—".into();
    };
    let value = escape(value);
    format!("<time data-feedback-time datetime=\"{value}\">{value}</time>")
}

fn render(state: &Feedback) {
    if state.view.is_null() {
        return;
    }
    let accounts = rows(&state.view, "accounts");
    let publications = rows(&state.view, "publications");
    if accounts.is_empty() {
        markup(OUTPUT, "<p>暂无运营反馈记录。</p>");
        return;
    }
    let by_id: HashMap<_, _> = accounts
        .iter()
        .filter_map(|account| account["id"].as_str().map(|id| (id, account)))
        .collect();
    let includes_account = |account: &Value| {
        (state.platform.is_empty() || account["platform"] == state.platform)
            && (state.account.is_empty() || account["id"] == state.account)
    };
    let mut html =
        String::from("<label>账号<select name=\"account\"><option value=\"\">全部账号</option>");
    for account in accounts
        .iter()
        .filter(|account| state.platform.is_empty() || account["platform"] == state.platform)
    {
        let id = label(&account["id"], "");
        let title = label(&account["name"], "账号");
        let site = platform(&account["platform"]);
        let active = if account["id"] == state.account {
            " selected"
        } else {
            ""
        };
        write!(
            html,
            "<option value=\"{id}\"{active}>{site} · {title}</option>"
        )
        .unwrap();
    }
    html.push_str("</select></label><h2>账号汇总</h2><table><thead><tr><th>账号</th><th>作品</th><th>浏览／播放量</th><th>有数据作品／总数</th><th>最近采集</th></tr></thead><tbody>");
    for summary in rows(&state.view, "summaries")
        .iter()
        .filter(|summary| includes_account(&summary["account"]))
    {
        let account = &summary["account"];
        let name = label(&account["name"], "账号");
        let site = platform(&account["platform"]);
        let count = summary["publicationCount"].as_u64().unwrap_or(0);
        let view = &summary["metrics"]["views"];
        let views = metric(view);
        let known = view["known"].as_u64().unwrap_or(0);
        let observed = local_time(&summary["latestObservedAt"]);
        write!(html, "<tr><td>{site} · {name}</td><td>{count}</td><td>{views}</td><td>{known}／{count}</td><td>{observed}</td></tr>").unwrap();
    }
    html.push_str("</tbody></table>");
    let query = state.keyword.trim().to_lowercase();
    let mut visible: Vec<_> = publications
        .iter()
        .filter_map(|item| {
            let owner = by_id.get(item["accountId"].as_str()?)?;
            (includes_account(owner)
                && (query.is_empty()
                    || ["title", "topic"].iter().any(|field| {
                        item[*field]
                            .as_str()
                            .is_some_and(|value| value.to_lowercase().contains(&query))
                    })))
            .then_some((item, *owner))
        })
        .collect();
    let views = |row: &Value| row["latest"]["metrics"]["views"]["value"].as_f64();
    visible.sort_by(|(a, _), (b, _)| {
        views(b)
            .unwrap_or(f64::NEG_INFINITY)
            .total_cmp(&views(a).unwrap_or(f64::NEG_INFINITY))
    });
    let count = visible.len();
    write!(html, "<h2>作品记录 · {count} 条</h2>").unwrap();
    if visible.is_empty() {
        html.push_str("<p>暂无符合筛选条件的作品。</p>");
    } else {
        html.push_str("<table><thead><tr><th>作品</th><th>账号</th><th>发布时间</th>");
        metric_headers(&mut html);
        html.push_str("</tr></thead><tbody>");
        for (publication, account) in &visible {
            let id = label(&publication["id"], "");
            let name = label(&publication["title"], "作品");
            let owner = label(&account["name"], "账号");
            let published = local_time(&publication["publishedAt"]);
            write!(html, "<tr><td><button type=\"button\" data-feedback-publication=\"{id}\">{name}</button></td><td>{owner}</td><td>{published}</td>").unwrap();
            metric_cells(&mut html, &publication["latest"]["metrics"]);
            html.push_str("</tr>");
        }
        html.push_str("</tbody></table>");
    }
    if let Some((publication, _)) = visible
        .iter()
        .find(|(item, _)| item["id"] == state.selected)
    {
        let name = label(&publication["title"], "作品");
        write!(
            html,
            "<h2 id=\"feedback-selected-history\">{name} · 采集历史</h2>"
        )
        .unwrap();
        let history = rows(publication, "history");
        if history.is_empty() {
            html.push_str("<p>暂无历史快照。</p>");
        } else {
            html.push_str("<table><thead><tr><th>采集时间</th><th>口径</th>");
            metric_headers(&mut html);
            html.push_str("</tr></thead><tbody>");
            for point in history.iter().rev() {
                let when = local_time(&point["observedAt"]);
                let basis = if point["basis"] == "period" {
                    "区间"
                } else {
                    "累计"
                };
                write!(html, "<tr><td>{when}</td><td>{basis}</td>").unwrap();
                metric_cells(&mut html, &point["metrics"]);
                html.push_str("</tr>");
            }
            html.push_str("</tbody></table>");
        }
    }
    let plans = rows(&state.view, "collectionPlans");
    if !plans.is_empty() {
        html.push_str("<h2>已有回收计划</h2><table><thead><tr><th>账号</th><th>原设置</th><th>最近成功</th></tr></thead><tbody>");
        for plan in plans {
            let Some(owner) = plan["accountId"]
                .as_str()
                .and_then(|id| by_id.get(id))
                .filter(|owner| includes_account(owner))
            else {
                continue;
            };
            let name = label(&owner["name"], "账号");
            let interval = plan["intervalHours"].as_u64().unwrap_or(0);
            let setting = if plan["enabled"] == true {
                format!("每 {interval} 小时")
            } else {
                "暂停".into()
            };
            let last = local_time(&plan["lastSuccessAt"]);
            write!(
                html,
                "<tr><td>{name}</td><td>{setting}</td><td>{last}</td></tr>"
            )
            .unwrap();
        }
        html.push_str("</tbody></table>");
    }
    markup(OUTPUT, &html);
}

fn metric_headers(html: &mut String) {
    for (_, name) in METRICS {
        write!(html, "<th scope=\"col\">{name}</th>").unwrap();
    }
}

fn metric_cells(html: &mut String, metrics: &Value) {
    for (key, _) in METRICS {
        write!(html, "<td>{}</td>", metric(&metrics[*key])).unwrap();
    }
}
