use super::{escape, get, markup, next_request, post, set, NOTICE};
use serde_json::{json, Value};
use std::{cell::RefCell, fmt::Write};

const BOARD: u32 = 64;
const BUSY: u32 = 65;
const COMMENTS: u32 = 66;
const PLATFORMS: &[(&str, &str)] = &[
    ("douyin", "抖音"),
    ("xiaohongshu", "小红书"),
    ("bilibili", "B 站"),
    ("weibo", "微博"),
];

#[derive(Default)]
struct Topics {
    platform: usize,
    boards: Value,
    pending: Option<(u32, bool)>,
    work: String,
    comments: Vec<Value>,
    cursor: Value,
    continuation_unknown: bool,
    reading: Option<u32>,
}

thread_local! {
    static STATE: RefCell<Topics> = RefCell::new(Topics::default());
}

#[no_mangle]
pub extern "C" fn open_research_topics(refreshing: u32) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending.is_some() {
            return;
        }
        let request = next_request();
        let refresh = refreshing == 1;
        let path = if refresh {
            "/api/research/topics/refresh"
        } else {
            "/api/research/topics"
        };
        state.pending = Some((request, refresh));
        if refresh || state.boards.is_null() {
            set(BUSY, "busy");
        }
        if state.boards.is_null() {
            markup(BOARD, "<p role=\"status\">正在读取热点记录…</p>");
        }
        if refresh {
            set(NOTICE, "");
            unsafe { post(path.as_ptr(), path.len(), b"{}".as_ptr(), 2, request) };
        } else {
            unsafe { get(path.as_ptr(), path.len(), request) };
        }
    });
}

#[no_mangle]
pub extern "C" fn choose_research_topic_platform(index: usize) {
    if index >= PLATFORMS.len() {
        return;
    }
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.platform = index;
        state.work.clear();
        state.comments.clear();
        state.cursor = Value::Null;
        state.reading = None;
        state.continuation_unknown = false;
        markup(COMMENTS, "");
        render_board(&state);
    });
}

#[no_mangle]
pub unsafe extern "C" fn query_research_topic_comments(more: u32, ptr: *mut u8, len: usize) {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(input) = std::str::from_utf8(&bytes) else {
        return;
    };
    let input = input.trim();
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.platform > 1
            || state.reading.is_some()
            || input.is_empty()
            || more == 1 && (state.cursor.is_null() || state.work != input)
        {
            return;
        }
        let mut body = json!({"platform":PLATFORMS[state.platform].0,"input":input});
        if more == 1 {
            body["cursor"] = state.cursor.clone();
        } else {
            state.work = input.to_owned();
            state.comments.clear();
            state.cursor = Value::Null;
            state.continuation_unknown = false;
        }
        let path = "/api/research/topics/comments";
        let serialized = body.to_string();
        let request = next_request();
        state.reading = Some(request);
        render_comments(&state, Some("正在读取评论…"));
        post(
            path.as_ptr(),
            path.len(),
            serialized.as_ptr(),
            serialized.len(),
            request,
        );
    });
}

pub(super) fn receive(request: u32, status: u32, data: Option<&Value>) -> bool {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.pending.is_some_and(|(pending, _)| pending == request) {
            let refresh = state.pending.take().is_some_and(|(_, refresh)| refresh);
            set(BUSY, "idle");
            if let Some(view) = data.filter(|value| status == 200 && value["boards"].is_object()) {
                state.boards = view["boards"].clone();
                if view["refreshing"] == true {
                    set(BUSY, "busy");
                }
                render_board(&state);
            } else {
                let message = error(data, "热点记录未能读取。");
                if refresh || !state.boards.is_null() {
                    set(NOTICE, message);
                } else {
                    markup(BOARD, &format!("<p role=\"alert\">{}</p>", escape(message)));
                }
            }
            true
        } else if state.reading == Some(request) {
            state.reading = None;
            if let Some(page) = data.filter(|page| status == 200 && page["items"].is_array()) {
                if let Some(rows) = page["items"].as_array() {
                    state.comments.extend(rows.iter().cloned());
                }
                state.cursor = page["nextCursor"].clone();
                state.continuation_unknown = page["continuationUnknown"] == true;
                render_comments(
                    &state,
                    Some(if state.comments.is_empty() {
                        "本次没有返回评论。"
                    } else {
                        ""
                    }),
                );
            } else {
                render_comments(&state, Some(error(data, "未取得评论，请稍后重试。")));
            }
            true
        } else {
            false
        }
    })
}

fn error<'a>(data: Option<&'a Value>, default: &'a str) -> &'a str {
    data.and_then(|data| data["error"].as_str())
        .unwrap_or(default)
}

fn render_board(state: &Topics) {
    let (key, platform) = PLATFORMS[state.platform];
    let board = &state.boards[key];
    let mut html = format!("<h2>{platform}榜单</h2>");
    if let Some(time) = board["updatedAt"].as_str() {
        let time = escape(time);
        write!(
            html,
            "<p>上次成功更新 <time data-hot-time datetime=\"{time}\">{time}</time></p>"
        )
        .unwrap();
    }
    if let Some(problem) = board["problem"].as_str() {
        write!(html, "<p role=\"status\">{}</p>", escape(problem)).unwrap();
    }
    let rows = board["items"].as_array().filter(|rows| !rows.is_empty());
    if let Some(rows) = rows {
        html.push_str("<table><thead><tr><th scope=\"col\">排名</th><th scope=\"col\">话题</th><th scope=\"col\">热度</th></tr></thead><tbody>");
        for (index, row) in rows.iter().enumerate() {
            let rank = value(&row["rank"]).unwrap_or_else(|| (index + 1).to_string());
            let title = escape(row["title"].as_str().unwrap_or(""));
            let hot = value(&row["hot"]).unwrap_or_else(|| "—".into());
            let link = row["url"]
                .as_str()
                .map(|url| {
                    format!(
                        "<button type=\"button\" data-topic-copy=\"{}\">复制链接</button>",
                        escape(url)
                    )
                })
                .unwrap_or_default();
            write!(
                html,
                "<tr><td>{rank}</td><td>{title} {link}</td><td>{hot}</td></tr>"
            )
            .unwrap();
        }
        html.push_str("</tbody></table>");
    } else {
        html.push_str(if board["updatedAt"].is_null() {
            "<p>尚未更新榜单。</p>"
        } else {
            "<p>上次更新没有返回榜单条目。</p>"
        });
    }
    markup(BOARD, &html);
}

fn render_comments(state: &Topics, notice: Option<&str>) {
    let mut html = String::new();
    if let Some(notice) = notice.filter(|notice| !notice.is_empty()) {
        write!(html, "<p role=\"status\">{}</p>", escape(notice)).unwrap();
    }
    if !state.comments.is_empty() {
        html.push_str("<ul>");
        for row in &state.comments {
            let author = escape(row["author"].as_str().unwrap_or(""));
            let text = escape(row["text"].as_str().unwrap_or(""));
            let likes = value(&row["likeCount"]);
            let replies = value(&row["replyCount"]);
            write!(html, "<li><strong>{author}</strong><p>{text}</p>").unwrap();
            if let Some(likes) = likes {
                write!(html, "<span>点赞 {likes}</span> ").unwrap();
            }
            if let Some(replies) = replies {
                write!(html, "<span>回复 {replies}</span>").unwrap();
            }
            html.push_str("</li>");
        }
        html.push_str("</ul>");
    }
    if state.continuation_unknown {
        html.push_str("<p>下一页状态待确认。</p>");
    } else if !state.cursor.is_null() && state.reading.is_none() {
        html.push_str("<button type=\"button\" id=\"research-comment-more\">加载更多评论</button>");
    }
    markup(COMMENTS, &html);
}

fn value(input: &Value) -> Option<String> {
    if input.is_number() {
        Some(input.to_string())
    } else {
        input.as_str().map(escape)
    }
}
