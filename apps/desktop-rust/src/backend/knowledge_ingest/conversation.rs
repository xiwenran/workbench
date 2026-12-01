use super::{index, is_thread_id, latest_turn, public_value, read_linked_thread, verify_policy};
use crate::{
    backend::{
        ai_providers, knowledge_ingest as ingest, knowledge_intake as intake,
        knowledge_sync as sync, Engine,
    },
    codex::AppServer,
    workspace::{knowledge::ingest::Library, write_json, Workspace},
};
use serde_json::{json, Value};
use std::path::Path;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const BOUNDARY: &str = "无法确认知识准备会话的原项目、只读权限和工具边界";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PreparationKind {
    Ingest,
    Intake,
    Sync,
}

impl PreparationKind {
    fn name(self) -> &'static str {
        match self {
            Self::Ingest => "ingest",
            Self::Intake => "intake",
            Self::Sync => "sync",
        }
    }

    fn workflow(self) -> &'static str {
        match self {
            Self::Ingest => "obsidian-wiki",
            Self::Intake => "obsidian-intake",
            Self::Sync => "obsidian-sync",
        }
    }

    fn from_link(link: &Value) -> Option<Self> {
        let preparation = &link["preparation"];
        match preparation["workflowId"].as_str()? {
            "obsidian-wiki" if preparation["intake"].is_null() && preparation["sync"].is_null() => {
                Some(Self::Ingest)
            }
            "obsidian-intake"
                if preparation["ingest"].is_null() && preparation["sync"].is_null() =>
            {
                Some(Self::Intake)
            }
            "obsidian-sync"
                if preparation["ingest"].is_null()
                    && preparation["intake"].is_null()
                    && link["rustKnowledgePreparation"] == true =>
            {
                Some(Self::Sync)
            }
            _ => None,
        }
    }
}

pub(super) fn restricted(link: &Value) -> bool {
    let Some(kind) = PreparationKind::from_link(link) else {
        return false;
    };
    let prep = &link["preparation"];
    let current = link["rustKnowledgePreparation"] == true
        && link["rustReadOnly"] == true
        && link["echo"].is_null()
        && link["echoHooks"].is_null();
    let legacy = link["rustKnowledgePreparation"].is_null()
        && prep["mode"] == "knowledgePreparation"
        && prep["contractVersion"] == 1
        && prep["requestId"] == prep[kind.name()]["runId"];
    (current || legacy)
        && matches!(link["provider"].as_str(), Some("openai" | "deepseek"))
        && prep[kind.name()]["runId"]
            .as_str()
            .is_some_and(is_thread_id)
        && prep[kind.name()]["projectId"]
            .as_str()
            .is_some_and(|id| (legacy && link["projectId"].is_null()) || link["projectId"] == id)
        && [
            "hostTask",
            "collaboration",
            "chatAnalysis",
            "controllerContinuation",
            "rustWorkspaceWrite",
            "rustPublishingTool",
            "rustProductTool",
            "rustMobileTool",
            "rustBoundEcho",
        ]
        .iter()
        .all(|key| link[*key].is_null())
}

pub(crate) fn open_knowledge_preparation(
    engine: &Engine,
    cwd: &Path,
    project: &str,
    run: &str,
    kind: PreparationKind,
    instructions: &str,
) -> Result<Value, String> {
    if !is_thread_id(run) || dunce::canonicalize(cwd).ok().as_deref() != Some(cwd) {
        return Err("沉淀项目目录已变化".into());
    }
    let mut records = index::records(engine)?;
    let server = engine.server()?;
    let mut matched = records
        .iter()
        .filter(|link| link["preparation"][kind.name()]["runId"] == run);
    if let Some(link) = matched.next() {
        if matched.next().is_some() || !belongs(link, cwd, project, run, kind) {
            return Err("沉淀运行已关联其他会话".into());
        }
        let id = link["threadId"]
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or(BOUNDARY)?;
        verify_legacy_connection(engine, link)?;
        let thread = read_linked_thread(&server, id, link)?;
        return Ok(json!({"thread":public_value(&thread,0),"link":link}));
    }
    let deepseek = ai_providers::active_default_deepseek(&engine.app_data);
    let provider = if deepseek.is_some() {
        "deepseek"
    } else {
        "openai"
    };
    let mut params = settings(engine, &server, cwd, instructions, provider)?;
    if let Some((model, effort)) = deepseek {
        params["model"] = model.into();
        params["config"]["model_reasoning_effort"] = effort.into();
    }
    params["historyMode"] = "paginated".into();
    let result = server.request("thread/start", params)?;
    verify_policy(&result)?;
    let thread = &result["thread"];
    let id = thread["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or(BOUNDARY)?;
    verify_thread(thread, id, &json!(cwd), provider)?;
    verify_tools(&server, id)?;
    if records.iter().any(|link| link["threadId"] == id) {
        return Err(BOUNDARY.into());
    }
    let created = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|error| error.to_string())?;
    let mut link = json!({"threadId":id,"cwd":cwd,"projectId":project,"createdAt":created,"provider":provider,
        "rustReadOnly":true,"rustConnection":server.connection_nonce(),"rustKnowledgePreparation":true,
        "preparation":{"requestId":run,"workflowId":kind.workflow()}});
    link["preparation"][kind.name()] = json!({"projectId":project,"runId":run});
    records.push(link.clone());
    write_json(
        &engine
            .app_data
            .join("codex-managed-conversation-links.json"),
        &json!(records),
    )
    .map_err(|_| "沉淀准备会话关联未保存")?;
    Ok(json!({"thread":public_value(thread,0),"link":link}))
}

pub(crate) fn read_knowledge_preparation(
    engine: &Engine,
    cwd: &Path,
    project: &str,
    run: &str,
    id: &str,
    kind: PreparationKind,
) -> Result<(String, String, String), String> {
    let links = index::links(engine)?;
    let link = links
        .get(id)
        .filter(|link| belongs(link, cwd, project, run, kind))
        .ok_or(BOUNDARY)?;
    verify_legacy_connection(engine, link)?;
    let server = engine.server()?;
    verify_idle(&server, id, link)?;
    let turn = latest_turn(&server, id)?;
    if turn["status"] != "completed" {
        return Err("最新沉淀准备回合尚未成功完成".into());
    }
    let turn_id = turn["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("原生回合编号无效")?;
    let final_item = turn["items"]
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .rev()
                .find(|item| item["type"] == "agentMessage" && item["phase"] == "final_answer")
        })
        .ok_or("最新回合缺少公开最终建议正文")?;
    let item_id = final_item["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("原生建议编号无效")?;
    let text = final_item["text"]
        .as_str()
        .filter(|body| !body.trim().is_empty())
        .ok_or("最新回合缺少公开最终建议正文")?;
    verify_idle(&server, id, link)?;
    if latest_turn(&server, id)? != turn {
        return Err("最新公开回复已变化，请重新审阅".into());
    }
    Ok((turn_id.into(), item_id.into(), text.into()))
}

pub(super) fn prepare_followup(
    engine: &Engine,
    workspace: &Workspace,
    server: &AppServer,
    id: &str,
    link: &Value,
    current: &Value,
) -> Result<String, String> {
    if !restricted(link) || server.owned_turn(id).is_some() {
        return Err(BOUNDARY.into());
    }
    verify_legacy_connection(engine, link)?;
    let kind = PreparationKind::from_link(link).ok_or(BOUNDARY)?;
    let material = match kind {
        PreparationKind::Ingest => ingest::prompt(workspace, &engine.app_data, link)?,
        PreparationKind::Intake => intake::prompt(workspace, &engine.app_data, link)?,
        PreparationKind::Sync => sync::prompt(workspace, engine, link)?,
    };
    let provider = link["provider"].as_str().ok_or(BOUNDARY)?;
    if link["rustConnection"] == server.connection_nonce() {
        verify_thread(current, id, &link["cwd"], provider)?;
    } else {
        let cwd = link["cwd"].as_str().map(Path::new).ok_or(BOUNDARY)?;
        let instructions = match kind {
            PreparationKind::Ingest => ingest::instructions(),
            PreparationKind::Intake => intake::instructions(),
            PreparationKind::Sync => sync::instructions(),
        };
        let mut params = settings(engine, server, cwd, &instructions, provider)?;
        params["threadId"] = id.into();
        params["excludeTurns"] = true.into();
        params["deferGoalContinuation"] = true.into();
        if link["rustKnowledgePreparation"] != true {
            let detached = server.request("thread/unsubscribe", json!({"threadId":id}))?;
            if !matches!(
                detached["status"].as_str(),
                Some("unsubscribed" | "notLoaded")
            ) {
                return Err(BOUNDARY.into());
            }
        }
        let result = server.request("thread/resume", params)?;
        verify_policy(&result)?;
        verify_thread(&result["thread"], id, &link["cwd"], provider)?;
        if super::is_active(&result["thread"]) {
            return Err("原会话仍在处理，请稍候".into());
        }
    }
    verify_tools(server, id)?;
    Ok(material)
}

fn belongs(link: &Value, cwd: &Path, project: &str, run: &str, kind: PreparationKind) -> bool {
    restricted(link)
        && PreparationKind::from_link(link) == Some(kind)
        && link["cwd"] == json!(cwd)
        && link["preparation"][kind.name()]["projectId"] == project
        && link["preparation"][kind.name()]["runId"] == run
}

fn verify_legacy_connection(engine: &Engine, link: &Value) -> Result<(), String> {
    if link["rustKnowledgePreparation"] != true
        && !Library::active(&engine.app_data)?
            .matches_connection(&link["preparation"]["connection"])
    {
        return Err("旧知识准备会话的授权知识库已变化".into());
    }
    Ok(())
}

fn settings(
    engine: &Engine,
    server: &AppServer,
    cwd: &Path,
    instructions: &str,
    provider: &str,
) -> Result<Value, String> {
    let effective = server.request("config/read", json!({"cwd":cwd,"includeLayers":false}))?;
    let restricted = super::super::recovery::recovery_config(server, &effective["config"], true)?;
    let mut config = if provider == "deepseek" {
        ai_providers::deepseek_thread_config(&engine.app_data)?
    } else {
        json!({})
    };
    config
        .as_object_mut()
        .ok_or(BOUNDARY)?
        .extend(restricted.as_object().ok_or(BOUNDARY)?.clone());
    Ok(
        json!({"cwd":cwd,"modelProvider":provider,"sandbox":"read-only","approvalPolicy":"never",
        "approvalsReviewer":"user","environments":[],"developerInstructions":instructions,"config":config}),
    )
}

fn verify_thread(thread: &Value, id: &str, cwd: &Value, provider: &str) -> Result<(), String> {
    if thread["id"] != id
        || &thread["cwd"] != cwd
        || thread["modelProvider"] != provider
        || !thread["environments"].as_array().is_some_and(Vec::is_empty)
    {
        return Err(BOUNDARY.into());
    }
    Ok(())
}

fn verify_idle(server: &AppServer, id: &str, link: &Value) -> Result<(), String> {
    let thread = read_linked_thread(server, id, link)?;
    if thread["modelProvider"] != link["provider"]
        || !matches!(
            thread["status"]["type"].as_str(),
            Some("idle" | "notLoaded")
        )
        || server.owned_turn(id).is_some()
        || server.compacting(id)
    {
        return Err("沉淀建议会话仍在执行或状态不可确认".into());
    }
    Ok(())
}

fn verify_tools(server: &AppServer, id: &str) -> Result<(), String> {
    let tools = server.request(
        "mcpServerStatus/list",
        json!({"threadId":id,"detail":"full"}),
    )?;
    if !tools["nextCursor"].is_null()
        || !tools["data"].as_array().is_some_and(|rows| {
            rows.iter().all(|row| {
                row["tools"]
                    .as_object()
                    .is_some_and(serde_json::Map::is_empty)
            })
        })
    {
        return Err(BOUNDARY.into());
    }
    Ok(())
}
