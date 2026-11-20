use super::transcript::escape;
use percent_encoding::percent_decode_str;
use pulldown_cmark::{html, CodeBlockKind, Event, Options, Parser, Tag, TagEnd};

pub(super) fn render(text: &str, output: &mut String, local_files: bool) {
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let events = Parser::new_ext(text, options);
    let mut links = Vec::new();
    let events = events.map(|event| match event {
        Event::Html(value) | Event::InlineHtml(value) => Event::Text(value),
        Event::SoftBreak => Event::HardBreak,
        Event::Start(Tag::Image { .. }) => Event::InlineHtml("<span>".into()),
        Event::End(TagEnd::Image) => Event::InlineHtml("</span>".into()),
        Event::Start(Tag::Link { dest_url, .. }) => {
            let attribute = if web_link(&dest_url) {
                let url = escape(&dest_url);
                Some(format!("data-conversation-url=\"{url}\" title=\"{url}\""))
            } else if local_files {
                local_path(&dest_url).map(|path| {
                    let path = escape(&path);
                    format!("data-conversation-file=\"{path}\" title=\"{path}\"")
                })
            } else { None };
            links.push(attribute.is_some());
            if let Some(attribute) = attribute {
                Event::InlineHtml(format!("<button type=\"button\" class=\"message-link\" {attribute}>").into())
            } else {
                Event::InlineHtml("<span>".into())
            }
        }
        Event::End(TagEnd::Link) => Event::InlineHtml(if links.pop() == Some(true) { "</button>" } else { "</span>" }.into()),
        Event::Start(Tag::CodeBlock(kind)) => {
            let label = match &kind {
                CodeBlockKind::Fenced(info) => info.split_ascii_whitespace().next().filter(|s| s.len() <= 32).unwrap_or("代码"),
                CodeBlockKind::Indented => "代码",
            };
            Event::Html(format!("<div class=\"message-code\"><div class=\"message-code-tools\"><span>{}</span><button type=\"button\" data-copy-code>复制代码</button></div><pre><code>", escape(label)).into())
        }
        Event::End(TagEnd::CodeBlock) => Event::Html("</code></pre></div>\n".into()),
        other => other,
    });
    output.push_str("<div class=\"message-prose\">");
    html::push_html(output, events);
    output.push_str("</div>");
}

fn local_path(url: &str) -> Option<std::borrow::Cow<'_, str>> {
    let path = percent_decode_str(url).decode_utf8().ok()?;
    let drive =
        matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic());
    let absolute = (path.starts_with('/') && !path.starts_with("//")) || drive;
    (absolute
        && path.encode_utf16().count() <= 8192
        && !path.chars().any(char::is_control)
        && !path.split(['/', '\\']).any(|part| part == ".."))
    .then_some(path)
}

fn web_link(url: &str) -> bool {
    url.len() <= 8192
        && !url.chars().any(|ch| ch.is_control() || ch == '\\')
        && (url
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
            || url
                .get(..7)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://")))
}

#[test]
fn conversation_markdown_displays_structured_text_without_executing_embedded_content() {
    let mut out = String::new();
    render("# 标题\n\n- 项目\n\n|列|\n|---|\n|中文|\n\n```rust\nlet v = \"<x>\";\n```\n\n<script>alert(1)</script>\n\n[外链](https://example.com) [拒绝](javascript:alert%281%29) ![图片](https://example.com/track)", &mut out, true);
    assert!(
        out.contains("<h1>标题</h1>") && out.contains("<li>项目</li>") && out.contains("<table>")
    );
    assert!(out.contains("data-copy-code") && out.contains("&lt;x&gt;"));
    assert!(out.contains("&lt;script&gt;") && !out.contains("<script>"));
    assert!(
        out.contains("data-conversation-url=\"https://example.com\"")
            && !out.contains("javascript:")
            && !out.contains("<img")
    );
}

#[test]
fn local_links_require_a_linked_conversation_and_reject_parent_segments() {
    let text = "[正文](/project/%E7%AC%94%E8%AE%B0.md) [越界](/project/%2e%2e/file.txt) [网络](//server/file)";
    let mut out = String::new();
    render(text, &mut out, false);
    assert!(!out.contains("data-conversation-file"));
    out.clear();
    render(text, &mut out, true);
    assert!(out.contains("data-conversation-file=\"/project/笔记.md\""));
    assert_eq!(out.matches("data-conversation-file").count(), 1);
}
