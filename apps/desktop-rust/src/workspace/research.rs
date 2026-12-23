use super::{
    history::{directory, open_file, read_limited, trash::current_directory},
    Workspace,
};
use crate::{
    conversations::is_thread_id,
    file_identity::{identify, Identity},
};
use cap_std::{ambient_authority, fs::Dir};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    error::Error,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const COLLECTIONS: &str = "research/collections";
const RECORD_LIMIT: u64 = 8 * 1024 * 1024;
const JOB_RECORD: record_write::Record = record_write::Record {
    file: "job.json",
    stage: ".job-update",
    limit: RECORD_LIMIT,
};

#[path = "research_accounts.rs"]
mod account_book;
#[allow(unused_imports)]
pub(crate) use account_book::add_account;
#[path = "research_links.rs"]
mod links;
#[allow(unused_imports)]
pub(crate) use links::LinkRun;
#[path = "research_downloads.rs"]
pub(crate) mod downloads;
#[path = "research_feedback.rs"]
pub(crate) mod feedback;
#[path = "research_record_write.rs"]
mod record_write;
#[path = "research_topics.rs"]
pub(crate) mod topics;

pub(crate) enum Read<'a> {
    Accounts,
    Jobs,
    Job(&'a str),
}

#[allow(dead_code)]
pub(crate) fn route(path: &str) -> Option<(&str, Read<'_>)> {
    let (project, route) = path
        .strip_prefix("/api/research/projects/")?
        .split_once('/')?;
    if !is_thread_id(project) {
        return None;
    }
    let action = match route {
        "accounts" => Read::Accounts,
        "jobs" => Read::Jobs,
        path => Read::Job(path.strip_prefix("jobs/").filter(|id| is_thread_id(id))?),
    };
    Some((project, action))
}

#[cfg(test)]
pub(crate) fn read(
    workspace: &Workspace,
    project: &str,
    action: Read<'_>,
) -> Result<Value, Box<dyn Error>> {
    read_active(workspace, project, action, None)
}

pub(crate) fn read_active(
    workspace: &Workspace,
    project: &str,
    action: Read<'_>,
    active: Option<&str>,
) -> Result<Value, Box<dyn Error>> {
    let root = Anchor::open(workspace, project)?;
    let value = match action {
        Read::Accounts => {
            let _guard = workspace
                .settings_guard
                .lock()
                .map_err(|_| "账号库暂不可读")?;
            account_book::accounts(&root.dir, project)?
        }
        Read::Jobs => jobs(&root.dir, project, active)?,
        Read::Job(id) => job(
            &directory(&root.dir, Path::new(COLLECTIONS))?,
            project,
            id,
            active,
        )?
        .map(public_job)
        .ok_or("没有找到该采集记录")?,
    };
    root.check(workspace, project)?;
    Ok(value)
}

pub(crate) fn retry_source(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<(Value, Value), Box<dyn Error>> {
    if !is_thread_id(id) {
        return Err("采集任务编号无效".into());
    }
    let root = Anchor::open(workspace, project)?;
    let collections = directory(&root.dir, Path::new(COLLECTIONS))?;
    let dir = record_write::directory(&collections, id)?.ok_or("采集记录不可读取")?;
    let identity = identify(&dir.try_clone()?.into_std_file())?;
    let path = root.path.join(COLLECTIONS).join(id);
    if !current_directory(&path, &identity) {
        return Err("采集任务目录已变化".into());
    }
    let job = read_job(&dir, project, id, None)?.ok_or("采集记录不可读取")?;
    if job["status"] == "unknown" {
        return Err("上次任务的退出状态待确认，请先核对记录".into());
    }
    if !matches!(
        job["status"].as_str(),
        Some("failed" | "partial" | "blocked" | "cancelled")
    ) {
        return Err("此任务当前没有可重试项".into());
    }
    let bytes = read_limited(open_file(&dir, Path::new("request.json"))?, 32_000)?;
    if let Some(expected) = job.get("requestSha256") {
        if expected != &format!("{:x}", Sha256::digest(&bytes)) {
            return Err("原始请求已变化，请核对本批之后重新输入链接".into());
        }
    }
    let input: Value = serde_json::from_slice(&bytes)?;
    if input["source"] != job["source"] {
        return Err("原始请求与采集任务归属不符".into());
    }
    root.check(workspace, project)?;
    if !current_directory(&path, &identity) {
        return Err("采集任务目录已变化".into());
    }
    Ok((job, input))
}

fn public_job(mut job: Value) -> Value {
    if let Some(object) = job.as_object_mut() {
        object.remove("requestSha256");
    }
    job
}

struct Anchor {
    key: &'static str,
    registration: (Value, (u64, u64)),
    dir: Dir,
    path: PathBuf,
    identity: Identity,
}

impl Anchor {
    fn open(workspace: &Workspace, project: &str) -> Result<Self, Box<dyn Error>> {
        Self::for_business(workspace, "research", project)
    }

    fn for_business(
        workspace: &Workspace,
        key: &'static str,
        project: &str,
    ) -> Result<Self, Box<dyn Error>> {
        let registration = workspace
            .registered_business_with_identity(key, project)?
            .ok_or("业务资料保存位置未登记")?;
        let path = dunce::canonicalize(
            registration.0["path"]
                .as_str()
                .ok_or("业务资料保存位置无效")?,
        )?;
        let dir = Dir::open_ambient_dir(&path, ambient_authority())?;
        let identity = identify(&dir.try_clone()?.into_std_file())?;
        if (identity.device, identity.inode) != registration.1 {
            return Err("业务资料保存位置已变化，请刷新后重试".into());
        }
        Ok(Self {
            key,
            registration,
            dir,
            path,
            identity,
        })
    }

    fn check(&self, workspace: &Workspace, project: &str) -> Result<(), Box<dyn Error>> {
        if workspace
            .registered_business_with_identity(self.key, project)?
            .as_ref()
            != Some(&self.registration)
            || !current_directory(&self.path, &self.identity)
        {
            return Err("业务资料保存位置已变化，请刷新后重试".into());
        }
        Ok(())
    }
}

fn web_url(value: &Value) -> Option<String> {
    let mut url = tauri::Url::parse(value.as_str()?).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let video = (url.host_str() == Some("www.youtube.com") && url.path() == "/watch")
        .then(|| {
            url.query_pairs()
                .find(|(k, _)| k == "v")
                .map(|(_, v)| v.into_owned())
        })
        .flatten()
        .filter(|id| {
            id.len() == 11
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        });
    url.set_query(None);
    url.set_fragment(None);
    if let Some(id) = video {
        url.query_pairs_mut().append_pair("v", &id);
    }
    Some(url.into())
}

fn job(
    root: &Dir,
    project: &str,
    id: &str,
    active: Option<&str>,
) -> Result<Option<Value>, Box<dyn Error>> {
    let Some(dir) = record_write::directory(root, id)? else {
        return Ok(None);
    };
    read_job(&dir, project, id, active)
}

fn read_job(
    dir: &Dir,
    project: &str,
    id: &str,
    active: Option<&str>,
) -> Result<Option<Value>, Box<dyn Error>> {
    let Some(bytes) = JOB_RECORD.read(dir)? else {
        return Ok(None);
    };
    let mut value: Value = serde_json::from_slice(&bytes)?;
    if value["projectId"] != project
        || value["id"] != id
        || !matches!(
            value["source"].as_str(),
            Some("link" | "downloads" | "xhs" | "douyin")
        )
        || !matches!(
            value["status"].as_str(),
            Some(
                "running" | "complete" | "partial" | "blocked" | "failed" | "unknown" | "cancelled"
            )
        )
        || value["createdAt"]
            .as_str()
            .and_then(|date| OffsetDateTime::parse(date, &Rfc3339).ok())
            .is_none()
        || !value["title"].is_string()
        || !value["message"].is_string()
        || !value["warnings"].is_array()
    {
        return Err("采集记录格式或归属无效".into());
    }
    let download_job = value["source"] == "downloads";
    for item in value["items"].as_array_mut().ok_or("采集内容格式无效")? {
        // Earlier YouTube download records stored no comment field.
        if download_job && item["platform"] == "youtube" && item.get("comments").is_none()
            && item["noteId"].as_str().is_some_and(|id| downloads::works_id("youtube", id))
        {
            item["comments"] = json!([]);
        }
        if !item.is_object() || !item["comments"].is_array() {
            return Err("采集内容格式无效".into());
        }
        item["url"] = json!(web_url(&item["url"]));
    }
    value["target"] = json!(web_url(&value["target"]).unwrap_or_default());
    for item in value["downloads"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .filter(|item| item.is_object())
    {
        item["url"] = json!(web_url(&item["url"]).unwrap_or_default());
    }
    if value["status"] == "running" && active != Some(id) {
        value["status"] = json!("unknown");
        value["message"] = json!("上次采集状态未确认，请核对已保存的证据。");
    }
    value
        .as_object_mut()
        .ok_or("采集记录格式无效")?
        .retain(|key, _| {
            matches!(
                key.as_str(),
                "id" | "projectId"
                    | "source"
                    | "target"
                    | "createdAt"
                    | "status"
                    | "title"
                    | "message"
                    | "warnings"
                    | "items"
                    | "downloads"
                    | "comparison"
                    | "accountId"
                    | "evidencePath"
                    | "requestSha256"
            )
        });
    Ok(Some(value))
}

fn jobs(root: &Dir, project: &str, active: Option<&str>) -> Result<Value, Box<dyn Error>> {
    let root = match directory(root, Path::new(COLLECTIONS)) {
        Ok(root) => root,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(json!([])),
        Err(error) => return Err(error.into()),
    };
    let mut summaries = Vec::new();
    for entry in root.entries()? {
        let entry = entry?;
        let Some(id) = entry
            .file_name()
            .into_string()
            .ok()
            .filter(|id| is_thread_id(id))
        else {
            continue;
        };
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let summary = match job(&root, project, &id, active) {
            Ok(Some(value)) => {
                json!({"id":id,"projectId":project,"source":value["source"],"createdAt":value["createdAt"],
                "target":value["target"],"title":value["title"],"status":value["status"],"message":value["message"],
                "itemCount":value["items"].as_array().map_or(0, Vec::len)})
            }
            Ok(None) => continue,
            Err(_) => {
                let date = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|stamp| OffsetDateTime::from(stamp.into_std()).format(&Rfc3339).ok());
                json!({"id":id,"projectId":project,"source":"link","target":"","createdAt":date,
                    "title":"采集记录无法读取","status":"unknown","message":"记录已保留，请检查该记录所在目录。",
                    "warnings":["此记录的内容或归属无法核实。"],"itemCount":0})
            }
        };
        let stamp = summary["createdAt"]
            .as_str()
            .and_then(|value| OffsetDateTime::parse(value, &Rfc3339).ok());
        summaries.push((stamp, id, summary));
    }
    summaries.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Ok(json!(summaries
        .into_iter()
        .take(50)
        .map(|(_, _, job)| job)
        .collect::<Vec<_>>()))
}

#[cfg(test)]
#[test]
fn research_reads_legacy_records_from_the_bound_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let app = crate::profile::safe_subdir(&root, "app").unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let workspace = Workspace::new(app, projects);
    let boot = workspace.bootstrap().unwrap();
    let project = &boot["businessWorkspaces"]["research"];
    let id = project["id"].as_str().unwrap();
    let other = boot["businessWorkspaces"]["products"]["id"]
        .as_str()
        .unwrap();
    let directory = Path::new(project["path"].as_str().unwrap()).join("research");
    let account = uuid::Uuid::new_v4().to_string();
    let collected = uuid::Uuid::new_v4().to_string();
    let damaged = uuid::Uuid::new_v4().to_string();
    let downloaded = uuid::Uuid::new_v4().to_string();
    let path = directory.join("collections").join(&collected);
    let damaged_path = directory.join("collections").join(&damaged);
    let downloaded_path = directory.join("collections").join(&downloaded);
    std::fs::create_dir_all(&path).unwrap();
    std::fs::create_dir(&damaged_path).unwrap();
    std::fs::create_dir(&downloaded_path).unwrap();
    let write = |path, value: Value| std::fs::write(path, value.to_string()).unwrap();
    write(
        directory.join("accounts.json"),
        json!([{"id":account,"projectId":id,
        "name":"关注账号","platform":"douyin","url":"https://www.douyin.com/user/subject?tracking=example"}]),
    );
    let original = json!({"id":collected,"projectId":id,"source":"link","target":"https://www.douyin.com/video/123",
        "createdAt":"2026-10-21T13:02:12.000Z","status":"running","title":"作品","message":"旧任务",
        "warnings":[],"items":[{"title":"作品","text":"原文","comments":[{"author":"读者","text":"评论样本"}]}]});
    write(path.join("job.json"), original.clone());
    let download_record = json!({"id":downloaded,"projectId":id,"source":"downloads",
        "target":"https://www.youtube.com/watch?v=0123456789A","createdAt":"2026-10-21T13:02:12Z",
        "status":"complete","title":"批量下载","message":"已保存","warnings":[],
        "items":[{"platform":"youtube","noteId":"0123456789A","title":"旧下载记录"}]});
    write(downloaded_path.join("job.json"), download_record.clone());
    write(
        damaged_path.join("job.json"),
        json!({"id":damaged,"projectId":other}),
    );
    let accounts = read(&workspace, id, Read::Accounts).unwrap();
    assert_eq!(accounts[0]["name"], "关注账号");
    assert_eq!(accounts[0]["url"], "https://www.douyin.com/user/subject");
    let jobs = read(&workspace, id, Read::Jobs).unwrap();
    let jobs = jobs.as_array().unwrap();
    assert!(jobs
        .iter()
        .any(|row| row["id"] == collected && row["itemCount"] == 1 && row.get("items").is_none()));
    assert!(jobs
        .iter()
        .any(|row| row["id"] == damaged && row["title"] == "采集记录无法读取"));
    let detail = read(&workspace, id, Read::Job(&collected)).unwrap();
    assert_eq!(detail["items"][0]["comments"][0]["text"], "评论样本");
    assert_eq!(detail["status"], "unknown");
    let detail = read(&workspace, id, Read::Job(&downloaded)).unwrap();
    assert_eq!(detail["items"][0]["comments"], json!([]));
    assert_eq!(std::fs::read_to_string(downloaded_path.join("job.json")).unwrap(), download_record.to_string());
    assert!(read(&workspace, id, Read::Job(&damaged)).is_err());
    assert!(read(&workspace, other, Read::Accounts).is_err());
    assert_eq!(
        std::fs::read_to_string(path.join("job.json")).unwrap(),
        original.to_string()
    );
}
