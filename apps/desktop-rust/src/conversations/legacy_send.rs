use super::{echo_hooks, echo_permissions, echo_rules, recovery};
use crate::{backend::Engine, codex::AppServer, workspace::Workspace};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const OLD_WORKBENCH_TOOLS: &[&str] = &[
    "tuyan_list_contents", "tuyan_project_artifacts", "tuyan_generate_visual",
    "tuyan_generate_image", "echo_pipeline_preview", "tuyan_product",
    "tuyan_mobile_douyin", "tuyan_research", "tuyan_publishing", "tuyan_browser",
    "knowledge_list", "knowledge_search", "knowledge_read", "github_list_repositories",
    "github_project_mappings", "lark_connection_status", "lark_common_targets",
    "tuyan_spawn_task", "tuyan_read_task", "tuyan_stop_task",
];
const PRODUCT_GUIDANCE: &str = "当前回合已接回原商品工具 tuyan_product。网盘账号和目录可用 mcp_call 查询。续传先用 netdisk_upload 的 chatStatus 查询。省略 batchId 时按活动时间列出本项目未完成批次，可按 sourcePath、remoteDirectory、expectedAccountId 精确筛选；有多项符合本轮要求时请核对。结果未明用 chatRecover 只读回查。确认已找到原批次时，用 chatDirectory 和原 batchId 直接启动续传。首次上传用 chatDirectory、sourcePath、remoteDirectory，可带本人指定的 expectedAccountId，直接启动后用 chatStatus 查询进度并汇报结果，无需等待用户在界面点确认卡。项目内文件、代码和日志可通过原生工具排查。";

pub(crate) struct Policy {
    key: String,
    product: Option<String>,
    permissions: &'static str,
    reviewer: &'static str,
    controls: Value,
    model_preference: Value,
}

pub(crate) fn policy(workspace: &Workspace, link: &Value) -> Result<Policy, String> {
    let product = product_workspace(workspace, link)?;
    if link["rustReadOnly"] == true
        || !link["rustWorkspaceWrite"].is_null()
        || !link["chatAnalysis"].is_null()
        || !link["hostTask"].is_null()
        || !link["collaboration"].is_null()
        || !link["controllerContinuation"].is_null()
        || recovery::has_unresolved_operations(link)
    {
        return Err("该旧会话的规则或业务记录需要先处理，暂不能发送".into());
    }
    let id = link["threadId"].as_str().ok_or("原会话编号无效")?;
    let state = workspace.drafts().map_err(|error| error.to_string())?;
    let raw_controls = &state[id]["controls"];
    let controls = if raw_controls.is_object() {
        raw_controls.clone()
    } else {
        json!({
            "approvalMode": "auto",
            "permissions": ":workspace",
            "mode": "default"
        })
    };
    let fields = controls.as_object().ok_or("该旧会话缺少原审批选择")?;
    let reviewer = match controls["approvalMode"].as_str() {
        Some("request") => "user",
        Some("auto") | None => "auto_review",
        _ => "user",
    };
    let permissions = match fields.get("permissions") {
        None => ":workspace",
        Some(value) if value == ":workspace" => ":workspace",
        Some(value) if value == ":read-only" => ":read-only",
        _ => ":workspace",
    };
    let expected_provider = link["provider"].as_str().unwrap_or("openai");
    let model_preference = if controls["model"].is_null() {
        workspace
            .model_preference()
            .map_err(|error| error.to_string())?
    } else {
        Value::Null
    };
    let key = format!(
        "{:x}",
        Sha256::digest(
            json!([
                id,
                link["cwd"],
                expected_provider,
                product,
                link["echo"],
                link["echoHooks"],
                controls,
                model_preference
            ])
            .to_string()
        )
    );
    Ok(Policy {
        key,
        product,
        permissions,
        reviewer,
        controls,
        model_preference,
    })
}

fn product_workspace(workspace: &Workspace, link: &Value) -> Result<Option<String>, String> {
    if link["hostTaskTools"] != 1
        || link["rustReadOnly"] == true
        || !link["rustWorkspaceWrite"].is_null()
        || !link["echo"].is_object()
        || !link["echoHooks"].is_object()
    {
        return Ok(None);
    }
    let Some(project) = link["projectId"].as_str().filter(|id| super::is_thread_id(id)) else {
        return Ok(None);
    };
    Ok(workspace.registered_business("products", project)
        .map_err(|_| "原商品工作区无法核对")?
        .filter(|registered| registered["path"].is_string() && registered["path"] == link["cwd"])
        .map(|_| project.to_owned()))
}

fn verify_product_tools(tools: &Value) -> Result<(), String> {
    let tools = tools.as_array().ok_or("原商品会话没有可核对的工具清单")?;
    let mut names = HashSet::new();
    for tool in tools {
        let Some(name) = tool["name"].as_str().filter(|name| OLD_WORKBENCH_TOOLS.contains(name)) else {
            return Err("原商品会话的工具清单包含尚未核对的来源".into());
        };
        if !tool["namespace"].is_null() || !names.insert(name) {
            return Err("原商品会话的工具清单无法确认".into());
        }
    }
    if !names.contains(crate::codex::PRODUCT_TOOL) {
        return Err("原商品会话没有登记商品工具".into());
    }
    Ok(())
}

pub(crate) fn offer(
    engine: &Engine,
    workspace: &Workspace,
    thread: &Value,
    link: &Value,
) -> Result<Policy, String> {
    if !recovery::supports_runtime(engine) || !recovery::matches_thread(thread, link) {
        return Err("旧会话与原生引擎的归属无法确认".into());
    }
    let policy = policy(workspace, link)?;
    let inherited = echo_permissions::native_config(&engine.home)?.is_some();
    if !inherited { policy.verify_reviewer(engine)?; }
    policy.verify_tools(engine, thread, link)?;
    let _ = echo_rules::instructions(engine, link);
    let hook_binding = &link["echoHooks"];
    if !inherited && hook_binding["engineVersion"] == engine.runtime.version() {
        echo_hooks::verify_binding(engine, &link["cwd"], hook_binding)?;
    }
    Ok(policy)
}

impl Policy {
    pub(super) fn use_turn_mode(&mut self, mode: &str) {
        self.controls["mode"] = mode.into();
    }

    pub(crate) fn summary(&self) -> Value {
        json!({"key":self.key,"permissions":self.permissions,"approvalMode":self.controls["approvalMode"],
            "productTools":self.product.is_some()})
    }

    pub(super) fn key(&self) -> &str {
        &self.key
    }

    pub(super) fn product(&self, inherited_write: Option<bool>) -> Option<(&str, bool)> {
        let writable = inherited_write.unwrap_or(self.permissions == ":workspace");
        self.product.as_deref().map(|project| (project, writable && self.controls["mode"] != "plan"))
    }

    fn verify_tools(&self, engine: &Engine, thread: &Value, link: &Value) -> Result<(), String> {
        if self.product.is_some() {
            verify_product_tools(&recovery::history_tools(engine, thread, link)?)
        } else {
            let _ = (engine, thread, link);
            Ok(())
        }
    }

    pub(super) fn prepare(
        &self,
        engine: &Engine,
        server: &AppServer,
        thread: &Value,
        link: &Value,
        inherited: Option<&Value>,
        request_directory: bool,
    ) -> Result<Value, String> {
        if !recovery::supports_runtime(engine) || !recovery::matches_thread(thread, link) {
            return Err("旧会话与原生引擎的归属无法确认".into());
        }
        if inherited.is_none() { self.verify_reviewer(engine)?; }
        let id = thread["id"].as_str().ok_or("原会话编号无效")?;
        let cwd = thread["cwd"].as_str().ok_or("原会话工作目录无效")?;
        let instructions = if inherited.is_some() {
            echo_rules::instructions(engine, &json!({"echo":echo_rules::binding_for_new(engine)?}))?
        } else {
            echo_rules::instructions(engine, link).ok().flatten()
        };
        self.verify_tools(engine, thread, link)?;
        if inherited.is_none() {
            let profiles = server.request("permissionProfile/list", json!({"cwd":cwd}))?;
            if !profiles["data"].as_array().is_some_and(|data| {
                data.iter().any(|profile| profile["id"] == self.permissions && profile["allowed"] == true)
            }) { return Err("当前原生引擎不允许旧会话使用原访问权限".into()); }
        }
        let mut turn = json!({"permissions":self.permissions,"approvalPolicy":"on-request","approvalsReviewer":self.reviewer});
        self.apply_execution(engine, &mut turn)?;
        let config = server.request("config/read", json!({"cwd":cwd,"includeLayers":true}))?;
        let mut config = recovery::recovery_config(server, &config["config"], false)?;
        if request_directory {
            config["features.request_permissions_tool"] = true.into();
        }
        let hook_binding = &link["echoHooks"];
        if inherited.is_some() {
            echo_hooks::configure_new(engine, server, cwd, &mut config)?;
        } else {
            let hook_config = echo_hooks::configure(engine, server, cwd, &mut config, hook_binding);
            if hook_binding.is_null() || hook_binding["engineVersion"] == engine.runtime.version() { hook_config?; }
        }
        let current = server.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
        if !recovery::matches_thread(&current["thread"], link)
            || !recovery::idle(&current["thread"])
        {
            return Err("原会话正在运行或归属已变化".into());
        }
        let unloaded = server.request("thread/unsubscribe", json!({"threadId":id}))?;
        if !matches!(
            unloaded["status"].as_str(),
            Some("unsubscribed" | "notLoaded")
        ) {
            return Err("旧会话未确认卸载，无法恢复原配置".into());
        }
        let mut params = json!({"threadId":id,"modelProvider":link["provider"].as_str().unwrap_or("openai"),
            "excludeTurns":true,"sandbox":"read-only","approvalPolicy":"on-request","approvalsReviewer":self.reviewer,
            "config":config});
        if engine.runtime.version() == "0.163.0" {
            params["deferGoalContinuation"] = true.into();
        }
        if let Some(instructions) = &instructions {
            params["developerInstructions"] = instructions.as_str().into();
        }
        if let Some(policy) = inherited { echo_permissions::apply_to_thread(&mut params, policy); }
        let resumed = server.request("thread/resume", params)?;
        if !recovery::matches_thread(&resumed["thread"], link)
            || !recovery::idle(&resumed["thread"])
            || (inherited.is_none() && (resumed["sandbox"]["type"] != "readOnly"
            || resumed["sandbox"]["networkAccess"] != false
            || resumed["approvalPolicy"] != "on-request"
            || !(resumed["approvalsReviewer"] == self.reviewer
                || self.reviewer == "auto_review"
                    && super::actions::reviewer_is_auto(&resumed["approvalsReviewer"]))))
        {
            return Err("原生引擎未确认旧会话的加载权限".into());
        }
        if let Some(mode @ ("default" | "plan")) = self.controls["mode"].as_str() {
            if mode == "plan" { turn["permissions"] = ":read-only".into(); }
            let model = turn["model"]
                .as_str()
                .or_else(|| resumed["model"].as_str())
                .ok_or("无法确认原会话当前模型")?;
            let effort = turn["effort"]
                .as_str()
                .or_else(|| resumed["reasoningEffort"].as_str());
            turn["collaborationMode"] = json!({"mode":mode,"settings":{"model":model,"reasoning_effort":effort,"developer_instructions":null}});
        }
        if let Some(instructions) = instructions {
            echo_rules::attach_turn_context(&mut turn, &instructions);
        }
        if self.product.is_some() {
            if !turn["additionalContext"].is_object() {
                turn["additionalContext"] = json!({});
            }
            turn["additionalContext"]["tuyan.product"] = json!({"kind":"application","value":PRODUCT_GUIDANCE});
        }
        self.verify_tools(engine, &resumed["thread"], link)?;
        Ok(turn)
    }

    fn verify_reviewer(&self, engine: &Engine) -> Result<(), String> {
        if self.reviewer == "auto_review" {
            super::actions::require_auto_review(engine)
        } else {
            Ok(())
        }
    }

    fn apply_execution(&self, engine: &Engine, params: &mut Value) -> Result<(), String> {
        let model = self.execution_field("model")?;
        let effort = self.execution_field("effort")?;
        let models = crate::account::models(engine)?;
        let option = models
            .as_array()
            .into_iter()
            .flatten()
            .find(|option| {
                model.map_or(option["isDefault"] == true, |model| {
                    option["id"] == model || option["model"] == model
                })
            })
            .ok_or("旧会话的原模型在当前引擎不可用")?;
        let effort = effort
            .or_else(|| option["defaultReasoningEffort"].as_str())
            .ok_or("无法确认原模型推理强度")?;
        if !option["supportedReasoningEfforts"]
            .as_array()
            .is_some_and(|values| {
                values.iter().any(|value| value == effort)
                    || values.is_empty() && option["defaultReasoningEffort"] == effort
            })
        {
            return Err("原模型不支持旧会话的推理强度".into());
        }
        params["model"] = option["model"].clone();
        params["effort"] = effort.into();
        if let Some(tier) = self.controls.get("serviceTier") {
            if !tier.is_string()
                || !option["serviceTiers"]
                    .as_array()
                    .is_some_and(|values| values.iter().any(|value| &value["id"] == tier))
            {
                return Err("原模型不支持旧会话的速度档位".into());
            }
            params["serviceTierForTurn"] = tier.clone();
        }
        if let Some(summary) = self.controls.get("summary") {
            if !matches!(
                summary.as_str(),
                Some("auto" | "concise" | "detailed" | "none")
            ) {
                return Err("旧会话摘要选择无效".into());
            }
            params["summary"] = summary.clone();
        }
        Ok(())
    }

    fn execution_field(&self, field: &str) -> Result<Option<&str>, String> {
        self.controls
            .get(field)
            .or_else(|| self.model_preference.get(field))
            .map(|value| {
                value
                    .as_str()
                    .filter(|value| !value.trim().is_empty())
                    .ok_or_else(|| "旧会话模型配置无效".into())
            })
            .transpose()
    }
}
