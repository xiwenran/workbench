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

pub fn render(thread: &str, data: &Value, tokens: Option<&HashMap<String, String>>) -> String {
    let mut result = String::new();
    let mut first_image = true;
    let items = data["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|turn| turn["items"].as_array().into_iter().flatten().map(move |item| (turn, item)));
    for (turn, item) in items {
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
                result.push_str("</article>");
            }
            Some("agentMessage" | "exitedReviewMode") => {
                result.push_str("<article class=\"message message--assistant\">");
                if let Some(content) = item.get("review").unwrap_or(&item["text"]).as_str() {
                    let visible = crate::conversation_text::ProtocolFilter::default().push(content);
                    text(&mut result, &Value::String(visible));
                }
                if data["link"].is_object() && item["type"] == "agentMessage"
                    && matches!(turn["status"].as_str(), Some("completed" | "interrupted" | "failed" | "cancelled"))
                {
                    if let (Some(turn), Some(message)) = (turn["id"].as_str(), item["id"].as_str()) {
                        write!(result, "<button type=\"button\" data-save-reply data-turn=\"{}\" data-item=\"{}\">保存这段文字</button>", escape(turn), escape(message)).unwrap();
                    }
                }
                result.push_str("</article>");
            }
            Some("contextCompaction") => {
                result.push_str("<p class=\"directory-notice\">已压缩会话上下文</p>");
            }
            _ => (),
        }
    }
    result
}

fn text(output: &mut String, value: &Value) {
    if let Some(text) = value.as_str() {
        write!(output, "<p>{}</p>", escape(text)).expect("string formatting");
    }
}
