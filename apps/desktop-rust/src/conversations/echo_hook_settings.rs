use super::{
    definition_digest, echo_hook_bundle as bundle, ordered_definition, read_scoped, valid_hash,
    INVALID, SETTINGS_LOCK,
};
use crate::backend::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, value::RawValue, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

const ENGINE: &str = "0.169.1";
pub(crate) const CURRENT_VERSION: u64 = 3;
const SETTINGS: &str = "echo-hook-settings.json";
const HOOKS: &str = "hooks.json";
const MAX_CONFIG: usize = 2 * 1024 * 1024;
const MAX_SOURCE: usize = 1024 * 1024;
const NO_PACKAGE: &str = "尚未导入固定运行包";
const UNKNOWN_ADAPTER: &str = "所选 Echo 运行包的执行适配字节无法核对，未自动更换";
// Adapter files from the previous 0.169.1 distribution, before preserving the session working directory.
const PRE_WORKDIR_RUNNER: &str = "9355fd6f52d42f7c4f0c3fc6fc6573c52ef10de8941d0872ba418674c441329e";
const PRE_WORKDIR_CROSS_PROJECT: &str =
    "4f6ae91898b030254198f017624a55d8afd95b317daf8900acf469e464dde1a9";
const CROSS_PROJECT: &str = "scripts/shared/pretool-cross-project-check.sh";

#[derive(Deserialize)]
struct FixedInputs {
    sources: [Box<RawValue>; 3],
    checks: [Box<RawValue>; 3],
    adapted: BTreeMap<String, String>,
    #[serde(rename = "currentRunner")]
    current_runner: String,
}

impl FixedInputs {
    fn load() -> Result<Self, String> {
        serde_json::from_str(include_str!(concat!(
            env!("OUT_DIR"),
            "/echo-hook-inputs.json"
        )))
        .map_err(|_| "随包 Echo 固定来源无效".into())
    }

    fn sources(&self, version: u64) -> Result<&RawValue, String> {
        match version {
            1..=CURRENT_VERSION => Ok(&self.sources[version as usize - 1]),
            _ => Err(INVALID.into()),
        }
    }

    fn runner(&self, version: u64) -> &str {
        if version == CURRENT_VERSION { &self.current_runner } else { bundle::WORKDIR_RUNNER }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    adapter_version: u64,
    engine_version: &'a str,
    python_path: &'a Path,
    #[serde(skip_serializing_if = "Option::is_none")]
    bash_path: Option<&'a Path>,
    sources: &'a RawValue,
    files: BTreeMap<String, String>,
    checks: &'a RawValue,
}

fn scoped_home(engine: &Engine) -> Result<(), String> {
    if engine.codex_home != engine.app_data.join("codex")
        || dunce::canonicalize(&engine.codex_home).ok().as_ref() != Some(&engine.codex_home)
    {
        return Err(INVALID.into());
    }
    Ok(())
}

fn read_optional(root: &Path, name: &str) -> Result<Option<Vec<u8>>, String> {
    match read_scoped(root, Path::new(name), MAX_CONFIG) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(INVALID.into()),
    }
}

fn parse(bytes: Option<&[u8]>, default: Value) -> Result<Value, String> {
    let value = bytes
        .map(serde_json::from_slice)
        .transpose()
        .map_err(|_| INVALID)?
        .unwrap_or(default);
    if !value.is_object() {
        return Err(INVALID.into());
    }
    Ok(value)
}

fn read_settings(engine: &Engine) -> Result<(Option<Vec<u8>>, Value), String> {
    let bytes = read_optional(&engine.app_data, SETTINGS)?;
    let settings = parse(bytes.as_deref(), json!({"enabled":false,"owned":[]}))?;
    if !settings["enabled"].is_boolean()
        || !settings["owned"].is_array()
        || settings
            .get("selectedSha256")
            .is_some_and(|sha| !sha.as_str().is_some_and(valid_hash))
        || settings
            .get("workdirAdapters")
            .is_some_and(|adapters| !adapters.is_object())
    {
        return Err(INVALID.into());
    }
    Ok((bytes, settings))
}

fn selected(engine: &Engine, settings: &Value) -> Result<(PathBuf, String, Value), String> {
    let hash = settings["selectedSha256"].as_str().ok_or(NO_PACKAGE)?;
    let root = engine.app_data.join("echo-hook-packages").join(hash);
    let bytes = read_scoped(&root, Path::new("manifest.json"), 256 * 1024).map_err(|_| INVALID)?;
    let header: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let version = header["adapterVersion"]
        .as_u64()
        .filter(|v| matches!(v, 1..=CURRENT_VERSION))
        .ok_or(INVALID)?;
    let engine_version = header["engineVersion"]
        .as_str()
        .filter(|v| matches!(*v, "0.160.0" | "0.163.0" | ENGINE))
        .ok_or(INVALID)?;
    let manifest = bundle::load_manifest(&root, hash, version, engine_version)?;
    Ok((root, hash.into(), manifest))
}

fn binding(hash: &str, manifest: &Value) -> Value {
    json!({"sha256":hash,"adapterVersion":manifest["adapterVersion"],"engineVersion":manifest["engineVersion"]})
}

fn wrapper(python: &Path) -> Result<Vec<u8>, String> {
    let python = python.to_str().ok_or(INVALID)?;
    #[cfg(windows)]
    let python = {
        let path = python.replace('\\', "/");
        let (drive, tail) = path
            .split_once(":/")
            .filter(|(drive, _)| drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic())
            .ok_or(INVALID)?;
        format!("/{}/{tail}", drive.to_ascii_lowercase())
    };
    let flags = if cfg!(windows) { " -X utf8" } else { "" };
    let quoted = python.replace('\'', "'\\''");
    Ok(format!("#!/bin/sh\nexec '{quoted}' -I -S -B{flags} \"$@\"\n").into_bytes())
}

#[derive(Debug, PartialEq, Eq)]
enum Adapter {
    Current,
    Upgrade(u64),
}

fn adapter(manifest: &Value, engine_version: &str) -> Result<Adapter, String> {
    let inputs = FixedInputs::load()?;
    let version = manifest["adapterVersion"].as_u64().ok_or(INVALID)?;
    let sources: BTreeMap<String, String> =
        serde_json::from_str(inputs.sources(version)?.get()).map_err(|_| INVALID)?;
    let python = manifest["pythonPath"]
        .as_str()
        .map(Path::new)
        .ok_or(INVALID)?;
    if manifest["sources"] != json!(sources)
        || manifest["files"]["bin/python3"] != bundle::digest(&wrapper(python)?)
    {
        return Err(UNKNOWN_ADAPTER.into());
    }
    let current_runner =
        manifest["files"]["runner.py"] == bundle::digest(inputs.runner(version).as_bytes());
    let old_runner = version < CURRENT_VERSION && manifest["files"]["runner.py"] == PRE_WORKDIR_RUNNER;
    let mut cross_project_was_old = false;
    for name in sources.keys() {
        let installed = &manifest["files"][format!("adapted/{name}")];
        if installed == &bundle::digest(inputs.adapted[name].as_bytes()) {
            continue;
        }
        if name == CROSS_PROJECT && installed == PRE_WORKDIR_CROSS_PROJECT {
            cross_project_was_old = true;
        } else {
            return Err(UNKNOWN_ADAPTER.into());
        }
    }
    if version == CURRENT_VERSION && current_runner && !cross_project_was_old && manifest["engineVersion"] == engine_version {
        Ok(Adapter::Current)
    } else if version < CURRENT_VERSION && engine_version == ENGINE && (current_runner || old_runner) {
        Ok(Adapter::Upgrade(CURRENT_VERSION))
    } else {
        Err(UNKNOWN_ADAPTER.into())
    }
}

fn verify_owned(tree: &Value, owned: &[Value]) -> Result<(), String> {
    let mut occupied = HashSet::new();
    for row in owned {
        let (event, index, command) = (
            row["event"]
                .as_str()
                .filter(|event| matches!(*event, "PreToolUse" | "UserPromptSubmit" | "Stop"))
                .ok_or(INVALID)?,
            row["index"]
                .as_u64()
                .and_then(|i| usize::try_from(i).ok())
                .ok_or(INVALID)?,
            row["command"].as_str().ok_or(INVALID)?,
        );
        if !row["sha256"].as_str().is_some_and(valid_hash)
            || !occupied.insert((event, index))
            || row["definitionSha256"] != definition_digest(&tree["hooks"][event][index], command)?
        {
            return Err(INVALID.into());
        }
    }
    Ok(())
}

fn verify_registered(
    tree: &Value,
    owned: &[Value],
    selected: &bundle::Bundle,
) -> Result<usize, String> {
    let rows = owned
        .iter()
        .filter(|row| row["sha256"] == selected.hash)
        .collect::<Vec<_>>();
    if rows.len() != selected.checks.len()
        || selected.checks.iter().any(|check| {
            rows.iter()
                .filter(|row| {
                    row["event"] == check.event
                        && tree["hooks"][check.event]
                            [row["index"].as_u64().unwrap_or(u64::MAX) as usize]
                            == check.group
                })
                .count()
                != 1
        })
    {
        return Err("所选 Echo 运行包注册不完整或发生变化".into());
    }
    Ok(rows.len())
}

fn verified_selection(engine: &Engine, settings: &Value) -> Result<(Value, Value, usize), String> {
    scoped_home(engine)?;
    let (root, hash, manifest) = selected(engine, settings)?;
    let command_path = manifest["pythonPath"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or(INVALID)?;
    let declared = bundle::Bundle {
        hash: hash.clone(),
        checks: bundle::registrations(&manifest, &root, &hash, command_path)?,
    };
    let hooks = read_optional(&engine.codex_home, HOOKS)?;
    let tree = parse(hooks.as_deref(), json!({}))?;
    let owned = settings["owned"].as_array().ok_or(INVALID)?;
    verify_owned(&tree, owned)?;
    let count = verify_registered(&tree, owned, &declared)?;
    Ok((binding(&hash, &manifest), manifest, count))
}

fn new_binding_for(
    engine: &Engine,
    settings: &Value,
    binding: &Value,
) -> Result<bundle::Bundle, String> {
    let active = bundle::load(engine, binding, &settings["workdirAdapters"])?.ok_or(INVALID)?;
    let hooks = read_optional(&engine.codex_home, HOOKS)?;
    let tree = parse(hooks.as_deref(), json!({}))?;
    verify_registered(&tree, settings["owned"].as_array().ok_or(INVALID)?, &active)?;
    Ok(active)
}

pub(super) fn new_binding(
    engine: &Engine,
) -> Result<(Value, Value, Option<bundle::Bundle>), String> {
    let (before, settings) = read_settings(engine)?;
    let settings = if before.is_none()
        && engine.runtime.version() == ENGINE
        && bundle::has_bundled_python(engine)
    {
        import_bundle_inner(engine, CURRENT_VERSION, before, settings, Some(true))?;
        read_settings(engine)?.1
    } else if settings["enabled"] == true {
        let (binding, manifest, _) = verified_selection(engine, &settings)?;
        match adapter(&manifest, engine.runtime.version())? {
            Adapter::Current => {
                let active = new_binding_for(engine, &settings, &binding)?;
                return Ok((settings, binding, Some(active)));
            }
            Adapter::Upgrade(version) => {
                import_bundle_inner(engine, version, before, settings, None)?;
                read_settings(engine)?.1
            }
        }
    } else {
        settings
    };
    if settings["enabled"] == true {
        let (binding, manifest, _) = verified_selection(engine, &settings)?;
        if adapter(&manifest, engine.runtime.version())? != Adapter::Current {
            return Err(UNKNOWN_ADAPTER.into());
        }
        let active = new_binding_for(engine, &settings, &binding)?;
        Ok((settings, binding, Some(active)))
    } else {
        Ok((settings, Value::Null, None))
    }
}

pub(crate) fn status(engine: &Engine) -> Result<Value, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| INVALID)?;
    status_inner(engine)
}

fn status_inner(engine: &Engine) -> Result<Value, String> {
    let (before, settings) = read_settings(engine)?;
    let selected = verified_selection(engine, &settings);
    let mut result = json!({
        "enabled":settings["enabled"], "available":false,"registeredChecks":0,
        "engineVersion":engine.runtime.version(),"checks":[],
        "limitation":"注册状态不代表已触发检查。会话结束检查保持审计模式。"
    });
    if let Some(hash) = settings.get("selectedSha256") {
        result["selectedSha256"] = hash.clone();
    }
    match selected {
        Ok((selected, manifest, count)) => {
            result["registeredChecks"] = count.into();
            result["engineVersion"] = selected["engineVersion"].clone();
            result["checks"] = check_summary(selected["adapterVersion"].as_u64().ok_or(INVALID)?);
            match adapter(&manifest, engine.runtime.version()) {
                Ok(Adapter::Current) => match new_binding_for(engine, &settings, &selected) {
                    Ok(_) => result["available"] = true.into(),
                    Err(reason) => result["unavailableReason"] = reason.into(),
                },
                Ok(Adapter::Upgrade(_)) => {
                    result["upgradePending"] = true.into();
                    result["unavailableReason"] = if settings["enabled"] == true {
                        "所选运行包已核对，将在首次新建会话时自动更新。"
                    } else {
                        "所选运行包已核对，将在重新启用时自动更新。"
                    }
                    .into();
                }
                Err(reason) => result["unavailableReason"] = reason.into(),
            }
        }
        Err(reason) => {
            result["unavailableReason"] = if before.is_none()
                && engine.runtime.version() == ENGINE
                && bundle::has_bundled_python(engine)
            {
                "尚未导入固定运行包，将在首次新建会话时自动准备。".into()
            } else {
                reason.into()
            };
        }
    }
    Ok(result)
}

fn check_summary(version: u64) -> Value {
    let checks = bundle::checks(version);
    let rows = [
        ("push", "推送内容脱敏", ""),
        ("roadmap", "完成依据提醒", ""),
        ("cross-project", if version == CURRENT_VERSION { "敏感路径检查" } else { "跨项目写检查" }, ""),
        ("skill-entry", "技能入口检查", ""),
        ("correction", "纠错计数", ""),
        ("closeout", "收尾证据审计", ""),
        ("source", "来源核对审计", ""),
        ("language", "中文比例审计", ""),
        ("self-claim", "执行派发判定", "须核对现行业务规则"),
        ("capture", "知识捕获路由提醒", "原生工具匹配未验证"),
        ("zhifa", "知发流程提醒", "旧业务规则须单独裁决"),
        ("sync", "规则与知识库同步审计", "原全量工程检查尚未迁移"),
        ("token-inline", "第三方用量记录", "原终端共享队列保持隔离"),
        ("token-status", "第三方状态栏", "原终端状态栏未迁入"),
    ];
    Value::Array(
        rows.iter()
            .map(|(id, label, reason)| {
                if checks
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|check| check["id"] == *id)
                {
                    json!({"id":id,"label":label,"state":"current"})
                } else {
                    json!({"id":id,"label":label,"state":"pending","reason":reason})
                }
            })
            .collect(),
    )
}

pub(crate) fn check_source(engine: &Engine) -> Result<Value, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| INVALID)?;
    let (_, settings) = read_settings(engine)?;
    let (_, hash, manifest) = selected(engine, &settings)?;
    let source_root = engine.runtime.resources().join("echo/hook-sources");
    let sources = manifest["sources"].as_object().ok_or(INVALID)?;
    let mut files = Vec::new();
    let mut changed = false;
    for (relative, expected) in sources {
        let source = read_scoped(&source_root, Path::new(relative), MAX_SOURCE)
            .map_err(|_| format!("无法读取随包 Echo 检查来源：{relative}"))?;
        let actual = bundle::digest(&source);
        let differs = expected != &actual;
        changed |= differs;
        files.push(json!({"path":relative,"expectedSha256":expected,"actualSha256":actual,"changed":differs}));
    }
    Ok(json!({"selectedSha256":hash,"changed":changed,"files":files}))
}

pub(crate) fn set_enabled(engine: &Engine, enabled: bool) -> Result<Value, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| INVALID)?;
    scoped_home(engine)?;
    let (before, mut settings) = read_settings(engine)?;
    if enabled {
        let (binding, manifest, _) = verified_selection(engine, &settings)?;
        match adapter(&manifest, engine.runtime.version())? {
            Adapter::Current => {
                new_binding_for(engine, &settings, &binding)?;
            }
            Adapter::Upgrade(version) => {
                import_bundle_inner(engine, version, before, settings, Some(true))?;
                return status_inner(engine);
            }
        }
    }
    settings["enabled"] = enabled.into();
    write_config(&engine.app_data, SETTINGS, &settings, before.as_deref())?;
    status_inner(engine)
}

pub(crate) fn import_bundle(engine: &Engine, version: u64) -> Result<Value, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| INVALID)?;
    let (before, settings) = read_settings(engine)?;
    import_bundle_inner(engine, version, before, settings, None)?;
    let _ = prune_obsolete_locked(engine);
    status_inner(engine)
}

pub(crate) fn prune_obsolete(engine: &Engine) -> Result<usize, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| INVALID)?;
    prune_obsolete_locked(engine)
}

fn prune_obsolete_locked(engine: &Engine) -> Result<usize, String> {
    prune_obsolete_at(
        &engine.app_data,
        &engine.codex_home,
        engine.runtime.version(),
    )
}

fn active_hook_hashes(app_data: &Path, settings: &Value, engine_version: &str) -> HashSet<String> {
    let mut keep = HashSet::new();
    let adapters = settings.get("workdirAdapters").and_then(Value::as_object);
    let mut add = |hash: &str| {
        if valid_hash(hash) {
            keep.insert(hash.to_owned());
            if let Some(mapped) = adapters
                .and_then(|map| map.get(hash))
                .and_then(Value::as_str)
                .filter(|v| valid_hash(v))
            {
                keep.insert(mapped.to_owned());
            }
        }
    };
    if let Some(selected) = settings.get("selectedSha256").and_then(Value::as_str) {
        add(selected);
    }
    if let Ok(Some(bytes)) = read_optional(app_data, "codex-managed-conversation-links.json") {
        if let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) {
            let items: Vec<&Value> = match &parsed {
                Value::Array(arr) => arr.iter().collect(),
                Value::Object(obj) => match obj.get("threads") {
                    Some(Value::Array(arr)) => arr.iter().collect(),
                    Some(Value::Object(map)) => map.values().collect(),
                    _ => obj.values().collect(),
                },
                _ => Vec::new(),
            };
            for link in items {
                let Some(binding) = link.get("echoHooks").and_then(Value::as_object) else {
                    continue;
                };
                if binding.get("engineVersion").and_then(Value::as_str) != Some(engine_version) {
                    continue;
                }
                if let Some(hash) = binding.get("sha256").and_then(Value::as_str) {
                    add(hash);
                }
            }
        }
    }
    keep
}

fn prune_obsolete_at(
    app_data: &Path,
    codex_home: &Path,
    engine_version: &str,
) -> Result<usize, String> {
    if codex_home != app_data.join("codex")
        || dunce::canonicalize(codex_home).ok().as_deref() != Some(codex_home)
    {
        return Ok(0);
    }
    let Some(settings_before) = read_optional(app_data, SETTINGS)? else {
        return Ok(0);
    };
    let mut settings = parse(Some(&settings_before), json!({"enabled":false,"owned":[]}))?;
    let owned = settings["owned"].as_array().ok_or(INVALID)?;
    if owned.is_empty() {
        return Ok(0);
    }
    let keep = active_hook_hashes(app_data, &settings, engine_version);
    if keep.is_empty() {
        return Ok(0);
    }
    let stale_count = owned
        .iter()
        .filter(|row| {
            row["sha256"]
                .as_str()
                .is_none_or(|hash| !keep.contains(hash))
        })
        .count();
    if stale_count == 0 {
        return Ok(0);
    }
    let Some(hooks_before) = read_optional(codex_home, HOOKS)? else {
        return Ok(0);
    };
    let tree = parse(Some(&hooks_before), json!({"hooks":{}}))?;
    verify_owned(&tree, owned)?;

    let mut owned_by_slot: BTreeMap<(&str, usize), &Value> = BTreeMap::new();
    for row in owned {
        let event = row["event"].as_str().ok_or(INVALID)?;
        let index = row["index"]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or(INVALID)?;
        owned_by_slot.insert((event, index), row);
    }

    let mut new_tree_hooks = serde_json::Map::new();
    let mut new_raw_events: BTreeMap<String, Box<RawValue>> = BTreeMap::new();
    let mut new_owned: Vec<Value> = Vec::new();
    let raw_root: BTreeMap<String, Box<RawValue>> =
        serde_json::from_slice(&hooks_before).map_err(|_| INVALID)?;

    for (event, groups) in tree["hooks"].as_object().ok_or(INVALID)? {
        let arr = groups.as_array().ok_or(INVALID)?;
        let mut kept_groups: Vec<Value> = Vec::new();
        let mut kept_raw_groups: Vec<Box<RawValue>> = Vec::new();
        for (old_idx, group) in arr.iter().enumerate() {
            if let Some(row) = owned_by_slot.get(&(event.as_str(), old_idx)) {
                let hash = row["sha256"].as_str().ok_or(INVALID)?;
                if !keep.contains(hash) {
                    continue;
                }
                let new_idx = kept_groups.len();
                let command = row["command"].as_str().ok_or(INVALID)?;
                let ordered =
                    String::from_utf8(ordered_definition(group, command)?).map_err(|_| INVALID)?;
                kept_raw_groups.push(RawValue::from_string(ordered).map_err(|_| INVALID)?);
                kept_groups.push(group.clone());
                let mut updated = (*row).clone();
                updated["index"] = (new_idx as u64).into();
                new_owned.push(updated);
            } else {
                let raw = serde_json::value::to_raw_value(group).map_err(|_| INVALID)?;
                kept_raw_groups.push(raw);
                kept_groups.push(group.clone());
            }
        }
        if !kept_groups.is_empty() {
            new_tree_hooks.insert(event.clone(), Value::Array(kept_groups));
            new_raw_events.insert(
                event.clone(),
                serde_json::value::to_raw_value(&kept_raw_groups).map_err(|_| INVALID)?,
            );
        }
    }

    let mut rebuilt_root = raw_root;
    rebuilt_root.insert(
        "hooks".into(),
        serde_json::value::to_raw_value(&new_raw_events).map_err(|_| INVALID)?,
    );
    let new_tree = json!({"hooks": new_tree_hooks});
    verify_owned(&new_tree, &new_owned)?;

    settings["owned"] = Value::Array(new_owned);
    if let Some(adapters) = settings
        .get_mut("workdirAdapters")
        .and_then(Value::as_object_mut)
    {
        adapters.retain(|orig, mapped| {
            keep.contains(orig)
                && mapped
                    .as_str()
                    .is_some_and(|target| keep.contains(target))
        });
    }

    write_config(
        codex_home,
        HOOKS,
        &rebuilt_root,
        Some(hooks_before.as_slice()),
    )?;
    write_config(
        app_data,
        SETTINGS,
        &settings,
        Some(settings_before.as_slice()),
    )?;
    Ok(stale_count)
}

fn import_bundle_inner(
    engine: &Engine,
    version: u64,
    settings_before: Option<Vec<u8>>,
    mut settings: Value,
    enable: Option<bool>,
) -> Result<(), String> {
    scoped_home(engine)?;
    if engine.runtime.version() != ENGINE {
        return Err("需要当前版本的内置 Codex 引擎".into());
    }
    let inputs = FixedInputs::load()?;
    let frozen = inputs.sources(version)?;
    let sources: BTreeMap<String, String> =
        serde_json::from_str(frozen.get()).map_err(|_| INVALID)?;
    let hooks_before = read_optional(&engine.codex_home, HOOKS)?;
    let mut tree = parse(hooks_before.as_deref(), json!({}))?;
    let owned = settings["owned"].as_array_mut().ok_or(INVALID)?;
    verify_owned(&tree, owned)?;

    let (_, python) = bundle::bundled_python(engine)?;
    let python = dunce::canonicalize(python).map_err(|_| INVALID)?;
    let bash = cfg!(windows).then(|| {
        engine
            .runtime
            .resources()
            .join("git-runtime/win32-x64/usr/bin/bash.exe")
    });
    let source_root = engine.runtime.resources().join("echo/hook-sources");
    let mut files = BTreeMap::from([
        (
            "runner.py".to_owned(),
            inputs.runner(version).as_bytes().to_vec(),
        ),
        ("bin/python3".to_owned(), wrapper(&python)?),
    ]);
    for (relative, expected) in &sources {
        let source = read_scoped(&source_root, Path::new(relative), MAX_SOURCE)
            .map_err(|_| format!("无法读取随包 Echo 检查来源：{relative}"))?;
        if bundle::digest(&source) != *expected {
            return Err(format!("随包 Echo 固定来源摘要不符：{relative}"));
        }
        files.insert(format!("source/{relative}"), source);
        files.insert(
            format!("adapted/{relative}"),
            inputs
                .adapted
                .get(relative)
                .ok_or(INVALID)?
                .as_bytes()
                .to_vec(),
        );
    }
    let manifest = Manifest {
        adapter_version: version,
        engine_version: ENGINE,
        python_path: &python,
        bash_path: bash.as_deref(),
        sources: frozen,
        files: files
            .iter()
            .map(|(name, bytes)| (name.clone(), bundle::digest(bytes)))
            .collect(),
        checks: &inputs.checks[version as usize - 1],
    };
    let raw = serde_json::to_vec_pretty(&manifest).map_err(|_| INVALID)?;
    let hash = bundle::digest(&raw);
    let root =
        crate::profile::safe_subdir(&engine.app_data, "echo-hook-packages").map_err(|_| INVALID)?;
    let directory = root.join(&hash);
    install(&root, &directory, &hash, version, &files, &raw)?;
    let manifest = bundle::load_manifest(&directory, &hash, version, ENGINE)?;
    let checks = bundle::registrations(&manifest, &directory, &hash, &python)?;
    let changed = register(
        &mut tree,
        owned,
        &bundle::Bundle {
            hash: hash.clone(),
            checks,
        },
        &directory,
    )?;
    if changed {
        let ordered_hooks = ordered_hooks(&tree, hooks_before.as_deref())?;
        write_config(
            &engine.codex_home,
            HOOKS,
            &ordered_hooks,
            hooks_before.as_deref(),
        )?;
    }
    settings["selectedSha256"] = hash.into();
    if let Some(enable) = enable {
        settings["enabled"] = enable.into();
    }
    write_config(
        &engine.app_data,
        SETTINGS,
        &settings,
        settings_before.as_deref(),
    )
}

fn install(
    root: &Path,
    directory: &Path,
    hash: &str,
    version: u64,
    files: &BTreeMap<String, Vec<u8>>,
    raw: &[u8],
) -> Result<(), String> {
    match fs::symlink_metadata(directory) {
        Ok(_) => return bundle::load_manifest(directory, hash, version, ENGINE).map(|_| ()),
        Err(err) if err.kind() == ErrorKind::NotFound => (),
        Err(_) => return Err(INVALID.into()),
    }
    let temporary = tempfile::tempdir_in(root).map_err(|_| INVALID)?;
    for (relative, bytes) in files {
        let target = temporary.path().join(relative);
        fs::create_dir_all(target.parent().ok_or(INVALID)?).map_err(|_| INVALID)?;
        fs::write(&target, bytes).map_err(|_| INVALID)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let executable = relative == "bin/python3"
                || relative.starts_with("adapted/") && relative.ends_with(".sh");
            fs::set_permissions(
                &target,
                fs::Permissions::from_mode(if executable { 0o500 } else { 0o400 }),
            )
            .map_err(|_| INVALID)?;
        }
    }
    fs::write(temporary.path().join("manifest.json"), raw).map_err(|_| INVALID)?;
    bundle::load_manifest(temporary.path(), hash, version, ENGINE)?;
    fs::rename(temporary.path(), directory).map_err(|_| INVALID.into())
}

fn register(
    tree: &mut Value,
    owned: &mut Vec<Value>,
    selected: &bundle::Bundle,
    directory: &Path,
) -> Result<bool, String> {
    if owned.iter().any(|row| row["sha256"] == selected.hash) {
        verify_registered(tree, owned, selected)?;
        return Ok(false);
    }
    if tree.get("hooks").is_none() {
        tree["hooks"] = json!({});
    }
    let entries = tree["hooks"].as_object_mut().ok_or(INVALID)?;
    let directory_text = directory.to_str().ok_or(INVALID)?;
    let mut recovered = Vec::new();
    for (event, groups) in entries.iter() {
        for (index, group) in groups.as_array().into_iter().flatten().enumerate() {
            if selected
                .checks
                .iter()
                .any(|check| check.event == event && check.group == *group)
            {
                recovered.push(owned_row(&selected.hash, event, index, group)?);
            } else if group["hooks"].as_array().into_iter().flatten().any(|hook| {
                hook["command"].as_str().is_some_and(|command| {
                    command.contains(directory_text) || command.contains(&selected.hash)
                })
            }) {
                return Err("遗留 Echo 运行包登记发生变化，无法恢复".into());
            }
        }
    }
    if !recovered.is_empty() {
        verify_owned(tree, &recovered)?;
        verify_registered(tree, &recovered, selected)?;
        if recovered.iter().any(|new| {
            owned
                .iter()
                .any(|old| new["event"] == old["event"] && new["index"] == old["index"])
        }) {
            return Err(INVALID.into());
        }
        owned.extend(recovered);
        return Ok(false);
    }
    for check in &selected.checks {
        let groups = entries
            .entry(check.event)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or(INVALID)?;
        owned.push(owned_row(
            &selected.hash,
            check.event,
            groups.len(),
            &check.group,
        )?);
        groups.push(check.group.clone());
    }
    Ok(true)
}

fn owned_row(hash: &str, event: &str, index: usize, group: &Value) -> Result<Value, String> {
    let command = group["hooks"][0]["command"].as_str().ok_or(INVALID)?;
    Ok(
        json!({"sha256":hash,"event":event,"index":index,"command":command,"definitionSha256":definition_digest(group, command)?}),
    )
}

fn ordered_hooks(
    tree: &Value,
    before: Option<&[u8]>,
) -> Result<BTreeMap<String, Box<RawValue>>, String> {
    type RawObject = BTreeMap<String, Box<RawValue>>;
    let mut root: RawObject = before
        .map(serde_json::from_slice)
        .transpose()
        .map_err(|_| INVALID)?
        .unwrap_or_default();
    let mut events: RawObject = root
        .get("hooks")
        .map(|value| serde_json::from_str(value.get()))
        .transpose()
        .map_err(|_| INVALID)?
        .unwrap_or_default();
    for (name, groups) in tree["hooks"].as_object().ok_or(INVALID)? {
        let previous = events.get(name);
        if let Some(previous) = previous {
            let old: Value = serde_json::from_str(previous.get()).map_err(|_| INVALID)?;
            if old == *groups {
                continue;
            }
        }
        let mut raw_groups: Vec<Box<RawValue>> = previous
            .map(|value| serde_json::from_str(value.get()))
            .transpose()
            .map_err(|_| INVALID)?
            .unwrap_or_default();
        for group in groups
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .skip(raw_groups.len())
        {
            let command = group["hooks"][0]["command"].as_str().ok_or(INVALID)?;
            let ordered =
                String::from_utf8(ordered_definition(group, command)?).map_err(|_| INVALID)?;
            raw_groups.push(RawValue::from_string(ordered).map_err(|_| INVALID)?);
        }
        events.insert(
            name.clone(),
            serde_json::value::to_raw_value(&raw_groups).map_err(|_| INVALID)?,
        );
    }
    root.insert(
        "hooks".into(),
        serde_json::value::to_raw_value(&events).map_err(|_| INVALID)?,
    );
    Ok(root)
}

fn write_config(
    root: &Path,
    name: &str,
    content: &impl Serialize,
    expected: Option<&[u8]>,
) -> Result<(), String> {
    let raw = serde_json::to_vec_pretty(content).map_err(|_| INVALID)?;
    if raw.len() > MAX_CONFIG || dunce::canonicalize(root).ok().as_deref() != Some(root) {
        return Err(INVALID.into());
    }
    let mut file = tempfile::NamedTempFile::new_in(root).map_err(|_| INVALID)?;
    file.write_all(&raw)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| INVALID)?;
    if read_optional(root, name)?.as_deref() != expected {
        return Err("Echo 检查设置发生并发变化，请重试".into());
    }
    let target = root.join(name);
    let result = if expected.is_some() {
        file.persist(target)
    } else {
        file.persist_noclobber(target)
    };
    result.map(|_| ()).map_err(|_| INVALID.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_recognized_adapter_bytes_qualify_for_automatic_upgrade() {
        #[cfg(windows)]
        let python = Path::new(r"C:\fixture\python.exe");
        #[cfg(not(windows))]
        let python = Path::new("/fixture/python3");
        let inputs = FixedInputs::load().unwrap();
        let sources: Value = serde_json::from_str(inputs.sources(2).unwrap().get()).unwrap();
        let mut files: BTreeMap<String, String> = sources
            .as_object()
            .unwrap()
            .keys()
            .map(|name| {
                (
                    format!("adapted/{name}"),
                    bundle::digest(inputs.adapted[name].as_bytes()),
                )
            })
            .collect();
        files.insert("runner.py".into(), PRE_WORKDIR_RUNNER.into());
        files.insert(
            format!("adapted/{CROSS_PROJECT}"),
            PRE_WORKDIR_CROSS_PROJECT.into(),
        );
        files.insert(
            "bin/python3".into(),
            bundle::digest(&wrapper(python).unwrap()),
        );
        let mut manifest = json!({"adapterVersion":2,"engineVersion":ENGINE,"pythonPath":python,"sources":sources,"files":files});
        assert_eq!(adapter(&manifest, ENGINE), Ok(Adapter::Upgrade(CURRENT_VERSION)));
        manifest["files"]["adapted/scripts/shared/pretool-skill-entry-check.sh"] =
            "a".repeat(64).into();
        assert_eq!(adapter(&manifest, ENGINE), Err(UNKNOWN_ADAPTER.into()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires fixed candidate runtime resources and a read-only legacy package fixture"]
    fn native_new_conversation_upgrades_known_package_and_uses_only_new_binding() {
        let resource_root =
            std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("fixed candidate resources");
        let source = dunce::canonicalize(
            std::env::var_os("WORKBENCH_TEST_ECHO_UPGRADE_PACKAGE")
                .expect("read-only known package fixture"),
        )
        .unwrap();
        let old_hash = source.file_name().unwrap().to_str().unwrap();
        let native = crate::codex::Runtime::load(Path::new(&resource_root)).unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let scratch_root = dunce::canonicalize(scratch.path()).unwrap();
        let codex_home = crate::profile::safe_subdir(&scratch_root, "codex").unwrap();
        let home = crate::profile::safe_subdir(&scratch_root, "home").unwrap();
        let manifest = bundle::load_manifest(&source, old_hash, 2, ENGINE).unwrap();
        assert_eq!(adapter(&manifest, ENGINE), Ok(Adapter::Upgrade(CURRENT_VERSION)));
        let legacy_bytes = fs::read(source.join("manifest.json")).unwrap();
        let old = scratch_root.join("echo-hook-packages").join(old_hash);
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("manifest.json"), &legacy_bytes).unwrap();
        for relative in manifest["files"].as_object().unwrap().keys() {
            let target = old.join(relative);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::copy(source.join(relative), target).unwrap();
        }
        let python = Path::new(manifest["pythonPath"].as_str().unwrap());
        let old_selected = bundle::Bundle {
            hash: old_hash.into(),
            checks: bundle::registrations(&manifest, &old, old_hash, python).unwrap(),
        };
        let mut tree = json!({});
        let mut owned = Vec::new();
        assert!(register(&mut tree, &mut owned, &old_selected, &old).unwrap());
        write_config(
            &codex_home,
            HOOKS,
            &ordered_hooks(&tree, None).unwrap(),
            None,
        )
        .unwrap();
        let settings = json!({"enabled":false,"selectedSha256":old_hash,"owned":owned});
        write_config(&scratch_root, SETTINGS, &settings, None).unwrap();
        let provider = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        fs::write(codex_home.join("config.toml"), format!(
            "[model_providers.fixture]\nname=\"Offline fixture\"\nbase_url=\"http://{}/v1\"\nwire_api=\"responses\"\nrequires_openai_auth=false\n", provider.local_addr().unwrap()
        )).unwrap();
        let engine = Engine {
            runtime: native,
            app_data: scratch_root.clone(),
            codex_home,
            home: home.clone(),
            connection: std::sync::Mutex::new(None),
        };
        let server = engine.server().unwrap();
        let cwd = home.to_str().unwrap();
        let mut disabled = json!({});
        let unbound = super::super::configure_new(&engine, &server, cwd, &mut disabled).unwrap();
        assert!(unbound.is_null());
        assert_eq!(read_settings(&engine).unwrap().1, settings);
        assert!(disabled["hooks.state"]
            .as_object()
            .unwrap()
            .values()
            .all(|state| state["enabled"] == false));

        let before = read_settings(&engine).unwrap().0;
        let mut enabled = settings;
        enabled["enabled"] = true.into();
        write_config(&scratch_root, SETTINGS, &enabled, before.as_deref()).unwrap();
        assert_eq!(status(&engine).unwrap()["upgradePending"], true);
        assert_eq!(read_settings(&engine).unwrap().1, enabled);
        let mut config = json!({});
        let selected = super::super::configure_new(&engine, &server, cwd, &mut config).unwrap();
        let new_hash = selected["sha256"].as_str().unwrap();
        assert_ne!(new_hash, old_hash);
        let updated = read_settings(&engine).unwrap().1;
        assert_eq!(updated["selectedSha256"], new_hash);
        assert_eq!(fs::read(old.join("manifest.json")).unwrap(), legacy_bytes);
        assert_eq!(selected["adapterVersion"], CURRENT_VERSION);
        assert_eq!(config["hooks.state"].as_object().unwrap().len(), 14);
        for owned in updated["owned"].as_array().unwrap() {
            let native_event = match owned["event"].as_str().unwrap() {
                "PreToolUse" => "pre_tool_use",
                "UserPromptSubmit" => "user_prompt_submit",
                "Stop" => "stop",
                _ => unreachable!(),
            };
            let key = format!(
                "{}:{native_event}:{}:0",
                engine.codex_home.join(HOOKS).display(),
                owned["index"]
            );
            assert_eq!(
                config["hooks.state"][key]["enabled"],
                owned["sha256"] == new_hash
            );
        }
        let current = bundle::load(&engine, &selected, &Value::Null).unwrap().unwrap();
        assert_eq!(current.checks.len(), 3);
        assert!(current.checks.iter().all(|check| check.event == "PreToolUse"));
    }

    #[test]
    fn bundled_input_order_matches_old_package_identity() {
        let inputs = FixedInputs::load().unwrap();
        assert_eq!(
            bundle::digest(inputs.sources(1).unwrap().get().as_bytes()),
            "47dc9617a0a6250a7f50163bc643e7d9a350ae421a048a9879f7fb0282c1df43"
        );
        assert_eq!(
            bundle::digest(inputs.sources(2).unwrap().get().as_bytes()),
            "ebd2ea90949fa13995c5a68ba10ba5ac1c77a005f72afdf4db3cf03ee18ede10"
        );
        assert!(
            inputs.adapted["scripts/shared/pretool-cross-project-check.sh"]
                .contains("ECHO_CONVERSATION_CWD")
        );
    }

    #[test]
    fn registration_recovers_after_settings_write_failure_and_preserves_other_hooks() {
        let registered =
            json!({"hooks":[{"type":"command","command":"fixed-frozen-check","timeout":30}]});
        let separate =
            json!({"hooks":[{"type":"command","command":"separate-check","timeout":10}]});
        let bundle = bundle::Bundle {
            hash: "a".repeat(64),
            checks: vec![bundle::Registration {
                event: "Stop",
                group: registered.clone(),
            }],
        };
        let directory = Path::new("/isolated/echo-hook-packages/a");
        let mut tree = json!({"hooks":{"Stop":[separate]}});
        let mut owned = Vec::new();
        assert!(register(&mut tree, &mut owned, &bundle, directory).unwrap());
        assert_eq!(tree["hooks"]["Stop"], json!([separate, registered]));
        let prior = br#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"separate-check","timeout":10}]}]}}"#;
        let ordered = serde_json::to_string(&ordered_hooks(&tree, Some(prior)).unwrap()).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&ordered).unwrap(), tree);
        assert!(
            ordered.contains(r#"{"type":"command","command":"fixed-frozen-check","timeout":30}"#)
        );
        assert!(!register(&mut tree, &mut Vec::new(), &bundle, directory).unwrap());
        assert!(!register(&mut tree, &mut owned, &bundle, directory).unwrap());
        tree["hooks"]["Stop"][1]["hooks"][0]["command"] = "tampered".into();
        assert!(verify_owned(&tree, &owned).is_err());
    }

    #[test]
    fn prune_obsolete_removes_dead_packages_and_preserves_active_and_custom_hooks() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = dunce::canonicalize(dir.path()).unwrap();
        let codex_home = app_data.join("codex");
        fs::create_dir_all(&codex_home).unwrap();

        let dead_old_engine = "1".repeat(64);
        let dead_orphan = "2".repeat(64);
        let active_selected = "3".repeat(64);
        let active_session = "4".repeat(64);

        let custom = json!({"hooks":[{"type":"command","command":"user-custom-hook","timeout":10}]});
        let g_dead1 = json!({"matcher":"Bash","hooks":[{"type":"command","command":"dead-old-engine","timeout":30}]});
        let g_dead2 = json!({"matcher":"Bash","hooks":[{"type":"command","command":"dead-orphan","timeout":30}]});
        let g_sel = json!({"matcher":"Bash","hooks":[{"type":"command","command":"active-selected","timeout":30}]});
        let g_sess = json!({"hooks":[{"type":"command","command":"active-session","timeout":30}]});
        let g_dead_stop = json!({"hooks":[{"type":"command","command":"dead-stop","timeout":30}]});

        let tree = json!({
            "hooks": {
                "PreToolUse": [g_dead1, custom, g_dead2, g_sel],
                "Stop": [g_dead_stop],
                "UserPromptSubmit": [g_sess]
            }
        });
        let owned = vec![
            owned_row(&dead_old_engine, "PreToolUse", 0, &g_dead1).unwrap(),
            owned_row(&dead_orphan, "PreToolUse", 2, &g_dead2).unwrap(),
            owned_row(&active_selected, "PreToolUse", 3, &g_sel).unwrap(),
            owned_row(&dead_old_engine, "Stop", 0, &g_dead_stop).unwrap(),
            owned_row(&active_session, "UserPromptSubmit", 0, &g_sess).unwrap(),
        ];
        let settings = json!({
            "enabled": true,
            "selectedSha256": active_selected,
            "owned": owned
        });
        let links = json!([
            {"threadId": "t-old", "echoHooks": {"sha256": dead_old_engine, "engineVersion": "0.163.0", "adapterVersion": 2}},
            {"threadId": "t-live", "echoHooks": {"sha256": active_session, "engineVersion": "0.169.1", "adapterVersion": 2}}
        ]);

        fs::write(codex_home.join(HOOKS), serde_json::to_vec_pretty(&tree).unwrap()).unwrap();
        fs::write(app_data.join(SETTINGS), serde_json::to_vec_pretty(&settings).unwrap()).unwrap();
        fs::write(
            app_data.join("codex-managed-conversation-links.json"),
            serde_json::to_vec_pretty(&links).unwrap(),
        )
        .unwrap();

        let removed = prune_obsolete_at(&app_data, &codex_home, "0.169.1").unwrap();
        assert_eq!(removed, 3);

        let after_hooks: Value = serde_json::from_slice(&fs::read(codex_home.join(HOOKS)).unwrap()).unwrap();
        let after_settings: Value = serde_json::from_slice(&fs::read(app_data.join(SETTINGS)).unwrap()).unwrap();
        let after_owned = after_settings["owned"].as_array().unwrap();

        assert_eq!(after_hooks["hooks"]["PreToolUse"], json!([custom, g_sel]));
        assert!(after_hooks["hooks"].get("Stop").is_none());
        assert_eq!(after_hooks["hooks"]["UserPromptSubmit"], json!([g_sess]));
        assert_eq!(after_owned.len(), 2);
        assert_eq!(after_owned[0]["sha256"], active_selected);
        assert_eq!(after_owned[0]["index"], 1);
        assert_eq!(after_owned[1]["sha256"], active_session);
        assert_eq!(after_owned[1]["index"], 0);
        verify_owned(&after_hooks, after_owned).unwrap();

        // 幂等：再次调用返回 0
        assert_eq!(prune_obsolete_at(&app_data, &codex_home, "0.169.1").unwrap(), 0);
    }
}
