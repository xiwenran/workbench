use super::super::{child, feishu::ProjectAnchor, local::{dir_identity, open_child}, workspace_state};
use crate::{
    backend::rongjing::export_directory_is_current,
    conversations::is_thread_id,
    file_identity::{identify, Identity},
    workspace::{history::publishing_image_names, read_scoped_bytes, write_record_checked_with_limit},
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{ambient_authority, fs::{Dir, OpenOptions}};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io,
    path::Path,
};

const WORKSPACE: &str = ".zhifa/workspace.json";
const SOURCES: &str = ".zhifa/runtime/sources.json";
const NATIVE_SOURCES: &str = ".zhifa/runtime/sources-native.json";
const FORMAT: &str = "tuyan.zhifa.backup";
const MAX_BYTES: u64 = 95 * 1024 * 1024;
const MAX_FILES: usize = 15000;
type Files = BTreeMap<String, Vec<u8>>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind { Project, DesktopSnapshot, Migration }

pub(super) struct Backup {
    kind: Kind,
    project_id: String,
    files: Files,
    facts: Files,
    settings: Value,
    excluded: usize,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Source {
    source_id: String,
    label: String,
    relative_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    absolute_path: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FileKind { Workspace, Sources, Draft, Plan, SharedRuntime, Media, Private }

fn safe(name: &str) -> bool {
    name.len() <= 1000 && !name.contains(['\\', ':'])
        && name.split('/').all(|part| !part.is_empty()
            && !part.contains(char::is_control)
            && !part.ends_with(['.', ' '])
            && !matches!(part, "__proto__" | "constructor" | "prototype")
            && !windows_device(part))
}

fn windows_device(part: &str) -> bool {
    let first = part.split('.').next().unwrap_or_default().to_ascii_uppercase();
    matches!(first.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| first.strip_prefix(prefix)
            .is_some_and(|suffix| matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")))
}

fn visible(name: &str) -> bool {
    safe(name) && name.split('/').all(|part| !part.starts_with('.') && !part.eq_ignore_ascii_case("node_modules")
        && !part.to_ascii_lowercase().contains("credentials") && !part.to_ascii_lowercase().contains("secrets"))
}

fn media(name: &str, draft: bool) -> bool {
    let suffix = name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
    matches!(suffix.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif")
        || if draft { suffix == "svg" }
        else { matches!(suffix.as_str(), "mp4" | "mov" | "avi" | "mkv" | "pdf" | "pptx" | "docx") }
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn file_kind(name: &str) -> Option<FileKind> {
    if !safe(name) { return None; }
    match name {
        WORKSPACE => return Some(FileKind::Workspace),
        SOURCES | NATIVE_SOURCES => return Some(FileKind::Sources),
        _ => (),
    }
    let parts = name.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        [".zhifa", collection @ ("drafts" | "plans"), file]
            if file.strip_suffix(".json").is_some_and(is_thread_id) =>
                Some(if *collection == "drafts" { FileKind::Draft } else { FileKind::Plan }),
        [".zhifa", "runtime", file] => {
            let file = file.strip_suffix(".json").unwrap_or(file);
            if matches!(file, "account-mappings" | "import-recovery" | "writing-cache")
                || file.strip_prefix("job-").is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')))
                || file.strip_prefix("import-").is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_hexdigit())) {
                Some(FileKind::SharedRuntime)
            } else {
                Some(FileKind::Private)
            }
        }
        [".zhifa", ..] => Some(FileKind::Private),
        _ if visible(name) && (media(name, false) || media(name, true)) => Some(FileKind::Media),
        _ => None,
    }
}

fn fact_path(name: &str) -> bool {
    match name.split('/').collect::<Vec<_>>().as_slice() {
        ["ledger.json" | "history.json"] | ["publish-attempts", "mutation.lock"] => true,
        ["publish-attempts", key, "state.json"] => hex(key, 64),
        [name] => name.strip_prefix("approved-card-").and_then(|name| name.strip_suffix(".json")).is_some_and(|key| hex(key, 64)),
        _ => false,
    }
}

fn decode(
    map: &Value,
    project: bool,
    allow_private: bool,
    total: &mut u64,
    excluded: &mut usize,
) -> Result<Files, String> {
    let map = map.as_object().ok_or("备份缺少文件清单")?;
    if map.len() > MAX_FILES { return Err("备份文件数量过多".into()); }
    let mut result = Files::new();
    let mut aliases = HashSet::new();
    for (name, encoded) in map {
        if !aliases.insert(name.to_lowercase()) {
            return Err("备份中有名称大小写冲突的路径".into());
        }
        if project {
            match file_kind(name) {
                Some(FileKind::Private) if allow_private => {
                    *excluded += 1;
                    continue;
                }
                Some(FileKind::Private) | None => return Err("备份包含不支持的项目路径".into()),
                _ => (),
            }
        } else if !fact_path(name) {
            return Err("备份包含不支持的共享发布事实路径".into());
        }
        let encoded = encoded.as_str().ok_or("备份文件编码格式无效")?;
        if encoded.len() as u64 > MAX_BYTES * 4 / 3 + 4 {
            return Err("备份文件超过大小限制".into());
        }
        let bytes = STANDARD.decode(encoded).map_err(|_| "备份文件 Base64 解码失败")?;
        *total += bytes.len() as u64;
        if *total > MAX_BYTES { return Err("备份超过大小限制".into()); }
        result.insert(name.clone(), bytes);
    }
    Ok(result)
}

impl Backup {
    pub(super) fn parse(input: Value) -> Result<Self, String> {
        if input["format"] != FORMAT || input["version"] != 1 {
            return Err("不是有效的排期备份 v1 文件".into());
        }
        let project_id = input["projectId"].as_str().filter(|id| is_thread_id(id))
            .ok_or("备份缺少原发布工作区编号")?.to_owned();
        let kind = match (input.get("scope"), input.get("settings"), input.get("publishFacts")) {
            (Some(scope), None, None) if scope == "project" => Kind::Project,
            (None, Some(settings), Some(facts)) if settings.is_object() && facts.is_object() => Kind::Migration,
            (None, None, None) => Kind::DesktopSnapshot,
            _ => return Err("排期备份范围或全局数据格式无效".into()),
        };
        let mut total = 0;
        let mut excluded = 0;
        let files = decode(&input["projectFiles"], true, kind == Kind::DesktopSnapshot, &mut total, &mut excluded)?;
        let facts = if kind == Kind::Migration {
            if !files.contains_key(SOURCES) || !files.contains_key(WORKSPACE) {
                return Err("旧版迁移备份缺少素材登记或排期工作草稿".into());
            }
            decode(&input["publishFacts"], false, false, &mut total, &mut excluded)?
        } else { Files::new() };
        Ok(Self { kind, project_id, files, facts, settings: input["settings"].clone(), excluded })
    }
}

fn open_directory(root: &Dir, path: &str, create: bool) -> Result<Option<Dir>, String> {
    let mut directory = root.try_clone().map_err(|_| "备份根目录无法读取")?;
    for part in path.split('/').filter(|part| !part.is_empty()) {
        match open_child(&directory, part, create)? {
            Some(next) => directory = next,
            None => return Ok(None),
        }
    }
    Ok(Some(directory))
}

fn read(root: &Dir, name: &str, limit: u64) -> Result<Option<Vec<u8>>, String> {
    let (parent, file) = name.rsplit_once('/').unwrap_or(("", name));
    open_directory(root, parent, false)?
        .map(|dir| read_scoped_bytes(&dir, file, limit))
        .transpose()
        .map(Option::flatten)
        .map_err(|_| format!("备份路径无法安全读取：{name}"))
}

fn encode(files: &Files) -> BTreeMap<&str, String> {
    files.iter().map(|(name, data)| (name.as_str(), STANDARD.encode(data))).collect()
}

fn tree(root: &Dir, path: &str, filter: &mut impl FnMut(&str, bool) -> Result<bool, String>) -> Result<(), String> {
    let Some(directory) = open_directory(root, path, false)? else { return Ok(()) };
    for entry in directory.entries().map_err(|_| "无法读取备份文件清单")? {
        let entry = entry.map_err(|_| "无法读取备份文件条目")?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with('.') || name.eq_ignore_ascii_case("node_modules") { continue; }
        let name = format!("{path}/{name}");
        let ty = entry.file_type().map_err(|_| "无法确认备份文件类型")?;
        if ty.is_symlink() && visible(&name) {
            return Err(format!("素材目录含异常链接：{name}"));
        }
        if ty.is_dir() && filter(&name, true)? {
            tree(root, &name, filter)?;
        } else if ty.is_file() {
            filter(&name, false)?;
        }
    }
    Ok(())
}

fn source_list(data: Option<&Vec<u8>>, local: bool) -> Result<Vec<Source>, String> {
    let Some(data) = data else { return Ok(Vec::new()) };
    if data.len() > 4 * 1024 * 1024 { return Err("素材登记过大".into()); }
    let sources: Vec<Source> = serde_json::from_slice(data).map_err(|_| "素材登记格式无效")?;
    let mut ids = HashSet::new();
    for source in &sources {
        if !is_thread_id(&source.source_id) || !ids.insert(&source.source_id)
            || source.label.trim().is_empty() || source.label.contains(char::is_control)
            || match &source.absolute_path {
                Some(path) => !local || !source.relative_path.is_empty() || !Path::new(path).is_absolute(),
                None => !visible(&source.relative_path),
            }
        {
            return Err("素材登记归属不正确或含外部路径".into());
        }
    }
    Ok(sources)
}

fn lock(dir: &Dir, name: &str) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NONBLOCK);
    }
    let file = dir.open_with(name, &options).map_err(|_| "无法打开发布排期写入锁")?.into_std();
    if !file.metadata().is_ok_and(|info| info.is_file()) || !identify(&file).is_ok_and(|id| id.links == 1) {
        return Err("发布排期写入锁身份无效".into());
    }
    file.try_lock().map_err(|_| "正在执行发布排期或保存工作草稿，请稍候")?;
    Ok(file)
}

pub(super) struct Target<'a> {
    owner: &'a ProjectAnchor,
    project: &'a str,
    root: Dir,
    app_data: &'a Path,
    app: Dir,
    app_id: Identity,
    pub(super) identity: Identity,
}

struct Change {
    before: Option<Vec<u8>>,
    after: Vec<u8>,
}

pub(super) struct Report {
    pub(super) blockers: Vec<String>,
    pub(super) signature: Value,
    changes: BTreeMap<String, Change>,
}

impl Report {
    pub(super) fn view(&self, backup: &Backup, id: &str, expires_at: u64) -> Value {
        let (kind, label) = match backup.kind {
            Kind::Project => ("project", "项目排期备份"),
            Kind::DesktopSnapshot => ("desktopSnapshot", "旧版桌面排期快照"),
            Kind::Migration => ("migration", "旧版知发迁移备份"),
        };
        let mut warnings = vec![
            format!("{label}。只恢复当前项目中的排期工作草稿、计划和项目内素材。"),
            "同名项目文件含不同内容时须先处理冲突。已核对的共享发布事实和本机连接设置保持原样。".into(),
            "请先关闭发布主机，并退出其他工作台版本。".into(),
        ];
        if backup.excluded > 0 {
            warnings.push(format!("旧快照中有 {} 份账号授权、内部状态或历史副本，已排除在恢复范围之外。", backup.excluded));
        }
        json!({"previewId":id,"expiresAt":expires_at,"files":backup.files.len(),
            "media":backup.files.keys().filter(|name| file_kind(name) == Some(FileKind::Media)).count(),
            "facts":backup.facts.len(),"changes":self.changes.len(),"warnings":warnings,
            "blockers":self.blockers,"backupKind":kind})
    }
}

impl<'a> Target<'a> {
    pub(super) fn open(owner: &'a ProjectAnchor, app_data: &'a Path, project: &'a str) -> Result<Self, String> {
        let root = owner.open_directory()?;
        let identity = dir_identity(&root)?;
        let app = Dir::open_ambient_dir(app_data, ambient_authority()).map_err(|_| "本机发布数据目录无法读取")?;
        let app_id = dir_identity(&app)?;
        let target = Self { owner, project, root, app_data, app, app_id, identity };
        target.current()?;
        Ok(target)
    }

    pub(super) fn current(&self) -> Result<(), String> {
        if !export_directory_is_current(self.owner.path(), &self.identity)
            || !export_directory_is_current(self.app_data, &self.app_id)
        {
            return Err("备份目标目录身份已变化，请重新预览".into());
        }
        Ok(())
    }

    pub(super) fn worker_lock(&self) -> Result<File, String> {
        lock(&self.app, ".publishing-schedule-worker.lock")
    }

    pub(super) fn workspace_lock(&self) -> Result<File, String> {
        let planning = open_child(&self.root, ".zhifa", true)?.ok_or("发布草稿目录无法建立")?;
        let locked = lock(&planning, "workspace-write.lock")?;
        if child(&planning, ".workspace-save-pending")?.is_some() {
            return Err("排期草稿有尚未核对的保存操作，请先恢复原草稿".into());
        }
        Ok(locked)
    }

    pub(super) fn export(&self) -> Result<Value, String> {
        let mut files = Files::new();
        let mut total = 0;
        let mut add = |name: &str, bytes: Vec<u8>| -> Result<(), String> {
            if !files.contains_key(name) {
                total += bytes.len() as u64;
                if total > MAX_BYTES || files.len() >= MAX_FILES {
                    return Err("备份超过大小限制，请拆分素材目录后重试".into());
                }
                files.insert(name.into(), bytes);
            }
            Ok(())
        };
        if let Some(planning) = child(&self.root, ".zhifa")? {
            if child(&planning, ".workspace-save-pending")?.is_some() {
                return Err("排期草稿有尚未核对的保存操作，请先恢复原草稿".into());
            }
        }
        if let Some(bytes) = read(&self.root, WORKSPACE, MAX_BYTES)? { add(WORKSPACE, bytes)?; }
        for registry in [SOURCES, NATIVE_SOURCES] {
            let input = read(&self.root, registry, 4 * 1024 * 1024)?;
            let sources = source_list(input.as_ref(), true)?.into_iter()
                .filter(|source| source.absolute_path.is_none()).collect::<Vec<_>>();
            if input.is_some() {
                add(registry, serde_json::to_vec(&sources).map_err(|_| "素材登记无法编码")?)?;
            }
            for source in sources {
                if open_directory(&self.root, &source.relative_path, false)?.is_none() {
                    return Err("项目内登记的素材目录已不存在，请核对后重试".into());
                }
                tree(&self.root, &source.relative_path, &mut |name, directory| {
                    if directory { return Ok(visible(name)); }
                    if visible(name) && media(name, false) {
                        add(name, read(&self.root, name, MAX_BYTES)?.ok_or("备份素材已变化")?)?;
                    }
                    Ok(false)
                })?;
            }
        }
        for collection in ["drafts", "plans"] {
            tree(&self.root, &format!(".zhifa/{collection}"), &mut |name, directory| {
                if directory || !matches!(file_kind(name), Some(FileKind::Draft | FileKind::Plan)) { return Ok(false); }
                let bytes = read(&self.root, name, MAX_BYTES)?.ok_or("备份草稿或计划已变化")?;
                if collection == "drafts" {
                    let mut draft = parse_json(&bytes)?;
                    for image in draft["images"].as_array_mut().ok_or("草稿图像清单格式无效")? {
                        let path = draft_asset(self.owner.path(), &image["path"])?;
                        let content = read(&self.root, &path, MAX_BYTES)?.ok_or("草稿引用的图片缺失")?;
                        add(&path, content)?;
                        image["path"] = json!(path);
                    }
                    add(name, json_bytes(&draft)?)?;
                } else { add(name, bytes)?; }
                Ok(false)
            })?;
        }
        self.current()?;
        let document = json!({"format":FORMAT,"version":1,"scope":"project","projectId":self.project,
            "exportedAt":time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default(),
            "fileCount":files.len(),"projectFiles":encode(&files)});
        if serde_json::to_vec(&document).map_err(|_| "备份文件无法编码")?.len() > super::MAX_DOCUMENT_BYTES {
            return Err("备份文件超过 128 MB".into());
        }
        Ok(document)
    }
}

fn parse_json(bytes: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(bytes).map_err(|_| "备份记录的 JSON 格式无效".into())
}

fn json_bytes(value: &Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec(value).map_err(|_| "备份记录无法编码".into())
}

fn draft_asset(root: &Path, raw: &Value) -> Result<String, String> {
    let path = Path::new(raw.as_str().ok_or("草稿图片路径格式无效")?);
    let relative = if path.is_absolute() {
        path.strip_prefix(root).map_err(|_| "旧快照图片位于另一原工作区，无法确认归属")?
    } else { path };
    let path = relative.to_str().ok_or("草稿图片文件名无效")?.replace('\\', "/");
    if !visible(&path) || !media(&path, true) {
        return Err("草稿图片路径越出项目或格式不受支持".into());
    }
    Ok(path)
}

fn fingerprint(bytes: Option<&[u8]>) -> Value {
    bytes.map_or(Value::Null, |bytes| json!(format!("{:x}", Sha256::digest(bytes))))
}

#[test]
fn restored_draft_uses_the_same_ordered_images_as_the_live_project() {
    let temporary = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temporary.path()).unwrap();
    let dir = Dir::open_ambient_dir(&root, ambient_authority()).unwrap();
    let image = Path::new("visuals/fixture-1760000000000-0.png");
    let artifact = "visual:fixture::1760000000000";
    let preview = publishing_image_names(&dir, artifact, &[image]).unwrap();
    assert_eq!(preview, vec![image]);
    assert!(!visible("text-tools/tool/credentials.png"));
    assert!(publishing_image_names(&dir, "text-tool::tool::credentials.png",
        &[Path::new("text-tools/tool/credentials.png")]).is_err());
    std::fs::create_dir(root.join("visuals")).unwrap();
    std::fs::write(root.join(image), b"fixture").unwrap();
    assert_eq!(crate::workspace::history::publishing_images(&dir, artifact).unwrap(), preview);
}

fn rel_text(path: &Path) -> Option<String> {
    path.to_str().map(|path| path.replace('\\', "/"))
}

fn file_id(name: &str) -> &str {
    name.rsplit('/').next().and_then(|name| name.strip_suffix(".json")).unwrap_or_default()
}

fn expected_record(record: &Value, name: &str, owner: &str) -> bool {
    record["schemaVersion"] == 1 && record["id"] == file_id(name)
        && record["projectId"] == owner && record["createdAt"].is_string()
}

fn overlay_defaults(defaults: &mut Value, saved: &Value) {
    if let (Some(target), Some(saved)) = (defaults.as_object_mut(), saved.as_object()) {
        for (key, value) in target {
            if let Some(saved) = saved.get(key) { overlay_defaults(value, saved); }
        }
    } else if defaults.is_null() && saved.is_object() {
        let normalized = json!({"id":saved["id"],"text":saved["text"]});
        if normalized["id"].is_string() && normalized["text"].is_string() { *defaults = normalized; }
    } else if (defaults.is_string() && saved.is_string()) || (defaults.is_boolean() && saved.is_boolean()) {
        *defaults = saved.clone();
    }
}

impl Target<'_> {
    fn sources(&self, backup: &Backup, report: &mut Report) -> Result<(HashSet<String>, HashSet<String>), String> {
        let mut registrations = BTreeMap::new();
        let mut to_save = BTreeMap::new();
        let mut incoming_paths = HashSet::new();
        for registry in [SOURCES, NATIVE_SOURCES] {
            let before = read(&self.root, registry, 4 * 1024 * 1024)?;
            let sources = source_list(before.as_ref(), true)?;
            for source in &sources {
                if registrations.insert(source.source_id.clone(), source.clone()).is_some() {
                    return Err("本机素材登记编号重复，请核对后重试".into());
                }
            }
            report.signature[registry] = fingerprint(before.as_deref());
            to_save.insert(registry, (before, sources));
        }
        for registry in [SOURCES, NATIVE_SOURCES] {
            let (before, sources) = to_save.get_mut(registry).ok_or("无法核对素材登记")?;
            let original_len = sources.len();
            for source in source_list(backup.files.get(registry), false)? {
                incoming_paths.insert(source.relative_path.clone());
                if let Some(local) = registrations.get(&source.source_id) {
                    if local != &source {
                        report.blockers.push(format!("素材登记编号 {} 已被另一来源使用。", source.source_id));
                    }
                } else {
                    registrations.insert(source.source_id.clone(), source.clone());
                    sources.push(source);
                }
            }
            if original_len != sources.len() {
                let after = serde_json::to_vec(&sources).map_err(|_| "素材登记无法编码")?;
                if after.len() > 4 * 1024 * 1024 { return Err("合并后的素材登记过大".into()); }
                report.changes.insert(registry.into(), Change { before: before.take(), after });
            }
        }
        Ok((registrations.into_keys().collect(), incoming_paths))
    }

    fn compare_shared(&self, backup: &Backup, report: &mut Report) -> Result<(), String> {
        if backup.kind != Kind::Migration { return Ok(()); }
        let observed = read(&self.app, "state/settings.json", 4 * 1024 * 1024)?
            .as_deref().map(parse_json).transpose()?.unwrap_or(Value::Null);
        let mut local = json!({
            "yixiaoer":{"teamId":"","clientId":""},
            "feishu":{"appId":"","tableId":"","wikiUrl":"","tables":{"xiaohongshu":{"tableId":""},"douyin":{"tableId":""}}},
            "aiWriting":{"enabled":false,"provider":"openai","apiBaseUrl":"","model":""},
            "defaultMusic":null
        });
        let saved = &observed["integrations"]["zhifa"];
        overlay_defaults(&mut local, saved);
        local["schedule"] = json!(crate::workspace::PublishingSchedule::from_stored(&saved["schedule"])?);
        report.signature["legacySettings"] = fingerprint(Some(&json_bytes(&local)?));
        let mut mismatches = Vec::new();
        for (key, label) in [
            ("feishu", "飞书连接"), ("yixiaoer", "蚁小二连接"), ("aiWriting", "写作偏好"),
            ("defaultMusic", "配乐偏好"), ("schedule", "发布主机与时段"),
        ] {
            if local[key] != backup.settings[key] { mismatches.push(label); }
        }
        if backup.settings.as_object().is_some_and(|settings| settings.keys().any(|key| local.get(key).is_none())) {
            mismatches.push("未识别的全局设置");
        }
        if !mismatches.is_empty() {
            report.blockers.push(format!("旧备份中的{}与本机不同，需要核对后另行迁移。", mismatches.join("、")));
        }

        let mut differences = BTreeMap::<&str, (usize, usize)>::new();
        for (name, incoming) in &backup.facts {
            let frozen = name == "publish-attempts/mutation.lock";
            let local = read(&self.app, &format!("zhifa/publish-facts/{name}"), MAX_BYTES)?;
            report.signature[format!("facts:{name}")] = fingerprint(local.as_deref());
            let equal = if frozen {
                if incoming.len() > 65_536 { return Err("共享发布冻结记录过大".into()); }
                local.as_deref() == Some(incoming)
            } else {
                let incoming = parse_json(incoming)?;
                if !incoming.is_object() { return Err("共享发布记录格式无效".into()); }
                local.as_deref().map(parse_json).transpose()?.as_ref() == Some(&incoming)
            };
            let group = if name == "ledger.json" { "发布账本" } else if name == "history.json" { "发布历史" }
                else if frozen { "发布冻结记录" } else if name.starts_with("approved-card-") { "商品卡确认" } else { "发布尝试" };
            if !equal {
                let counts = differences.entry(group).or_default();
                if local.is_none() { counts.0 += 1; } else { counts.1 += 1; }
            }
        }
        for (label, (missing, different)) in differences {
            report.blockers.push(format!("共享{label}有 {missing} 份本机缺失、{different} 份内容不同，需要核对后另行迁移。"));
        }
        Ok(())
    }

    fn draft_assets(&self, backup: &Backup, name: &str, value: &mut Value, report: &mut Report) -> Result<Vec<String>, String> {
        let artifact = value["artifactId"].as_str().filter(|id| !id.is_empty()).ok_or("备份草稿缺少原作品")?.to_owned();
        let images = value["images"].as_array().filter(|images| !images.is_empty() && images.len() <= 100).ok_or("草稿图片清单格式无效")?;
        let valid = value["coverIndex"].as_u64().is_some_and(|index| index < images.len() as u64)
            && value["title"].is_string() && value["body"].is_string();
        if !valid { return Err("草稿封面或文字格式无效".into()); }
        let incoming = backup.files.keys()
            .filter(|path| file_kind(path) == Some(FileKind::Media))
            .map(Path::new).collect::<Vec<_>>();
        let paths = publishing_image_names(&self.root, &artifact, &incoming).unwrap_or_default();
        let mut indexes = HashSet::new();
        let mut referenced = Vec::new();
        for image in value["images"].as_array_mut().ok_or("草稿图片清单格式无效")? {
            let path = draft_asset(self.owner.path(), &image["path"])?;
            let index = image["imageIndex"].as_u64().and_then(|index| usize::try_from(index).ok());
            let file_name = path.rsplit('/').next();
            if image["artifactId"] != artifact || !index.is_some_and(|index| indexes.insert(index)) || image["name"].as_str() != file_name {
                return Err("草稿图片归属、名称或排序格式无效".into());
            }
            let local = read(&self.root, &path, MAX_BYTES)?;
            report.signature[&path] = fingerprint(local.as_deref());
            let content = backup.files.get(&path).or(local.as_ref());
            let declared = image["sha256"].as_str();
            if declared.is_some_and(|digest| !hex(digest, 64) || content.is_none_or(|bytes| format!("{:x}", Sha256::digest(bytes)) != digest)) {
                return Err("草稿图片摘要和备份内容不一致".into());
            }
            let belongs = index.and_then(|index| paths.get(index)).and_then(|path| rel_text(path)).as_deref() == Some(&path);
            if !belongs || content.is_none() {
                report.blockers.push(format!("草稿 {} 的原作品或图片顺序在当前项目中无法核对。", file_id(name)));
            }
            image["path"] = json!(self.owner.path().join(&path));
            referenced.push(path);
        }
        Ok(referenced)
    }

    pub(super) fn inspect(&self, backup: &Backup) -> Result<Report, String> {
        let mut report = Report { blockers: Vec::new(), signature: json!({}), changes: BTreeMap::new() };
        self.compare_shared(backup, &mut report)?;
        let (sources, source_paths) = self.sources(backup, &mut report)?;
        let mut draft_media = HashSet::new();
        let mut records = Files::new();
        for (name, bytes) in &backup.files {
            let kind = file_kind(name).ok_or("项目备份路径无效")?;
            if !matches!(kind, FileKind::Draft | FileKind::Plan) { continue; }
            let mut value = parse_json(bytes)?;
            if !expected_record(&value, name, &backup.project_id) {
                return Err("备份草稿或计划的归属、版本或编号无效".into());
            }
            if kind == FileKind::Draft {
                if backup.kind == Kind::DesktopSnapshot && backup.project_id != self.project
                    && value["images"].as_array().is_some_and(|images| images.iter().any(|image| image["path"].as_str().is_some_and(|path| Path::new(path).is_absolute()))) {
                    report.blockers.push(format!("旧桌面快照中草稿 {} 使用原项目绝对路径，需要在原项目恢复。", file_id(name)));
                    continue;
                }
                draft_media.extend(self.draft_assets(backup, name, &mut value, &mut report)?);
            } else {
                self.validate_plan(backup, &value, &mut report)?;
            }
            value["projectId"] = json!(self.project);
            records.insert(name.clone(), json_bytes(&value)?);
        }

        for (name, bytes) in &backup.files {
            let kind = file_kind(name).ok_or("项目备份路径无效")?;
            if kind == FileKind::Sources { continue; }
            let limit = if kind == FileKind::Workspace { 4 * 1024 * 1024 } else { MAX_BYTES };
            let before = read(&self.root, name, limit)?;
            report.signature[name] = fingerprint(before.as_deref());
            let after = match kind {
                FileKind::Media => {
                    if !draft_media.contains(name) && !(media(name, false) && source_paths.iter().any(|path| {
                        name.strip_prefix(path).is_some_and(|rest| rest.starts_with('/'))
                    })) {
                        return Err("备份素材未关联到已登记的项目内来源或草稿".into());
                    }
                    Some(bytes.clone())
                }
                FileKind::Draft | FileKind::Plan => records.remove(name),
                FileKind::Workspace => self.workspace_change(before.as_deref(), bytes, &sources, &mut report)?,
                FileKind::SharedRuntime => {
                    let incoming = parse_json(bytes)?;
                    let same = before.as_deref().map(parse_json).transpose()?.as_ref() == Some(&incoming);
                    if !same {
                        let label = name.rsplit('/').next().unwrap_or_default();
                        report.blockers.push(format!("旧运行记录 {label} 与本机不同或缺失，请先核对其账号、建档或缓存归属。"));
                    }
                    None
                }
                _ => return Err("备份文件类别无效".into()),
            };
            let Some(after) = after else { continue; };
            if let Some(existing) = &before {
                let equal = *existing == after || matches!(kind, FileKind::Draft | FileKind::Plan)
                    && parse_json(existing)? == parse_json(&after)?;
                if equal { continue; }
                if kind != FileKind::Workspace {
                    report.blockers.push(format!("项目中已有同名文件，内容不同：{name}"));
                    continue;
                }
            }
            report.changes.insert(name.clone(), Change { before, after });
        }
        report.blockers.sort();
        report.blockers.dedup();
        self.current()?;
        Ok(report)
    }

    fn validate_plan(&self, backup: &Backup, plan: &Value, report: &mut Report) -> Result<(), String> {
        let declared = plan["sourceDrafts"].as_array().ok_or("旧计划缺少关联草稿")?;
        let entries = plan["entries"].as_array().filter(|entries| (1..=500).contains(&entries.len())).ok_or("备份计划排期条目不正确")?;
        let ids = declared.iter().map(|id| id.as_str().filter(|id| is_thread_id(id)).ok_or("备份计划关联草稿编号无效")).collect::<Result<HashSet<_>, _>>()?;
        let mut actual = HashSet::new();
        for entry in entries {
            let id = entry["draftId"].as_str().filter(|id| ids.contains(id)).ok_or("备份计划条目与关联草稿不一致")?;
            actual.insert(id);
            if !matches!(entry["account"]["platform"].as_str(), Some("xiaohongshu" | "douyin"))
                || !entry["account"]["label"].as_str().is_some_and(|name| !name.trim().is_empty())
                || !entry["account"]["storeGroup"].as_str().is_some_and(|name| !name.trim().is_empty())
                || !entry["scheduledAt"].is_string()
            {
                return Err("备份计划的账号、分组或时间不正确".into());
            }
        }
        if plan["status"] != "local" || ids != actual || declared.len() != ids.len() {
            return Err("备份计划状态或关联草稿清单无效".into());
        }
        for id in ids {
            let name = format!(".zhifa/drafts/{id}.json");
            if !backup.files.contains_key(&name) {
                let local = read(&self.root, &name, MAX_BYTES)?;
                report.signature[&name] = fingerprint(local.as_deref());
                let local = local.as_deref().map(parse_json).transpose()?;
                if !local.as_ref().is_some_and(|value| expected_record(value, &name, self.project)) {
                    report.blockers.push(format!("计划关联的草稿 {id} 无法在备份或当前项目中核对。"));
                }
            }
        }
        Ok(())
    }

    fn workspace_change(&self, before: Option<&[u8]>, after: &[u8], sources: &HashSet<String>, report: &mut Report) -> Result<Option<Vec<u8>>, String> {
        let incoming = parse_json(after)?;
        let parse_revision = |state: &Value| state["revision"].as_u64().filter(|rev| *rev <= 9_007_199_254_740_991).ok_or("工作草稿版本无效");
        let incoming_rev = parse_revision(&incoming)?;
        let state = incoming.get("state").ok_or("备份缺少工作草稿状态")?;
        if state.is_null() { return Ok(None); }
        workspace_state::validate(state, Some(sources))?;
        let previous = before.map(parse_json).transpose()?;
        let mut revision = incoming_rev;
        if let Some(previous) = previous {
            if previous["state"] == *state { return Ok(None); }
            if !previous["state"].is_null() {
                report.blockers.push("当前项目已有不同的排期工作草稿，请先保留和核对当前版本。".into());
                return Ok(None);
            }
            revision = revision.max(parse_revision(&previous)?);
        }
        let revision = revision.checked_add(1).filter(|rev| *rev <= 9_007_199_254_740_991).ok_or("工作草稿已达到版本上限")?;
        Ok(Some(json_bytes(&json!({"revision":revision,"state":state}))?))
    }

    pub(super) fn apply(&self, report: Report, current: impl Fn() -> Result<(), String>) -> Result<Value, String> {
        let count = report.changes.len();
        if count == 0 {
            return Ok(json!({"ok":true,"restored":true,"restoredFiles":0,"requiresAuthorization":false}));
        }
        let recovery = format!(".zhifa/restore-backups/{}.json", uuid::Uuid::new_v4());
        let recovery_path = self.owner.path().join(&recovery);
        let originals = report.changes.iter().map(|(name, change)| (name, change.before.as_deref().map(|data| STANDARD.encode(data)))).collect::<BTreeMap<_, _>>();
        let backup = json_bytes(&json!({"format":"tuyan.zhifa.project-recovery","version":1,"projectId":self.project,"originals":originals}))?;
        self.write(&recovery, &backup, None, &current)?;
        // Write independent files before the registries and workspace that refer to them.
        for (name, change) in report.changes.iter().filter(|(name, _)| !matches!(name.as_str(), WORKSPACE | SOURCES | NATIVE_SOURCES))
            .chain([SOURCES, NATIVE_SOURCES, WORKSPACE].into_iter().filter_map(|name| report.changes.get_key_value(name)))
        {
            if let Err(message) = self.write(name, &change.after, change.before.as_deref(), &current) {
                return Err(format!("部分项目文件可能已恢复。请核对后重新预览。{message}。恢复副本：{}", recovery_path.display()));
            }
        }
        Ok(json!({"ok":true,"restored":true,"restoredFiles":count,"recoveryPath":recovery_path,"requiresAuthorization":false}))
    }

    fn write(&self, name: &str, data: &[u8], before: Option<&[u8]>, current: &impl Fn() -> Result<(), String>) -> Result<(), String> {
        current()?;
        let (parent, file) = name.rsplit_once('/').unwrap_or(("", name));
        let directory = open_directory(&self.root, parent, true)?.ok_or("备份恢复目录无法建立")?;
        let identity = dir_identity(&directory)?;
        write_record_checked_with_limit(&directory, file, data, before, MAX_BYTES, || {
            current().map_err(io::Error::other)?;
            let live = open_directory(&self.root, parent, false).map_err(io::Error::other)?;
            if !live.as_ref().is_some_and(|dir| dir_identity(dir).is_ok_and(|id| id == identity)) {
                return Err(io::Error::other("原文件目录身份已变化"));
            }
            Ok(())
        }).map_err(|error| format!("写入 {name} 失败：{error}"))
    }
}
