use crate::{
    backend::Engine,
    file_identity::{identify, matches_directory, open_read_only},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{ErrorKind, Read},
    path::{Component, Path},
};

const MAX_RULES: usize = 256 * 1024;
const BUNDLED: &str = "echo-workflow:portable-v1/config/AGENTS.md";
const WORKFLOW_MANIFEST: &str = "5848f48d523ce274c879fa1e1d8a6ae23e077260418b60c80bf170fe6a3f4b26";
const PREVIOUS_BUNDLED_RULE: &str = "0d029a6093c35531e4c8d86bc2c8e7a8287941cf2c3b70090905a696c5339b2b";
const BUNDLED_MANIFEST_BYTES: &[u8] =
    include_bytes!("../../../../resources/echo-workflow-sources/manifest.json");
const BUNDLED_RULE_BYTES: &[u8] =
    include_bytes!("../../../../resources/echo-workflow-sources/config/AGENTS.md");
const KERNEL: &str = "# 一、通用核（双端共用）";
const MECHANISM: &str = "# 二、Codex 端机制层";
const INVALID: &str = "Echo 绑定的版本包缺失、损坏或来源未登记";
const RULE_SETTINGS: &str = "echo-rule-settings.json";
const SOURCE_CONNECTION: &str = "echo-maintenance/connection.json";

// Match the existing Echo adapters byte for byte so retaining a binding does not rewrite it.
const KERNEL_PREFIX: &str = "工作台运行环境仅提供实际引擎工具；本版本包只加载通用核。桌面专属 UI、接单与 Hook 不代表工作台能力；项目 AGENTS 仍由引擎原生读取。\n\n";
const RULES_PREFIX: &str = "以下为固定版本的完整 Echo Codex 规则，包括通用核与 Codex 端机制层。工作台使用独立内置引擎与会话目录；项目 AGENTS 仍由引擎原生读取。\n\n";
const RULES_ENVIRONMENT: &str = r#"

# 工作台执行环境说明（适配版本 2）

发行镜像保留通用规则并记录来源与适配；身份、偏好、知识正文与本机路径以当前使用者明确授权的项目和库为准。发行规则中的维护者路径仅作来源说明，只有用户显式连接源项目后才适用。执行时依据当前引擎实际公布的工具与已加载 Skill。命令、文件操作、任务内子代理使用本会话真实工具；Codex 桌面 UI、独立桌面任务及跨端桥工具只有在本会话实际提供时才可调用。缺失工具或依赖时明确说明，不虚构调用、不把任务内子代理冒充独立桌面任务。

需要现行事项时先按 Echo read-current 入口取得当前索引，再定点读明确事项。工作流程先读取实际 Skill 及其必要引用；技能发现或规则加载不代表依赖可用、流程完成或 Hook 覆盖。

Obsidian 写入由用户在消息中明确提出。按原捕获流程确定分类、关联、目标与预览，取得相应授权后执行受控写入并读回；不因普通回复、项目变化或收尾自动写入。已有同范围授权按原规则持续有效。

电脑 Codex 会话、插件和运行状态与工作台隔离；只有用户主动导入的副本进入工作台。微信桥只有实际连接并绑定当前工作台会话后才构成入口，未连接时不得声称可收发。额度与本地用量分别依据真实来源。

操作检查以实际绑定的 Hook 包与本次触发结果为准；审计、提醒、注册和配置不等于机械拦截。安全边界、范围核对与最终验收仍须按规则执行。
"#;
const RULES_LANGUAGE: &str = "\n\n面向用户的回复、进度和公开思考摘要默认使用简体中文；代码、命令、文件名、URL 与专有名词保持原样。\n";

pub(super) fn instructions(engine: &Engine, link: &Value) -> Result<Option<String>, String> {
    let binding = &link["echo"];
    if binding.is_null() {
        return Ok(None);
    }
    let version = binding["adapterVersion"].as_u64();
    let scope = binding["scope"].as_str();
    if !matches!(
        (version, scope),
        (Some(1), Some("common-kernel")) | (Some(2 | 3), Some("codex-rules"))
    ) {
        return Err("旧会话的 Echo 版本关联无效".into());
    }
    let hash = binding["sha256"]
        .as_str()
        .filter(|hash| valid_hash(hash))
        .ok_or(INVALID)?;
    let (package, kernel, mechanism) = verified_package(engine, hash)?;
    let content = package["content"].as_str().ok_or(INVALID)?;
    let instructions = if scope == Some("common-kernel") {
        format!("{KERNEL_PREFIX}{}", &content[kernel..mechanism])
    } else {
        let language = if version == Some(3) { RULES_LANGUAGE } else { "" };
        format!("{RULES_PREFIX}{content}{RULES_ENVIRONMENT}{language}")
    };
    Ok(Some(instructions))
}

fn verified_package(engine: &Engine, hash: &str) -> Result<(Value, usize, usize), String> {
    if !valid_hash(hash) {
        return Err(INVALID.into());
    }
    let relative = format!("echo-rule-packages/{hash}.json");
    let bytes =
        read_scoped(&engine.app_data, Path::new(&relative), MAX_RULES * 8).map_err(|_| INVALID)?;
    let package: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let content = package["content"]
        .as_str()
        .filter(|text| !text.is_empty() && text.len() <= MAX_RULES)
        .ok_or(INVALID)?;
    let (kernel, mechanism) = sections(content)?;
    if package["adapterVersion"] != 1
        || package["scope"] != "common-kernel"
        || package["sha256"] != hash
        || digest(content.as_bytes()) != hash
        || package["bytes"].as_u64() != Some(content.len() as u64)
        || !package["readAt"].is_string()
        || package["commonKernel"].as_str() != Some(&content[kernel..mechanism])
        || package["sections"]
            != json!({"commonKernel":{"startByte":kernel,"endByte":mechanism},"desktopMechanism":{"startByte":mechanism,"endByte":content.len()}})
    {
        return Err(INVALID.into());
    }
    verify_source(engine, package["sourcePath"].as_str().ok_or(INVALID)?, hash)?;
    Ok((package, kernel, mechanism))
}

pub(crate) fn read_package(engine: &Engine, hash: &str) -> Result<Value, String> {
    let (mut package, _, _) = verified_package(engine, hash)?;
    package.as_object_mut().ok_or(INVALID)?.retain(|key, _| matches!(
        key.as_str(), "adapterVersion" | "scope" | "sourcePath" | "sha256" | "bytes"
            | "readAt" | "sections" | "content" | "commonKernel"
    ));
    Ok(package)
}

fn optional_profile_json(engine: &Engine, relative: &str) -> Result<Value, String> {
    match read_scoped(&engine.app_data, Path::new(relative), MAX_RULES) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "已保存的 Echo 设置无法读取".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Value::Null),
        Err(_) => Err("已保存的 Echo 设置无法读取".into()),
    }
}

fn source_bytes(engine: &Engine) -> Result<(String, Vec<u8>), String> {
    let connection = optional_profile_json(engine, SOURCE_CONNECTION)?;
    if connection.is_null() {
        verify_bundled_source(&digest(BUNDLED_RULE_BYTES))?;
        Ok((BUNDLED.to_owned(), BUNDLED_RULE_BYTES.to_vec()))
    } else {
        let invalid = "Echo 来源目录或文件不可读取";
        let root = connection.as_object().filter(|data| data.len() == 1)
            .and_then(|data| data.get("root")).and_then(Value::as_str)
            .map(Path::new).filter(|root| valid_source_root(root)).ok_or(invalid)?;
        let identity = identify(&open_read_only(root).map_err(|_| invalid)?).map_err(|_| invalid)?;
        if !matches_directory(root, &identity) {
            return Err(invalid.into());
        }
        let relative = Path::new("config/AGENTS.md");
        let bytes = read_scoped(root, relative, MAX_RULES).map_err(|_| invalid)?;
        if !matches_directory(root, &identity)
            || optional_profile_json(engine, SOURCE_CONNECTION)? != connection
        {
            return Err("Echo 来源连接在核对时变化，请重试".into());
        }
        let source = root.join(relative);
        Ok((source.to_str().ok_or(invalid)?.to_owned(), bytes))
    }
}

pub(crate) fn check_source(engine: &Engine) -> Result<Value, String> {
    let (source, content) = source_bytes(engine)?;
    let hash = digest(&content);
    let bytes = content.len();
    let settings = optional_profile_json(engine, RULE_SETTINGS)?;
    if !settings.is_null() && !settings["enabled"].is_boolean() {
        return Err("Echo 配置损坏，无法确认已选版本".into());
    }
    let saved = match settings.get("snapshotSha256") {
        Some(Value::String(value)) if valid_hash(value) => Some(value),
        Some(Value::Null) => None,
        None if settings.is_null() => None,
        _ => return Err("Echo 配置损坏，无法确认已选版本".into()),
    };
    Ok(json!({"sourcePath":source,"sha256":hash,"bytes":bytes,
        "changed":saved != Some(&hash),"snapshotSha256":saved}))
}

pub(crate) fn import_source(engine: &Engine) -> Result<Value, String> {
    let (source, bytes) = source_bytes(engine)?;
    let content = std::str::from_utf8(&bytes).map_err(|_| "Echo 规则必须是 UTF-8 文本")?;
    let hash = digest(&bytes);
    let (kernel, mechanism) = sections(content)?;
    let prior = optional_profile_json(engine, RULE_SETTINGS)?;
    let enabled = if prior.is_null() { false } else {
        prior["enabled"].as_bool().ok_or("Echo 启用状态无效")?
    };
    if source != BUNDLED {
        const HISTORY: &str = "echo-rule-source-history.json";
        let history = optional_profile_json(engine, HISTORY)?;
        let mut paths: Vec<String> = if history.is_null() { vec![] } else {
            serde_json::from_value(history).map_err(|_| INVALID)?
        };
        if paths.iter().any(|path| !registered_path(Path::new(path))) { return Err(INVALID.into()); }
        if !paths.contains(&source) {
            paths.push(source.clone());
            crate::workspace::write_json(&engine.app_data.join(HISTORY), &json!(paths)).map_err(|e| e.to_string())?;
        }
    }
    let root = crate::profile::safe_subdir(&engine.app_data, "echo-rule-packages").map_err(|e| e.to_string())?;
    let path = root.join(format!("{hash}.json"));
    if !path.try_exists().map_err(|e| e.to_string())? {
        let now = time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).map_err(|e| e.to_string())?;
        let pack = json!({"adapterVersion":1,"scope":"common-kernel","sourcePath":source,"sha256":hash,"bytes":bytes.len(),
            "readAt":now,"content":content,"commonKernel":&content[kernel..mechanism],
            "sections":{"commonKernel":{"startByte":kernel,"endByte":mechanism},"desktopMechanism":{"startByte":mechanism,"endByte":bytes.len()}}});
        crate::workspace::write_json(&path, &pack).map_err(|e| e.to_string())?;
    }
    verified_package(engine, &hash)?;
    if source_bytes(engine)? != (source, bytes) { return Err("Echo 来源在读取时已变化，请重新读取".into()); }
    crate::workspace::write_json(&engine.app_data.join(RULE_SETTINGS),
        &json!({"enabled":enabled,"snapshotSha256":hash,"ruleScope":"codex-rules"})).map_err(|e| e.to_string())?;
    Ok(status(engine))
}

pub(crate) fn set_enabled(engine: &Engine, enabled: bool) -> Result<Value, String> {
    let mut state = optional_profile_json(engine, RULE_SETTINGS)?;
    if state.is_null() { state = json!({"enabled":false,"snapshotSha256":null}); }
    if !state["enabled"].is_boolean() { return Err(INVALID.into()); }
    if enabled {
        verified_package(engine, state["snapshotSha256"].as_str().ok_or("请先读取 Echo 规则")?)?;
    }
    state["enabled"] = enabled.into();
    crate::workspace::write_json(&engine.app_data.join(RULE_SETTINGS), &state).map_err(|e| e.to_string())?;
    Ok(status(engine))
}

pub(super) fn binding_for_new(engine: &Engine) -> Result<Value, String> {
    let mut settings = optional_profile_json(engine, RULE_SETTINGS)?;
    if settings.is_null() {
        import_source(engine)?;
        set_enabled(engine, true)?;
        settings = optional_profile_json(engine, RULE_SETTINGS)?;
    }
    if !settings["enabled"].as_bool().ok_or(INVALID)? { return Ok(Value::Null); }
    let hash = settings["snapshotSha256"].as_str().filter(|id| valid_hash(id)).ok_or(INVALID)?;
    let (scope, adapter) = match settings.get("ruleScope") {
        None => ("common-kernel", 1),
        Some(value) if value == "codex-rules" => ("codex-rules", 3),
        _ => return Err(INVALID.into()),
    };
    Ok(json!({"scope":scope,"adapterVersion":adapter,"sha256":hash}))
}

fn valid_source_root(root: &Path) -> bool {
    root.is_absolute() && root.components().all(|part| match part {
        Component::Normal(name) => name.to_str().is_some_and(|name| {
            let lower = name.to_ascii_lowercase();
            !name.starts_with('.') && !lower.contains("credentials") && !lower.contains("secrets")
                && !lower.ends_with(".key") && !lower.ends_with(".pem")
        }),
        Component::Prefix(prefix) => matches!(prefix.kind(), std::path::Prefix::Disk(_)),
        Component::RootDir => true,
        _ => false,
    }) && dunce::canonicalize(root).ok().as_deref() == Some(root)
}

pub(crate) fn status(engine: &Engine) -> Value {
    let fail = |enabled, message: &str| {
        json!({"enabled":enabled,"sourcePath":BUNDLED,"snapshot":null,"error":message})
    };
    let invalid = "Echo 配置损坏，无法确认已选版本";
    let settings: Value = match read_scoped(
        &engine.app_data,
        Path::new(RULE_SETTINGS),
        MAX_RULES,
    ) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => return fail(false, invalid),
        },
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return json!({"enabled":false,"sourcePath":BUNDLED,"snapshot":null});
        }
        Err(_) => return fail(false, invalid),
    };
    let Some(enabled) = settings["enabled"].as_bool() else {
        return fail(false, invalid);
    };
    let scope = match settings.get("ruleScope") {
        None => "common-kernel",
        Some(value) if value == "codex-rules" => "codex-rules",
        _ => return fail(enabled, invalid),
    };
    let snapshot = match settings.get("snapshotSha256") {
        Some(Value::Null) => Value::Null,
        Some(Value::String(hash)) => match verified_package(engine, hash) {
            Ok((package, _, _)) => json!({
                "adapterVersion":package["adapterVersion"],"scope":package["scope"],
                "sourcePath":package["sourcePath"],"sha256":package["sha256"],
                "bytes":package["bytes"],"readAt":package["readAt"],"sections":package["sections"]
            }),
            Err(message) => return fail(enabled, &message),
        },
        _ => return fail(enabled, invalid),
    };
    json!({"enabled":enabled,"sourcePath":BUNDLED,"scope":scope,"snapshot":snapshot})
}

#[cfg(test)]
pub(crate) fn stage_status_fixture(engine: &Engine) -> String {
    let hash = digest(BUNDLED_RULE_BYTES);
    let content = std::str::from_utf8(BUNDLED_RULE_BYTES).unwrap();
    let (kernel, mechanism) = sections(content).unwrap();
    let packages = engine.app_data.join("echo-rule-packages");
    std::fs::create_dir_all(&packages).unwrap();
    let selected = json!({"adapterVersion":1,"scope":"common-kernel","sourcePath":BUNDLED,
        "sha256":hash,"bytes":content.len(),"readAt":"2026-11-29T00:00:00Z",
        "sections":{"commonKernel":{"startByte":kernel,"endByte":mechanism},
            "desktopMechanism":{"startByte":mechanism,"endByte":content.len()}},
        "content":content,"commonKernel":&content[kernel..mechanism]});
    crate::workspace::write_json(&packages.join(format!("{hash}.json")), &selected).unwrap();
    crate::workspace::write_json(
        &engine.app_data.join("echo-rule-settings.json"),
        &json!({"enabled":true,"snapshotSha256":hash,"ruleScope":"codex-rules"}),
    ).unwrap();
    hash
}

pub(super) fn attach_turn_context(turn: &mut Value, instructions: &str) {
    // The pinned engine can omit resume instructions on a later turn and clips each
    // application fragment at 1,000 tokens. Bound UTF-8 bytes to preserve every fragment.
    const FRAGMENT_BYTES: usize = 768;
    let mut remaining = instructions;
    let mut fragments = serde_json::Map::new();
    while !remaining.is_empty() {
        let mut end = remaining.len().min(FRAGMENT_BYTES);
        while !remaining.is_char_boundary(end) {
            end -= 1;
        }
        if end < remaining.len() {
            if let Some(line) = remaining[..end].rfind('\n').filter(|line| *line >= end / 2) {
                end = line + 1;
            }
        }
        let (part, rest) = remaining.split_at(end);
        let key = format!("tuyan.echo.{:04}", fragments.len());
        fragments.insert(key, json!({"kind":"application","value":part}));
        remaining = rest;
    }
    turn["additionalContext"] = Value::Object(fragments);
}

fn sections(content: &str) -> Result<(usize, usize), String> {
    let mut offset = 0;
    let (mut kernel, mut mechanism) = (None, None);
    for line in content.split_inclusive('\n') {
        let heading = line
            .strip_suffix("\r\n")
            .or_else(|| line.strip_suffix('\n'))
            .unwrap_or(line);
        let boundary = match heading {
            KERNEL | "# 一、通用核（Codex 权威）" => Some(&mut kernel),
            MECHANISM => Some(&mut mechanism),
            _ => None,
        };
        if let Some(boundary) = boundary {
            if boundary.replace(offset).is_some() {
                return Err(INVALID.into());
            }
        }
        offset += line.len();
    }
    kernel
        .zip(mechanism)
        .filter(|(kernel, mechanism)| kernel < mechanism)
        .ok_or_else(|| INVALID.into())
}

fn verify_source(engine: &Engine, source: &str, hash: &str) -> Result<(), String> {
    if source == BUNDLED {
        return Ok(());
    }
    let path = Path::new(source);
    if !registered_path(path) {
        return Err(INVALID.into());
    }
    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    if std::env::var_os(home_key)
        .is_some_and(|home| Path::new(&home).join("Echo/config/AGENTS.md") == path)
    {
        return Ok(());
    }
    match read_scoped(
        &engine.app_data,
        Path::new("echo-rule-source-history.json"),
        MAX_RULES,
    ) {
        Ok(bytes) => {
            let sources: Vec<String> = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
            if !sources
                .iter()
                .all(|source| registered_path(Path::new(source)))
            {
                return Err(INVALID.into());
            }
            if sources.iter().any(|registered| registered == source) {
                return Ok(());
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => (),
        Err(_) => return Err(INVALID.into()),
    }
    if !path.ends_with("echo/workflow-sources/config/AGENTS.md") {
        return Err(INVALID.into());
    }
    if hash == PREVIOUS_BUNDLED_RULE { return Ok(()); }
    verify_bundled_source(hash)
}

fn verify_bundled_source(hash: &str) -> Result<(), String> {
    if digest(BUNDLED_MANIFEST_BYTES) != WORKFLOW_MANIFEST {
        return Err(INVALID.into());
    }
    let manifest: Value = serde_json::from_slice(BUNDLED_MANIFEST_BYTES).map_err(|_| INVALID)?;
    let entry = manifest["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["path"] == "config/AGENTS.md")
        .ok_or(INVALID)?;
    if entry["bytes"].as_u64() != Some(BUNDLED_RULE_BYTES.len() as u64)
        || entry["sha256"] != hash
        || digest(BUNDLED_RULE_BYTES) != hash
    {
        return Err(INVALID.into());
    }
    Ok(())
}

fn registered_path(path: &Path) -> bool {
    path.is_absolute()
        && path.ends_with("config/AGENTS.md")
        && !path
            .components()
            .any(|component| matches!(component, Component::ParentDir | Component::CurDir))
}

pub(super) fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn read_scoped(
    root: &Path,
    relative: &Path,
    maximum: usize,
) -> std::io::Result<Vec<u8>> {
    let invalid = || std::io::Error::new(ErrorKind::InvalidData, INVALID);
    if !root.is_absolute()
        || !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err(invalid());
    }
    let target = root.join(relative);
    if dunce::canonicalize(&target)? != target {
        return Err(invalid());
    }
    let file = open_read_only(&target)?;
    let before = file.metadata()?;
    let identity = identify(&file)?;
    if !before.is_file() || identity.links != 1 || before.len() > maximum as u64 {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    (&file).take(maximum as u64 + 1).read_to_end(&mut bytes)?;
    let current = open_read_only(&target)?;
    let after = current.metadata()?;
    if bytes.len() > maximum
        || bytes.len() as u64 != before.len()
        || before.len() != after.len()
        || before.modified()? != after.modified()?
        || identity != identify(&current)?
        || dunce::canonicalize(&target)? != target
    {
        return Err(invalid());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_rule_adapters_keep_scope_and_exact_text() {
        let legacy = include_str!("../../../../packages/core/src/echo-rule-package.ts");
        for source in [KERNEL_PREFIX, RULES_PREFIX, RULES_LANGUAGE] {
            assert!(legacy.contains(&serde_json::to_string(source).unwrap()));
        }
        let (_, adapter) = legacy
            .split_once("const CODEX_RULES_ENVIRONMENT = `")
            .unwrap();
        let (adapter, _) = adapter.split_once("`;").unwrap();
        assert_eq!(adapter.replace("\\n", "\n"), RULES_ENVIRONMENT);
        let text = format!("中文头\r\n{KERNEL}\r\n片段\r\n{MECHANISM}\r\n机制");
        let (kernel, mechanism) = sections(&text).unwrap();
        assert_eq!(&text[kernel..mechanism], format!("{KERNEL}\r\n片段\r\n"));
        assert!(sections(&format!("{text}\n{KERNEL}")).is_err());
        assert!(sections(&format!("{MECHANISM}\n{KERNEL}")).is_err());
    }

    #[test]
    fn legacy_distribution_provenance_uses_packaged_bytes() {
        assert!(verify_bundled_source(&digest(BUNDLED_RULE_BYTES)).is_ok());
        assert!(verify_bundled_source(&"f".repeat(64)).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn package_reader_rejects_symlink_and_size_mismatch() {
        let root = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(root.path()).unwrap();
        std::fs::write(root.join("source.json"), b"{}").unwrap();
        std::os::unix::fs::symlink(root.join("source.json"), root.join("linked.json")).unwrap();
        assert!(read_scoped(&root, Path::new("linked.json"), 8).is_err());
        assert!(read_scoped(&root, Path::new("source.json"), 1).is_err());
        assert_eq!(
            read_scoped(&root, Path::new("source.json"), 8).unwrap(),
            b"{}"
        );
    }
}
