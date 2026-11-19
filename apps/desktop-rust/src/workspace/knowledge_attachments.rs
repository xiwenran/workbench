use super::{directory, directory_identity, registry, Reader};
use crate::workspace::{history::ingest::project_directory, Workspace};
use cap_std::fs::Dir;
use serde_json::{json, Value};
use std::path::{Component, Path};

const MAX_DIRECTORY_ENTRIES: usize = 2_000;

pub(super) fn relative(path: &str, directory: bool) -> Result<&str, String> {
    if directory && path == "." {
        return Ok(path);
    }
    if path.is_empty() || path.len() > 4096 || !path.split('/').all(safe_name) {
        return Err("请选择项目内普通资料或已授权的附件目录".into());
    }
    Ok(path)
}

fn sensitive(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    name.starts_with('.')
        || ["credentials", "secrets", "password", "token", "config"]
            .iter()
            .any(|value| lower.contains(value))
        || matches!(
            lower.as_str(),
            "node_modules" | "agents.md" | "claude.md" | "skill.md"
        )
}

fn safe_name(name: &str) -> bool {
    super::safe_part(name)
        && !sensitive(name)
        && !name.ends_with(|ch: char| ch == '.' || ch.is_whitespace())
        && !name
            .chars()
            .any(|ch| ch.is_control() || "<>:\"|?*\\".contains(ch))
}

fn material(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, suffix)| {
        matches!(
            suffix.to_ascii_lowercase().as_str(),
            "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "pdf"
                | "docx"
                | "pptx"
                | "xlsx"
                | "txt"
                | "md"
        )
    })
}

fn entries(opened: &Dir, parent: &str, source: bool) -> Result<Vec<Value>, String> {
    let mut all = Vec::new();
    let scan = opened.entries().map_err(|_| "附件目录不可读取")?;
    for (index, entry) in scan.enumerate() {
        if index >= MAX_DIRECTORY_ENTRIES {
            return Err("当前目录文件过多，请选择更小的附件目录".into());
        }
        let entry = entry.map_err(|_| "附件目录不可读取")?;
        let kind = entry.file_type().map_err(|_| "附件类型不可读取")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !safe_name(&name) || !(kind.is_dir() || (source && kind.is_file() && material(&name))) {
            continue;
        }
        let path = if parent == "." {
            name.clone()
        } else {
            format!("{parent}/{name}")
        };
        // Open candidate directories through the same no-follow rule used by the next browse.
        if kind.is_dir() && directory(opened, &name).is_err() {
            continue;
        }
        all.push((
            name.clone(),
            json!({"name":name, "path":path,
            "type":if kind.is_dir() { "directory" } else { "file" }}),
        ));
    }
    all.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    Ok(all.into_iter().map(|(_, entry)| entry).collect())
}

pub(crate) fn browse(
    workspace: &Workspace,
    app_data: &Path,
    input: &Value,
) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.len() == 3) {
        return Err("附件目录参数无效".into());
    }
    let field = |name| {
        input[name]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or("附件目录参数不完整")
    };
    let id = field("projectId")?;
    let source = relative(field("sourceDirectory")?, true)?;
    let target = relative(field("directory")?, true)?;
    let active = registry(app_data)?;
    let library = active
        .libraries
        .iter()
        .find(|library| active.active.as_ref() == Some(&library.id))
        .ok_or("请先连接知识库")?;
    let reader = Reader::open(app_data, &library.id, &library.scope)?;
    let (_, project_path, project) =
        project_directory(workspace, id).map_err(|_| "已登记的来源项目不可读取")?;
    if project_path.components().any(|component| {
        matches!(component, Component::Normal(name) if name.to_str().is_none_or(sensitive))
    }) {
        return Err("来源项目目录不可用于附件挑选".into());
    }
    let opened_source = directory(&project, source).map_err(|_| "项目附件目录不可读取")?;
    let opened_target = reader
        .directory(target)
        .map_err(|_| "知识库目标目录未获授权或不可读取")?;
    let source_entries = entries(&opened_source, source, true)?;
    let target_entries = entries(&opened_target, target, false)?;
    let (_, current_path, current_project) =
        project_directory(workspace, id).map_err(|_| "来源项目已变化，请重新选择")?;
    if project_path != current_path
        || !same_directory(&project, &current_project)
        || !directory(&current_project, source)
            .is_ok_and(|dir| same_directory(&dir, &opened_source))
        || !reader
            .directory(target)
            .is_ok_and(|dir| same_directory(&dir, &opened_target))
    {
        return Err("附件目录已变化，请重新选择".into());
    }
    reader.unchanged(app_data)?;
    if registry(app_data)?.active.as_deref() != Some(library.id.as_str()) {
        return Err("当前知识库已切换，请重新选择".into());
    }
    Ok(
        json!({"entries":source_entries,"directories":target_entries,
        "sourceDirectory":source,"directory":target,"allowedDirectories":library.allowed}),
    )
}

fn same_directory(left: &Dir, right: &Dir) -> bool {
    matches!((directory_identity(left), directory_identity(right)), (Ok(left), Ok(right))
        if (left.device, left.inode) == (right.device, right.inode))
}
