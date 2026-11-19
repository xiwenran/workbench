use super::{escape, label, local_time, markup, next_request};
use crate::post;
use serde_json::Value;
use std::{cell::RefCell, fmt::Write};

const ACCOUNT: u32 = 76;
const OUTPUT: u32 = 77;
const METRICS: &[(&str, &str)] = &[
    ("views", "浏览／播放量"),
    ("likes", "点赞"),
    ("saves", "收藏"),
    ("comments", "评论"),
    ("followers", "涨粉"),
    ("publications", "发布量"),
];

#[derive(Default)]
struct Trend {
    project: Option<String>,
    revision: u32,
    pending: Option<(u32, u32)>,
    data: Value,
    metric: usize,
}

thread_local! { static STATE: RefCell<Trend> = RefCell::new(Trend::default()); }

pub(super) fn scope(project: Option<&str>) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.project.as_deref() != project {
            *state = Trend {
                project: project.map(str::to_owned),
                ..Trend::default()
            };
            markup(OUTPUT, "");
        }
    });
}

pub(super) fn accounts(view: &Value) {
    let mut markup_value = String::from("<option value=\"\">本项目该平台全部账号</option>");
    for account in super::rows(view, "accounts") {
        let Some(platform) = account["platform"]
            .as_str()
            .filter(|platform| matches!(*platform, "xhs" | "douyin"))
        else {
            continue;
        };
        let id = label(&account["id"], "");
        let name = label(&account["name"], "账号");
        write!(
            markup_value,
            "<option value=\"{id}\" data-trend-platform=\"{platform}\">{name}</option>"
        )
        .unwrap();
    }
    markup(ACCOUNT, &markup_value);
}

#[no_mangle]
pub extern "C" fn clear_feedback_trend() {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.revision = state.revision.wrapping_add(1);
        state.data = Value::Null;
    });
    markup(OUTPUT, "");
}

#[no_mangle]
pub extern "C" fn choose_feedback_trend_metric(metric: usize) {
    if metric >= METRICS.len() {
        return;
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.metric = metric;
        if !state.data.is_null() {
            render(&state);
        }
    });
}

#[no_mangle]
pub unsafe extern "C" fn query_feedback_trend(ptr: *mut u8, length: usize) {
    let body = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, length));
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending.is_some() {
            markup(OUTPUT, "<p role=\"status\">上一笔趋势查询仍在处理。</p>");
            return;
        }
        let Some(project) = &state.project else {
            markup(OUTPUT, "<p role=\"alert\">运营反馈的保存位置暂不可用。</p>");
            return;
        };
        let path = format!("/api/operations-feedback/projects/{project}/platform-trend");
        let request = next_request();
        state.pending = Some((request, state.revision));
        state.data = Value::Null;
        markup(OUTPUT, "<p role=\"status\">正在读取平台历史趋势…</p>");
        post(
            path.as_ptr(),
            path.len(),
            body.as_ptr(),
            body.len(),
            request,
        );
    });
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let Some((expected, version)) = state.pending else {
            return false;
        };
        if expected != request {
            return false;
        }
        state.pending = None;
        if version != state.revision {
            markup(OUTPUT, "");
            return true;
        }
        if let Some(data) = data.filter(|value| {
            status == 200 && value["points"].is_array() && value["accounts"].is_array()
        }) {
            state.data = data.clone();
            render(&state);
        } else {
            let message = data
                .and_then(|value| value["error"].as_str())
                .unwrap_or("平台历史趋势暂未取得。");
            markup(
                OUTPUT,
                &format!("<p role=\"alert\">{}</p>", escape(message)),
            );
        }
        true
    })
}

fn number(value: &Value) -> String {
    value
        .as_f64()
        .map(|number| number.to_string())
        .unwrap_or_else(|| "—".into())
}

fn render(state: &Trend) {
    let data = &state.data;
    let from = label(&data["startDate"], "—");
    let end = label(&data["endDate"], "—");
    let when = local_time(&data["observedAt"]);
    let scopes: Vec<_> = super::rows(data, "accounts")
        .iter()
        .map(|account| label(&account["name"], "账号"))
        .collect();
    let mut html = format!(
        "<h3>平台每日新增</h3><p>{from} 至 {end} · {}</p><p>读取时间 {when}</p>",
        scopes.join("、")
    );
    let points = super::rows(data, "points");
    if points.is_empty() {
        html.push_str("<p>本次没有返回日趋势记录。</p>");
        markup(OUTPUT, &html);
        return;
    }
    trend_bars(&mut html, points, state.metric);
    html.push_str("<table><thead><tr><th>日期</th>");
    for (_, name) in METRICS {
        write!(html, "<th>{name}</th>").unwrap();
    }
    html.push_str("</tr></thead><tbody>");
    for row in points {
        let date = label(&row["date"], "—");
        write!(html, "<tr><td>{date}</td>").unwrap();
        for (key, _) in METRICS {
            write!(html, "<td>{}</td>", number(&row[*key])).unwrap();
        }
        html.push_str("</tr>");
    }
    html.push_str("</tbody></table>");
    markup(OUTPUT, &html);
}

fn trend_bars(html: &mut String, points: &[Value], selected: usize) {
    let (key, name) = METRICS[selected];
    let known: Vec<_> = points
        .iter()
        .filter_map(|point| point[key].as_f64())
        .collect();
    if known.len() < 2 {
        return;
    }
    let negative = known.iter().any(|value| *value < 0.0);
    let max = known
        .iter()
        .map(|value| value.abs())
        .fold(0.0, f64::max)
        .max(1.0);
    let baseline = if negative {
        " feedback-trend__signed"
    } else {
        ""
    };
    write!(
        html,
        "<div class=\"feedback-trend{baseline}\" role=\"group\" aria-label=\"{name}逐日趋势\">"
    )
    .unwrap();
    for item in points {
        let date = label(&item["date"], "");
        let caption = number(&item[key]);
        let value = item[key].as_f64();
        let down = if value.is_some_and(|number| number < 0.0) {
            " feedback-trend__down"
        } else {
            ""
        };
        write!(
            html,
            "<div class=\"feedback-trend__point{down}\" title=\"{date} · {caption}\">"
        )
        .unwrap();
        if let Some(value) = value {
            let percent = if negative { 50.0 } else { 100.0 } * (value.abs() / max);
            write!(
                html,
                "<span style=\"--feedback-height:{percent:.2}%\"></span>"
            )
            .unwrap();
        }
        html.push_str("</div>");
    }
    html.push_str("</div>");
}
