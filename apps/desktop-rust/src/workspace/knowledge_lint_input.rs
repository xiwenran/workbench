use super::{list, read, registry, Identity, Reader};
use serde_json::{json, Value};
use std::{
    collections::{HashSet, VecDeque},
    path::Path,
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(crate) struct Snapshot {
    library_id: String,
    revision: String,
    identity: Identity,
    pub scope: Vec<String>,
    pub documents: Vec<Value>,
    pub bytes: usize,
    pub truncated: bool,
    pub notices: Vec<String>,
}

impl Snapshot {
    pub(crate) fn verify(&self, app_data: &Path) -> Result<(), String> {
        if registry(app_data)?.active.as_deref() != Some(&self.library_id) {
            return Err("知识库在巡检期间变化，请重试".into());
        }
        let reader = Reader::open(app_data, &self.library_id, &self.revision)?;
        if reader.identity.device != self.identity.device
            || reader.identity.inode != self.identity.inode
            || reader.library.allowed != self.scope
        {
            return Err("知识库授权目录在巡检期间变化，请重试".into());
        }
        Ok(())
    }
}

pub(crate) fn collect(app_data: &Path) -> Result<Snapshot, String> {
    let registry = registry(app_data)?;
    let library = registry
        .libraries
        .iter()
        .find(|library| library.enabled && registry.active.as_deref() == Some(&library.id))
        .ok_or("知识库未启用")?;
    let reader = Reader::open(app_data, &library.id, &library.scope)?;
    let scope = library.allowed.clone();
    let mut result = Snapshot {
        library_id: library.id.clone(),
        revision: library.scope.clone(),
        identity: reader.identity.clone(),
        scope: scope.clone(),
        documents: Vec::new(),
        bytes: 0,
        truncated: false,
        notices: Vec::new(),
    };
    let mut pending = scope
        .iter()
        .filter(|dir| {
            !scope.iter().any(|other| {
                other != *dir
                    && (other == "."
                        || dir
                            .strip_prefix(other)
                            .is_some_and(|suffix| suffix.starts_with('/')))
            })
        })
        .cloned()
        .collect::<VecDeque<_>>();
    let mut seen = HashSet::new();
    let mut directories = 0;
    'walk: while let Some(directory) = pending.pop_front() {
        if directories == 100 {
            result.notices.push("达到 100 个目录预算".into());
            break;
        }
        directories += 1;
        let mut cursor = None;
        loop {
            let page = match list(
                app_data,
                &library.id,
                &library.scope,
                &directory,
                "name",
                cursor.as_deref(),
            ) {
                Ok(page) => page,
                Err(_) => {
                    result.notices.push(format!("目录读取失败 · {directory}"));
                    break;
                }
            };
            for entry in page["entries"].as_array().ok_or("知识库目录返回格式无效")? {
                let path = entry["path"].as_str().ok_or("知识库目录返回格式无效")?;
                if entry["type"] == "directory" {
                    pending.push_back(path.into());
                    continue;
                }
                if !seen.insert(path.to_owned()) {
                    continue;
                }
                if result.documents.len() == 100 {
                    result.notices.push("达到 100 篇预算".into());
                    break 'walk;
                }
                let document = match read(app_data, &library.id, &library.scope, path) {
                    Ok(document) => document,
                    Err(_) => {
                        result.notices.push(format!("文档读取失败 · {path}"));
                        continue;
                    }
                };
                let text = document["content"].as_str().ok_or("知识页正文不可读取")?;
                if result.bytes + text.len() > 4 * 1024 * 1024 {
                    result.notices.push("达到累计 4 MiB 正文预算".into());
                    break 'walk;
                }
                let ms = entry["modified"].as_u64().ok_or("文档修改时间无效")?;
                let when = OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
                    .map_err(|_| "文档修改时间无效")?
                    .format(&Rfc3339)
                    .map_err(|_| "文档修改时间无效")?;
                result
                    .documents
                    .push(json!({"path":path,"content":text,"modifiedAt":when}));
                result.bytes += text.len();
            }
            cursor = page["nextCursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
    }
    if result.documents.is_empty() {
        return Err("本次授权范围没有可巡检文档".into());
    }
    result.truncated = !result.notices.is_empty();
    result.verify(app_data)?;
    Ok(result)
}
