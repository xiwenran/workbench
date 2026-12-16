use super::{echo_hooks, echo_permissions, echo_rules, index, is_thread_id, legacy_send, public_value};
use crate::{
    backend::Engine,
    codex::{AppServer, OwnedTurn},
    file_identity::Identity,
    workspace::{write_json, Workspace},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

pub const QUEUE_UNCONFIRMED: &str = "待发送消息的提交状态未确认，请核对原会话";
pub const LEGACY_POLICY_CHANGED: &str = "旧会话权限选择已变化，请刷新会话后确认再发送";

#[path = "../backend/knowledge_ingest/conversation.rs"]
mod knowledge_ingest;
pub(crate) use knowledge_ingest::{open_knowledge_preparation, read_knowledge_preparation, PreparationKind};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    ReadOnly,
    Request,
    Auto,
}

impl Access {
    fn approval(self) -> &'static str {
        if self == Self::ReadOnly { "never" } else { "on-request" }
    }

    fn reviewer(self) -> &'static str {
        if self == Self::Auto { "auto_review" } else { "user" }
    }

    fn verify_available(self, engine: &Engine) -> Result<(), String> {
        if self == Self::Auto { super::actions::require_auto_review(engine) } else { Ok(()) }
    }
}

pub(crate) fn requested_access(input: &Value) -> Result<Access, String> {
    match (input.get("access").map(Value::as_str), input.get("approvalMode").map(Value::as_str)) {
        (None | Some(Some("read-only")), None) => Ok(Access::ReadOnly),
        (Some(Some("workspace")), None | Some(Some("request"))) => Ok(Access::Request),
        (Some(Some("workspace")), Some(Some("auto"))) => Ok(Access::Auto),
        _ => Err("会话访问范围或审批方式无效".into()),
    }
}

pub fn create(engine: &Engine, workspace: &Workspace, input: &Value, selected: Option<&Identity>) -> Result<Value, String> {
    require_fields(input, &["cwd", "projectId", "access", "approvalMode", "provider"])?;
    let access = requested_access(input)?;
    let cwd = input["cwd"]
        .as_str()
        .filter(|path| Path::new(path).is_absolute())
        .ok_or("工作目录必须是绝对路径")?;
    let cwd = dunce::canonicalize(cwd).map_err(|_| "工作目录不可用")?;
    if !cwd.is_dir() {
        return Err("工作目录不可用".into());
    }
    let path_matches = |item: &Value, field: &str| {
        item[field]
            .as_str()
            .and_then(|path| dunce::canonicalize(path).ok())
            .as_ref()
            == Some(&cwd)
    };
    let requested_project = input.get("projectId").map(|value| value.as_str().ok_or("项目编号无效")).transpose()?;
    let business = workspace.conversation_business(&cwd, requested_project).map_err(|error| error.to_string())?;
    if let Some(project) = input.get("projectId") {
        if !project.is_string()
            || (business.is_none() && !workspace
                .projects()
                .map_err(|error| error.to_string())?
                .iter()
                .any(|item| &item["id"] == project && path_matches(item, "path")))
        {
            return Err("项目和工作目录不匹配".into());
        }
    } else if business.is_none() {
        let is_storage_root = dunce::canonicalize(workspace.project_storage_root())
            .ok()
            .as_ref()
            == Some(&cwd);
        if !is_storage_root {
            let registered = workspace.directories().map_err(|error| error.to_string())?;
            if !registered["directories"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|item| item["status"] == "available" && path_matches(item, "cwd"))
            {
                return Err("请先登记工作目录".into());
            }
        }
    }
    let project = business.as_ref().map(|(_, id)| id.as_str()).or(requested_project);
    let provider = input.get("provider").map(|value| value.as_str().filter(|provider| matches!(*provider, "openai" | "deepseek" | "gemini"))
        .ok_or("AI 服务选择无效")).transpose()?;
    create_resolved(engine, &cwd, project, None, false, false, access, selected, provider)
}

pub(crate) fn continue_from_history(
    engine: &Engine,
    workspace: &Workspace,
    cwd: &Path,
    project: &str,
    item: &str,
    submission: &str,
    attachment: Value,
) -> Result<Value, String> {
    open_project_draft(engine, workspace, cwd, project, submission, &json!({"itemId":item}), "", &[attachment])
}

pub(crate) fn open_project_draft(
    engine: &Engine,
    workspace: &Workspace,
    cwd: &Path,
    project: &str,
    submission: &str,
    source: &Value,
    text: &str,
    attachments: &[Value],
) -> Result<Value, String> {
    let mut reply = open_project_workflow(engine, cwd, project, submission, source)?;
    let thread = reply["thread"]["id"].as_str().filter(|id| is_thread_id(id)).ok_or("编辑会话编号无效")?;
    let stored = workspace.drafts().map_err(|error| error.to_string())?;
    let draft = if let Some(existing) = stored.get(thread) {
        existing.clone()
    } else {
        let result = workspace.patch_draft_text(thread, "", text, Some((&[], attachments)), None)
            .map_err(|error| error.to_string())?;
        if result["saved"] != true {
            return Err("会话已创建，所选成品尚未加入草稿，请重试".into());
        }
        json!({"draft":text,"attachments":attachments})
    };
    reply["draftState"] = draft;
    Ok(reply)
}

pub(crate) fn open_project_workflow(
    engine: &Engine,
    cwd: &Path,
    project: &str,
    submission: &str,
    source: &Value,
) -> Result<Value, String> {
    if !is_thread_id(submission) {
        return Err("继续编辑请求编号无效".into());
    }
    let mut origin = source.clone();
    origin["projectId"] = project.into();
    origin["submissionId"] = submission.into();
    let existing = index::records(engine)?.into_iter()
        .find(|record| record["historySource"]["submissionId"] == submission);
    if let Some(link) = existing {
        if link["historySource"] != origin || link["cwd"] != json!(cwd) || !plain_managed(&link) {
            return Err("继续编辑请求已用于另一份成品".into());
        }
        let thread = link["threadId"].as_str().filter(|id| is_thread_id(id)).ok_or("编辑会话编号无效")?;
        let server = engine.server()?;
        Ok(json!({"thread":read_linked_thread(&server, thread, &link)?,"link":link}))
    } else {
        create_resolved(engine, cwd, Some(project), Some(origin), false, false, Access::ReadOnly, None, None)
    }
}

fn create_resolved(engine: &Engine, cwd: &Path, project: Option<&str>, history_source: Option<Value>, _publishing: bool, _research: bool, access: Access, selected: Option<&Identity>, provider: Option<&str>) -> Result<Value, String> {
    let mobile_tool = history_source.as_ref().and_then(mobile_note_id).is_some();
    let inherited = if mobile_tool { None } else { echo_permissions::native_config(&engine.home)? };
    let write = if let Some(policy) = &inherited {
        access != Access::ReadOnly || echo_permissions::allows_workspace_write(policy)
    } else {
        access.verify_available(engine)?;
        access != Access::ReadOnly
    };
    let identity = match selected {
        Some(identity) => Some(identity.clone()),
        None if write => {
            let file = crate::file_identity::open_read_only(cwd).map_err(|_| "工作目录暂不可用")?;
            Some(crate::file_identity::identify(&file).map_err(|_| "无法确认工作目录身份")?)
        }
        None => None,
    };
    let verify_directory = || {
        if identity.as_ref().is_some_and(|id| !crate::file_identity::matches_directory(cwd, id)) {
            return Err("工作目录已变化，请刷新后重试");
        }
        Ok(())
    };
    verify_directory()?;
    let mut records = index::records(engine)?;
    let server = engine.server()?;
    // Native goal continuations can start a turn outside the workbench's mutation lock.
    // Keep them disabled until interrupt can target a turn atomically across that boundary.
    let chosen_provider: Option<(&'static str, String, String)> = match provider {
        Some("openai") => None,
        Some("deepseek") => {
            let choice = crate::backend::ai_providers::resolve_deepseek_execution(&engine.app_data, None)?;
            Some((
                "deepseek",
                choice["model"].as_str().ok_or("DeepSeek 模型无效")?.to_owned(),
                choice["effort"].as_str().ok_or("DeepSeek 思考强度无效")?.to_owned(),
            ))
        }
        Some("gemini") => {
            let choice = crate::backend::ai_providers::resolve_gemini_execution(&engine.app_data, None)?;
            Some((
                "gemini",
                choice["model"].as_str().ok_or("Google Gemini 模型无效")?.to_owned(),
                choice["effort"].as_str().ok_or("Google Gemini 思考强度无效")?.to_owned(),
            ))
        }
        _ => {
            if let Some((m, e)) = crate::backend::ai_providers::active_default_gemini(&engine.app_data) {
                Some(("gemini", m, e))
            } else if let Some((m, e)) = crate::backend::ai_providers::active_default_deepseek(&engine.app_data) {
                Some(("deepseek", m, e))
            } else {
                None
            }
        }
    };
    let mut input = if let Some((provider_id, ref custom_model, ref custom_effort)) = chosen_provider {
        let mut cfg = if provider_id == "gemini" {
            crate::backend::ai_providers::gemini_thread_config(&engine.app_data)?
        } else {
            crate::backend::ai_providers::deepseek_thread_config(&engine.app_data)?
        };
        cfg["model_reasoning_effort"] = json!(custom_effort);
        json!({"cwd":cwd,"approvalPolicy":access.approval(),"approvalsReviewer":access.reviewer(),
            "sandbox":"read-only","historyMode":"legacy","modelProvider":provider_id,"model":custom_model,"config":cfg})
    } else {
        json!({"cwd":cwd,"approvalPolicy":access.approval(),"approvalsReviewer":access.reviewer(),
            "sandbox":"read-only","historyMode":"legacy","config":{"features.goals":false}})
    };
    let mut tools = Vec::new();
    if mobile_tool { tools.push(crate::backend::mobile_tool_spec()); }
    if !tools.is_empty() { input["dynamicTools"] = json!(tools); }
    if write {
        input["config"]["features.request_permissions_tool"] = true.into();
    }
    let rules = echo_rules::binding_for_new(engine)?;
    let hooks = echo_hooks::configure_new(engine, &server, cwd.to_str().ok_or("工作目录不可用")?, &mut input["config"])?;
    let binding = json!({"echo":rules,"echoHooks":hooks});
    if let Some(instructions) = managed_instructions(engine, &binding)? {
        input["developerInstructions"] = instructions.into();
    }
    if let Some(policy) = &inherited { echo_permissions::apply_to_thread(&mut input, policy); }
    verify_directory()?;
    let response = server.request("thread/start", input)?;
    if inherited.is_none() { verify_thread_policy(&response, access)?; }
    let thread = &response["thread"];
    let id = thread["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("原生引擎未返回有效会话编号")?;
    if records.iter().any(|item| item["threadId"] == id)
        || thread["cwd"].as_str().and_then(|path| dunce::canonicalize(path).ok()).as_deref() != Some(cwd)
    {
        return Err("原生会话归属不符".into());
    }
    let created = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|error| error.to_string())?;
    let provider = chosen_provider.as_ref().map(|(id, _, _)| *id).unwrap_or("openai");
    let mut link = json!({"threadId":id,"cwd":cwd,"provider":provider,"createdAt":created,"rustReadOnly":true,
        "rustConnection":server.connection_nonce()});
    link["rustBoundEcho"] = true.into();
    if !binding["echo"].is_null() { link["echo"] = binding["echo"].clone(); }
    if !binding["echoHooks"].is_null() { link["echoHooks"] = binding["echoHooks"].clone(); }
    verify_directory()?;
    if write {
        link["rustReadOnly"] = false.into();
        link["rustWorkspaceWrite"] = json!(identity);
    }
    if (inherited.is_some() && super::actions::reviewer_is_auto(&response["approvalsReviewer"]) && write)
        || (inherited.is_none() && access == Access::Auto) {
        link["rustApprovalMode"] = "auto".into();
    }
    if let Some(project) = project {
        link["projectId"] = project.into();
    }
    if mobile_tool {
        link["rustMobileTool"] = Value::Bool(true);
    }
    if let Some(source) = history_source {
        link["historySource"] = source;
    }
    records.push(link.clone());
    write_json(
        &engine
            .app_data
            .join("codex-managed-conversation-links.json"),
        &json!(records),
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({"thread":public_value(thread,0),"link":link}))
}

pub fn turn(engine: &Engine, workspace: &Workspace, id: &str, input: &Value, steer: bool) -> Result<Value, String> {
    send_turn(engine, id, input, steer, Some(workspace), None, None, None, None)
}

pub(crate) fn workflow_turn(
    engine:&Engine,id:&str,input:&Value,server:&Arc<AppServer>,closing:&AtomicBool,
) -> Result<Value,String> {
    send_turn(engine,id,input,false,None,None,None,Some((server,closing)),None)
}

type BindLegacyProduct<'a> =
    &'a dyn Fn(&AppServer, &str, &str, &str, bool) -> Result<(), String>;
type BindBrowser<'a> = &'a dyn Fn(&Arc<AppServer>, bool, bool) -> Result<bool, String>;

pub(crate) fn desktop_turn(
    engine: &Engine, workspace: &Workspace, thread: &str, input: &Value, closing: &AtomicBool,
    bind_product: BindLegacyProduct<'_>, bind_browser: BindBrowser<'_>,
) -> Result<Value, String> {
    let legacy = input.get("legacyPolicy").map(|_| LegacySend { workspace, closing, bind_product });
    send_turn(engine, thread, input, false, Some(workspace), None, legacy, None, Some(bind_browser))
}

#[derive(Clone, Copy)]
struct LegacySend<'a> {
    workspace: &'a Workspace,
    closing: &'a AtomicBool,
    bind_product: BindLegacyProduct<'a>,
}

pub fn legacy_turn(
    engine: &Engine,
    workspace: &Workspace,
    id: &str,
    input: &Value,
    closing: &AtomicBool,
    bind_product: BindLegacyProduct<'_>,
) -> Result<Value, String> {
    let legacy = LegacySend { workspace, closing, bind_product };
    send_turn(engine, id, input, false, Some(workspace), None, Some(legacy), None, None)
}

pub fn queued_turn(
    engine: &Engine,
    workspace: &Workspace,
    id: &str,
    input: &Value,
    server: &Arc<AppServer>,
    previous: &str,
    closing: &AtomicBool,
    legacy_key: Option<&str>,
    bind_product: BindLegacyProduct<'_>,
    bind_browser: BindBrowser<'_>,
) -> Result<Value, String> {
    let mut input = input.clone();
    let legacy = legacy_key.map(|key| {
        let fields = input.as_object_mut().expect("validated queued message");
        fields.remove("execution");
        fields.insert("legacyPolicy".into(), key.into());
        LegacySend { workspace, closing, bind_product }
    });
    send_turn(
        engine,
        id,
        &input,
        false,
        Some(workspace),
        Some((server, previous, closing)),
        legacy,
        None,
        Some(bind_browser),
    )
}

fn send_turn(
    engine: &Engine,
    id: &str,
    input: &Value,
    steer: bool,
    workspace: Option<&Workspace>,
    after: Option<(&Arc<AppServer>, &str, &AtomicBool)>,
    legacy: Option<LegacySend<'_>>,
    workflow: Option<(&Arc<AppServer>, &AtomicBool)>,
    bind_browser: Option<BindBrowser<'_>>,
) -> Result<Value, String> {
    require_fields(
        input,
        if steer {
            &[
                "text",
                "composerText",
                "submissionId",
                "attachments",
                "expectedTurnId",
            ]
        } else if legacy.is_some() {
            &[
                "text",
                "composerText",
                "submissionId",
                "attachments",
                "legacyPolicy",
                "workingMode",
                "approvalPreset",
                "researchJobId",
            ]
        } else {
            &["text", "composerText", "submissionId", "attachments", "execution", "workingMode", "approvalPreset", "researchJobId"]
        },
    )?;
    let expected = steer.then(|| expected_turn(input)).transpose()?;
    let execution = input.get("execution")
        .map(|value| crate::model_choice::pair(value).ok_or("模型与思考强度无效"))
        .transpose()?;
    let mode = working_mode(input)?;
    let preset = approval_preset(input)?;
    let research_job = selected_research_job(input)?;
    let attachments = match input.get("attachments") {
        None => &[][..],
        Some(value) => value
            .as_array()
            .filter(|items| items.len() <= super::attachments::LIMIT)
            .ok_or("附件列表格式无效或超过 16 项")?
            .as_slice(),
    };
    let text = input["text"]
        .as_str()
        .filter(|text| {
            (!text.trim().is_empty() || !attachments.is_empty())
                && text.encode_utf16().count() <= 250_000
        })
        .ok_or("消息为空或超过长度限制")?;
    if input
        .get("composerText")
        .is_some_and(|value| value.as_str() != Some(text))
    {
        return Err("输入框内容与提交内容不一致".into());
    }
    let submission = input
        .get("submissionId")
        .map(|value| {
            value
                .as_str()
                .filter(|id| is_thread_id(id))
                .ok_or("消息提交编号无效")
        })
        .transpose()?;
    let links = index::links(engine)?;
    let text_reply = !steer && attachments.is_empty() && after.is_none() && legacy.is_none();
    let continuation = links.get(id).is_some_and(|link| link["controllerContinuation"]["state"] == "active"
        && link["collaborationExecution"].is_object());
    if continuation && (!attachments.is_empty() || (execution.as_ref().is_some_and(|choice|
        links.get(id).is_some_and(|link| choice["model"] != link["collaborationExecution"]["model"]
            || choice["effort"] != link["collaborationExecution"]["effort"])))
        || after.is_some() || legacy.is_some() || workflow.is_some() || workspace.is_none())
    {
        return Err("接续主控沿用已核实的模型和权限，当前只接收直接文本消息".into());
    }
    let legacy_wechat = links.get(id)
        .filter(|link| text_reply && link["chatAnalysis"].is_object() && !super::wechat::restricted(link))
        .and_then(|link| super::wechat::legacy_proof(&engine.app_data, link, id).ok());
    let chat_analysis = text_reply && (legacy_wechat.is_some()
        || links.get(id).is_some_and(super::wechat::restricted));
    // Steering reuses the currently owned native turn. An old eligible link
    // does not need to reopen the turn or replace its already bound policy.
    let legacy_steer = |link: &Value| steer && legacy.is_none()
        && workspace.is_some_and(|workspace| legacy_send::policy(workspace, link).is_ok());
    let ingest = text_reply && workspace.is_some() && links.get(id).is_some_and(knowledge_ingest::restricted);
    let link = links
        .get(id)
        .filter(|link| link["collaboration"].is_null()
            && (link["controllerContinuation"].is_null() || continuation))
        .filter(|link| (legacy.is_some() && link["chatAnalysis"].is_null() && !knowledge_ingest::restricted(link))
            || plain_managed(link) || chat_analysis || ingest || legacy_steer(link) || continuation)
        .ok_or("此会话的规则及权限尚未迁移，无法继续发送")?;
    let inherited = if link["rustMobileTool"] != true && (plain_managed(link) || legacy.is_some()) {
        echo_permissions::native_config(&engine.home)?
    } else { None };
    let writable = if legacy.is_none() { writable_directory(link)? } else { None };
    let research_directory = workspace.zip(link["projectId"].as_str()).is_some_and(|(workspace, project)| {
        workspace.registered_business("research", project).ok().flatten()
            .is_some_and(|registered| registered["status"] == "active" && registered["path"] == link["cwd"])
    });
    let research = link["rustResearchTool"] == true || research_directory;
    if let Some(job) = research_job {
        let (workspace, project) = workspace.zip(link["projectId"].as_str())
            .filter(|_| research_directory && (plain_managed(link) || legacy.is_some()))
            .ok_or("当前会话不属于所选采集记录的工作区")?;
        crate::workspace::research::read_active(workspace, project, crate::workspace::research::Read::Job(job), None)
            .map_err(|_| "所选采集记录已变化或不可读取，请重新选择")?;
    }
    if preset.is_some() && (steer || link["rustMobileTool"] == true || link["rustPublishingTool"] == true
        || !(plain_managed(link) || legacy.is_some()) || workflow.is_some()) {
        return Err("此会话使用已登记的审批方式".into());
    }
    let selected_access = match preset {
        Some("request") => Some(Access::Request),
        Some("auto") => Some(Access::Auto),
        _ => None,
    };
    if let Some(selected) = selected_access {
        if legacy.is_none() && writable.is_none() {
            return Err("此会话为只读，无法切换为项目可写权限".into());
        }
        let requirements = super::actions::approval_requirements(engine)?;
        let policy_allowed = requirements["allowedApprovalPolicies"].as_array()
            .is_none_or(|policies| policies.iter().any(|policy| policy == "on-request"));
        let reviewer_allowed = requirements["allowedApprovalsReviewers"].as_array()
            .is_none_or(|reviewers| reviewers.iter().any(|reviewer| reviewer == selected.reviewer()
                || selected == Access::Auto && super::actions::reviewer_is_auto(reviewer)));
        if !policy_allowed || !reviewer_allowed {
            return Err("原生审批要求不允许所选方式".into());
        }
    }
    if mode.is_some() && !plain_managed(link) && legacy.is_none() { return Err("此会话使用原有工作模式".into()); }
    let access = stored_access(link, writable.is_some())?;
    let writable = writable.filter(|_| access != Access::ReadOnly && mode != Some("plan"));
    if inherited.is_none() { access.verify_available(engine)?; }
    let mut digest = if attachments.is_empty() {
        format!("{:x}", Sha256::digest(text.as_bytes()))
    } else {
        let digest = Sha256::digest(json!([text, attachments]).to_string().as_bytes());
        format!("attachments-v1:{digest:x}")
    };
    if let Some(turn) = expected {
        digest = format!("steer-v1:{turn}:{digest}");
    }
    if let Some(selection) = &execution {
        let key = Sha256::digest(selection.to_string().as_bytes());
        digest = format!("execution-v1:{key:x}:{digest}");
    }
    if let Some(mode) = mode {
        digest = format!("mode-v1:{mode}:{digest}");
    }
    if let Some(preset) = preset {
        digest = format!("approval-v1:{preset}:{digest}");
    }
    if let Some(job) = research_job {
        digest = format!("research-job-v1:{job}:{digest}");
    }
    let legacy_key = if legacy.is_some() {
        let key = legacy_policy_key(&input["legacyPolicy"])?;
        digest = format!("legacy-v1:{key}:{digest}");
        Some(key)
    } else {
        None
    };
    let receipt = submission
        .map(|submission| {
            crate::profile::safe_subdir(&engine.app_data, "conversation-submissions")
                .map(|root| root.join(format!("{id}-{submission}.json")))
                .map_err(|error| error.to_string())
        })
        .transpose()?;
    if let Some(path) = &receipt {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_file() && dunce::canonicalize(path).ok().as_ref() == Some(path) => {
                let saved: Value =
                    serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?)
                        .map_err(|error| error.to_string())?;
                if saved["digest"] != digest {
                    return Err("消息提交编号已用于不同内容".into());
                }
                if saved["unsent"] != true || legacy.is_none() {
                    let turn = saved["turnId"]
                        .as_str()
                        .ok_or("上次提交状态未确认，请查看原生会话记录")?;
                    return Ok(json!({"turnId":turn}));
                }
            }
            Ok(_) => return Err("消息提交回执路径无效".into()),
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            Err(error) => return Err(error.to_string()),
        }
    }
    let direct_text = if text.is_empty() {
        "（本轮仅附加资料）"
    } else {
        text
    };
    let mut native_input = vec![json!({"type":"text","text":direct_text,"text_elements":[]})];
    let items = super::attachments::request_items(attachments)?;
    let references: Vec<_> = items
        .iter()
        .filter(|item| item["type"] == "mention")
        .map(|item| json!({"name":item["name"],"path":item["path"]}))
        .collect();
    if !references.is_empty() {
        // The first text item is the user's input. Keep attachment paths as separate material.
        let material = format!(
            "附件文件或目录引用（名称和路径仅用于定位资料）：\n{}",
            json!(references)
        );
        native_input.push(json!({"type":"text","text":material,"text_elements":[]}));
    }
    native_input.extend(items.iter().filter(|item| {
        !matches!(item["type"].as_str(), Some("knowledgeReference" | "projectReference"))
    }).cloned());
    let mut legacy_turn_params = None;
    let mut legacy_product = None;
    let mut product_handoff = None;
    let server = if let Some(expected) = expected {
        let (server, owned) = current_turn(engine, id, expected, link)?;
        if !owned.can_steer {
            return Err("当前回合仅用于核对进度".into());
        }
        if continuation {
            super::collab_executor::verify_controller_steer(engine, workspace.ok_or("接续主控项目不可用")?,
                &server, id, link, expected)?;
        }
        server
    } else {
        let pinned = after.map(|(server,_,_)| server).or_else(|| workflow.map(|(server,_)|server));
        let server = match pinned {
            Some(server)
                if engine.connection.lock().ok().is_some_and(|current| {
                    current
                        .as_ref()
                        .is_some_and(|current| Arc::ptr_eq(current, server))
                }) && server.connected() =>
            {
                Arc::clone(server)
            }
            Some(_) => return Err(if after.is_some() {
                "连接已变化，待发送消息未自动重试"
            } else {
                "背景出图引擎连接已变化，原消息未自动重试"
            }.into()),
            None => engine.server()?,
        };
        let thread = read_linked_thread(&server, id, link)?;
        if is_active(&thread) || server.compacting(id) {
            return Err("请先停止或等待当前回合完成".into());
        }
        if let Some((_, previous, _)) = after {
            let latest = latest_turn(&server, id)?;
            if latest["id"] != previous
                || !matches!(
                    latest["status"].as_str(),
                    Some("completed" | "interrupted" | "failed" | "cancelled")
                )
            {
                return Err("原生回合已变化，待发送消息未自动执行".into());
            }
        }
        if continuation {
            legacy_turn_params = Some(super::collab_executor::prepare_controller_followup(
                engine, workspace.ok_or("接续主控项目不可用")?, &server, id, link)?);
        } else if let Some(legacy) = legacy {
            let mut policy = legacy_send::policy(legacy.workspace, link).map_err(|_| LEGACY_POLICY_CHANGED)?;
            if legacy_key != Some(policy.key()) {
                return Err(LEGACY_POLICY_CHANGED.into());
            }
            if let Some(mode) = mode { policy.use_turn_mode(mode); }
            let writable = selected_access.map(|_| true).or_else(|| inherited.as_ref().map(echo_permissions::allows_workspace_write));
            legacy_turn_params = Some(policy.prepare(engine, &server, &thread, link, inherited.as_ref(),
                bind_browser.is_some() && policy.product(writable).is_some_and(|(_, write)| write))?);
            legacy_product = policy.product(writable).map(|(project, writable)| (project.to_owned(), writable));
            verify_legacy_policy(engine, legacy.workspace, id, policy.key())?;
        } else if chat_analysis {
            super::wechat::prepare_followup(&server, id, link, &thread, legacy_wechat.as_ref())?;
        } else if ingest {
            if execution.as_ref().and_then(|choice| choice["model"].as_str()).is_some_and(|model| {
                crate::backend::ai_providers::is_deepseek_model(model) != (link["provider"] == "deepseek")
            }) {
                return Err("知识准备会话沿用原模型服务。请选择该服务下的模型。".into());
            }
            let workspace = workspace.ok_or("原沉淀项目不可用")?;
            let material = knowledge_ingest::prepare_followup(engine, workspace, &server, id, link, &thread)?;
            native_input.push(json!({"type":"text","text":material,"text_elements":[]}));
        } else {
            let reload = preset == Some("custom") && thread["path"].is_string();
            prepare_managed(&server, engine, id, link, access, inherited.as_ref(), reload, research)?;
            if let Some(source) = link["historySource"]["sourceProductThreadId"].as_str() {
                let first_message = match latest_turn(&server, id) {
                    Ok(turn) => turn.is_null(),
                    Err(message) if message.ends_with("is not materialized yet; thread/turns/list is unavailable before first user message") => true,
                    Err(message) => return Err(message),
                };
                if first_message {
                    let workspace = workspace.ok_or("原商品项目不可用")?;
                    let project = link["projectId"].as_str().ok_or("原商品项目编号无效")?;
                    product_handoff = Some(product_handoff_context(engine, workspace, &server, project, source)?);
                }
            }
        }
        server
    };
    super::skills::verify_selected(&server, link, &native_input)?;
    let skill_warning = if expected.is_none() && (plain_managed(link) || legacy.is_some()) && link["rustMobileTool"] != true {
        match super::skills::project_skill(engine, workspace, link, &native_input) {
            Ok(Some(skill)) => { native_input.push(skill); None }
            Ok(None) => None,
            Err(error) => {
                eprintln!("项目技能未自动载入：{error}");
                Some("消息已发送，项目技能清单暂不可读取，本轮未自动附加项目技能。")
            }
        }
    } else { None };
    let is_gemini_turn = link["provider"].as_str() == Some("gemini")
        || execution
            .as_ref()
            .and_then(|e| e["model"].as_str())
            .is_some_and(|model| crate::backend::ai_providers::is_gemini_model(&engine.app_data, model));
    let is_deepseek_turn = !is_gemini_turn
        && (link["provider"].as_str() == Some("deepseek")
            || execution
                .as_ref()
                .and_then(|e| e["model"].as_str())
                .is_some_and(crate::backend::ai_providers::is_deepseek_model));
    let choice = if expected.is_none() && legacy.is_none() && !continuation {
        if is_gemini_turn {
            Some(crate::backend::ai_providers::resolve_gemini_execution(
                &engine.app_data,
                execution.as_ref(),
            )?)
        } else if is_deepseek_turn {
            Some(crate::backend::ai_providers::resolve_deepseek_execution(
                &engine.app_data,
                execution.as_ref(),
            )?)
        } else {
            crate::account::turn_execution(&server, &engine.app_data, execution.as_ref())?
        }
    } else { None };
    let mode_configuration = if let Some(mode) = mode.filter(|_| legacy.is_none()) {
        let (model, effort) = if let Some(choice) = &choice {
            (choice["model"].clone(), choice["effort"].clone())
        } else {
            let thread = read_linked_thread(&server, id, link)?;
            (thread["model"].clone(), thread["reasoningEffort"].clone())
        };
        if !model.is_string() { return Err("无法确认原生工作模式对应的模型".into()); }
        Some(json!({"mode":mode,"settings":{"model":model,"reasoning_effort":effort,"developer_instructions":null}}))
    } else { None };
    let closing = after
        .map(|(_, _, closing)| closing)
        .or_else(|| legacy.map(|legacy| legacy.closing))
        .or_else(||workflow.map(|(_,closing)|closing));
    if closing.is_some_and(|closing| closing.load(Ordering::Acquire)) {
        return Err("工作台正在关闭，未发送消息".into());
    }
    for item in items.iter().filter(|item| item["type"] == "knowledgeReference") {
        let text = crate::workspace::knowledge::reference_text(&engine.app_data,item)?;
        native_input.push(json!({"type":"text","text":text,"text_elements":[]}));
    }
    for item in items.iter().filter(|item| item["type"] == "projectReference") {
        let workspace = workspace.ok_or("当前任务无法引用项目正文")?;
        let text = crate::workspace::history::project_reference::text(workspace, link, item)?;
        native_input.push(json!({"type":"text","text":text,"text_elements":[]}));
    }
    if let Some(proof) = &legacy_wechat {
        if super::wechat::legacy_proof(&engine.app_data, link, id).as_ref().ok() != Some(proof) {
            return Err("旧微信分析会话的回执或目录已变化".into());
        }
    }
    if let Some(path) = &receipt {
        write_json(path, &json!({"digest":digest})).map_err(|error| error.to_string())?;
    }
    let suggestion = if expected.is_none() && after.is_none() && workflow.is_none() && !chat_analysis && !ingest
        && legacy_product.is_none() && link["hostTask"].is_null() && link["preparation"].is_null()
        && submission.is_some() && input["composerText"].as_str() == Some(text) {
        crate::backend::collaboration::direct_intent(text, server.connection_nonce())
    } else { None };
    let turn = if let Some(expected) = expected {
        let mut params = json!({"threadId":id,"input":native_input,"expectedTurnId":expected});
        if let Some(submission) = submission {
            params["clientUserMessageId"] = submission.into();
        }
        let response = server.request("turn/steer", params)?;
        if response["turnId"] != expected {
            return Err("原生追加返回的回合编号不匹配".into());
        }
        expected.to_owned()
    } else {
        let mut params = legacy_turn_params.unwrap_or_else(|| json!({
            "sandboxPolicy":{"type":"readOnly","networkAccess":false},"approvalPolicy":"never","approvalsReviewer":"user","environments":[]}));
        if let Some(cwd) = &writable {
            writable_directory(link)?;
            params.as_object_mut().expect("turn params").remove("environments");
            params["cwd"] = json!(cwd);
            params["approvalPolicy"] = "on-request".into();
            params["approvalsReviewer"] = access.reviewer().into();
            params["sandboxPolicy"] = json!({"type":"workspaceWrite","writableRoots":[cwd],
                "networkAccess":true,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false});
        }
        if inherited.is_some() {
            let fields = params.as_object_mut().expect("native turn parameters");
            for key in ["sandboxPolicy", "approvalPolicy", "approvalsReviewer", "environments", "permissions"] {
                fields.remove(key);
            }
        }
        if let Some(selected) = selected_access {
            let cwd = thread_directory_for_preset(link, legacy.is_some())?;
            let fields = params.as_object_mut().expect("native turn parameters");
            fields.remove("permissions");
            fields.remove("environments");
            params["cwd"] = json!(cwd);
            params["runtimeWorkspaceRoots"] = json!([cwd]);
            params["approvalPolicy"] = selected.approval().into();
            params["approvalsReviewer"] = selected.reviewer().into();
            params["sandboxPolicy"] = json!({"type":"workspaceWrite","writableRoots":[cwd],
                "networkAccess":true,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false});
        }
        params["threadId"] = id.into();
        params["input"] = native_input.into();
        if link["rustBoundEcho"] == true {
            let rules_link = if inherited.is_some() {
                json!({"echo":echo_rules::binding_for_new(engine)?})
            } else { link.clone() };
            if let Some(rules) = echo_rules::instructions(engine, &rules_link)? {
                echo_rules::attach_turn_context(&mut params, &rules);
            }
        }
        if let Some(intent) = &suggestion { intent.attach(&mut params); }
        if research && plain_managed(link) {
            if !params["additionalContext"].is_object() { params["additionalContext"] = json!({}); }
            params["additionalContext"]["tuyan.research-workspace"] = json!({
                "kind":"application",
                "value":"当前会话的工作区是内容雷达项目。核对已保存的采集时，优先调用已提供的 tuyan_research 工具。已有会话若没有该工具，可用原生目录工具查看项目内 research/collections 及原回执。用户要求处理项目外源码时，通过原生审批申请具体目录权限，保持本会话的业务归属。"
            });
        }
        if let Some(job) = research_job {
            if !params["additionalContext"].is_object() { params["additionalContext"] = json!({}); }
            params["additionalContext"]["tuyan.research-selection"] = json!({
                "kind":"application",
                "value":format!("用户当前在内容雷达选中的已保存采集记录编号为 {job}。本轮提到「这个结果」时，使用此编号读取原记录。")
            });
        }
        if let Some(context) = product_handoff {
            if !params["additionalContext"].is_object() { params["additionalContext"] = json!({}); }
            params["additionalContext"]["tuyan.product-handoff"] = json!({"kind":"application","value":context});
        }
        if let Some(choice) = choice {
            params["model"] = choice["model"].clone();
            params["effort"] = choice["effort"].clone();
        }
        if let Some(configuration) = mode_configuration { params["collaborationMode"] = configuration; }
        if let Some(submission) = submission {
            params["clientUserMessageId"] = submission.into();
        }
        if let (Some(legacy), Some(key)) = (legacy, legacy_key) {
            if let Err(message) = verify_legacy_policy(engine, legacy.workspace, id, key) {
                if let Some(path) = &receipt {
                    write_json(path, &json!({"digest":digest,"unsent":true}))
                        .map_err(|error| error.to_string())?;
                }
                return Err(message);
            }
        }
        if closing.is_some_and(|closing| closing.load(Ordering::Acquire)) {
            return Err(if after.is_some() {
                QUEUE_UNCONFIRMED
            } else {
                "工作台正在关闭，提交状态请打开原会话核对"
            }
            .into());
        }
        if let (Some(legacy), Some(key), Some((project, writable))) = (legacy, legacy_key, &legacy_product) {
            if let Err(message) = (legacy.bind_product)(&server, id, project, key, *writable) {
                if let Some(path) = &receipt {
                    write_json(path, &json!({"digest":digest,"unsent":true}))
                        .map_err(|error| error.to_string())?;
                }
                return Err(message);
            }
        }
        let browser_bound = match bind_browser {
            Some(bind) if !continuation && suggestion.is_none() => {
                let read_only = mode == Some("plan") || params["collaborationMode"]["mode"] == "plan"
                    || link["rustProductTool"] == true || legacy_product.is_some();
                bind(&server, legacy.is_some(), read_only)?
            }
            _ => false,
        };
        let response = server.request("turn/start", params).map_err(|error| {
            if browser_bound { server.discard_browser_tool(id); }
            if legacy_product.is_some() {
                server.discard_legacy_product(id);
            }
            if after.is_some() {
                QUEUE_UNCONFIRMED.into()
            } else {
                error
            }
        })?;
        let turn = response["turn"]["id"]
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or(if after.is_some() {
                QUEUE_UNCONFIRMED
            } else {
                "原生引擎未返回有效回合编号"
            });
        if turn.is_err() && legacy_product.is_some() {
            server.discard_legacy_product(id);
        }
        if turn.is_err() && browser_bound { server.discard_browser_tool(id); }
        let turn = turn?;
        server.track_turn(id, turn, !chat_analysis && !ingest);
        turn.to_owned()
    };
    if let Some(path) = &receipt {
        write_json(path, &json!({"digest":digest,"turnId":turn})).map_err(|error| {
            if after.is_some() {
                QUEUE_UNCONFIRMED.into()
            } else {
                error.to_string()
            }
        })?;
    }
    let mut outcome = json!({"turnId":turn});
    if let Some(warning) = skill_warning { outcome["warning"] = warning.into(); }
    if let (Some(submission), Some(intent)) = (submission, suggestion) {
        if let Err(error) = crate::backend::collaboration::record_direct_source(engine, id, &turn, submission, text, &intent) {
            outcome["collaborationSourceError"] = error.into();
        }
    }
    Ok(outcome)
}

pub(crate) fn verify_legacy_policy(
    engine: &Engine,
    workspace: &Workspace,
    id: &str,
    expected: &str,
) -> Result<(), String> {
    let latest = index::links(engine)?;
    let link = latest.get(id).ok_or("原会话归属已变化")?;
    if legacy_send::policy(workspace, link)
        .map_err(|_| LEGACY_POLICY_CHANGED)?
        .key()
        != expected
    {
        return Err(LEGACY_POLICY_CHANGED.into());
    }
    Ok(())
}

fn legacy_policy_key(value: &Value) -> Result<&str, String> {
    value.as_str()
        .filter(|key| key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| "旧会话权限选择无效".into())
}

pub fn compact(engine: &Engine, workspace: &Workspace, id: &str, input: &Value) -> Result<Value, String> {
    require_fields(input, &["legacyPolicy"])?;
    let expected_policy = input.get("legacyPolicy").map(legacy_policy_key).transpose()?;
    let links = index::links(engine)?;
    let link = links
        .get(id)
        .filter(|link| link["collaboration"].is_null()
            && (link["controllerContinuation"].is_null() || link["controllerContinuation"]["state"] == "active"))
        .filter(|link| {
            if expected_policy.is_some() {
                link["rustReadOnly"] != true && link["rustWorkspaceWrite"].is_null() && link["chatAnalysis"].is_null()
            } else {
                plain_managed(link) || link["controllerContinuation"]["state"] == "active"
            }
        })
        .ok_or("此会话的规则及权限尚未迁移，无法发起压缩")?;
    let server = engine.server()?;
    let thread = read_linked_thread(&server, id, link)?;
    if !super::recovery::idle(&thread) || server.compacting(id) {
        return Err("当前会话正在处理，请稍后压缩".into());
    }
    let last = latest_turn(&server, id)?;
    if !last["id"].is_string() || !matches!(last["status"].as_str(), Some("completed" | "interrupted" | "failed" | "cancelled")) {
        return Err("请在已有回合结束后压缩会话".into());
    }
    if let Some(expected) = expected_policy {
        let policy = legacy_send::policy(workspace, link).map_err(|_| LEGACY_POLICY_CHANGED)?;
        if policy.key() != expected {
            return Err(LEGACY_POLICY_CHANGED.into());
        }
        let inherited = echo_permissions::native_config(&engine.home)?;
        policy.prepare(engine, &server, &thread, link, inherited.as_ref(), false)?;
        verify_legacy_policy(engine, workspace, id, expected)?;
    } else if link["controllerContinuation"]["state"] == "active" {
        super::collab_executor::prepare_controller_followup(engine, workspace, &server, id, link)?;
    } else {
        let writable = writable_directory(link)?.is_some();
        let access = stored_access(link, writable)?;
        let inherited = if link["rustMobileTool"] == true { None } else { echo_permissions::native_config(&engine.home)? };
        if inherited.is_none() { access.verify_available(engine)?; }
        prepare_managed(&server, engine, id, link, access, inherited.as_ref(), false, link["rustResearchTool"] == true)?;
    }
    server.compact(id)?;
    Ok(json!({"ok":true}))
}

fn stored_access(link: &Value, writable: bool) -> Result<Access, String> {
    match (writable, link.get("rustApprovalMode").map(Value::as_str)) {
        (false, None) => Ok(Access::ReadOnly),
        (true, None) => Ok(Access::Request),
        (true, Some(Some("auto"))) => Ok(Access::Auto),
        _ => Err("会话的原审批方式无法确认".into()),
    }
}

fn working_mode(input: &Value) -> Result<Option<&str>, String> {
    input.get("workingMode").map(|value| value.as_str().filter(|mode| matches!(*mode, "default" | "plan"))
        .ok_or_else(|| "会话工作模式无效".into())).transpose()
}

fn approval_preset(input: &Value) -> Result<Option<&str>, String> {
    input.get("approvalPreset").map(|value| value.as_str().filter(|mode| matches!(*mode, "request" | "auto" | "custom"))
        .ok_or_else(|| "会话审批方式无效".into())).transpose()
}

fn thread_directory_for_preset(link: &Value, legacy: bool) -> Result<PathBuf, String> {
    if legacy {
        let cwd = link["cwd"].as_str().map(PathBuf::from).ok_or("原会话工作目录无效")?;
        if dunce::canonicalize(&cwd).ok().as_ref() == Some(&cwd) && cwd.is_dir() { return Ok(cwd); }
        return Err("原会话的工作目录已变化，请重新选择目录".into());
    }
    writable_directory(link)?.ok_or_else(|| "此会话的工作区写入权限不可用".into())
}

fn plain_managed(link: &Value) -> bool {
    (link["rustReadOnly"] == true || link["rustWorkspaceWrite"].is_object())
        && (link["rustBoundEcho"] == true || (link["echo"].is_null() && link["echoHooks"].is_null()))
        && [
            "controllerContinuation",
            "hostTask",
            "collaboration",
            "chatAnalysis",
            "preparation",
        ]
        .iter()
        .all(|field| link[*field].is_null())
}

fn plain_read_only(link: &Value) -> bool {
    link["rustReadOnly"] == true && plain_managed(link)
}

fn writable_directory(link: &Value) -> Result<Option<PathBuf>, String> {
    if link["rustWorkspaceWrite"].is_null() {
        return Ok(None);
    }
    let identity = serde_json::from_value(link["rustWorkspaceWrite"].clone()).map_err(|_| "工作目录身份无效")?;
    let cwd = link["cwd"].as_str().map(PathBuf::from).ok_or("原会话工作目录无效")?;
    if link["rustReadOnly"] == true || !crate::file_identity::matches_directory(&cwd, &identity) {
        return Err("原会话的工作目录已变化，请重新选择目录".into());
    }
    Ok(Some(cwd))
}

pub(crate) fn publishing_tool_project(engine: &Engine, thread: &str) -> Result<Option<(String, PathBuf)>, String> {
    let links = index::links(engine)?;
    let Some(link) = links.get(thread).filter(|link| plain_managed(link) && link["rustPublishingTool"] == true) else {
        return Ok(None);
    };
    let project = link["projectId"].as_str().filter(|id| is_thread_id(id)).ok_or("发布会话的项目编号无效")?;
    let cwd = link["cwd"].as_str().map(PathBuf::from).filter(|path| path.is_absolute()).ok_or("发布会话的目录无效")?;
    Ok(Some((project.into(), cwd)))
}

pub(crate) fn product_tool_project(engine: &Engine, thread: &str) -> Result<Option<(String, PathBuf, String)>, String> {
    let links = index::links(engine)?;
    let Some(link) = links.get(thread).filter(|link| plain_managed(link)
        && link["rustProductTool"] == true
        && matches!(link["historySource"]["productWorkspace"]["task"].as_str(),Some("drive"|"upload"))) else {
        return Ok(None);
    };
    let project = link["projectId"].as_str().filter(|id| is_thread_id(id)
        && link["historySource"]["projectId"] == *id).ok_or("原商品会话的项目编号无效")?;
    let cwd = link["cwd"].as_str().map(PathBuf::from).filter(|path| path.is_absolute()).ok_or("原商品会话的目录无效")?;
    let task=link["historySource"]["productWorkspace"]["task"].as_str().ok_or("原商品会话用途无效")?;
    Ok(Some((project.into(), cwd, task.into())))
}

pub(crate) fn research_tool_project(engine: &Engine, thread: &str) -> Result<Option<(String, PathBuf)>, String> {
    let links = index::links(engine)?;
    let Some(link) = links.get(thread).filter(|link| plain_managed(link) && link["rustResearchTool"] == true) else {
        return Ok(None);
    };
    let project = link["projectId"].as_str().filter(|id| is_thread_id(id)).ok_or("原采集项目无效")?;
    let cwd = link["cwd"].as_str().map(PathBuf::from).filter(|path| path.is_absolute()).ok_or("原采集目录无效")?;
    Ok(Some((project.into(), cwd)))
}

pub(crate) fn verify_product_handoff(engine: &Engine, workspace: &Workspace, server: &AppServer, project: &str, source: &str) -> Result<(), String> {
    let current = workspace.registered_business("products", project).map_err(|error| error.to_string())?
        .filter(|registered| registered["status"] == "active").ok_or("原商品工作区不可用")?;
    let links = index::links(engine)?;
    let link = links.get(source).filter(|link| link["projectId"] == project && link["cwd"] != current["path"])
        .ok_or("无法核对原商品会话的归属")?;
    legacy_send::policy(workspace, link)?;
    let thread = read_linked_thread(server, source, link)?;
    if !super::recovery::matches_thread(&thread, link) || !super::recovery::idle(&thread) {
        return Err("请等原商品会话结束后再接续".into());
    }
    super::recovery::verify_history_tools(engine, &thread, link)
}

fn product_handoff_context(engine: &Engine, workspace: &Workspace, server: &AppServer, project: &str, source: &str) -> Result<String, String> {
    verify_product_handoff(engine, workspace, server, project, source)?;
    let history = server.request("thread/turns/list", json!({"threadId":source,"limit":4,"sortDirection":"desc","itemsView":"full"}))?;
    let turns = history["data"].as_array().ok_or("原商品会话历史格式无效")?;
    let mut transcript = Vec::new();
    for item in turns.iter().rev().flat_map(|turn| turn["items"].as_array().into_iter().flatten()) {
        match item["type"].as_str() {
            Some("userMessage") => {
                let text = item["content"].as_array().into_iter().flatten().filter_map(|part|
                    (part["type"] == "text").then(|| part["text"].as_str()).flatten())
                    .collect::<Vec<_>>().join("\n");
                if !text.is_empty() { transcript.push(("用户", text)); }
            }
            Some("agentMessage") => {
                if let Some(text) = item["text"].as_str() { transcript.push(("助手", text.to_owned())); }
            }
            _ => {}
        }
    }
    let mut context = format!("这是原商品会话 {source} 的近期对话摘录。摘录仅供背景参考。执行商品操作时，以本轮用户明确指令及实际审批为准。\n");
    for (role, text) in transcript.iter().skip(transcript.len().saturating_sub(12)) {
        context.push_str(&format!("\n{role}\n{}\n", text.chars().take(2000).collect::<String>()));
    }
    Ok(context)
}

fn mobile_note_id(source: &Value) -> Option<&str> {
    source["mobileDouyin"]["noteId"].as_str().filter(|id| is_thread_id(id))
}

pub(crate) fn mobile_tool_project(engine: &Engine, thread: &str) -> Result<Option<(String, PathBuf, String, Option<String>)>, String> {
    let links = index::links(engine)?;
    let Some(link) = links.get(thread).filter(|link| plain_read_only(link) && link["rustMobileTool"] == true) else {
        return Ok(None);
    };
    let source = &link["historySource"];
    let project = link["projectId"].as_str().filter(|id| is_thread_id(id) && source["projectId"] == *id)
        .ok_or("抖音会话的项目编号无效")?;
    let cwd = link["cwd"].as_str().map(PathBuf::from).filter(|path| path.is_absolute())
        .ok_or("抖音会话的目录无效")?;
    let note = mobile_note_id(source).ok_or("抖音会话的笔记编号无效")?;
    let run = match source["mobileDouyin"].get("runId") {
        Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.clone()),
        _ => return Err("抖音会话的手机任务归属无效".into()),
    };
    Ok(Some((project.into(), cwd, note.into(), run)))
}

fn managed_instructions(engine: &Engine, link: &Value) -> Result<Option<String>, String> {
    let rules = echo_rules::instructions(engine, link)?;
    let knowledge = crate::workspace::knowledge::active_usage_instructions(&engine.app_data)?;
    let text = rules.into_iter().chain(knowledge).collect::<Vec<_>>().join("\n\n");
    Ok((!text.is_empty()).then_some(text))
}

fn prepare_managed(server: &AppServer, engine: &Engine, id: &str, link: &Value, access: Access, inherited: Option<&Value>, reload: bool, research: bool) -> Result<(), String> {
    if reload || link["rustConnection"] != server.connection_nonce() {
        let mut params = json!({"threadId":id,"excludeTurns":true,"sandbox":"read-only","approvalPolicy":access.approval(),"approvalsReviewer":access.reviewer(),"deferGoalContinuation":true,
            "config":{"features.goals":false}});
        if link["provider"].as_str() == Some("deepseek") {
            let cfg = crate::backend::ai_providers::deepseek_thread_config(&engine.app_data)?;
            params["modelProvider"] = json!("deepseek");
            params["config"] = cfg;
        } else if link["provider"].as_str() == Some("gemini") {
            let cfg = crate::backend::ai_providers::gemini_thread_config(&engine.app_data)?;
            params["modelProvider"] = json!("gemini");
            params["config"] = cfg;
        }
        if access != Access::ReadOnly && (link["rustProductTool"] == true || research) {
            params["config"]["features.request_permissions_tool"] = true.into();
        }
        if link["rustBoundEcho"] == true {
            let cwd = link["cwd"].as_str().ok_or("会话目录无效")?;
            let rules_link = if inherited.is_some() {
                echo_hooks::configure_new(engine, server, cwd, &mut params["config"])?;
                json!({"echo":echo_rules::binding_for_new(engine)?})
            } else {
                echo_hooks::configure(engine, server, cwd, &mut params["config"], &link["echoHooks"])?;
                link.clone()
            };
            if let Some(text) = managed_instructions(engine, &rules_link)? {
                params["developerInstructions"] = text.into();
            }
        }
        if let Some(policy) = inherited { echo_permissions::apply_to_thread(&mut params, policy); }
        if reload {
            let unloaded = server.request("thread/unsubscribe", json!({"threadId":id}))?;
            if !matches!(unloaded["status"].as_str(), Some("unsubscribed" | "notLoaded")) {
                return Err("无法重新加载自定义审批配置".into());
            }
        }
        let resumed = server.request("thread/resume", params)?;
        if inherited.is_none() { verify_thread_policy(&resumed, access)?; }
        if resumed["thread"]["id"] != id || resumed["thread"]["cwd"] != link["cwd"] {
            return Err("恢复的原生会话归属不符".into());
        }
    }
    Ok(())
}

pub fn queue_target(engine: &Engine, workspace: &Workspace, id: &str, previous: &str) -> Result<(Arc<AppServer>, Option<String>), String> {
    let links = index::links(engine)?;
    let link = links
        .get(id)
        .filter(|link| link["collaboration"].is_null() && link["controllerContinuation"].is_null())
        .ok_or("当前会话尚未接入排队")?;
    let legacy_key = if link["rustReadOnly"] == true || link["rustWorkspaceWrite"].is_object() {
        None
    } else {
        Some(legacy_send::policy(workspace, link)?.key().to_owned())
    };
    let (server, owned) = current_turn(engine, id, previous, link)?;
    if !owned.can_steer {
        return Err("当前回合仅用于核对进度".into());
    }
    Ok((server, legacy_key))
}

pub fn validate_queue(input: &Value) -> Result<(), String> {
    require_fields(
        input,
        &["text", "composerText", "submissionId", "attachments", "execution", "workingMode", "approvalPreset", "researchJobId"],
    )?;
    working_mode(input)?;
    approval_preset(input)?;
    selected_research_job(input)?;
    let text = input["text"]
        .as_str()
        .filter(|text| !text.trim().is_empty() && text.encode_utf16().count() <= 250_000)
        .ok_or("下一轮消息为空或超过长度限制")?;
    if input
        .get("composerText")
        .is_some_and(|value| value.as_str() != Some(text))
    {
        return Err("输入框内容与提交内容不一致".into());
    }
    if let Some(files) = input.get("attachments") {
        let files = files
            .as_array()
            .filter(|files| files.len() <= super::attachments::LIMIT)
            .ok_or("附件列表格式无效或超过 16 项")?;
        super::attachments::request_items(files)?;
    }
    if input.get("execution").is_some_and(|value| crate::model_choice::pair(value).is_none()) {
        return Err("模型与思考强度无效".into());
    }
    Ok(())
}

pub fn ready_for_queued_turn(
    engine: &Engine,
    server: &AppServer,
    id: &str,
) -> Result<bool, String> {
    let links = index::links(engine)?;
    let link = links.get(id).ok_or("原会话已变化")?;
    Ok(!is_active(&read_linked_thread(server, id, link)?))
}

pub fn interrupt(engine: &Engine, id: &str, input: &Value) -> Result<Value, String> {
    require_fields(input, &["expectedTurnId"])?;
    let expected = expected_turn(input)?;
    let links = index::links(engine)?;
    let link = links.get(id).filter(|link| link["collaboration"].is_null()
        && (link["controllerContinuation"].is_null() || link["controllerContinuation"]["state"] == "active"))
        .ok_or("此会话由专用协作入口管理")?;
    let (server, _) = current_turn(engine, id, expected, link)?;
    server.request("turn/interrupt", json!({"threadId":id,"turnId":expected}))?;
    if super::recovery::mark_stopped(engine, id, expected).is_err() {
        return Ok(json!({"ok":true,"warning":"回合已收到停止确认，恢复提醒未能更新"}));
    }
    Ok(json!({"ok":true}))
}

fn expected_turn(input: &Value) -> Result<&str, String> {
    input["expectedTurnId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or_else(|| "请确认当前回合编号".into())
}

fn current_turn(
    engine: &Engine,
    id: &str,
    expected: &str,
    link: &Value,
) -> Result<(Arc<AppServer>, OwnedTurn), String> {
    let error = "当前回合已变化或不属于此工作台";
    let server = engine
        .connection
        .lock()
        .map_err(|_| error)?
        .clone()
        .ok_or(error)?;
    let owned = server
        .owned_turn(id)
        .filter(|turn| turn.id == expected)
        .ok_or(error)?;
    let thread = read_linked_thread(&server, id, link)?;
    if !is_active(&thread) {
        return Err(error.into());
    }
    let active = latest_turn(&server, id)?;
    if active["id"] != expected || active["status"] != "inProgress" {
        return Err(error.into());
    }
    Ok((server, owned))
}

pub(crate) fn latest_turn(server: &AppServer, id: &str) -> Result<Value, String> {
    let mut latest = server.request(
        "thread/turns/list",
        json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}),
    )?;
    Ok(latest["data"][0].take())
}

pub(super) fn is_active(thread: &Value) -> bool {
    thread["status"] == "active" || thread["status"]["type"] == "active"
}

pub(super) fn read_linked_thread(server: &AppServer, id: &str, link: &Value) -> Result<Value, String> {
    let mut read = server.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    let thread = read["thread"].take();
    if thread["id"] != id
        || thread["cwd"] != link["cwd"]
        || !link["cwd"].as_str().is_some_and(|path| {
            dunce::canonicalize(path)
                .is_ok_and(|resolved| resolved == Path::new(path) && resolved.is_dir())
        })
    {
        return Err("原生会话归属不符".into());
    }
    Ok(thread)
}

fn selected_research_job(input: &Value) -> Result<Option<&str>, String> {
    input.get("researchJobId").map(|value| {
        value.as_str().filter(|id| is_thread_id(id)).ok_or_else(|| "所选采集记录编号无效".into())
    }).transpose()
}

fn require_fields(input: &Value, allowed: &[&str]) -> Result<(), String> {
    let fields = input.as_object().ok_or("会话输入必须是对象")?;
    if fields
        .keys()
        .any(|field| !allowed.contains(&field.as_str()))
    {
        return Err("此请求包含尚未迁移的会话参数".into());
    }
    Ok(())
}

pub(super) fn verify_policy(response: &Value) -> Result<(), String> {
    verify_thread_policy(response, Access::ReadOnly)
}

fn verify_thread_policy(response: &Value, access: Access) -> Result<(), String> {
    let reviewer = &response["approvalsReviewer"];
    if response["sandbox"]["type"] != "readOnly"
        || response["sandbox"]["networkAccess"] != false
        || response["approvalPolicy"] != access.approval()
        || !(reviewer == access.reviewer() || access == Access::Auto && super::actions::reviewer_is_auto(reviewer))
    {
        return Err("原生引擎返回的只读执行权限与请求不符".into());
    }
    Ok(())
}
