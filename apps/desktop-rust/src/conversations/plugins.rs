use super::public_value;
use crate::{backend::Engine, codex::AppServer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Read},
    path::Path,
};

fn component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && !matches!(value, "." | "..")
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

fn identification(id: &str) -> Option<(&str, &str)> {
    let (name, market) = id.split_once('@')?;
    (component(name) && component(market) && !id.starts_with("Plugin_")).then_some((name, market))
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|text| !text.is_empty() && !text.contains('\0') && text.len() <= 4096)
        .ok_or_else(|| "请选择本地清单中的插件".into())
}

fn manifest_digest(path: &Path) -> Result<String, String> {
    const LIMIT: u64 = 4 * 1024 * 1024;
    let invalid = "本地插件目录无法核对，请重新读取";
    if dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return Err(invalid.into());
    }
    let file = crate::file_identity::open_read_only(path).map_err(|_| invalid)?;
    let before = file.metadata().map_err(|_| invalid)?;
    if !before.is_file()
        || before.len() > LIMIT
        || crate::file_identity::identify(&file)
            .map_err(|_| invalid)?
            .links
            != 1
    {
        return Err(invalid.into());
    }
    let mut contents = Vec::new();
    (&file)
        .take(LIMIT + 1)
        .read_to_end(&mut contents)
        .map_err(|_| invalid)?;
    let after = file.metadata().map_err(|_| invalid)?;
    if contents.len() as u64 != before.len()
        || before.modified().ok() != after.modified().ok()
        || crate::file_identity::open_read_only(path)
            .and_then(|path_file| crate::file_identity::identify(&path_file))
            .ok()
            != crate::file_identity::identify(&file).ok()
    {
        return Err(invalid.into());
    }
    Ok(format!("{:x}", Sha256::digest(contents)))
}

fn catalogue(server: &AppServer, installed: bool, refresh: bool) -> Result<Value, String> {
    let result = if installed {
        server.request("plugin/installed", json!({}))?
    } else {
        server.request(
            "plugin/list",
            json!({"marketplaceKinds":["local"],"forceRefetch":refresh}),
        )?
    };
    let raw = result["marketplaces"]
        .as_array()
        .ok_or("原生插件清单格式无效")?;
    let mut markets = Vec::new();
    for market in raw {
        let Some(name) = market["name"].as_str().filter(|name| component(name)) else {
            continue;
        };
        let Some(path) = market["path"]
            .as_str()
            .filter(|path| Path::new(path).is_absolute())
        else {
            continue;
        };
        let digest = if installed {
            None
        } else {
            manifest_digest(Path::new(path)).ok()
        };
        let mut plugins = Vec::new();
        for plugin in market["plugins"].as_array().ok_or("原生插件条目格式无效")? {
            if let Some(mut entry) = local_entry(plugin, name, installed) {
                if let Some(digest) = &digest {
                    let proof = json!([path, digest, plugin["id"], plugin["source"]]);
                    entry["revision"] = json!(format!("{:x}", Sha256::digest(proof.to_string())));
                }
                plugins.push(entry);
            }
        }
        markets.push(json!({"name":name,"path":path,"revision":digest,"plugins":plugins}));
    }
    Ok(
        json!({"marketplaces":markets,"marketplaceLoadErrors":public_value(&result["marketplaceLoadErrors"], 0)}),
    )
}

fn local_entry(value: &Value, market: &str, installed_only: bool) -> Option<Value> {
    let id = value["id"].as_str()?;
    let (name, id_market) = identification(id)?;
    let kind = value["source"]["type"].as_str()?;
    let installed = value["installed"].as_bool()?;
    if id_market != market
        || value["name"] != name
        || !value["remotePluginId"].is_null()
        || !matches!(kind, "local" | "git" | "npm")
        || installed_only && !installed
    {
        return None;
    }
    let interface = &value["interface"];
    Some(
        json!({"id":id,"name":name,"installed":installed,"source":{"type":kind},
        "interface":{"displayName": interface["displayName"],"shortDescription": interface["shortDescription"],
            "longDescription":interface["longDescription"]}}),
    )
}

fn find<'a>(
    catalogue: &'a Value,
    key: &str,
    value: &str,
    path: Option<&str>,
) -> Result<Option<&'a Value>, String> {
    let mut matches = catalogue["marketplaces"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|market| path.is_none_or(|path| market["path"] == path))
        .flat_map(|market| market["plugins"].as_array().into_iter().flatten())
        .filter(|plugin| plugin[key] == value);
    let selected = matches.next();
    if matches.next().is_some() {
        return Err("本地目录中存在重复插件，请重新核对".into());
    }
    Ok(selected)
}

fn verify_managed(engine: &Engine, id: &str) -> Result<(), String> {
    let (name, market) = identification(id).ok_or("只支持工作台本地插件编号")?;
    let home = &engine.codex_home;
    if home != &engine.app_data.join("codex")
        || !home.is_dir()
        || dunce::canonicalize(home).ok().as_ref() != Some(home)
    {
        return Err("无法确认工作台独立插件目录".into());
    }
    for relative in [
        "config.toml".into(),
        "plugins".into(),
        "plugins/cache".into(),
        format!("plugins/cache/{market}"),
        format!("plugins/cache/{market}/{name}"),
    ] {
        let path = home.join(&relative);
        match fs::symlink_metadata(&path) {
            Ok(metadata)
                if (if relative == "config.toml" {
                    metadata.is_file()
                } else {
                    metadata.is_dir()
                }) && dunce::canonicalize(&path).ok().as_ref() == Some(&path) =>
            {
                ()
            }
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            _ => return Err("工作台插件的配置或缓存位置无法确认".into()),
        }
    }
    Ok(())
}

pub(super) fn manage(engine: &Engine, action: &str, input: &Value) -> Result<Value, String> {
    let fields = input.as_object().ok_or("插件操作参数无效")?;
    let allowed: &[&str] = match action {
        "plugins" | "plugins-refresh" | "plugins-installed" => &[],
        "plugin-read" => &["pluginName", "marketplacePath"],
        "plugin-install" => &[
            "pluginName",
            "marketplacePath",
            "pluginId",
            "revision",
            "confirmed",
        ],
        "plugin-uninstall" => &["pluginId", "confirmed"],
        _ => return Err("插件操作未登记".into()),
    };
    if fields.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("插件操作包含不支持的字段".into());
    }
    let writes = matches!(action, "plugin-install" | "plugin-uninstall");
    if writes && input["confirmed"] != true {
        return Err("请先确认插件操作".into());
    }
    let server = engine.server()?;
    match action {
        "plugins" | "plugins-refresh" | "plugins-installed" => {
            return catalogue(
                &server,
                action == "plugins-installed",
                action == "plugins-refresh",
            );
        }
        "plugin-uninstall" => {
            let id = field(input, "pluginId")?;
            verify_managed(engine, id)?;
            let installed = catalogue(&server, true, false)?;
            if find(&installed, "id", id, None)?.is_none() {
                return Err("所选编号不是工作台已安装的本地插件".into());
            }
            server.request("plugin/uninstall", json!({"pluginId":id}))?;
            if find(&catalogue(&server, true, false)?, "id", id, None)?.is_some() {
                return Err("尚未确认插件卸载，请重新读取".into());
            }
            return Ok(json!({"installed":false}));
        }
        _ => (),
    }
    let name = field(input, "pluginName")?;
    let path = field(input, "marketplacePath")?;
    let listing = catalogue(&server, false, action == "plugin-install")?;
    let plugin = find(&listing, "name", name, Some(path))?.ok_or("请选择当前清单中的本地插件")?;
    let path_buf = Path::new(path);
    if dunce::canonicalize(path_buf).ok().as_deref() != Some(path_buf) || !path_buf.is_file() {
        return Err("本地插件目录已变化，请重新读取".into());
    }
    let params = json!({"pluginName":name,"marketplacePath":path});
    if action == "plugin-read" {
        let result = server.request("plugin/read", params)?;
        let detail = &result["plugin"];
        if detail["summary"]["id"] != plugin["id"] || detail["marketplacePath"] != path {
            return Err("原生引擎返回了不同插件，请重新读取".into());
        }
        return Ok(json!({"plugin":{"description":detail["description"]}}));
    }
    let id = field(plugin, "id")?;
    if input["pluginId"] != id
        || !input["revision"].is_string()
        || input["revision"] != plugin["revision"]
    {
        return Err("插件或来源已变化，请重新读取并确认".into());
    }
    verify_managed(engine, id)?;
    if plugin["installed"] != true {
        let manifest = listing["marketplaces"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|market| market["path"] == path)
            .and_then(|market| market["revision"].as_str());
        if Some(manifest_digest(path_buf)?.as_str()) != manifest {
            return Err("本地插件目录已变化，请重新确认".into());
        }
        server.request("plugin/install", params)?;
    }
    if find(&catalogue(&server, true, false)?, "id", id, None)?.is_none() {
        return Err("尚未确认插件安装，请重新读取".into());
    }
    Ok(json!({"installed":true}))
}

#[cfg(test)]
#[test]
#[ignore = "requires the pinned bundled Codex runtime"]
fn native_plugins_manage_only_the_isolated_local_marketplace() {
    use crate::{codex::Runtime, profile::safe_subdir};
    use std::{path::PathBuf, sync::Mutex};
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = safe_subdir(&root, "app").unwrap();
    let home = safe_subdir(&root, "home").unwrap();
    let codex = safe_subdir(&app, "codex").unwrap();
    let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
    let market = home.join(".agents/plugins/marketplace.json");
    let manifest = home.join("plugins/demo/.codex-plugin/plugin.json");
    for file in [&market, &manifest] {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
    }
    fs::write(
        &market,
        json!({"name":"workbench-fixture","plugins":[{
            "name":"demo","source":{"source":"local","path":"./plugins/demo"},
            "policy":{"installation":"AVAILABLE","authentication":"ON_INSTALL"}
        }]})
        .to_string(),
    )
    .unwrap();
    let plugin = json!({"name":"demo","version":"1.0.0","description":"隔离本地插件"});
    fs::write(&manifest, plugin.to_string()).unwrap();
    let engine = Engine {
        runtime: Runtime::load(&resources).unwrap(),
        app_data: app,
        codex_home: codex,
        home,
        connection: Mutex::new(None),
    };
    let input = json!({"pluginName":"demo","marketplacePath":market});
    let list = manage(&engine, "plugins", &json!({})).unwrap();
    let entry = find(&list, "id", "demo@workbench-fixture", None)
        .unwrap()
        .unwrap_or_else(|| panic!("{list}"));
    assert_eq!(
        manage(&engine, "plugin-read", &input).unwrap()["plugin"]["description"],
        "隔离本地插件"
    );
    assert!(manage(&engine, "plugin-install", &input).is_err());
    assert!(manage(
        &engine,
        "plugin-install",
        &json!({"pluginName":"demo",
        "marketplacePath":manifest,"confirmed":true})
    )
    .is_err());
    assert!(manage(
        &engine,
        "plugin-uninstall",
        &json!({"pluginId":"Plugin_example","confirmed":true})
    )
    .is_err());
    let mut confirmed = input;
    confirmed["confirmed"] = json!(true);
    confirmed["pluginId"] = entry["id"].clone();
    confirmed["revision"] = entry["revision"].clone();
    let original_market = fs::read(&market).unwrap();
    fs::write(&market, [original_market.as_slice(), b"\n"].concat()).unwrap();
    assert!(manage(&engine, "plugin-install", &confirmed).is_err());
    fs::write(&market, original_market).unwrap();
    assert_eq!(
        manage(&engine, "plugin-install", &confirmed).unwrap()["installed"],
        true
    );
    assert_eq!(
        manage(
            &engine,
            "plugin-uninstall",
            &json!({
        "pluginId":"demo@workbench-fixture","confirmed":true})
        )
        .unwrap()["installed"],
        false
    );
    assert_eq!(fs::read_to_string(manifest).unwrap(), plugin.to_string());
}
