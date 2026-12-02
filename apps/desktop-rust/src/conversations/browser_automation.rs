use super::{index, is_thread_id, recovery, sending};
use crate::{
    backend::Engine,
    codex::AppServer,
    file_identity::{self, Identity},
};
use std::path::{Path, PathBuf};

pub(crate) struct Directory {
    path: PathBuf,
    identity: Identity,
    legacy: bool,
}

impl Directory {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn unchanged(&self) -> bool {
        file_identity::matches_directory(&self.path, &self.identity)
    }
}

fn eligible(link: &serde_json::Value, legacy: bool) -> bool {
    let managed = link["rustReadOnly"] == true || link["rustWorkspaceWrite"].is_object();
    if legacy == managed || (!legacy && link["rustBrowserTool"] != true) {
        return false;
    }
    [
        "controllerContinuation",
        "hostTask",
        "collaboration",
        "chatAnalysis",
        "preparation",
        "taskId",
        "workflowKind",
    ]
    .iter()
    .all(|field| link[*field].is_null())
        && (link["historySource"].is_null() || (!legacy && link["rustProductTool"] == true))
        && ["rustPublishingTool", "rustMobileTool"]
            .iter()
            .all(|field| link[*field] != true)
}

pub(crate) fn directory(
    engine: &Engine,
    server: &AppServer,
    thread: &str,
    legacy: bool,
) -> Result<Option<Directory>, String> {
    if !is_thread_id(thread) {
        return Err("浏览器会话编号无效。".into());
    }
    let links = index::links(engine)?;
    let Some(link) = links.get(thread).filter(|link| eligible(link, legacy)) else {
        return Ok(None);
    };
    if legacy {
        let native = sending::read_linked_thread(server, thread, link)?;
        if !recovery::history_tools(engine, &native, link).is_ok_and(|tools| {
            tools.as_array().is_some_and(|tools| {
                let mut browser = tools
                    .iter()
                    .filter(|tool| tool["name"] == crate::codex::BROWSER_TOOL);
                browser.next().is_some_and(|tool| {
                    tool["namespace"].is_null()
                        && tool["inputSchema"]["properties"]["operation"].is_object()
                }) && browser.next().is_none()
            })
        }) {
            return Ok(None);
        }
    }
    let path = link["cwd"]
        .as_str()
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("原网页任务的工作目录无效。")?;
    let original =
        file_identity::open_read_only(&path).map_err(|_| "网页任务工作目录暂不可用。")?;
    let identity =
        file_identity::identify(&original).map_err(|_| "原网页任务的工作目录无法确认。")?;
    let directory = Directory {
        path,
        identity,
        legacy,
    };
    if !directory.unchanged() {
        return Err("网页任务工作目录已变化。".into());
    }
    Ok(Some(directory))
}

pub(crate) fn verify(
    engine: &Engine,
    server: &AppServer,
    thread: &str,
    directory: &Directory,
) -> Result<(), String> {
    let links = index::links(engine)?;
    let link = links
        .get(thread)
        .filter(|link| {
            eligible(link, directory.legacy)
                && link["cwd"].as_str().map(Path::new) == Some(directory.path())
        })
        .ok_or("原网页任务的会话归属已变化。")?;
    sending::read_linked_thread(server, thread, link)?;
    Ok(())
}
