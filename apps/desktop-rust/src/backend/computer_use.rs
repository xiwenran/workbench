use super::Engine;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) const SERVER_NAME: &str = "workbench_computer_use";
const BUNDLE_ID: &str = "com.xili.contentworkbench";
const DEFAULT_VERSION: &str = "0.37.0";

const TOOLS: &[&str] = &[
    "get_guide",
    "health_report",
    "check_permissions",
    "list_apps",
    "list_windows",
    "get_window_state",
    "get_accessibility_tree",
    "get_desktop_state",
    "get_screen_size",
    "zoom",
    "click",
    "double_click",
    "right_click",
    "type_text",
    "set_value",
    "press_key",
    "hotkey",
    "scroll",
    "drag",
    "move_cursor",
    "invoke_menu",
    "launch_app",
    "bring_to_front",
    "verify_state",
];

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

#[derive(Clone, Copy)]
struct Permissions {
    accessibility: &'static str,
    screen_capture: &'static str,
    all_granted: bool,
}

fn check_permissions() -> Permissions {
    #[cfg(target_os = "macos")]
    {
        let ax = unsafe { AXIsProcessTrusted() };
        let screen = unsafe { CGPreflightScreenCaptureAccess() };
        Permissions {
            accessibility: if ax { "granted" } else { "required" },
            screen_capture: if screen { "granted" } else { "required" },
            all_granted: ax && screen,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Permissions {
            accessibility: "not_required",
            screen_capture: "not_required",
            all_granted: true,
        }
    }
}

fn target_triple() -> Option<&'static str> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("darwin-arm64")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("win32-x64")
    } else {
        None
    }
}

fn binary_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "cua-driver.exe"
    } else {
        "cua-driver"
    }
}

pub(crate) fn resolve_runtime(resources: &Path) -> Option<(PathBuf, String)> {
    let target = target_triple()?;
    let dir = resources.join("computer-use").join(target);
    let binary = dir.join("bin").join(binary_name());
    let canonical = dunce::canonicalize(&binary).ok()?;
    let root = dunce::canonicalize(&dir).ok()?;
    if !canonical.starts_with(&root) || !canonical.is_file() {
        return None;
    }
    let version = fs::read_to_string(dir.join("runtime-manifest.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("version").and_then(Value::as_str).map(ToOwned::to_owned))
        .unwrap_or_else(|| DEFAULT_VERSION.to_owned());
    Some((canonical, version))
}

fn read_enabled(codex_home: &Path) -> bool {
    let path = codex_home.join("config.toml");
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(table) = raw.parse::<toml::Table>() else {
        return false;
    };
    table
        .get("mcp_servers")
        .and_then(toml::Value::as_table)
        .and_then(|servers| servers.get(SERVER_NAME))
        .and_then(toml::Value::as_table)
        .and_then(|server| server.get("enabled"))
        .and_then(toml::Value::as_bool)
        .unwrap_or(false)
}

fn build_server_table(binary: &Path) -> toml::Table {
    let mut server = toml::Table::new();
    server.insert("enabled".into(), toml::Value::Boolean(true));
    server.insert(
        "command".into(),
        toml::Value::String(binary.to_string_lossy().into_owned()),
    );
    let mut args = vec![toml::Value::String("mcp".into())];
    if cfg!(target_os = "macos") {
        args.push(toml::Value::String("--direct".into()));
        args.push(toml::Value::String("--embedded".into()));
        args.push(toml::Value::String("--host-bundle-id".into()));
        args.push(toml::Value::String(BUNDLE_ID.into()));
    }
    server.insert("args".into(), toml::Value::Array(args));

    let mut env = toml::Table::new();
    env.insert(
        "CUA_DRIVER_PERMISSION_MODE".into(),
        toml::Value::String("standard".into()),
    );
    env.insert(
        "CUA_DRIVER_RS_TELEMETRY_ENABLED".into(),
        toml::Value::String("false".into()),
    );
    env.insert(
        "CUA_TELEMETRY_ENABLED".into(),
        toml::Value::String("false".into()),
    );
    env.insert(
        "CUA_DRIVER_RS_UPDATE_CHECK".into(),
        toml::Value::String("false".into()),
    );
    server.insert("env".into(), toml::Value::Table(env));

    let tools = TOOLS
        .iter()
        .map(|name| toml::Value::String((*name).into()))
        .collect();
    server.insert("enabled_tools".into(), toml::Value::Array(tools));
    server
}

fn write_config(codex_home: &Path, binary: Option<&Path>, enabled: bool) -> Result<(), String> {
    fs::create_dir_all(codex_home).map_err(|e| format!("无法准备电脑操作配置目录：{e}"))?;
    let path = codex_home.join("config.toml");
    let mut root = if path.is_file() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("无法读取配置文件：{e}"))?;
        raw.parse::<toml::Table>()
            .map_err(|e| format!("配置文件格式无效：{e}"))?
    } else {
        toml::Table::new()
    };

    if enabled {
        let bin = binary.ok_or_else(|| "本安装包不含电脑操作组件".to_owned())?;
        let servers = root
            .entry("mcp_servers".to_owned())
            .or_insert_with(|| toml::Value::Table(toml::Table::new()));
        let servers_table = servers
            .as_table_mut()
            .ok_or_else(|| "配置中的 mcp_servers 格式无效".to_owned())?;
        servers_table.insert(SERVER_NAME.into(), toml::Value::Table(build_server_table(bin)));
    } else if let Some(servers) = root
        .get_mut("mcp_servers")
        .and_then(toml::Value::as_table_mut)
    {
        if let Some(entry) = servers
            .get_mut(SERVER_NAME)
            .and_then(toml::Value::as_table_mut)
        {
            entry.insert("enabled".into(), toml::Value::Boolean(false));
        }
    }

    let serialized = toml::to_string_pretty(&root).map_err(|e| format!("无法写入配置：{e}"))?;
    let temp = codex_home.join(".config.toml.computer-use.tmp");
    fs::write(&temp, serialized).map_err(|e| format!("写入临时配置失败：{e}"))?;
    fs::rename(&temp, &path).map_err(|e| format!("保存电脑操作配置失败：{e}"))?;
    Ok(())
}

pub(crate) fn status(engine: &Engine) -> Value {
    let perms = check_permissions();
    let Some((_binary, version)) = resolve_runtime(engine.runtime.resources()) else {
        return json!({
            "available": false,
            "enabled": false,
            "state": "unavailable",
            "accessibility": perms.accessibility,
            "screenCapture": perms.screen_capture,
        });
    };
    let enabled = read_enabled(&engine.codex_home);
    let state = if !enabled {
        "off"
    } else if !perms.all_granted {
        "permission_required"
    } else {
        "ready"
    };
    json!({
        "available": true,
        "enabled": enabled,
        "state": state,
        "version": version,
        "accessibility": perms.accessibility,
        "screenCapture": perms.screen_capture,
    })
}

pub(crate) fn set_enabled(engine: &Engine, enabled: bool) -> Result<Value, String> {
    let runtime = resolve_runtime(engine.runtime.resources());
    if enabled && runtime.is_none() {
        return Ok(status(engine));
    }
    write_config(
        &engine.codex_home,
        runtime.as_ref().map(|(bin, _)| bin.as_path()),
        enabled,
    )?;
    if let Ok(server) = engine.server() {
        let _ = server.request("config/mcpServer/reload", Value::Null);
    }
    Ok(status(engine))
}

pub(crate) fn open_permissions(kind: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let url = match kind {
            "accessibility" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
            "screen" => {
                unsafe {
                    let _ = CGRequestScreenCaptureAccess();
                }
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            }
            _ => return Err("未知的权限类型".into()),
        };
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()
            .map_err(|e| format!("无法打开系统设置：{e}"))?;
        if !status.success() {
            return Err("无法打开系统设置页面".into());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toggles_computer_use_mcp_config_without_clobbering_other_keys() {
        let dir = tempfile::tempdir().unwrap();
        let codex_home = dir.path().join("codex");
        fs::create_dir_all(&codex_home).unwrap();
        fs::write(
            codex_home.join("config.toml"),
            "model = \"gpt-5\"\n[mcp_servers.other]\nenabled = true\ncommand = \"echo\"\n",
        )
        .unwrap();

        let fake_bin = dir.path().join("cua-driver");
        fs::write(&fake_bin, "bin").unwrap();

        assert!(!read_enabled(&codex_home));
        write_config(&codex_home, Some(&fake_bin), true).unwrap();
        assert!(read_enabled(&codex_home));

        let saved: toml::Table = fs::read_to_string(codex_home.join("config.toml"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(saved.get("model").and_then(toml::Value::as_str), Some("gpt-5"));
        let servers = saved.get("mcp_servers").and_then(toml::Value::as_table).unwrap();
        assert!(servers.contains_key("other"));
        let cua = servers.get(SERVER_NAME).and_then(toml::Value::as_table).unwrap();
        assert_eq!(cua.get("enabled").and_then(toml::Value::as_bool), Some(true));
        assert_eq!(
            cua.get("enabled_tools").and_then(toml::Value::as_array).map(Vec::len),
            Some(TOOLS.len())
        );

        write_config(&codex_home, None, false).unwrap();
        assert!(!read_enabled(&codex_home));
    }
}
