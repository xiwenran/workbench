use super::{
    binding_file, config_value, directory, directory_identity, libraries, open_root,
    parse_registry, relative, Identity, Reader, Registry, PINNED_REVISION_PREFIX,
};
use serde_json::{json, Map, Value};
use std::path::{Component, Path, PathBuf};

pub(crate) struct SelectedRoot {
    path: PathBuf,
    identity: Identity,
}

impl SelectedRoot {
    pub(crate) fn new(path: PathBuf) -> Result<Self, String> {
        let (_, identity) = open_root(&path)?;
        Ok(Self { path, identity })
    }
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn reopen(&self) -> Result<cap_std::fs::Dir, String> {
        let (directory, current) = open_root(&self.path)?;
        if (current.device, current.inode) != (self.identity.device, self.identity.inode) {
            return Err("已选择的知识库目录发生变化，请重新选择".into());
        }
        Ok(directory)
    }
}

pub(crate) fn register(
    app_data: &Path,
    root: &SelectedRoot,
    selections: &[PathBuf],
) -> Result<Value, String> {
    if selections.is_empty() || selections.len() > 32 {
        return Err("请选择 1 至 32 个可读取的目录".into());
    }
    let (directory_handle, current) = open_root(&root.path)?;
    if (current.device, current.inode) != (root.identity.device, root.identity.inode) {
        return Err("知识库目录在选择期间发生变化，请重新选择".into());
    }
    let mut allowed = Vec::new();
    let mut identities = Map::new();
    for selected in selections {
        let suffix = selected
            .strip_prefix(&root.path)
            .map_err(|_| "可读目录须位于已选择的库根内")?;
        let name = if suffix.as_os_str().is_empty() {
            ".".to_owned()
        } else {
            suffix
                .components()
                .map(|part| match part {
                    Component::Normal(name) => name.to_str().ok_or("目录名无法保存"),
                    _ => Err("可读目录路径无效"),
                })
                .collect::<Result<Vec<_>, _>>()?
                .join("/")
        };
        let path = relative(&name)?;
        if !allowed.contains(&name) {
            let selected =
                directory(&directory_handle, path).map_err(|_| "可读目录不存在或包含链接")?;
            let identity = directory_identity(&selected).map_err(|_| "无法取得可读目录的身份")?;
            identities.insert(name.clone(), json!([identity.device, identity.inode]));
            allowed.push(name);
        }
    }

    let value = config_value(app_data)?;
    let registry = parse_registry(&value)?;
    let before = registry
        .libraries
        .iter()
        .find(|entry| entry.root == root.path);
    if before.is_none() && registry.libraries.len() >= 32 {
        return Err("最多登记 32 个知识库".into());
    }
    let id = before
        .filter(|entry| {
            entry
                .identity
                .is_none_or(|id| id == (current.device, current.inode))
        })
        .map(|entry| entry.id.clone())
        .unwrap_or_else(uuid);
    let mut identity = json!({"dev":current.device,"ino":current.inode});
    if cfg!(windows) {
        identity["win32"] = json!([current.device.to_string(), current.inode.to_string()]);
    }
    let revision = format!("{PINNED_REVISION_PREFIX}{}", uuid());
    let entry = json!({"id":id,"root":root.path,"allowedDirectories":allowed,"enabled":true,
        "readonly":true,"rootIdentity":identity,"authorizationRevision":revision});

    let mut value = version_two(value, &registry);
    let rows = value["libraries"]
        .as_array_mut()
        .ok_or("知识库登记格式无效")?;
    rows.retain(|row| row["root"] != entry["root"]);
    rows.push(entry);
    value["activeId"] = id.clone().into();
    value["activationNonce"] = uuid().into();
    parse_registry(&value)?;
    crate::profile::safe_subdir(app_data, "knowledge-directory-bindings")
        .map_err(|error| error.to_string())?;
    let path = binding_file(app_data, &revision)?;
    crate::workspace::write_json(&path, &json!({"libraryId":id,"directories":identities}))
        .map_err(|error| error.to_string())?;
    save_registry(app_data, &value)
}

pub(crate) enum ConnectionChange {
    Activate,
    Revoke,
}

pub(crate) fn change_connection(
    app_data: &Path,
    id: &str,
    scope: &str,
    change: ConnectionChange,
) -> Result<Value, String> {
    let raw = config_value(app_data)?;
    let registry = parse_registry(&raw)?;
    let connection = registry
        .libraries
        .iter()
        .find(|row| row.id == id && row.scope == scope)
        .ok_or("知识库连接已变化，请刷新后重试")?;
    let mut value = version_two(raw, &registry);
    match change {
        ConnectionChange::Activate => {
            if !connection.enabled {
                return Err("请先开启知识库只读连接".into());
            }
            Reader::open(app_data, id, scope)?;
            if registry.active.as_deref() == Some(id) {
                return libraries(app_data);
            }
            value["activeId"] = id.into();
        }
        ConnectionChange::Revoke => {
            value["libraries"]
                .as_array_mut()
                .ok_or("知识库登记格式无效")?
                .retain(|row| row["id"] != id);
            if registry.active.as_deref() == Some(id) {
                value["activeId"] = Value::Null;
            }
        }
    }
    value["activationNonce"] = uuid().into();
    save_registry(app_data, &value)
}

pub(crate) fn save_sort_order(app_data: &Path, order: &str) -> Result<Value, String> {
    if !matches!(order, "name" | "modified") {
        return Err("知识库排序只接受名称或最近修改".into());
    }
    let value = json!({"order":order});
    crate::workspace::write_json(&app_data.join("knowledge-sort-preference.json"), &value)
        .map_err(|error| error.to_string())?;
    Ok(value)
}

fn version_two(mut raw: Value, registry: &Registry) -> Value {
    if raw["version"] == 2 {
        return raw;
    }
    let rows = if let Some(item) = registry.libraries.first() {
        raw["id"] = item.id.clone().into();
        raw["authorizationRevision"] = "legacy".into();
        vec![raw]
    } else {
        Vec::new()
    };
    json!({"version":2,"libraries":rows,"activeId":registry.active,"activationNonce":"legacy"})
}

fn save_registry(app_data: &Path, value: &Value) -> Result<Value, String> {
    parse_registry(value)?;
    crate::workspace::write_json(&app_data.join("knowledge-library.json"), value)
        .map_err(|error| error.to_string())?;
    libraries(app_data)
}

fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn activation_revocation_and_sort_use_existing_profile_formats() {
        let scratch = tempfile::Builder::new()
            .prefix("knowledge-connections-")
            .tempdir()
            .unwrap();
        let fixture = dunce::canonicalize(scratch.path()).unwrap();
        let profile = fixture.join("profile");
        let first = fixture.join("first");
        let second = fixture.join("second");
        for folder in [&profile, &first, &second] {
            fs::create_dir(folder).unwrap();
        }
        fs::write(first.join("课文.md"), "第一库正文").unwrap();
        let one = register(
            &profile,
            &SelectedRoot::new(first.clone()).unwrap(),
            std::slice::from_ref(&first),
        )
        .unwrap();
        let first_id = one["activeId"].as_str().unwrap();
        let two = register(
            &profile,
            &SelectedRoot::new(second.clone()).unwrap(),
            std::slice::from_ref(&second),
        )
        .unwrap();
        let first_scope = two["libraries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|book| book["id"] == first_id)
            .unwrap()["scope"]
            .as_str()
            .unwrap();
        let active =
            change_connection(&profile, first_id, first_scope, ConnectionChange::Activate).unwrap();
        assert_eq!(active["activeId"], first_id);
        assert!(
            change_connection(&profile, first_id, first_scope, ConnectionChange::Revoke).is_err()
        );
        let active_scope = active["libraries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|book| book["id"] == first_id)
            .unwrap()["scope"]
            .as_str()
            .unwrap();
        assert_eq!(
            super::super::read(&profile, first_id, active_scope, "课文.md").unwrap()["content"],
            "第一库正文"
        );

        save_sort_order(&profile, "modified").unwrap();
        assert_eq!(libraries(&profile).unwrap()["sortOrder"], "modified");
        assert_eq!(
            super::super::read_config(&profile.join("knowledge-sort-preference.json")).unwrap(),
            json!({"order":"modified"})
        );
        assert!(save_sort_order(&profile, "unknown").is_err());
        let revoked =
            change_connection(&profile, first_id, active_scope, ConnectionChange::Revoke).unwrap();
        assert!(revoked["activeId"].is_null());
        assert_eq!(revoked["libraries"].as_array().unwrap().len(), 1);
        assert!(super::super::read(&profile, first_id, active_scope, "课文.md").is_err());
        assert_eq!(
            fs::read_to_string(first.join("课文.md")).unwrap(),
            "第一库正文"
        );
        assert_eq!(revoked["sortOrder"], "modified");
    }

    #[test]
    fn registration_records_only_the_chosen_directories_and_revalidates_root() {
        let scratch = tempfile::Builder::new()
            .prefix("knowledge-registration-")
            .tempdir()
            .unwrap();
        let fixture = dunce::canonicalize(scratch.path()).unwrap();
        let profile = fixture.join("profile");
        let vault = fixture.join("vault");
        let notes = vault.join("笔记");
        let private = vault.join("其他");
        fs::create_dir(&profile).unwrap();
        fs::create_dir_all(&notes).unwrap();
        fs::create_dir(&private).unwrap();
        fs::write(notes.join("公开.md"), "许可内正文").unwrap();
        fs::write(private.join("另存.md"), "未选正文").unwrap();
        let selected = SelectedRoot::new(vault.clone()).unwrap();
        assert!(register(&profile, &selected, std::slice::from_ref(&fixture)).is_err());
        assert!(!profile.join("knowledge-library.json").exists());

        let saved = register(&profile, &selected, std::slice::from_ref(&notes)).unwrap();
        let id = saved["activeId"].as_str().unwrap();
        let book = &saved["libraries"][0];
        let scope = book["scope"].as_str().unwrap();
        assert_eq!(book["directories"], json!(["笔记"]));
        assert_eq!(
            super::super::read(&profile, id, scope, "笔记/公开.md").unwrap()["content"],
            "许可内正文"
        );
        assert!(super::super::read(&profile, id, scope, "其他/另存.md").is_err());

        let intact = vault.join("原笔记");
        fs::rename(&notes, &intact).unwrap();
        fs::create_dir(&notes).unwrap();
        fs::write(notes.join("公开.md"), "用另一目录替代").unwrap();
        assert!(super::super::read(&profile, id, scope, "笔记/公开.md").is_err());
        assert_eq!(
            fs::read_to_string(intact.join("公开.md")).unwrap(),
            "许可内正文"
        );

        let latest = register(&profile, &selected, std::slice::from_ref(&private)).unwrap();
        assert_eq!(latest["activeId"], id);
        assert_eq!(latest["libraries"][0]["directories"], json!(["其他"]));
        assert!(super::super::read(&profile, id, scope, "笔记/公开.md").is_err());
        assert_eq!(
            fs::read_to_string(intact.join("公开.md")).unwrap(),
            "许可内正文"
        );

        let binding = profile.join("knowledge-library.json");
        let before = fs::read(&binding).unwrap();
        fs::rename(&vault, fixture.join("previous")).unwrap();
        fs::create_dir_all(&notes).unwrap();
        assert!(register(&profile, &selected, std::slice::from_ref(&notes)).is_err());
        assert_eq!(fs::read(binding).unwrap(), before);
    }
}
