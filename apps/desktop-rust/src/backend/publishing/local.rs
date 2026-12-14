use crate::file_identity::export_directory_is_current;
use super::{child, optional_json};
#[cfg(feature = "desktop")]
use crate::workspace::history;
use crate::{
    backend::{error, json_response, Backend, Body},
    conversations::is_thread_id,
    file_identity::{identify, Identity},
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode, Uri};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use time::{macros::format_description, OffsetDateTime};
use uuid::Uuid;

pub(super) mod schedule;

enum Operation {
    Drafts(Option<String>),
    Draft(String),
    DraftPreview,
    DraftSave,
    Plans,
    Plan(String),
    PlanPreview,
    PlanSave,
}

pub(in crate::backend) struct Action(String, Operation);

pub(in crate::backend) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    let parts = uri
        .path()
        .strip_prefix("/api/projects/")?
        .split('/')
        .collect::<Vec<_>>();
    let [project, collection, tail @ ..] = parts.as_slice() else {
        return None;
    };
    if !is_thread_id(project) {
        return None;
    }
    let action = match (method, *collection, tail) {
        (&Method::GET, "local-drafts", []) => {
            let filter = uri
                .query()
                .and_then(|query| url::Url::parse(&format!("http://127.0.0.1/?{query}")).ok())
                .and_then(|url| {
                    url.query_pairs()
                        .find(|(key, _)| key == "artifactId")
                        .map(|(_, value)| value.into_owned())
                });
            Operation::Drafts(filter.filter(|value| !value.is_empty()))
        }
        (&Method::GET, "local-drafts", [id]) if is_thread_id(id) => Operation::Draft((*id).into()),
        (&Method::POST, "local-drafts", ["preview"]) => Operation::DraftPreview,
        (&Method::POST, "local-drafts", []) => Operation::DraftSave,
        (&Method::GET, "local-plans", []) => Operation::Plans,
        (&Method::GET, "local-plans", [id]) if is_thread_id(id) => Operation::Plan((*id).into()),
        (&Method::POST, "local-plans", ["preview"]) => Operation::PlanPreview,
        (&Method::POST, "local-plans", []) => Operation::PlanSave,
        _ => return None,
    };
    Some(Action((*project).into(), action))
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    let input = if matches!(
        &action.1,
        Operation::DraftPreview
            | Operation::DraftSave
            | Operation::PlanPreview
            | Operation::PlanSave
    ) {
        let Ok(bytes) = Limited::new(body, 2_000_000).collect().await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "发布参数过大");
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes.to_bytes()) else {
            return error(StatusCode::BAD_REQUEST, "发布参数格式无效");
        };
        value
    } else {
        Value::Null
    };
    match tokio::task::spawn_blocking(move || {
        let root = project_path(&backend, &action.0)?;
        let store = Store::open(root, action.0)?;
        store.execute(action.1, input)
    })
    .await
    {
        Ok(Ok((status, result))) => json_response(status, result),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "本地发布记录操作未完成"),
    }
}

fn project_path(backend: &Backend, id: &str) -> Result<PathBuf, String> {
    let indexed = backend
        .workspace
        .projects()
        .map_err(|_| "项目目录无法读取")?
        .into_iter()
        .find(|entry| entry["id"] == id && entry["status"] != "missing");
    let publishing = backend
        .workspace
        .registered_business("publishing", id)
        .map_err(|_| "发布工作区归属无法核对")?;
    if let (Some(indexed), Some(publishing)) = (&indexed, &publishing) {
        if indexed["path"] != publishing["path"] {
            return Err("项目与发布工作区编号冲突".into());
        }
    }
    let row = publishing.or(indexed).ok_or("当前项目未登记或目录不可用")?;
    row["path"]
        .as_str()
        .map(PathBuf::from)
        .ok_or_else(|| "当前项目没有有效目录".into())
}

struct Store {
    path: PathBuf,
    dir: Dir,
    identity: Identity,
    project: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftInput {
    artifact_id: String,
    image_indexes: Option<Vec<usize>>,
    title: Option<String>,
    body: Option<String>,
    cover_index: Option<usize>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DraftImage {
    artifact_id: String,
    image_index: usize,
    path: PathBuf,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    schema_version: u8,
    id: String,
    project_id: String,
    artifact_id: String,
    created_at: String,
    title: String,
    body: String,
    images: Vec<DraftImage>,
    cover_index: usize,
}

impl Store {
    fn open(path: PathBuf, project: String) -> Result<Self, String> {
        let dir = Dir::open_ambient_dir(&path, ambient_authority())
            .map_err(|_| "当前项目目录无法读取")?;
        let identity = dir_identity(&dir)?;
        let store = Self {
            path,
            dir,
            identity,
            project,
        };
        store.check_root()?;
        Ok(store)
    }

    fn check_root(&self) -> Result<(), String> {
        if export_directory_is_current(&self.path, &self.identity) {
            Ok(())
        } else {
            Err("项目目录已变化，请重新打开".into())
        }
    }

    fn execute(&self, operation: Operation, input: Value) -> Result<(StatusCode, Value), String> {
        let (status, result) = match operation {
            Operation::Drafts(filter) => {
                let drafts = self
                    .ids("drafts")?
                    .iter()
                    .map(|id| self.read_draft(id, false))
                    .collect::<Result<Vec<_>, _>>()?;
                let result = drafts
                    .into_iter()
                    .filter(|draft| filter.as_ref().is_none_or(|id| &draft.artifact_id == id))
                    .collect::<Vec<_>>();
                (StatusCode::OK, json!(result))
            }
            Operation::Draft(id) => (StatusCode::OK, json!(self.read_draft(&id, true)?)),
            Operation::DraftPreview | Operation::DraftSave => {
                if matches!(operation, Operation::DraftSave)
                    && ["title", "body"]
                        .iter()
                        .any(|field| input.get(field).is_some_and(|value| !value.is_string()))
                {
                    return Err("草稿文字格式不正确".into());
                }
                let input: DraftInput =
                    serde_json::from_value(input).map_err(|_| "草稿参数格式无效")?;
                let mut images = self.select_images(&input.artifact_id, input.image_indexes.as_deref(),
                    matches!(operation, Operation::DraftSave))?;
                if matches!(operation, Operation::DraftPreview) {
                    sort_images(&mut images);
                    (
                        StatusCode::OK,
                        json!({"images":images,"title":"","body":"","coverIndex":0}),
                    )
                } else {
                    if input.image_indexes.is_none() {
                        sort_images(&mut images);
                    }
                    let cover_index = input.cover_index.unwrap_or(0);
                    if cover_index >= images.len() {
                        return Err("请选择有效封面".into());
                    }
                    let draft = Draft {
                        schema_version: 1,
                        id: Uuid::new_v4().to_string(),
                        project_id: self.project.clone(),
                        artifact_id: input.artifact_id,
                        created_at: now()?,
                        title: input.title.unwrap_or_default(),
                        body: input.body.unwrap_or_default(),
                        images,
                        cover_index,
                    };
                    let value = json!(draft);
                    self.write("drafts", &draft.id, &value)?;
                    (StatusCode::CREATED, value)
                }
            }
            Operation::Plans => {
                let plans = self
                    .ids("plans")?
                    .iter()
                    .map(|id| self.read_plan(id))
                    .collect::<Result<Vec<_>, _>>()?;
                (StatusCode::OK, json!(plans))
            }
            Operation::Plan(id) => (StatusCode::OK, self.read_plan(&id)?),
            Operation::PlanPreview => (StatusCode::OK, schedule::preview(self, &input, true)?),
            Operation::PlanSave => self.save_plan(&input)?,
        };
        self.check_root()?;
        Ok((status, result))
    }

    fn save_plan(&self, input: &Value) -> Result<(StatusCode, Value), String> {
        let request_id = input.get("requestId").map(|value| {
            value.as_str().filter(|id| is_thread_id(id)).ok_or("保存请求编号无效")
        }).transpose()?;
        let id = request_id.map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
        let digest = request_id.map(|_| {
            serde_json::to_vec(&input["entries"]).map(|bytes| format!("{:x}", Sha256::digest(bytes)))
                .map_err(|_| "排期内容无法核对")
        }).transpose()?;
        let receipt = || -> Result<Option<Value>, String> {
            let Some(digest) = &digest else { return Ok(None); };
            let Some(saved) = self.read_optional("plans", &id)? else { return Ok(None); };
            if saved["status"] != "local" || saved["requestDigest"].as_str() != Some(digest.as_str()) {
                return Err("此次排期与原保存请求不一致，请重新校验后保存".into());
            }
            Ok(Some(saved))
        };
        if let Some(saved) = receipt()? {
            return Ok((StatusCode::OK, saved));
        }
        let preview = schedule::preview(self, input, true)?;
        let mut plan = json!({"schemaVersion":1,"id":id,"projectId":self.project,
            "createdAt":now()?,"status":"local"});
        if let Some(digest) = &digest {
            plan["requestDigest"] = json!(digest);
        }
        copy_preview(&mut plan, &preview);
        if let Err(error) = self.write("plans", &id, &plan) {
            return receipt()?.map(|saved| (StatusCode::OK, saved)).ok_or(error);
        }
        Ok((StatusCode::CREATED, plan))
    }

    #[cfg(not(feature = "desktop"))]
    fn select_images(
        &self,
        _artifact: &str,
        _selected: Option<&[usize]>,
        _hash_contents: bool,
    ) -> Result<Vec<DraftImage>, String> {
        Err("无头发布服务不支持本地草稿图片选择".into())
    }

    #[cfg(feature = "desktop")]
    fn select_images(
        &self,
        artifact: &str,
        selected: Option<&[usize]>,
        hash_contents: bool,
    ) -> Result<Vec<DraftImage>, String> {
        self.check_root()?;
        let paths = history::publishing_images(&self.dir, artifact)
            .map_err(|_| "请选择当前项目的图片作品")?;
        let default: Vec<_> = (0..paths.len()).collect();
        let indexes = selected.unwrap_or(&default);
        let mut used = std::collections::HashSet::new();
        if indexes.is_empty() {
            return Err("请选择当前项目的图片作品".into());
        }
        indexes
            .iter()
            .map(|&index| {
                let relative = paths
                    .get(index)
                    .filter(|_| used.insert(index))
                    .ok_or("请选择当前项目的图片作品")?;
                let name = relative
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or("作品图片名称无效")?;
                let sha256 = if hash_contents {
                    let mut file = history::open_file(&self.dir, relative)
                        .map_err(|_| "无法读取草稿图片")?;
                    let mut digest = Sha256::new();
                    std::io::copy(&mut file, &mut digest).map_err(|_| "无法核对草稿图片内容")?;
                    Some(format!("{:x}", digest.finalize()))
                } else {
                    None
                };
                Ok(DraftImage {
                    artifact_id: artifact.into(),
                    image_index: index,
                    path: self.path.join(relative),
                    name: name.into(),
                    sha256,
                })
            })
            .collect()
    }

    fn read_draft(&self, id: &str, verify_contents: bool) -> Result<Draft, String> {
        let value = self.read("drafts", id)?;
        let draft: Draft = serde_json::from_value(value).map_err(|_| "草稿内容格式无效")?;
        if draft.cover_index >= draft.images.len() {
            return Err("草稿封面编号无效".into());
        }
        let indexes = draft
            .images
            .iter()
            .map(|image| image.image_index)
            .collect::<Vec<_>>();
        let verify_contents = verify_contents && draft.images.iter().any(|image| image.sha256.is_some());
        let images = self.select_images(&draft.artifact_id, Some(&indexes), verify_contents)?;
        if images.iter().zip(&draft.images).any(|(live, saved)| {
            live.image_index != saved.image_index
                || live.path != saved.path
                || live.artifact_id != saved.artifact_id
        }) {
            return Err("草稿图片已不属于原作品".into());
        }
        if verify_contents && images.iter().zip(&draft.images).any(|(live, saved)| {
            saved.sha256.as_ref().is_some_and(|digest| live.sha256.as_ref() != Some(digest))
        }) {
            return Err("草稿保存后图片内容已变化，请从当前成品重新保存草稿".into());
        }
        Ok(draft)
    }

    fn read_plan(&self, id: &str) -> Result<Value, String> {
        let source = self.read("plans", id)?;
        if source["status"] != "local" {
            return Err("计划归属或内容不正确".into());
        }
        let preview = schedule::preview(self, &source, false)?;
        let mut plan = json!({
            "schemaVersion":1,"id":id,"projectId":self.project,"createdAt":source["createdAt"],"status":"local"
        });
        copy_preview(&mut plan, &preview);
        Ok(plan)
    }

    fn directory(&self, name: &str, create: bool) -> Result<Option<Dir>, String> {
        self.check_root()?;
        let zhifa = open_child(&self.dir, ".zhifa", create)?;
        if let Some(zhifa) = zhifa {
            open_child(&zhifa, name, create)
        } else {
            Ok(None)
        }
    }

    fn ids(&self, collection: &str) -> Result<Vec<String>, String> {
        let Some(dir) = self.directory(collection, false)? else {
            return Ok(Vec::new());
        };
        let mut entries = Vec::new();
        for entry in dir.entries().map_err(|_| "本地发布目录无法读取")? {
            let name = entry.map_err(|_| "本地发布目录无法读取")?.file_name();
            let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
                continue;
            };
            let document = self.read(collection, id)?;
            let created = document["createdAt"]
                .as_str()
                .ok_or("本地记录缺少创建时间")?;
            entries.push((created.to_owned(), id.to_owned()));
        }
        entries.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(entries.into_iter().map(|(_, id)| id).collect())
    }

    fn read(&self, collection: &str, id: &str) -> Result<Value, String> {
        self.read_optional(collection, id)?.ok_or_else(|| "本地发布记录不存在".into())
    }

    fn read_optional(&self, collection: &str, id: &str) -> Result<Option<Value>, String> {
        if !is_thread_id(id) {
            return Err("本地发布记录编号无效".into());
        }
        let directory = self.directory(collection, false)?;
        let Some(document) = optional_json(directory.as_ref(), &format!("{id}.json"))? else {
            return Ok(None);
        };
        if document["schemaVersion"] != 1
            || document["id"] != id
            || document["projectId"] != self.project
        {
            return Err("本地发布记录归属或版本不正确".into());
        }
        Ok(Some(document))
    }

    fn write(&self, collection: &str, id: &str, value: &Value) -> Result<(), String> {
        let directory = self
            .directory(collection, true)?
            .ok_or("本地发布目录不可用")?;
        let current_path = self.path.join(".zhifa").join(collection);
        let identity = dir_identity(&directory)?;
        let temporary = format!(".{}.tmp", Uuid::new_v4());
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = directory
            .open_with(&temporary, &options)
            .map_err(|_| "无法创建本地发布记录")?;
        let result = (|| -> Result<(), String> {
            serde_json::to_writer_pretty(&mut file, value).map_err(|_| "无法写入本地发布记录")?;
            file.flush()
                .and_then(|_| file.sync_all())
                .map_err(|_| "无法保存本地发布记录")?;
            self.check_root()?;
            if !export_directory_is_current(&current_path, &identity) {
                return Err("保存目录已变化，请刷新".into());
            }
            directory
                .hard_link(&temporary, &directory, format!("{id}.json"))
                .map_err(|_| "无法安全保存本地发布记录")?;
            Ok(())
        })();
        drop(file);
        let cleanup = directory.remove_file(&temporary);
        result?;
        cleanup.map_err(|_| "记录已写入，暂存副本仍待清理")?;
        if !export_directory_is_current(&current_path, &identity) {
            return Err("保存目录已变化，请查看实际记录".into());
        }
        Ok(())
    }
}

fn now() -> Result<String, String> {
    OffsetDateTime::now_utc()
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
        ))
        .map_err(|_| "系统时间无效".into())
}

fn copy_preview(plan: &mut Value, preview: &Value) {
    for field in ["entries", "sourceDrafts", "validation"] {
        plan[field] = preview[field].clone();
    }
}

pub(super) fn open_child(root: &Dir, name: &str, create: bool) -> Result<Option<Dir>, String> {
    if create {
        match root.create_dir(name) {
            Ok(()) => (),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
            Err(_) => return Err("无法建立本地发布目录".into()),
        }
    }
    child(root, name)
}

pub(super) fn dir_identity(dir: &Dir) -> Result<Identity, String> {
    dir.try_clone()
        .and_then(|open| identify(&open.into_std_file()))
        .map_err(|_| "发布目录身份无法核对".into())
}

fn sort_images(images: &mut [DraftImage]) {
    let order = attachment_order(
        &images
            .iter()
            .map(|image| image.name.as_str())
            .collect::<Vec<_>>(),
    );
    let ranks = order
        .iter()
        .enumerate()
        .map(|(rank, &index)| (images[index].image_index, rank))
        .collect::<std::collections::HashMap<_, _>>();
    images.sort_by_key(|image| ranks[&image.image_index]);
}

pub(super) fn attachment_order(names: &[&str]) -> Vec<usize> {
    let names = names
        .iter()
        .map(|&name| {
            let name = name
                .get(..13)
                .filter(|prefix| {
                    prefix.ends_with('_')
                        && prefix[..12]
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                })
                .and_then(|_| name.get(13..))
                .filter(|name| !name.is_empty())
                .unwrap_or(name);
            name.trim().replace('（', "(").replace('）', ")")
        })
        .collect::<Vec<_>>();
    let uniform: Option<Vec<_>> = (names.len() > 1)
        .then(|| {
            names
                .iter()
                .map(|name| uniform_image_key(name))
                .collect::<Option<Vec<_>>>()
        })
        .flatten()
        .filter(|keys| keys.windows(2).all(|pair| pair[0].0 == pair[1].0));
    let mut order = (0..names.len()).collect::<Vec<_>>();
    order.sort_by_key(|&index| {
        uniform
            .as_ref()
            .map(|values| (values[index].1, -1))
            .or_else(|| numeric_image_key(&names[index]))
            .map_or((true, 0, 0), |(major, minor)| (false, major, minor))
    });
    order
}

fn uniform_image_key(name: &str) -> Option<(String, u64)> {
    let end = name.bytes().rposition(|byte| byte.is_ascii_digit())? + 1;
    let start = name.as_bytes()[..end]
        .iter()
        .rposition(|byte| !byte.is_ascii_digit())
        .map_or(0, |i| i + 1);
    Some((
        format!("{}\0{}", &name[..start], name[end..].to_lowercase()),
        name[start..end].parse().ok()?,
    ))
}

pub(super) fn numeric_image_key(name: &str) -> Option<(u64, i64)> {
    let stem = Path::new(name).file_stem()?.to_str()?;
    if let Some(number) = stem
        .strip_prefix('(')
        .and_then(|stem| stem.strip_suffix(')'))
    {
        return Some((number.trim().parse().ok()?, -1));
    }
    let leading = stem
        .bytes()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    let main = stem[..leading].parse().ok()?;
    let tail = &stem[leading..];
    let sub = if tail.is_empty() {
        -1
    } else if let Some(number) = tail.strip_prefix(['.', '-', '_']) {
        number.parse().ok()?
    } else {
        tail.trim_start()
            .strip_prefix('(')?
            .strip_suffix(')')?
            .parse()
            .ok()?
    };
    Some((main, sub))
}

#[cfg(all(test, feature = "desktop"))]
#[test]
fn local_drafts_and_plans_reopen_with_original_rules() {
    use std::fs;

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let project = "10111213-1415-4617-8819-202122232425";
    let images = root.join("text-tools").join("images");
    fs::create_dir_all(&images).unwrap();
    let artifact = "text-tool::images::page-1700000000000.png";
    let image = images.join("page-1700000000000.png");
    image::RgbImage::from_pixel(2, 2, image::Rgb([166, 70, 45]))
        .save(&image)
        .unwrap();
    let store = Store::open(root.clone(), project.into()).unwrap();

    let (_, preview) = store
        .execute(Operation::DraftPreview, json!({"artifactId":artifact}))
        .unwrap();
    assert_eq!(preview["images"][0]["path"], json!(image));
    assert!(!root.join(".zhifa").exists());
    let (status, first) = store
        .execute(
            Operation::DraftSave,
            json!({"artifactId":artifact,"title":"一篇","body":"原文"}),
        )
        .unwrap();
    assert_eq!(status, StatusCode::CREATED);
    let (_, second) = store
        .execute(
            Operation::DraftSave,
            json!({"artifactId":artifact,"title":"另一篇"}),
        )
        .unwrap();

    let entry = |draft: &Value, account: &str, group: &str, time: &str| json!({"draftId":draft["id"],"account":{"label":account,"platform":"xiaohongshu","storeGroup":group},"scheduledAt":time});
    let base = entry(&first, "Ａ账号", "同店", "2026-11-20T10:00+08:00");
    let duplicate = entry(&second, "其他号", "同店", "2026-11-20T10:00:00+08:00");
    assert!(store
        .execute(Operation::PlanSave, json!({"entries":[base,duplicate]}))
        .unwrap_err()
        .contains("分钟"));
    let nearby = entry(&second, "A账号", "同店", "2026-11-20T15:00+08:00");
    assert!(store
        .execute(Operation::PlanSave, json!({"entries":[base,nearby]}))
        .unwrap_err()
        .contains("361"));
    let other_store = entry(&second, "其他号", "另一店", "2026-11-20T18:00:00+08:00");
    assert!(store
        .execute(
            Operation::PlanPreview,
            json!({"entries":[base,other_store]})
        )
        .unwrap_err()
        .contains("2880"));

    let matched = entry(&second, "其他号", "同店", "2026-11-20T18:00:00+08:00");
    let input = json!({"entries":[base,matched], "validation":{"ok":true,"approvals":[]}});
    let (_, preview) = store
        .execute(Operation::PlanPreview, input.clone())
        .unwrap();
    assert_eq!(preview["entries"][0]["account"]["label"], "A账号");
    assert_eq!(
        preview["entries"][0]["scheduledAt"],
        "2026-11-20T10:00:00+08:00"
    );
    assert_eq!(
        preview["validation"]["approvals"][0]["rule"],
        "topic_spacing_approval"
    );
    assert!(!root.join(".zhifa/plans").exists());
    let (status, saved) = store.execute(Operation::PlanSave, input.clone()).unwrap();
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(saved["status"], "local");
    assert_eq!(saved["validation"], preview["validation"]);
    let reopened = Store::open(root.clone(), project.into()).unwrap();
    let (_, actual) = reopened
        .execute(
            Operation::Plan(saved["id"].as_str().unwrap().into()),
            Value::Null,
        )
        .unwrap();
    assert_eq!(saved, actual);
    assert_eq!(fs::read_dir(root.join(".zhifa/plans")).unwrap().count(), 1);
    let mut retryable = input.clone();
    retryable["requestId"] = json!("00000000-0000-4000-8000-000000000001");
    let (_, first_receipt) = reopened.execute(Operation::PlanSave, retryable.clone()).unwrap();
    let (status, retry_receipt) = reopened.execute(Operation::PlanSave, retryable.clone()).unwrap();
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first_receipt, retry_receipt);
    assert_eq!(fs::read_dir(root.join(".zhifa/plans")).unwrap().count(), 2);
    retryable["entries"][0]["scheduledAt"] = json!("2026-11-20T11:00:00+08:00");
    assert!(reopened.execute(Operation::PlanSave, retryable).unwrap_err().contains("原保存请求不一致"));
    let original = fs::read(&image).unwrap();
    image::RgbImage::from_pixel(2, 2, image::Rgb([42, 106, 170]))
        .save(&image)
        .unwrap();
    assert!(reopened
        .execute(Operation::PlanPreview, input.clone())
        .unwrap_err()
        .contains("图片内容已变化"));
    fs::write(&image, original).unwrap();
    let draft_path = root
        .join(".zhifa/drafts")
        .join(format!("{}.json", first["id"].as_str().unwrap()));
    let mut forged = first.clone();
    forged["images"][0]["path"] = json!(root.join("unrelated.png"));
    fs::write(draft_path, forged.to_string()).unwrap();
    assert!(reopened
        .execute(Operation::PlanSave, input)
        .unwrap_err()
        .contains("不属于原作品"));
}
