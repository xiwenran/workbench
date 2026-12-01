use super::{parse, Fetch, MAX_BODY};
use kuchikiki::{traits::TendrilSink, NodeRef};
use serde_json::Value;
use tauri::Url;

const X_HOSTS: &[&str] = &["x.com", "www.x.com", "twitter.com", "www.twitter.com"];
const YOUTUBE_HOSTS: &[&str] = &["www.youtube.com", "youtube.com", "m.youtube.com"];

pub(super) fn webpage(fetch: &mut Fetch, url: &Url) -> Result<String, String> {
    let page = fetch.get_with(url, &[], None, true)?;
    html_body(&page.body, &page.url)
}

fn clean(text: &str) -> String {
    let mut plain = String::new();
    for word in text.split_whitespace() {
        if !plain.is_empty() {
            plain.push(' ');
        }
        plain.push_str(word);
    }
    plain
}

pub(super) fn html_body(html: &str, base: &Url) -> Result<String, String> {
    let document = kuchikiki::parse_html().one(html).document_node;
    let discard = document
        .select(
            "script,style,noscript,template,nav,footer,aside,iframe,[hidden],[aria-hidden=true]",
        )
        .map_err(|_| "网页正文结构无效")?;
    for node in discard.collect::<Vec<_>>() {
        node.as_node().detach();
    }
    let title = document
        .select_first("title")
        .ok()
        .map(|node| clean(&node.text_contents()));
    let body = document
        .select("article,main,[role=main]")
        .ok()
        .and_then(|selected| {
            selected
                .take(32)
                .max_by_key(|node| node.text_contents().split_whitespace().take(2000).count())
        })
        .or_else(|| document.select_first("body").ok())
        .ok_or("网页没有可读取的正文")?;
    let mut text = String::new();
    render(body.as_node(), base, &mut text, 0);
    let body = text.trim();
    if body.is_empty() {
        return Err("网页没有可读取的正文".into());
    }
    if body.starts_with("# ") {
        return Ok(body.to_owned());
    }
    Ok(match title {
        Some(title) if !title.is_empty() => format!("# {title}\n\n{body}"),
        _ => body.to_owned(),
    })
}

pub(super) fn intake_html(html: &str, base: &Url) -> Result<(Option<String>, String), String> {
    let document = kuchikiki::parse_html().one(html).document_node;
    let content = ["article", "main", "#js_content", "body"]
        .iter()
        .find_map(|selector| document.select_first(selector).ok());
    let plain = content
        .as_ref()
        .map(|node| node.text_contents())
        .unwrap_or_default();
    let locked = plain.to_ascii_lowercase();
    if document.select_first("input[type=password]").is_ok()
        || [
            "登录后查看",
            "登录后阅读",
            "请先登录",
            "sign in to continue",
            "sign in to read",
            "log in to continue",
            "log in to read",
        ]
        .iter()
        .any(|phrase| locked.contains(phrase))
    {
        return Err("来源需要登录或验证，请提供可公开访问的正文".into());
    }
    let title = ["title", "h1"].iter().find_map(|selector| {
        document
            .select_first(selector)
            .ok()
            .map(|node| clean(&node.text_contents()))
            .filter(|title| !title.is_empty())
    });
    let mut text = String::new();
    if let Some(content) = content {
        let discard = content.as_node().select("script,style,noscript,template,nav,footer,aside,iframe,header,form,[hidden],[aria-hidden=true]")
            .map_err(|_| "网页正文结构无效")?;
        for node in discard.collect::<Vec<_>>() {
            node.as_node().detach();
        }
        render(content.as_node(), base, &mut text, 0);
    }
    Ok((title, text.trim().to_owned()))
}

fn render(node: &NodeRef, base: &Url, output: &mut String, depth: usize) {
    if depth > 96 || output.len() > MAX_BODY {
        return;
    }
    if let Some(text) = node.as_text() {
        let text = text.borrow();
        let normal = clean(&text);
        if text.starts_with(char::is_whitespace) && !output.ends_with(char::is_whitespace) {
            output.push(' ');
        }
        output.push_str(&normal);
        if text.ends_with(char::is_whitespace) && !output.ends_with(char::is_whitespace) {
            output.push(' ');
        }
        return;
    }
    let Some(element) = node.as_element() else {
        return;
    };
    let tag = element.name.local.as_ref();
    let heading = tag
        .as_bytes()
        .strip_prefix(b"h")
        .filter(|level| level.len() == 1 && matches!(level[0], b'1'..=b'6'))
        .map(|level| (level[0] - b'0') as usize);
    match tag {
        "br" => {
            output.push('\n');
            return;
        }
        "pre" => {
            output.push_str(&format!(
                "\n\n\x60\x60\x60\n{}\n\x60\x60\x60\n\n",
                node.text_contents()
            ));
            return;
        }
        "img" => {
            if let Some(alt) = element.attributes.borrow().get("alt") {
                output.push_str(&clean(alt));
            }
            return;
        }
        "a" => {
            let caption = clean(&node.text_contents());
            if let Some(url) = element
                .attributes
                .borrow()
                .get("href")
                .and_then(|url| base.join(url).ok())
                .filter(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none()
                })
            {
                output.push_str(&format!("[{}](<{}>)", caption.replace(']', "\\]"), url));
            } else {
                output.push_str(&caption);
            }
            return;
        }
        _ => (),
    }
    let paragraph = matches!(
        tag,
        "p" | "div" | "section" | "ul" | "ol" | "blockquote" | "figure"
    );
    if let Some(level) = heading {
        output.push_str(&format!("\n\n{} ", "#".repeat(level)));
    } else if tag == "li" {
        output.push_str("\n- ");
    } else if tag == "blockquote" {
        output.push_str("\n\n> ");
    } else if paragraph {
        output.push_str("\n\n");
    }
    for child in node.children() {
        render(&child, base, output, depth + 1);
    }
    if paragraph || heading.is_some() {
        output.push_str("\n\n");
    }
}

pub(super) fn x_post(fetch: &mut Fetch, url: &Url) -> Result<String, String> {
    let host = url.host_str().unwrap_or("");
    let status = url
        .path_segments()
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    let valid_post = X_HOSTS.contains(&host)
        && status.windows(2).any(|parts| {
            parts[0] == "status"
                && !parts[1].is_empty()
                && parts[1].bytes().all(|byte| byte.is_ascii_digit())
        });
    let short_link = host == "t.co" && !url.path().trim_matches('/').is_empty();
    if !valid_post && !short_link {
        return Err("请输入公开的 X 帖子链接".into());
    }
    let mut endpoint = parse("https://publish.twitter.com/oembed")?;
    endpoint
        .query_pairs_mut()
        .append_pair("url", url.as_str())
        .append_pair("omit_script", "true");
    let response = fetch.get(&endpoint, &["publish.twitter.com"], Some("/oembed"))?;
    x_body(&response.body)
}

fn x_body(response: &str) -> Result<String, String> {
    let data: Value = serde_json::from_str(response).map_err(|_| "X 帖子响应格式无效")?;
    let html = data["html"].as_str().ok_or("该 X 帖子没有可读取的正文")?;
    let document = kuchikiki::parse_html().one(html).document_node;
    let mut paragraphs = Vec::new();
    for node in document
        .select("blockquote p")
        .map_err(|_| "X 帖子结构无效")?
    {
        let text = clean(&node.text_contents());
        if !text.is_empty() {
            paragraphs.push(text);
        }
    }
    if paragraphs.is_empty() {
        return Err("该 X 帖子没有可读取的正文".into());
    }
    let author = clean(data["author_name"].as_str().unwrap_or_default());
    let body = paragraphs.join("\n\n");
    Ok(if author.is_empty() {
        body
    } else {
        format!("> 来自 @{author}\n\n{body}")
    })
}

pub(super) fn youtube(fetch: &mut Fetch, url: &Url) -> Result<String, String> {
    let video = video_id(url)?;
    let mut watch = parse("https://www.youtube.com/watch")?;
    watch.query_pairs_mut().append_pair("v", &video);
    let response = fetch.get(&watch, YOUTUBE_HOSTS, Some("/watch"))?;
    let (title, track) = caption_track(&response.body, &video)?;
    let mut captions = parse(&track)?;
    if captions.scheme() != "https"
        || !captions
            .host_str()
            .is_some_and(|host| YOUTUBE_HOSTS.contains(&host))
        || captions.path() != "/api/timedtext"
    {
        return Err("字幕地址不属于该视频的平台来源".into());
    }
    if !captions.query_pairs().any(|(key, _)| key == "fmt") {
        captions.query_pairs_mut().append_pair("fmt", "json3");
    }
    let response = fetch.get(&captions, YOUTUBE_HOSTS, Some("/api/timedtext"))?;
    let text = timed_text(&response.body)?;
    if text.is_empty() {
        return Err("该视频暂无可读取的公开字幕，可导入已有的字幕文本".into());
    }
    Ok(if title.is_empty() {
        text
    } else {
        format!("# {title}\n\n{text}")
    })
}

pub(super) fn video_id(url: &Url) -> Result<String, String> {
    let host = url.host_str().unwrap_or("");
    let mut path = url.path_segments().into_iter().flatten();
    let first = path.next().unwrap_or_default();
    let id = if host == "youtu.be" {
        Some(first.to_owned())
    } else if YOUTUBE_HOSTS.contains(&host) {
        match first {
            "watch" => url
                .query_pairs()
                .find(|(key, _)| key == "v")
                .map(|(_, id)| id.into_owned()),
            "shorts" | "embed" => path.next().map(str::to_owned),
            _ => None,
        }
    } else {
        None
    };
    id.filter(|id| {
        id.len() == 11
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
    .ok_or_else(|| "请输入有效的 YouTube 视频链接".into())
}

fn caption_track(html: &str, video: &str) -> Result<(String, String), String> {
    let player = html
        .match_indices("ytInitialPlayerResponse")
        .find_map(|(at, part)| {
            let raw = html[at + part.len()..]
                .trim_start()
                .strip_prefix('=')?
                .trim_start();
            serde_json::Deserializer::from_str(raw)
                .into_iter::<Value>()
                .next()?
                .ok()
        })
        .ok_or("该 YouTube 页面没有可读取的视频信息")?;
    if player["videoDetails"]["videoId"] != video {
        return Err("视频页面与所选链接不一致".into());
    }
    let tracks = player["captions"]["playerCaptionsTracklistRenderer"]["captionTracks"]
        .as_array()
        .ok_or("该视频暂无可读取的公开字幕")?;
    let track = tracks
        .iter()
        .filter(|track| track["baseUrl"].is_string())
        .min_by_key(|track| {
            let lang = track["languageCode"].as_str().unwrap_or_default();
            (
                track["kind"] == "asr",
                if lang.starts_with("zh") {
                    0
                } else if lang.starts_with("en") {
                    1
                } else {
                    2
                },
            )
        })
        .ok_or("该视频暂无可读取的公开字幕")?;
    let title = clean(player["videoDetails"]["title"].as_str().unwrap_or_default());
    Ok((
        title,
        track["baseUrl"]
            .as_str()
            .ok_or("字幕地址不可用")?
            .to_owned(),
    ))
}

fn timed_text(body: &str) -> Result<String, String> {
    let raw = body.trim();
    if raw.is_empty() {
        return Ok(String::new());
    }
    let mut lines = if raw.starts_with('{') {
        let data: Value = serde_json::from_str(raw).map_err(|_| "字幕响应格式无效")?;
        data["events"]
            .as_array()
            .ok_or("字幕响应缺少正文")?
            .iter()
            .map(|event| {
                let chunks: String = event["segs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| row["utf8"].as_str())
                    .collect();
                clean(&chunks)
            })
            .collect::<Vec<_>>()
    } else if raw.starts_with("<?xml") || raw.starts_with("<transcript") {
        let document = kuchikiki::parse_html().one(raw).document_node;
        let lines = document.select("text").map_err(|_| "字幕响应格式无效")?;
        lines.map(|line| clean(&line.text_contents())).collect()
    } else {
        return Err("字幕响应格式无效".into());
    };
    lines.retain(|line| !line.is_empty());
    lines.dedup();
    Ok(lines.join("\n"))
}

#[cfg(test)]
#[test]
fn link_import_extracts_article_post_and_caption_documents() {
    let base = parse("https://example.com/docs/read").unwrap();
    let html = "<html><head><title>参考</title></head><body><nav>导航</nav><article><h2>正文</h2><p>案例 <a href=\"/notes\">说明</a></p><script>private</script><p hidden>隐藏段落</p></article></body></html>";
    let article = html_body(html, &base).unwrap();
    assert!(article.contains("# 参考") && article.contains("## 正文"));
    assert!(article.contains("[说明](<https://example.com/notes>)"));
    assert!(!article.contains("导航") && !article.contains("隐藏段落"));
    let post = serde_json::json!({"author_name":"作 者","html":"<blockquote><p>第一段 &amp; 第二段</p>— <a>发布日期</a></blockquote><script>embed</script>"});
    assert_eq!(
        x_body(&post.to_string()).unwrap(),
        "> 来自 @作 者\n\n第一段 & 第二段"
    );
    let video = "abcdefgh123";
    assert_eq!(
        video_id(&parse(&format!("https://youtu.be/{video}")).unwrap()).unwrap(),
        video
    );
    let player = serde_json::json!({
    "videoDetails":{"videoId":video,"title":"公开字幕"},
    "captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[
        {"kind":"asr","languageCode":"zh","baseUrl":"https://www.youtube.com/api/timedtext?id=asr"},
        {"languageCode":"en","baseUrl":"https://www.youtube.com/api/timedtext?id=manual"}
    ]}}});
    let (_, track) = caption_track(
        &format!("<script>var ytInitialPlayerResponse = {player};</script>"),
        video,
    )
    .unwrap();
    assert!(track.ends_with("manual"));
    assert_eq!(timed_text(r#"{"events":[{"segs":[{"utf8":"第一句"}]},{"segs":[{"utf8":"第一句"}]},{"segs":[{"utf8":"第二句"}]}]}"#).unwrap(), "第一句\n第二句");
    assert_eq!(
        timed_text("<transcript><text>字幕 &amp; 正文</text></transcript>").unwrap(),
        "字幕 & 正文"
    );
}
