use crate::{
    backend::Engine,
    conversations::sending::open_project_draft,
    visual_catalog,
    workspace::{history, Workspace},
};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub(crate) fn catalog(skill: &str) -> Result<&'static Value, String> {
    visual_catalog::find(skill).ok_or_else(|| "此图片创作类型不可用".into())
}

pub(crate) fn settings(input: &Value) -> Result<Value, String> {
    let skill = input["skillName"].as_str().ok_or("请选择图片创作类型")?;
    let catalog = catalog(skill)?;
    let dimensions = input["dimensions"]
        .as_object()
        .ok_or("图片风格参数格式无效")?;
    let choices = catalog["dimensions"]
        .as_array()
        .ok_or("图片模板参数不可用")?;
    let mut selected = Map::new();
    for (key, value) in dimensions {
        let valid = choices
            .iter()
            .find(|dimension| dimension["key"] == *key)
            .and_then(|dimension| dimension["options"].as_array())
            .is_some_and(|options| {
                value.is_string() && options.iter().any(|option| &option["value"] == value)
            });
        if !valid {
            return Err("图片风格参数已不可用，请重新选择".into());
        }
        selected.insert(key.clone(), value.clone());
    }
    let aspect = input["aspectRatio"].as_str().ok_or("请选择画幅")?;
    if !catalog["aspectRatios"]
        .as_array()
        .is_some_and(|ratios| ratios.iter().any(|item| item["value"] == aspect))
    {
        return Err("当前模板不支持所选画幅".into());
    }
    let source_mode = input["sourceMode"]
        .as_str()
        .filter(|mode| matches!(*mode, "project" | "paste"))
        .ok_or("正文来源无效")?;
    let source = input["sourceText"]
        .as_str()
        .filter(|text| text.encode_utf16().count() <= 250_000)
        .ok_or("正文无法读取或超出长度限制")?;
    let extra = input["extraRequirements"]
        .as_str()
        .filter(|text| text.len() <= 64 * 1024)
        .ok_or("补充要求无法读取或超出长度限制")?;
    Ok(
        json!({"skillName":skill,"dimensions":selected,"aspectRatio":aspect,
        "sourceMode":source_mode,"sourceText":source,"extraRequirements":extra}),
    )
}

pub(crate) fn restore(workspace: &Workspace, project: &str, id: &str) -> Result<Value, String> {
    let origin =
        history::visual_origin(workspace, project, id).map_err(|error| error.to_string())?;
    Ok(json!({"item":origin.item,"settings":origin.settings,"notice":origin.settings_notice}))
}

pub(crate) fn start(
    engine: &Engine,
    workspace: &Workspace,
    input: &Value,
) -> Result<Value, String> {
    let fields = input.as_object().ok_or("图片创作请求格式无效")?;
    if fields
        .keys()
        .any(|key| !matches!(key.as_str(), "requestId" | "settings" | "origin"))
    {
        return Err("图片创作请求格式无效".into());
    }
    let request = input["requestId"].as_str().ok_or("图片创作请求编号无效")?;
    let mut settings = settings(&input["settings"])?;
    let (project, cwd, files, history_id) = if let Some(origin) = input.get("origin") {
        let project = origin["projectId"].as_str().ok_or("原成品项目编号无效")?;
        let id = origin["id"].as_str().ok_or("原成品编号无效")?;
        let data =
            history::visual_origin(workspace, project, id).map_err(|error| error.to_string())?;
        (data.project, data.cwd, data.attachments, Some(id))
    } else {
        let (project, cwd) =
            history::visual_work_directory(workspace).map_err(|error| error.to_string())?;
        (project, cwd, Vec::new(), None)
    };
    if settings["sourceMode"] == "project"
        && settings["sourceText"]
            .as_str()
            .is_some_and(|text| text.trim().is_empty())
    {
        settings["sourceText"] = history::visual_text(&cwd)
            .map_err(|error| error.to_string())?
            .into();
    }
    let prompt = draft_prompt(&settings, history_id.is_some())?;
    let hash = format!("{:x}", Sha256::digest(settings.to_string().as_bytes()));
    crate::visual_output::remember_settings(engine, request, &settings)?;
    let provenance = json!({"itemId":history_id,"visual":{
        "skillName":settings["skillName"],"dimensions":settings["dimensions"],
        "aspectRatio":settings["aspectRatio"],"sourceMode":settings["sourceMode"],"settingsDigest":hash,
    }});
    open_project_draft(
        engine,
        workspace,
        &cwd,
        &project,
        request,
        &provenance,
        &prompt,
        &files,
    )
}

fn draft_prompt(settings: &Value, editing: bool) -> Result<String, String> {
    let catalog = catalog(settings["skillName"].as_str().ok_or("图片创作类型不可用")?)?;
    let title = catalog["displayName"]
        .as_str()
        .ok_or("图片创作类型不可用")?;
    let task = if editing {
        format!("继续编辑附件中的{title}。")
    } else {
        format!("请制作{title}。")
    };
    let mut parts = vec![
        task,
        catalog["inlineBasePrompt"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
    ];
    for dimension in catalog["dimensions"].as_array().into_iter().flatten() {
        let Some(key) = dimension["key"].as_str() else {
            continue;
        };
        let value = settings["dimensions"][key].as_str().or_else(|| {
            (key == "density")
                .then(|| dimension["default"].as_str())
                .flatten()
        });
        let option = value.and_then(|value| {
            dimension["options"]
                .as_array()?
                .iter()
                .find(|item| item["value"] == value)
        });
        if let Some(option) = option {
            parts.push(format!(
                "{}：{}。{}",
                dimension["label"].as_str().unwrap_or(key),
                option["label"].as_str().unwrap_or_default(),
                option["description"].as_str().unwrap_or_default()
            ));
        }
    }
    parts.push(format!(
        "画幅比例：{}",
        settings["aspectRatio"].as_str().unwrap_or_default()
    ));
    if let Some(source) = settings["sourceText"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
    {
        parts.push(format!("参考正文\n{source}"));
    }
    if let Some(extra) = settings["extraRequirements"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
    {
        parts.push(format!("补充要求\n{extra}"));
    }
    parts.push(
        "使用内置图片能力生成实际图片。结合本轮消息和附件，核对图中内容与原材料一致。".into(),
    );
    let prompt = parts.join("\n\n");
    if prompt.encode_utf16().count() > 250_000 {
        return Err("图片创作草稿超出长度限制，请缩短正文".into());
    }
    Ok(prompt)
}
