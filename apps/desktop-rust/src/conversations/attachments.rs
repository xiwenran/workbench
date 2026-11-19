use super::preview::{denied, image_mime};
use crate::file_identity::open_read_only;
use serde_json::{json, Value};
use std::{io::Read, path::Path};

pub const LIMIT: usize = 16;

pub fn request_items(input: &[Value]) -> Result<Vec<Value>, String> {
    if input.len() > LIMIT {
        return Err("附件数量超过 16 项".into());
    }
    input
        .iter()
        .map(|attachment| {
            if attachment["type"] == "skill" {
                return super::skills::skill_item(attachment);
            }
            if attachment["type"] == "knowledgeReference" {
                return crate::workspace::knowledge::reference_item(attachment);
            }
            if attachment["type"] == "projectReference" {
                return crate::workspace::history::project_reference::item(attachment);
            }
            let kind = attachment["type"]
                .as_str()
                .filter(|kind| matches!(*kind, "localImage" | "mention"))
                .ok_or("附件路径或类型不可用")?;
            let name = attachment["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .ok_or("附件名称不可用")?;
            let path = attachment["path"]
                .as_str()
                .filter(|path| Path::new(path).is_absolute() && !denied(path))
                .ok_or("附件路径或类型不可用")?;
            let resolved = dunce::canonicalize(path).map_err(|_| "附件路径不可用")?;
            if resolved.to_str().is_none_or(denied) {
                return Err("附件目标属于受保护路径".into());
            }
            let meta = std::fs::metadata(&resolved).map_err(|_| "附件路径不可用")?;
            if kind == "mention" {
                if !meta.is_file() && !meta.is_dir() {
                    return Err("附件必须是已有文件或文件夹".into());
                }
                return Ok(json!({"type":kind,"path":resolved,"name":name}));
            }
            if !meta.is_file() {
                return Err("图片附件必须是文件".into());
            }
            let extension = resolved
                .extension()
                .and_then(|ext| ext.to_str())
                .map(str::to_ascii_lowercase);
            if !matches!(
                extension.as_deref(),
                Some("png" | "jpg" | "jpeg" | "webp" | "gif")
            ) {
                return Err("图片附件格式不支持".into());
            }
            let mut signature = Vec::with_capacity(12);
            let file = open_read_only(&resolved).map_err(|_| "图片附件不可读")?;
            if !file.metadata().is_ok_and(|meta| meta.is_file()) {
                return Err("图片附件必须是文件".into());
            }
            file.take(12)
                .read_to_end(&mut signature)
                .map_err(|_| "图片附件不可读")?;
            if image_mime(&signature).is_none() {
                return Err("图片附件内容格式不支持".into());
            }
            Ok(json!({"type":kind,"path":resolved}))
        })
        .collect()
}
