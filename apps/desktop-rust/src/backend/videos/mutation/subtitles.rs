use super::*;

const BAD_SRT: Failure = (StatusCode::BAD_REQUEST, "请导入有有效时间的 SRT 字幕");
const BAD_TIME: Failure = (StatusCode::BAD_REQUEST, "字幕时间重叠或无效");

pub(super) fn import(
    backend: &Backend,
    project: &str,
    id: &str,
    input: &Value,
) -> Result<Value, Failure> {
    let text = input["srt"]
        .as_str()
        .filter(|text| text.encode_utf16().count() <= 500_000)
        .ok_or(BAD_SRT)?;
    let entries = parse(text)?;
    mutate(
        backend,
        project,
        id,
        revision(input["revision"].as_u64())?,
        move |saved, _| {
            saved["captions"] = Value::Array(entries);
            Ok(None)
        },
    )
}

fn parse(text: &str) -> Result<Vec<Value>, Failure> {
    let mut entries = Vec::new();
    let mut previous_end = 0.0;
    let lines: Vec<_> = text.trim_start_matches('\u{feff}').lines().collect();
    for block in lines
        .split(|line| line.trim().is_empty())
        .filter(|block| !block.is_empty())
    {
        let mut lines = block.iter().copied();
        let first = lines.next().ok_or(BAD_SRT)?;
        let timing = if first.bytes().all(|byte| byte.is_ascii_digit()) {
            lines.next().ok_or(BAD_SRT)?
        } else {
            first
        };
        let mut tokens = timing.split_whitespace();
        let start = tokens.next().and_then(seconds).ok_or(BAD_SRT)?;
        if tokens.next() != Some("-->") {
            return Err(BAD_SRT);
        }
        let end = tokens.next().and_then(seconds).ok_or(BAD_SRT)?;
        if tokens.next().is_some() || start < previous_end || end <= start {
            return Err(BAD_TIME);
        }
        let text = lines.collect::<Vec<_>>().join("\n");
        let text = text.trim();
        if text.is_empty() || text.encode_utf16().count() > 500 || entries.len() >= 10_000 {
            return Err(BAD_SRT);
        }
        previous_end = end;
        entries.push(json!({"start":start,"end":end,"text":text}));
    }
    if entries.is_empty() {
        return Err(BAD_SRT);
    }
    Ok(entries)
}

fn seconds(value: &str) -> Option<f64> {
    let (timestamp, millis) = value.split_once([',', '.'])?;
    let mut parts = timestamp.split(':');
    let hours = digits(parts.next()?, 2, 12)?;
    let minutes = digits(parts.next()?, 2, 2)?;
    let seconds = digits(parts.next()?, 2, 2)?;
    let millis = digits(millis, 3, 3)?;
    (parts.next().is_none() && minutes < 60 && seconds < 60).then_some(
        (hours * 3600 + minutes * 60 + seconds) as f64 + f64::from(millis as u16) / 1000.0,
    )
}

fn digits(text: &str, min: usize, max: usize) -> Option<u64> {
    if (min..=max).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit()) {
        text.parse().ok()
    } else {
        None
    }
}
