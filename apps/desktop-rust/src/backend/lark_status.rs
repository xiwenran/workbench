use super::{error, json_response, Backend, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

const TARGETS_FILE: &str = "lark-targets.json";
const MAX_TARGETS: usize = 500;
const MAX_BODY_BYTES: usize = 64 * 1024;

static TARGETS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn targets_guard() -> &'static Mutex<()> {
    TARGETS_LOCK.get_or_init(|| Mutex::new(()))
}

fn lark_command(bin: &str) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub(super) fn find_lark_cli() -> Option<String> {
    #[cfg(windows)]
    if let Ok(app_data) = std::env::var("APPDATA") {
        for ext in ["lark-cli.cmd", "lark-cli.exe"] {
            let npm_bin = Path::new(&app_data).join("npm").join(ext);
            if npm_bin.is_file() {
                return Some(npm_bin.to_string_lossy().into_owned());
            }
        }
    }
    for candidate in [
        "/opt/homebrew/bin/lark-cli",
        "/usr/local/bin/lark-cli",
        "lark-cli",
    ] {
        if candidate.starts_with('/') {
            if Path::new(candidate).is_file() {
                return Some(candidate.into());
            }
        } else if lark_command(candidate)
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

fn refresh_token_valid(parsed: &Value) -> bool {
    let Some(raw) = parsed["refreshExpiresAt"].as_str() else {
        return true;
    };
    time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339)
        .map(|exp| exp > time::OffsetDateTime::now_utc())
        .unwrap_or(true)
}

fn parse_auth_status(output: &str) -> Value {
    let trimmed = output.trim();
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        let explicit_bool = parsed["loggedIn"]
            .as_bool()
            .or_else(|| parsed["authenticated"].as_bool())
            .or_else(|| parsed["user"]["loggedIn"].as_bool());
        let user_auth_state = if let Some(ok) = explicit_bool {
            if ok { "ready" } else { "needsAuthorization" }
        } else if parsed["identity"].as_str() == Some("user") {
            match parsed["tokenStatus"].as_str() {
                Some("valid") => "ready",
                Some("needs_refresh") => {
                    if refresh_token_valid(&parsed) {
                        "ready"
                    } else {
                        "needsRefresh"
                    }
                }
                Some("expired") => "needsRefresh",
                _ => "needsAuthorization",
            }
        } else {
            "needsAuthorization"
        };
        let identity = parsed["userName"]
            .as_str()
            .or_else(|| parsed["user"]["name"].as_str())
            .or_else(|| parsed["user"]["openId"].as_str())
            .or_else(|| parsed["userOpenId"].as_str())
            .or_else(|| parsed["account"].as_str())
            .or_else(|| parsed["identity"].as_str())
            .map(str::to_owned);
        let scopes = if let Some(arr) = parsed["scopes"].as_array() {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        } else if let Some(scope_str) = parsed["scope"].as_str() {
            scope_str
                .split_whitespace()
                .map(str::to_owned)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        return json!({
            "userAuthState": user_auth_state,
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
        "userAuthState": if authorized { "ready" } else { "needsAuthorization" },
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
            "userAuthState": "unknown",
            "identity": null,
            "scopes": [],
            "error": "未检测到本机飞书命令行工具（lark-cli），可继续使用下方「飞书发布表格」连接。"
        });
    };
    let ver_out = lark_command(&cli)
        .arg("--version")
        .stdin(Stdio::null())
        .output();
    let version = ver_out
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            let text = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if text.is_empty() {
                None
            } else {
                Some(text)
            }
        });
    let auth_out = lark_command(&cli)
        .args(["auth", "status"])
        .stdin(Stdio::null())
        .output();
    match auth_out {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let mut parsed = if serde_json::from_str::<Value>(stdout.trim()).is_ok() {
                parse_auth_status(&stdout)
            } else {
                let combined = format!("{stdout}\n{stderr}");
                parse_auth_status(&combined)
            };
            parsed["toolAvailable"] = json!(true);
            parsed["version"] = json!(version);
            if !out.status.success() && parsed["userAuthState"] != "ready" {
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

fn targets_path(app_data: &Path) -> PathBuf {
    app_data.join(TARGETS_FILE)
}

pub(super) fn valid_lark_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    if lower != "feishu.cn"
        && lower != "larksuite.com"
        && !lower.ends_with(".feishu.cn")
        && !lower.ends_with(".larksuite.com")
    {
        return false;
    }
    lower.split('.').all(|label| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

fn normalize_target(input: &Value) -> Result<(Option<String>, String, String, String), String> {
    let obj = input
        .as_object()
        .ok_or_else(|| "常用目标参数必须是对象".to_string())?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "id" | "name" | "url") {
            return Err("常用目标包含不支持的字段".into());
        }
    }
    let id = match obj.get("id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 64 => Some(s.trim().to_string()),
        _ => return Err("常用目标编号无效".into()),
    };
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 100 && !s.chars().any(char::is_control))
        .ok_or_else(|| "请输入有效的常用目标名称（1–100 字）".to_string())?
        .to_string();
    let raw_url = obj
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .ok_or_else(|| "请输入有效的飞书链接".to_string())?;
    let mut parsed =
        tauri::Url::parse(raw_url).map_err(|_| "请输入有效的飞书 HTTPS 链接".to_string())?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return Err("仅支持飞书文档、知识库或文件夹的 HTTPS 链接".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "飞书链接域名无效".to_string())?;
    if !valid_lark_host(host) {
        return Err("仅支持 feishu.cn 或 larksuite.com 域名链接".into());
    }
    let trimmed_path = parsed.path().trim_end_matches('/');
    let (prefix, token, kind) = if let Some(rest) = trimmed_path.strip_prefix("/docx/") {
        ("/docx/", rest, "docx")
    } else if let Some(rest) = trimmed_path.strip_prefix("/docs/") {
        ("/docs/", rest, "docs")
    } else if let Some(rest) = trimmed_path.strip_prefix("/wiki/") {
        ("/wiki/", rest, "wiki")
    } else if let Some(rest) = trimmed_path.strip_prefix("/drive/folder/") {
        ("/drive/folder/", rest, "folder")
    } else {
        return Err("仅支持飞书文档（/docx/、/docs/）、知识库（/wiki/）或文件夹（/drive/folder/）链接".into());
    };
    if token.is_empty()
        || token.len() > 200
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("飞书链接中的文档或节点编号无效".into());
    }
    let clean_path = format!("{prefix}{token}");
    parsed.set_query(None);
    parsed.set_fragment(None);
    parsed.set_path(&clean_path);
    Ok((id, name, parsed.to_string(), kind.into()))
}

fn read_targets_file(app_data: &Path) -> Result<Vec<Value>, String> {
    let path = targets_path(app_data);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = fs::read(&path).map_err(|e| format!("无法读取飞书常用目标：{e}"))?;
    let parsed: Value =
        serde_json::from_slice(&bytes).map_err(|_| "飞书常用目标文件格式错误".to_string())?;
    Ok(parsed.as_array().cloned().unwrap_or_default())
}

fn write_targets_file(app_data: &Path, items: &[Value]) -> Result<(), String> {
    let path = targets_path(app_data);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
    }
    let tmp = path.with_extension("tmp");
    let bytes = serde_json::to_vec_pretty(items).map_err(|e| e.to_string())?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp)
        .map_err(|e| format!("无法写入飞书常用目标：{e}"))?;
    file.write_all(&bytes)
        .map_err(|e| format!("写入飞书常用目标失败：{e}"))?;
    let _ = file.sync_all();
    drop(file);
    fs::rename(&tmp, &path).map_err(|e| format!("保存飞书常用目标失败：{e}"))?;
    Ok(())
}

pub(crate) fn list_targets(app_data: &Path) -> Result<Value, String> {
    let _guard = targets_guard().lock().map_err(|_| "常用目标锁不可用")?;
    Ok(json!({"targets": read_targets_file(app_data)?}))
}

fn read_document_store(root: &cap_std::fs::Dir, name: &str) -> Result<Option<Value>, String> {
    use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
    const MAX: u64 = 16 * 1024 * 1024;
    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = match root.open_with(name, &options) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("飞书会话记录无法读取".into()),
    };
    let metadata = file.metadata().map_err(|_| "飞书会话记录无法读取")?;
    if !metadata.is_file() || metadata.len() > MAX {
        return Err("飞书会话记录格式或大小异常".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX + 1).read_to_end(&mut bytes).map_err(|_| "飞书会话记录无法读取")?;
    if bytes.len() as u64 > MAX {
        return Err("飞书会话记录超过读取限制".into());
    }
    serde_json::from_slice(&bytes).map(Some).map_err(|_| "飞书会话记录格式无效".into())
}

pub(super) fn document_messages(app_data: &Path, thread: &str) -> Result<Value, String> {
    use cap_fs_ext::DirExt;
    use sha2::{Digest, Sha256};
    if !crate::conversations::is_thread_id(thread) {
        return Err("飞书会话编号无效".into());
    }
    let sha = |text: &str| format!("{:x}", Sha256::digest(text.as_bytes()));
    let root = cap_std::fs::Dir::open_ambient_dir(app_data, cap_std::ambient_authority())
        .map_err(|_| "飞书会话记录目录无法读取")?;
    let mut messages = Vec::new();
    if let Some(sources) = read_document_store(&root, "lark-document-sources.json")? {
        let map = sources.as_object().ok_or("飞书资料记录格式无效")?;
        if let Some(source) = map.get(thread) {
            if source["kind"] != "feishu_document" || source["trust"] != "external_reference"
                || !source["body"].as_str().is_some_and(|body| source["sha256"] == sha(body))
            {
                return Err("飞书资料记录损坏".into());
            }
            messages.push(json!({"kind":"source","message":"已取得的飞书参考资料。","source":source}));
        }
    }
    if let Some(requests) = read_document_store(&root, "lark-document-requests.json")? {
        let entries = requests.as_array().ok_or("飞书操作记录格式无效")?;
        for entry in entries.iter().filter(|entry| entry["threadId"] == thread) {
            let source = entry["markdown"].as_str().ok_or("飞书文稿内容无法读取")?;
            let identity = serde_json::to_string(&[
                &entry["cwd"], &entry["projectId"], &entry["accountId"], &entry["operation"],
                &entry["targetUrl"], &entry["sourcePath"], &entry["sourceSha256"],
            ]).map_err(|_| "飞书操作记录格式无效")?;
            if entry["sourceSha256"] != sha(source) || entry["fingerprint"] != sha(&identity)
                || !entry["id"].as_str().is_some_and(crate::conversations::is_thread_id)
                || !matches!(entry["state"].as_str(), Some("preview" | "inflight" | "unknown" | "verified" | "readback_matched" | "superseded"))
            {
                return Err("飞书操作记录损坏".into());
            }
            let mut request = entry.clone();
            if request["state"] == "preview" {
                let claims = root.open_dir_nofollow("lark-document-claims");
                if let Ok(claims) = claims {
                    let claim = format!("{}.json", sha(&identity));
                    match claims.symlink_metadata(claim) {
                        Ok(_) => request["state"] = json!("unknown"),
                        Err(error) if error.kind() == ErrorKind::NotFound => {}
                        Err(_) => return Err("飞书操作领取状态无法读取".into()),
                    }
                } else if claims.is_err_and(|error| error.kind() != ErrorKind::NotFound) {
                    return Err("飞书操作领取目录无法读取".into());
                }
            }
            let (kind, message) = if request["state"] == "preview" {
                ("preview", "阅读正文后，在此条消息确认本次云端操作。")
            } else {
                ("result", "请核对本次云端结果。")
            };
            messages.push(json!({"kind":kind,"message":message,"request":request}));
        }
    }
    Ok(json!(messages))
}

pub(crate) fn upsert_target(app_data: &Path, input: &Value) -> Result<Value, String> {
    let (id, name, url, kind) = normalize_target(input)?;
    let _guard = targets_guard().lock().map_err(|_| "常用目标锁不可用")?;
    let mut targets = read_targets_file(app_data)?;
    let now = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    if let Some(target_id) = id {
        let Some(slot) = targets
            .iter_mut()
            .find(|row| row["id"].as_str() == Some(target_id.as_str()))
        else {
            return Err("要修改的常用目标不存在".into());
        };
        *slot = json!({
            "id": target_id,
            "name": name,
            "url": url,
            "kind": kind,
            "updatedAt": now,
        });
    } else {
        if targets.len() >= MAX_TARGETS {
            return Err("常用目标数量已达上限（500 条）".into());
        }
        targets.push(json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "name": name,
            "url": url,
            "kind": kind,
            "updatedAt": now,
        }));
    }
    write_targets_file(app_data, &targets)?;
    Ok(json!({"targets": targets}))
}

pub(crate) fn remove_target(app_data: &Path, id: &str) -> Result<Value, String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("缺少常用目标编号".into());
    }
    let _guard = targets_guard().lock().map_err(|_| "常用目标锁不可用")?;
    let mut targets = read_targets_file(app_data)?;
    let before = targets.len();
    targets.retain(|row| row["id"].as_str() != Some(id));
    if targets.len() == before {
        return Err("未找到对应的常用目标".into());
    }
    write_targets_file(app_data, &targets)?;
    Ok(json!({"targets": targets}))
}

pub(super) async fn handle_targets(
    backend: Arc<Backend>,
    method: Method,
    body: Incoming,
) -> Response<Body> {
    let app_data = backend.engine.app_data.clone();
    match method {
        Method::GET => {
            match tokio::task::spawn_blocking(move || list_targets(&app_data)).await {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::INTERNAL_SERVER_ERROR, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "读取飞书常用目标失败"),
            }
        }
        Method::PUT => {
            let bytes = match Limited::new(body, MAX_BODY_BYTES).collect().await {
                Ok(b) => b.to_bytes(),
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "请求体过大"),
            };
            let input: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(_) => return error(StatusCode::BAD_REQUEST, "常用目标参数必须是有效 JSON"),
            };
            match tokio::task::spawn_blocking(move || upsert_target(&app_data, &input)).await {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "保存飞书常用目标失败"),
            }
        }
        Method::DELETE => {
            let bytes = match Limited::new(body, MAX_BODY_BYTES).collect().await {
                Ok(b) => b.to_bytes(),
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "请求体过大"),
            };
            let input: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(_) => return error(StatusCode::BAD_REQUEST, "请求体必须是有效 JSON"),
            };
            let id = input["id"].as_str().unwrap_or("").to_string();
            match tokio::task::spawn_blocking(move || remove_target(&app_data, &id)).await {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "删除飞书常用目标失败"),
            }
        }
        _ => error(StatusCode::METHOD_NOT_ALLOWED, "不支持的请求方式"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_json_and_text_lark_auth_status() {
        let parsed = parse_auth_status(
            r#"{"loggedIn":true,"user":{"name":"西里"},"scopes":["docx:read"]}"#,
        );
        assert_eq!(parsed["userAuthState"], "ready");
        assert_eq!(parsed["identity"], "西里");
        assert_eq!(parsed["scopes"][0], "docx:read");

        let text = parse_auth_status("Status: not logged in");
        assert_eq!(text["userAuthState"], "needsAuthorization");

        let needs_refresh = parse_auth_status(
            r#"{"identity":"user","tokenStatus":"needs_refresh","refreshExpiresAt":"2099-01-01T00:00:00+08:00","userName":"示例用户","scope":"base:app:read docs:document:readonly offline_access"}"#,
        );
        assert_eq!(needs_refresh["userAuthState"], "ready");
        assert_eq!(needs_refresh["identity"], "示例用户");
        assert_eq!(needs_refresh["scopes"].as_array().unwrap().len(), 3);

        let expired_refresh = parse_auth_status(
            r#"{"identity":"user","tokenStatus":"needs_refresh","refreshExpiresAt":"2020-01-01T00:00:00+08:00","userName":"示例用户"}"#,
        );
        assert_eq!(expired_refresh["userAuthState"], "needsRefresh");
    }

    #[test]
    fn lark_common_targets_crud_and_url_validation() {
        let dir = tempfile::tempdir().unwrap();
        let created = upsert_target(
            dir.path(),
            &json!({
                "name": "选题知识库",
                "url": "https://example.feishu.cn/wiki/Abc123_xyz?from=share#top"
            }),
        )
        .unwrap();
        let rows = created["targets"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["kind"], "wiki");
        assert_eq!(rows[0]["url"], "https://example.feishu.cn/wiki/Abc123_xyz");

        let id = rows[0]["id"].as_str().unwrap().to_string();
        let updated = upsert_target(
            dir.path(),
            &json!({
                "id": id,
                "name": "主文档目录",
                "url": "https://docs.feishu.cn/drive/folder/Fld999"
            }),
        )
        .unwrap();
        assert_eq!(updated["targets"][0]["kind"], "folder");
        assert_eq!(updated["targets"][0]["name"], "主文档目录");

        assert!(upsert_target(
            dir.path(),
            &json!({"name": "非法域名", "url": "https://evil.example.com/wiki/123"})
        )
        .is_err());

        let after_del = remove_target(dir.path(), &id).unwrap();
        assert!(after_del["targets"].as_array().unwrap().is_empty());
    }
}
