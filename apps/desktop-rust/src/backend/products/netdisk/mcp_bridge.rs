use super::{initialize, wire, ACCOUNT, FILES, SHARE};
use crate::backend::{
    products::{settings, share::normalize_baidu_share_url},
    Engine,
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    error::Error,
    ffi::OsString,
    fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    time::Duration,
};

pub(crate) const SERVER_NAME: &str = "workbench_baidu_netdisk";
const READ_TOOLS: &[&str] = &[ACCOUNT, "get_quota", FILES, "file_meta", "file_keyword_search"];
const ALLOWED_TOOLS: &[&str] = &[
    ACCOUNT,
    "get_quota",
    FILES,
    "file_meta",
    "file_keyword_search",
    SHARE,
];
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(45);
const INSTRUCTIONS: &str = "已接入工作台保存的百度网盘官方个人 MCP，无需重新授权，支持全盘目录查询与创建分享链接。\
创建发货分享前先用 user_info / file_list / file_meta 核对账号与原文件夹，再调用 file_sharelink_set（默认 period=0 永久有效、pwd=6666）。\
分享链接统一规范化为带自动填充提取码的标准短链 https://pan.baidu.com/s/1<surl>?pwd=<提取码>，同时提取码独立保存。\
不要输出任何访问凭据；分享调用若遇网络超时等未知结果，先核对网盘后台或已有登记，不盲目重复创建。";

pub(crate) fn sync_codex_config(codex_home: &Path, app_data: &Path) -> Result<bool, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法定位当前工作台程序：{e}"))?;
    sync_codex_config_with_exe(codex_home, app_data, &exe)
}

pub(crate) fn sync_and_reload(engine: &Engine) {
    if sync_codex_config(&engine.codex_home, &engine.app_data).is_ok() {
        if let Ok(server) = engine.server() {
            let _ = server.request("config/mcpServer/reload", Value::Null);
        }
    }
}

fn has_valid_credentials(app_data: &Path) -> bool {
    settings::netdisk_profile(app_data)
        .ok()
        .is_some_and(|profile| profile.token().is_ok())
}

fn build_server_table(exe: &Path, app_data: &Path) -> toml::Table {
    let mut server = toml::Table::new();
    server.insert("enabled".into(), toml::Value::Boolean(true));
    server.insert(
        "command".into(),
        toml::Value::String(exe.to_string_lossy().into_owned()),
    );
    server.insert(
        "args".into(),
        toml::Value::Array(vec![
            toml::Value::String("--mcp-baidu-netdisk".into()),
            toml::Value::String(app_data.to_string_lossy().into_owned()),
        ]),
    );
    server.insert("startup_timeout_sec".into(), toml::Value::Integer(30));
    server.insert("tool_timeout_sec".into(), toml::Value::Integer(60));
    server.insert(
        "enabled_tools".into(),
        toml::Value::Array(
            ALLOWED_TOOLS
                .iter()
                .map(|name| toml::Value::String((*name).into()))
                .collect(),
        ),
    );
    server
}

fn sync_codex_config_with_exe(
    codex_home: &Path,
    app_data: &Path,
    exe: &Path,
) -> Result<bool, String> {
    let enabled = has_valid_credentials(app_data);
    let path = codex_home.join("config.toml");
    let mut root = if path.is_file() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("无法读取配置文件：{e}"))?;
        raw.parse::<toml::Table>()
            .map_err(|e| format!("配置文件格式无效：{e}"))?
    } else if enabled {
        fs::create_dir_all(codex_home).map_err(|e| format!("无法创建配置目录：{e}"))?;
        toml::Table::new()
    } else {
        return Ok(false);
    };

    if enabled {
        let canonical_app = dunce::canonicalize(app_data).unwrap_or_else(|_| app_data.to_path_buf());
        let canonical_exe = dunce::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
        let servers = root
            .entry("mcp_servers".to_owned())
            .or_insert_with(|| toml::Value::Table(toml::Table::new()));
        let servers_table = servers
            .as_table_mut()
            .ok_or_else(|| "配置中的 mcp_servers 格式无效".to_owned())?;
        servers_table.insert(
            SERVER_NAME.into(),
            toml::Value::Table(build_server_table(&canonical_exe, &canonical_app)),
        );
    } else {
        let Some(entry) = root
            .get_mut("mcp_servers")
            .and_then(toml::Value::as_table_mut)
            .and_then(|servers| servers.get_mut(SERVER_NAME))
            .and_then(toml::Value::as_table_mut)
        else {
            return Ok(false);
        };
        entry.insert("enabled".into(), toml::Value::Boolean(false));
    }

    let serialized = toml::to_string_pretty(&root).map_err(|e| format!("无法序列化配置：{e}"))?;
    let temp = codex_home.join(".config.toml.baidu-netdisk.tmp");
    fs::write(&temp, serialized).map_err(|e| format!("写入临时配置失败：{e}"))?;
    fs::rename(&temp, &path).map_err(|e| format!("保存百度网盘 MCP 配置失败：{e}"))?;
    Ok(enabled)
}

pub(crate) fn command(mut args: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let app_data = args
        .next()
        .map(PathBuf::from)
        .ok_or("用法：--mcp-baidu-netdisk <工作台应用数据目录>")?;
    if args.next().is_some() {
        return Err("启动参数数量无效".into());
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut cached_tools: Option<Vec<Value>> = None;
    serve_stdio(stdin.lock(), stdout.lock(), &app_data, &mut cached_tools)
}

fn serve_stdio<R: BufRead, W: Write>(
    reader: R,
    mut writer: W,
    app_data: &Path,
    cached_tools: &mut Option<Vec<Value>>,
) -> Result<(), Box<dyn Error>> {
    for line in reader.lines() {
        let line = line?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(trimmed) {
            Ok(val) => val,
            Err(_) => {
                write_json(
                    &mut writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": {"code": -32700, "message": "无效的 JSON-RPC 请求"}
                    }),
                )?;
                continue;
            }
        };
        if let Some(response) = handle_message(&message, app_data, cached_tools) {
            write_json(&mut writer, &response)?;
        }
    }
    Ok(())
}

fn write_json<W: Write>(writer: &mut W, value: &Value) -> io::Result<()> {
    let encoded = serde_json::to_string(value).unwrap_or_else(|_| "{}".into());
    writer.write_all(encoded.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn handle_message(
    message: &Value,
    app_data: &Path,
    cached_tools: &mut Option<Vec<Value>>,
) -> Option<Value> {
    let id = message.get("id").cloned();
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let params = message.get("params").cloned().unwrap_or_else(|| json!({}));

    // JSON-RPC 通知没有 id，不需要回复
    let id = id?;
    if method.starts_with("notifications/") {
        return None;
    }

    match method {
        "initialize" => {
            let protocol = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .unwrap_or("2024-11-05");
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": protocol,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": INSTRUCTIONS
                }
            }))
        }
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        })),
        "tools/list" => {
            let tools = if let Some(list) = cached_tools.as_ref() {
                Ok(list.clone())
            } else {
                match fetch_official_tools(app_data) {
                    Ok(list) => {
                        *cached_tools = Some(list.clone());
                        Ok(list)
                    }
                    Err(err) => Err(err),
                }
            };
            Some(match tools {
                Ok(list) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "tools": list }
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32001, "message": err }
                }),
            })
        }
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let result = call_official_tool(app_data, name, arguments);
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result
            }))
        }
        _ => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("未支持的 MCP 方法：{method}")
            }
        })),
    }
}

fn fetch_official_tools(app_data: &Path) -> Result<Vec<Value>, String> {
    let profile = settings::netdisk_profile(app_data)?;
    let token = profile.token()?;
    let guard = || Ok(());
    let mut session = wire::Session::connect_with_lifetime(token, BRIDGE_TIMEOUT, &guard)?;
    let mut rpc = |method: &str, params: Value| session.rpc(method, params, &guard);
    initialize(&mut rpc)?;

    let mut seen_cursors = HashSet::new();
    let mut seen_names = HashSet::new();
    let mut cursor: Option<String> = None;
    let mut filtered = Vec::new();

    for _ in 0..32 {
        let params = match &cursor {
            Some(c) => json!({"cursor": c}),
            None => json!({}),
        };
        let page = rpc("tools/list", params)?;
        profile.hide_private(&page)?;
        let tools = page["tools"]
            .as_array()
            .ok_or("百度网盘官方 MCP 返回的工具清单格式无效")?;
        for tool in tools {
            let Some(name) = tool.get("name").and_then(Value::as_str) else {
                continue;
            };
            if !ALLOWED_TOOLS.contains(&name) || !seen_names.insert(name.to_owned()) {
                continue;
            }
            let mut item = tool.clone();
            if let Some(obj) = item.as_object_mut() {
                let readonly = READ_TOOLS.contains(&name);
                obj.insert(
                    "annotations".into(),
                    json!({
                        "readOnlyHint": readonly,
                        "destructiveHint": false,
                        "idempotentHint": readonly,
                        "openWorldHint": true
                    }),
                );
            }
            filtered.push(item);
        }
        let next = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned);
        match next {
            Some(c) if seen_cursors.insert(c.clone()) => cursor = Some(c),
            _ => break,
        }
    }
    if filtered.is_empty() {
        return Err("百度网盘官方 MCP 未返回可用工具，请检查工作台设置中的百度网盘授权".into());
    }
    Ok(filtered)
}

fn call_official_tool(app_data: &Path, name: &str, arguments: Value) -> Value {
    if !ALLOWED_TOOLS.contains(&name) {
        return tool_error(&format!("未允许调用该百度网盘工具：{name}"));
    }
    if !arguments.is_object() {
        return tool_error("工具参数必须为 JSON 对象");
    }
    let profile = match settings::netdisk_profile(app_data) {
        Ok(p) => p,
        Err(err) => return tool_error(&err),
    };
    let token = match profile.token() {
        Ok(t) => t,
        Err(err) => return tool_error(&err),
    };
    let guard = || Ok(());
    let mut session = match wire::Session::connect_with_lifetime(token, BRIDGE_TIMEOUT, &guard) {
        Ok(s) => s,
        Err(err) => return tool_error(&redact_error(&err, &profile, name == SHARE)),
    };
    let mut rpc = |method: &str, params: Value| session.rpc(method, params, &guard);
    if let Err(err) = initialize(&mut rpc) {
        return tool_error(&redact_error(&err, &profile, name == SHARE));
    }
    match rpc("tools/call", json!({"name": name, "arguments": arguments})) {
        Ok(mut result) => {
            if profile.hide_private(&result).is_err() {
                return tool_error("百度网盘返回包含敏感字段，已拦截输出");
            }
            if name == SHARE {
                normalize_share_tool_result(&mut result);
            }
            if result.get("content").is_some_and(Value::is_array) {
                result
            } else {
                json!({
                    "content": [{
                        "type": "text",
                        "text": serde_json::to_string(&result).unwrap_or_else(|_| "{}".into())
                    }],
                    "isError": false
                })
            }
        }
        Err(err) => tool_error(&redact_error(&err, &profile, name == SHARE)),
    }
}

fn normalize_share_payload(payload: &mut Value) -> bool {
    let Some(root) = payload.as_object() else {
        return false;
    };
    if root.get("success") == Some(&Value::Bool(false))
        || ["errno", "error_code"].iter().any(|key| {
            root.get(*key)
                .is_some_and(|value| value.as_i64() != Some(0))
        })
    {
        return false;
    }
    let target = if payload.get("data").is_some_and(Value::is_object) {
        payload.get_mut("data").and_then(Value::as_object_mut)
    } else {
        payload.as_object_mut()
    };
    let Some(target) = target else {
        return false;
    };
    let Some(pwd) = target.get("pwd").and_then(|v| {
        v.as_str()
            .map(str::to_owned)
            .or_else(|| v.as_u64().map(|n| n.to_string()))
    }) else {
        return false;
    };
    let mut matches: Vec<(String, String)> = Vec::new();
    for field in ["link", "short_url"] {
        let Some(raw) = target.get(field).and_then(Value::as_str) else {
            continue;
        };
        if let Ok(parsed) = tauri::Url::parse(raw) {
            if parsed.host_str() == Some("pan.baidu.com")
                && parsed
                    .query_pairs()
                    .any(|(key, value)| key == "pwd" && value != pwd)
            {
                return false;
            }
        }
        if let Some(normalized) = normalize_baidu_share_url(raw, &pwd) {
            matches.push((raw.to_owned(), normalized));
        }
    }
    let Some((raw_link, normalized)) = matches.first().cloned() else {
        return false;
    };
    if matches.iter().any(|(_, item)| item != &normalized) {
        return false;
    }
    if target.get("link").and_then(Value::as_str) == Some(normalized.as_str()) {
        return false;
    }
    target
        .entry("raw_link".to_owned())
        .or_insert_with(|| Value::String(raw_link));
    target.insert("link".to_owned(), Value::String(normalized));
    true
}

fn normalize_share_tool_result(result: &mut Value) {
    if result.get("isError") == Some(&Value::Bool(true)) {
        return;
    }
    if let Some(structured) = result.get_mut("structuredContent") {
        normalize_share_payload(structured);
    }
    if let Some(items) = result.get_mut("content").and_then(Value::as_array_mut) {
        for item in items {
            if item.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            let Some(text) = item.get("text").and_then(Value::as_str) else {
                continue;
            };
            let Ok(mut parsed) = serde_json::from_str::<Value>(text) else {
                continue;
            };
            if normalize_share_payload(&mut parsed) {
                if let Ok(serialized) = serde_json::to_string(&parsed) {
                    item["text"] = Value::String(serialized);
                }
            }
        }
    } else {
        normalize_share_payload(result);
    }
}

fn tool_error(message: &str) -> Value {
    json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": message
        }]
    })
}

fn redact_error(message: &str, profile: &super::Profile, is_share: bool) -> String {
    let mut clean = message.to_owned();
    for secret in profile.secrets.iter().flatten() {
        if !secret.is_empty() {
            clean = clean.replace(secret, "[REDACTED]");
        }
    }
    if is_share {
        format!("{clean}（分享调用结果未确认，请先核对百度网盘后台或已有分享记录，不盲目重复创建）")
    } else {
        clean
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn stdio_bridge_handles_initialize_ping_and_rejects_unlisted_tool() {
        let dir = tempfile::tempdir().unwrap();
        let input = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"delete_all","arguments":{}}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":4,"method":"unknown/method"}"#,
            "\n"
        );
        let mut output = Vec::new();
        let mut cache = None;
        serve_stdio(Cursor::new(input.as_bytes()), &mut output, dir.path(), &mut cache).unwrap();

        let lines: Vec<Value> = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0]["id"], 1);
        assert_eq!(lines[0]["result"]["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(lines[1]["id"], 2);
        assert_eq!(lines[1]["result"], json!({}));
        assert_eq!(lines[2]["id"], 3);
        assert_eq!(lines[2]["result"]["isError"], true);
        assert_eq!(lines[3]["id"], 4);
        assert_eq!(lines[3]["error"]["code"], -32601);
    }

    #[test]
    fn sync_codex_config_disables_existing_entry_without_clobbering_other_servers() {
        let dir = tempfile::tempdir().unwrap();
        let codex_home = dir.path().join("codex");
        let app_data = dir.path().join("appData");
        fs::create_dir_all(&codex_home).unwrap();
        fs::create_dir_all(&app_data).unwrap();
        fs::write(
            codex_home.join("config.toml"),
            format!(
                "model = \"gpt-6\"\n[mcp_servers.other]\nenabled = true\n[mcp_servers.{SERVER_NAME}]\nenabled = true\ncommand = \"/fake\"\n"
            ),
        )
        .unwrap();

        let enabled =
            sync_codex_config_with_exe(&codex_home, &app_data, Path::new("/fake/bin")).unwrap();
        assert!(!enabled);
        let saved: toml::Table = fs::read_to_string(codex_home.join("config.toml"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(saved["model"].as_str(), Some("gpt-6"));
        assert_eq!(saved["mcp_servers"]["other"]["enabled"].as_bool(), Some(true));
        assert_eq!(
            saved["mcp_servers"][SERVER_NAME]["enabled"].as_bool(),
            Some(false)
        );
    }

    #[test]
    fn share_tool_result_normalizes_mcp_link_and_preserves_raw_link() {
        let mut response = json!({
            "isError": false,
            "structuredContent": {
                "errno": 0,
                "data": {
                    "link": "https://pan.baidu.com/netdisk/share?surl=AbC_123",
                    "pwd": "6666",
                    "period": 0
                }
            },
            "content": [{
                "type": "text",
                "text": r#"{"errno":0,"data":{"link":"https://pan.baidu.com/netdisk/share?surl=AbC_123","pwd":"6666","period":0}}"#
            }]
        });
        normalize_share_tool_result(&mut response);
        assert_eq!(
            response["structuredContent"]["data"]["link"],
            "https://pan.baidu.com/s/1AbC_123?pwd=6666"
        );
        assert_eq!(
            response["structuredContent"]["data"]["raw_link"],
            "https://pan.baidu.com/netdisk/share?surl=AbC_123"
        );
        let parsed: Value =
            serde_json::from_str(response["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(
            parsed["data"]["link"],
            "https://pan.baidu.com/s/1AbC_123?pwd=6666"
        );
        assert_eq!(
            parsed["data"]["raw_link"],
            "https://pan.baidu.com/netdisk/share?surl=AbC_123"
        );

        let mut failed = json!({
            "isError": false,
            "structuredContent": {
                "errno": 13998,
                "data": {"link": "https://pan.baidu.com/netdisk/share?surl=AbC_123", "pwd": "6666"}
            }
        });
        normalize_share_tool_result(&mut failed);
        assert_eq!(
            failed["structuredContent"]["data"]["link"],
            "https://pan.baidu.com/netdisk/share?surl=AbC_123"
        );
    }
}
