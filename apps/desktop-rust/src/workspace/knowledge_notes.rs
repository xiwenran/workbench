use super::{checked_annotations, drafts, identify, read_bounded, registry, Reader, MAX_TEXT};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

struct Notes {
    revision: u64,
    entries: Vec<Value>,
}

impl Notes {
    fn version(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(json!([self.revision, self.entries]).to_string())
        )
    }
}

pub(super) fn load(
    app: &Dir,
    reader: &Reader,
    path: &str,
    legacy: &Result<Value, String>,
) -> Result<(String, Vec<Value>), String> {
    let notes = current(app, reader, path, || {
        legacy_notes(legacy.as_ref().map_err(Clone::clone)?)
    })?;
    Ok((notes.version(), notes.entries))
}

fn current(
    app: &Dir,
    reader: &Reader,
    path: &str,
    legacy: impl FnOnce() -> Result<Notes, String>,
) -> Result<Notes, String> {
    let folder = folder_name(reader, path);
    let (revision, items) = match drafts::read_revision(app, &folder)? {
        Some(value) => value,
        None => return legacy(),
    };
    Ok(Notes {
        revision,
        entries: checked_annotations(&items)?,
    })
}

fn legacy_notes(state: &Value) -> Result<Notes, String> {
    Ok(Notes {
        revision: 0,
        entries: if state.is_null() {
            Vec::new()
        } else {
            checked_annotations(&state["annotations"])?
        },
    })
}

fn folder_name(reader: &Reader, path: &str) -> String {
    format!("annotations-{}", drafts::document_key(reader, path))
}

pub(crate) fn update(app_data: &Path, input: &Value) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.len() == 6) {
        return Err("批注参数无效".into());
    }
    let field = |name| {
        input[name]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or("批注参数不完整")
    };
    let (id, scope, path) = (field("libraryId")?, field("scope")?, field("path")?);
    if !path.to_ascii_lowercase().ends_with(".md") {
        return Err("请选择 Markdown 知识页".into());
    }
    let active = || -> Result<(), String> {
        if registry(app_data)?.active.as_deref() != Some(id) {
            return Err("知识库当前连接已切换，请重新打开正文".into());
        }
        Ok(())
    };
    active()?;
    let reader = Reader::open(app_data, id, scope)?;
    let observe = || -> Result<_, String> {
        let file = reader.file(path).map_err(|_| "原文不可读取")?;
        let identity = identify(&file).map_err(|_| "原文身份不可读取")?;
        let bytes = read_bounded(file, MAX_TEXT).map_err(|error| error.to_string())?;
        Ok((identity, format!("{:x}", Sha256::digest(bytes))))
    };
    let source = observe()?;
    if input["expectedSourceSha256"] != source.1 {
        return Err("原文已修改，请重新打开知识页".into());
    }
    let app = drafts::open_app(app_data)?;
    let read_legacy = || legacy_notes(&drafts::legacy_state(&app, &reader, path)?);
    let mut notes = current(&app, &reader, path, read_legacy)?;
    let expected_version = notes.version();
    if input["expectedAnnotationsVersion"] != expected_version {
        return Err("批注已更新，请重新打开知识页".into());
    }
    apply(&mut notes.entries, &input["change"], &source.1)?;
    let data = json!(notes.entries);
    notes.entries = checked_annotations(&data)?;
    drafts::write_revision(
        app_data,
        &app,
        &folder_name(&reader, path),
        notes.revision,
        &data,
        || {
            active()?;
            reader.unchanged(app_data)?;
            if observe()? != source {
                return Err("原文已修改，请重新打开知识页".into());
            }
            if notes.revision == 0 && read_legacy()?.version() != expected_version {
                return Err("旧版批注已更新，请重新打开知识页".into());
            }
            Ok(())
        },
    )?;
    notes.revision += 1;
    Ok(json!({"annotationsVersion":notes.version(),"annotations":notes.entries}))
}

fn apply(entries: &mut Vec<Value>, change: &Value, source: &str) -> Result<(), String> {
    let fields = change.as_object().ok_or("批注操作无效")?;
    match change["action"].as_str() {
        Some("add") if fields.len() == 4 => {
            let mut note = change["selection"]
                .as_object()
                .filter(|fields| fields.len() == 5)
                .ok_or("请选择原文中的文字")?
                .clone();
            let text = note
                .get("text")
                .and_then(Value::as_str)
                .ok_or("批注引用无效")?;
            let (start, end) = (
                note.get("start").and_then(Value::as_u64),
                note.get("end").and_then(Value::as_u64),
            );
            if !start.zip(end).is_some_and(|(start, end)| {
                end <= 2 * 1024 * 1024
                    && end.checked_sub(start) == Some(text.encode_utf16().count() as u64)
            }) {
                return Err("批注引用位置无效".into());
            }
            note.insert("id".into(), json!(uuid::Uuid::new_v4()));
            note.insert("sourceSha256".into(), source.into());
            note.insert("note".into(), change["note"].clone());
            note.insert("color".into(), change["color"].clone());
            entries.push(Value::Object(note));
        }
        Some("edit" | "remove") => {
            let id = change["id"].as_str().ok_or("批注编号无效")?;
            let index = entries
                .iter()
                .position(|note| note["id"] == id)
                .ok_or("此页没有该批注")?;
            match change["action"].as_str() {
                Some("edit") if fields.len() == 4 => {
                    entries[index]["note"] = change["note"].clone();
                    entries[index]["color"] = change["color"].clone();
                }
                Some("remove") if fields.len() == 2 => {
                    entries.remove(index);
                }
                _ => return Err("批注操作无效".into()),
            }
        }
        _ => return Err("批注操作无效".into()),
    }
    Ok(())
}
