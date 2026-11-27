use super::{json_response, Body};
use hyper::{Response, StatusCode};
use serde_json::{json, Value};
use std::path::Path;
use std::process::{Command, Stdio};

fn find_lark_cli() -> Option<String> {
    for candidate in [
        "/opt/homebrew/bin/lark-cli",
        "/usr/local/bin/lark-cli",
        "lark-cli",
    ] {
        if candidate.starts_with('/') {
            if Path::new(candidate).is_file() {
                return Some(candidate.into());
            }
        } else if Command::new(candidate)
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok()
        {
            return Some(candidate.into());
        }
    }
    None
}

fn parse_auth_status(output: &str) -> Value {
    let trimmed = output.trim();
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        let logged_in = parsed["loggedIn"].as_bool()
            .or_else(|| parsed["authenticated"].as_bool())
            .or_else(|| parsed["user"]["loggedIn"].as_bool())
            .unwrap_or(false);
        let identity = parsed["identity"].as_str()
            .or_else(|| parsed["user"]["name"].as_str())
            .or_else(|| parsed["user"]["openId"].as_str())
            .or_else(|| parsed["account"].as_str())
            .map(str::to_owned);
        let scopes = parsed["scopes"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        return json!({
            "userAuthState": if logged_in { "authorized" } else { "unauthorized" },
            "identity": identity,
            "scopes": scopes,
        });
    }
    let lower = trimmed.to_lowercase();
    let authorized = (lower.contains("authenticated")
        || lower.contains("logged in")
        || trimmed.contains("已登录")
        || trimmed.contains("已授权"))
        && !lower.contains("not logged in")
        && !lower.contains("unauthenticated")
        && !trimmed.contains("未登录")
        && !trimmed.contains("未授权");
    let identity = trimmed.lines().find_map(|line| {
        let stripped = line.trim();
        for prefix in ["User:", "Account:", "OpenID:", "用户：", "账号："] {
            if let Some(rest) = stripped.strip_prefix(prefix) {
                let val = rest.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
        None
    });
    json!({
        "userAuthState": if authorized { "authorized" } else { "unauthorized" },
        "identity": identity,
        "scopes": [],
        "rawSummary": trimmed.lines().take(4).collect::<Vec<_>>().join(" · "),
    })
}

pub(crate) fn probe_lark_status() -> Value {
    let Some(cli) = find_lark_cli() else {
        return json!({
            "toolAvailable": false,
            "version": null,
            "userAuthState": "unavailable",
            "identity": null,
            "scopes": [],
            "error": "未检测到本机飞书命令行工具（lark-cli），可继续使用下方「飞书发布表格」连接。"
        });
    };
    let ver_out = Command::new(&cli)
        .arg("--version")
        .stdin(Stdio::null())
        .output();
    let version = ver_out
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            let text = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if text.is_empty() { None } else { Some(text) }
        });
    let auth_out = Command::new(&cli)
        .args(["auth", "status"])
        .stdin(Stdio::null())
        .output();
    match auth_out {
        Ok(out) => {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let mut parsed = parse_auth_status(&combined);
            parsed["toolAvailable"] = json!(true);
            parsed["version"] = json!(version);
            if !out.status.success() && parsed["userAuthState"] != "authorized" {
                parsed["error"] = json!("尚未完成飞书个人授权，可在终端运行 lark-cli auth login 后点刷新。");
            }
            parsed
        }
        Err(_) => json!({
            "toolAvailable": true,
            "version": version,
            "userAuthState": "unknown",
            "identity": null,
            "scopes": [],
            "error": "飞书授权状态读取失败，请稍后重试。"
        }),
    }
}

pub(super) async fn handle_status() -> Response<Body> {
    let data = tokio::task::spawn_blocking(probe_lark_status)
        .await
        .unwrap_or_else(|_| {
            json!({
                "toolAvailable": false,
                "version": null,
                "userAuthState": "unknown",
                "scopes": [],
                "error": "飞书授权检查中断"
            })
        });
    json_response(StatusCode::OK, data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_json_and_text_lark_auth_status() {
        let parsed = parse_auth_status(r#"{"loggedIn":true,"user":{"name":"西里"},"scopes":["docx:read"]}"#);
        assert_eq!(parsed["userAuthState"], "authorized");
        assert_eq!(parsed["identity"], "西里");
        assert_eq!(parsed["scopes"][0], "docx:read");

        let text = parse_auth_status("Status: not logged in");
        assert_eq!(text["userAuthState"], "unauthorized");
    }
}
