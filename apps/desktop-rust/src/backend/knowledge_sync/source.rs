use crate::{
    backend::knowledge_save::current,
    file_identity::{identify, matches_directory, open_read_only, Identity},
    workspace::{knowledge::ingest::digest, read_scoped_bytes, write_record_checked},
};
use cap_fs_ext::{DirExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

const SOURCE_CONFIG: &str = "knowledge-sync-source.json";
const LEGACY_CONFIG: &str = "connection.json";
const MAPPING: &str = "docs/obsidian-sync-map.yml";
const RULE_FILES: [&str; 2] = ["config/AGENTS.md", "config/CLAUDE.md"];
const LIMIT: u64 = 1024 * 1024;

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Connection {
    root: PathBuf,
    identity: Identity,
    revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Route {
    pub(super) article: String,
    pub(super) zone: String,
    pub(super) source_file: String,
    pub(super) section: String,
    pub(super) route_id: String,
}

pub(super) struct Source {
    connection: Connection,
    dir: Dir,
}

pub(super) struct Snapshot {
    identity: Identity,
    parent: (u64, u64),
    pub(super) sha256: String,
    pub(super) content: String,
}

pub(super) struct MapSnapshot {
    pub(super) content: String,
    pub(super) fingerprint: String,
    pub(super) legacy_fingerprint: Option<String>,
}

pub(super) fn checked_dir(path: &Path) -> Result<(Dir, Identity), String> {
    if dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return Err("规则维护目录已变化或包含链接".into());
    }
    let handle = open_read_only(path).map_err(|_| "规则维护目录不可读取")?;
    let metadata = handle.metadata().map_err(|_| "规则维护目录不可核对")?;
    if !metadata.is_dir() {
        return Err("规则维护位置需要是普通目录".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("规则维护目录包含重解析点".into());
        }
    }
    let identity = identify(&handle).map_err(|_| "规则维护目录身份不可核对")?;
    Ok((Dir::from_std_file(handle), identity))
}

fn component_safe(part: &str) -> bool {
    let lower = part.to_ascii_lowercase();
    !part.is_empty()
        && !part.starts_with('.')
        && !part
            .chars()
            .any(|ch| ch.is_control() || "\\:<>\"|?*".contains(ch))
        && !lower.contains("credentials")
        && !lower.contains("secrets")
        && !lower.ends_with(".key")
        && !lower.ends_with(".pem")
}

fn validate_root(root: &Path) -> Result<(), String> {
    if !root.is_absolute() || root.parent().is_none() || root.components().any(|entry| {
        matches!(entry, std::path::Component::Normal(part) if !part.to_str().is_some_and(component_safe))
    }) {
        return Err("请选择真实的规则维护项目目录".into());
    }
    Ok(())
}

pub(in crate::backend) fn connect(app: &Path, root: PathBuf) -> Result<Value, String> {
    validate_root(&root)?;
    let (dir, identity) = checked_dir(&root)?;
    let source = Source {
        connection: Connection {
            root,
            identity,
            revision: uuid::Uuid::new_v4().to_string(),
        },
        dir,
    };
    for relative in RULE_FILES.into_iter().chain([MAPPING]) {
        source.read(relative)?;
    }
    let (directory, app_identity) = checked_dir(app)?;
    let previous = read_scoped_bytes(&directory, SOURCE_CONFIG, 16 * 1024)
        .map_err(|_| "规则维护来源配置不可读取")?;
    let value = serde_json::to_vec(&source.connection).map_err(|_| "规则维护来源无法记录")?;
    write_record_checked(
        &directory,
        SOURCE_CONFIG,
        &value,
        previous.as_deref(),
        || {
            if matches_directory(app, &app_identity) && source.still_open() {
                Ok(())
            } else {
                Err(io::Error::other("规则维护目录或应用数据目录已变化"))
            }
        },
    )
    .map_err(|_| "规则维护来源未能保存")?;
    Ok(json!({"root":source.connection.root}))
}

impl Source {
    pub(super) fn load(app: &Path) -> Result<Option<Self>, String> {
        let (directory, app_identity) = checked_dir(app)?;
        let record = read_scoped_bytes(&directory, SOURCE_CONFIG, 16 * 1024)
            .map_err(|_| "规则维护来源配置不可读取")?;
        if !matches_directory(app, &app_identity) {
            return Err("应用数据目录已变化".into());
        }
        let Some(record) = record else {
            return Self::load_legacy(app, &app_identity);
        };
        let connection: Connection =
            serde_json::from_slice(&record).map_err(|_| "规则维护来源配置无效")?;
        validate_root(&connection.root)?;
        let (dir, identity) = checked_dir(&connection.root)?;
        if connection.identity.device != identity.device
            || connection.identity.inode != identity.inode
        {
            return Err("规则维护项目目录已替换，请重新连接".into());
        }
        Ok(Some(Self { connection, dir }))
    }

    fn load_legacy(app: &Path, app_identity: &Identity) -> Result<Option<Self>, String> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct LegacyConnection {
            root: PathBuf,
        }

        let legacy_dir = app.join("echo-maintenance");
        match fs::symlink_metadata(&legacy_dir) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("旧规则维护来源登记目录不可读取".into()),
            Ok(_) => {}
        }
        let (directory, directory_identity) = checked_dir(&legacy_dir)?;
        let config = legacy_dir.join(LEGACY_CONFIG);
        let opened = match open_read_only(&config) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("旧规则维护来源登记不可读取".into()),
            Ok(file) => file,
        };
        let identity = identify(&opened).map_err(|_| "旧规则维护来源登记不可核对")?;
        let bytes = read_scoped_bytes(&directory, LEGACY_CONFIG, 16 * 1024)
            .map_err(|_| "旧规则维护来源登记不可读取")?
            .ok_or("旧规则维护来源登记已变化")?;
        let live = open_read_only(&config)
            .and_then(|file| identify(&file))
            .map_err(|_| "旧规则维护来源登记已变化")?;
        if identity != live
            || !matches_directory(app, app_identity)
            || !matches_directory(&legacy_dir, &directory_identity)
        {
            return Err("旧规则维护来源登记已变化".into());
        }
        let Some(record): Option<LegacyConnection> =
            serde_json::from_slice(&bytes).map_err(|_| "旧规则维护来源登记格式无效")?
        else {
            return Ok(None);
        };
        validate_root(&record.root)?;
        let (dir, root_identity) = checked_dir(&record.root)?;
        let revision =
            digest(json!(["legacy", directory_identity, identity, digest(&bytes)]).to_string());
        let source = Self {
            connection: Connection {
                root: record.root,
                identity: root_identity,
                revision,
            },
            dir,
        };
        for relative in RULE_FILES.into_iter().chain([MAPPING]) {
            source.read(relative)?;
        }
        Ok(Some(source))
    }

    fn still_open(&self) -> bool {
        matches_directory(&self.connection.root, &self.connection.identity)
    }

    fn read(&self, relative: &str) -> Result<Snapshot, String> {
        let failed = || "规则来源或映射不是可核对的 UTF-8 普通文件".to_owned();
        let (folder, name) = relative.split_once('/').ok_or_else(failed)?;
        let parent = self.dir.open_dir_nofollow(folder).map_err(|_| failed())?;
        let mut options = OpenOptions::new();
        options.read(true).follow(cap_fs_ext::FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let handle = parent
            .open_with(name, &options)
            .map_err(|_| failed())?
            .into_std();
        let identity = identify(&handle).map_err(|_| failed())?;
        let before = handle.metadata().map_err(|_| failed())?;
        if !before.is_file() || identity.links != 1 || before.len() > LIMIT {
            return Err(failed());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if before.file_attributes() & 0x400 != 0 {
                return Err(failed());
            }
        }
        use io::Read;
        let mut bytes = Vec::new();
        (&handle)
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| failed())?;
        let after = handle.metadata().map_err(|_| failed())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if (before.ctime(), before.ctime_nsec()) != (after.ctime(), after.ctime_nsec()) {
                return Err("规则来源或映射在读取期间变化".into());
            }
        }
        let absolute = self.connection.root.join(relative);
        let parent_identity = identify(&parent.into_std_file()).map_err(|_| failed())?;
        let live = open_read_only(&absolute)
            .and_then(|file| identify(&file))
            .map_err(|_| failed())?;
        if !self.still_open()
            || !matches_directory(&self.connection.root.join(folder), &parent_identity)
            || live != identity
            || bytes.len() as u64 != before.len()
            || before.len() != after.len()
            || before
                .modified()
                .ok()
                .zip(after.modified().ok())
                .is_none_or(|(a, b)| a != b)
        {
            return Err("规则来源或映射在读取期间变化".into());
        }
        let sha256 = digest(&bytes);
        let content = String::from_utf8(bytes).map_err(|_| failed())?;
        Ok(Snapshot {
            identity,
            parent: (parent_identity.device, parent_identity.inode),
            sha256,
            content,
        })
    }

    pub(super) fn map(&self) -> Result<MapSnapshot, String> {
        let map = self.read(MAPPING)?;
        let fingerprint = digest(
            json!([
                self.connection.root,
                self.connection.identity,
                self.connection.revision,
                map.identity,
                map.parent,
                map.sha256
            ])
            .to_string(),
        );
        // Match the serialized field order of Electron's saved source fingerprint.
        let legacy_fingerprint = if [map.identity.device, map.identity.inode]
            .into_iter()
            .all(|value| value < (1u64 << 53))
        {
            let mut legacy = format!(
                r#"{{"root":{},"sha256":{},"dev":{},"ino":{}"#,
                json!(self.connection.root),
                json!(map.sha256),
                map.identity.device,
                map.identity.inode
            );
            if cfg!(windows) {
                legacy.push_str(&format!(
                    r#","win32":{}"#,
                    json!([
                        map.identity.device.to_string(),
                        map.identity.inode.to_string()
                    ])
                ));
            }
            legacy.push('}');
            Some(digest(legacy))
        } else {
            None
        };
        Ok(MapSnapshot {
            content: map.content,
            fingerprint,
            legacy_fingerprint,
        })
    }

    pub(super) fn rule(&self, route: &Route) -> Result<(String, String, String), String> {
        if !RULE_FILES.contains(&route.source_file.as_str()) {
            return Err("规则来源超出固定文件范围".into());
        }
        let snapshot = self.read(&route.source_file)?;
        let text = snapshot
            .content
            .strip_prefix('\u{feff}')
            .unwrap_or(&snapshot.content);
        fn heading_title(line: &str) -> &str {
            let line = line.trim();
            let level = line.bytes().take_while(|byte| *byte == b'#').count();
            if (1..=6).contains(&level) && line[level..].starts_with(char::is_whitespace) {
                line[level..].trim_start()
            } else {
                line
            }
        }
        let mut matches = current::anchors(text)
            .into_iter()
            .filter(|line| heading_title(line) == heading_title(&route.section));
        let heading = matches.next().ok_or("规则来源章节缺失或无法精确定位")?;
        if matches.next().is_some() {
            return Err("规则来源章节重复".into());
        }
        let index = heading.as_ptr() as usize - text.as_ptr() as usize;
        let level = heading.bytes().take_while(|byte| *byte == b'#').count();
        let next = text[index..].split_inclusive('\n').skip(1).find(|line| {
            let count = line.bytes().take_while(|byte| *byte == b'#').count();
            count > 0 && count <= level && line[count..].starts_with(char::is_whitespace)
        });
        let end = next.map_or(text.len(), |line| {
            line.as_ptr() as usize - text.as_ptr() as usize
        });
        let stamp = digest(
            json!([
                self.connection.identity,
                snapshot.identity,
                snapshot.parent,
                snapshot.sha256
            ])
            .to_string(),
        );
        Ok((text[index..end].into(), snapshot.sha256, stamp))
    }
}

fn zones(list: &Value, allow_empty: bool) -> Result<Vec<&str>, String> {
    let invalid = || "映射的同步区列表无效".to_owned();
    list.as_array()
        .filter(|list| (allow_empty || !list.is_empty()) && list.len() <= 128)
        .ok_or_else(invalid)?
        .iter()
        .map(|zone| {
            zone.as_str()
                .filter(|zone| {
                    !zone.trim().is_empty()
                        && zone.chars().count() <= 200
                        && !zone
                            .chars()
                            .any(|ch| ch.is_control() || "<>\"".contains(ch))
                })
                .ok_or_else(invalid)
        })
        .collect()
}

pub(super) fn parse(python: &Path, map: &str, vault: &Path) -> Result<Vec<Route>, String> {
    let case = tempfile::tempdir().map_err(|_| "同步映射隔离目录不可用")?;
    fs::write(case.path().join("map.yml"), map).map_err(|_| "同步映射隔离副本无法准备")?;
    let value = current::run_adapter(python, case.path(), include_str!("map_adapter.py"))
        .map_err(|_| "同步映射无法解析，请检查 YAML 结构和内置记录流程")?;
    let invalid = || "同步映射超出允许页面、同步区或来源范围".to_owned();
    let vault = vault.to_str().ok_or_else(invalid)?.replace('\\', "/");
    let prefix = format!("{vault}/");
    let article = |item: &Value| -> Result<String, String> {
        item["article"]
            .as_str()
            .filter(|text| text.len() <= 1024)
            .and_then(|file| {
                file.strip_prefix("~/Obsidian/PersonalWiki/")
                    .or_else(|| file.strip_prefix(&prefix))
            })
            .filter(|file| {
                file.split('/').all(component_safe) && file.to_ascii_lowercase().ends_with(".md")
            })
            .map(str::to_owned)
            .ok_or_else(invalid)
    };
    let approved = value["approved_living_docs"]
        .as_array()
        .filter(|list| !list.is_empty() && list.len() <= 128)
        .ok_or_else(invalid)?;
    let mappings = value["mappings"]
        .as_array()
        .filter(|list| list.len() <= 512)
        .ok_or_else(invalid)?;
    let mut whitelist = HashMap::new();
    for item in approved {
        let list = zones(&item["allowed_sync_sections"], true)?;
        let allowed = list.iter().copied().collect::<HashSet<_>>();
        if list.len() != allowed.len() || whitelist.insert(article(item)?, allowed).is_some() {
            return Err(invalid());
        }
    }
    let mut routes = Vec::new();
    let mut owners = HashSet::new();
    for item in mappings {
        let article = article(item)?;
        let source = match item.get("source_file") {
            None => "config/CLAUDE.md",
            Some(value) => value
                .as_str()
                .filter(|value| RULE_FILES.contains(value))
                .ok_or_else(invalid)?,
        };
        let section = item["section"]
            .as_str()
            .filter(|value| {
                !value.trim().is_empty()
                    && value.chars().count() <= 500
                    && !value.chars().any(char::is_control)
            })
            .ok_or_else(invalid)?;
        let allowed = whitelist.get(&article).ok_or_else(invalid)?;
        for zone in zones(&item["sync_sections"], false)? {
            if !allowed.contains(zone) || !owners.insert((article.clone(), zone)) {
                return Err(invalid());
            }
            routes.push(Route {
                article: article.clone(),
                zone: zone.into(),
                source_file: source.into(),
                section: section.into(),
                route_id: digest(json!([source, section, article, zone]).to_string()),
            });
        }
    }
    Ok(routes)
}
