use super::{
    digest, directory_identity, drafts, read_bounded, registry, relative, same_directory,
    CapturedAttachment, Previews, Reader, Workspace,
};
use crate::{
    file_identity::Identity,
    workspace::{history::tools::write_scoped_private, read_scoped_bytes},
};
use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use serde_json::{json, Value};
use std::{
    fs::File,
    io,
    path::Path,
    time::{Instant, SystemTime},
};

const RECEIPTS: &str = "knowledge-attachments";
const MAX_RECEIPT: u64 = 64 * 1024;
const MAX_LEGACY_RECEIPT: u64 = 16 * 1024;

impl Previews {
    pub(crate) fn confirm(
        &mut self,
        workspace: &Workspace,
        app_data: &Path,
        input: &Value,
    ) -> Result<Value, String> {
        if !input.as_object().is_some_and(|fields| fields.len() == 3) || input["confirmed"] != true
        {
            return Err("请先核对预览并确认添加附件".into());
        }
        let id = preview_id(input)?;
        let (key, pending) = self
            .0
            .iter()
            .find(|(_, preview)| {
                preview.id.to_string() == id
                    && preview.expires > Instant::now()
                    && input["expectedPreviewHash"] == preview.hash
            })
            .ok_or("附件预览已失效或已使用，请先核对结果")?;
        let mut captured = Self::capture(workspace, app_data, &pending.input)?;
        if captured.key != *key {
            return Err("附件、目录或知识页已变化，请重新预览".into());
        }
        let directory = text(&pending.input, "directory")?.to_owned();
        let page = text(&captured.details, "pagePath")?;
        let mut editor = super::super::Editor::default();
        let edit = editor.preview(app_data, &json!({"libraryId":captured.reader.library.id,
            "scope":captured.reader.library.scope,"path":page,"expectedSourceSha256":captured.details["pageSha256"],
            "content":captured.details["content"]}))?;
        if edit["content"] != captured.details["content"]
            || !editor.matches_target(&captured.page_id, &captured.page_parent)
        {
            return Err("正文预览已变化，请重新核对".into());
        }
        let mut record = json!({
            "libraryId":captured.reader.library.id,"scope":captured.reader.library.scope,
            "directory":directory,"destination":directory_identity(&captured.destination).map_err(|_| "附件目录身份不可读取")?,
            "pageBefore":captured.details["pageSha256"],"pageAfter":edit["previewHash"],
            "receipt":{"previewId":id,"status":"partial","targetPath":captured.details["targetPath"],
                "pagePath":page,"sourceSha256":captured.details["sourceSha256"]}
        });
        write_receipt(app_data, id, "prepared", &record)?;
        let key = key.clone();
        self.0.remove(&key);

        let outcome = commit_attachment(
            app_data,
            &mut captured,
            &directory,
            &mut editor,
            &edit,
            &record,
        );
        if let Err(error) = outcome {
            record["receipt"]["error"] = error.into();
        } else {
            record["receipt"]["status"] = "saved".into();
        }
        if let Err(error) = write_receipt(app_data, id, "done", &record) {
            record["receipt"]["warning"] = format!("完成回执待回读：{error}").into();
        }
        Ok(record["receipt"].clone())
    }
}

fn commit_attachment(
    app_data: &Path,
    captured: &mut CapturedAttachment,
    directory: &str,
    editor: &mut super::super::Editor,
    edit: &Value,
    record: &Value,
) -> Result<(), String> {
    let path = text(&record["receipt"], "targetPath")?;
    let name = path.rsplit('/').next().ok_or("附件名称无效")?;
    let reader = &captured.reader;
    let destination = &captured.destination;
    let directory_path = reader.library.root.join(directory);
    let bytes = std::mem::take(&mut captured.bytes);
    let verify = || -> Result<(), String> {
        current_connection(app_data, reader)?;
        let current = reader.directory(directory).map_err(|_| "附件目录已变化")?;
        if !same_directory(destination, &current) {
            return Err("附件目录已变化".into());
        }
        Ok(())
    };
    let copied = write_scoped_private(destination, &directory_path, name, &bytes, || {
        verify().map_err(io::Error::other)
    })
    .map_err(|error| format!("附件复制待核对：{error}"))?;
    drop(bytes);
    let guard = || -> Result<(), String> {
        verify()?;
        if attachment_at(
            destination,
            name,
            &record["receipt"]["sourceSha256"],
            Some(&copied),
        )
        .is_err()
        {
            return Err("已复制附件在正文保存期间发生变化".into());
        }
        Ok(())
    };
    #[cfg(windows)]
    let _attachment_lock = {
        let locked = super::super::edit::pin_attachment(&directory_path.join(name))?;
        if crate::file_identity::identify(&locked.1).ok().as_ref() != Some(&copied) {
            return Err("已复制附件身份已变化，请核对原位置".into());
        }
        locked
    };
    guard()?;
    let page = text(&record["receipt"], "pagePath")?;
    if drafts::load(
        app_data,
        &captured.reader.library.id,
        &captured.reader.library.scope,
        page,
    )?["content"]
        .is_string()
    {
        return Err("知识页出现了编辑草稿，附件已复制，请先处理草稿".into());
    }
    editor.confirm_checked(
        app_data,
        &json!({"previewId":edit["previewId"],
        "expectedPreviewHash":edit["previewHash"],"confirmed":true}),
        &guard,
    )?;
    let actual = observe(app_data, record)?;
    if actual["attachment"] != "verified" || actual["page"] != "linked" {
        return Err("附件或知识页写后结果待核对".into());
    }
    Ok(())
}

pub(crate) fn reconcile(app_data: &Path, input: &Value) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.len() == 1) {
        return Err("附件回执查询参数无效".into());
    }
    let id = preview_id(input)?;
    let app = drafts::open_app(app_data)?;
    let directory = app
        .open_dir_nofollow(RECEIPTS)
        .map_err(|_| "附件回执不可读取")?;
    for stage in ["done", "prepared"] {
        if let Some(bytes) = read_scoped_bytes(&directory, &receipt_name(id, stage), MAX_RECEIPT)
            .map_err(|_| "附件回执不可读取")?
        {
            let record: Value = serde_json::from_slice(&bytes).map_err(|_| "附件回执损坏")?;
            if record["receipt"]["previewId"] != id {
                return Err("附件回执归属不符".into());
            }
            return observe(app_data, &record);
        }
    }
    let legacy = latest_legacy(&directory, id)?;
    observe(app_data, &normalize_legacy(app_data, &legacy)?)
}

fn latest_legacy(directory: &Dir, id: &str) -> Result<Value, String> {
    let prefix = format!("{id}.");
    let mut latest: Option<(u64, Value)> = None;
    for entry in directory.entries().map_err(|_| "旧附件回执目录不可读取")? {
        let entry = entry.map_err(|_| "旧附件回执目录不可读取")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(revision) = name
            .strip_prefix(&prefix)
            .and_then(|name| name.strip_suffix(".json"))
        else {
            continue;
        };
        if !crate::conversations::is_thread_id(revision) {
            continue;
        }
        let bytes = read_scoped_bytes(directory, &name, MAX_LEGACY_RECEIPT)
            .map_err(|_| "旧附件回执不可读取")?
            .ok_or("旧附件回执已变化")?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "旧附件回执损坏")?;
        if value["receipt"]["previewId"] != id {
            return Err("旧附件回执归属不符".into());
        }
        let time = value["recordedAt"].as_u64().ok_or("旧附件回执时间无效")?;
        if let Some((previous, existing)) = &latest {
            let same = [
                "connection",
                "directory",
                "targetIdentity",
                "pageBefore",
                "pageAfter",
            ]
            .iter()
            .all(|&field| value[field] == existing[field])
                && ["pagePath", "targetPath", "sourceSha256"]
                    .iter()
                    .all(|&field| value["receipt"][field] == existing["receipt"][field]);
            if !same {
                return Err("同一编号的旧附件回执归属不一致".into());
            }
            if time < *previous || (time == *previous && existing["receipt"]["status"] == "saved") {
                continue;
            }
        }
        latest = Some((time, value));
    }
    latest
        .map(|(_, value)| value)
        .ok_or_else(|| "附件回执不存在".into())
}

fn normalize_legacy(app_data: &Path, record: &Value) -> Result<Value, String> {
    use super::super::{config_value, decode_identity, parse_registry, Library};
    let current = config_value(app_data)?;
    let registered = parse_registry(&current)?;
    let mut saved = record["connection"]
        .as_object()
        .cloned()
        .ok_or("旧附件回执缺少知识库绑定")?;
    let id = saved
        .get("id")
        .and_then(Value::as_str)
        .ok_or("旧附件回执的知识库编号无效")?
        .to_owned();
    let nonce = saved
        .remove("activationNonce")
        .and_then(|value| value.as_str().map(str::to_owned))
        .ok_or("旧附件回执的授权标记无效")?;
    let stored = current["version"] == 2;
    if !stored {
        if saved.get("authorizationRevision").and_then(Value::as_str) != Some("legacy") {
            return Err("旧附件回执的知识库授权已变化".into());
        }
        saved.remove("authorizationRevision");
        saved.remove("id");
    }
    let binding = Library::parse(&Value::Object(saved), &id, &nonce, stored)?;
    if registered.active.as_deref() != Some(id.as_str())
        || !registered
            .libraries
            .iter()
            .any(|library| library.enabled && library.id == id && library.scope == binding.scope)
    {
        return Err("旧附件回执的知识库授权已变化，请返回原知识页".into());
    }
    let (device, inode) = decode_identity(&record["targetIdentity"])?;
    for value in [
        &record["pageBefore"],
        &record["pageAfter"],
        &record["receipt"]["sourceSha256"],
    ] {
        if !value.as_str().is_some_and(|hash| {
            hash.len() == 64 && hash.bytes().all(|part| part.is_ascii_hexdigit())
        }) {
            return Err("旧附件回执的文件摘要无效".into());
        }
    }
    let receipt = &record["receipt"];
    let mut clean = json!({"previewId":receipt["previewId"],"targetPath":receipt["targetPath"],
        "pagePath":receipt["pagePath"],"sourceSha256":receipt["sourceSha256"]});
    if let Some(error) = receipt["error"].as_str() {
        clean["error"] = error.into();
    }
    Ok(
        json!({"libraryId":id,"scope":binding.scope,"directory":record["directory"],
        "destination":Identity {device,inode,links:1}, "pageBefore":record["pageBefore"],
        "pageAfter":record["pageAfter"],"receipt":clean}),
    )
}

fn observe(app_data: &Path, record: &Value) -> Result<Value, String> {
    let id = text(record, "libraryId")?;
    let scope = text(record, "scope")?;
    let reader = Reader::open(app_data, id, scope)?;
    current_connection(app_data, &reader)?;
    let relative_dir = relative(text(record, "directory")?, true)?;
    let target = relative(text(&record["receipt"], "targetPath")?, false)?;
    let (parent, name) = target.rsplit_once('/').unwrap_or((".", target));
    if parent != relative_dir {
        return Err("附件回执的目录归属不符".into());
    }
    let destination = reader
        .directory(relative_dir)
        .map_err(|_| "附件目录当前不可读取")?;
    let expected: Identity =
        serde_json::from_value(record["destination"].clone()).map_err(|_| "附件目录回执无效")?;
    let actual = directory_identity(&destination).map_err(|_| "附件目录身份不可读取")?;
    if (actual.device, actual.inode) != (expected.device, expected.inode) {
        return Err("附件目录已变化，请核对原位置".into());
    }
    let attachment = attachment_at(&destination, name, &record["receipt"]["sourceSha256"], None);
    let page_path = relative(text(&record["receipt"], "pagePath")?, false)?;
    let source = super::super::read(app_data, id, scope, page_path)?;
    let page = if source["sha256"] == record["pageAfter"] {
        "linked"
    } else if source["sha256"] == record["pageBefore"] {
        "unchanged"
    } else {
        "changed"
    };
    current_connection(app_data, &reader)?;
    let current_destination = reader
        .directory(relative_dir)
        .map_err(|_| "附件目录已变化")?;
    if !same_directory(&destination, &current_destination) {
        return Err("附件目录已变化，请核对原位置".into());
    }
    let attachment = current_attachment_status(attachment, &current_destination, name);
    let mut result = record["receipt"].clone();
    result["attachment"] = attachment.into();
    result["page"] = page.into();
    result["status"] = match (attachment, page) {
        ("verified", "linked") => "saved",
        ("missing", "unchanged") => "not_written",
        _ => "partial",
    }
    .into();
    if result["status"] == "saved" {
        if let Some(fields) = result.as_object_mut() {
            fields.remove("error");
        }
    }
    Ok(result)
}

fn attachment_at(
    directory: &Dir,
    name: &str,
    expected_sha: &Value,
    expected_identity: Option<&Identity>,
) -> Result<AttachmentStamp, &'static str> {
    let file = open_attachment(directory, name)?;
    let stamp = attachment_stamp(&file)?;
    if expected_identity.is_some_and(|identity| *identity != stamp.identity) {
        return Err("changed");
    }
    let bytes = read_bounded(file, 32 * 1024 * 1024).map_err(|_| "changed")?;
    if !expected_sha
        .as_str()
        .is_some_and(|expected| expected == digest(&bytes))
        || attachment_stamp(&open_attachment(directory, name)?)? != stamp
    {
        return Err("changed");
    }
    Ok(stamp)
}

#[derive(PartialEq, Eq)]
struct AttachmentStamp {
    identity: Identity,
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    changed: (i64, i64),
}

fn attachment_stamp(file: &File) -> Result<AttachmentStamp, &'static str> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata().map_err(|_| "changed")?;
    let identity = crate::file_identity::identify(file).map_err(|_| "changed")?;
    if !metadata.is_file() || identity.links != 1 {
        return Err("changed");
    }
    Ok(AttachmentStamp {
        identity,
        size: metadata.len(),
        modified: metadata.modified().map_err(|_| "changed")?,
        #[cfg(unix)]
        changed: (metadata.ctime(), metadata.ctime_nsec()),
    })
}

fn open_attachment(directory: &Dir, name: &str) -> Result<File, &'static str> {
    super::file(directory, name).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            "missing"
        } else {
            "changed"
        }
    })
}

fn current_attachment_status(
    earlier: Result<AttachmentStamp, &'static str>,
    directory: &Dir,
    name: &str,
) -> &'static str {
    match (
        earlier,
        open_attachment(directory, name).and_then(|file| attachment_stamp(&file)),
    ) {
        (Ok(earlier), Ok(current)) if earlier == current => "verified",
        (_, Err(status)) => status,
        _ => "changed",
    }
}

#[test]
fn attachment_recheck_rejects_a_file_replaced_during_page_read() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("notes.pdf");
    let other = temp.path().join("alternate.pdf");
    std::fs::write(&source, b"%PDF-1.7\nold").unwrap();
    std::fs::write(&other, b"%PDF-1.7\nnew").unwrap();
    let dir = Dir::open_ambient_dir(temp.path(), cap_std::ambient_authority()).unwrap();
    let expected = json!(digest(b"%PDF-1.7\nold"));
    let earlier = attachment_at(&dir, "notes.pdf", &expected, None);
    assert!(earlier.is_ok());
    std::fs::rename(&source, temp.path().join("initial.pdf")).unwrap();
    std::fs::rename(other, source).unwrap();
    assert_eq!(
        current_attachment_status(earlier, &dir, "notes.pdf"),
        "changed"
    );
}

fn current_connection(app_data: &Path, reader: &Reader) -> Result<(), String> {
    reader.unchanged(app_data)?;
    if registry(app_data)?.active.as_deref() != Some(reader.library.id.as_str()) {
        return Err("知识库当前连接已切换，请返回原知识页".into());
    }
    Ok(())
}

fn write_receipt(app_data: &Path, id: &str, stage: &str, record: &Value) -> Result<(), String> {
    let app = drafts::open_app(app_data)?;
    let directory = crate::workspace::history::writes::ensure_dir(&app, RECEIPTS)
        .map_err(|_| "附件回执目录不可写")?;
    let path = app_data.join(RECEIPTS);
    let bytes = serde_json::to_vec(record).map_err(|_| "附件回执无法保存")?;
    if bytes.len() as u64 > MAX_RECEIPT {
        return Err("附件回执过长".into());
    }
    write_scoped_private(&directory, &path, &receipt_name(id, stage), &bytes, || {
        let current = drafts::open_app(app_data)
            .map_err(io::Error::other)?
            .open_dir_nofollow(RECEIPTS)?;
        if !same_directory(&current, &directory) {
            return Err(io::Error::other("附件回执目录已变化"));
        }
        Ok(())
    })
    .map(|_| ())
    .map_err(|error| format!("附件回执无法保存：{error}"))
}

fn receipt_name(id: &str, stage: &str) -> String {
    format!("{id}.rust-{stage}.json")
}

fn preview_id(input: &Value) -> Result<&str, String> {
    input["previewId"]
        .as_str()
        .filter(|id| crate::conversations::is_thread_id(id))
        .ok_or_else(|| "附件预览编号无效".into())
}

fn text<'a>(input: &'a Value, field: &str) -> Result<&'a str, String> {
    input[field]
        .as_str()
        .filter(|text| !text.is_empty())
        .ok_or_else(|| "附件操作参数或回执不完整".into())
}
