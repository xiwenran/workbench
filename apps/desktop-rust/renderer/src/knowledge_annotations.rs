use super::escape;
use serde_json::{json, Value};
use std::fmt::Write;

pub(super) fn list(items: &[Value], error: Option<&str>) -> String {
    if let Some(error) = error {
        return format!("<p role=\"status\">{}</p>", escape(error));
    }
    if items.is_empty() {
        return String::new();
    }
    let mut html = format!(
        "<details class=\"knowledge-annotations\"><summary>荧光笔与批注（{}）</summary><ul>",
        items.len()
    );
    for item in items {
        let id = escape(item["id"].as_str().unwrap_or_default());
        let text = escape(item["text"].as_str().unwrap_or_default());
        let note = escape(item["note"].as_str().unwrap_or_default());
        let color = escape(item["color"].as_str().unwrap_or_default());
        let hidden = if note.is_empty() { " hidden" } else { "" };
        write!(html, "<li data-annotation-entry=\"{id}\" data-annotation-color=\"{color}\"><button type=\"button\" data-find-annotation=\"{id}\">{text}</button><p data-annotation-note{hidden}>{note}</p><button type=\"button\" data-edit-annotation=\"{id}\">编辑批注</button> <button type=\"button\" data-remove-annotation=\"{id}\">移除批注</button>").unwrap();
        html.push_str(
            "<small data-annotation-missing hidden>原文已变，未能定位引用。</small></li>",
        );
    }
    html.push_str("</ul></details>");
    html
}

pub(super) fn ranges(text: &str, source: &str, items: &[Value]) -> Value {
    let mut offset = 0;
    let mut coordinates = Vec::new();
    for (index, character) in text.char_indices() {
        coordinates.push((index, offset));
        offset += character.len_utf16();
    }
    coordinates.push((text.len(), offset));
    let mut marks = Vec::new();
    let mut missing = Vec::new();
    for item in items {
        if let Some((start, end)) = range(text, &coordinates, item, item["sourceSha256"] == source)
        {
            marks.push(json!({"id":item["id"],"start":start,"end":end,
                "color":item["color"],"note":item["note"]}));
        } else {
            missing.push(item["id"].clone());
        }
    }
    json!({"marks":marks,"missing":missing})
}

fn range(
    text: &str,
    coordinates: &[(usize, usize)],
    item: &Value,
    source_unchanged: bool,
) -> Option<(usize, usize)> {
    let needle = item["text"].as_str().filter(|text| !text.is_empty())?;
    let prefix = item["prefix"].as_str()?;
    let suffix = item["suffix"].as_str()?;
    let matches = |start| {
        text.get(start..)
            .and_then(|tail| tail.strip_prefix(needle))
            .is_some_and(|rest| rest.starts_with(suffix) && text[..start].ends_with(prefix))
    };
    let length = needle.encode_utf16().count();
    if source_unchanged {
        let stored = item["start"]
            .as_u64()
            .and_then(|value| usize::try_from(value).ok());
        if let Some(start) = stored
            .filter(|start| start.checked_add(length).map(|end| end as u64) == item["end"].as_u64())
        {
            if let Ok(index) = coordinates.binary_search_by_key(&start, |point| point.1) {
                if matches(coordinates[index].0) {
                    return Some((start, start + length));
                }
            }
        }
    }
    let advance = needle.chars().next()?.len_utf8();
    let mut cursor = 0;
    let mut found = None;
    while let Some(offset) = text.get(cursor..).and_then(|tail| tail.find(needle)) {
        let start = cursor + offset;
        if matches(start) {
            if found.is_some() {
                return None;
            }
            let index = coordinates
                .binary_search_by_key(&start, |point| point.0)
                .ok()?;
            let utf16 = coordinates[index].1;
            found = Some((utf16, utf16 + length));
        }
        cursor = start + advance;
    }
    found
}

#[test]
fn knowledge_annotations_relocate_utf16_quotes_and_leave_ambiguous_marks_unplaced() {
    let note = json!({"id":"a","text":"课","start":2,"end":3,"prefix":"","suffix":"",
        "note":"讲义","color":"yellow","sourceSha256":"original"});
    let duplicate = "🙂课课";
    assert_eq!(
        ranges(duplicate, "original", &[note.clone()])["marks"][0]["start"],
        2
    );
    assert_eq!(
        ranges(duplicate, "updated", &[note.clone()])["missing"],
        json!(["a"])
    );
    let mut context = note;
    context["prefix"] = "🌙".into();
    let relocated = ranges("🙂课🌙课", "updated", &[context]);
    assert_eq!(relocated["marks"][0]["start"], 5);
    assert_eq!(relocated["marks"][0]["end"], 6);
}
