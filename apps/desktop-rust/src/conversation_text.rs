const PROTOCOLS: &[(&str, &str)] = &[
    ("<workbench-lark>", "</workbench-lark>"),
    ("<workbench-lark-context>", "</workbench-lark-context>"),
    ("<workbench-collaboration>", "</workbench-collaboration>"),
];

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
