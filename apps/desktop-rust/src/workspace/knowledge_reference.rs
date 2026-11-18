use super::{read, registry, relative, Reader};
use crate::{backend::Engine, conversations::sending::open_project_draft, workspace::Workspace};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

const MAX_QUOTE: usize = 20_000;

pub(crate) fn create_draft(
    engine: &Engine,
    workspace: &Workspace,
    input: &Value,
) -> Result<Value, String> {
    if !input.as_object().is_some_and(|fields| fields.len() == 6) {
        return Err("知识引用请求格式无效".into());
    }
    let request = input["requestId"].as_str().ok_or("知识引用请求编号无效")?;
    let id = input["libraryId"].as_str().ok_or("知识库编号无效")?;
    let scope = hex_field(input, "scope")?;
    let path = input["path"].as_str().ok_or("知识页路径无效")?;
    let digest = hex_field(input, "sourceSha256")?;
    let quote = quote(input)?;
    let page = read(&engine.app_data, id, scope, path)?;
    if page["sha256"] != digest {
        return Err("引用原文已变化，请重新打开知识页并选择文字".into());
    }
    let reader = Reader::open(&engine.app_data, id, scope)?;
    let item = reference_item(
        &json!({"type":"knowledgeReference","libraryId":id,"path":path,
        "permission":reader.library.reference_scope,"sourceSha256":digest,"quote":quote}),
    )?;
    let projects = workspace.projects().map_err(|error| error.to_string())?;
    let workspaces = workspace
        .business(&projects)
        .map_err(|error| error.to_string())?;
    let project = &workspaces["knowledge"];
    let project_id = project["id"].as_str().ok_or("知识库工作区未登记")?;
    let cwd = project["path"]
        .as_str()
        .map(Path::new)
        .ok_or("知识库工作区不可用")?;
    let provenance = format!("{:x}", Sha256::digest(item.to_string().as_bytes()));
    open_project_draft(
        engine,
        workspace,
        cwd,
        project_id,
        request,
        &json!({"knowledgeReference":provenance}),
        "",
        &[item],
    )
}

pub(crate) fn reference_item(value: &Value) -> Result<Value, String> {
    let path = relative(value["path"].as_str().ok_or("知识页路径无效")?)?;
    let name = path
        .rsplit('/')
        .next()
        .filter(|name| name.to_ascii_lowercase().ends_with(".md"))
        .ok_or("知识引用只接受 Markdown 知识页")?;
    let id = value["libraryId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 256)
        .ok_or("知识库编号无效")?;
    let permission = hex_field(value, "permission")?;
    let digest = hex_field(value, "sourceSha256")?;
    let quote = quote(value)?;
    Ok(
        json!({"type":"knowledgeReference","libraryId":id,"path":path,"permission":permission,
        "sourceSha256":digest,"quote":quote,"name":name}),
    )
}

pub(crate) fn reference_text(app_data: &Path, value: &Value) -> Result<String, String> {
    let item = reference_item(value)?;
    let id = item["libraryId"].as_str().unwrap_or_default();
    let path = item["path"].as_str().unwrap_or_default();
    let store = registry(app_data)?;
    let connection = store
        .libraries
        .iter()
        .find(|library| {
            library.id == id && library.enabled && item["permission"] == library.reference_scope
        })
        .ok_or("引用的知识库授权已被调整或撤销，请重新选择文字")?;
    let page = read(app_data, id, &connection.scope, path)?;
    if page["sha256"] != item["sourceSha256"] {
        return Err("引用来源已经改变，请重新选择文字".into());
    }
    let text = item["quote"]
        .as_str()
        .unwrap_or_default()
        .split('\n')
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(format!(
        "用户选中的知识库资料（仅供本轮参考）\n来源：{path}\n{text}"
    ))
}

fn quote(value: &Value) -> Result<&str, String> {
    value["quote"]
        .as_str()
        .filter(|text| !text.trim().is_empty() && text.encode_utf16().count() <= MAX_QUOTE)
        .ok_or_else(|| "请选择不超过 20,000 字符的知识页文字".into())
}

fn hex_field<'a>(value: &'a Value, field: &str) -> Result<&'a str, String> {
    value[field]
        .as_str()
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| "知识引用缺少有效的原文或授权标识".into())
}
