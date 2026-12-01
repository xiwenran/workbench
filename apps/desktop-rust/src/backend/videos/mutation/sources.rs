use super::*;

const KNOWLEDGE_UNAVAILABLE: Failure = (
    StatusCode::CONFLICT,
    "无法读取所选知识内容，请确认当前知识库或重选摘录",
);
const KNOWLEDGE_CHANGED: Failure = (
    StatusCode::CONFLICT,
    "引用的知识内容已变化，请重新选择后生成",
);

pub(super) fn add(
    backend: &Backend,
    project: &str,
    id: &str,
    input: &Value,
) -> Result<Value, Failure> {
    let version = revision(input["revision"].as_u64())?;
    let url = match input.get("url") {
        None => None,
        Some(raw) => Some(
            tauri::Url::parse(bounded(raw, 8192, false)?)
                .ok()
                .filter(|url| {
                    matches!(url.scheme(), "https" | "http")
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.host_str().is_some()
                })
                .ok_or(BAD_INPUT)?,
        ),
    };
    let mut source =
        json!({"id":Uuid::new_v4().to_string(), "kind":if url.is_some() {"link"} else {"text"}});
    let (title, content) = if let Some(path) = input.get("knowledgePath") {
        let path = bounded(path, 2048, false)?;
        let (content, source_hash, library) = read(backend, input, path)?;
        source["kind"] = json!("knowledge");
        source["knowledgePath"] = json!(path);
        source["knowledgeLibraryId"] = json!(library);
        source["sourceSha256"] = source_hash;
        for field in ["knowledgeSection", "knowledgeExcerpt"] {
            if let Some(value) = input.get(field) {
                source[field] = json!(bounded(value, 30_000, false)?);
            }
        }
        (path.rsplit('/').next().unwrap_or(path).to_owned(), content)
    } else {
        let title = input
            .get("title")
            .map(|raw| bounded(raw, 300, false))
            .transpose()?
            .unwrap_or("参考资料");
        let content = match input.get("text") {
            Some(raw) => bounded(raw, 100_000, url.is_some())?,
            None if url.is_some() => "",
            None => return Err(BAD_INPUT),
        };
        (title.to_owned(), content.to_owned())
    };
    if let Some(url) = url {
        source["url"] = json!(url.as_str());
    }
    source["title"] = json!(title);
    source["sha256"] = json!(digest(content.as_bytes()));
    source["text"] = json!(content.trim());
    insert(backend, project, id, version, source)
}

pub(super) fn insert(
    backend: &Backend,
    project: &str,
    id: &str,
    version: u64,
    source: Value,
) -> Result<Value, Failure> {
    mutate(backend, project, id, version, |saved, _| {
        let sources = saved["sources"].as_array_mut().ok_or(INVALID)?;
        let units = |item: &Value| {
            item["text"]
                .as_str()
                .map_or(0, |text| text.encode_utf16().count())
        };
        if sources.len() >= 50
            || units(&source) + sources.iter().map(units).sum::<usize>() > 300_000
        {
            return Err((StatusCode::BAD_REQUEST, "本条资料量过大，请先选择相关段落"));
        }
        sources.push(source);
        Ok(None)
    })
}

pub(super) fn verify(backend: &Backend, video: &Value) -> Result<(), Failure> {
    for item in video["sources"].as_array().ok_or(INVALID)? {
        if let Some(path) = item["knowledgePath"].as_str() {
            let (content, page_hash, _) = read(backend, item, path)?;
            if item["sourceSha256"] != page_hash || item["sha256"] != digest(content.as_bytes()) {
                return Err(KNOWLEDGE_CHANGED);
            }
        }
    }
    Ok(())
}

fn read(
    backend: &Backend,
    selector: &Value,
    path: &str,
) -> Result<(String, Value, String), Failure> {
    use crate::workspace::knowledge;
    let app = &backend.engine.app_data;
    let registry = knowledge::libraries(app).map_err(|_| KNOWLEDGE_UNAVAILABLE)?;
    let active = registry["activeId"].as_str().ok_or(KNOWLEDGE_UNAVAILABLE)?;
    if selector
        .get("knowledgeLibraryId")
        .is_some_and(|value| value != active)
    {
        return Err(KNOWLEDGE_CHANGED);
    }
    let scope = registry["libraries"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["id"] == active && entry["enabled"] == true)
        .and_then(|entry| entry["scope"].as_str())
        .ok_or(KNOWLEDGE_UNAVAILABLE)?;
    let page = knowledge::read(app, active, scope, path).map_err(|_| KNOWLEDGE_UNAVAILABLE)?;
    let original = page["content"].as_str().ok_or(KNOWLEDGE_UNAVAILABLE)?;
    let selected = if let Some(excerpt) = selector.get("knowledgeExcerpt") {
        let excerpt = bounded(excerpt, 30_000, false)?;
        original
            .contains(excerpt)
            .then_some(excerpt)
            .ok_or(KNOWLEDGE_CHANGED)?
    } else if let Some(section) = selector.get("knowledgeSection") {
        let name = bounded(section, 300, false)?;
        select_section(original, name).ok_or(KNOWLEDGE_UNAVAILABLE)?
    } else {
        select_current(original).ok_or(KNOWLEDGE_UNAVAILABLE)?
    };
    bounded(&json!(selected), 100_000, false)?;
    Ok((
        selected.to_owned(),
        page["sha256"].clone(),
        active.to_owned(),
    ))
}

fn select_section<'a>(body: &'a str, name: &str) -> Option<&'a str> {
    let mut selected = None;
    let mut offset = 0;
    let mut fence: Option<(char, usize)> = None;
    let mut end = body.len();
    for line in body.split_inclusive('\n') {
        let trimmed = line.trim();
        if let Some(marker) = trimmed
            .chars()
            .next()
            .filter(|mark| matches!(mark, '`' | '~'))
        {
            let count = trimmed.chars().take_while(|ch| *ch == marker).count();
            if count >= 3 {
                match fence {
                    None => fence = Some((marker, count)),
                    Some((kind, size))
                        if kind == marker
                            && count >= size
                            && trimmed[count..].trim().is_empty() =>
                    {
                        fence = None
                    }
                    _ => (),
                }
            }
        }
        let depth = line.bytes().take_while(|byte| *byte == b'#').count();
        if fence.is_none() && (1..=6).contains(&depth) {
            if let Some(heading) = line[depth..].strip_prefix(' ').map(str::trim) {
                if selected.is_some_and(|(_, level)| depth <= level) && end == body.len() {
                    end = offset;
                }
                if heading == name {
                    if selected.is_some() {
                        return None;
                    }
                    selected = Some((offset, depth));
                }
            }
        }
        offset += line.len();
    }
    let (start, _) = selected?;
    Some(&body[start..end])
}

fn select_current(body: &str) -> Option<&str> {
    let marker = "<!-- sync:start section=\"current\" -->";
    let mut matches = body.match_indices(marker);
    let (start, _) = matches.next()?;
    if matches.next().is_some() || !body[..start].rsplit('\n').next()?.trim().is_empty() {
        return None;
    }
    let (line, following) = body[start + marker.len()..].split_once('\n')?;
    if !line.trim().is_empty() {
        return None;
    }
    let (current, end) = following.split_once("<!-- sync:end -->")?;
    if current.contains("<!-- sync:start")
        || !current.rsplit('\n').next()?.trim().is_empty()
        || !end.split('\n').next()?.trim().is_empty()
    {
        return None;
    }
    Some(current)
}

pub(super) fn bounded(value: &Value, max: usize, allow_empty: bool) -> Result<&str, Failure> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| (allow_empty || !text.is_empty()) && text.encode_utf16().count() <= max)
        .ok_or(BAD_INPUT)
}

pub(super) fn digest(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}
