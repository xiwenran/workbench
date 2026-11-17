use serde_json::Value;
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

fn url_value(value: &str) -> String {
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

pub fn render(thread: &str, data: &Value) -> String {
    let mut result = String::new();
    let mut first_image = true;
    let items = data["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|turn| turn["items"].as_array().into_iter().flatten());
    for item in items {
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
                                write!(result,"<img class=\"message-image\" src=\"/api/conversations/{thread}/file-preview?path={}\" alt=\"图片附件\" loading=\"{loading}\">",url_value(path)).expect("string formatting");
                            }
                        }
                        _ => (),
                    }
                }
                result.push_str("</article>");
            }
            Some("agentMessage" | "exitedReviewMode") => {
                result.push_str("<article class=\"message message--assistant\">");
                text(&mut result, item.get("review").unwrap_or(&item["text"]));
                result.push_str("</article>");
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
