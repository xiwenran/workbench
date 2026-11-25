use serde_json::Value;
use std::collections::HashMap;
use std::fmt::Write;

pub fn escape(content: &str) -> String {
    let mut result = String::with_capacity(content.len());
    for value in content.chars() {
        match value {
            '&' => result.push_str("&amp;"),
            '<' => result.push_str("&lt;"),
            '>' => result.push_str("&gt;"),
            '\'' => result.push_str("&#39;"),
            '"' => result.push_str("&quot;"),
            _ => result.push(value),
        }
    }
    result
}

pub(super) fn url_value(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").expect("string formatting");
        }
    }
    encoded
}

pub fn image_url(thread: &str, path: &str, tokens: Option<&HashMap<String, String>>) -> String {
    if let Some(token) = tokens.and_then(|tokens| tokens.get(path)) {
        format!(
            "/api/conversations/{thread}/file-preview?selected={}",
            url_value(token)
        )
    } else {
        format!(
            "/api/conversations/{thread}/file-preview?path={}",
            url_value(path)
        )
    }
}

pub fn render(thread: &str, turns: &[Value], linked: bool, tokens: Option<&HashMap<String, String>>) -> String {
    let mut result = String::new();
    let mut first_image = true;
    for turn in turns {
        let id = turn["id"].as_str().unwrap_or_default();
        write!(result, "<div data-conversation-turn=\"{}\">", escape(id)).unwrap();
        let items = turn["items"].as_array().map_or(&[][..], Vec::as_slice);
        let mut start = 0;
        for (index, item) in items.iter().enumerate() {
            if item["type"] == "userMessage" {
                render_reply(&mut result, turn, &items[start..index], linked, false);
                render_user(&mut result, thread, turn, item, tokens, &mut first_image);
                start = index + 1;
            }
        }
        render_reply(&mut result, turn, &items[start..], linked, true);
        visual_results(&mut result, turn);
        result.push_str("</div>");
    }
    result
}

fn render_user(output: &mut String, thread: &str, turn: &Value, item: &Value, tokens: Option<&HashMap<String, String>>, first_image: &mut bool) {
    output.push_str("<article class=\"message message--user\">");
    for content in item["content"].as_array().into_iter().flatten() {
        match content["type"].as_str() {
            Some("text") => text(output, &content["text"]),
            Some("localImage") => {
                if let Some(path) = content["path"].as_str() {
                    let loading = if std::mem::take(first_image) { "eager" } else { "lazy" };
                    write!(output, "<img class=\"message-image\" src=\"{}\" alt=\"图片附件\" loading=\"{loading}\">", image_url(thread, path, tokens)).unwrap();
                }
            }
            _ => (),
        }
    }
    full_text_button(output, turn, item);
    output.push_str("</article>");
}

fn render_reply(output: &mut String, turn: &Value, items: &[Value], linked: bool, last_segment: bool) {
    let replies: Vec<_> = items.iter().filter(|item| matches!(item["type"].as_str(), Some("agentMessage" | "exitedReviewMode"))).collect();
    let thinking = items.iter().filter(|item| item["type"] == "reasoning").count();
    let tools = items.iter().filter(|item| !matches!(item["type"].as_str(), None | Some("reasoning" | "agentMessage" | "exitedReviewMode" | "contextCompaction"))).count();
    let details = turn["id"].as_str().filter(|id| last_segment && turn["hasExecutionDetails"] == true && !id.is_empty());
    if !replies.is_empty() || thinking > 0 || tools > 0 || details.is_some() {
        let status = match turn["status"].as_str() {
            Some("failed") => "处理失败",
            Some("cancelled" | "interrupted") => "已停止",
            Some("inProgress") if last_segment => "正在处理",
            _ => "已处理",
        };
        let completion = if status == "已处理" { " class=\"conversation-reply__complete\"" } else { "" };
        write!(output, "<section class=\"conversation-reply\"><header class=\"conversation-reply__status\"><b{completion}>{status}</b>").unwrap();
        let segments = [(thinking, "段思考"), (replies.len(), "段文字"), (tools, "个工具")];
        let summary = segments.into_iter().filter(|(count, _)| *count > 0).map(|(count, name)| format!("{count} {name}")).collect::<Vec<_>>().join(" · ");
        if !summary.is_empty() {
            write!(output, "<span>{summary}</span>").unwrap();
        }
        if let Some(id) = details {
            write!(output, "<button type=\"button\" data-turn-process=\"{}\">执行明细</button>", escape(id)).unwrap();
        }
        output.push_str("</header>");
        if let Some((last, updates)) = replies.split_last() {
            if !updates.is_empty() {
                output.push_str("<details class=\"conversation-reply__updates\"><summary>查看过程更新</summary>");
                for item in updates {
                    render_assistant(output, turn, item, linked);
                }
                output.push_str("</details>");
            }
            render_assistant(output, turn, last, linked);
        }
        output.push_str("</section>");
    }
    if items.iter().any(|item| item["type"] == "contextCompaction") {
        output.push_str("<p class=\"directory-notice\">已压缩会话上下文</p>");
    }
}

fn render_assistant(output: &mut String, turn: &Value, item: &Value, linked: bool) {
    output.push_str("<article class=\"message message--assistant\">");
    if let Some(content) = item.get("review").unwrap_or(&item["text"]).as_str() {
        let visible = crate::conversation_text::ProtocolFilter::default().push(content);
        super::conversation_markdown::render(&visible, output, linked);
        if item["type"] == "agentMessage"
            && matches!(turn["status"].as_str(), Some("completed" | "interrupted" | "failed" | "cancelled"))
        {
            if let (Some(turn), Some(message)) = (turn["id"].as_str(), item["id"].as_str()) {
                if !visible.trim().is_empty() {
                    write!(output, "<button type=\"button\" data-copy-reply data-turn=\"{}\" data-item=\"{}\">复制回复</button>", escape(turn), escape(message)).unwrap();
                }
                if linked {
                    write!(output, "<button type=\"button\" data-save-reply data-turn=\"{}\" data-item=\"{}\">保存这段文字</button>", escape(turn), escape(message)).unwrap();
                }
            }
        }
    }
    full_text_button(output, turn, item);
    output.push_str("</article>");
}

fn full_text_button(output: &mut String, turn: &Value, item: &Value) {
    if item["hasFullText"] != true || !matches!(turn["status"].as_str(), Some("completed" | "interrupted" | "failed" | "cancelled")) {
        return;
    }
    if let (Some(turn), Some(item)) = (turn["id"].as_str(), item["id"].as_str()) {
        write!(output, "<button type=\"button\" data-message-full data-turn=\"{}\" data-item=\"{}\">查看全文</button>", escape(turn), escape(item)).unwrap();
    }
}

fn visual_results(output: &mut String, turn: &Value) {
    if let Some(error) = turn["visualImportError"].as_str() {
        write!(
            output,
            "<p class=\"directory-notice\" role=\"status\">图片保存失败：{}</p>",
            escape(error)
        )
        .unwrap();
    }
    let group = &turn["visualGroup"];
    let (Some(project), Some(id), Some(files)) = (
        group["projectId"].as_str(),
        group["id"].as_str(),
        group["files"].as_array(),
    ) else {
        return;
    };
    if files.is_empty() {
        output.push_str("<p class=\"directory-notice\">已保存的图片文件不可用。</p>");
        return;
    }
    let start = format!(
        "/api/history/file?projectId={}&id={}",
        url_value(project),
        url_value(id)
    );
    output.push_str("<section class=\"message message--assistant turn-visual-result\" aria-label=\"本轮图片成品\">");
    write!(output, "<p>已保存 {} 张图片到创作记录</p>", files.len()).unwrap();
    for item in files {
        let Some(name) = item["name"].as_str() else {
            continue;
        };
        let url = escape(&format!("{start}&name={}", url_value(name)));
        write!(output, "<figure><img class=\"message-image\" src=\"{url}\" alt=\"{}\" loading=\"lazy\"><figcaption><a href=\"{url}&amp;download=1\" download>下载图片</a></figcaption></figure>", escape(name)).unwrap();
    }
    output.push_str("</section>");
}

fn text(output: &mut String, value: &Value) {
    if let Some(text) = value.as_str() {
        write!(output, "<p>{}</p>", escape(text)).expect("string formatting");
    }
}
