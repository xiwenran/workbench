use super::{echo_hooks, echo_rules, recovery};
use crate::{backend::Engine, codex::AppServer, workspace::Workspace};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) struct Policy {
    key: String,
    permissions: &'static str,
    reviewer: &'static str,
    controls: Value,
    model_preference: Value,
}

pub(crate) fn policy(workspace: &Workspace, link: &Value) -> Result<Policy, String> {
    if !recovery::ordinary_conversation(link)
        || !recovery::supported_legacy_link(link)
        || recovery::has_unresolved_operations(link)
    {
        return Err("该旧会话的规则或业务记录需要先处理，暂不能发送".into());
    }
    let id = link["threadId"].as_str().ok_or("原会话编号无效")?;
    let state = workspace.drafts().map_err(|error| error.to_string())?;
    let controls = &state[id]["controls"];
    let fields = controls.as_object().ok_or("该旧会话缺少原审批选择")?;
    let reviewer = match controls["approvalMode"].as_str() {
        Some("request") => "user",
        Some("auto") => "auto_review",
        _ => return Err("该旧会话的原审批方式尚未接入手动发送".into()),
    };
    let permissions = match fields.get("permissions") {
        None => ":workspace",
        Some(value) if value == ":workspace" => ":workspace",
        Some(value) if value == ":read-only" => ":read-only",
        _ => return Err("该旧会话的原访问权限尚未接入手动发送".into()),
    };
    let expected_provider = link["provider"].as_str().unwrap_or("openai");
    if fields
        .get("provider")
        .is_some_and(|value| value.as_str() != Some(expected_provider))
        || fields.get("mode").is_some_and(|mode| mode != "default")
        || fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "provider"
                    | "model"
                    | "effort"
                    | "mode"
                    | "serviceTier"
                    | "permissions"
                    | "approvalMode"
                    | "summary"
            )
        })
    {
        return Err("原会话的服务、模式或配置无法确认".into());
    }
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
        permissions,
        reviewer,
        controls: controls.clone(),
        model_preference,
    })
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
    policy.verify_reviewer(engine)?;
    recovery::verify_history_tools(engine, thread, link)?;
    echo_rules::instructions(engine, link)?;
    echo_hooks::verify_binding(engine, &link["cwd"], &link["echoHooks"])?;
    Ok(policy)
}

impl Policy {
    pub(crate) fn summary(&self) -> Value {
        json!({"key":self.key,"permissions":self.permissions,"approvalMode":self.controls["approvalMode"]})
    }

    pub(super) fn key(&self) -> &str {
        &self.key
    }

    pub(super) fn prepare(
        &self,
        engine: &Engine,
        server: &AppServer,
        thread: &Value,
        link: &Value,
    ) -> Result<Value, String> {
        if !recovery::supports_runtime(engine) || !recovery::matches_thread(thread, link) {
            return Err("旧会话与原生引擎的归属无法确认".into());
        }
        self.verify_reviewer(engine)?;
        let id = thread["id"].as_str().ok_or("原会话编号无效")?;
        let cwd = thread["cwd"].as_str().ok_or("原会话工作目录无效")?;
        let instructions = echo_rules::instructions(engine, link)?;
        recovery::verify_history_tools(engine, thread, link)?;
        let profiles = server.request("permissionProfile/list", json!({"cwd":cwd}))?;
        if !profiles["data"].as_array().is_some_and(|data| {
            data.iter()
                .any(|profile| profile["id"] == self.permissions && profile["allowed"] == true)
        }) {
            return Err("当前原生引擎不允许旧会话使用原访问权限".into());
        }
        let mut turn = json!({"permissions":self.permissions,"approvalPolicy":"on-request","approvalsReviewer":self.reviewer});
        self.apply_execution(engine, &mut turn)?;
        let config = server.request("config/read", json!({"cwd":cwd,"includeLayers":true}))?;
        let mut config = recovery::recovery_config(server, &config["config"], false)?;
        echo_hooks::configure(engine, server, cwd, &mut config, &link["echoHooks"])?;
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
        let resumed = server.request("thread/resume", params)?;
        if !recovery::matches_thread(&resumed["thread"], link)
            || !recovery::idle(&resumed["thread"])
            || resumed["sandbox"]["type"] != "readOnly"
            || resumed["sandbox"]["networkAccess"] != false
            || resumed["approvalPolicy"] != "on-request"
            || !(resumed["approvalsReviewer"] == self.reviewer
                || self.reviewer == "auto_review"
                    && resumed["approvalsReviewer"] == "guardian_subagent")
        {
            return Err("原生引擎未确认旧会话的加载权限".into());
        }
        if self.controls["mode"] == "default" {
            let model = turn["model"]
                .as_str()
                .or_else(|| resumed["model"].as_str())
                .ok_or("无法确认原会话当前模型")?;
            let effort = turn["effort"]
                .as_str()
                .or_else(|| resumed["reasoningEffort"].as_str());
            turn["collaborationMode"] = json!({"mode":"default","settings":{"model":model,"reasoning_effort":effort,"developer_instructions":null}});
        }
        if let Some(instructions) = instructions {
            echo_rules::attach_turn_context(&mut turn, &instructions);
        }
        recovery::verify_history_tools(engine, &resumed["thread"], link)?;
        Ok(turn)
    }

    fn verify_reviewer(&self, engine: &Engine) -> Result<(), String> {
        if self.reviewer == "user" {
            return Ok(());
        }
        let requirements = super::actions::approval_requirements(engine)?;
        if requirements["allowedApprovalPolicies"]
            .as_array()
            .is_some_and(|policies| !policies.iter().any(|policy| policy == "on-request"))
            || requirements["allowedApprovalsReviewers"]
                .as_array()
                .is_some_and(|reviewers| {
                    !reviewers.iter().any(|reviewer| {
                        matches!(reviewer.as_str(), Some("auto_review" | "guardian_subagent"))
                    })
                })
        {
            return Err("当前引擎配置禁止原会话使用「帮我批准」".into());
        }
        Ok(())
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
