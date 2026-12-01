use super::digest;
use pulldown_cmark::{Event, HeadingLevel, Parser, Tag, TagEnd};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

static CHECKBOX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^- \[([ xX])\] (.+?)\s*$").unwrap());
static MARKER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^✅ 已 ingest → \[\[[^\]\r\n]+\]\]$").unwrap());
static FENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^ {0,3}(\x60{3,}|~{3,})(.*)$").unwrap());
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\[([^\]\n]+)\]\]").unwrap());
static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"https?://[^\s<>"\[\]]+"#).unwrap());

pub(super) fn urls(text: &str) -> impl Iterator<Item = &str> {
    URL.find_iter(text).map(|url| {
        url.as_str()
            .trim_end_matches([')', '）', '。', '，', ',', ';', '；'])
    })
}

struct Block {
    number: usize,
    start: usize,
    body: usize,
    title: String,
    checked: bool,
    processed: bool,
}

pub(super) fn inbox(text: &str) -> Result<Value, String> {
    let mut blocks: Vec<Block> = Vec::new();
    let mut offset = 0;
    let mut fence: Option<(u8, usize)> = None;
    let mut total = 0;
    for (number, raw) in text.split_inclusive('\n').enumerate() {
        let start = offset;
        offset += raw.len();
        total = number + 1;
        let line = raw.strip_suffix('\n').unwrap_or(raw).trim_end_matches('\r');
        let line = if number == 0 {
            line.trim_start_matches('\u{feff}')
        } else {
            line
        };
        let marker = FENCE.captures(line);
        if let Some((leader, width)) = fence {
            if let Some(marker) = marker {
                let run = &marker[1];
                if run.as_bytes()[0] == leader && run.len() >= width && marker[2].trim().is_empty()
                {
                    fence = None;
                }
            }
        } else if let Some(marker) = marker {
            fence = Some((marker[1].as_bytes()[0], marker[1].len()));
        } else if let Some(found) = CHECKBOX.captures(line) {
            blocks.push(Block {
                number,
                start,
                body: offset,
                title: found[2].trim().into(),
                checked: &found[1] != " ",
                processed: false,
            });
        } else if line.starts_with("- [") {
            return Err("收件箱顶层勾选行请用 - [x] 标题格式".into());
        } else if MARKER.is_match(line) {
            if let Some(block) = blocks.last_mut() {
                block.processed = true;
            }
        }
    }
    if fence.is_some() {
        return Err("收件箱代码围栏未闭合，条目边界无法确认".into());
    }
    let source_sha = digest(text);
    let entries: Vec<_> = blocks.iter().enumerate().filter(|(_,block)| block.checked && !block.processed)
        .map(|(index,block)| {
            let end = blocks.get(index + 1);
            let byte = end.map_or(text.len(), |block| block.start);
            let body = text[block.body..byte].trim();
            json!({"id":digest(format!("{source_sha}:{}:{byte}",block.start)), "title":block.title,
                "body":body, "startLine":block.number+1, "endLine":end.map_or(total, |block| block.number),
                "sha256":digest(&text[block.start..byte]), "url":urls(body).next()})
        }).collect();
    if entries.is_empty() || entries.len() > 20 {
        return Err("请选择含 1 至 20 条待处理顶层勾选项的收件箱".into());
    }
    Ok(json!(entries))
}

pub(in crate::backend) fn wikilink(path: &str) -> Result<&str, String> {
    let name = path
        .get(..path.len().saturating_sub(3))
        .filter(|_| {
            path.get(path.len().saturating_sub(3)..)
                .is_some_and(|suffix| suffix.eq_ignore_ascii_case(".md"))
        })
        .unwrap_or(path);
    if name.is_empty() || name.contains(['[', ']', '|', '#', '\r', '\n']) {
        return Err("目标路径不能安全写成知识链接".into());
    }
    Ok(name)
}

pub(in crate::backend) fn separator(text: &str) -> &str {
    if text.is_empty() || text.ends_with("\n\n") || text.ends_with("\n\r\n") {
        ""
    } else if text.ends_with('\n') {
        "\n"
    } else {
        "\n\n"
    }
}

pub(in crate::backend) struct Visible {
    text: String,
    headings: Vec<(HeadingLevel, String)>,
}

impl Visible {
    pub(in crate::backend) fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim_start_matches('\u{feff}');
        let mut lines = text.split_inclusive('\n');
        let first = lines.next().unwrap_or_default();
        let body = if first.trim_end_matches(['\r', '\n']) == "---" {
            let mut offset = first.len();
            let mut closed = false;
            for line in lines {
                offset += line.len();
                if matches!(line.trim_end_matches(['\r', '\n']), "---" | "...") {
                    closed = true;
                    break;
                }
            }
            if !closed {
                return Err("导航页文档头未闭合，请手动核对".into());
            }
            &text[offset..]
        } else {
            text
        };
        let mut fence: Option<(u8, usize)> = None;
        for line in body.lines() {
            if let Some(marker) = FENCE.captures(line) {
                let sequence = &marker[1];
                let leader = sequence.as_bytes()[0];
                if let Some((prior, width)) = fence {
                    if leader == prior && sequence.len() >= width && marker[2].trim().is_empty() {
                        fence = None;
                    }
                } else {
                    fence = Some((leader, sequence.len()));
                }
            }
        }
        if fence.is_some() {
            return Err("目标页代码围栏未闭合，请手动核对".into());
        }
        let mut visible = Self {
            text: String::new(),
            headings: Vec::new(),
        };
        let mut heading: Option<(HeadingLevel, String)> = None;
        let mut block = false;
        for event in Parser::new(body) {
            match event {
                Event::Start(Tag::Heading { level, .. }) => heading = Some((level, String::new())),
                Event::End(TagEnd::Heading(_)) => visible.headings.extend(heading.take()),
                Event::Start(Tag::CodeBlock(_)) => block = true,
                Event::End(TagEnd::CodeBlock) => block = false,
                Event::Text(text) if !block => {
                    if let Some((_, title)) = &mut heading {
                        title.push_str(&text);
                    }
                    visible.text.push_str(&text);
                }
                Event::Html(text) | Event::InlineHtml(text)
                    if text.contains("<!--") && !text.contains("-->") =>
                {
                    return Err("目标页 Markdown 注释未闭合，请手动核对".into());
                }
                Event::End(TagEnd::Paragraph)
                | Event::SoftBreak
                | Event::HardBreak
                | Event::Code(_)
                | Event::Html(_)
                | Event::InlineHtml(_) => visible.text.push('\n'),
                _ => (),
            }
        }
        Ok(visible)
    }

    pub(in crate::backend) fn contains_link(&self, path: &str) -> Result<bool, String> {
        let expected = wikilink(path)?;
        Ok(LINK.captures_iter(&self.text).any(|link| {
            let name = link[1].split('|').next().unwrap_or_default();
            wikilink(name).is_ok_and(|name| name == expected)
        }))
    }

    pub(in crate::backend) fn moc_heading(&self) -> Result<&str, String> {
        let mut sections = self
            .headings
            .iter()
            .enumerate()
            .filter(|(_, (level, title))| *level == HeadingLevel::H2 && title.trim() == "延伸阅读");
        let Some((index, _)) = sections.next() else {
            return Ok("## 延伸阅读\n\n");
        };
        if sections.next().is_some()
            || self.headings[index + 1..]
                .iter()
                .any(|(level, _)| matches!(level, HeadingLevel::H1 | HeadingLevel::H2))
        {
            return Err("延伸阅读须为可安全末尾追加的章节".into());
        }
        Ok("")
    }
}

pub(super) fn markers(text: &str, placements: &[(usize, String)]) -> Result<String, String> {
    let mut lines: Vec<String> = text.split_inclusive('\n').map(str::to_owned).collect();
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut sorted = placements.to_vec();
    sorted.sort_by_key(|(line, _)| std::cmp::Reverse(*line));
    for (line, marker) in sorted {
        if line == 0 || line > lines.len() {
            return Err("收件箱条目边界已变化".into());
        }
        let prefix = if lines[line - 1].ends_with('\n') {
            ""
        } else {
            eol
        };
        lines.insert(line, format!("{prefix}{marker}{eol}"));
    }
    Ok(lines.concat())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inbox_ignores_fences_nested_and_processed_items_and_retains_crlf() {
        let text = "\u{feff}- [x] first\r\nhttps://example.com/a。\r\n  - [x] nested\r\n~~~\r\n- [x] code\r\n~~~\r\n- [X] second\r\n✅ 已 ingest → [[旧记录]]\r\n- [ ] third\r\n- [x] fourth";
        let entries = inbox(text).unwrap();
        assert_eq!(entries[0]["title"], "first");
        assert_eq!(entries[0]["url"], "https://example.com/a");
        assert_eq!(entries[1]["title"], "fourth");
        assert_eq!(entries.as_array().unwrap().len(), 2);
        let output = markers(
            text,
            &[
                (6, "✅ 已 ingest → [[新记录]]".into()),
                (10, "✅ 已 ingest → [[末尾]]".into()),
            ],
        )
        .unwrap();
        assert!(output.contains("~~~\r\n✅ 已 ingest → [[新记录]]\r\n- [X] second"));
        assert!(output.ends_with("fourth\r\n✅ 已 ingest → [[末尾]]\r\n"));
    }

    #[test]
    fn moc_validates_only_visible_complete_wikilinks_and_safe_append_sections() {
        let visible = Visible::parse("---\n例子：[[项目/甲]]\n---\n\n\x60[[项目/甲]]\x60\n\n## 延伸阅读\n\n- [[项目/乙|别名]]\n").unwrap();
        assert!(!visible.contains_link("项目/甲.md").unwrap());
        assert!(visible.contains_link("项目/乙.md").unwrap());
        assert_eq!(visible.moc_heading().unwrap(), "");
        assert!(Visible::parse("## 延伸阅读\n## 后续\n")
            .unwrap()
            .moc_heading()
            .is_err());
    }
}
