use super::{escape, markup, next_request, open_research_feedback};
use crate::{post, set_text, thread_id, transcript::url_value};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

const TARGETS: u32 = 68;
const MAPPING: u32 = 69;
const PREVIEW: u32 = 70;
const NOTICE: u32 = 71;
const FINISHED: u32 = 72;
const REMOTE_TARGET: u32 = 73;
const REMOTE_MAPPING: u32 = 74;
const REMOTE_PREVIEW: u32 = 75;
const FIELDS: &[(&str, &str)] = &[
    ("postId", "作品编号"),
    ("title", "标题"),
    ("url", "作品链接"),
    ("publishedAt", "发布时间"),
    ("views", "浏览／播放量"),
    ("impressions", "曝光"),
    ("likes", "点赞"),
    ("comments", "评论"),
    ("shares", "分享"),
    ("saves", "收藏"),
    ("followersGained", "涨粉"),
    ("profileClicks", "主页点击"),
    ("linkClicks", "链接点击"),
    ("avgWatchSeconds", "平均观看秒数"),
];

#[derive(Default)]
struct Import {
    project: Option<String>,
    inspect: Option<(u32, u32)>,
    pending: Option<(u32, usize, u32)>,
    collecting: Option<u32>,
    file_revision: u32,
    revision: u32,
    token: Option<String>,
    remote: Option<(String, bool)>,
    remote_preview: Option<String>,
    remote_revision: u32,
}

thread_local! {
    static STATE: RefCell<Import> = RefCell::new(Import::default());
}

pub(super) fn scope(project: Option<&str>) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.project.as_deref() != project {
            *state = Import {
                project: project.map(str::to_owned),
                ..Import::default()
            };
        }
    });
}

pub(super) fn accounts(view: &Value) {
    let mut choices = String::from("<option value=\"\">请选择账号</option>");
    let mut remote_choices = choices.clone();
    for row in view["accounts"].as_array().into_iter().flatten() {
        let id = escape(row["id"].as_str().unwrap_or(""));
        let name = escape(row["name"].as_str().unwrap_or("账号"));
        let platform = super::platform(&row["platform"]);
        write!(
            choices,
            "<option value=\"{id}\">{platform} · {name}</option>"
        )
        .unwrap();
        if matches!(row["platform"].as_str(), Some("xhs" | "douyin")) {
            write!(
                remote_choices,
                "<option value=\"{id}\">{platform} · {name}</option>"
            )
            .unwrap();
        }
    }
    markup(TARGETS, &choices);
    markup(REMOTE_TARGET, &remote_choices);
}

#[no_mangle]
pub extern "C" fn invalidate_research_feedback_remote(clear: u32) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.remote_revision = state.remote_revision.wrapping_add(1);
        state.remote_preview = None;
        if clear == 1 {
            state.remote = None;
        }
    });
    markup(REMOTE_PREVIEW, "");
    if clear == 1 {
        markup(REMOTE_MAPPING, "");
    }
}

#[no_mangle]
pub extern "C" fn invalidate_research_feedback_import(mapping: u32) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.revision = state.revision.wrapping_add(1);
        if mapping == 1 {
            state.file_revision = state.file_revision.wrapping_add(1);
        }
        state.token = None;
    });
    markup(PREVIEW, "");
    if mapping == 1 {
        markup(MAPPING, "");
    }
}

#[no_mangle]
pub unsafe extern "C" fn send_research_feedback_import(action: usize, ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Some(operation) = [
        "accounts",
        "inspect",
        "preview",
        "confirm",
        "metadata",
        "yixiaoer/fetch",
        "yixiaoer/preview",
        "confirm",
        "schedule",
        "collect",
    ]
    .get(action) else {
        return;
    };
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if action == 9 && state.collecting.is_some()
            || action == 1
                && state
                    .inspect
                    .is_some_and(|(_, revision)| revision == state.file_revision)
            || !matches!(action, 1 | 9)
                && state.pending.is_some_and(|(_, pending, revision)| {
                    action != 2 || pending != 2 || revision == state.revision
                })
        {
            return;
        }
        let Some(project) = &state.project else {
            notice("运营反馈保存位置暂不可用。");
            return;
        };
        let mut path = format!("/api/operations-feedback/projects/{project}/{operation}");
        let content = if matches!(action, 3 | 7) {
            let token = if action == 3 {
                &state.token
            } else {
                &state.remote_preview
            };
            let Some(token) = token else {
                notice("请先预览本次导入。");
                return;
            };
            json!({"token":token,"confirmed":true})
                .to_string()
                .into_bytes()
        } else if action == 4 {
            let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
                return;
            };
            let Some(id) = input["id"].as_str().filter(|id| !id.is_empty()) else {
                return;
            };
            path = format!(
                "/api/operations-feedback/projects/{project}/publications/{}/metadata",
                url_value(id)
            );
            let Ok(content) = serde_json::to_vec(&input["changes"]) else {
                return;
            };
            content
        } else if action == 5 {
            let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
                return;
            };
            if input["source"] == "bitbrowser" {
                path = format!("/api/operations-feedback/projects/{project}/bitbrowser/fetch");
            }
            json!({"accountId":input["accountId"]})
                .to_string()
                .into_bytes()
        } else if action == 6 {
            let Some((token, from_bit)) = &state.remote else {
                notice("请先读取作品指标。");
                return;
            };
            if *from_bit {
                path = format!("/api/operations-feedback/projects/{project}/bitbrowser/preview");
            }
            let Ok(input) = serde_json::from_slice::<Value>(&bytes) else {
                return;
            };
            json!({"token":token,"mapping":input["mapping"],"basis":"lifetime",
                "confirmedCumulative":input["confirmedCumulative"]})
            .to_string()
            .into_bytes()
        } else {
            bytes.into_vec()
        };
        if action == 1 || action == 2 {
            state.token = None;
            markup(PREVIEW, "");
        }
        if matches!(action, 5 | 6) {
            state.remote_preview = None;
            markup(REMOTE_PREVIEW, "");
            if action == 5 {
                state.remote = None;
                markup(REMOTE_MAPPING, "");
            }
        }
        let request = next_request();
        if action == 1 {
            state.inspect = Some((request, state.file_revision));
        } else if action == 9 {
            state.collecting = Some(request);
        } else {
            state.pending = Some((
                request,
                action,
                if action >= 5 {
                    state.remote_revision
                } else {
                    state.revision
                },
            ));
        }
        notice(match action {
            0 => "正在登记账号…",
            1 => "正在读取表头…",
            2 => "正在生成预览…",
            3 => "正在保存反馈…",
            4 => "正在保存作品信息…",
            5 => "正在读取作品指标…",
            6 => "正在预览作品指标…",
            7 => "正在保存作品反馈…",
            8 => "正在保存回收设置…",
            _ => "正在手动回收…",
        });
        post(
            path.as_ptr(),
            path.len(),
            content.as_ptr(),
            content.len(),
            request,
        );
    });
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    let Some((_, action, revision)) = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.collecting == Some(request) {
            state.collecting.take().map(|request| (request, 9, 0))
        } else if state.inspect.is_some_and(|(pending, _)| pending == request) {
            state
                .inspect
                .take()
                .map(|(request, revision)| (request, 1, revision))
        } else if state
            .pending
            .is_some_and(|(pending, _, _)| pending == request)
        {
            state.pending.take()
        } else {
            None
        }
    }) else {
        return false;
    };
    if matches!(action, 1 | 2)
        && STATE.with(|state| {
            let state = state.borrow();
            if action == 1 {
                state.file_revision != revision
            } else {
                state.revision != revision
            }
        })
    {
        notice("表单已更新，请重新读取或预览。");
        return true;
    }
    if matches!(action, 5 | 6) && STATE.with(|state| state.borrow().remote_revision != revision) {
        notice("取数表单已更改，请重新操作。");
        return true;
    }
    let Some(data) = data.filter(|data| matches!(status, 200 | 201) && data.is_object()) else {
        notice(
            data.and_then(|data| data["error"].as_str())
                .unwrap_or("反馈操作结果未确认，请刷新后核对。"),
        );
        if action == 9 {
            open_research_feedback();
        }
        return true;
    };
    match action {
        0 => {
            notice("账号已登记。");
            signal("account");
            open_research_feedback();
        }
        1 => {
            let count = data["rowCount"].as_u64().unwrap_or(0);
            notice(&format!("已读取 {count} 篇作品，请核对字段。"));
            mapping(data, false);
        }
        2 => {
            let token = data["token"]
                .as_str()
                .filter(|token| thread_id(token))
                .map(str::to_owned);
            if token.is_none() {
                notice("导入预览未确认。");
                return true;
            }
            STATE.with(|state| state.borrow_mut().token = token);
            preview(data, false);
            notice("");
        }
        3 => {
            invalidate_research_feedback_import(1);
            signal("imported");
            let count = data["imported"].as_u64().unwrap_or(0);
            if data["duplicate"] == true {
                notice("这批数据已经导入。");
            } else {
                notice(&format!("已导入 {count} 篇作品的数据。"));
            }
            open_research_feedback();
        }
        4 => {
            notice("作品信息已保存。");
            open_research_feedback();
        }
        5 => {
            let token = data["token"]
                .as_str()
                .filter(|token| thread_id(token))
                .map(str::to_owned);
            if token.is_none() {
                notice("本次取数结果未确认。");
                return true;
            }
            STATE.with(|state| {
                state.borrow_mut().remote =
                    token.map(|token| (token, data["source"] == "bitbrowser"))
            });
            mapping(data, true);
            notice("已取数，请核对字段和累计口径。");
        }
        6 => {
            let token = data["token"]
                .as_str()
                .filter(|token| thread_id(token))
                .map(str::to_owned);
            if token.is_none() {
                notice("作品指标预览未确认。");
                return true;
            }
            STATE.with(|state| state.borrow_mut().remote_preview = token);
            preview(data, true);
            notice("");
        }
        7 => {
            invalidate_research_feedback_remote(1);
            let imported = data["imported"].as_u64().unwrap_or(0);
            if data["duplicate"] == true {
                notice("这批作品指标已经入库。");
            } else {
                notice(&format!("已保存 {imported} 篇作品的指标。"));
            }
            open_research_feedback();
        }
        8 => {
            notice(if data["enabled"] == true {
                "定时回收已启用。"
            } else {
                "定时回收已暂停。"
            });
            open_research_feedback();
        }
        9 => {
            let imported = data["imported"].as_u64().unwrap_or(0);
            if data["duplicate"] == true {
                notice("本次数据与已有回执相同。");
            } else {
                notice(&format!("回收结束，已保存 {imported} 条反馈。"));
            }
            open_research_feedback();
        }
        _ => (),
    }
    true
}

fn mapping(data: &Value, remote: bool) {
    let mut html = String::new();
    if remote {
        if let Some(coverage) = data["coverage"].as_str() {
            write!(html, "<p>{}</p>", escape(coverage)).unwrap();
        }
        if let Some(samples) = data["sampleRows"].as_array() {
            let sample = escape(&serde_json::to_string_pretty(samples).unwrap_or_default());
            write!(
                html,
                "<details><summary>字段样例</summary><pre>{sample}</pre></details>"
            )
            .unwrap();
        }
    }
    html.push_str("<div class=\"feedback-mapping\">");
    for (key, label) in FIELDS {
        write!(
            html,
            "<label>{label}<select name=\"map-{key}\"><option value=\"\">不使用</option>"
        )
        .unwrap();
        for name in data["columns"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let active = if data["suggestedMapping"][*key] == name {
                " selected"
            } else {
                ""
            };
            let name = escape(name);
            write!(html, "<option value=\"{name}\"{active}>{name}</option>").unwrap();
        }
        html.push_str("</select></label>");
    }
    html.push_str("</div>");
    if remote {
        html.push_str("<label><input name=\"confirmedCumulative\" type=\"checkbox\" required>已核对为作品累计指标</label>");
    }
    html.push_str("<button type=\"submit\">预览导入</button>");
    markup(if remote { REMOTE_MAPPING } else { MAPPING }, &html);
}

fn preview(data: &Value, remote: bool) {
    let rows = data["rows"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let scope = if data["basis"] == "period" {
        "区间"
    } else {
        "累计"
    };
    let mut html = format!("<h3>{scope}数据 · {} 篇作品</h3>", rows.len());
    if data["duplicate"] == true {
        html.push_str("<p>这批数据已经导入。</p>");
        markup(if remote { REMOTE_PREVIEW } else { PREVIEW }, &html);
        return;
    }
    html.push_str("<ul>");
    for row in rows.iter().take(5) {
        let title = escape(row["title"].as_str().unwrap_or("作品"));
        let id = escape(row["platformPostId"].as_str().unwrap_or(""));
        let metrics: Vec<_> = FIELDS
            .iter()
            .filter_map(|(key, label)| {
                let value = &row["metrics"][*key];
                (value["status"] == "available")
                    .then(|| format!("{label} {}", super::metric(value)))
            })
            .collect();
        write!(html, "<li>{title} · {id}<br>{}</li>", metrics.join(" · ")).unwrap();
    }
    let button = if remote {
        "feedback-confirm-remote"
    } else {
        "feedback-confirm-import"
    };
    write!(
        html,
        "</ul><button type=\"button\" id=\"{button}\">确认导入</button>"
    )
    .unwrap();
    markup(if remote { REMOTE_PREVIEW } else { PREVIEW }, &html);
}

fn notice(value: &str) {
    unsafe { set_text(NOTICE, value.as_ptr(), value.len()) };
}
fn signal(value: &str) {
    unsafe { set_text(FINISHED, value.as_ptr(), value.len()) };
}
