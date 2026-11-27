use super::{escape, get, markup, next_request, thread_id};
use serde_json::Value;
use std::{cell::RefCell, collections::HashMap, fmt::Write};

const OUTPUT: u32 = 67;
#[path = "research_feedback_analytics.rs"]
mod analytics;
#[path = "research_feedback_import.rs"]
mod import;
#[path = "research_feedback_trend.rs"]
mod trend;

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
    analysis: analytics::Filter,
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
        trend::scope(state.project.as_deref());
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
        state.analysis.update(&input);
        render(&state);
    });
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    if trend::receive(request, status, data) {
        return true;
    }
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
            trend::accounts(&state.view);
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
    let mut html = String::from(
        "<div class=\"feedback-inline-filters\"><label><span class=\"visually-hidden\">账号</span><select name=\"account\" aria-label=\"账号\"><option value=\"\">全部账号</option>",
    );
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
    html.push_str("</select></label>");
    html.push_str(&analytics::topics_options(
        publications,
        &includes_account,
        &by_id,
        &state.analysis.topic,
    ));
    let mut latest_observed = String::new();
    let mut summary_count = 0usize;
    for summary in rows(&state.view, "summaries")
        .iter()
        .filter(|summary| includes_account(&summary["account"]))
    {
        summary_count += 1;
        if let Some(obs) = summary["latestObservedAt"].as_str() {
            if obs > latest_observed.as_str() {
                latest_observed = obs.to_owned();
            }
        }
    }
    if summary_count > 0 {
        let latest = if latest_observed.is_empty() {
            "—".into()
        } else {
            local_time(&Value::String(latest_observed))
        };
        write!(
            html,
            "<span class=\"feedback-inline-summary\">已关联 {summary_count} 个账号 · 最近采集 {latest}</span>"
        )
        .unwrap();
    }
    html.push_str("</div>");
    if !state.analysis.from.is_empty()
        && !state.analysis.to.is_empty()
        && state.analysis.from > state.analysis.to
    {
        html.push_str("<p role=\"alert\">发布起始日应早于或等于结束日。</p>");
    } else {
        let (visible, excluded) = analytics::selected_rows(
            publications,
            &by_id,
            &includes_account,
            &state.keyword,
            &state.analysis,
        );
        if excluded > 0 {
            write!(
                html,
                "<p class=\"feedback-subtle-note\">日期筛选排除了 {excluded} 篇发布时间未知的作品。</p>"
            )
            .unwrap();
        }
        analytics::render_groups(&mut html, &visible, &state.analysis);
        render_works(&mut html, &visible, state);
    }
    let plans = rows(&state.view, "collectionPlans");
    if !plans.is_empty() {
        html.push_str("<details class=\"feedback-plans-fold\"><summary>定时回收计划</summary><table><thead><tr><th>账号</th><th>回收设置</th><th>进度</th><th>下次回收</th><th>最近成功</th></tr></thead><tbody>");
        for plan in plans {
            let Some(owner) = plan["accountId"]
                .as_str()
                .and_then(|id| by_id.get(id))
                .filter(|owner| includes_account(owner))
            else {
                continue;
            };
            let name = label(&owner["name"], "账号");
            let id = label(&owner["id"], "");
            let source = if plan["source"] == "bitbrowser" {
                "比特"
            } else {
                "蚁小二"
            };
            write!(html,"<tr><td><strong>{name}</strong><br><small>{source}</small></td><td><div class=\"feedback-schedule-cell\"><form class=\"feedback-schedule-form\" data-account=\"{id}\"><label class=\"feedback-schedule-interval\"><span>间隔</span><select name=\"intervalHours\">").unwrap();
            for hours in [6, 12, 24] {
                let selected = if plan["intervalHours"] == hours {
                    " selected"
                } else {
                    ""
                };
                write!(
                    html,
                    "<option value=\"{hours}\"{selected}>{hours} 小时</option>"
                )
                .unwrap();
            }
            let checked = if plan["enabled"] == true {
                " checked"
            } else {
                ""
            };
            write!(html,"</select></label><label class=\"feedback-schedule-toggle\"><input name=\"enabled\" type=\"checkbox\"{checked}><span>启用定时</span></label><button type=\"submit\">保存</button></form>").unwrap();
            let disabled = if plan["state"] == "running" {
                " disabled"
            } else {
                ""
            };
            write!(html,"<button type=\"button\" data-feedback-collect=\"{id}\"{disabled}>立即回收</button></div>").unwrap();
            let status = match plan["state"].as_str() {
                Some("running") => "回收中",
                Some("success") => "成功",
                Some("failed") => "未完成",
                _ if plan["enabled"] == false => "已暂停",
                _ => "待回收",
            };
            let message = label(&plan["message"], "");
            let next = local_time(&plan["nextRunAt"]);
            let last = local_time(&plan["lastSuccessAt"]);
            write!(
                html,
                "</td><td>{status}<br>{message}</td><td>{next}</td><td>{last}</td></tr>"
            )
            .unwrap();
        }
        html.push_str("</tbody></table></details>");
    }
    markup(OUTPUT, &html);
}

fn render_works(html: &mut String, visible: &[analytics::Row<'_>], state: &Feedback) {
    let count = visible.len();
    write!(html, "<h2>作品记录 · {count} 条</h2>").unwrap();
    if count == 0 {
        html.push_str("<p>暂无符合筛选条件的作品。</p>");
        return;
    }
    let page_count = count.div_ceil(analytics::PAGE_SIZE);
    let page = state.analysis.page.min(page_count);
    let previous = page.saturating_sub(1);
    let next = page.saturating_add(1);
    let prev_state = if page <= 1 { " disabled" } else { "" };
    let next_state = if page >= page_count { " disabled" } else { "" };
    let title = escape(state.analysis.metric_label(&state.platform));
    write!(html,"<p class=\"feedback-pagination\">第 {page}／{page_count} 页 <button type=\"button\" data-feedback-page=\"{previous}\"{prev_state}>上一页</button> <button type=\"button\" data-feedback-page=\"{next}\"{next_state}>下一页</button></p><table><thead><tr><th>作品</th><th>账号</th><th>发布时间</th><th>{title}</th><th>可比增长</th><th>数据来源</th></tr></thead><tbody>").unwrap();
    let start = (page - 1) * analytics::PAGE_SIZE;
    for row in visible.iter().skip(start).take(analytics::PAGE_SIZE) {
        let id = label(&row.publication["id"], "");
        let name = label(&row.publication["title"], "作品");
        let author = label(&row.account["name"], "账号");
        let time = local_time(&row.publication["publishedAt"]);
        let value = metric(&row.publication["latest"]["metrics"][&state.analysis.metric]);
        let growth = analytics::growth(row.publication, &state.analysis.metric);
        let source = source(&row.publication["latest"]["source"]);
        write!(html,"<tr><td><button type=\"button\" data-feedback-publication=\"{id}\">{name}</button></td><td>{author}</td><td>{time}</td><td>{value}</td><td>{growth}</td><td>{source}</td></tr>").unwrap();
    }
    html.push_str("</tbody></table>");
    if let Some(row) = visible
        .iter()
        .find(|row| row.publication["id"] == state.selected)
    {
        render_history(html, row, &state.analysis);
    }
}

fn source(value: &Value) -> &'static str {
    match value["kind"].as_str() {
        Some("file") => "文件导入",
        Some("yixiaoer") => "蚁小二",
        Some("bitbrowser") => "比特后台",
        _ => "—",
    }
}

fn render_history(html: &mut String, row: &analytics::Row<'_>, filter: &analytics::Filter) {
    let work = row.publication;
    let name = label(&work["title"], "作品");
    let title = escape(filter.metric_label(row.account["platform"].as_str().unwrap_or("")));
    let current = metric(&work["latest"]["metrics"][&filter.metric]);
    let growth = analytics::growth(work, &filter.metric);
    write!(html,"<h2 id=\"feedback-selected-history\">{name} · {title}历史</h2><p>最新累计 {current} · 可比增长 {growth}</p>").unwrap();
    let cumulative = analytics::history(work, "lifetime");
    if cumulative.is_empty() {
        html.push_str("<p>暂无累计记录。</p>");
    } else {
        let points: Vec<_> = cumulative
            .iter()
            .rev()
            .filter_map(|snapshot| {
                analytics::available(&snapshot["metrics"][&filter.metric])
                    .map(|(value, exact)| (snapshot, value, exact))
            })
            .collect();
        if points.len() > 1 {
            let start = points.len().saturating_sub(24);
            let recent = &points[start..];
            let max = recent
                .iter()
                .map(|(_, value, _)| *value)
                .fold(0.0, f64::max)
                .max(1.0);
            write!(html,"<div class=\"feedback-trend\" role=\"group\" aria-label=\"{title}最近 {} 条已知累计记录\">",recent.len()).unwrap();
            for (snapshot, value, exact) in recent {
                let percentage = 100.0 * (*value / max);
                let time = label(&snapshot["observedAt"], "");
                let value = metric(&snapshot["metrics"][&filter.metric]);
                let class = if *exact {
                    ""
                } else {
                    " feedback-trend__approx"
                };
                write!(html,"<div class=\"feedback-trend__point{class}\" title=\"{time} · {value}\"><span style=\"--feedback-height:{percentage:.2}%\"></span></div>").unwrap();
            }
            html.push_str("</div>");
        }
        write!(html,"<table><thead><tr><th>采集时间</th><th>{title}</th><th>来源</th><th>保存时间</th></tr></thead><tbody>").unwrap();
        for snapshot in cumulative {
            let when = local_time(&snapshot["observedAt"]);
            let value = metric(&snapshot["metrics"][&filter.metric]);
            let origin = source(&snapshot["source"]);
            let saved = local_time(&snapshot["importedAt"]);
            write!(
                html,
                "<tr><td>{when}</td><td>{value}</td><td>{origin}</td><td>{saved}</td></tr>"
            )
            .unwrap();
        }
        html.push_str("</tbody></table>");
    }
    let period = analytics::history(work, "period");
    if !period.is_empty() {
        html.push_str("<details><summary>区间快照</summary><ul>");
        for snapshot in period {
            let from = local_time(&snapshot["periodStart"]);
            let to = local_time(&snapshot["periodEnd"]);
            let value = metric(&snapshot["metrics"][&filter.metric]);
            write!(html, "<li>{from} 至 {to} · {value}</li>").unwrap();
        }
        html.push_str("</ul></details>");
    }
    let id = label(&work["id"], "");
    let topic = label(&work["topic"], "");
    let local = label(&work["analysis"]["publishLocal"], "");
    write!(html,"<form id=\"feedback-work-metadata\" data-publication=\"{id}\" data-topic=\"{topic}\" data-published=\"{local}\"><label>选题<input name=\"topic\" maxlength=\"100\" value=\"{topic}\"></label><label>发布时间（北京时间）<input name=\"publishedAt\" type=\"datetime-local\" value=\"{local}\"></label><button type=\"submit\">保存作品信息</button></form>").unwrap();
}
