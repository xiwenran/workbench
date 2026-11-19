use super::{digest, editing_reader, normalize_newlines, page, string, Reader, MAX_TEXT};
use cap_fs_ext::DirExt;
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Value};
use std::{io, path::Path};

const MAX_READER_INDEX: u64 = 64 * 1024 * 1024;
const MAX_READER_STATE: u64 = 16 * 1024 * 1024;

pub(crate) fn load(
    app_data: &Path,
    library: &str,
    scope: &str,
    path: &str,
) -> Result<Value, String> {
    let reader = editing_reader(app_data, library, scope)?;
    let original = page(&reader, path)?;
    let app = open_app(app_data)?;
    let value = current(&app, &reader, path)?.1;
    reader.unchanged(app_data)?;
    Ok(reply(&value, &original.text))
}

pub(crate) fn save(app_data: &Path, input: &Value) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.len() == 6) {
        return Err("草稿参数无效".into());
    }
    let reader = editing_reader(
        app_data,
        string(input, "libraryId")?,
        string(input, "scope")?,
    )?;
    let path = string(input, "path")?;
    let original = page(&reader, path)?;
    let source = digest(original.text.as_bytes());
    if input["expectedSourceSha256"] != source {
        return Err("原文已修改，请重新打开后合并草稿".into());
    }
    let text = input["content"]
        .as_str()
        .filter(|text| text.len() as u64 <= MAX_TEXT)
        .ok_or("草稿超过 1 MiB 或格式无效")?;
    let app = open_app(app_data)?;
    let (revision, previous) = current(&app, &reader, path)?;
    if input.get("expectedVersion") != Some(&token(&previous)) {
        return Err("草稿已更新，请重新打开后合并".into());
    }
    if normalize_newlines(&original.text, text) == original.text {
        if previous.is_null() {
            reader.unchanged(app_data)?;
            return Ok(reply(&previous, &original.text));
        }
        if previous["baseSha256"] != source {
            return Err("草稿没有修改，已保留原草稿".into());
        }
    }
    let verify_source = || -> Result<(), String> {
        reader.unchanged(app_data)?;
        let current = page(&reader, path)?;
        if current.identity != original.identity
            || !super::same_parent(&current.parent_identity, &original.parent_identity)
            || digest(current.text.as_bytes()) != source
        {
            return Err("原文已修改，请重新打开后合并草稿".into());
        }
        Ok(())
    };
    verify_source()?;
    let value = json!({"content":text,"baseSha256":source});
    if previous == value {
        return Ok(reply(&value, &original.text));
    }
    write_revision(
        app_data,
        &app,
        &document_folder(&reader, path),
        revision,
        &value,
        verify_source,
    )?;
    Ok(reply(&value, &original.text))
}

pub(in crate::workspace::knowledge) fn write_revision(
    app_data: &Path,
    app: &Dir,
    folder_name: &str,
    revision: u64,
    value: &Value,
    verify_source: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let parent_path = super::recovery_directory(app_data)?;
    let parent = app
        .open_dir_nofollow("knowledge-edits")
        .map_err(|_| "草稿目录不可读取")?;
    let folder = crate::workspace::history::writes::ensure_dir(&parent, folder_name)
        .map_err(|_| "无法建立本页记录目录")?;
    let folder_path = parent_path.join(folder_name);
    let directory_identity =
        super::directory_identity(&folder).map_err(|_| "草稿目录身份不可读")?;
    let next = revision.checked_add(1).ok_or("草稿版本无效")?;
    let name = format!("{next:020}.json");
    let bytes = serde_json::to_vec(value).map_err(|_| "本页记录无法保存")?;
    if bytes.len() as u64 > MAX_READER_STATE {
        return Err("本页记录过大".into());
    }
    crate::workspace::history::tools::write_scoped_new(
        &folder,
        &folder_path,
        &name,
        &bytes,
        || {
            verify_source().map_err(io::Error::other)?;
            let current = open_app(app_data)
                .map_err(io::Error::other)?
                .open_dir_nofollow("knowledge-edits")?
                .open_dir_nofollow(folder_name)?;
            if !super::same_parent(&directory_identity, &super::directory_identity(&current)?) {
                return Err(io::Error::other("草稿目录已变化"));
            }
            Ok(())
        },
        || Ok(()),
    )
    .map_err(|error| format!("本页记录未能保存：{error}"))
}

pub(in crate::workspace::knowledge) fn open_app(path: &Path) -> Result<Dir, String> {
    if dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return Err("工作台数据目录已变化".into());
    }
    Dir::open_ambient_dir(path, ambient_authority()).map_err(|_| "工作台数据目录不可读".into())
}

fn current(app: &Dir, reader: &Reader, path: &str) -> Result<(u64, Value), String> {
    if let Some((revision, value)) = read_revision(app, &document_folder(reader, path))? {
        return Ok((revision, draft(&value)?));
    }
    Ok((0, draft(&legacy_state(app, reader, path)?["draft"])?))
}

pub(in crate::workspace::knowledge) fn read_revision(
    app: &Dir,
    name: &str,
) -> Result<Option<(u64, Value)>, String> {
    if let Some(parent) = optional_folder(app, "knowledge-edits")? {
        if let Some(folder) = optional_folder(&parent, name)? {
            let mut latest = 0;
            for entry in folder.entries().map_err(|_| "草稿目录不可读")? {
                let entry = entry.map_err(|_| "草稿目录不可读")?;
                let name = entry.file_name();
                if let Some(revision) = name
                    .to_str()
                    .and_then(|name| name.strip_suffix(".json"))
                    .filter(|stem| stem.len() == 20)
                    .and_then(|stem| stem.parse::<u64>().ok())
                {
                    latest = latest.max(revision);
                }
            }
            if latest != 0 {
                let bytes = read_bytes(&folder, &format!("{latest:020}.json"), MAX_READER_STATE)?
                    .ok_or("草稿已变化，请重新打开编辑")?;
                let data =
                    serde_json::from_slice(&bytes).map_err(|_| "草稿记录损坏，原文件已保留")?;
                return Ok(Some((latest, data)));
            }
        }
    }
    Ok(None)
}

fn document_folder(reader: &Reader, path: &str) -> String {
    format!("draft-{}", document_key(reader, path))
}

pub(in crate::workspace::knowledge) fn document_key(reader: &Reader, path: &str) -> String {
    let binding = json!([
        reader.library.id,
        reader.identity.device,
        reader.identity.inode,
        path
    ]);
    digest(binding.to_string().as_bytes())
}

fn optional_folder(parent: &Dir, name: &str) -> Result<Option<Dir>, String> {
    match parent.open_dir_nofollow(name) {
        Ok(dir) => Ok(Some(dir)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("草稿记录目录不可读".into()),
    }
}

fn read_bytes(dir: &Dir, name: &str, limit: u64) -> Result<Option<Vec<u8>>, String> {
    crate::workspace::read_scoped_bytes(dir, name, limit)
        .map_err(|_| "草稿记录不可读，原文件已保留".into())
}

pub(in crate::workspace::knowledge) fn legacy_state(
    app: &Dir,
    reader: &Reader,
    path: &str,
) -> Result<Value, String> {
    let Some(dir) = optional_folder(app, "knowledge-reader")? else {
        return Ok(Value::Null);
    };
    let Some(bytes) = read_bytes(&dir, "index.json", MAX_READER_INDEX)? else {
        return Ok(Value::Null);
    };
    let index: Value =
        serde_json::from_slice(&bytes).map_err(|_| "旧草稿索引损坏，原文件已保留")?;
    if index["version"] != 1 {
        return Err("旧草稿索引版本无效".into());
    }
    let libraries = index["libraries"].as_array().ok_or("旧草稿索引无效")?;
    let documents = index["documents"].as_array().ok_or("旧草稿索引无效")?;
    let identity = (reader.identity.device, reader.identity.inode);
    let mut candidates = libraries.iter().filter(|entry| {
        entry["root"]
            .as_str()
            .is_some_and(|root| Path::new(root) == reader.library.root)
            && (entry["connectionId"] == reader.library.id
                || entry.get("connectionId").is_none() && reader.library.revision == "legacy")
            && entry
                .get("rootIdentity")
                .is_some_and(|root| super::super::decode_identity(root).ok() == Some(identity))
    });
    let Some(library) = candidates.next() else {
        return Ok(Value::Null);
    };
    if candidates.next().is_some() {
        return Err("旧草稿的知识库归属有重复项".into());
    }
    let library_id = library["id"]
        .as_str()
        .filter(|id| crate::conversations::is_thread_id(id))
        .ok_or("旧草稿的知识库编号无效")?;
    let mut candidates = documents
        .iter()
        .filter(|entry| entry["libraryId"] == library_id && entry["path"] == path);
    let Some(document) = candidates.next() else {
        return Ok(Value::Null);
    };
    if candidates.next().is_some() {
        return Err("旧草稿的知识页归属有重复项".into());
    }
    let id = document["id"]
        .as_str()
        .filter(|id| crate::conversations::is_thread_id(id))
        .ok_or("旧草稿的知识页编号无效")?;
    let Some(bytes) = read_bytes(&dir, &format!("{id}.json"), MAX_READER_STATE)? else {
        return Ok(Value::Null);
    };
    let state: Value =
        serde_json::from_slice(&bytes).map_err(|_| "旧草稿记录损坏，原文件已保留")?;
    if state["libraryId"] != library_id || state["documentId"] != id || state["path"] != path {
        return Err("旧草稿归属与知识页不符".into());
    }
    Ok(state)
}

fn draft(value: &Value) -> Result<Value, String> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    let source = value["baseSha256"]
        .as_str()
        .filter(|sha| sha.len() == 64 && sha.bytes().all(|ch| ch.is_ascii_hexdigit()))
        .ok_or("草稿的原文版本无效")?;
    let content = value["content"].as_str().ok_or("草稿正文无效")?;
    Ok(json!({"content":content, "baseSha256":source}))
}

fn token(value: &Value) -> Value {
    if value.is_null() {
        Value::Null
    } else {
        json!(digest(value.to_string().as_bytes()))
    }
}

fn reply(value: &Value, original: &str) -> Value {
    let contents = value["content"]
        .as_str()
        .filter(|contents| normalize_newlines(original, contents) != original);
    let source = digest(original.as_bytes());
    let changed = contents.is_some() && value["baseSha256"] != source;
    json!({"version":token(value),"content":contents,"baseChanged":changed,"sourceSha256":source})
}

#[test]
fn knowledge_draft_restores_legacy_and_persists_edits_without_writing_the_page() {
    use crate::workspace::knowledge::{
        change_connection, register, ConnectionChange, SelectedRoot,
    };
    use std::fs;

    let fixture = tempfile::Builder::new()
        .prefix("workbench-draft-")
        .tempdir()
        .unwrap();
    let folder = dunce::canonicalize(fixture.path()).unwrap();
    let app = folder.join("profile");
    let library_root = folder.join("knowledge");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&library_root).unwrap();
    let path = "讲义.md";
    let original = "# 课堂内容\n";
    fs::write(library_root.join(path), original).unwrap();
    let connections = register(
        &app,
        &SelectedRoot::new(library_root.clone()).unwrap(),
        &[library_root.clone()],
    )
    .unwrap();
    let library = connections["activeId"].as_str().unwrap();
    let scope = connections["libraries"][0]["scope"].as_str().unwrap();
    let reader = editing_reader(&app, library, scope).unwrap();
    let root_id = if cfg!(windows) {
        json!({"win32":[reader.identity.device.to_string(),reader.identity.inode.to_string()]})
    } else {
        json!({"dev":reader.identity.device,"ino":reader.identity.inode})
    };
    let old_library = uuid::Uuid::new_v4().to_string();
    let old_page = uuid::Uuid::new_v4().to_string();
    let old = app.join("knowledge-reader");
    fs::create_dir(&old).unwrap();
    fs::write(
        old.join("index.json"),
        json!({"version":1,"libraries":[{"id":old_library,
        "root":library_root,"connectionId":library,"rootIdentity":root_id}],
        "documents":[{"id":old_page,"libraryId":old_library,"path":path}]})
        .to_string(),
    )
    .unwrap();
    let old_record = old.join(format!("{old_page}.json"));
    let annotation = json!({"id":uuid::Uuid::new_v4(),"text":"课堂","note":"第 1 讲","start":0,"end":2,
        "color":"yellow","prefix":"","suffix":"内容","sourceSha256":digest(original.as_bytes())});
    let old_bytes = json!({"documentId":old_page,"libraryId":old_library,"path":path,
        "revision":1,"archived":true,"readingOffset":321,"annotations":[annotation],
        "draft":{"content":"# 旧版草稿\n","baseSha256":digest(original.as_bytes())}})
    .to_string();
    fs::write(&old_record, &old_bytes).unwrap();
    let restored = load(&app, library, scope, path).unwrap();
    assert_eq!(restored["content"], "# 旧版草稿\n");
    assert_eq!(restored["baseChanged"], false);
    let reading =
        crate::workspace::knowledge::read_with_annotations(&app, library, scope, path).unwrap();
    assert_eq!(reading["annotations"], json!([annotation]));
    assert_eq!(reading["content"], original);
    assert_eq!(reading["reading"]["offset"], 321);
    assert_eq!(reading["reading"]["archived"], true);
    assert_eq!(
        reading["attachmentContext"],
        json!({"documentId":old_page,"libraryId":old_library})
    );
    let mut reading_input = json!({"libraryId":library,"scope":scope,"path":path,
        "expectedVersion":reading["reading"]["version"],"change":{"readingOffset":640}});
    let position = crate::workspace::knowledge::reading::update(&app, &reading_input).unwrap();
    assert_eq!(position["offset"], 640);
    assert_eq!(position["archived"], true);
    assert!(crate::workspace::knowledge::reading::update(&app, &reading_input).is_err());
    reading_input["expectedVersion"] = position["version"].clone();
    reading_input["change"] = json!({"archived":false});
    let reading_saved = crate::workspace::knowledge::reading::update(&app, &reading_input).unwrap();
    assert_eq!(reading_saved["offset"], 640);
    assert_eq!(reading_saved["archived"], false);
    assert_eq!(
        crate::workspace::knowledge::read_with_annotations(&app, library, scope, path).unwrap()
            ["reading"],
        reading_saved
    );
    let mut annotation_input = json!({"libraryId":library,"scope":scope,"path":path,
        "expectedSourceSha256":reading["sha256"],"expectedAnnotationsVersion":reading["annotationsVersion"],
        "change":{"action":"add","color":"blue","note":"新批注",
          "selection":{"text":"内容","start":2,"end":4,"prefix":"课堂","suffix":""}}});
    let updated = crate::workspace::knowledge::notes::update(&app, &annotation_input).unwrap();
    assert_eq!(updated["annotations"][1]["note"], "新批注");
    assert!(
        crate::workspace::knowledge::notes::update(&app, &annotation_input)
            .unwrap_err()
            .contains("批注已更新")
    );
    annotation_input["expectedAnnotationsVersion"] = updated["annotationsVersion"].clone();
    annotation_input["change"] = json!({"action":"edit","id":updated["annotations"][1]["id"],"color":"green","note":"改后的批注"});
    let edited = crate::workspace::knowledge::notes::update(&app, &annotation_input).unwrap();
    assert_eq!(edited["annotations"][1]["text"], "内容");
    assert_eq!(edited["annotations"][1]["color"], "green");
    annotation_input["expectedAnnotationsVersion"] = edited["annotationsVersion"].clone();
    annotation_input["change"] = json!({"action":"remove","id":annotation["id"]});
    let removed = crate::workspace::knowledge::notes::update(&app, &annotation_input).unwrap();
    assert_eq!(removed["annotations"], json!([edited["annotations"][1]]));
    let reopened =
        crate::workspace::knowledge::read_with_annotations(&app, library, scope, path).unwrap();
    assert_eq!(reopened["annotations"], removed["annotations"]);
    let concurrent = "# 外部更新\n";
    let page_path = library_root.join(path);
    fs::write(&page_path, concurrent).unwrap();
    let stale = load(&app, library, scope, path).unwrap();
    assert_eq!(stale["content"], restored["content"]);
    assert_eq!(stale["baseChanged"], true);
    let merged = "# 合并稿\n";
    let input = json!({"libraryId":library,"scope":scope,"path":path,
        "expectedSourceSha256":stale["sourceSha256"],"expectedVersion":stale["version"],"content":merged});
    let mut unchanged = input.clone();
    unchanged["content"] = concurrent.into();
    assert!(save(&app, &unchanged).unwrap_err().contains("保留原草稿"));
    assert_eq!(load(&app, library, scope, path).unwrap(), stale);
    let saved = save(&app, &input).unwrap();
    assert_eq!(saved["content"], merged);
    assert_eq!(load(&app, library, scope, path).unwrap(), saved);
    assert!(save(&app, &input).unwrap_err().contains("草稿已更新"));
    let mut next = input;
    next["expectedVersion"] = saved["version"].clone();
    next["content"] = "# 再编辑\n".into();
    let edited = save(&app, &next).unwrap();
    assert_eq!(edited["content"], "# 再编辑\n");
    next["expectedVersion"] = edited["version"].clone();
    next["content"] = concurrent.into();
    assert!(save(&app, &next).unwrap()["content"].is_null());
    assert!(load(&app, library, scope, path).unwrap()["content"].is_null());
    let previous = app
        .join("knowledge-edits")
        .join(document_folder(&reader, path))
        .join("00000000000000000001.json");
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(previous).unwrap()).unwrap()["content"],
        merged
    );
    assert_eq!(fs::read_to_string(&page_path).unwrap(), concurrent);
    assert_eq!(fs::read_to_string(&old_record).unwrap(), old_bytes);
    fs::write(&old_record, "{damaged old record").unwrap();
    let upgraded =
        crate::workspace::knowledge::read_with_annotations(&app, library, scope, path).unwrap();
    assert_eq!(upgraded["content"], concurrent);
    assert_eq!(upgraded["reading"], reading_saved);
    assert_eq!(upgraded["annotations"], removed["annotations"]);
    assert!(upgraded.get("attachmentContext").is_none());
    assert_eq!(
        fs::read_to_string(old_record).unwrap(),
        "{damaged old record"
    );
    change_connection(&app, library, scope, ConnectionChange::Revoke).unwrap();
    assert!(load(&app, library, scope, path).is_err());
    assert!(crate::workspace::knowledge::notes::update(&app, &annotation_input).is_err());
    assert!(crate::workspace::knowledge::reading::update(&app, &reading_input).is_err());
    assert!(
        crate::workspace::knowledge::read_with_annotations(&app, library, scope, path).is_err()
    );
}
