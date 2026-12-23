use super::{Reply, FEISHU};
use serde_json::Value;
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use url::Url;

const MAX_RESPONSE: u64 = 16 * 1024 * 1024;

pub(super) fn post(url: &Url, token: Option<&str>, body: &Value) -> Result<Reply, String> {
    let config = request_config(url, token, body)?;
    if is_retryable_feishu_read_post(url) {
        send_bounded_retryable("POST", &config, MAX_RESPONSE)
    } else {
        send("POST", &config)
    }
}

fn is_retryable_feishu_read_post(url: &Url) -> bool {
    let Ok(origin) = Url::parse(FEISHU) else {
        return false;
    };
    if url.origin() != origin.origin() {
        return false;
    }
    if url.path() == "/open-apis/auth/v3/tenant_access_token/internal" {
        return true;
    }
    let Some(parts) = url.path_segments().map(|items| items.collect::<Vec<_>>()) else {
        return false;
    };
    matches!(
        parts.as_slice(),
        [
            "open-apis",
            "bitable",
            "v1",
            "apps",
            base,
            "tables",
            table,
            "records",
            "search" | "batch_get"
        ] if super::valid_id(base) && super::valid_id(table)
    )
}

pub(super) fn put_status(url: &Url, token: &str, body: &Value) -> Result<Reply, String> {
    record_update_url(url)?;
    let fields = body["fields"].as_object().ok_or("飞书回写字段无效")?;
    let note = fields.get("备注");
    let statuses: Vec<_> = fields.iter().filter(|(key, _)| matches!(key.as_str(), "小红书发布状态" | "抖音发布状态")).collect();
    if body.as_object().is_none_or(|body| body.len() != 1)
        || statuses.len() != 1 || fields.len() != 1 + usize::from(note.is_some())
        || !matches!(statuses[0].1.as_str(), Some("发布中" | "已发布" | "发布失败"))
        || note.is_some_and(|value| statuses[0].1 != "发布失败" || !value.is_string())
    {
        return Err("飞书回写字段无效".into());
    }
    send("PUT", &request_config(url, Some(token), body)?)
}

fn record_update_url(url: &Url) -> Result<(), String> {
    let parts = url
        .path_segments()
        .ok_or("飞书回写地址无效")?
        .collect::<Vec<_>>();
    match parts.as_slice() {
        ["open-apis", "bitable", "v1", "apps", base, "tables", table, "records", record]
            if [base, table, record]
                .into_iter()
                .all(|id| super::valid_id(id))
                && url.query().is_none()
                && url.fragment().is_none() =>
        {
            ()
        }
        _ => return Err("飞书回写地址无效".into()),
    }
    Ok(())
}

pub(super) fn put_promotion(url: &Url, token: &str, body: &Value) -> Result<Reply, String> {
    record_update_url(url)?;
    let fields = body["fields"].as_object().ok_or("飞书特价回写字段无效")?;
    if body.as_object().is_none_or(|body| body.len() != 1)
        || fields.len() != 4
        || fields
            .get("已核验促销价")
            .and_then(Value::as_f64)
            .is_none_or(|value| !value.is_finite() || value <= 0.0)
        || fields
            .get("特价核验时间")
            .and_then(Value::as_u64)
            .is_none_or(|value| value == 0 || value > 253_402_300_799_999)
        || body["fields"]["执行状态"] != "已提交"
        || fields
            .get("处理结果")
            .and_then(Value::as_str)
            .is_none_or(|note| note.is_empty() || note.len() > 80_000)
    {
        return Err("飞书特价回写字段无效".into());
    }
    send("PUT", &request_config(url, Some(token), body)?)
}

pub(super) fn product_fields(url: &Url, token: &str) -> Result<Reply, String> {
    let segments = url
        .path_segments()
        .ok_or("飞书特价字段地址无效")?
        .collect::<Vec<_>>();
    if !matches!(segments.as_slice(),["open-apis","bitable","v1","apps",base,"tables",table,"fields"]
        if super::valid_id(base)&&super::valid_id(table))
        || url.fragment().is_some()
        || url.query_pairs().any(|(key, value)| match key.as_ref() {
            "page_size" => value != "100",
            "page_token" => value.is_empty() || !super::valid_text(&value, 2000),
            _ => true,
        })
    {
        return Err("飞书特价字段地址无效".into());
    }
    send("GET", &request_config_parts(url, Some(token), None)?)
}

pub(in crate::backend::publishing) fn get_yixiaoer(
    url: &Url,
    api_key: &str,
) -> Result<Reply, String> {
    yixiaoer("GET", url, api_key, None)
}

pub(in crate::backend::publishing) fn submit_yixiaoer(
    url: &Url,
    api_key: &str,
    body: &Value,
) -> Result<Reply, String> {
    yixiaoer("POST", url, api_key, Some(body))
}

fn yixiaoer(method: &str, url: &Url, api_key: &str, body: Option<&Value>) -> Result<Reply, String> {
    let origin = Url::parse("https://www.yixiaoer.cn").map_err(|_| "蚁小二连接地址无效")?;
    let product_read = method == "GET" && body.is_none() && yixiaoer_product_read(url);
    let allowed = match (method, url.path(), body) {
        ("POST", "/api/taskSets/v2", Some(body)) => body.is_object() && url.query().is_none(),
        (
            "GET",
            "/api/teams"
            | "/api/v2/platform/accounts"
            | "/api/platform-accounts"
            | "/api/storages/cloud-publish/upload-url"
            | "/api/v2/taskSets"
            | "/api/taskSets",
            None,
        ) => true,
        ("GET", "/api/contents/overviews", None) => {
            let pairs: Vec<_> = url.query_pairs().collect();
            matches!(pairs.as_slice(),[(platform,name),(account,id),(page,index),(size,limit)]
                if platform == "platform" && matches!(name.as_ref(),"小红书"|"抖音")
                && account == "platformAccountId" && super::valid_text(id,200)
                && page == "page" && index.parse::<usize>().is_ok_and(|index|(1..=10).contains(&index))
                && size == "size" && limit == "100")
        }
        ("GET", "/api/overview/incremental", None) => {
            let pairs: Vec<_> = url.query_pairs().collect();
            match pairs.as_slice() {
                [(platform,name),(start,from),(end,to),other @ ..]
                  if platform == "platform" && matches!(name.as_ref(),"小红书"|"抖音")
                    && start == "startTime" && end == "endTime"
                    && from.parse::<i64>().ok().zip(to.parse::<i64>().ok())
                        .is_some_and(|(from,to)|to.checked_sub(from).is_some_and(|span|(0..91*86_400_000).contains(&span))) =>
                    other.is_empty() || matches!(other,[(key,name)] if key == "name" && super::valid_text(name,80)),
                _=>false,
            }
        }
        ("GET", _, None) => {
            product_read || yixiaoer_music_read(url)
        }
        _ => false,
    };
    if url.origin() != origin.origin()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !allowed
        || api_key.trim().is_empty()
        || !super::valid_text(api_key, 8192)
    {
        return Err("蚁小二请求参数无效".into());
    }
    let auth = serde_json::to_string(&format!("Authorization: {api_key}"))
        .map_err(|_| "无法准备蚁小二查询")?;
    let address = serde_json::to_string(url.as_str()).map_err(|_| "无法准备蚁小二查询")?;
    let client = if url.path() == "/api/overview/incremental" {
        "header = \"x-client: web\"\nheader = \"x-platform: windows\"\nheader = \"x-version: 2.7.3\"\n"
    } else {
        "header = \"x-client: openclaw\"\nheader = \"Content-Type: application/json\"\n"
    };
    let mut config = format!("url = {address}\nheader = {auth}\n{client}");
    if let Some(body) = body {
        let payload = serde_json::to_string(&body.to_string()).map_err(|_| "无法准备蚁小二请求")?;
        config.push_str(&format!("data-binary = {payload}\n"));
    }
    if product_read || matches!(url.path(),"/api/contents/overviews"|"/api/overview/incremental") {
        send_bounded(method, &config, 2_000_000)
    } else if method == "POST" && url.path() == "/api/taskSets/v2" {
        // 严禁对写提交接口自动重试，仅适度放宽海外提交超时窗口。
        send_bounded_once(method, &config, MAX_RESPONSE, "60")
    } else {
        send(method, &config)
    }
}

fn yixiaoer_music_read(url: &Url) -> bool {
    let parts = url.path_segments().map(|items| items.collect::<Vec<_>>());
    if matches!(parts.as_deref(), Some(["api", "platform-accounts", account, "music","category"])
        if super::valid_id(account))
    {
        return url.query().is_none();
    }
    if !matches!(parts.as_deref(), Some(["api", "platform-accounts", account, "music"])
        if super::valid_id(account))
    {
        return false;
    }
    let mut query = url.query_pairs();
    let search = match query.next() {
        Some((key, value)) if key == "keyWord" => super::valid_text(&value, 2000),
        Some((key, value)) if key == "categoryId" => !value.is_empty()
            && super::valid_text(&value, 2000)
            && query.next().is_some_and(|(key, name)| key == "categoryName"
                && !name.is_empty() && super::valid_text(&name, 2000)),
        _ => false,
    };
    search && query.next().is_none_or(|(key, next)| key == "nextPage"
        && !next.is_empty() && super::valid_text(&next, 2000) && query.next().is_none())
}

fn yixiaoer_product_read(url: &Url) -> bool {
    let Some(parts) = url.path_segments().map(|items| items.collect::<Vec<_>>()) else {
        return false;
    };
    let ["api", "platform-accounts", account, action] = parts.as_slice() else {
        return false;
    };
    if !super::valid_id(account) || account.len() > 128 {
        return false;
    }
    match *action {
        "entitlements" => url.query().is_none(),
        "goods" => {
            let mut seen = std::collections::HashSet::new();
            url.query_pairs().all(|(field, value)| {
                let limit = match field.as_ref() {
                    "keyWord" => 200,
                    "nextPage" => 2000,
                    _ => return false,
                };
                super::valid_text(&value, limit) && seen.insert(field)
            })
        }
        _ => false,
    }
}

pub(in crate::backend::publishing) fn upload_yixiaoer_asset(
    app_data: &Path,
    url: &Url,
    bytes: &[u8],
    mime: &str,
) -> Result<(), String> {
    let mut last_error = String::new();
    for attempt in 0..2 {
        let mut cursor = std::io::Cursor::new(bytes);
        match upload_yixiaoer_reader(app_data, url, &mut cursor, bytes.len() as u64, mime) {
            Ok(()) => return Ok(()),
            Err((retryable, error)) if attempt == 0 && retryable => {
                eprintln!("[publishing.transport] yixiaoer asset upload stalled/interrupted, retrying once: {error}");
                last_error = error;
                std::thread::sleep(std::time::Duration::from_secs(2));
            }
            Err((_, error)) => return Err(error),
        }
    }
    Err(last_error)
}

pub(in crate::backend::publishing) fn upload_yixiaoer_file(
    app_data: &Path,
    url: &Url,
    file: &mut std::fs::File,
    size: u64,
    mime: &str,
) -> Result<(), String> {
    use std::io::Seek;
    let start_pos = file.stream_position().unwrap_or(0);
    let mut last_error = String::new();
    for attempt in 0..2 {
        if attempt > 0 {
            file.seek(std::io::SeekFrom::Start(start_pos))
                .map_err(|_| "素材文件重置读取位置失败")?;
        }
        let mut reader = std::io::Read::take(&mut *file, size);
        match upload_yixiaoer_reader(app_data, url, &mut reader, size, mime) {
            Ok(()) => return Ok(()),
            Err((retryable, error)) if attempt == 0 && retryable => {
                eprintln!("[publishing.transport] yixiaoer file upload stalled/interrupted, retrying once: {error}");
                last_error = error;
                std::thread::sleep(std::time::Duration::from_secs(2));
            }
            Err((_, error)) => return Err(error),
        }
    }
    Err(last_error)
}

fn upload_yixiaoer_reader(
    app_data: &Path,
    url: &Url,
    reader: &mut impl std::io::Read,
    size: u64,
    mime: &str,
) -> Result<(), (bool, String)> {
    let is_video = matches!(mime, "video/mp4" | "video/quicktime");
    let is_image = matches!(mime, "image/png" | "image/jpeg" | "image/webp");
    if !valid_yixiaoer_upload(url) || size == 0 || (!is_image && !is_video) {
        return Err((false, "蚁小二素材上传地址或格式无效".into()));
    }
    let address =
        serde_json::to_string(url.as_str()).map_err(|_| (false, "无法准备素材上传".into()))?;
    let config = format!(
        "url = {address}\nheader = \"Content-Type: {mime}\"\nheader = \"Content-Length: {size}\"\n"
    );
    let mut temporary = tempfile::Builder::new()
        .prefix(".publishing-upload-")
        .make_in(app_data, super::connection::private_new_file)
        .map_err(|_| (false, "无法准备私有签名上传配置".into()))?;
    temporary
        .write_all(config.as_bytes())
        .and_then(|_| temporary.flush())
        .map_err(|_| (false, "无法保存私有签名上传配置".into()))?;
    let config = temporary.into_temp_path();
    let timeout = if is_video { "600" } else { "120" };
    let mut command =
        system_command_with_config("PUT", timeout, config.as_ref()).map_err(|e| (false, e))?;
    let sink = if cfg!(windows) { "NUL" } else { "/dev/null" };
    command.args([
        "--fail",
        "--globoff",
        "--speed-limit",
        "10240",
        "--speed-time",
        "60",
        "--output",
        sink,
        "--write-out",
        "%{http_code}",
        "--upload-file",
        "-",
    ]);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| (false, "素材上传客户端无法启动".into()))?;
    let wrote = child
        .stdin
        .take()
        .ok_or((false, "素材上传请求无法准备".into()))
        .and_then(|mut stdin| {
            let copied = std::io::copy(reader, &mut stdin)
                .map_err(|_| (true, "素材上传未完成".into()))?;
            if copied != size {
                return Err((false, "素材上传长度与预期不符".into()));
            }
            Ok(())
        });
    if wrote.is_err() {
        let _ = child.kill();
    }
    let returned = child
        .wait_with_output()
        .map_err(|_| (true, "素材上传未取得结果".into()))?;
    wrote?;
    let status = std::str::from_utf8(&returned.stdout)
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok());
    let media_label = if is_video { "视频" } else { "图片" };
    if returned.status.success() && status.is_some_and(|code| (200..300).contains(&code)) {
        Ok(())
    } else if let Some(code) = status.filter(|code| *code > 0) {
        let retryable = code >= 500 || code == 408 || code == 429;
        Err((
            retryable,
            format!("蚁小二{media_label}上传失败（HTTP {code}），尚未提交发布任务"),
        ))
    } else {
        let exit_code = returned.status.code();
        Err((
            is_retryable_curl_code(exit_code),
            format!(
                "蚁小二{media_label}上传中断（连接错误 {}），尚未提交发布任务",
                exit_code.unwrap_or(-1)
            ),
        ))
    }
}

pub(in crate::backend::publishing) fn valid_yixiaoer_upload(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
        && url.host_str().is_some_and(|host| {
            ["aliyuncs.com", "myqcloud.com"].into_iter().any(|allowed| {
                host == allowed
                    || host
                        .strip_suffix(allowed)
                        .is_some_and(|head| head.ends_with('.'))
            })
        })
}

fn send(method: &str, config: &str) -> Result<Reply, String> {
    send_bounded(method,config,MAX_RESPONSE)
}

pub(super) fn upload_form(
    app_data: &Path, endpoint: &str, token: &str, fields: &[(&str,String)],
    input: &mut impl Read, size: u64,
) -> Result<Reply, String> {
    if !matches!(endpoint, "upload_all"|"upload_part") || !super::valid_id(token)
        || size == 0 || size > 20*1024*1024
        || fields.iter().any(|(name,value)| !matches!(*name,
            "file_name"|"parent_type"|"parent_node"|"size"|"upload_id"|"seq"|"checksum")
            || value.chars().any(char::is_control))
    {
        return Err("飞书附件上传参数无效".into());
    }
    let json = |value: &str| serde_json::to_string(value).map_err(|_| "飞书附件请求无法编码");
    let url = format!("{FEISHU}/open-apis/drive/v1/medias/{endpoint}");
    let mut config = format!("url = {}\nheader = {}\n", json(&url)?,
        json(&format!("Authorization: Bearer {token}"))?);
    for (name,value) in fields {
        config.push_str(&format!("form-string = {}\n",json(&format!("{name}={value}"))?));
    }
    config.push_str("form = \"file=@-;filename=material;type=application/octet-stream\"\n");
    let mut temporary = tempfile::Builder::new().prefix(".feishu-upload-")
        .make_in(app_data, super::connection::private_new_file)
        .map_err(|_| "无法准备私有飞书附件请求")?;
    temporary.write_all(config.as_bytes()).and_then(|()|temporary.flush())
        .map_err(|_| "无法准备飞书附件请求")?;
    let config = temporary.into_temp_path();
    let mut command = system_command_with_config("POST","120",config.as_ref())?;
    command.args(["--write-out","\n%{http_code}"]);
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|_| "飞书附件连接无法启动")?;
    let output = (|| -> Result<Vec<u8>,String> {
        let mut sink = child.stdin.take().ok_or("飞书附件请求不可写")?;
        let sent = std::io::copy(&mut input.take(size+1),&mut sink).map_err(|_| "飞书附件发送失败")?;
        drop(sink);
        if sent != size { return Err("飞书附件字节数与确认内容不一致".into()); }
        let mut bytes = Vec::new();
        child.stdout.take().ok_or("飞书附件结果不可读取")?.take(64*1024+1)
            .read_to_end(&mut bytes).map_err(|_| "飞书附件结果不可读取")?;
        if bytes.len() > 64*1024 { return Err("飞书附件响应超出范围".into()); }
        Ok(bytes)
    })();
    if output.is_err() { let _ = child.kill(); }
    let status = child.wait().map_err(|_| "飞书附件结果未确认")?;
    if !status.success() { return Err("飞书附件上传未完成".into()); }
    parse_output(&output?)
}

fn send_bounded(method: &str, config: &str, limit: u64) -> Result<Reply, String> {
    if method != "GET" {
        return send_bounded_once(method, config, limit, "30");
    }
    send_bounded_retryable(method, config, limit)
}

fn send_bounded_retryable(method: &str, config: &str, limit: u64) -> Result<Reply, String> {
    let delays = [1u64, 3u64];
    for attempt in 0..=delays.len() {
        match send_bounded_once_status(method, config, limit, "30") {
            Ok(reply) => return Ok(reply),
            Err((code, message)) => {
                if attempt < delays.len() && is_retryable_curl_code(code) {
                    std::thread::sleep(std::time::Duration::from_secs(delays[attempt]));
                    continue;
                }
                return Err(message);
            }
        }
    }
    Err("无法建立 HTTPS 连接，请检查网络".into())
}

fn is_retryable_curl_code(code: Option<i32>) -> bool {
    matches!(code, Some(6 | 7 | 28 | 35 | 52 | 56))
}

fn send_bounded_once(
    method: &str,
    config: &str,
    limit: u64,
    timeout: &str,
) -> Result<Reply, String> {
    send_bounded_once_status(method, config, limit, timeout).map_err(|(_, message)| message)
}

fn sanitize_curl_stderr(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let mut parts = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.contains("authorization")
            || lower.contains("bearer ")
            || lower.contains("token")
            || lower.contains("secret")
            || lower.contains("apikey")
        {
            continue;
        }
        // 剥离任何 URL 中的路径与 query 参数，仅保留主机与错误描述。
        let scrubbed: String = trimmed
            .split_whitespace()
            .map(|word| {
                if let Some(rest) = word
                    .strip_prefix("https://")
                    .or_else(|| word.strip_prefix("http://"))
                {
                    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
                    format!("https://{host}/<redacted>")
                } else {
                    word.to_owned()
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        parts.push(scrubbed);
        if parts.len() >= 3 {
            break;
        }
    }
    let joined = parts.join(" | ");
    if joined.len() > 240 {
        let mut end = 240;
        while !joined.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &joined[..end])
    } else {
        joined
    }
}

fn send_bounded_once_status(
    method: &str,
    config: &str,
    limit: u64,
    timeout: &str,
) -> Result<Reply, (Option<i32>, String)> {
    let mut command = system_command(method, timeout).map_err(|error| (None, error))?;
    command.args(["--write-out", "\n%{http_code}"]);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| (None, "系统 HTTPS 客户端无法启动".into()))?;
    let mut stderr_handle = child.stderr.take();
    let stderr_reader = std::thread::spawn(move || {
        let mut err_bytes = Vec::new();
        if let Some(stream) = stderr_handle.take() {
            let _ = stream.take(1024).read_to_end(&mut err_bytes);
        }
        err_bytes
    });
    let output = (|| -> Result<Vec<u8>, String> {
        child
            .stdin
            .take()
            .ok_or("无法准备连接请求")?
            .write_all(config.as_bytes())
            .map_err(|_| "无法准备连接请求")?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .ok_or("连接响应无法读取")?
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "连接响应无法读取")?;
        if bytes.len() as u64 > limit {
            return Err("响应超出单页读取范围".into());
        }
        Ok(bytes)
    })();
    if output.is_err() {
        let _ = child.kill();
    }
    let status = child
        .wait()
        .map_err(|_| (None, "HTTPS 连接进程未完成".into()))?;
    let err_bytes = stderr_reader.join().unwrap_or_default();
    let bytes = output.map_err(|error| (status.code(), error))?;
    if !status.success() {
        let summary = sanitize_curl_stderr(&err_bytes);
        if summary.is_empty() {
            eprintln!("[publishing.transport] curl {method} failed (code={:?})", status.code());
        } else {
            eprintln!(
                "[publishing.transport] curl {method} failed (code={:?}): {summary}",
                status.code()
            );
        }
        return Err((status.code(), curl_error_message(status.code()).into()));
    }
    parse_output(&bytes).map_err(|error| (None, error))
}

fn curl_error_message(code: Option<i32>) -> &'static str {
    match code {
        Some(6) => "无法解析域名，请检查网络或 DNS",
        Some(7) => "无法连接目标服务器，请检查网络",
        Some(28) => "HTTPS 请求超时，请检查网络或稍后重试",
        Some(35) => "HTTPS 安全握手失败，请检查网络或代理设置",
        Some(52) => "目标服务器未返回响应，请稍后重试",
        Some(56) => "网络连接中途断开，请稍后重试",
        _ => "无法建立 HTTPS 连接，请检查网络",
    }
}

pub(in crate::backend) fn system_command(method: &str, timeout: &str) -> Result<Command, String> {
    system_command_with_config(method, timeout, Path::new("-"))
}

fn system_command_with_config(
    method: &str,
    timeout: &str,
    config: &Path,
) -> Result<Command, String> {
    let executable = system_curl()?;
    let system_directory = executable.parent().ok_or("系统 HTTPS 客户端路径无效")?;
    let mut command = Command::new(&executable);
    command.env_clear().current_dir(system_directory);
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command
        .args(["--disable", "--silent", "--show-error", "--config"])
        .arg(config);
    command.args([
        "--proto",
        "=https",
        "--request",
        method,
        "--connect-timeout",
        "20",
        "--max-time",
        timeout,
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let system_root = system_directory
            .parent()
            .ok_or("Windows 系统目录无法读取")?;
        command
            .env("SystemRoot", system_root)
            .creation_flags(0x0800_0000);
    }
    Ok(command)
}

pub(super) enum MediaError {
    Unauthorized,
    Failed(String),
}

pub(super) fn download_media(
    url: &Url,
    token: &str,
    size: u64,
    output: &mut impl Write,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(u64, String), MediaError> {
    use sha2::{Digest, Sha256};
    let mut run = || -> Result<_, String> {
        let origin = Url::parse(FEISHU).map_err(|_| "飞书连接地址无效")?;
        let id = url
            .path()
            .strip_prefix("/open-apis/drive/v1/medias/")
            .and_then(|path| path.strip_suffix("/download"));
        if url.origin() != origin.origin()
            || !url.username().is_empty()
            || url.password().is_some()
            || id.is_none_or(|id| !super::valid_id(id))
            || !super::valid_id(token)
        {
            return Err("飞书附件下载地址无效".into());
        }
        let url = serde_json::to_string(url.as_str()).map_err(|_| "无法准备飞书附件下载")?;
        let header = serde_json::to_string(&format!("Authorization: Bearer {token}"))
            .map_err(|_| "无法准备飞书附件下载")?;
        let config = format!("url = {url}\nheader = {header}\n");
        guard()?;
        let mut command = system_command("GET", "360")?;
        command.args([
            "--fail",
            "--speed-limit",
            "10240",
            "--speed-time",
            "60",
            "--max-filesize",
            &size.to_string(),
            "--write-out",
            "%{stderr}%{http_code}",
        ]);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| "系统 HTTPS 客户端无法启动")?;
        let data = (|| -> Result<_, String> {
            child
                .stdin
                .take()
                .ok_or("无法准备飞书附件下载")?
                .write_all(config.as_bytes())
                .map_err(|_| "无法准备飞书附件下载")?;
            let mut source = child.stdout.take().ok_or("飞书附件数据无法读取")?;
            let mut hash = Sha256::new();
            let mut length = 0u64;
            let mut buffer = vec![0; 128 * 1024];
            loop {
                let read = source.read(&mut buffer).map_err(|_| "飞书附件下载中断")?;
                if read == 0 {
                    break;
                }
                guard()?;
                length += read as u64;
                if length > size {
                    return Err("飞书附件大小与记录不一致".into());
                }
                output
                    .write_all(&buffer[..read])
                    .map_err(|_| "无法保存飞书附件")?;
                hash.update(&buffer[..read]);
            }
            Ok((length, format!("{:x}", hash.finalize())))
        })();
        if data.is_err() {
            let _ = child.kill();
        }
        let status = child.wait().map_err(|_| "飞书附件下载未完成")?;
        let (length, digest) = data?;
        let mut code = String::new();
        child
            .stderr
            .take()
            .ok_or("飞书附件未返回下载状态")?
            .take(16)
            .read_to_string(&mut code)
            .map_err(|_| "飞书附件未返回下载状态")?;
        if code.trim() == "401" {
            return Ok(None);
        }
        if !status.success() || code.trim() != "200" {
            return Err("飞书附件下载未成功".into());
        }
        if length != size {
            return Err("飞书附件大小与记录不一致".into());
        }
        Ok(Some((length, digest)))
    };
    match run() {
        Ok(Some(receipt)) => Ok(receipt),
        Ok(None) => Err(MediaError::Unauthorized),
        Err(error) => Err(MediaError::Failed(error)),
    }
}

// Keep the request URL, authorization header and body off process arguments.
// Curl reads this fixed-shape configuration from an anonymous stdin pipe.
fn request_config(url: &Url, token: Option<&str>, body: &Value) -> Result<String, String> {
    request_config_parts(url, token, Some(body))
}

fn request_config_parts(
    url: &Url,
    token: Option<&str>,
    body: Option<&Value>,
) -> Result<String, String> {
    let origin = Url::parse(FEISHU).map_err(|_| "飞书连接地址无效")?;
    if url.origin() != origin.origin() || !url.username().is_empty() || url.password().is_some() {
        return Err("飞书连接地址无效".into());
    }
    if body.is_some_and(|body| !body.is_object())
        || token.is_some_and(|token| !super::valid_id(token))
    {
        return Err("飞书请求格式无效".into());
    }
    let quoted = |value: &str| serde_json::to_string(value).map_err(|_| "无法准备飞书请求");
    let mut config = format!(
        "url = {}\nheader = \"Content-Type: application/json\"\n",
        quoted(url.as_str())?
    );
    if let Some(body) = body {
        config.push_str(&format!("data-binary = {}\n", quoted(&body.to_string())?));
    }
    if let Some(token) = token {
        config.push_str(&format!(
            "header = {}\n",
            quoted(&format!("Authorization: Bearer {token}"))?
        ));
    }
    Ok(config)
}

fn parse_output(bytes: &[u8]) -> Result<Reply, String> {
    let end = bytes
        .iter()
        .rposition(|byte| *byte == b'\n')
        .ok_or("HTTPS 连接未返回状态")?;
    let status = std::str::from_utf8(&bytes[end + 1..])
        .ok()
        .and_then(|text| text.trim().parse::<u16>().ok())
        .filter(|status| (100..600).contains(status))
        .ok_or("HTTPS 连接状态无效")?;
    let data = match serde_json::from_slice(&bytes[..end]) {
        Ok(value) => value,
        Err(_) if !(200..300).contains(&status) => Value::Null,
        Err(_) => return Err("服务返回了无法读取的响应".into()),
    };
    Ok(Reply { status, data })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn system_curl() -> Result<PathBuf, String> {
    Ok(PathBuf::from("/usr/bin/curl"))
}

#[allow(dead_code)]
pub(in crate::backend) fn verify_system_curl() -> Result<PathBuf, String> {
    let path = system_curl()?;
    let meta = std::fs::metadata(&path)
        .map_err(|_| format!("系统 HTTPS 客户端不存在：{}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("系统 HTTPS 客户端不是常规文件：{}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(format!("系统 HTTPS 客户端不可执行：{}", path.display()));
        }
    }
    Ok(path)
}

#[cfg(windows)]
fn system_curl() -> Result<PathBuf, String> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt};
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buffer = [0u16; 32_768];
    let size = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if size == 0 || size >= buffer.len() {
        return Err("Windows 系统目录无法读取".into());
    }
    Ok(PathBuf::from(OsString::from_wide(&buffer[..size])).join("curl.exe"))
}

#[cfg(test)]
pub(super) fn contract_probe(
    url: &Url,
    token: Option<&str>,
    body: &Value,
) -> Result<String, String> {
    request_config(url, token, body)
}

#[cfg(test)]
#[test]
fn retryable_feishu_read_post_allows_only_idempotent_reads() {
    for allowed in [
        "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
        "https://open.feishu.cn/open-apis/bitable/v1/apps/app123/tables/tbl456/records/search?page_size=80",
        "https://open.feishu.cn/open-apis/bitable/v1/apps/app123/tables/tbl456/records/batch_get",
    ] {
        assert!(is_retryable_feishu_read_post(&Url::parse(allowed).unwrap()), "{allowed}");
    }
    for forbidden in [
        "https://open.feishu.cn/open-apis/bitable/v1/apps/app123/tables/tbl456/records",
        "https://open.feishu.cn/open-apis/bitable/v1/apps/app123/tables/tbl456/records/batch_create",
        "https://open.feishu.cn/open-apis/drive/v1/medias/upload_all",
        "https://www.yixiaoer.cn/api/taskSets/v2",
    ] {
        assert!(!is_retryable_feishu_read_post(&Url::parse(forbidden).unwrap()), "{forbidden}");
    }
}
