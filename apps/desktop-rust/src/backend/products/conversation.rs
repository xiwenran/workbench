use super::{catalog, preview, product_scope, project_directory, Backend, Group, Template};
use crate::conversations::{self, attachments, is_thread_id, sending::open_project_draft, skills};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Task {
    Templates,
    Drive,
    Upload,
    Ops,
}

impl Task {
    fn name(self) -> &'static str {
        match self {
            Self::Templates => "templates",
            Self::Drive => "drive",
            Self::Upload => "upload",
            Self::Ops => "ops",
        }
    }
    fn skill(self) -> Option<&'static str> {
        match self {
            Self::Templates | Self::Upload => Some("xiaohongshu-product-upload"),
            Self::Ops => Some("xiaohongshu-shop-ops"),
            Self::Drive => None,
        }
    }
}

const BUNDLED_PRODUCT_SKILLS: [&str; 3] = [
    "xiaohongshu-product-upload",
    "xiaohongshu-shop-ops",
    "baidu-netdisk",
];

fn copy_skill_tree(source: &Path, destination: &Path) -> Result<(), String> {
    let source_meta = std::fs::symlink_metadata(source).map_err(|e| format!("读取随包技能失败：{e}"))?;
    if source_meta.file_type().is_symlink() {
        return Err("商品技能资源不能包含重定向".into());
    }
    if let Ok(dest_meta) = std::fs::symlink_metadata(destination) {
        if dest_meta.file_type().is_symlink() {
            return Err("目标技能路径不能包含重定向".into());
        }
    }
    if source_meta.is_dir() {
        std::fs::create_dir_all(destination).map_err(|e| format!("创建技能目录失败：{e}"))?;
        for entry in std::fs::read_dir(source).map_err(|e| format!("遍历随包技能目录失败：{e}"))? {
            let entry = entry.map_err(|e| format!("读取随包技能项失败：{e}"))?;
            let name = entry.file_name();
            let text = name.to_string_lossy();
            if text == "__pycache__" || text.ends_with(".pyc") {
                continue;
            }
            copy_skill_tree(&entry.path(), &destination.join(name))?;
        }
        return Ok(());
    }
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("准备技能父目录失败：{e}"))?;
    }
    std::fs::copy(source, destination).map_err(|e| format!("同步随包技能文件失败：{e}"))?;
    Ok(())
}

/// 将随包商品工作区技能安全同步到工作台独立引擎目录，保证新用户开箱即可挂载。
pub(crate) fn sync_bundled_product_skills(resources: &Path, codex_home: &Path) -> Result<(), String> {
    let skills_src_root = resources.join("product-workspace/skills");
    if !skills_src_root.is_dir() {
        return Ok(());
    }
    let skills_dst_root = codex_home.join("skills");
    for name in BUNDLED_PRODUCT_SKILLS {
        let source = skills_src_root.join(name);
        if !source.join("SKILL.md").is_file() {
            continue;
        }
        copy_skill_tree(&source, &skills_dst_root.join(name))?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Start {
    project_id: String,
    request_id: String,
    task: Task,
    #[serde(default)]
    template_ids: Vec<String>,
    #[serde(default)]
    source_thread_id: Option<String>,
}

pub(super) fn list(
    backend: &Backend,
    project: &str,
    cursor: Option<String>,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let mut query = HashMap::from([("projectId".into(), project.into()), (
        "cwd".into(),
        cwd.to_str().ok_or("商品工作区路径无效")?.into(),
    )]);
    if let Some(cursor) = cursor.filter(|cursor| !cursor.is_empty() && cursor.len() <= 4096) {
        query.insert("cursor".into(), cursor);
    }
    let mut result = conversations::list(&backend.engine, &query)?;
    product_scope(backend, project, &cwd, &root)?;
    result["projectId"] = project.into();
    Ok(result)
}

pub(super) fn start(backend: &Backend, input: Start) -> Result<Value, String> {
    if !is_thread_id(&input.request_id)
        || input.template_ids.len() > attachments::LIMIT
        || (!matches!(input.task, Task::Templates) && !input.template_ids.is_empty())
    {
        return Err("商品会话请求无效".into());
    }
    let (cwd, root) = project_directory(backend, &input.project_id)?;
    let engine = &backend.engine;
    let resources = engine.runtime.resources();
    let groups = if input.template_ids.is_empty() {
        Vec::new()
    } else {
        catalog(resources, &engine.app_data)?
    };
    let selected = selected_templates(&groups, &input.template_ids)?;
    let wanted = input.task.skill();
    let skill = match wanted {
        Some(name) => skills::managed_skill(engine, &cwd, name)?,
        None => None,
    };
    let drive_skill = if matches!(input.task, Task::Templates) {
        skills::managed_skill(engine, &cwd, "baidu-netdisk")?
    } else {
        None
    };
    if selected.len() + usize::from(skill.is_some()) + usize::from(drive_skill.is_some()) > attachments::LIMIT {
        return Err("本次所选模板图片过多，请减少选择后重试".into());
    }
    let mut materials = Vec::new();
    let mut references = Vec::new();
    for template in selected {
        let image = preview(resources, &engine.app_data, &template.id)?;
        references.push(
            json!({"templateId":template.id,"sha256":format!("{:x}",Sha256::digest(&image.bytes))}),
        );
        materials
            .push(json!({"type":"localImage","name":template.name,"path":template.reference_path}));
    }
    if let Some(skill) = &skill {
        materials.push(skill.clone());
    }
    if let Some(extra) = &drive_skill {
        materials.push(extra.clone());
    }
    let mut source = json!({
        "productWorkspace": {"task":input.task.name(),"templateImages":references,
            "skill":skill.as_ref().and_then(|value|value["name"].as_str())},
    });
    let prompt = if matches!(input.task, Task::Templates)
        && materials.iter().all(|value| value["type"] != "localImage")
    {
        template_draft(&cwd)
    } else {
        String::new()
    };
    let _guard = backend
        .native_mutation
        .lock()
        .map_err(|_| "工作台会话暂不可用")?;
    product_scope(backend, &input.project_id, &cwd, &root)?;
    if let Some(id) = &input.source_thread_id {
        if !matches!(input.task, Task::Upload) || !is_thread_id(id) {
            return Err("原商品会话接续参数无效".into());
        }
        let server = engine.server()?;
        conversations::sending::verify_product_handoff(engine, &backend.workspace, &server, &input.project_id, id)?;
        source["sourceProductThreadId"] = id.as_str().into();
    }
    let mut reply = open_project_draft(
        engine,
        &backend.workspace,
        &cwd,
        &input.project_id,
        &input.request_id,
        &source,
        &prompt,
        &materials,
    )?;
    let thread = reply["thread"]["id"].as_str().ok_or("商品会话未返回编号")?;
    grant_current_references(backend, thread, &reply["draftState"], &materials)?;
    product_scope(backend, &input.project_id, &cwd, &root)?;
    if let Some(name) = wanted.filter(|_| skill.is_none()) {
        reply["notice"] = format!("当前商品会话缺少已启用的 {name} 技能。").into();
    }
    Ok(reply)
}

fn grant_current_references(
    backend: &Backend,
    thread: &str,
    draft: &Value,
    original: &[Value],
) -> Result<(), String> {
    let Some(files) = draft["attachments"].as_array() else {
        return Ok(());
    };
    for file in files
        .iter()
        .filter(|file| file["type"] == "localImage" && original.contains(file))
    {
        let path = file["path"].as_str().ok_or("商品模板图片路径无效")?;
        backend
            .selected_images
            .issue(thread, Path::new(path))
            .map_err(|_| "商品会话已建立，部分模板预览未确认，请重试原请求")?;
    }
    Ok(())
}

fn selected_templates<'a>(
    groups: &'a [Group],
    requested: &[String],
) -> Result<Vec<&'a Template>, String> {
    let mut seen = HashSet::new();
    let mut images = Vec::new();
    for id in requested {
        if !seen.insert(id) {
            return Err("商品模板重复选择".into());
        }
        let group = groups
            .iter()
            .find(|group| group.first.id == *id)
            .ok_or("所选商品模板已变化，请刷新")?;
        images.extend(&group.images);
    }
    Ok(images)
}

fn template_draft(cwd: &Path) -> String {
    let root = cwd.join("商品");
    format!("我要创建可复用的商品图片模板。我会补充参考图、风格和版式要求。请先确认需求并展示样图，等我确认后再登记模板。商品图放在「{}」下的商品名和独立批次中，按主图、详情图、规格图分类。",root.display())
}

#[cfg(test)]
#[test]
fn products_conversation_expands_exact_original_template_group() {
    use super::template;
    let groups = [Group {
        first: template("college", "蓝黄学院", "/fixture/college.png".into(), false),
        images: vec![
            template(
                "college",
                "蓝黄学院 · 大字卡片",
                "/fixture/college.png".into(),
                false,
            ),
            template(
                "college-note",
                "蓝黄学院 · 便签拼贴",
                "/fixture/note.png".into(),
                false,
            ),
        ],
    }];
    let requested = ["college".into()];
    let images = selected_templates(&groups, &requested).unwrap();
    assert_eq!(
        images
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        vec!["college", "college-note"]
    );
    assert!(selected_templates(&groups, &["college-note".into()]).is_err());
    assert!(selected_templates(&groups, &["college".into(), "college".into()]).is_err());
    assert_eq!(Task::Drive.skill(), None);
    assert_eq!(Task::Upload.skill(), Some("xiaohongshu-product-upload"));
    assert_eq!(Task::Ops.skill(), Some("xiaohongshu-shop-ops"));
}

#[cfg(test)]
#[test]
fn sync_bundled_product_skills_copies_all_three_and_skips_pycache() {
    let dir = tempfile::tempdir().unwrap();
    let resources = dir.path().join("resources");
    let codex_home = dir.path().join("codex");
    for name in BUNDLED_PRODUCT_SKILLS {
        let base = resources.join("product-workspace/skills").join(name);
        std::fs::create_dir_all(base.join("runtime/__pycache__")).unwrap();
        std::fs::write(base.join("SKILL.md"), format!("name: {name}\n")).unwrap();
        std::fs::write(base.join("runtime/__pycache__/a.pyc"), b"pyc").unwrap();
    }
    sync_bundled_product_skills(&resources, &codex_home).unwrap();
    for name in BUNDLED_PRODUCT_SKILLS {
        assert_eq!(
            std::fs::read_to_string(codex_home.join("skills").join(name).join("SKILL.md")).unwrap(),
            format!("name: {name}\n")
        );
        assert!(!codex_home.join("skills").join(name).join("runtime/__pycache__").exists());
    }
}

#[cfg(test)]
#[test]
#[ignore = "requires the pinned bundled Codex runtime"]
fn products_conversation_opens_one_native_draft_on_retry() {
    use crate::{
        backend::{Engine, Server},
        codex::Runtime,
        profile::safe_subdir,
    };
    use std::{fs, path::PathBuf, sync::Mutex};

    let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app_data = safe_subdir(&root, "appData").unwrap();
    let codex_home = safe_subdir(&app_data, "codex").unwrap();
    let home = safe_subdir(&root, "home").unwrap();
    let renderer = safe_subdir(&root, "renderer").unwrap();
    fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
    fs::write(renderer.join("workbench.wasm"), []).unwrap();
    let skill = codex_home.join("skills/baidu-netdisk/SKILL.md");
    fs::create_dir_all(skill.parent().unwrap()).unwrap();
    fs::write(&skill, "---\nname: baidu-netdisk\ndescription: Fixture for a native product conversation.\n---\n\nRead the fixture.\n").unwrap();
    let server = Server::start(
        renderer,
        Engine {
            app_data,
            codex_home,
            home,
            runtime: Runtime::load(&resources).unwrap(),
            connection: Mutex::new(None),
        },
    )
    .unwrap();
    let backend = &server.backend;
    let workspace = backend.workspace.bootstrap().unwrap();
    let product = &workspace["businessWorkspaces"]["products"];
    let project = product["id"].as_str().unwrap();
    let request = Start {
        project_id: project.into(),
        request_id: uuid::Uuid::new_v4().to_string(),
        task: Task::Drive,
        template_ids: Vec::new(),
        source_thread_id: None,
    };
    let first = start(backend, request).unwrap();
    assert_eq!(first["link"]["cwd"], product["path"]);
    assert_eq!(first["link"]["rustReadOnly"], true);
    assert_eq!(first["link"]["rustProductTool"], true);
    assert_eq!(first["draftState"]["attachments"], json!([]));
    let replay = start(
        backend,
        Start {
            project_id: project.into(),
            request_id: first["link"]["historySource"]["submissionId"]
                .as_str()
                .unwrap()
                .into(),
            task: Task::Drive,
            template_ids: Vec::new(),
            source_thread_id: None,
        },
    )
    .unwrap();
    assert_eq!(first["thread"]["id"], replay["thread"]["id"]);
    assert_eq!(
        first["draftState"]["attachments"],
        replay["draftState"]["attachments"]
    );
}
