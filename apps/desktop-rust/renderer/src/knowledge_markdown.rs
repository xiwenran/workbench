use super::transcript::{escape, url_value};
use percent_encoding::percent_decode_str;
use pulldown_cmark::{html, Event, Options, Parser, Tag, TagEnd, TextMergeStream};
use std::fmt::Write;

pub(super) fn render(text: &str, path: &str, query: &str) -> (String, String) {
    let mut content = String::new();
    let mut headings = String::new();
    let mut heading = None::<(usize, String)>;
    let mut index = 0;
    let mut link_open = None;
    let mut image_open = None;
    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES;
    let parser = TextMergeStream::new(Parser::new_ext(body(text), options));
    let displayed = parser.map(|event| match event {
        Event::Html(value) | Event::InlineHtml(value) => Event::Text(value),
        Event::Start(Tag::Heading { level, .. }) => {
            index += 1;
            heading = Some((index, String::new()));
            Event::Html(format!("<{level} id=\"knowledge-heading-{index}\">").into())
        }
        Event::End(TagEnd::Heading(level)) => {
            if let Some((number, title)) = heading.take() {
                write!(headings, "<li><button type=\"button\" data-knowledge-heading=\"knowledge-heading-{number}\" title=\"{}\">{}</button></li>",escape(&title),escape(&title)).unwrap();
            }
            Event::Html(format!("</{level}>").into())
        }
        Event::Start(Tag::Link { dest_url, .. }) => {
            let link = link_start(path, dest_url.as_ref(), query);
            link_open = Some(link.is_some());
            Event::InlineHtml(link.unwrap_or_else(|| "<span>".into()).into())
        }
        Event::End(TagEnd::Link) => Event::InlineHtml(if link_open.take() == Some(true) { "</a>" } else { "</span>" }.into()),
        Event::Start(Tag::Image { link_type, dest_url, title, id }) => {
            if let Some(file) = local_reference(path, &dest_url).filter(|file| is_image(file)) {
                image_open = Some(true);
                Event::Start(Tag::Image { link_type, dest_url:asset(query, &file).into(), title, id })
            } else {
                image_open = Some(false);
                Event::InlineHtml("<span class=\"knowledge-image-unavailable\">".into())
            }
        }
        Event::End(TagEnd::Image) if image_open.take() == Some(false) => Event::InlineHtml("</span>".into()),
        Event::Code(ref value) => {
            if let Some((_, label)) = heading.as_mut() { label.push_str(value); }
            event
        }
        Event::Text(ref value) => {
            if let Some((_, label)) = heading.as_mut() { label.push_str(value); }
            if value.contains("[[") && image_open.is_none() && link_open.is_none() {
                Event::InlineHtml(wiki_text(value, path, query).into())
            } else { event }
        }
        other => other,
    });
    html::push_html(&mut content, displayed);
    (content, headings)
}

fn body(text: &str) -> &str {
    let text = text.trim_start_matches('\u{feff}');
    let mut lines = text.split_inclusive('\n');
    let Some(first) = lines.next().filter(|line| line.trim_end() == "---") else { return text; };
    let mut offset = first.len();
    for line in lines {
        offset += line.len();
        if matches!(line.trim_end(), "---" | "...") { return &text[offset..]; }
    }
    text
}

fn asset(query: &str, path: &str) -> String {
    format!("/api/knowledge/asset?{query}&path={}", url_value(path))
}

fn is_image(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, suffix)| matches!(suffix.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif"))
}

fn local_reference(document: &str, link: &str) -> Option<String> {
    let url = percent_decode_str(link.split('#').next()?).decode_utf8().ok()?;
    if url.is_empty() || url.starts_with('/') || url.contains(['\\',':','\0']) { return None; }
    let mut parts: Vec<_> = document.split('/').collect();
    parts.pop()?;
    for name in url.split('/') {
        match name {
            "" | "." => (),
            ".." => { parts.pop()?; }
            other => parts.push(other),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

fn link_start(document: &str, url: &str, query: &str) -> Option<String> {
    if let Some(section) = url.strip_prefix('#') {
        let label = percent_decode_str(section).decode_utf8().ok()?;
        return Some(format!("<a href=\"#\" data-knowledge-section=\"{}\">",escape(&label)));
    }
    if url.starts_with("https://") || url.starts_with("http://") {
        return Some(format!("<a href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">",escape(url)));
    }
    let path = local_reference(document, url)?;
    let extension = path.rsplit_once('.')?.1.to_ascii_lowercase();
    if matches!(extension.as_str(), "pdf" | "docx" | "pptx" | "xlsx" | "txt") {
        let download = format!("/api/knowledge/attachments/download?{query}&path={}", url_value(&path));
        return Some(format!("<a href=\"{}\" download>", escape(&download)));
    }
    if extension != "md" { return None; }
    let heading = url.split_once('#').and_then(|(_, part)| percent_decode_str(part).decode_utf8().ok()).unwrap_or_default();
    Some(format!("<a href=\"#\" data-knowledge-page=\"{}\" data-knowledge-fragment=\"{}\">",escape(&path),escape(&heading)))
}

fn wiki_text(mut value: &str, document: &str, query: &str) -> String {
    let mut html = String::new();
    while let Some(start) = value.find("[[") {
        let Some(end) = value[start + 2..].find("]]").map(|end| start + 2 + end) else { break; };
        let before = &value[..start];
        let image = before.ends_with('!');
        html.push_str(&escape(if image { &before[..before.len()-1] } else { before }));
        let inner = &value[start + 2..end];
        let (target, label) = inner.split_once('|').unwrap_or((inner, inner));
        if image {
            if is_image(target) {
                let url = format!("/api/knowledge/asset?{query}&document={}&wiki={}",url_value(document),url_value(target));
                write!(html, "<img src=\"{}\" alt=\"{}\" loading=\"lazy\">",escape(&url),escape(label)).unwrap();
            } else {
                html.push_str(&escape(label));
            }
        } else {
            let (file, fragment) = target.split_once('#').unwrap_or((target, ""));
            let fragment = percent_decode_str(fragment).decode_utf8_lossy();
            if file.is_empty() {
                write!(html,"<a href=\"#\" data-knowledge-section=\"{}\">{}</a>",escape(&fragment),escape(label)).unwrap();
            } else {
                write!(html,"<a href=\"#\" data-knowledge-wiki=\"{}\" data-knowledge-fragment=\"{}\">{}</a>",escape(file),escape(&fragment),escape(label)).unwrap();
            }
        }
        value = &value[end + 2..];
    }
    html.push_str(&escape(value));
    html
}

#[test]
fn knowledge_links_render_downloads_and_preserve_one_decoded_section() {
    let (html, _) = render("[资料](../课件.pdf) [标题](下一篇.md#%E6%A0%87%E9%A2%98) [[另一篇#%E5%B1%82%25|打开]]",
        "Notes/组/当前.md", "libraryId=book&scope=known");
    assert!(html.contains("/api/knowledge/attachments/download?libraryId=book&amp;scope=known&amp;path=Notes%2F"));
    assert!(html.contains(" download>资料"));
    assert!(html.contains("data-knowledge-fragment=\"标题\""));
    assert!(html.contains("data-knowledge-fragment=\"层%\""));
}
