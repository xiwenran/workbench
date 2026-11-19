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
use std::{io, path::Path, time::Instant};

const RECEIPTS: &str = "knowledge-attachments";
const MAX_RECEIPT: u64 = 64 * 1024;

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
        ) != "verified"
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
    Err("附件回执不存在".into())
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
    let mut result = record["receipt"].clone();
    result["attachment"] = attachment.into();
    result["page"] = page.into();
    result["status"] = match (attachment, page) {
        ("verified", "linked") => "saved",
        ("missing", "unchanged") => "not_written",
        _ => "partial",
    }
    .into();
    Ok(result)
}

fn attachment_at(
    directory: &Dir,
    name: &str,
    expected_sha: &Value,
    expected_identity: Option<&Identity>,
) -> &'static str {
    match super::file(directory, name) {
        Ok(file) => {
            let identity = crate::file_identity::identify(&file).ok();
            if identity.is_none()
                || expected_identity.is_some_and(|expected| identity.as_ref() != Some(expected))
            {
                return "changed";
            }
            let bytes = read_bounded(file, 32 * 1024 * 1024);
            let current = super::file(directory, name)
                .and_then(|file| crate::file_identity::identify(&file))
                .ok();
            if current == identity
                && bytes.is_ok_and(|bytes| {
                    expected_sha
                        .as_str()
                        .is_some_and(|expected| expected == digest(&bytes))
                })
            {
                "verified"
            } else {
                "changed"
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => "missing",
        Err(_) => "changed",
    }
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
