use super::{drafts, identify, registry, Reader};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use std::path::Path;

const MAX_OFFSET: u64 = 10_000_000;

#[derive(Default, Clone, Copy, PartialEq, Eq)]
struct Reading {
    offset: u64,
    archived: bool,
}

impl Reading {
    fn decode(value: &Value) -> Result<Self, String> {
        let offset = value
            .get("readingOffset")
            .map_or(Some(0), Value::as_u64)
            .filter(|offset| *offset <= MAX_OFFSET)
            .ok_or("阅读位置无效")?;
        let archived = value
            .get("archived")
            .map_or(Some(false), Value::as_bool)
            .ok_or("知识页归档状态无效")?;
        Ok(Self { offset, archived })
    }

    fn version(self, revision: u64) -> String {
        format!("{revision}-{}-{}", u8::from(self.archived), self.offset)
    }

    fn reply(self, revision: u64) -> Value {
        json!({"version":self.version(revision),"offset":self.offset,"archived":self.archived})
    }
}

pub(super) fn load(
    app: &Dir,
    reader: &Reader,
    path: &str,
    legacy: &Result<Value, String>,
) -> Result<Value, String> {
    let (revision, reading) = current(app, reader, path, || {
        Reading::decode(legacy.as_ref().map_err(Clone::clone)?)
    })?;
    Ok(reading.reply(revision))
}

fn folder(reader: &Reader, path: &str) -> String {
    format!("reading-{}", drafts::document_key(reader, path))
}

fn current(
    app: &Dir,
    reader: &Reader,
    path: &str,
    legacy: impl FnOnce() -> Result<Reading, String>,
) -> Result<(u64, Reading), String> {
    if let Some((revision, value)) = drafts::read_revision(app, &folder(reader, path))? {
        if !value.as_object().is_some_and(|fields| fields.len() == 2)
            || value.get("readingOffset").is_none()
            || value.get("archived").is_none()
        {
            return Err("本页阅读记录无效".into());
        }
        return Ok((revision, Reading::decode(&value)?));
    }
    Ok((0, legacy()?))
}

pub(crate) fn update(app_data: &Path, input: &Value) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.len() == 5) {
        return Err("阅读记录参数无效".into());
    }
    let parameter = |name| {
        input[name]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or("阅读记录参数不完整")
    };
    let (id, scope, path) = (
        parameter("libraryId")?,
        parameter("scope")?,
        parameter("path")?,
    );
    if !path.to_ascii_lowercase().ends_with(".md") {
        return Err("请选择 Markdown 知识页".into());
    }
    let active = || -> Result<(), String> {
        if registry(app_data)?.active.as_deref() == Some(id) {
            Ok(())
        } else {
            Err("知识库当前连接已切换，请重新打开正文".into())
        }
    };
    active()?;
    let reader = Reader::open(app_data, id, scope)?;
    let identity = || {
        reader
            .file(path)
            .and_then(|file| identify(&file))
            .map_err(|_| "知识页不可读取")
    };
    let expected_page = identity()?;
    let app = drafts::open_app(app_data)?;
    let read_legacy = || Reading::decode(&drafts::legacy_state(&app, &reader, path)?);
    let (revision, previous) = current(&app, &reader, path, read_legacy)?;
    if input["expectedVersion"] != previous.version(revision) {
        return Err("阅读记录已更新，请重新打开知识页".into());
    }
    let change = input["change"]
        .as_object()
        .filter(|fields| {
            !fields.is_empty()
                && fields
                    .keys()
                    .all(|key| matches!(key.as_str(), "readingOffset" | "archived"))
        })
        .ok_or("阅读操作无效")?;
    let next = Reading {
        offset: change
            .get("readingOffset")
            .map_or(Some(previous.offset), Value::as_u64)
            .filter(|offset| *offset <= MAX_OFFSET)
            .ok_or("阅读位置无效")?,
        archived: change
            .get("archived")
            .map_or(Some(previous.archived), Value::as_bool)
            .ok_or("归档状态无效")?,
    };
    let verify = || -> Result<(), String> {
        active()?;
        reader.unchanged(app_data)?;
        if identity()? != expected_page {
            return Err("知识页已变化，请重新打开".into());
        }
        if revision == 0 && read_legacy()? != previous {
            return Err("旧版阅读记录已更新，请重新打开知识页".into());
        }
        Ok(())
    };
    if next == previous {
        verify()?;
        return Ok(previous.reply(revision));
    }
    let value = json!({"readingOffset":next.offset,"archived":next.archived});
    drafts::write_revision(
        app_data,
        &app,
        &folder(&reader, path),
        revision,
        &value,
        verify,
    )?;
    Ok(next.reply(revision + 1))
}
