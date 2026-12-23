use crate::file_identity::export_directory_is_current;
use super::{
    feishu::ProjectAnchor,
    local::{dir_identity, open_child},
    Backend, Body,
};
use crate::{
    backend::{
        error, json_response, media_stream::file_response,
    },
    conversations::is_thread_id,
    file_identity::Identity,
    workspace::{read_scoped_bytes, write_record_checked},
};
use cap_std::{ambient_authority, fs::Dir};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode, Uri};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io,
    path::{Component, Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex},
};

#[path = "source_tree.rs"]
mod tree;
#[path = "source_upload.rs"]
mod upload;
use tree::{Group, ScanMedia};
pub(in crate::backend) use upload::{handle_file, receive_file, MAX_FILE_BYTES};
pub(in crate::backend::publishing) use upload::sweep_upload_copies;
pub(super) use upload::{recover_copy_locations, recycle_import_copies};
pub(super) use upload::move_checked;

const REGISTRY: &str = "sources.json";
const NATIVE_REGISTRY: &str = "sources-native.json";
const RECORD_LIMIT: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(in crate::backend) enum Action {
    Register,
    Scan,
    BeginUpload,
    CompleteUpload,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Source {
    source_id: String,
    label: String,
    relative_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    absolute_path: Option<String>,
}

struct SourceRoot {
    path: PathBuf,
    dir: Dir,
    identity: Identity,
}

struct SourceScan {
    source: Source,
    identity: Identity,
    groups: Vec<Group>,
}

struct ScanBatch {
    project: String,
    id: String,
    sources: HashMap<String, SourceScan>,
}

#[derive(Default)]
pub(in crate::backend) struct Scans(Mutex<Option<ScanBatch>>);

pub(super) struct ImportMaterial {
    pub(super) batch: String,
    pub(super) topic: String,
    pub(super) folder: String,
    pub(super) images: Vec<ScanMedia>,
    pub(super) videos: Vec<ScanMedia>,
    source: Source,
    identity: Identity,
}

impl ImportMaterial {
    pub(super) fn proof(&self) -> Value {
        let files =
            |data: &[ScanMedia]| data.iter().map(ScanMedia::import_proof).collect::<Vec<_>>();
        json!({"batch":self.batch,"sourceId":self.source.source_id,"identity":self.identity,
            "images":files(&self.images),"videos":files(&self.videos)})
    }

    pub(super) fn verify(
        &self,
        owner: &ProjectAnchor,
        current: &impl Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        current()?;
        let root = self.current_root(owner)?;
        for entry in self.images.iter().chain(&self.videos) {
            current()?;
            entry.verify(&root.dir)?;
        }
        root.current()?;
        current()
    }

    fn current_root(&self, owner: &ProjectAnchor) -> Result<SourceRoot, String> {
        let runtime = registry(owner, false)?;
        if !read_registry(runtime.as_ref())?
            .all()
            .any(|item| item == &self.source)
        {
            return Err("素材登记已变化，请重新扫描".into());
        }
        let root = open_source(owner, &self.source)?;
        if root.identity != self.identity {
            return Err("原素材目录已变化，请重新扫描".into());
        }
        Ok(root)
    }

    pub(super) fn attachment(
        &self,
        owner: &ProjectAnchor,
        entry: &ScanMedia,
    ) -> Result<std::fs::File, String> {
        let root = self.current_root(owner)?;
        let file = entry.open(&root.dir)?;
        root.current()?;
        Ok(file)
    }
}

pub(super) fn import_material(
    backend: &Backend,
    project: &str,
    batch: &str,
    id: &str,
    note: &str,
    indexes: Option<&[usize]>,
) -> Result<ImportMaterial, String> {
    let receipts = backend
        .publishing_source_scans
        .0
        .lock()
        .map_err(|_| "素材扫描暂不可读取")?;
    let scan = receipts
        .as_ref()
        .filter(|scan| scan.project == project && scan.id == batch)
        .ok_or("素材扫描已更新，请重新扫描并核对图片顺序")?;
    let source = scan.sources.get(id).ok_or("素材来源未在本次扫描中")?;
    let key = note
        .strip_prefix(id)
        .and_then(|path| path.strip_prefix('/'))
        .ok_or("笔记编号不属于当前来源")?;
    let (group, note) = source
        .groups
        .iter()
        .find_map(|group| {
            group
                .notes
                .iter()
                .find(|note| note.key == key)
                .map(|note| (group, note))
        })
        .ok_or("笔记未在当前素材扫描中，请重新扫描")?;
    let default_indexes;
    let indexes = match indexes {
        Some(indexes) => indexes,
        None => {
            default_indexes = (0..note.images.len()).collect::<Vec<_>>();
            &default_indexes
        }
    };
    let mut seen = HashSet::new();
    if indexes.len() > 100
        || indexes
            .iter()
            .any(|&index| !seen.insert(index) || index >= note.images.len())
    {
        return Err("图片选择无效".into());
    }
    if indexes.is_empty() && note.videos.is_empty() {
        return Err("笔记没有可用素材".into());
    }
    Ok(ImportMaterial {
        batch: scan.id.clone(),
        topic: group.topic.clone(),
        folder: note.folder.clone(),
        images: indexes
            .iter()
            .map(|&index| note.images[index].clone())
            .collect(),
        videos: note.videos.clone(),
        source: source.source.clone(),
        identity: source.identity.clone(),
    })
}

pub(super) fn scan_topics(
    backend: &Backend,
    project: &str,
) -> Result<HashMap<String, String>, String> {
    let active = backend
        .publishing_source_scans
        .0
        .lock()
        .map_err(|_| "素材扫描状态暂不可读取")?;
    Ok(active
        .as_ref()
        .filter(|batch| batch.project == project)
        .into_iter()
        .flat_map(|batch| &batch.sources)
        .flat_map(|(id, source)| {
            source.groups.iter().flat_map(move |group| {
                group
                    .notes
                    .iter()
                    .map(move |note| (format!("{id}/{}", note.key), group.topic.clone()))
            })
        })
        .collect())
}
fn invalid(message: impl Into<String>) -> (StatusCode, String) {
    (StatusCode::BAD_REQUEST, message.into())
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    let Ok(body) = Limited::new(body, 64 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "发布素材参数过大");
    };
    let Ok(mut input) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "发布素材请求格式无效");
    };
    let Some(input) = input.as_object_mut() else {
        return error(StatusCode::BAD_REQUEST, "发布素材请求格式无效");
    };
    let Some(project) = input
        .remove("projectId")
        .and_then(|id| id.as_str().filter(|id| is_thread_id(id)).map(str::to_owned))
    else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    let input = std::mem::take(input);
    match tokio::task::spawn_blocking(move || execute(&backend, &project, action, input)).await {
        Ok(Ok(result)) => json_response(StatusCode::OK, result),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "发布素材操作未完成"),
    }
}

pub(in crate::backend) fn execute(
    backend: &Backend,
    project: &str,
    action: Action,
    input: serde_json::Map<String, Value>,
) -> Result<Value, (StatusCode, String)> {
    let owner = ProjectAnchor::open(backend, project)?;
    let guard = || {
        if !backend.closing.load(Ordering::Acquire) && owner.current(backend, project) {
            Ok(())
        } else {
            Err("发布工作区已变化或正在关闭".to_owned())
        }
    };
    guard().map_err(invalid)?;
    match action {
        Action::BeginUpload | Action::CompleteUpload => {
            let (key, description) = if matches!(action, Action::BeginUpload) {
                ("label", "素材名称无效")
            } else {
                ("uploadId", "上传会话编号无效")
            };
            let value = input
                .get(key)
                .and_then(Value::as_str)
                .filter(|_| input.len() == 1)
                .ok_or_else(|| invalid(description))?;
            let _writer = backend
                .native_mutation
                .lock()
                .map_err(|_| invalid("素材上传暂不可保存"))?;
            let result = if matches!(action, Action::BeginUpload) {
                upload::begin(&owner, project, value, &guard)
            } else {
                upload::complete(&owner, project, value, &guard)
            };
            result.map_err(invalid)
        }
        Action::Register => {
            let location = input
                .get("relativePath")
                .and_then(Value::as_str)
                .filter(|value| input.len() == 1 && valid_location(value))
                .ok_or_else(|| invalid("请选择具体的笔记素材目录"))?;
            let _writer = backend
                .native_mutation
                .lock()
                .map_err(|_| invalid("素材登记暂不可保存"))?;
            register(&owner, location, &guard)
                .and_then(|source| {
                    serde_json::to_value(source).map_err(|_| "素材登记无法返回".into())
                })
                .map_err(invalid)
        }
        Action::Scan => {
            let ids = input
                .get("sourceIds")
                .and_then(Value::as_array)
                .filter(|ids| input.len() == 1 && (1..=50).contains(&ids.len()))
                .ok_or_else(|| invalid("请选择 1 至 50 个素材目录"))?;
            let ids = ids
                .iter()
                .map(|id| {
                    id.as_str()
                        .filter(|id| is_thread_id(id))
                        .ok_or_else(|| invalid("素材来源编号无效"))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let registry = registry(&owner, false).map_err(invalid)?;
            let records = read_registry(registry.as_ref()).map_err(invalid)?;
            let sources = records.all().cloned().collect::<Vec<_>>();
            let mut topics = Vec::new();
            let mut scanned = HashMap::new();
            let mut seen = HashSet::new();
            let mut remaining = 50_000;
            let batch_id = uuid::Uuid::new_v4().to_string();
            for id in ids.iter().copied().filter(|id| seen.insert(*id)) {
                guard().map_err(invalid)?;
                let source = sources
                    .iter()
                    .find(|source| source.source_id == id)
                    .ok_or_else(|| invalid("素材目录未在当前项目登记"))?;
                let root = open_source(&owner, source).map_err(invalid)?;
                let label = root
                    .path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or_else(|| invalid("素材目录名称无法读取"))?;
                let groups = if records.native.contains(source) {
                    upload::scan_registered(&owner, project, source, &root, label, &mut remaining)
                } else {
                    tree::scan(&root.dir, label, &mut remaining)
                }.map_err(invalid)?;
                root.current().map_err(invalid)?;
                for group in &groups {
                    topics.push(group.response(project, id, &batch_id).map_err(invalid)?);
                }
                scanned.insert(
                    id.to_owned(),
                    SourceScan {
                        source: source.clone(),
                        identity: root.identity,
                        groups,
                    },
                );
            }
            let listed: Vec<_> = sources
                .into_iter()
                .filter(|source| ids.contains(&source.source_id.as_str()))
                .collect();
            let result = json!({"scanId":batch_id,"sources":listed,"topics":topics});
            if serde_json::to_vec(&result)
                .map_err(|_| invalid("素材结果无法返回"))?
                .len()
                > 16 * 1024 * 1024
            {
                return Err(invalid("素材扫描结果过大，请分批扫描"));
            }
            guard().map_err(invalid)?;
            *backend
                .publishing_source_scans
                .0
                .lock()
                .map_err(|_| invalid("本次素材扫描暂不可保存"))? = Some(ScanBatch {
                project: project.into(),
                id: batch_id,
                sources: scanned,
            });
            Ok(result)
        }
    }
}

fn valid_location(text: &str) -> bool {
    !text.trim().is_empty()
        && text.encode_utf16().count() <= 1000
        && !text.chars().any(char::is_control)
        && !Path::new(text)
            .components()
            .any(|component| component == Component::ParentDir)
}

fn relative(text: &str) -> bool {
    valid_location(text)
        && !Path::new(text).is_absolute()
        && Path::new(text)
            .components()
            .all(|segment| matches!(segment, Component::Normal(_)))
        && !text.split(['/', '\\']).any(|part| part.starts_with('.'))
}

pub(super) fn registry(owner: &ProjectAnchor, create: bool) -> Result<Option<Dir>, String> {
    let root = owner.open_directory()?;
    let Some(folder) = open_child(&root, ".zhifa", create)? else {
        return Ok(None);
    };
    open_child(&folder, "runtime", create)
}

struct Registry {
    native_before: Option<Vec<u8>>,
    legacy: Vec<Source>,
    native: Vec<Source>,
}

impl Registry {
    fn all(&self) -> impl Iterator<Item = &Source> {
        self.legacy.iter().chain(&self.native)
    }
}

fn read_registry(dir: Option<&Dir>) -> Result<Registry, String> {
    let (_, legacy) = read_registry_file(dir, REGISTRY)?;
    let (native_before, native) = read_registry_file(dir, NATIVE_REGISTRY)?;
    let result = Registry {
        native_before,
        legacy,
        native,
    };
    let mut ids = HashSet::new();
    if !result.all().all(|source| ids.insert(&source.source_id)) {
        return Err("来源登记编号重复，请核对记录".into());
    }
    Ok(result)
}

pub(super) fn registered_source_ids(owner: &ProjectAnchor) -> Result<HashSet<String>, String> {
    let runtime = registry(owner, false)?;
    Ok(read_registry(runtime.as_ref())?.all().map(|source| source.source_id.clone()).collect())
}

#[allow(dead_code)]
pub(super) fn registered_source_labels(owner: &ProjectAnchor) -> Result<Vec<Value>, String> {
    let runtime = registry(owner, false)?;
    Ok(read_registry(runtime.as_ref())?
        .all()
        .map(|source| json!({"sourceId":source.source_id,"label":source.label}))
        .collect())
}

fn read_registry_file(
    dir: Option<&Dir>,
    name: &str,
) -> Result<(Option<Vec<u8>>, Vec<Source>), String> {
    let before = dir
        .map(|dir| read_scoped_bytes(dir, name, RECORD_LIMIT))
        .transpose()
        .map_err(|_| "素材登记文件无法读取")?
        .flatten();
    let records: Vec<Source> = before
        .as_deref()
        .map(serde_json::from_slice)
        .transpose()
        .map_err(|_| "素材登记文件格式无效")?
        .unwrap_or_default();
    let mut ids = HashSet::new();
    for source in &records {
        let checked = if let Some(path) = &source.absolute_path {
            source.relative_path.is_empty() && valid_location(path) && Path::new(path).is_absolute()
        } else {
            relative(&source.relative_path)
        };
        if !checked
            || !is_thread_id(&source.source_id)
            || !ids.insert(&source.source_id)
            || source.label.trim().is_empty()
            || source.label.chars().any(char::is_control)
        {
            return Err("素材登记文件归属或路径格式无效".into());
        }
    }
    Ok((before, records))
}

fn source_path(owner: &ProjectAnchor, location: &str) -> Result<(PathBuf, bool), String> {
    let path = Path::new(location);
    let external = path.is_absolute();
    if !valid_location(location) || !external && !relative(location) {
        return Err("素材目录路径无效".into());
    }
    let target = dunce::canonicalize(if external {
        path.to_path_buf()
    } else {
        owner.path().join(path)
    })
    .map_err(|_| "素材目录已不存在，请重新登记")?;
    if external {
        let home = crate::profile::system_home().map_err(|_| "系统用户目录无法核对")?;
        if target == home || target.parent().and_then(Path::parent).is_none() {
            return Err("引用目录范围过大，请选择具体的笔记目录".into());
        }
    } else if target == owner.path() || !target.starts_with(owner.path()) {
        return Err("请选择项目内的素材目录".into());
    }
    Ok((target, external))
}

fn register(
    owner: &ProjectAnchor,
    location: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Source, String> {
    let (path, external) = source_path(owner, location)?;
    if path.starts_with(owner.path().join(upload::IMPORTS)) {
        return Err("请在素材上传完成后使用会话返回的来源编号".into());
    }
    let held = SourceRoot::open(path)?;
    let label = held
        .path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.chars().any(char::is_control))
        .ok_or("素材目录名称无法读取")?
        .to_owned();
    let absolute_path = if external {
        Some(held.path.to_str().ok_or("素材目录路径无法读取")?.to_owned())
    } else {
        None
    };
    let relative_path = if external {
        String::new()
    } else {
        held.path
            .strip_prefix(owner.path())
            .ok()
            .and_then(Path::to_str)
            .ok_or("项目素材目录无法核对")?
            .to_owned()
    };
    if absolute_path
        .as_deref()
        .is_some_and(|path| !valid_location(path))
        || !external && !relative(&relative_path)
    {
        return Err("素材目录路径无效".into());
    }
    guard()?;
    let runtime = registry(owner, true)?.ok_or("素材登记目录无法建立")?;
    let identity = dir_identity(&runtime)?;
    let mut records = read_registry(Some(&runtime))?;
    if let Some(source) = records
        .all()
        .find(|src| src.absolute_path == absolute_path && src.relative_path == relative_path)
    {
        held.current()?;
        guard()?;
        return Ok(source.clone());
    }
    let source = Source {
        source_id: uuid::Uuid::new_v4().to_string(),
        label,
        relative_path,
        absolute_path,
    };
    save_native_source(&runtime, &mut records, &source, || {
        guard().and_then(|()| held.current())?;
        if !export_directory_is_current(&owner.path().join(".zhifa/runtime"), &identity) {
            return Err("素材登记目录已变化".into());
        }
        Ok(())
    })?;
    guard()?;
    Ok(source)
}

fn save_native_source(
    runtime: &Dir,
    records: &mut Registry,
    source: &Source,
    current: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    records.native.push(source.clone());
    let encoded = serde_json::to_vec_pretty(&records.native).map_err(|_| "素材登记无法生成")?;
    if encoded.len() as u64 > RECORD_LIMIT {
        return Err("素材登记超过上限".into());
    }
    write_record_checked(
        runtime,
        NATIVE_REGISTRY,
        &encoded,
        records.native_before.as_deref(),
        || current().map_err(io::Error::other),
    )
    .map_err(|error| format!("素材登记未保存：{error}"))?;
    Ok(())
}

impl SourceRoot {
    fn open(path: PathBuf) -> Result<Self, String> {
        let dir =
            Dir::open_ambient_dir(&path, ambient_authority()).map_err(|_| "素材目录不可读取")?;
        let identity = dir_identity(&dir)?;
        let root = Self {
            path,
            dir,
            identity,
        };
        root.current()?;
        Ok(root)
    }

    fn current(&self) -> Result<(), String> {
        if !export_directory_is_current(&self.path, &self.identity) {
            return Err("原素材目录已变化，请重新扫描".into());
        }
        Ok(())
    }
}

fn open_source(owner: &ProjectAnchor, source: &Source) -> Result<SourceRoot, String> {
    let location = source
        .absolute_path
        .as_deref()
        .unwrap_or(&source.relative_path);
    let (path, _) = source_path(owner, location)?;
    let imports = owner.path().join(upload::IMPORTS);
    if path.starts_with(&imports)
        && (source.absolute_path.is_some()
            || path.parent() != Some(imports.as_path())
            || !path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(is_thread_id))
    {
        return Err("请使用完成登记的素材上传来源".into());
    }
    let expected = source
        .absolute_path
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| owner.path().join(location));
    if path != expected {
        return Err("登记的素材目录指向其他位置，请重新登记".into());
    }
    SourceRoot::open(path)
}

pub(in crate::backend) async fn media(backend: Arc<Backend>, uri: &Uri) -> Response<Body> {
    let Ok(query) = url::Url::parse(&format!(
        "http://127.0.0.1/?{}",
        uri.query().unwrap_or_default()
    )) else {
        return error(StatusCode::BAD_REQUEST, "素材参数无效");
    };
    let mut input = HashMap::new();
    for (key, value) in query.query_pairs() {
        if !matches!(
            key.as_ref(),
            "projectId" | "sourceId" | "scanId" | "noteKey" | "kind" | "index"
        ) || input.insert(key.into_owned(), value.into_owned()).is_some()
        {
            return error(StatusCode::BAD_REQUEST, "素材参数无效");
        }
    }
    let (Some(project), Some(id), Some(batch), Some(note), Some(kind), Some(index)) = (
        input.remove("projectId").filter(|id| is_thread_id(id)),
        input.remove("sourceId").filter(|id| is_thread_id(id)),
        input.remove("scanId").filter(|id| is_thread_id(id)),
        input.remove("noteKey").filter(|key| key.len() <= 4096),
        input
            .remove("kind")
            .filter(|kind| matches!(kind.as_str(), "image" | "video")),
        input
            .remove("index")
            .and_then(|index| index.parse::<usize>().ok()),
    ) else {
        return error(StatusCode::BAD_REQUEST, "素材参数无效");
    };
    match tokio::task::spawn_blocking(move || {
        open_media(&backend, &project, &id, &batch, &note, &kind, index)
    })
    .await
    {
        Ok(Ok((file, entry))) => file_response(file, entry.size, &entry.name, entry.mime(), false),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "素材不可读取"),
    }
}

fn open_media(
    backend: &Backend,
    project: &str,
    id: &str,
    batch: &str,
    note: &str,
    kind: &str,
    index: usize,
) -> Result<(std::fs::File, ScanMedia), (StatusCode, String)> {
    let owner = ProjectAnchor::open(backend, project)?;
    let (source, identity, entry) = {
        let receipts = backend
            .publishing_source_scans
            .0
            .lock()
            .map_err(|_| invalid("素材扫描暂不可读取"))?;
        let scanned = receipts
            .as_ref()
            .filter(|scan| scan.project == project && scan.id == batch)
            .ok_or_else(|| invalid("请先重新扫描素材目录"))?;
        let scan = scanned
            .sources
            .get(id)
            .ok_or_else(|| invalid("请先重新扫描此素材目录"))?;
        let note = scan
            .groups
            .iter()
            .flat_map(|group| group.notes.iter())
            .find(|row| {
                note.strip_prefix(id).and_then(|key| key.strip_prefix('/'))
                    == Some(row.key.as_str())
            })
            .ok_or_else(|| invalid("笔记素材编号与本次扫描不符"))?;
        let entry = if kind == "image" {
            note.images.get(index)
        } else {
            note.videos.get(index)
        }
        .ok_or_else(|| invalid("素材编号与本次扫描不符"))?;
        (scan.source.clone(), scan.identity.clone(), entry.clone())
    };
    let runtime = registry(&owner, false).map_err(invalid)?;
    let current = read_registry(runtime.as_ref()).map_err(invalid)?;
    if !current.all().any(|found| found == &source) {
        return Err(invalid("素材登记已变化，请重新扫描"));
    }
    let root = open_source(&owner, &source).map_err(invalid)?;
    if root.identity != identity {
        return Err(invalid("原素材目录已变化，请重新扫描"));
    }
    let file = entry.open(&root.dir).map_err(invalid)?;
    root.current().map_err(invalid)?;
    if !owner.current(backend, project) {
        return Err(invalid("发布工作区已变化，请重新扫描"));
    }
    Ok((file, entry))
}

#[cfg(test)]
#[test]
fn publishing_sources_keep_old_ids_order_and_original_files() {
    use std::{fs, io::Read};
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let project = root.join("publishing");
    let original = root.join("成品");
    fs::create_dir(&project).unwrap();
    let topic = original.join("教研/课件");
    let note = topic.join("1");
    fs::create_dir_all(&note).unwrap();
    for (path, bytes) in [
        (topic.join("0.png"), b"cover".as_slice()),
        (note.join("10.png"), b"third".as_slice()),
        (note.join("2.png"), b"second".as_slice()),
        (note.join("sample.mp4"), b"video".as_slice()),
    ] {
        fs::write(&path, bytes).unwrap();
    }
    let owner = ProjectAnchor::fixture(&project);
    let source = register(&owner, original.to_str().unwrap(), &|| Ok(())).unwrap();
    assert_eq!(
        register(&owner, original.to_str().unwrap(), &|| Ok(())).unwrap(),
        source
    );
    let runtime = registry(&owner, false).unwrap().unwrap();
    assert_eq!(
        read_registry(Some(&runtime)).unwrap().native,
        vec![source.clone()]
    );
    let legacy = Source {
        source_id: uuid::Uuid::new_v4().to_string(),
        label: "旧素材".into(),
        relative_path: "旧素材".into(),
        absolute_path: None,
    };
    fs::create_dir(project.join("旧素材")).unwrap();
    let legacy_bytes = serde_json::to_vec(&[legacy.clone()]).unwrap();
    let original_registry = project.join(".zhifa/runtime").join(REGISTRY);
    fs::write(&original_registry, &legacy_bytes).unwrap();
    assert_eq!(register(&owner, "旧素材", &|| Ok(())).unwrap(), legacy);
    assert_eq!(fs::read(original_registry).unwrap(), legacy_bytes);
    let held = open_source(&owner, &source).unwrap();
    let groups = tree::scan(&held.dir, "成品", &mut 500).unwrap();
    let first = &groups[0].notes[0];
    assert_eq!(first.key, "教研/课件/1");
    assert_eq!(
        first
            .images
            .iter()
            .map(|media| media.name.as_str())
            .collect::<Vec<_>>(),
        ["0.png", "2.png", "10.png"]
    );
    assert_eq!(first.videos.len(), 1);
    assert_eq!(
        first.images[0]
            .open(&held.dir)
            .unwrap()
            .metadata()
            .unwrap()
            .len(),
        5
    );
    assert_eq!(fs::read(topic.join("0.png")).unwrap(), b"cover");
    let path = note.join("2.png");
    let before = fs::metadata(&path).unwrap().modified().unwrap();
    let mut snapshot = first.images[1].open(&held.dir).unwrap();
    fs::write(&path, b"edited").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(before)
        .unwrap();
    assert!(first.images[1].open(&held.dir).is_err());
    let mut bytes = Vec::new();
    snapshot.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, b"second");
    fs::write(topic.join("2.png"), b"ambiguous").unwrap();
    assert!(tree::scan(&held.dir, "成品", &mut 500).is_err());
    assert!(!project.join("zhifa-imports").exists());
}
