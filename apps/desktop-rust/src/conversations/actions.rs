use super::{index, plugins, public_value};
use crate::backend::Engine;
use serde_json::{json, Value};
use std::path::Path;

pub fn capabilities() -> Value {
    json!({"actions":[
        {"id":"rename","group":"会话","label":"重命名","thread":true,
         "fields":[{"key":"name","label":"会话名称","required":true}]},
        {"id":"archive","group":"会话","label":"归档会话","thread":true,"idle":true,
         "confirm":"归档当前会话及其原生子线程，之后可从归档记录恢复。"},
        {"id":"restore","group":"会话","label":"恢复归档","thread":true}
    ]})
}

pub fn approval_requirements(engine: &Engine) -> Result<Value, String> {
    let response = engine.request("configRequirements/read", json!({}))?;
    let requirements = response
        .get("requirements")
        .filter(|value| value.is_null() || value.is_object())
        .ok_or("无法确认原生审批要求")?;
    let policies = &requirements["allowedApprovalPolicies"];
    let reviewers = &requirements["allowedApprovalsReviewers"];
    if !(policies.is_null() || policies.is_array())
        || !(reviewers.is_null()
            || reviewers
                .as_array()
                .is_some_and(|entries| entries.iter().all(Value::is_string)))
    {
        return Err("原生审批要求格式无效".into());
    }
    let auto = policies.as_array().is_none_or(|policies| policies.iter().any(|policy| policy == "on-request"))
        && reviewers.as_array().is_none_or(|reviewers| reviewers.iter().any(reviewer_is_auto));
    Ok(json!({"allowedApprovalPolicies":policies,"allowedApprovalsReviewers":reviewers,"canAutoReview":auto}))
}

pub(super) fn reviewer_is_auto(value: &Value) -> bool {
    matches!(value.as_str(), Some("auto_review" | "guardian_subagent"))
}

pub(super) fn require_auto_review(engine: &Engine) -> Result<(), String> {
    if approval_requirements(engine)?["canAutoReview"] != true {
        return Err("当前原生引擎不允许使用「帮我批准」".into());
    }
    Ok(())
}

pub fn manage(engine: &Engine, id: &str, action: &str, input: Value) -> Result<Value, String> {
    if id == "global" {
        if action == "permissions" {
            let cwd = input["cwd"].as_str().filter(|cwd| Path::new(cwd).is_absolute() && Path::new(cwd).is_dir())
                .ok_or("请选择可用的工作目录")?;
            let response = engine.request("permissionProfile/list", json!({"cwd":cwd}))?;
            let data = response["data"].as_array().ok_or("原生权限目录不可用")?.iter()
                .filter(|item| matches!(item["id"].as_str(), Some(":read-only" | ":workspace")))
                .cloned().collect::<Vec<_>>();
            return Ok(json!({"data":data}));
        }
        return plugins::manage(engine, action, &input);
    }
    let fields = input.as_object().ok_or("会话操作参数无效")?;
    if fields
        .keys()
        .any(|key| key != "confirmed" && !(action == "rename" && key == "name"))
    {
        return Err("会话操作包含不支持的字段".into());
    }
    let mut params = json!({"threadId":id});
    let method = match action {
        "rename" => {
            let name = input["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty() && name.encode_utf16().count() <= 100_000)
                .ok_or("会话名称无效")?;
            params["name"] = name.into();
            "thread/name/set"
        }
        "archive" if input["confirmed"] == true => "thread/archive",
        "archive" => return Err("需要明确确认此操作的影响".into()),
        "restore" => "thread/unarchive",
        _ => return Err("此原生会话操作尚未登记".into()),
    };
    let links = index::links(engine)?;
    if let Some(link) = links.get(id) {
        if [
            "controllerContinuation",
            "hostTask",
            "collaboration",
            "chatAnalysis",
        ]
        .iter()
        .any(|key| !link[*key].is_null())
        {
            return Err("此会话由专用流程管理，不能执行此原生写操作".into());
        }
    }
    let current = engine.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    let thread = &current["thread"];
    let home = dunce::canonicalize(&engine.codex_home).map_err(|_| "无法确认独立引擎目录")?;
    let path = thread["path"]
        .as_str()
        .and_then(|path| dunce::canonicalize(Path::new(path)).ok());
    if thread["id"] != id
        || !path.is_some_and(|path| path != home && path.starts_with(&home) && path.is_file())
    {
        return Err("只能管理工作台独立引擎中的原生记录".into());
    }
    if action == "archive" {
        let recent = engine.request(
            "thread/turns/list",
            json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"notLoaded"}),
        )?;
        let turns = recent["data"].as_array().ok_or("无法确认会话回合状态")?;
        if thread["status"] == "active"
            || thread["status"]["type"] == "active"
            || turns
                .first()
                .is_some_and(|turn| turn["status"] == "inProgress")
        {
            return Err("请先停止或等待本轮完成".into());
        }
    }
    engine
        .request(method, params)
        .map(|value| public_value(&value, 0))
}
