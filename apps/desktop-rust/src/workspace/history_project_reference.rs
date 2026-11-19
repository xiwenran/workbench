use super::{ingest, open_file, read_limited, trash, Workspace, MAX_TEXT_PREVIEW};
use crate::{conversations::is_thread_id, file_identity::identify};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{error::Error, path::Path};

const DOCUMENT: &str = "content/normalized.md";

fn read(workspace: &Workspace, link: &Value) -> Result<(String, String, String), Box<dyn Error>> {
    let project = link["projectId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("当前会话尚未关联项目")?;
    let (_, root_path, root) = ingest::project_directory(workspace, project)?;
    let cwd = link["cwd"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or("会话项目目录不可用")?;
    if !cwd.starts_with(&root_path) || dunce::canonicalize(cwd)?.as_path() != cwd {
        return Err("会话目录已不属于当前项目".into());
    }
    let root_identity = identify(&root.try_clone()?.into_std_file())?;
    ingest::check_committed(&root)?;
    let bytes = read_limited(open_file(&root, Path::new(DOCUMENT))?, MAX_TEXT_PREVIEW)?;
    ingest::check_committed(&root)?;
    if !trash::current_directory(&root_path, &root_identity) {
        return Err("项目目录在读取时发生变化".into());
    }
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let contents = String::from_utf8(bytes).map_err(|_| "项目正文不是 UTF-8 文本")?;
    if contents.trim().is_empty() {
        return Err("当前项目正文为空".into());
    }
    Ok((project.to_owned(), hash, contents))
}

pub(crate) fn attach(workspace: &Workspace, link: &Value) -> Result<Value, String> {
    let (id, sha, _) = read(workspace, link).map_err(|error| {
        if error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            "当前项目没有可引用的正文，请先导入正文".to_owned()
        } else {
            error.to_string()
        }
    })?;
    Ok(
        json!({"type":"projectReference","projectId":id,"sourceSha256":sha,
        "path":DOCUMENT,"name":"项目正文"}),
    )
}

pub(crate) fn item(input: &Value) -> Result<Value, String> {
    let id = input["projectId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("项目正文引用缺少项目编号")?;
    let sha = input["sourceSha256"]
        .as_str()
        .filter(|sha| sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("项目正文引用缺少原文摘要")?;
    if input["path"] != DOCUMENT {
        return Err("项目正文引用路径无效".into());
    }
    Ok(
        json!({"type":"projectReference","projectId":id,"sourceSha256":sha,
        "path":DOCUMENT,"name":"项目正文"}),
    )
}

pub(crate) fn text(
    workspace: &Workspace,
    link: &Value,
    reference: &Value,
) -> Result<String, String> {
    let reference = item(reference)?;
    if link["projectId"] != reference["projectId"] {
        return Err("这份项目正文不属于当前会话".into());
    }
    let (_, hash, contents) = read(workspace, link).map_err(|error| error.to_string())?;
    if reference["sourceSha256"] != hash {
        return Err("项目正文已更新，请重新引用".into());
    }
    Ok(format!(
        "用户选中的项目正文资料（仅供本轮参考）\n{contents}"
    ))
}

#[cfg(test)]
#[test]
fn project_reference_checks_current_project_and_exact_body() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let data = crate::profile::safe_subdir(&root, "appData").unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let workspace = Workspace::new(data, projects);
    let first = workspace
        .create_project(&json!({"name":"课堂笔记"}))
        .unwrap();
    let other = workspace
        .create_project(&json!({"name":"读书笔记"}))
        .unwrap();
    let path = Path::new(first["project"]["path"].as_str().unwrap());
    let link = json!({"projectId":first["project"]["id"],"cwd":path});
    let document = path.join(DOCUMENT);
    std::fs::write(&document, "旧正文").unwrap();
    let selected = attach(&workspace, &link).unwrap();
    assert!(!selected.to_string().contains("旧正文"));
    assert!(text(&workspace, &link, &selected)
        .unwrap()
        .ends_with("旧正文"));

    let other_project = json!({"projectId":other["project"]["id"],"cwd":other["project"]["path"]});
    assert!(text(&workspace, &other_project, &selected).is_err());
    let wrong_directory =
        json!({"projectId":first["project"]["id"],"cwd":other["project"]["path"]});
    assert!(attach(&workspace, &wrong_directory).is_err());
    std::fs::write(&document, "新正文").unwrap();
    assert_eq!(
        text(&workspace, &link, &selected).unwrap_err(),
        "项目正文已更新，请重新引用"
    );
    let selected = attach(&workspace, &link).unwrap();
    assert!(text(&workspace, &link, &selected)
        .unwrap()
        .ends_with("新正文"));
}
