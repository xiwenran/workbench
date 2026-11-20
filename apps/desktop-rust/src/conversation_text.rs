use regex::Regex;
use std::sync::LazyLock;

const PROTOCOLS: &[(&str, &str)] = &[
    ("<workbench-lark>", "</workbench-lark>"),
    ("<workbench-lark-context>", "</workbench-lark-context>"),
    ("<workbench-collaboration>", "</workbench-collaboration>"),
];

static USER_CONTEXT_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"本轮任务规则发现（流程约定，非机械权限拦截）：本人输入来源=composerText，SHA-256=[a-f0-9]{64}。",
        r"|Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256=[a-f0-9]{64}。",
        r#"|工作台可选范围建议（只整理，不创建或移交）：本人输入原文="(?:[^"\\]|\\.)*"。根据本人原文语义判断"#,
    ))
    .expect("fixed workbench user context headers")
});

pub(crate) fn visible_user_part(text: &str, part_index: usize) -> Option<&str> {
    let Some(header) = USER_CONTEXT_HEADER.find(text) else {
        return Some(text);
    };
    // The host sends its context after the composer's first text part. Native
    // history may return it as a suffix of that first part instead.
    let authored = text[..header.start()].trim_end();
    if authored.is_empty() {
        return (part_index == 0).then_some(text);
    }
    Some(authored)
}

#[derive(Default)]
pub struct ProtocolFilter {
    pending: String,
    closing: Option<&'static str>,
}

impl ProtocolFilter {
    pub fn push(&mut self, delta: &str) -> String {
        self.pending.push_str(delta);
        let mut visible = String::new();
        loop {
            if let Some(closing) = self.closing {
                if let Some(end) = self.pending.find(closing) {
                    self.pending.drain(..end + closing.len());
                    self.closing = None;
                    continue;
                }
                let keep = partial_suffix(&self.pending, closing);
                self.pending.drain(..self.pending.len() - keep);
                return visible;
            }
            if let Some((start, open, close)) = PROTOCOLS
                .iter()
                .filter_map(|&(open, close)| {
                    self.pending.find(open).map(|start| (start, open, close))
                })
                .min_by_key(|(start, _, _)| *start)
            {
                visible.push_str(&self.pending[..start]);
                self.pending.drain(..start + open.len());
                self.closing = Some(close);
                continue;
            }
            let keep = PROTOCOLS
                .iter()
                .map(|(open, _)| partial_suffix(&self.pending, open))
                .max()
                .unwrap_or(0);
            visible.extend(self.pending.drain(..self.pending.len() - keep));
            return visible;
        }
    }
}

fn partial_suffix(text: &str, marker: &str) -> usize {
    (1..marker.len().min(text.len() + 1))
        .rev()
        .find(|&length| text.as_bytes().ends_with(&marker.as_bytes()[..length]))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_appended_host_context_and_keeps_literal_user_input() {
        let digest = "a".repeat(64);
        for context in [
            format!("Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256={digest}。内部管线"),
            format!("本轮任务规则发现（流程约定，非机械权限拦截）：本人输入来源=composerText，SHA-256={digest}。内部命令"),
            r#"工作台可选范围建议（只整理，不创建或移交）：本人输入原文="他说：\"你好\""。根据本人原文语义判断范围"#.to_owned(),
        ] {
            let joined = format!("正文\n\n{context}");
            assert_eq!(visible_user_part(&joined, 0), Some("正文"));
            assert_eq!(visible_user_part(&context, 2), None);
            assert_eq!(visible_user_part(&context, 0), Some(context.as_str()));
        }
        let question = "能解释一下 Echo 管线只读入口是做什么的吗？";
        assert_eq!(visible_user_part(question, 1), Some(question));
    }

    #[test]
    fn hides_protocol_payload_when_markers_span_chunks() {
        let mut filter = ProtocolFilter::default();
        let input = [
            "正文<workbench-",
            "lark>隐藏内容</work",
            "bench-lark>继续<workbench-collaboration>",
            "隐藏内容",
            "</workbench-collaboration>结束",
        ];
        assert_eq!(input.map(|part| filter.push(part)).concat(), "正文继续结束");
    }
}
