use super::{index, is_thread_id, sending::read_linked_thread};
use crate::{backend::Engine, codex::AppServer, workspace::Workspace};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

pub(crate) fn catalogue(
    engine: &Engine,
    workspace: &Workspace,
    thread: Option<&str>,
) -> Result<Value, String> {
    let server = engine.server()?;
    if let Some(id) = thread {
        if !is_thread_id(id) {
            return Err("会话编号无效".into());
        }
        let link = index::links(engine)?.remove(id).ok_or("会话尚未登记")?;
        read_linked_thread(&server, id, &link)?;
        return read(
            &server,
            Path::new(link["cwd"].as_str().ok_or("会话目录无效")?),
            false,
        );
    }
    let cwd = workspace
        .skill_directory()
        .map_err(|error| error.to_string())?;
    let cwd = dunce::canonicalize(cwd).map_err(|_| "技能工作目录不可用")?;
    read(&server, &cwd, false)
}

pub(super) fn skill_item(value: &Value) -> Result<Value, String> {
    let name = value["name"]
        .as_str()
        .filter(|name| !name.trim().is_empty() && !name.contains('\0'))
        .ok_or("技能名称无效")?;
    let path = value["path"]
        .as_str()
        .filter(|path| {
            !path.contains('\0')
                && Path::new(path).is_absolute()
                && Path::new(path)
                    .file_name()
                    .is_some_and(|name| name == "SKILL.md")
        })
        .ok_or("技能路径无效")?;
    Ok(json!({"type":"skill", "name":name, "path":path}))
}

pub(super) fn verify_selected(
    server: &AppServer,
    link: &Value,
    input: &[Value],
) -> Result<(), String> {
    if !input.iter().any(|item| item["type"] == "skill") {
        return Ok(());
    }
    let cwd = link["cwd"].as_str().ok_or("会话目录无效")?;
    let catalogue = read(server, Path::new(cwd), true)?;
    let skills = catalogue["skills"].as_array().ok_or("原生技能清单无效")?;
    for item in input.iter().filter(|item| item["type"] == "skill") {
        if !skills.iter().any(|skill| {
            skill["name"] == item["name"]
                && skill["path"] == item["path"]
                && skill["enabled"] == true
        }) {
            return Err("所选技能已停用或不在此会话的技能清单，请重新选择".into());
        }
    }
    Ok(())
}

fn read(server: &AppServer, cwd: &Path, refresh: bool) -> Result<Value, String> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("技能工作目录不可用".into());
    }
    let result = server.request("skills/list", json!({"cwds":[cwd], "forceReload":refresh}))?;
    let entry = result["data"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| {
            entry["cwd"]
                .as_str()
                .and_then(|path| dunce::canonicalize(path).ok())
                .as_deref()
                == Some(cwd)
        })
        .ok_or("原生技能清单未返回当前工作目录")?;
    let mut seen = HashSet::new();
    let mut skills = Vec::new();
    for skill in entry["skills"].as_array().ok_or("原生技能清单格式无效")? {
        let item = skill_item(skill)?;
        let path = item["path"].as_str().ok_or("技能路径无效")?;
        if seen.insert(path.to_owned()) {
            skills.push(
                json!({"name":item["name"], "path":path, "description":skill["description"],
                "scope":skill["scope"], "pluginId":skill["pluginId"], "enabled":skill["enabled"]}),
            );
        }
    }
    let errors = entry["errors"]
        .as_array()
        .ok_or("原生技能错误清单格式无效")?;
    Ok(json!({"cwd":cwd, "skills":skills, "errors":errors}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{codex::Runtime, profile::safe_subdir};
    use std::{fs, path::PathBuf};

    #[test]
    #[ignore = "requires the pinned bundled Codex runtime"]
    fn native_catalogue_validates_the_selected_skill() {
        let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let codex = safe_subdir(&root, "codex").unwrap();
        let home = safe_subdir(&root, "home").unwrap();
        let cwd = safe_subdir(&root, "project").unwrap();
        let source = codex.join("skills/candidate-catalogue/SKILL.md");
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source, "---\nname: candidate-catalogue\ndescription: Use for isolated skill inventory verification.\n---\n\nRead the project sample.\n").unwrap();
        let server = Runtime::load(&resources)
            .unwrap()
            .connect(&codex, &home)
            .unwrap();
        let catalogue = read(&server, &cwd, true).unwrap();
        let selected = catalogue["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|skill| skill["name"] == "candidate-catalogue")
            .expect("fixture returned by Codex");
        assert_eq!(selected["path"], json!(source));
        assert_eq!(selected["enabled"], true);
        let chosen = skill_item(selected).unwrap();
        let link = json!({"cwd":cwd});
        verify_selected(&server, &link, &[chosen.clone()]).unwrap();
        let forged = json!({"type":"skill", "name":"unlisted", "path":chosen["path"]});
        assert!(verify_selected(&server, &link, &[forged]).is_err());
    }
}
