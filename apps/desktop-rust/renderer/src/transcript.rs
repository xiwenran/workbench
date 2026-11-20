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
        for item in turn["items"].as_array().into_iter().flatten() {
            match item["type"].as_str() {
                Some("userMessage") => {
                    result.push_str("<article class=\"message message--user\">");
                    for content in item["content"].as_array().into_iter().flatten() {
                        match content["type"].as_str() {
                            Some("text") => text(&mut result, &content["text"]),
                            Some("localImage") => {
                                if let Some(path) = content["path"].as_str() {
                                    let loading = if std::mem::take(&mut first_image) {
                                        "eager"
                                    } else {
                                        "lazy"
                                    };
                                    write!(result,"<img class=\"message-image\" src=\"{}\" alt=\"图片附件\" loading=\"{loading}\">",image_url(thread,path,tokens)).expect("string formatting");
                                }
                            }
                            _ => (),
                        }
                    }
                    full_text_button(&mut result, turn, item);
                    result.push_str("</article>");
                }
                Some("agentMessage" | "exitedReviewMode") => {
                    result.push_str("<article class=\"message message--assistant\">");
                    let mut has_text = false;
                    if let Some(content) = item.get("review").unwrap_or(&item["text"]).as_str() {
                        let visible =
                            crate::conversation_text::ProtocolFilter::default().push(content);
                        has_text = !visible.trim().is_empty();
                        super::conversation_markdown::render(&visible, &mut result, linked);
                    }
                    if item["type"] == "agentMessage"
                        && matches!(
                            turn["status"].as_str(),
                            Some("completed" | "interrupted" | "failed" | "cancelled")
                        )
                    {
                        if let (Some(turn), Some(message)) =
                            (turn["id"].as_str(), item["id"].as_str())
                        {
                            if has_text {
                                write!(result, "<button type=\"button\" data-copy-reply data-turn=\"{}\" data-item=\"{}\">复制回复</button>", escape(turn), escape(message)).unwrap();
                            }
                            if linked {
                                write!(result, "<button type=\"button\" data-save-reply data-turn=\"{}\" data-item=\"{}\">保存这段文字</button>", escape(turn), escape(message)).unwrap();
                            }
                        }
                    }
                    full_text_button(&mut result, turn, item);
                    result.push_str("</article>");
                }
                Some("contextCompaction") => {
                    result.push_str("<p class=\"directory-notice\">已压缩会话上下文</p>");
                }
                _ => (),
            }
        }
        visual_results(&mut result, turn);
        if turn["hasExecutionDetails"] == true && !id.is_empty() {
            write!(result, "<button type=\"button\" data-turn-process=\"{}\">执行明细</button>", escape(id)).unwrap();
        }
        result.push_str("</div>");
    }
    result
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
