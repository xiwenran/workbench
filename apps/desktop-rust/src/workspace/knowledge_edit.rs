use super::{directory, directory_identity, file, read_bounded, registry, Reader, MAX_TEXT};
use crate::file_identity::{identify, Identity};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(any(unix, windows, test))]
use std::fs;
use std::{
    io::Write,
    ops::Range,
    path::Path,
    time::{Duration, Instant},
};

#[cfg(windows)]
#[path = "knowledge_edit_windows.rs"]
mod windows;
#[cfg(windows)]
pub(super) use windows::pin_attachment;

#[path = "knowledge_draft.rs"]
pub(crate) mod drafts;

#[derive(Default)]
pub(crate) struct Editor(Option<Preview>);

struct Preview {
    id: String,
    library_id: String,
    scope: String,
    path: String,
    before: String,
    after: String,
    contents: String,
    target: Identity,
    parent: Identity,
    expires: Instant,
}

pub(super) struct Page<'a> {
    parent: Dir,
    name: &'a str,
    pub(super) parent_identity: Identity,
    pub(super) identity: Identity,
    pub(super) text: String,
}

impl Editor {
    pub(crate) fn preview(&mut self, app_data: &Path, input: &Value) -> Result<Value, String> {
        self.preview_contents(app_data, input, true, None)
    }

    pub(super) fn preview_exact(
        &mut self,
        app_data: &Path,
        input: &Value,
    ) -> Result<Value, String> {
        self.preview_contents(app_data, input, false, None)
    }

    pub(super) fn preview_zone(
        &mut self,
        app_data: &Path,
        input: &Value,
        zone: &str,
    ) -> Result<Value, String> {
        self.preview_contents(app_data, input, false, Some(zone))
    }

    fn preview_contents(
        &mut self,
        app_data: &Path,
        input: &Value,
        normalize: bool,
        zone: Option<&str>,
    ) -> Result<Value, String> {
        if !input.as_object().is_some_and(|fields| fields.len() == 5) {
            return Err("正文编辑参数无效".into());
        }
        let id = string(input, "libraryId")?;
        let scope = string(input, "scope")?;
        let path = string(input, "path")?;
        let expected = string(input, "expectedSourceSha256")?;
        let text = input["content"]
            .as_str()
            .filter(|text| text.len() as u64 <= MAX_TEXT)
            .ok_or("正文超过 1 MiB 或格式无效")?;
        let reader = editing_reader(app_data, id, scope)?;
        let page = page(&reader, path)?;
        reader.unchanged(app_data)?;
        let before = digest(page.text.as_bytes());
        if expected != before {
            return Err("原文已修改，请重新打开并合并草稿".into());
        }
        let contents = if normalize {
            normalize_newlines(&page.text, text)
        } else {
            text.to_owned()
        };
        if contents.len() as u64 > MAX_TEXT {
            return Err("正文超过 1 MiB".into());
        }
        if let Some(zone) = zone {
            let before = zone_bounds(&page.text, zone)?;
            let after = zone_bounds(&contents, zone)?;
            if page.text[..before.start] != contents[..after.start]
                || page.text[before.end..] != contents[after.end..]
            {
                return Err("同步区更新必须保留区块标记和区外原文".into());
            }
        } else if blocks(&page.text)? != blocks(&contents)? {
            return Err("同步生成区须通过区块更新，正文编辑只保存区外内容".into());
        }
        if page.text == contents {
            return Err("正文没有变化".into());
        }
        let preview = Preview {
            id: uuid::Uuid::new_v4().to_string(),
            library_id: id.to_owned(),
            scope: scope.to_owned(),
            path: path.to_owned(),
            before,
            after: digest(contents.as_bytes()),
            contents,
            target: page.identity,
            parent: page.parent_identity,
            expires: Instant::now() + Duration::from_secs(600),
        };
        let result = json!({"previewId":preview.id,"previewHash":preview.after,"path":preview.path,"content":preview.contents});
        self.0 = Some(preview);
        Ok(result)
    }

    pub(crate) fn confirm(&mut self, app_data: &Path, input: &Value) -> Result<Value, String> {
        self.confirm_checked(app_data, input, &|| Ok(()))
    }

    pub(super) fn matches_target(&self, identity: &Identity, parent: &Identity) -> bool {
        self.0.as_ref().is_some_and(|preview| {
            preview.target == *identity && same_parent(&preview.parent, parent)
        })
    }

    pub(super) fn confirm_checked(
        &mut self,
        app_data: &Path,
        input: &Value,
        guard: &dyn Fn() -> Result<(), String>,
    ) -> Result<Value, String> {
        self.confirm_transition(app_data, input, guard, guard)
    }

    pub(super) fn confirm_transition(
        &mut self,
        app_data: &Path,
        input: &Value,
        guard: &dyn Fn() -> Result<(), String>,
        after_swap: &dyn Fn() -> Result<(), String>,
    ) -> Result<Value, String> {
        if !input.as_object().is_some_and(|fields| fields.len() == 3) || input["confirmed"] != true
        {
            return Err("请确认这次正文保存".into());
        }
        let id = string(input, "previewId")?;
        let expected = string(input, "expectedPreviewHash")?;
        if !self.0.as_ref().is_some_and(|preview| {
            preview.id == id && preview.after == expected && preview.expires > Instant::now()
        }) {
            return Err("保存预览失效，请重新预览".into());
        }
        let preview = self.0.take().ok_or("请重新预览")?;
        let reader = editing_reader(app_data, &preview.library_id, &preview.scope)?;
        let original = page(&reader, &preview.path)?;
        if original.identity != preview.target
            || !same_parent(&original.parent_identity, &preview.parent)
            || digest(original.text.as_bytes()) != preview.before
        {
            return Err("原文或目录已变化，请重新预览".into());
        }
        guard()?;
        let backup_dir = recovery_directory(app_data)?;
        let backup_name = format!("{}.before.md", preview.id);
        #[cfg(windows)]
        {
            let mut recovery = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(backup_dir.join(&backup_name))
                .map_err(|_| "无法建立原文恢复副本")?;
            recovery
                .write_all(original.text.as_bytes())
                .and_then(|_| recovery.sync_all())
                .map_err(|_| "无法保存原文恢复副本")?;
        }
        let receipt = backup_dir.join(format!("{}.json", preview.id));
        let mut record = json!({"id":preview.id,"libraryId":preview.library_id,"path":preview.path,
            "before":preview.before,"after":preview.after,"status":"prepared","backupFile":backup_name});
        #[cfg(target_os = "macos")]
        {
            record["stagingFile"] = staging_name(&preview).into();
        }
        crate::workspace::write_json(&receipt, &record).map_err(|_| "无法保存知识页写入回执")?;
        reader.unchanged(app_data)?;
        let local_backup = replace(
            app_data,
            &reader,
            &original,
            &preview,
            &backup_dir,
            &backup_name,
            guard,
            after_swap,
        )?;
        let checked = super::read(app_data, &preview.library_id, &preview.scope, &preview.path)
            .map_err(|_| "保存结果未确认，请核对原文及恢复副本")?;
        if checked["sha256"] != preview.after {
            return Err("写后摘要不符，请核对原文及恢复副本".into());
        }
        record["status"] = "saved".into();
        let mut result = json!({"status":"saved","path":preview.path,"sha256":preview.after,"recoveryId":preview.id});
        if let Some(file) = local_backup {
            record["recoveryInSourceDirectory"] = file.clone().into();
            result["warning"] = format!("正文已保存，原文恢复文件：{file}").into();
        }
        if crate::workspace::write_json(&receipt, &record).is_err() {
            result["warning"] = "正文已保存，恢复回执尚未更新。".into();
        }
        Ok(result)
    }
}

fn recovery_directory(app_data: &Path) -> Result<std::path::PathBuf, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let folder = app_data.join("knowledge-edits");
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        match builder.create(&folder) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err("无法建立知识页恢复目录".into()),
        }
        let metadata = fs::symlink_metadata(&folder).map_err(|_| "无法读取知识页恢复目录")?;
        if !metadata.is_dir()
            || metadata.permissions().mode() & 0o077 != 0
            || dunce::canonicalize(&folder).ok().as_ref() != Some(&folder)
        {
            return Err("知识页恢复目录不是当前应用的私有文件夹".into());
        }
        Ok(folder)
    }
    #[cfg(not(unix))]
    {
        crate::profile::safe_subdir(app_data, "knowledge-edits").map_err(|error| error.to_string())
    }
}

fn editing_reader(app_data: &Path, library: &str, scope: &str) -> Result<Reader, String> {
    if registry(app_data)?.active.as_deref() != Some(library) {
        return Err("知识库当前连接已切换，请重新打开正文".into());
    }
    Reader::open(app_data, library, scope)
}

pub(super) fn page<'a>(reader: &Reader, path: &'a str) -> Result<Page<'a>, String> {
    let (root, suffix) = reader.location(path).map_err(|error| error.to_string())?;
    let (folder, name) = suffix.rsplit_once('/').unwrap_or((".", suffix));
    let lower = name.to_ascii_lowercase();
    if !lower.ends_with(".md") || matches!(lower.as_str(), "agents.md" | "claude.md" | "skill.md") {
        return Err("请选择可编辑的 Markdown 正文，运行规则请走来源更新流程".into());
    }
    let directory = directory(root, folder).map_err(|_| "原文目录不可读")?;
    let parent_identity = directory_identity(&directory).map_err(|_| "无法确认原文所在目录")?;
    let opened = file(&directory, name).map_err(|_| "无法安全打开原文")?;
    let identity = identify(&opened).map_err(|_| "无法确认原文身份")?;
    let text =
        String::from_utf8(read_bounded(opened, MAX_TEXT).map_err(|error| error.to_string())?)
            .map_err(|_| "原文不是有效 UTF-8")?;
    Ok(Page {
        parent: directory,
        name,
        parent_identity,
        identity,
        text,
    })
}

#[cfg(target_os = "macos")]
fn staging_name(preview: &Preview) -> String {
    format!(".reader-{}.before.md", preview.id)
}

#[cfg(target_os = "macos")]
fn replace(
    app_data: &Path,
    reader: &Reader,
    original: &Page<'_>,
    preview: &Preview,
    backup: &Path,
    backup_name: &str,
    guard: &dyn Fn() -> Result<(), String>,
    after_swap: &dyn Fn() -> Result<(), String>,
) -> Result<Option<String>, String> {
    use cap_std::fs::{OpenOptions, OpenOptionsExt};
    use std::os::fd::AsRawFd;
    let target = file(&original.parent, original.name).map_err(|_| "原文无法打开")?;
    // The lock stays with the original file until the replacement completes.
    if unsafe { libc::flock(target.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("原文正在被修改，请稍后重新预览".into());
    }
    let check = || -> Result<(), String> {
        let opened = file(&original.parent, original.name).map_err(|_| "原文在保存期间移动")?;
        if identify(&opened).ok().as_ref() != Some(&preview.target)
            || digest(&read_bounded(opened, MAX_TEXT).map_err(|error| error.to_string())?)
                != preview.before
        {
            return Err("原文已变，请重新预览".into());
        }
        Ok(())
    };
    check()?;
    let temporary = staging_name(preview);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true).mode(0o600);
    let permissions = target
        .metadata()
        .map_err(|_| "无法读取原文文件权限")?
        .permissions();
    let mut replacement = original
        .parent
        .open_with(&temporary, &options)
        .map_err(|_| "无法生成保存临时文件")?
        .into_std();
    let staged = identify(&replacement).map_err(|_| "正文临时文件身份不可读")?;
    let temporary_matches = || {
        file(&original.parent, &temporary)
            .and_then(|opened| identify(&opened))
            .ok()
            .as_ref()
            == Some(&staged)
    };
    let prepared = (|| -> Result<(), String> {
        replacement
            .write_all(preview.contents.as_bytes())
            .map_err(|_| "正文写入临时文件失败")?;
        replacement
            .set_permissions(permissions)
            .map_err(|_| "无法保留原文文件权限")?;
        replacement.sync_all().map_err(|_| "正文临时文件未写稳")?;
        let (anchor, suffix) = reader
            .location(&preview.path)
            .map_err(|_| "原文目录不可用")?;
        let folder = suffix.rsplit_once('/').map_or(".", |(folder, _)| folder);
        let current = directory(anchor, folder)
            .and_then(|dir| directory_identity(&dir))
            .map_err(|_| "原文目录已移动")?;
        if !same_parent(&current, &preview.parent) || !temporary_matches() {
            return Err("正文目录或保存临时文件已变化".into());
        }
        reader.unchanged(app_data)?;
        check()?;
        guard()
    })();
    if let Err(error) = prepared {
        if temporary_matches() {
            let _ = original.parent.remove_file(&temporary);
        }
        return Err(error);
    }
    if let Err(error) = swap_checked(
        &original.parent,
        original.name,
        &temporary,
        &preview.target,
        &preview.before,
        &staged,
        &preview.after,
        after_swap,
    ) {
        return Err(format!("{error}。原目录暂存文件：{temporary}"));
    }
    let saved_above =
        Dir::open_ambient_dir(backup, cap_std::ambient_authority()).is_ok_and(|recovery| {
            recovery
                .symlink_metadata(backup_name)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
                && original
                    .parent
                    .rename(&temporary, &recovery, backup_name)
                    .is_ok()
                && recovery.into_std_file().sync_all().is_ok()
        });
    original
        .parent
        .try_clone()
        .and_then(|dir| dir.into_std_file().sync_all())
        .map_err(|_| "正文已替换，目录写入状态未确认")?;
    if saved_above {
        Ok(None)
    } else if original.parent.symlink_metadata(&temporary).is_ok() {
        Ok(Some(temporary))
    } else {
        Err("正文已替换，恢复文件写入状态未确认".into())
    }
}

#[cfg(target_os = "macos")]
fn swap_checked(
    parent: &Dir,
    name: &str,
    temporary: &str,
    old: &Identity,
    before: &str,
    new: &Identity,
    after: &str,
    guard: &dyn Fn() -> Result<(), String>,
) -> Result<(), String> {
    use std::{ffi::CString, os::fd::AsRawFd};
    let final_name = CString::new(name).map_err(|_| "正文文件名无效")?;
    let spare_name = CString::new(temporary).map_err(|_| "正文暂存文件名无效")?;
    let swap = || unsafe {
        libc::renameatx_np(
            parent.as_raw_fd(),
            spare_name.as_ptr(),
            parent.as_raw_fd(),
            final_name.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    let matches = |name: &str, expected: &Identity, hash: &str| {
        file(parent, name).is_ok_and(|opened| {
            identify(&opened).ok().as_ref() == Some(expected)
                && read_bounded(opened, MAX_TEXT).is_ok_and(|bytes| digest(&bytes) == hash)
        })
    };
    if swap() != 0 {
        return Err("此卷未能安全交换正文".into());
    }
    if matches(temporary, old, before) {
        if let Err(error) = guard() {
            if matches(name, new, after) && matches(temporary, old, before) && swap() == 0 {
                return Err(format!("{error}，已撤回本次正文修改"));
            }
            return Err(format!("{error}，原文和暂存文件需要核对"));
        }
        return Ok(());
    }
    // A writer that ignores flock can update or replace the old file before the swap.
    // Keep the displaced version even if a second writer makes rollback unsafe.
    if matches(name, new, after) && swap() == 0 {
        Err("发现其他编辑，已恢复交换前正文，请重新打开".into())
    } else {
        Err("发现其他编辑，正文状态未确认，两份版本均保留，请核对后再保存".into())
    }
}

#[cfg(windows)]
fn replace(
    _app_data: &Path,
    reader: &Reader,
    original: &Page<'_>,
    preview: &Preview,
    _backup: &Path,
    _name: &str,
    guard: &dyn Fn() -> Result<(), String>,
    _after_swap: &dyn Fn() -> Result<(), String>,
) -> Result<Option<String>, String> {
    windows::replace(reader, original, preview, guard).map(|()| None)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn replace(
    _: &Path,
    _: &Reader,
    _: &Page<'_>,
    _: &Preview,
    _: &Path,
    _: &str,
    _: &dyn Fn() -> Result<(), String>,
    _: &dyn Fn() -> Result<(), String>,
) -> Result<Option<String>, String> {
    Err("当前桌面平台未提供知识库安全保存".into())
}

fn same_parent(left: &Identity, right: &Identity) -> bool {
    (left.device, left.inode) == (right.device, right.inode)
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn string<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value[name]
        .as_str()
        .filter(|text| !text.is_empty())
        .ok_or_else(|| "正文编辑参数无效".into())
}

fn normalize_newlines(old: &str, new: &str) -> String {
    let new = if old.starts_with('\u{feff}') && !new.starts_with('\u{feff}') {
        format!("\u{feff}{new}")
    } else {
        new.to_owned()
    };
    if old.contains("\r\n") && !old.replace("\r\n", "").contains('\n') {
        new.replace("\r\n", "\n").replace('\n', "\r\n")
    } else if old.contains('\r') && !old.contains('\n') {
        new.replace("\r\n", "\n").replace('\n', "\r")
    } else {
        new
    }
}

fn blocks(content: &str) -> Result<Vec<&str>, String> {
    Ok(block_ranges(content)?
        .into_iter()
        .map(|(_, range)| &content[range])
        .collect())
}

pub(super) fn zone_bounds(content: &str, zone: &str) -> Result<Range<usize>, String> {
    let range = block_ranges(content)?
        .into_iter()
        .find(|(name, _)| *name == zone)
        .map(|(_, range)| range)
        .ok_or("指定同步区不存在")?;
    let block = &content[range.clone()];
    let start = block.find(['\r', '\n']).ok_or("当前状态区标记无效")?;
    let first_end = start
        + if block[start..].starts_with("\r\n") {
            2
        } else {
            1
        };
    let last_start = block
        .trim_end_matches(['\r', '\n'])
        .rfind(['\r', '\n'])
        .ok_or("当前状态区标记无效")?
        + 1;
    Ok(range.start + first_end..range.start + last_start)
}

fn block_ranges(content: &str) -> Result<Vec<(&str, Range<usize>)>, String> {
    let invalid = || "同步区域标记不完整，请先核对来源".to_owned();
    let mut result = Vec::new();
    let mut names = std::collections::HashSet::new();
    let mut start = None;
    let mut fence = None;
    let mut offset = 0;
    while offset < content.len() {
        let begin = offset;
        let remaining = &content[offset..];
        offset += remaining.find(['\r', '\n']).map_or(remaining.len(), |end| {
            end + if remaining[end..].starts_with("\r\n") {
                2
            } else {
                1
            }
        });
        let line = &content[begin..offset];
        let normalized = if begin == 0 {
            line.trim_start_matches('\u{feff}').trim()
        } else {
            line.trim()
        };
        if let Some(mark) = normalized
            .as_bytes()
            .first()
            .copied()
            .filter(|byte| matches!(byte, b'`' | b'~'))
        {
            let count = normalized.bytes().take_while(|byte| *byte == mark).count();
            if count >= 3 {
                if let Some((old, min)) = fence {
                    if old == mark && count >= min {
                        fence = None;
                    }
                } else {
                    fence = Some((mark, count));
                }
                continue;
            }
        }
        if fence.is_some() {
            continue;
        }
        let Some(comment) = normalized.strip_prefix("<!--").map(str::trim) else {
            continue;
        };
        let marker = |prefix| {
            comment.strip_prefix(prefix).filter(|rest| {
                !rest
                    .as_bytes()
                    .first()
                    .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
            })
        };
        if let Some(section) = marker("sync:start") {
            let name = section
                .trim()
                .strip_prefix("section=\"")
                .and_then(|text| text.strip_suffix("-->"))
                .map(str::trim)
                .and_then(|text| text.strip_suffix('"'))
                .filter(|text| !text.is_empty() && !text.contains('"'))
                .ok_or_else(invalid)?;
            if start.is_some() || !names.insert(name) {
                return Err(invalid());
            }
            start = Some((name, begin));
        } else if let Some(ending) = marker("sync:end") {
            if ending.trim() != "-->" {
                return Err(invalid());
            }
            let (name, begin) = start.take().ok_or_else(invalid)?;
            result.push((name, begin..offset));
        }
    }
    if start.is_some() {
        return Err(invalid());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::knowledge::{register, SelectedRoot};

    fn current_context(content: &str) -> Result<(&str, &str), String> {
        let range = zone_bounds(content, "current")?;
        Ok((&content[..range.start], &content[range.end..]))
    }

    #[test]
    fn current_preview_requires_identical_markers_and_outside_bytes() {
        let before = "页首\r\n<!-- sync:start section=\"current\" -->\r\n旧正文\r\n<!-- sync:end -->\r\n页尾";
        let after = before.replace("旧正文", "新正文\r\n另起一行");
        let expected = current_context(before).unwrap();
        assert_eq!(current_context(&after).unwrap(), expected);
        assert_ne!(
            current_context(&after.replace("页尾", "修改页尾")).unwrap(),
            expected
        );
        assert!(current_context(&after.replace("新正文", "```")).is_err());
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn confirmed_edit_preserves_sync_bytes_and_rejects_changed_source() {
        let scratch = tempfile::Builder::new()
            .prefix("knowledge-edit-")
            .tempdir()
            .unwrap();
        let cwd = dunce::canonicalize(scratch.path()).unwrap();
        let app_data = cwd.join("profile");
        let root = cwd.join("knowledge");
        fs::create_dir(&app_data).unwrap();
        fs::create_dir(&root).unwrap();
        let document = root.join("知识页.md");
        let original = "\u{feff}正文\r\n<!-- sync:start section=\"示例\" -->\r\n已同步\r\n<!-- sync:end -->\r\n";
        fs::write(&document, original).unwrap();
        let saved = register(
            &app_data,
            &SelectedRoot::new(root.clone()).unwrap(),
            std::slice::from_ref(&root),
        )
        .unwrap();
        let id = saved["activeId"].as_str().unwrap();
        let scope = saved["libraries"][0]["scope"].as_str().unwrap();
        let make = |source: &str, contents: &str| {
            json!({"libraryId":id,"scope":scope,"path":"知识页.md",
            "expectedSourceSha256":digest(source.as_bytes()),"content":contents})
        };
        let approve = |preview: &Value| json!({"previewId":preview["previewId"],"expectedPreviewHash":preview["previewHash"],"confirmed":true});
        let mut editor = Editor::default();
        assert!(editor
            .preview(
                &app_data,
                &make(original, &original.replace("已同步", "改同步区"))
            )
            .is_err());
        let cr = original.replace("\r\n", "\r");
        assert_ne!(
            blocks(&cr).unwrap(),
            blocks(&cr.replace("已同步", "改同步区")).unwrap()
        );
        assert_eq!(normalize_newlines(&cr, &cr.replace('\r', "\n")), cr);
        let draft = original.replace("正文", "新的正文");
        let preview = editor
            .preview(&app_data, &make(original, &draft.replace("\r\n", "\n")))
            .unwrap();
        assert_eq!(preview["content"], draft);
        assert_eq!(fs::read_to_string(&document).unwrap(), original);
        let saved = editor.confirm(&app_data, &approve(&preview)).unwrap();
        assert_eq!(saved["status"], "saved");
        assert_eq!(fs::read_to_string(&document).unwrap(), draft);
        let id = saved["recoveryId"].as_str().unwrap();
        assert_eq!(
            fs::read_to_string(
                app_data
                    .join("knowledge-edits")
                    .join(format!("{id}.before.md"))
            )
            .unwrap(),
            original
        );
        assert!(editor.confirm(&app_data, &approve(&preview)).is_err());

        let again = editor
            .preview(
                &app_data,
                &make(&draft, &draft.replace("新的正文", "另一稿")),
            )
            .unwrap();
        let concurrent = draft.replace("新的正文", "另一应用已保存");
        fs::write(&document, &concurrent).unwrap();
        assert!(editor.confirm(&app_data, &approve(&again)).is_err());
        assert_eq!(fs::read_to_string(document).unwrap(), concurrent);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn concurrent_writer_after_the_final_check_keeps_both_revisions() {
        let fixture = tempfile::tempdir().unwrap();
        let parent = Dir::open_ambient_dir(fixture.path(), cap_std::ambient_authority()).unwrap();
        let original = fixture.path().join("page.md");
        let staging = fixture.path().join(".reader-test.before.md");
        fs::write(&original, "old").unwrap();
        fs::write(&staging, "draft").unwrap();
        let old = identify(&file(&parent, "page.md").unwrap()).unwrap();
        let new = identify(&file(&parent, ".reader-test.before.md").unwrap()).unwrap();
        fs::write(&original, "other editor").unwrap();
        assert!(swap_checked(
            &parent,
            "page.md",
            ".reader-test.before.md",
            &old,
            &digest(b"old"),
            &new,
            &digest(b"draft"),
            &|| Ok(())
        )
        .is_err());
        assert_eq!(fs::read_to_string(&original).unwrap(), "other editor");
        assert_eq!(fs::read_to_string(&staging).unwrap(), "draft");
        let rolled_back = swap_checked(
            &parent,
            "page.md",
            ".reader-test.before.md",
            &old,
            &digest(b"other editor"),
            &new,
            &digest(b"draft"),
            &|| {
                assert_eq!(fs::read_to_string(&original).unwrap(), "draft");
                Err("附件身份已变化".into())
            },
        );
        assert!(rolled_back.unwrap_err().contains("已撤回"));
        assert_eq!(fs::read_to_string(original).unwrap(), "other editor");
        assert_eq!(fs::read_to_string(staging).unwrap(), "draft");
    }
}
