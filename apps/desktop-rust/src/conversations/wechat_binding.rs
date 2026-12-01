use super::{index, is_thread_id, legacy_send, recovery};
use crate::{backend::Engine, codex::AppServer, workspace::Workspace};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Target {
    pub thread: String,
    pub cwd: PathBuf,
    pub project: Option<String>,
    pub roots: Vec<Root>,
    pub legacy_policy: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Root {
    pub path: PathBuf,
    pub device: u64,
    pub inode: u64,
}

fn root(path: &Path) -> Result<Root, String> {
    let error = "原会话成果目录无法确认";
    let path = dunce::canonicalize(path).map_err(|_| error)?;
    let directory = crate::file_identity::open_read_only(&path).map_err(|_| error)?;
    if !directory.metadata().is_ok_and(|meta| meta.is_dir()) {
        return Err(error.into());
    }
    let identity = crate::file_identity::identify(&directory).map_err(|_| error)?;
    Ok(Root {
        path,
        device: identity.device,
        inode: identity.inode,
    })
}

pub(crate) fn target(
    engine: &Engine,
    workspace: &Workspace,
    id: &str,
) -> Result<(Target, Arc<AppServer>), String> {
    if !is_thread_id(id) {
        return Err("微信会话编号无效".into());
    }
    let link = index::links(engine)?
        .remove(id)
        .ok_or("只可选择已登记到工作台的会话")?;
    if [
        "controllerContinuation",
        "hostTask",
        "collaboration",
        "chatAnalysis",
        "preparation",
    ]
    .iter()
    .any(|key| !link[*key].is_null() && link[*key] != false)
    {
        return Err("该专用会话不能接收本人微信消息，请选择普通会话".into());
    }
    let server = engine.server()?;
    let result = server.request("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    let thread = &result["thread"];
    if !recovery::matches_thread(thread, &link) {
        return Err("原生会话与工作台登记的归属不符".into());
    }
    let cwd = thread["cwd"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or("原会话的工作目录无效")?;
    let mut roots = vec![root(cwd)?];
    let project = link["projectId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .map(str::to_owned);
    if let Some(id) = &project {
        let projects = workspace.projects().map_err(|_| "原会话项目索引无法读取")?;
        let path = projects
            .iter()
            .find(|record| record["id"] == *id && record["status"] != "missing")
            .and_then(|record| record["path"].as_str());
        if let Some(path) = path {
            let canonical = root(Path::new(path))?;
            if !roots.contains(&canonical) {
                roots.push(canonical);
            }
        }
    }
    let legacy_policy = if link["rustReadOnly"] == true || link["rustWorkspaceWrite"].is_object() {
        None
    } else {
        let offer = legacy_send::offer(engine, workspace, thread, &link)?.summary();
        Some(
            offer["key"]
                .as_str()
                .ok_or("原会话的权限无法确认")?
                .to_owned(),
        )
    };
    Ok((
        Target {
            thread: id.to_owned(),
            cwd: cwd.to_owned(),
            project,
            roots,
            legacy_policy,
        },
        server,
    ))
}

pub(crate) fn result(
    engine: &Engine,
    server: &AppServer,
    target: &Target,
    turn: &str,
    previous: &HashSet<PathBuf>,
) -> Result<(String, Vec<Delivery>), String> {
    let mut history = server.request(
        "thread/turns/list",
        json!({"threadId":target.thread,"limit":20,"sortDirection":"desc","itemsView":"full"}),
    )?;
    let outcome = history["data"]
        .as_array_mut()
        .and_then(|items| items.iter_mut().find(|item| item["id"] == turn))
        .ok_or("原会话中的微信回合无法确认")?;
    if outcome["status"] != "completed" {
        return Ok((
            "本次任务已停止或失败，请打开工作台查看详情。".into(),
            Vec::new(),
        ));
    }
    let mut text = Vec::new();
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    for item in outcome["items"].as_array_mut().into_iter().flatten() {
        if item["type"] == "agentMessage"
            && (item["phase"].is_null() || item["phase"] == "final_answer")
        {
            if let Some(answer) = item["text"]
                .as_str()
                .filter(|answer| !answer.trim().is_empty())
            {
                text.push(crate::conversation_text::ProtocolFilter::default().push(answer));
            }
        }
        if item["type"] == "imageGeneration" && item["status"] == "completed" {
            let path = item["savedPath"].as_str().or_else(|| item["path"].as_str());
            if let Some(file) = path
                .and_then(|path| Artifact::scoped(target, Path::new(path)))
                .filter(|file| file.image)
            {
                if seen.insert(file.path.clone()) {
                    files.push(Delivery::File(file));
                }
            } else {
                files.push(Delivery::Generated(item.take()));
            }
        }
    }
    let text = text.join("\n\n");
    for path in recorded_artifacts(engine, target)? {
        if (!previous.contains(&path) || path.to_str().is_some_and(|path| text.contains(path)))
            && seen.insert(path.clone())
        {
            if let Some(file) = Artifact::scoped(target, &path) {
                files.push(Delivery::File(file));
            }
        }
    }
    Ok((
        if text.is_empty() {
            "本次任务已结束，没有文字回复。".into()
        } else {
            text
        },
        files,
    ))
}

pub(crate) fn recorded_artifacts(
    engine: &Engine,
    target: &Target,
) -> Result<HashSet<PathBuf>, String> {
    let link = index::links(engine)?
        .remove(&target.thread)
        .filter(|link| {
            link["cwd"]
                .as_str()
                .is_some_and(|path| Path::new(path) == target.cwd)
                && link["projectId"].as_str() == target.project.as_deref()
        })
        .ok_or("原会话成果关联已变化")?;
    Ok(link["artifactPaths"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| value.as_str().map(PathBuf::from))
        .collect())
}

pub(crate) struct Artifact {
    pub path: PathBuf,
    pub extension: String,
    pub image: bool,
}

pub(crate) enum Delivery {
    File(Artifact),
    Generated(Value),
}

impl Artifact {
    fn scoped(target: &Target, path: &Path) -> Option<Self> {
        if !path.is_absolute()
            || path.to_str().is_none_or(super::preview::denied)
            || !target
                .roots
                .iter()
                .any(|root| path.starts_with(&root.path) && path != root.path)
        {
            return None;
        }
        let extension = path.extension()?.to_str()?.to_ascii_lowercase();
        let image = matches!(extension.as_str(), "png" | "jpeg" | "jpg" | "webp" | "gif");
        if !image && !matches!(extension.as_str(), "pdf" | "pptx" | "docx" | "xlsx") {
            return None;
        }
        Some(Self {
            path: path.to_owned(),
            extension,
            image,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wechat_artifact_candidates_require_an_owned_directory_and_supported_format() {
        let directory = tempfile::tempdir().unwrap();
        let root = root(directory.path()).unwrap();
        let cwd = root.path.clone();
        let target = Target {
            thread: "00000000-0000-4000-8000-000000000001".into(),
            cwd: cwd.clone(),
            project: None,
            roots: vec![root],
            legacy_policy: None,
        };
        assert!(Artifact::scoped(&target, &cwd.join("成品.pdf")).is_some_and(|file| !file.image));
        assert!(Artifact::scoped(&target, &cwd.join("结果.PNG")).is_some_and(|file| file.image));
        for path in [
            cwd.join(".env-example.pdf"),
            cwd.join("unknown.zip"),
            cwd.join("../outside.pdf"),
        ] {
            assert!(Artifact::scoped(&target, &path).is_none(), "{path:?}");
        }
    }
}
