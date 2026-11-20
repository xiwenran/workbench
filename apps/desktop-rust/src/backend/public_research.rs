use super::{formats, parse, Fetch, Page, MAX_BODY};
use crate::backend::research_control::Control;
use kuchikiki::traits::TendrilSink;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::Url;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const XHS: &[&str] = &[
    "www.xiaohongshu.com",
    "xiaohongshu.com",
    "mall.xiaohongshu.com",
    "xhslink.cn",
    "xhslink.com",
];
const DOUYIN: &[&str] = &["www.douyin.com", "www.iesdouyin.com", "v.douyin.com"];
#[path = "public_research_product.rs"]
mod product;

pub(super) fn platform_hosts(url: &Url) -> Result<&'static [&'static str], String> {
    let host = url.host_str().ok_or("作品链接缺少域名")?;
    if XHS.contains(&host) {
        return Ok(XHS);
    }
    if DOUYIN.contains(&host) {
        return Ok(DOUYIN);
    }
    let host = host.trim_end_matches('.');
    if [
        "xiaohongshu.com",
        "xhslink.cn",
        "xhslink.com",
        "douyin.com",
        "iesdouyin.com",
    ]
    .into_iter()
    .any(|domain| {
        host == domain
            || host
                .strip_suffix(domain)
                .is_some_and(|subdomain| subdomain.ends_with('.'))
    }) {
        return Err("请使用已支持平台的官方作品分享链接".into());
    }
    Ok(&[])
}

pub(in crate::backend) fn share_url(input: &str) -> Result<Url, String> {
    let begin = [input.find("https://"), input.find("http://")]
        .into_iter()
        .flatten()
        .min()
        .ok_or("请粘贴公开网页链接或作品分享文字")?;
    let token = input[begin..]
        .split(|ch: char| ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '「' | '」'))
        .next()
        .unwrap_or_default()
        .trim_end_matches(['。', '，', '！', '？', '；', '、', '）', ')']);
    parse(token)
}

pub(in crate::backend) struct WorkMedia {
    pub platform: &'static str,
    pub id: String,
    pub video: bool,
    pub urls: Vec<String>,
}

pub(in crate::backend) fn batch_urls(input: &str) -> Result<Vec<Url>, String> {
    let links = share_urls(input)?;
    if links.iter().any(|url| {
        url.scheme() != "https"
            || url.port_or_known_default() != Some(443)
            || !url.host_str().is_some_and(|host| {
                (XHS.contains(&host) && host != "mall.xiaohongshu.com") || DOUYIN.contains(&host)
                    || youtube_id(url).is_some()
            })
    }) {
        return Err("请输入小红书、抖音或 YouTube 的 HTTPS 作品分享链接".into());
    }
    Ok(links)
}

pub(in crate::backend) fn youtube_id(url: &Url) -> Option<String> {
    (url.scheme() == "https" && url.port_or_known_default() == Some(443))
        .then(|| formats::video_id(url).ok()).flatten()
}

pub(in crate::backend) fn share_urls(input: &str) -> Result<Vec<Url>, String> {
    let mut remaining = input;
    let mut links = Vec::new();
    while let Some(begin) = [remaining.find("https://"), remaining.find("http://")]
        .into_iter()
        .flatten()
        .min()
    {
        remaining = &remaining[begin..];
        let end = remaining
            .find(|ch: char| ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '「' | '」'))
            .unwrap_or(remaining.len());
        links.push(share_url(&remaining[..end])?);
        if links.len() > 10 {
            return Err("每批请提供 1 至 10 条作品分享链接".into());
        }
        remaining = &remaining[end..];
    }
    if links.is_empty() {
        return Err("每批请提供 1 至 10 条作品分享链接".into());
    }
    Ok(links)
}

pub(in crate::backend) fn collect(
    start: &Url,
    control: Arc<Control>,
) -> Result<(Value, String), String> {
    observe(start, false, control).map(|(item, body, _)| (item, body))
}

pub(in crate::backend) fn collect_media(
    start: &Url,
    control: Arc<Control>,
) -> Result<(Value, String, WorkMedia), String> {
    let (item, body, media) = observe(start, true, control)?;
    Ok((item, body, media.ok_or("链接未返回可下载的作品")?))
}

fn observe(
    start: &Url,
    with_media: bool,
    control: Arc<Control>,
) -> Result<(Value, String, Option<WorkMedia>), String> {
    let mut fetch = Fetch::controlled(control);
    if let Some(id) = product::target(start)? {
        return if with_media {
            Err("请使用单条采集读取商品资料".into())
        } else {
            product::collect(&mut fetch, &id).map(|(item, body)| (item, body, None))
        };
    }
    let hosts = platform_hosts(start)?;
    let mut page = fetch.get_with(start, hosts, None, true)?;
    if let Some(id) = product::target(&page.url)? {
        return if with_media {
            Err("请使用单条采集读取商品资料".into())
        } else {
            product::collect(&mut fetch, &id).map(|(item, body)| (item, body, None))
        };
    }
    let hosts = platform_hosts(&page.url)?;
    let mut media = None;
    let (kind, source, status, item, warning) = if hosts == XHS {
        let item = xhs_note(&page, with_media.then_some(&mut media))?;
        if let Some(original) = xhs_id(start) {
            if xhs_id(&page.url) != Some(original) {
                return Err("小红书跳转后的作品与原链接不一致".into());
            }
        }
        (
            "note",
            "xhs-original-share",
            "partial",
            item,
            "保存分享页返回的正文、互动和评论样本。图片文字、视频转写及完整评论覆盖尚未取得。",
        )
    } else if hosts == DOUYIN {
        let (kind, id) = douyin_id(&page.url).ok_or("请提供抖音视频或图文的作品分享链接")?;
        let expected = id.to_owned();
        if douyin_id(start).is_some_and(|(_, original)| original != expected) {
            return Err("抖音跳转后的作品与原链接不一致".into());
        }
        if page.url.host_str() != Some("www.iesdouyin.com")
            || !page.url.path().starts_with("/share/")
        {
            let leaf = if kind == "note" { "note" } else { "video" };
            let target = parse(&format!(
                "https://www.iesdouyin.com/share/{leaf}/{expected}/"
            ))?;
            page = fetch.get_with(&target, DOUYIN, None, true)?;
        }
        let item = douyin_note(&page, &expected, with_media.then_some(&mut media))?;
        (
            "note",
            "douyin-original-share",
            "partial",
            item,
            "保存分享页公开返回的正文和互动。评论翻页、媒体下载和视频转写尚未取得。",
        )
    } else {
        if page.url.host_str().is_some_and(|host| {
            ["x.com", "twitter.com"].into_iter().any(|domain| {
                host == domain
                    || host
                        .strip_suffix(domain)
                        .is_some_and(|subdomain| subdomain.ends_with('.'))
            })
        }) {
            return Err("此社交页面需要专用解析器".into());
        }
        let mime = page
            .content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim();
        if !mime.eq_ignore_ascii_case("text/html")
            && !mime.eq_ignore_ascii_case("application/xhtml+xml")
        {
            return Err("网页未返回可读取的 HTML 正文".into());
        }
        let body = formats::html_body(&page.body, &page.url)?;
        let (title, text) = body
            .strip_prefix("# ")
            .and_then(|body| body.split_once("\n\n"))
            .unwrap_or(("", &body));
        if text.trim().is_empty()
            || matches!(
                text.trim().to_ascii_lowercase().as_str(),
                "log in"
                    | "sign in"
                    | "登录"
                    | "请登录"
                    | "验证码"
                    | "access denied"
                    | "just a moment"
            )
        {
            return Err("网页未返回可读取正文".into());
        }
        (
            "webpage",
            "public-html",
            "ok",
            json!({"title":nonempty(title,"采集内容"),"text":text,
            "url":display_url(&page.url),"imageCount":0,"comments":[]}),
            "仅保存网页可读取的文本。",
        )
    };
    if item["text"]
        .as_str()
        .is_some_and(|text| text.len() > MAX_BODY)
    {
        return Err("作品正文超过可保存范围".into());
    }
    let target = display_url(&page.url);
    Ok((
        json!({"kind":kind,"source":source,"status":status,"target":target,"warnings":[warning],"item":item}),
        page.body,
        media,
    ))
}

pub(in crate::backend) fn display_url(url: &Url) -> String {
    if let Some(id) = youtube_id(url) {
        return format!("https://www.youtube.com/watch?v={id}");
    }
    let mut url = url.clone();
    url.set_query(None);
    url.set_fragment(None);
    url.into()
}

pub(in crate::backend) fn legacy_link_matches(original: &Url, recorded: &Value) -> bool {
    let Some(recorded) = recorded.as_str().and_then(|value| parse(value).ok()) else {
        return false;
    };
    *original == recorded
        || product::target(original)
            .ok()
            .flatten()
            .zip(product::target(&recorded).ok().flatten())
            .is_some_and(|(a, b)| a == b)
        || xhs_id(original)
            .zip(xhs_id(&recorded))
            .is_some_and(|(a, b)| a == b)
        || douyin_id(original)
            .zip(douyin_id(&recorded))
            .is_some_and(|((_, a), (_, b))| a == b)
        || youtube_id(original)
            .zip(youtube_id(&recorded))
            .is_some_and(|(a, b)| a == b)
}

fn nonempty<'a>(text: &'a str, fallback: &'a str) -> &'a str {
    if text.trim().is_empty() {
        fallback
    } else {
        text
    }
}

fn script_state(page: &str, variable: &str) -> Result<Value, String> {
    let document = kuchikiki::parse_html().one(page).document_node;
    let script = document
        .select("script")
        .map_err(|_| "作品页面结构无法读取")?
        .map(|node| node.text_contents())
        .find(|line| {
            line.trim_start()
                .strip_prefix(variable)
                .is_some_and(|rest| rest.trim_start().starts_with('='))
        })
        .ok_or("作品页面没有公开正文数据")?;
    let (_, raw) = script.split_once('=').ok_or("作品页面数据不完整")?;
    let raw = raw.trim().trim_end_matches(';').trim_end();
    serde_json::from_str(raw)
        .or_else(|error| {
            if raw.contains("undefined") {
                serde_json::from_str(&normalize_undefined(raw))
            } else {
                Err(error)
            }
        })
        .map_err(|_| "作品页面数据格式无法读取".into())
}

fn normalize_undefined(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut normalized = Vec::with_capacity(bytes.len());
    let mut quoted = false;
    let mut escaped = false;
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        if quoted {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                quoted = false;
            }
        } else if byte == b'"' {
            quoted = true;
        } else if bytes[i..].starts_with(b"undefined")
            && i.checked_sub(1).is_none_or(|before| {
                matches!(
                    bytes[before],
                    b':' | b'[' | b',' | b' ' | b'\t' | b'\r' | b'\n'
                )
            })
            && bytes.get(i + 9).is_none_or(|after| {
                matches!(after, b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n')
            })
        {
            normalized.extend_from_slice(b"null");
            i += 9;
            continue;
        }
        normalized.push(byte);
        i += 1;
    }
    String::from_utf8(normalized).expect("replaced ASCII JSON identifiers")
}

fn xhs_id(url: &Url) -> Option<&str> {
    if !matches!(
        url.host_str(),
        Some("www.xiaohongshu.com" | "xiaohongshu.com")
    ) {
        return None;
    }
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    path.strip_prefix("/explore/")
        .or_else(|| path.strip_prefix("/discovery/item/"))
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        })
}

fn sample_comment(value: &Value, note: &str, top: bool) -> Result<Value, String> {
    let id = value["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("来源评论结构变化")?;
    let text = value["content"].as_str().ok_or("来源评论缺少正文")?;
    if value["noteId"].as_str().is_some_and(|id| id != note) {
        return Err("来源评论与作品不属于同一对象".into());
    }
    let mut result = json!({"id":id,"text":text.chars().take(8000).collect::<String>(),
        "author":value["user"]["nickname"], "time":time_label(&value["time"], true)});
    if top {
        if let Some(rows) = value["subComments"].as_array() {
            result["replies"] = json!(rows
                .iter()
                .take(100)
                .map(|row| sample_comment(row, note, false))
                .collect::<Result<Vec<_>, _>>()?);
        }
    }
    Ok(result)
}

fn xhs_note(page: &Page, media: Option<&mut Option<WorkMedia>>) -> Result<Value, String> {
    let id = xhs_id(&page.url).ok_or("请提供小红书笔记的作品分享链接")?;
    let state = script_state(&page.body, "window.__INITIAL_STATE__")?;
    let data = &state["noteData"]["data"];
    let note = &data["noteData"];
    if note["noteId"] != id {
        return Err("小红书返回的笔记与请求不一致".into());
    }
    let text = note["desc"].as_str().ok_or("小红书笔记正文未取得")?;
    let comments = data["commentData"]["comments"]
        .as_array()
        .into_iter()
        .flatten()
        .take(100)
        .map(|row| sample_comment(row, id, true))
        .collect::<Result<Vec<_>, _>>()?;
    let metrics = &note["interactInfo"];
    if let Some(media) = media {
        let video = note["type"] == "video";
        let urls = if video {
            let streams = note["video"]["media"]["stream"]
                .as_object()
                .into_iter()
                .flat_map(|streams| streams.values())
                .filter_map(Value::as_array)
                .flatten()
                .filter(|stream| stream["masterUrl"].is_string());
            streams
                .min_by_key(|stream| stream["videoCodec"] != "h264")
                .and_then(|stream| stream["masterUrl"].as_str())
                .into_iter()
                .map(str::to_owned)
                .collect()
        } else {
            image_urls(&note["imageList"], |image| {
                image["url"]
                    .as_str()
                    .or_else(|| image["urlDefault"].as_str())
            })?
        };
        *media = Some(WorkMedia {
            platform: "xhs",
            id: id.into(),
            video,
            urls,
        });
    }
    Ok(
        json!({"title":nonempty(note["title"].as_str().unwrap_or(""),"小红书作品"),
        "text":text,"url":display_url(&page.url),"author":note["user"]["nickName"],
        "imageCount":note["imageList"].as_array().map_or(0,Vec::len),"likesRaw":metrics["likedCount"],
        "savesRaw":metrics["collectedCount"],"commentsRaw":metrics["commentCount"],
        "publishedLabel":time_label(&note["time"],true),"comments":comments}),
    )
}

fn douyin_id(url: &Url) -> Option<(&str, &str)> {
    if !matches!(url.host_str(), Some("www.douyin.com" | "www.iesdouyin.com")) {
        return None;
    }
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    let path = path
        .strip_prefix("/share/")
        .or_else(|| path.strip_prefix('/'))?;
    let (kind, id) = path.split_once('/')?;
    (matches!(kind, "video" | "note" | "slides")
        && (10..=25).contains(&id.len())
        && id.bytes().all(|c| c.is_ascii_digit()))
    .then_some((kind, id))
}

fn douyin_note(
    page: &Page,
    expected: &str,
    media: Option<&mut Option<WorkMedia>>,
) -> Result<Value, String> {
    if !douyin_id(&page.url).is_some_and(|(_, id)| id == expected) {
        return Err("抖音续读后的作品与原链接不一致".into());
    }
    let state = script_state(&page.body, "window._ROUTER_DATA")?;
    let responses =
        ["video_(id)/page", "note_(id)/page"].map(|key| &state["loaderData"][key]["videoInfoRes"]);
    if responses.iter().any(|row| {
        row.get("status_code")
            .is_some_and(|code| code.as_i64() != Some(0))
    }) {
        return Err("抖音作品页面未返回成功状态".into());
    }
    let mut entries = responses
        .into_iter()
        .filter_map(|row| row["item_list"].as_array())
        .flatten();
    let note = entries.next().ok_or("抖音公开分享页没有返回作品正文")?;
    if note["aweme_id"] != expected || entries.next().is_some() {
        return Err("抖音返回的作品与请求不一致".into());
    }
    let text = note["desc"].as_str().ok_or("抖音作品正文未取得")?;
    let title: String = nonempty(text, "抖音作品").chars().take(120).collect();
    let stats = &note["statistics"];
    if let Some(media) = media {
        let images = note["aweme_type"] == 68
            || note["images"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty());
        let urls = if images {
            image_urls(&note["images"], |image| {
                image["url_list"].as_array()?.iter().find_map(Value::as_str)
            })?
        } else {
            note["video"]["play_addr"]["url_list"]
                .as_array()
                .into_iter()
                .flatten()
                .find_map(Value::as_str)
                .into_iter()
                .map(str::to_owned)
                .collect()
        };
        *media = Some(WorkMedia {
            platform: "douyin",
            id: expected.into(),
            video: !images,
            urls,
        });
    }
    Ok(
        json!({"title":title,"text":text,"url":display_url(&page.url),"author":note["author"]["nickname"],
        "imageCount":note["images"].as_array().map_or(0,Vec::len),"likesRaw":stats["digg_count"],
        "savesRaw":stats["collect_count"],"commentsRaw":stats["comment_count"],
        "publishedLabel":time_label(&note["create_time"],false),"comments":[]}),
    )
}

fn image_urls(
    rows: &Value,
    select: impl Fn(&Value) -> Option<&str>,
) -> Result<Vec<String>, String> {
    let rows = rows
        .as_array()
        .filter(|rows| (1..=50).contains(&rows.len()))
        .ok_or("作品图片列表缺失或超过 50 张")?;
    rows.iter()
        .map(|row| {
            select(row)
                .filter(|url| !url.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| "作品图片列表不完整".into())
        })
        .collect()
}

fn time_label(value: &Value, millis: bool) -> Option<String> {
    let number = value.as_i64().filter(|value| *value > 0)?;
    let unix = if millis { number / 1000 } else { number };
    OffsetDateTime::from_unix_timestamp(unix)
        .ok()?
        .format(&Rfc3339)
        .ok()
}

#[cfg(test)]
#[test]
fn research_public_works_check_platform_and_exact_share_identity() {
    let url =
        share_url("分享 https://www.xiaohongshu.com/explore/fixture-id?note=example。").unwrap();
    assert_eq!(platform_hosts(&url).unwrap(), XHS);
    assert!(platform_hosts(&parse("https://sub.douyin.com/video/1000000000").unwrap()).is_err());
    let mut xhs = Page { url, content_type:"text/html".into(), body:
        r#"<script>window.__INITIAL_STATE__={"noteData":{"data":{"noteData":{"noteId":"fixture-id","title":"例子","desc":"正文 undefined","interactInfo":{"likedCount":"3"},"extra":undefined},"commentData":{"comments":[{"id":"one","noteId":"fixture-id","content":"评论"}]}}}};</script>"#.into() };
    let result = xhs_note(&xhs, None).unwrap();
    assert_eq!(result["text"], "正文 undefined");
    assert_eq!(result["likesRaw"], "3");
    assert_eq!(result["comments"][0]["text"], "评论");
    xhs.url = parse("https://www.xiaohongshu.com/explore/unrelated").unwrap();
    assert!(xhs_note(&xhs, None).is_err());
    let douyin = Page { url:parse("https://www.iesdouyin.com/share/video/1000000000/").unwrap(),
        content_type:"text/html".into(), body:r#"<script>window._ROUTER_DATA={"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"1000000000","desc":"作品原文","statistics":{"comment_count":4}}]}}}};</script>"#.into() };
    assert_eq!(
        douyin_note(&douyin, "1000000000", None).unwrap()["commentsRaw"],
        4
    );
    assert!(douyin_note(&douyin, "1000000001", None).is_err());
}
