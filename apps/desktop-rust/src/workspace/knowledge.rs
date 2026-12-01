use crate::file_identity::{identify, open_read_only, Identity};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[path = "knowledge_lint_input.rs"]
pub(crate) mod lint_input;
use std::{cmp::Ordering, collections::{HashSet, VecDeque}, fs, io::{self, Read}, path::{Component, Path, PathBuf}, time::UNIX_EPOCH};

#[path = "knowledge_registration.rs"]
mod registration;
pub(crate) use registration::{change_connection, register, save_sort_order, ConnectionChange, SelectedRoot};
#[path = "knowledge_reference.rs"]
mod reference;
pub(crate) use reference::{create_draft, reference_item, reference_text};
#[path = "knowledge_edit.rs"]
mod edit;
pub(crate) use edit::{drafts, Editor};
#[path = "knowledge_notes.rs"]
pub(crate) mod notes;
#[path = "knowledge_reading.rs"]
pub(crate) mod reading;
#[path = "knowledge_attachments.rs"]
pub(crate) mod attachments;
#[path = "knowledge_ingest.rs"]
pub(crate) mod ingest;

const MAX_TEXT: u64 = 1 << 20;
const MAX_IMAGE: u64 = 10 << 20;
const PAGE_SIZE: usize = 100;
const MAX_SEARCH_ENTRIES: usize = 2000;
const PINNED_REVISION_PREFIX: &str = "rust-dir-";

struct Library {
    id: String,
    root: PathBuf,
    allowed: Vec<String>,
    enabled: bool,
    scope: String,
    activation_nonce: String,
    reference_scope: String,
    identity: Option<(u64, u64)>,
    revision: String,
}

struct Registry {
    active: Option<String>,
    libraries: Vec<Library>,
}

struct Reader {
    library: Library,
    root: Dir,
    identity: Identity,
    anchors: Vec<(String, Dir)>,
}

pub(crate) fn protected_roots(app_data: &Path) -> Result<Vec<PathBuf>, String> {
    Ok(registry(app_data)?.libraries.into_iter().map(|library| library.root).collect())
}

pub(crate) fn libraries(app_data: &Path) -> Result<Value, String> {
    let registry = registry(app_data)?;
    let libraries: Vec<_> = registry.libraries.iter().map(|library| {
        let name = library.root.file_name().and_then(|name| name.to_str()).unwrap_or("知识库");
        json!({"id":library.id,"name":name,"enabled":library.enabled,"scope":library.scope,"directories":library.allowed})
    }).collect();
    let mut result = json!({"activeId":registry.active,"libraries":libraries});
    match sort_order(app_data) {
        Ok(order) => result["sortOrder"] = order.into(),
        Err(error) => result["sortError"] = error.into(),
    }
    Ok(result)
}

fn usage_rules_file(app_data: &Path, source: &str) -> Result<PathBuf, String> {
    let name = match source {
        "obsidian" => "knowledge-usage-rules.json",
        "feishu" => "feishu-knowledge-usage-rules.json",
        _ => return Err("知识库来源无效".into()),
    };
    Ok(app_data.join(name))
}

pub(crate) fn usage_rules(app_data: &Path, source: &str) -> Result<String, String> {
    let file = usage_rules_file(app_data, source)?;
    match read_config(&file) {
        Ok(value) => value["rules"].as_str().map(str::to_owned).ok_or("知识库规则配置损坏".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(_) => Err("知识库规则配置无法读取".into()),
    }
}

pub(crate) fn save_usage_rules(app_data: &Path, input: &Value) -> Result<Value, String> {
    let fields = input.as_object().filter(|fields| fields.len() == 2).ok_or("知识库规则参数无效")?;
    let source = fields.get("source").and_then(Value::as_str).ok_or("知识库来源无效")?;
    let rules = fields.get("rules").and_then(Value::as_str)
        .filter(|text| text.encode_utf16().count() <= 20_000)
        .ok_or("规则需为不超过 20000 字符的正文")?;
    let path = usage_rules_file(app_data, source)?;
    // Reuse the old storage file and reject links or damaged configuration before replacing it.
    usage_rules(app_data, source)?;
    super::write_json(&path, &json!({"rules":rules})).map_err(|_| "知识库规则未保存")?;
    Ok(json!({"rules":usage_rules(app_data, source)?}))
}

pub(crate) fn active_usage_instructions(app_data: &Path) -> Result<Option<String>, String> {
    let registry = registry(app_data)?;
    let Some(library) = registry.libraries.iter().find(|item| {
        item.enabled && registry.active.as_deref() == Some(item.id.as_str())
    }) else {
        return Ok(None);
    };
    if Reader::open(app_data, &library.id, &library.scope).is_err() {
        return Ok(None);
    }
    let rules = usage_rules(app_data, "obsidian")?;
    Ok((!rules.is_empty()).then(|| format!(
        "用户配置的知识库使用规则：\n{rules}\n知识库：{}。保存按原权限范围处理，预览目标与正文并取得明确确认后执行。",
        library.root.display(),
    )))
}

fn sort_order(app_data: &Path) -> Result<String, String> {
    let path = app_data.join("knowledge-sort-preference.json");
    let value = match read_config(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok("name".into()),
        Err(_) => return Err("无法读取知识库排序设置".into()),
    };
    let order = value["order"].as_str().filter(|order| matches!(*order, "name" | "modified"))
        .filter(|_| value.as_object().is_some_and(|fields| fields.len() == 1))
        .ok_or("知识库排序设置无效，请重新选择")?;
    Ok(order.to_owned())
}

fn config_value(app_data: &Path) -> Result<Value, String> {
    let path = app_data.join("knowledge-library.json");
    match read_config(&path) {
        Ok(value) => Ok(value),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Value::Null),
        Err(_) => Err("知识库登记无法读取，请检查连接配置".into()),
    }
}

fn registry(app_data: &Path) -> Result<Registry, String> {
    parse_registry(&config_value(app_data)?)
}

fn parse_registry(value: &Value) -> Result<Registry, String> {
    if value.is_null() { return Ok(Registry { active:None, libraries:Vec::new() }); }
    if value["version"] != 2 {
        if value.get("version").is_some() { return Err("知识库登记版本不支持".into()); }
        let legacy_id = format!("{:x}", Sha256::digest(format!(r#"{{"root":{},"allowedDirectories":{},"enabled":{}}}"#,
            value["root"], value["allowedDirectories"], value["enabled"])));
        let library = Library::parse(value, &legacy_id, "legacy", false)?;
        return Ok(Registry { active:Some(legacy_id), libraries:vec![library] });
    }
    let nonce = value["activationNonce"].as_str().filter(|text| !text.is_empty()).ok_or("知识库登记格式无效")?;
    let rows = value["libraries"].as_array().filter(|rows| rows.len() <= 32).ok_or("知识库登记格式无效")?;
    let mut libraries = Vec::new();
    let mut ids = HashSet::new();
    let mut roots = HashSet::new();
    for row in rows {
        let id = row["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 256).ok_or("知识库编号无效")?;
        let library = Library::parse(row, id, nonce, true)?;
        if !ids.insert(id.to_owned()) || !roots.insert(library.root.clone()) {
            return Err("知识库登记有重复项".into());
        }
        libraries.push(library);
    }
    let active = match &value["activeId"] {
        Value::Null => None,
        Value::String(id) if ids.contains(id) => Some(id.clone()),
        _ => return Err("当前知识库的登记已变化".into()),
    };
    Ok(Registry { active, libraries })
}

impl Library {
    fn parse(value: &Value, id: &str, nonce: &str, stored: bool) -> Result<Self, String> {
        let entries = value.as_object().ok_or("知识库登记格式无效")?;
        if entries.keys().any(|key| !matches!(key.as_str(), "root" | "enabled" | "readonly" | "allowedDirectories")
            && !(stored && matches!(key.as_str(), "id" | "rootIdentity" | "authorizationRevision"))) || value["readonly"] != true {
            return Err("知识库需要明确的只读授权".into());
        }
        let root = value["root"].as_str().map(PathBuf::from).filter(|path| valid_root(path)).ok_or("知识库根目录无效")?;
        let enabled = value["enabled"].as_bool().ok_or("知识库启用状态无效")?;
        let directories = value["allowedDirectories"].as_array().filter(|items| !items.is_empty() && items.len() <= 32)
            .ok_or("知识库没有有效的许可目录")?;
        let mut allowed = Vec::new();
        for dir in directories {
            let dir = relative(dir.as_str().ok_or("知识库许可目录无效")?)?;
            if !allowed.iter().any(|entry| entry == dir) { allowed.push(dir.to_owned()); }
        }
        let revision = if stored {
            value["authorizationRevision"].as_str().filter(|rev| !rev.is_empty()).ok_or("知识库授权版本无效")?
        } else { "legacy" };
        let identity = match value.get("rootIdentity") {
            Some(identity) if cfg!(windows) && identity.get("win32").is_none()
                && identity["dev"].as_u64().is_some() && identity["ino"].as_u64().is_some() => None,
            Some(identity) => Some(decode_identity(identity)?),
            None if revision == "legacy" => None,
            None => return Err("缺少知识库目录身份，请重新登记".into()),
        };
        let scope = format!("{:x}", Sha256::digest(json!([id,nonce,value]).to_string().as_bytes()));
        let reference_scope = format!("{:x}", Sha256::digest(json!([id,root,allowed,enabled,revision,identity]).to_string().as_bytes()));
        Ok(Self { id:id.to_owned(), root, allowed, enabled, scope, activation_nonce:nonce.to_owned(), reference_scope, identity, revision:revision.to_owned() })
    }

    fn allows(&self, path: &str) -> bool {
        self.allowed.iter().any(|dir| dir == "." || path == dir || path.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/')))
    }
}

fn valid_root(root: &Path) -> bool {
    root.is_absolute() && root.components().all(|part| match part {
        Component::Normal(item) => item.to_str().is_some_and(safe_part),
        Component::Prefix(prefix) => matches!(prefix.kind(), std::path::Prefix::Disk(_)),
        Component::RootDir => true,
        _ => false,
    })
}

#[cfg(windows)]
fn decode_identity(value: &Value) -> Result<(u64, u64), String> {
    let pair = value["win32"].as_array().filter(|pair| pair.len() == 2).ok_or("Windows 知识库需要重新登记目录身份")?;
    let read = |index: usize| pair[index].as_str().and_then(|data| data.parse::<u64>().ok()).ok_or_else(|| String::from("Windows 知识库目录身份无效"));
    let dev = read(0)?;
    if dev > u32::MAX as u64 { return Err("Windows 知识库卷号无效".into()); }
    Ok((dev, read(1)?))
}

#[cfg(not(windows))]
fn decode_identity(value: &Value) -> Result<(u64, u64), String> {
    if value.get("win32").is_some() { return Err("当前系统的知识库目录身份不匹配".into()); }
    Ok((value["dev"].as_u64().ok_or("知识库设备号无效")?, value["ino"].as_u64().ok_or("知识库目录编号无效")?))
}

impl Reader {
    fn open(app_data: &Path, id: &str, scope: &str) -> Result<Self, String> {
        let library = registry(app_data)?.libraries.into_iter().find(|row| row.enabled && row.id == id && row.scope == scope)
            .ok_or("知识库授权已变化，请重新打开目录")?;
        if cfg!(windows) && library.identity.is_none() {
            return Err("Windows 知识库需要重新登记目录身份".into());
        }
        let (root, identity) = open_root(&library.root)?;
        if library.identity.is_some_and(|pair| pair != (identity.device, identity.inode)) {
            return Err("知识库根目录身份已变化，请重新登记".into());
        }
        let anchors = open_anchors(app_data, &library, &root)?;
        Ok(Self { library, root, identity, anchors })
    }

    fn check_path<'a>(&self, path: &'a str) -> Result<&'a str, String> {
        let path = relative(path)?;
        if !self.library.allows(path) { return Err("路径超出已授权知识库目录".into()); }
        Ok(path)
    }

    fn unchanged(&self, app_data: &Path) -> Result<(), String> {
        let current = Self::open(app_data, &self.library.id, &self.library.scope)?;
        if current.identity.device != self.identity.device || current.identity.inode != self.identity.inode {
            return Err("知识库目录在读取期间变化，请重新打开".into());
        }
        Ok(())
    }

    fn location<'a, 'p>(&'a self, path: &'p str) -> io::Result<(&'a Dir, &'p str)> {
        self.check_path(path).map_err(io::Error::other)?;
        if self.anchors.is_empty() { return Ok((&self.root, path)); }
        self.anchors.iter().filter_map(|(part, dir)| {
            if part == "." { Some((part.len(), dir, path)) }
            else if part == path { Some((part.len(), dir, ".")) }
            else { path.strip_prefix(part).and_then(|rest| rest.strip_prefix('/')).map(|suffix| (part.len(), dir, suffix)) }
        }).max_by_key(|(length, _, _)| *length).map(|(_, dir, suffix)| (dir, suffix))
            .ok_or_else(|| io::Error::other("路径不在所选的知识库目录内"))
    }

    fn directory(&self, path: &str) -> io::Result<Dir> {
        let (root, suffix) = self.location(path)?;
        directory(root, suffix)
    }

    fn file(&self, path: &str) -> io::Result<fs::File> {
        let (root, suffix) = self.location(path)?;
        if suffix == "." { return Err(io::Error::other("请选择知识文件")); }
        file(root, suffix)
    }
}

fn binding_file(app_data: &Path, revision: &str) -> Result<PathBuf, String> {
    let id = revision.strip_prefix(PINNED_REVISION_PREFIX)
        .filter(|id| crate::conversations::is_thread_id(id)).ok_or("知识库目录授权编号无效")?;
    let parent = app_data.join("knowledge-directory-bindings");
    if dunce::canonicalize(&parent).ok().as_ref() != Some(&parent) {
        return Err("找不到知识库目录授权，请重新登记".into());
    }
    Ok(parent.join(format!("{id}.json")))
}

fn open_anchors(app_data: &Path, library: &Library, root: &Dir) -> Result<Vec<(String, Dir)>, String> {
    if !library.revision.starts_with(PINNED_REVISION_PREFIX) { return Ok(Vec::new()); }
    let saved = read_config(&binding_file(app_data, &library.revision)?).map_err(|_| "知识库目录授权无法读取，请重新登记")?;
    let identities = saved["directories"].as_object().filter(|dirs| dirs.len() == library.allowed.len())
        .ok_or("知识库目录授权范围无效")?;
    if saved["libraryId"] != library.id { return Err("知识库目录授权归属无效".into()); }
    library.allowed.iter().map(|path| {
        let expected = identities.get(path).and_then(Value::as_array).filter(|entry| entry.len() == 2)
            .ok_or("知识库目录缺少授权身份")?;
        let dir = directory(root, path).map_err(|_| "已授权的知识库目录已不可用，请重新登记")?;
        let actual = directory_identity(&dir).map_err(|_| "无法读取知识库目录身份")?;
        if expected[0].as_u64() != Some(actual.device) || expected[1].as_u64() != Some(actual.inode) {
            return Err("已授权的知识库目录已被替换，请重新登记".into());
        }
        Ok((path.clone(), dir))
    }).collect()
}

fn directory_identity(dir: &Dir) -> io::Result<Identity> {
    identify(&dir.try_clone()?.into_std_file())
}

fn open_root(path: &Path) -> Result<(Dir, Identity), String> {
    if !valid_root(path) || dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return Err("知识库根目录不可用或包含符号链接".into());
    }
    let file = open_read_only(path).map_err(|_| "知识库根目录不可访问")?;
    let metadata = file.metadata().map_err(|_| "知识库根目录不可访问")?;
    if !metadata.is_dir() { return Err("知识库根目录类型无效".into()); }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 { return Err("知识库根目录包含重解析点".into()); }
    }
    let identity = identify(&file).map_err(|_| "知识库根目录身份不可读")?;
    Ok((Dir::from_std_file(file), identity))
}

fn read_config(path: &Path) -> io::Result<Value> {
    let file = open_read_only(path)?;
    let bytes = read_bounded(file, 2 * 1024 * 1024)?;
    serde_json::from_slice(&bytes).map_err(io::Error::other)
}

fn safe_part(part: &str) -> bool {
    if part.is_empty() || part.starts_with('.') || part.contains(['\\', ':', '\0']) { return false; }
    let name = part.to_ascii_lowercase();
    !matches!(name.as_str(), "node_modules" | "auth.json" | "token")
        && !name.contains("credentials") && !name.contains("secrets") && !name.starts_with("token.")
        && !name.starts_with("token-") && !name.ends_with(".key") && !name.ends_with(".pem")
}

fn relative(path: &str) -> Result<&str, String> {
    if path == "." || (path.len() <= 4096 && path.split('/').all(safe_part)) { Ok(path) }
    else { Err("请使用知识库内的相对路径".into()) }
}

fn directory(root: &Dir, path: &str) -> io::Result<Dir> {
    if path == "." { return root.try_clone(); }
    path.split('/').try_fold(root.try_clone()?, |current, part| current.open_dir_nofollow(part))
}

fn file(root: &Dir, path: &str) -> io::Result<fs::File> {
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    let parent = directory(root, parent)?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)] {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = parent.open_with(name, &options)?.into_std();
    #[cfg(windows)] {
        use std::os::windows::fs::MetadataExt;
        if file.metadata()?.file_attributes() & 0x400 != 0 { return Err(io::Error::other("知识库文件指向重解析点")); }
    }
    Ok(file)
}

fn read_bounded(file: fs::File, limit: u64) -> io::Result<Vec<u8>> {
    let before = file.metadata()?;
    let actual = identify(&file)?;
    if !before.is_file() || actual.links != 1 || before.len() > limit {
        return Err(io::Error::other("文件大小或类型超出只读范围"));
    }
    let mut bytes = Vec::new();
    (&file).take(limit + 1).read_to_end(&mut bytes)?;
    let after = file.metadata()?;
    if bytes.len() as u64 != before.len() || after.len() != before.len() || after.modified()? != before.modified()? {
        return Err(io::Error::other("读取期间文件已变化"));
    }
    Ok(bytes)
}

pub(crate) fn list(app_data: &Path, library: &str, scope: &str, path: &str, order: &str, cursor: Option<&str>) -> Result<Value, String> {
    if !matches!(order, "name" | "modified") { return Err("知识库排序方式无效".into()); }
    let reader = Reader::open(app_data, library, scope)?;
    let path = reader.check_path(path)?;
    let dir = reader.directory(path).map_err(|_| "知识库目录不可读")?;
    let mut entries = Vec::new();
    for entry in dir.entries().map_err(|_| "知识库目录不可读")? {
        let entry = entry.map_err(|_| "知识库目录条目不可读")?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| safe_part(name)) else { continue; };
        let kind = entry.file_type().map_err(|_| "知识库目录条目不可读")?;
        if !kind.is_dir() && !(kind.is_file() && name.to_ascii_lowercase().ends_with(".md")) { continue; }
        let relative = if path == "." { name.to_owned() } else { format!("{path}/{name}") };
        let modified = (!kind.is_dir()).then(|| reader.file(&relative).ok()).flatten()
            .and_then(|file| file.metadata().ok()).and_then(|meta| meta.modified().ok()).and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|time| time.as_millis() as u64).unwrap_or_default();
        entries.push(json!({"path":relative,"name":name,"type":if kind.is_dir() {"directory"} else {"file"},"modified":modified}));
    }
    reader.unchanged(app_data)?;
    entries.sort_by(|a,b| a["type"].as_str().cmp(&b["type"].as_str()).then_with(|| {
        if order == "modified" && a["type"] == "file" { b["modified"].as_u64().cmp(&a["modified"].as_u64()) }
        else { Ordering::Equal }
    }).then_with(|| natural(a["name"].as_str().unwrap_or_default(), b["name"].as_str().unwrap_or_default())));
    let stamp = format!("{:x}", Sha256::digest(json!([scope,path,order,entries]).to_string()));
    let offset = if let Some(cursor) = cursor {
        let (previous, offset) = cursor.split_once(':').ok_or("知识库分页编号无效")?;
        if previous != stamp { return Err("目录或排序已变化，请刷新后继续".into()); }
        offset.parse::<usize>().ok().filter(|offset| *offset > 0 && *offset < entries.len() && offset % PAGE_SIZE == 0)
            .ok_or("知识库分页编号无效")?
    } else { 0 };
    let end = (offset + PAGE_SIZE).min(entries.len());
    Ok(json!({"entries":&entries[offset..end],"total":entries.len(),"nextCursor":(end < entries.len()).then(|| format!("{stamp}:{end}"))}))
}

fn natural(left: &str, right: &str) -> Ordering {
    let mut a = left.split_inclusive(|c: char| !c.is_ascii_digit());
    let mut b = right.split_inclusive(|c: char| !c.is_ascii_digit());
    loop {
        match (a.next(), b.next()) {
            (Some(a), Some(b)) => {
                let x = a.trim_end_matches(|c: char| !c.is_ascii_digit());
                let y = b.trim_end_matches(|c: char| !c.is_ascii_digit());
                let order = if !x.is_empty() && !y.is_empty() {
                    let (x, y) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
                    x.len().cmp(&y.len()).then_with(|| x.cmp(y)).then_with(|| a.to_lowercase().cmp(&b.to_lowercase()))
                } else { a.to_lowercase().cmp(&b.to_lowercase()) };
                if order != Ordering::Equal { return order; }
            }
            (None, None) => return left.cmp(right),
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
        }
    }
}

pub(crate) fn read(app_data: &Path, library: &str, scope: &str, path: &str) -> Result<Value, String> {
    if !path.to_ascii_lowercase().ends_with(".md") { return Err("只能打开 Markdown 知识页".into()); }
    let bytes = content(app_data, library, scope, path, MAX_TEXT)?;
    page_response(path, bytes)
}

fn page_response(path: &str, bytes: Vec<u8>) -> Result<Value, String> {
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let text = String::from_utf8(bytes).map_err(|_| "知识页不是有效 UTF-8 文本")?;
    Ok(json!({"path":path,"content":text,"sha256":digest}))
}

pub(crate) fn read_with_annotations(app_data: &Path, library: &str, scope: &str, path: &str) -> Result<Value, String> {
    if !path.to_ascii_lowercase().ends_with(".md") { return Err("只能打开 Markdown 知识页".into()); }
    let reader = Reader::open(app_data, library, scope)?;
    let mut result = page_response(path, read_content(&reader, path, MAX_TEXT)?)?;
    let (annotations, position, context) = match drafts::open_app(app_data) {
        Ok(app) => {
            let legacy = drafts::legacy_state(&app, &reader, path);
            (
                notes::load(&app, &reader, path, &legacy),
                reading::load(&app, &reader, path, &legacy),
                legacy.as_ref().ok().map(|state| attachments::context_from_state(&reader, path, state)),
            )
        }
        Err(error) => (Err(error.clone()), Err(error), None),
    };
    match annotations {
        Ok((version, annotations)) => {
            result["annotationsVersion"] = version.into();
            result["annotations"] = json!(annotations);
        }
        Err(_) => result["annotationError"] = "旧版批注暂不可读取，原记录已保留。".into(),
    }
    match position {
        Ok(saved) => result["reading"] = saved,
        Err(_) => result["readingError"] = "阅读记录暂不可读取，原记录已保留。".into(),
    }
    if let Some(context) = context {
        result["attachmentContext"] = context;
    }
    reader.unchanged(app_data)?;
    Ok(result)
}

fn checked_annotations(input: &Value) -> Result<Vec<Value>, String> {
    let entries = input.as_array().filter(|entries| entries.len() <= 2_000).ok_or("批注记录无效或已达上限")?;
    let mut ids = HashSet::new();
    entries.iter().map(|item| {
        let id = item["id"].as_str().filter(|id| crate::conversations::is_thread_id(id) && ids.insert(*id))
            .ok_or("批注编号无效")?;
        let text = item["text"].as_str().filter(|text| !text.trim().is_empty() && text.encode_utf16().count() <= 20_000)
            .ok_or("批注引用无效")?;
        let start = item["start"].as_u64().ok_or("批注起点无效")?;
        let end = item["end"].as_u64().filter(|end| *end > start).ok_or("批注终点无效")?;
        let color = item["color"].as_str().filter(|color| matches!(*color, "yellow" | "green" | "blue")).ok_or("批注颜色无效")?;
        let prefix = item["prefix"].as_str().filter(|text| text.encode_utf16().count() <= 200).ok_or("批注上文无效")?;
        let suffix = item["suffix"].as_str().filter(|text| text.encode_utf16().count() <= 200).ok_or("批注下文无效")?;
        let note = item["note"].as_str().filter(|text| text.encode_utf16().count() <= 20_000).ok_or("批注正文无效")?;
        let source = item["sourceSha256"].as_str().filter(|sha| sha.len() == 64 && sha.bytes().all(|ch| ch.is_ascii_hexdigit()))
            .ok_or("批注的原文版本无效")?;
        Ok(json!({"id":id,"text":text,"start":start,"end":end,"color":color,"prefix":prefix,
            "suffix":suffix,"note":note,"sourceSha256":source}))
    }).collect()
}

pub(crate) fn search(app_data: &Path, library: &str, scope: &str, query: &str) -> Result<Value, String> {
    let query = query.trim();
    if query.is_empty() || query.encode_utf16().count() > 200 { return Err("搜索词需为 1 至 200 个字符".into()); }
    let needle = query.to_lowercase();
    let reader = Reader::open(app_data, library, scope)?;
    let mut results = Vec::new();
    let (scanned, truncated) = walk(&reader, |path, name, kind| {
        if kind.is_symlink() { return Err("搜索遇到符号链接，请核对许可目录".into()); }
        if !kind.is_file() || !name.to_ascii_lowercase().ends_with(".md") { return Ok(true); }
        let body = String::from_utf8(read_content(&reader, path, MAX_TEXT)?).map_err(|_| "知识页不是有效 UTF-8 文本")?;
        let line = body.lines().find(|line| line.to_lowercase().contains(&needle));
        if line.is_none() && !name.to_lowercase().contains(&needle) { return Ok(true); }
        let excerpt = line.unwrap_or(&body);
        let normalized = excerpt.to_lowercase();
        let start = normalized.find(&needle).map_or(0, |position| normalized[..position].chars().count().saturating_sub(60));
        let snippet: String = excerpt.chars().skip(start).take(240).collect();
        results.push(json!({"path":path,"name":name,"snippet":snippet}));
        Ok(results.len() < PAGE_SIZE)
    })?;
    reader.unchanged(app_data)?;
    Ok(json!({"results":results,"scanned":scanned,"truncated":truncated}))
}

fn walk(reader: &Reader, mut visitor: impl FnMut(&str, &str, cap_std::fs::FileType) -> Result<bool, String>) -> Result<(usize,bool), String> {
    let mut dirs: VecDeque<_> = reader.library.allowed.iter().filter(|dir| {
        !reader.library.allowed.iter().any(|other| *dir != other && (other == "."
            || dir.strip_prefix(other).is_some_and(|suffix| suffix.starts_with('/'))))
    }).cloned().collect();
    let mut seen = HashSet::new();
    let mut scanned = 0;
    while let Some(path) = dirs.pop_front() {
        if !seen.insert(path.clone()) { continue; }
        let dir = reader.directory(&path).map_err(|_| "知识库许可目录不可读")?;
        for entry in dir.entries().map_err(|_| "知识库许可目录不可读")? {
            if scanned == MAX_SEARCH_ENTRIES { return Ok((scanned,true)); }
            scanned += 1;
            let entry = entry.map_err(|_| "知识库目录条目不可读")?;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|part| safe_part(part)) else { continue; };
            let relative = if path == "." { name.to_owned() } else { format!("{path}/{name}") };
            let kind = entry.file_type().map_err(|_| "知识库目录条目不可读")?;
            if !visitor(&relative,name,kind)? { return Ok((scanned,true)); }
            if kind.is_dir() { dirs.push_back(relative); }
        }
    }
    Ok((scanned,false))
}

pub(crate) fn resolve_wiki(app_data: &Path, library: &str, scope: &str, document: &str, target: &str, image: bool) -> Result<String, String> {
    let reader = Reader::open(app_data, library, scope)?;
    reader.check_path(document)?;
    let target = relative(target)?;
    if target == "." || !document.to_ascii_lowercase().ends_with(".md") { return Err("知识库引用无效".into()); }
    let name = if image || target.to_ascii_lowercase().ends_with(".md") { target.to_owned() } else { format!("{target}.md") };
    if image && !name.rsplit_once('.').is_some_and(|(_,suffix)| matches!(suffix.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif")) {
        return Err("知识页的内嵌图片格式不支持".into());
    }
    let candidate = |path: &str| reader.file(path).is_ok_and(|file| {
        file.metadata().is_ok_and(|meta| meta.is_file()) && identify(&file).is_ok_and(|identity| identity.links == 1)
    });
    let mut matches = HashSet::new();
    if candidate(&name) { matches.insert(name.clone()); }
    if let Some((parent,_)) = document.rsplit_once('/') {
        let local = format!("{parent}/{name}");
        if candidate(&local) { matches.insert(local); }
    }
    if matches.is_empty() && !name.contains('/') {
        let (_, truncated) = walk(&reader, |path, piece, kind| {
            if kind.is_file() && piece == name && candidate(path) { matches.insert(path.to_owned()); }
            if matches.len() > 1 { return Err("引用有多个同名文件，请使用完整路径".into()); }
            Ok(true)
        })?;
        if truncated { return Err("库内文件较多，请使用完整的库内引用路径".into()); }
    }
    reader.unchanged(app_data)?;
    if matches.len() != 1 { return Err("引用未能唯一定位，请从已登记的目录选择".into()); }
    matches.into_iter().next().ok_or_else(|| "找不到知识库引用".into())
}

pub(crate) fn asset(app_data: &Path, library: &str, scope: &str, path: &str) -> Result<(&'static str, Vec<u8>), String> {
    let extension = path.rsplit_once('.').map(|(_, suffix)| suffix.to_ascii_lowercase()).unwrap_or_default();
    let mime = match extension.as_str() {
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp",
        _ => return Err("知识页的内嵌图片格式不支持".into()),
    };
    let data = content(app_data, library, scope, path, MAX_IMAGE)?;
    if crate::conversations::preview::image_mime(&data) != Some(mime) { return Err("知识库图片内容无效".into()); }
    Ok((mime, data))
}

pub(crate) fn attachment(app_data: &Path, library: &str, scope: &str, path: &str) -> Result<(&'static str, Vec<u8>), String> {
    let path = attachments::relative(path, false)?;
    let extension = path.rsplit_once('.').map(|(_, suffix)| suffix.to_ascii_lowercase()).unwrap_or_default();
    let mime = match extension.as_str() {
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "txt" => "text/plain; charset=utf-8",
        _ => return Err("仅可下载 PDF、Office 文档和 TXT 资料".into()),
    };
    let active = || -> Result<(), String> {
        if registry(app_data)?.active.as_deref() == Some(library) { Ok(()) }
        else { Err("附件所属知识库已切换，请返回原页刷新".into()) }
    };
    active()?;
    let reader = Reader::open(app_data, library, scope)?;
    let path = reader.check_path(path)?;
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    let open_parent = || reader.directory(parent)
        .map_err(|_| "附件所属目录不可读取");
    let directory = open_parent()?;
    let parent_id = directory_identity(&directory).map_err(|_| "附件所属目录身份不可读取")?;
    let opened = file(&directory, name).map_err(|_| "无法安全打开知识库附件")?;
    let metadata = opened.metadata().map_err(|_| "附件信息不可读取")?;
    let modified = metadata.modified().map_err(|_| "附件修改时间不可读取")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 != 0 {
            return Err("附件需要是普通文档".into());
        }
    }
    if metadata.len() > 32 * 1024 * 1024 {
        return Err("附件超过 32 MiB 读取上限".into());
    }
    let identity = identify(&opened).map_err(|_| "附件身份不可读取")?;
    let bytes = read_bounded(opened, 32 * 1024 * 1024).map_err(|error| error.to_string())?;
    let current_parent = open_parent()?;
    let observed_parent = directory_identity(&current_parent).map_err(|_| "附件所属目录身份不可读取")?;
    let current = file(&current_parent, name).map_err(|_| "读取期间附件已移动")?;
    let unchanged = identify(&current).is_ok_and(|current| current == identity)
        && current.metadata().is_ok_and(|current| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if (metadata.ctime(), metadata.ctime_nsec()) != (current.ctime(), current.ctime_nsec()) {
                    return false;
                }
            }
            metadata.len() == current.len() && current.modified().ok() == Some(modified)
        })
        && (parent_id.device, parent_id.inode) == (observed_parent.device, observed_parent.inode);
    if !unchanged {
        return Err("读取期间附件或目录已变化，请刷新原页".into());
    }
    let valid = match extension.as_str() {
        "pdf" => bytes.starts_with(b"%PDF-"),
        "txt" => std::str::from_utf8(&bytes).is_ok() && !bytes.contains(&0)
            && ![b"#!".as_slice(), b"MZ", b"\x7fELF"].iter().any(|prefix| bytes.starts_with(prefix)),
        _ => bytes.starts_with(b"PK\x03\x04"),
    };
    if !valid {
        return Err("附件内容与文档类型不匹配".into());
    }
    reader.unchanged(app_data)?;
    active()?;
    Ok((mime, bytes))
}

fn content(app_data: &Path, library: &str, scope: &str, path: &str, limit: u64) -> Result<Vec<u8>, String> {
    let reader = Reader::open(app_data, library, scope)?;
    let bytes = read_content(&reader,path,limit)?;
    reader.unchanged(app_data)?;
    Ok(bytes)
}

fn read_content(reader: &Reader, path: &str, limit: u64) -> Result<Vec<u8>, String> {
    let path = reader.check_path(path)?;
    let opened = reader.file(path).map_err(|_| "知识库文件无法安全打开")?;
    let identity = identify(&opened).map_err(|_| "知识库文件身份无法读取")?;
    let bytes = read_bounded(opened, limit).map_err(|error| error.to_string())?;
    let current = reader.file(path).and_then(|file| identify(&file)).map_err(|_| "知识库文件在读取期间已移动")?;
    if current != identity { return Err("知识库文件身份发生变化".into()); }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_library_lists_and_reads_only_the_registered_binding() {
        let fixture = tempfile::Builder::new().prefix("knowledge-").tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let app_data = root.join("app");
        let vault = root.join("vault");
        fs::create_dir(&app_data).unwrap();
        fs::create_dir_all(vault.join("课堂/分组")).unwrap();
        fs::create_dir(vault.join("课堂外")).unwrap();
        fs::write(vault.join("课堂/课10.md"), "# 课堂正文").unwrap();
        fs::write(vault.join("课堂/课2.md"), "正文二").unwrap();
        fs::write(vault.join("课堂外/独立.md"), "仅供越界检查").unwrap();
        image::RgbImage::new(1, 1).save(vault.join("课堂/示意.png")).unwrap();
        let identity = identify(&open_read_only(&vault).unwrap()).unwrap();
        #[allow(unused_mut)]
        let mut storage = json!({"dev":identity.device,"ino":identity.inode});
        #[cfg(windows)]
        { storage["win32"] = json!([identity.device.to_string(),identity.inode.to_string()]); }
        let mut config = json!({"version":2,"activeId":"classroom","activationNonce":"initial","libraries":[
            {"id":"classroom","root":vault,"enabled":true,"readonly":true,"allowedDirectories":["课堂"],
                "rootIdentity":storage,"authorizationRevision":"fixture"}
        ]});
        let path = app_data.join("knowledge-library.json");
        fs::write(&path, config.to_string()).unwrap();
        let libraries = libraries(&app_data).unwrap();
        let scope = libraries["libraries"][0]["scope"].as_str().unwrap();
        let listed = list(&app_data,"classroom",scope,"课堂","name",None).unwrap();
        assert_eq!(listed["entries"][0]["type"], "directory");
        assert_eq!(listed["entries"][1]["name"], "课2.md");
        assert_eq!(read(&app_data,"classroom",scope,"课堂/课10.md").unwrap()["content"], "# 课堂正文");
        assert_eq!(asset(&app_data,"classroom",scope,"课堂/示意.png").unwrap().0, "image/png");
        let results = search(&app_data, "classroom", scope, "课堂正文").unwrap();
        assert_eq!(results["results"][0]["path"], "课堂/课10.md");
        assert!(search(&app_data, "classroom", scope, "仅供越界检查").unwrap()["results"].as_array().unwrap().is_empty());
        let page = read(&app_data,"classroom",scope,"课堂/课10.md").unwrap();
        let actual = registry(&app_data).unwrap();
        let quote = json!({"type":"knowledgeReference", "libraryId":"classroom", "path":"课堂/课10.md",
            "permission":actual.libraries[0].reference_scope,"sourceSha256":page["sha256"],"quote":"课堂正文"});
        assert!(reference_text(&app_data,&quote).unwrap().contains("> 课堂正文"));
        fs::write(vault.join("课堂/课10.md"), "# 当前正文变化").unwrap();
        assert!(reference_text(&app_data,&quote).is_err());
        fs::write(vault.join("课堂/课10.md"), "# 课堂正文").unwrap();
        config["activationNonce"] = "another-vault".into();
        fs::write(&path,config.to_string()).unwrap();
        assert!(reference_text(&app_data,&quote).is_ok());
        config["activationNonce"] = "initial".into();
        fs::write(&path,config.to_string()).unwrap();
        assert_eq!(resolve_wiki(&app_data,"classroom",scope,"课堂/课10.md","课2",false).unwrap(), "课堂/课2.md");
        assert_eq!(resolve_wiki(&app_data,"classroom",scope,"课堂/分组/页.md","课堂/示意.png",true).unwrap(), "课堂/示意.png");
        assert!(resolve_wiki(&app_data,"classroom",scope,"课堂/课10.md","课堂外/独立",false).is_err());
        fs::write(vault.join("课堂/分组/同名.md"), "分组一").unwrap();
        fs::create_dir(vault.join("课堂/另一组")).unwrap();
        fs::write(vault.join("课堂/另一组/同名.md"), "分组二").unwrap();
        assert!(resolve_wiki(&app_data,"classroom",scope,"课堂/课10.md","同名",false).is_err());
        assert!(read(&app_data,"classroom",scope,"课堂外/独立.md").is_err());
        assert!(read(&app_data,"classroom",scope,"课堂/../课堂外/独立.md").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(vault.join("课堂外/独立.md"), vault.join("课堂/链接.md")).unwrap();
            assert!(read(&app_data,"classroom",scope,"课堂/链接.md").is_err());
        }
        fs::hard_link(vault.join("课堂外/独立.md"),vault.join("课堂/硬链接.md")).unwrap();
        assert!(read(&app_data,"classroom",scope,"课堂/硬链接.md").is_err());
        let data = b"%PDF-1.7\nlocal attachment";
        fs::write(vault.join("课堂/课件资料.pdf"), data).unwrap();
        fs::write(vault.join("课堂外/保留.pdf"), data).unwrap();
        fs::write(vault.join("课堂/伪装.pdf"), b"plain text").unwrap();
        fs::write(vault.join("课堂/脚本.txt"), b"#!/bin/sh").unwrap();
        fs::hard_link(vault.join("课堂外/保留.pdf"), vault.join("课堂/硬链接.pdf")).unwrap();
        let exported = attachment(&app_data, "classroom", scope, "课堂/课件资料.pdf").unwrap();
        assert_eq!(exported, ("application/pdf", data.to_vec()));
        fs::write(vault.join("课堂/config-reference.txt"), b"synthetic fixture").unwrap();
        assert!(attachment(&app_data, "classroom", scope, "课堂/config-reference.txt").is_err());
        for path in ["课堂外/保留.pdf", "课堂/伪装.pdf", "课堂/脚本.txt", "课堂/硬链接.pdf"] {
            assert!(attachment(&app_data, "classroom", scope, path).is_err());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(vault.join("课堂外/保留.pdf"), vault.join("课堂/链接.pdf")).unwrap();
            assert!(attachment(&app_data, "classroom", scope, "课堂/链接.pdf").is_err());
        }
        let projects = root.join("projects");
        fs::create_dir(&projects).unwrap();
        let workspace = crate::workspace::Workspace::new(app_data.clone(), projects);
        let created = workspace.create_project(&json!({"name":"附件来源"})).unwrap();
        let project = &created["project"];
        let materials = Path::new(project["path"].as_str().unwrap()).join("素材");
        fs::create_dir_all(materials.join("示例")).unwrap();
        fs::write(materials.join("讲义.pdf"), data).unwrap();
        fs::write(materials.join("config-reference.txt"), b"synthetic fixture").unwrap();
        fs::write(materials.join("archive.tar"), b"unsupported").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(vault.join("课堂外/保留.pdf"), materials.join("链接.pdf")).unwrap();
        let mut browse = json!({"projectId":project["id"],"sourceDirectory":"素材","directory":"课堂"});
        let result = attachments::browse(&workspace, &app_data, &browse).unwrap();
        let paths: Vec<_> = result["entries"].as_array().unwrap().iter()
            .map(|entry| entry["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["素材/示例", "素材/讲义.pdf"]);
        assert!(result["directories"].as_array().unwrap().iter().any(|entry| entry["path"] == "课堂/分组"));
        browse["directory"] = "课堂外".into();
        assert!(attachments::browse(&workspace, &app_data, &browse).is_err());
        browse["directory"] = "课堂".into();
        browse["sourceDirectory"] = "素材/..".into();
        assert!(attachments::browse(&workspace, &app_data, &browse).is_err());
        let unsuitable = workspace.create_project(&json!({"name":"config-示例"})).unwrap();
        browse["projectId"] = unsuitable["project"]["id"].clone();
        browse["sourceDirectory"] = ".".into();
        assert!(attachments::browse(&workspace, &app_data, &browse).is_err());
        assert!(attachments::relative("课堂/archive.pem", true).is_err());
        let page = read_with_annotations(&app_data, "classroom", scope, "课堂/课10.md").unwrap();
        let mut selected = json!({"projectId":project["id"],"sourcePath":"素材/讲义.pdf",
            "directory":"课堂/分组","pagePath":"课堂/课10.md","expectedPageSha256":page["sha256"],
            "expectedDocumentId":page["attachmentContext"]["documentId"],
            "expectedLibraryId":page["attachmentContext"]["libraryId"]});
        let mut pending = attachments::Previews::default();
        let preview = pending.prepare(&workspace, &app_data, &selected).unwrap();
        assert_eq!(preview["targetPath"], "课堂/分组/讲义.pdf");
        assert_eq!(preview["reference"], "[讲义.pdf](%E5%88%86%E7%BB%84/%E8%AE%B2%E4%B9%89.pdf)");
        assert!(preview["content"].as_str().unwrap().starts_with("# 课堂正文"));
        assert_eq!(preview["bytes"], data.len());
        assert_eq!(pending.prepare(&workspace, &app_data, &selected).unwrap(), preview);
        assert!(!vault.join("课堂/分组/讲义.pdf").exists());
        assert_eq!(fs::read_to_string(vault.join("课堂/课10.md")).unwrap(), "# 课堂正文");
        let mut approved = json!({"previewId":preview["previewId"],"expectedPreviewHash":preview["previewHash"],"confirmed":false});
        assert!(pending.confirm(&workspace, &app_data, &approved).is_err());
        assert!(!vault.join("课堂/分组/讲义.pdf").exists());
        approved["confirmed"] = true.into();
        let saved = pending.confirm(&workspace, &app_data, &approved).unwrap();
        assert_eq!(saved["status"], "saved", "{saved}");
        assert_eq!(fs::read(vault.join("课堂/分组/讲义.pdf")).unwrap(), data);
        assert_eq!(fs::read(materials.join("讲义.pdf")).unwrap(), data);
        assert_eq!(fs::read_to_string(vault.join("课堂/课10.md")).unwrap(), preview["content"].as_str().unwrap());
        let id = preview["previewId"].as_str().unwrap();
        let query = json!({"previewId":id});
        let actual = attachments::reconcile(&app_data, &query).unwrap();
        assert_eq!(actual["attachment"], "verified");
        assert_eq!(actual["page"], "linked");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(vault.join("课堂/分组/讲义.pdf")).unwrap().permissions().mode() & 0o077, 0);
        }
        assert!(pending.confirm(&workspace, &app_data, &approved).is_err());
        fs::write(vault.join("课堂/分组/讲义.pdf"), b"independently changed").unwrap();
        let changed = attachments::reconcile(&app_data, &query).unwrap();
        assert_eq!(changed["status"], "partial");
        assert_eq!(changed["attachment"], "changed");
        fs::write(vault.join("课堂/分组/讲义.pdf"), data).unwrap();
        let receipts = app_data.join("knowledge-attachments");
        fs::rename(receipts.join(format!("{id}.rust-done.json")), receipts.join("isolated-done.json")).unwrap();
        assert_eq!(attachments::reconcile(&app_data, &query).unwrap()["status"], "saved");
        let legacy_id = uuid::Uuid::new_v4().to_string();
        let attachment_dir = open_read_only(&vault.join("课堂/分组")).unwrap();
        let destination_id = identify(&attachment_dir).unwrap();
        #[allow(unused_mut)]
        let mut destination = json!({"dev":destination_id.device,"ino":destination_id.inode});
        #[cfg(windows)]
        { destination["win32"] = json!([destination_id.device.to_string(),destination_id.inode.to_string()]); }
        let mut connection = config["libraries"][0].clone();
        connection["activationNonce"] = config["activationNonce"].clone();
        let legacy = json!({"recordedAt":1700000000000_u64,"connection":connection,
            "directory":"课堂/分组","targetIdentity":destination,"pageBefore":page["sha256"],
            "pageAfter":format!("{:x}", Sha256::digest(preview["content"].as_str().unwrap())),
            "receipt":{"previewId":legacy_id,"targetPath":preview["targetPath"],"pagePath":preview["pagePath"],
                "sourceSha256":preview["sourceSha256"],"status":"partial","error":"等待回读"}});
        let legacy_path = receipts.join(format!("{legacy_id}.{}.json", uuid::Uuid::new_v4()));
        let old_bytes = legacy.to_string();
        fs::write(&legacy_path, &old_bytes).unwrap();
        let legacy_query = json!({"previewId":legacy_id});
        let restored = attachments::reconcile(&app_data, &legacy_query).unwrap();
        assert_eq!(restored["status"], "saved");
        assert!(restored.get("error").is_none());
        assert_eq!(fs::read_to_string(legacy_path).unwrap(), old_bytes);
        #[cfg(not(windows))]
        {
            let old_profile = root.join("old-profile");
            let old_receipts = old_profile.join("knowledge-attachments");
            fs::create_dir_all(&old_receipts).unwrap();
            let flat = json!({"root":vault,"allowedDirectories":["课堂"],"enabled":true,"readonly":true});
            fs::write(old_profile.join("knowledge-library.json"), flat.to_string()).unwrap();
            let old_id = registry(&old_profile).unwrap().active.unwrap();
            let mut old_record = legacy;
            old_record["connection"] = flat;
            old_record["connection"]["id"] = old_id.into();
            old_record["connection"]["activationNonce"] = "legacy".into();
            old_record["connection"]["authorizationRevision"] = "legacy".into();
            fs::write(old_receipts.join(format!("{legacy_id}.{}.json", uuid::Uuid::new_v4())),
                old_record.to_string()).unwrap();
            assert_eq!(attachments::reconcile(&old_profile, &legacy_query).unwrap()["status"], "saved");
        }
        fs::write(vault.join("课堂/分组/讲义.pdf"), b"changed fixture").unwrap();
        let restored = attachments::reconcile(&app_data, &legacy_query).unwrap();
        assert_eq!(restored["status"], "partial");
        assert_eq!(restored["attachment"], "changed");
        config["activationNonce"] = "another-activation".into();
        fs::write(&path, config.to_string()).unwrap();
        assert!(attachments::reconcile(&app_data, &legacy_query).is_err());
        config["activationNonce"] = "initial".into();
        fs::write(&path, config.to_string()).unwrap();
        assert!(pending.prepare(&workspace, &app_data, &selected).is_err());
        selected["directory"] = "课堂外".into();
        assert!(pending.prepare(&workspace, &app_data, &selected).is_err());
        config["libraries"][0]["enabled"] = false.into();
        fs::write(&path,config.to_string()).unwrap();
        assert!(asset(&app_data,"classroom",scope,"课堂/示意.png").is_err());
        assert!(attachments::reconcile(&app_data, &query).is_err());
        assert!(reference_text(&app_data,&quote).is_err());
    }
}
