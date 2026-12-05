use super::echo_hook_bundle::{self, Bundle};
use super::echo_rules::{read_scoped, valid_hash};
use crate::{backend::Engine, codex::AppServer};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::ErrorKind, path::Path, sync::Mutex};

#[path = "echo_hook_settings.rs"]
mod settings;
pub(crate) use settings::{
    check_source, import_bundle, prune_obsolete, set_enabled, status, CURRENT_VERSION,
};

const INVALID: &str = "旧工作台的 Echo 检查登记无法核对";
static SETTINGS_LOCK: Mutex<()> = Mutex::new(());

pub(super) fn verify_binding(engine: &Engine, cwd: &Value, binding: &Value) -> Result<(), String> {
    if binding.is_null() {
        return Ok(());
    }
    let server = engine.server()?;
    configure(
        engine,
        &server,
        cwd.as_str().ok_or(INVALID)?,
        &mut json!({}),
        binding,
    )
}

// A thread without a package binding must not inherit hooks owned by another package.
pub(crate) fn configure(
    engine: &Engine,
    server: &AppServer,
    cwd: &str,
    config: &mut Value,
    binding: &Value,
) -> Result<(), String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| INVALID)?;
    configure_inner(engine, server, cwd, config, binding)
}

pub(crate) fn configure_new(
    engine: &Engine,
    server: &AppServer,
    cwd: &str,
    config: &mut Value,
) -> Result<Value, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| INVALID)?;
    let (settings, binding, bundle) = settings::new_binding(engine)?;
    configure_owned(engine, server, cwd, config, &settings, bundle.as_ref())?;
    Ok(binding)
}

fn configure_inner(
    engine: &Engine,
    server: &AppServer,
    cwd: &str,
    config: &mut Value,
    binding: &Value,
) -> Result<(), String> {
    let bytes = match read_scoped(
        &engine.app_data,
        Path::new("echo-hook-settings.json"),
        2 * 1024 * 1024,
    ) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return match echo_hook_bundle::load(engine, binding, &Value::Null)? {
                None => Ok(()),
                Some(_) => Err(INVALID.into()),
            };
        }
        Err(_) => return Err(INVALID.into()),
    };
    let settings: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let bundle = echo_hook_bundle::load(engine, binding, &settings["workdirAdapters"])?;
    configure_owned(engine, server, cwd, config, &settings, bundle.as_ref())
}

fn configure_owned(
    engine: &Engine,
    server: &AppServer,
    cwd: &str,
    config: &mut Value,
    settings: &Value,
    bundle: Option<&Bundle>,
) -> Result<(), String> {
    let owned = settings["owned"]
        .as_array()
        .filter(|_| settings["enabled"].is_boolean())
        .ok_or(INVALID)?;
    if owned.is_empty() {
        return if bundle.is_none() {
            Ok(())
        } else {
            Err(INVALID.into())
        };
    }
    if engine.codex_home != engine.app_data.join("codex") {
        return Err(INVALID.into());
    }
    let target = engine.codex_home.join("hooks.json");
    let bytes = read_scoped(&engine.codex_home, Path::new("hooks.json"), 2 * 1024 * 1024)
        .map_err(|_| INVALID)?;
    let tree: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let native = server.request("hooks/list", json!({"cwds":[cwd]}))?;
    if read_scoped(&engine.codex_home, Path::new("hooks.json"), 2 * 1024 * 1024)
        .map_err(|_| INVALID)?
        != bytes
    {
        return Err(INVALID.into());
    }
    config["hooks.state"] = hook_states(
        owned,
        &tree,
        &native,
        cwd,
        target.to_str().ok_or(INVALID)?,
        bundle,
    )?;
    if bundle.is_some() {
        config
            .as_object_mut()
            .ok_or(INVALID)?
            .remove("features.codex_hooks");
        config["features.hooks"] = true.into();
        config["features.default_mode_request_user_input"] = true.into();
    }
    Ok(())
}

fn hook_states(
    owned: &[Value],
    tree: &Value,
    native: &Value,
    cwd: &str,
    target: &str,
    bundle: Option<&Bundle>,
) -> Result<Value, String> {
    let entry = native["data"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["cwd"] == cwd)
        .ok_or(INVALID)?;
    let hooks = entry["hooks"].as_array().ok_or(INVALID)?;
    if !["errors", "warnings"]
        .iter()
        .all(|field| entry[field].as_array().is_some_and(Vec::is_empty))
    {
        return Err(INVALID.into());
    }
    let mut states = serde_json::Map::new();
    let mut matched_checks = std::collections::HashSet::new();
    for row in owned {
        let name = row["event"].as_str().ok_or(INVALID)?;
        let event = match name {
            "PreToolUse" => "pre_tool_use",
            "UserPromptSubmit" => "user_prompt_submit",
            "Stop" => "stop",
            _ => return Err(INVALID.into()),
        };
        let index = row["index"]
            .as_u64()
            .and_then(|index| usize::try_from(index).ok())
            .ok_or(INVALID)?;
        let command = row["command"]
            .as_str()
            .filter(|command| !command.is_empty() && !command.contains('\0'))
            .ok_or(INVALID)?;
        let group = &tree["hooks"][name][index];
        if !row["sha256"].as_str().is_some_and(valid_hash)
            || row["definitionSha256"] != definition_digest(group, command)?
        {
            return Err(INVALID.into());
        }
        let key = format!("{target}:{event}:{index}:0");
        let mut matching = hooks.iter().filter(|hook| hook["key"] == key);
        let hook = matching.next().ok_or(INVALID)?;
        let current_hash = hook["currentHash"]
            .as_str()
            .filter(|hash| hash.strip_prefix("sha256:").is_some_and(valid_hash))
            .ok_or(INVALID)?;
        if matching.next().is_some() || hook["sourcePath"] != target || hook["command"] != command {
            return Err(INVALID.into());
        }
        let state = if let Some(bundle) = bundle.filter(|bundle| row["sha256"] == bundle.hash) {
            let event_name = match event {
                "pre_tool_use" => "preToolUse",
                "user_prompt_submit" => "userPromptSubmit",
                _ => "stop",
            };
            if hook["handlerType"] != "command"
                || hook["source"] != "user"
                || hook["eventName"] != event_name
                || hook["matcher"] != group["matcher"]
                || hook["timeoutSec"] != 30
                || hook["async"] == true
                || !hook["additionalContextLimit"].is_null()
                || !hook["pluginId"].is_null()
            {
                return Err(INVALID.into());
            }
            let index = bundle
                .checks
                .iter()
                .position(|check| check.event == name && check.group == *group)
                .ok_or(INVALID)?;
            if !matched_checks.insert(index) {
                return Err(INVALID.into());
            }
            json!({"enabled":true,"trusted_hash":current_hash})
        } else {
            json!({"enabled":false})
        };
        if states.insert(key, state).is_some() {
            return Err(INVALID.into());
        }
    }
    if bundle.is_some_and(|bundle| matched_checks.len() != bundle.checks.len()) {
        return Err(INVALID.into());
    }
    Ok(Value::Object(states))
}

fn definition_digest(group: &Value, command: &str) -> Result<String, String> {
    let bytes = ordered_definition(group, command)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn ordered_definition(group: &Value, command: &str) -> Result<Vec<u8>, String> {
    // Echo checks the ordered JSON.stringify output of precisely this registration shape.
    #[derive(Serialize)]
    struct Registration<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        matcher: Option<&'a str>,
        hooks: [Hook<'a>; 1],
    }
    #[derive(Serialize)]
    struct Hook<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
        command: &'a str,
        timeout: u64,
    }
    let fields = group.as_object().ok_or(INVALID)?;
    let matcher = fields
        .get("matcher")
        .map(|value| value.as_str().ok_or(INVALID))
        .transpose()?;
    let registration = Registration {
        matcher,
        hooks: [Hook {
            kind: "command",
            command,
            timeout: 30,
        }],
    };
    if serde_json::to_value(&registration).map_err(|_| INVALID)? != *group {
        return Err(INVALID.into());
    }
    serde_json::to_vec(&registration).map_err(|_| INVALID.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires pinned Codex resources and an isolated copy of a workdir migration"]
    fn native_discovery_selects_only_the_verified_workdir_adapter() {
        let resources = std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("pinned resources");
        let app_data = std::path::PathBuf::from(
            std::env::var_os("WORKBENCH_TEST_WORKDIR_ADAPTER_PROFILE").expect("isolated fixture profile"),
        );
        let scratch = tempfile::tempdir().unwrap();
        let home = scratch.path().canonicalize().unwrap();
        let codex_home = app_data.join("codex");
        let settings: Value = serde_json::from_slice(
            &std::fs::read(app_data.join("echo-hook-settings.json")).unwrap(),
        ).unwrap();
        let (original, derived) = settings["workdirAdapters"].as_object().unwrap().iter().next().unwrap();
        let engine = Engine {
            runtime: crate::codex::Runtime::load(Path::new(&resources)).unwrap(),
            app_data, codex_home: codex_home.clone(), home: home.clone(),
            connection: std::sync::Mutex::new(None),
        };
        let binding = json!({"sha256": original, "adapterVersion": 2, "engineVersion": "0.169.1"});
        let mut config = json!({});
        let server = engine.server().unwrap();
        configure(&engine, &server, home.to_str().unwrap(), &mut config, &binding).unwrap();
        let states = config["hooks.state"].as_object().unwrap();
        let mut enabled = 0;
        for owned in settings["owned"].as_array().unwrap() {
            let event = match owned["event"].as_str().unwrap() {
                "PreToolUse" => "pre_tool_use",
                "UserPromptSubmit" => "user_prompt_submit",
                "Stop" => "stop",
                _ => panic!("unknown event"),
            };
            let key = format!("{}:{event}:{}:0", codex_home.join("hooks.json").display(), owned["index"]);
            let selected = &owned["sha256"] == derived;
            assert_eq!(states[&key]["enabled"], selected, "{key}");
            if selected {
                assert!(states[&key]["trusted_hash"].as_str().unwrap().starts_with("sha256:"));
                enabled += 1;
            }
        }
        assert_eq!(enabled, 11);
        let mut unbound = json!({});
        configure(&engine, &server, home.to_str().unwrap(), &mut unbound, &Value::Null).unwrap();
        assert!(unbound["hooks.state"].as_object().unwrap().values().all(|state| state["enabled"] == false));
    }

    #[test]
    fn unbound_state_disables_only_owned_hooks_at_verified_positions() {
        let cwd = "/fixture/project";
        let target = "/fixture/home/hooks.json";
        let command = "fixture";
        let group =
            json!({"matcher":"Bash","hooks":[{"type":"command","command":command,"timeout":30}]});
        let hash = format!("{:x}", Sha256::digest(br#"{"matcher":"Bash","hooks":[{"type":"command","command":"fixture","timeout":30}]}"#));
        assert_eq!(definition_digest(&group, command).unwrap(), hash);
        let owned = json!([{"event":"PreToolUse","index":0,"sha256":"a".repeat(64),"definitionSha256":hash,"command":command}]);
        let tree = json!({"hooks":{"PreToolUse":[group]}});
        let key = format!("{target}:pre_tool_use:0:0");
        let mut native = json!({"data":[{"cwd":cwd,"errors":[],"warnings":[],"hooks":[
            {"key":key,"sourcePath":target,"command":command,"currentHash":format!("sha256:{}","b".repeat(64))},
            {"key":"project-local-hook"}
        ]}]});
        assert_eq!(
            hook_states(owned.as_array().unwrap(), &tree, &native, cwd, target, None).unwrap(),
            json!({key:{"enabled":false}})
        );
        native["data"][0]["hooks"][0]["command"] = "modified".into();
        assert!(hook_states(owned.as_array().unwrap(), &tree, &native, cwd, target, None).is_err());
    }
}
