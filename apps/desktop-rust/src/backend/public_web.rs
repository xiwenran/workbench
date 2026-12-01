use super::{error, json_response, research_control::Control, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response as HttpResponse, StatusCode};
use serde_json::{json, Value};
use std::{
    io::Read,
    net::{IpAddr, ToSocketAddrs},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::Url;

#[path = "public_web_formats.rs"]
mod formats;
#[path = "public_research.rs"]
pub(super) mod research;

const MAX_PAGE: usize = 10 * 1024 * 1024;
const MAX_LINK: usize = 4096;
const MAX_BODY: usize = 2 * 1024 * 1024;

pub(super) async fn handle(body: Incoming) -> HttpResponse<Body> {
    let bytes = match Limited::new(body, 32 * 1024).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "链接请求过大"),
    };
    let input: Value = match serde_json::from_slice(&bytes) {
        Ok(input) => input,
        Err(_) => return error(StatusCode::BAD_REQUEST, "链接请求格式无效"),
    };
    match tokio::task::spawn_blocking(move || load(&input)).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "链接读取未完成"),
    }
}

pub(super) fn load(input: &Value) -> Result<Value, String> {
    let kind = input["type"].as_str().ok_or("请选择链接类型")?;
    let link = input["url"].as_str().ok_or("请输入链接")?;
    let url = parse(link)?;
    let mut fetch = Fetch::new();
    let text = match kind {
        "url" => formats::webpage(&mut fetch, &url),
        "x" => formats::x_post(&mut fetch, &url),
        "youtube" => formats::youtube(&mut fetch, &url),
        _ => Err("请选择网页、X 或 YouTube 链接".into()),
    }?;
    if text.trim().is_empty() || text.len() > MAX_BODY {
        return Err("链接正文为空或超过 2 MiB".into());
    }
    Ok(json!({"content":text,"sourceUrl":url.as_str()}))
}

/// Intake uses the public-only connection path, including independent DNS checks on redirects.
pub(super) fn intake_source(original: &str) -> Result<Value, String> {
    use crate::workspace::knowledge::ingest::digest;

    let url = parse(original)?;
    let page = Fetch::new().get(&url, &[], None)?;
    if page.body.len() > 3 * 1024 * 1024 {
        return Err("来源响应超过 3 MiB 限制".into());
    }
    if page.url.path_segments().into_iter().flatten().any(|part| {
        matches!(
            part.to_ascii_lowercase().as_str(),
            "login" | "signin" | "sign-in" | "auth"
        )
    }) {
        return Err("来源需要登录，请提供可公开访问的正文".into());
    }
    let kind = page
        .content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let (title, body) = match kind.as_str() {
        "text/html" | "application/xhtml+xml" => formats::intake_html(&page.body, &page.url)?,
        "text/plain" | "text/markdown" => (None, page.body.trim().to_owned()),
        _ => return Err("来源格式无法作为公开正文读取".into()),
    };
    if body
        .chars()
        .filter(|ch| ch.is_alphanumeric())
        .take(20)
        .count()
        < 20
    {
        return Err("来源没有可用正文，请粘贴完整资料".into());
    }
    if body.len() > 128 * 1024 {
        return Err("来源正文超过 128 KiB 限制".into());
    }
    let retrieved = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| "无法记录资料取得时间")?;
    let missing = if title.is_some() {
        vec![]
    } else {
        vec!["title"]
    };
    Ok(
        json!({"kind":"public_url","originalUrl":original,"finalUrl":page.url.as_str(),
        "retrievedAt":retrieved,"title":title,"body":body,"sha256":digest(&body),
        "responseSha256":digest(&page.body),"missingFields":missing}),
    )
}

pub(super) fn account_redirect(start: &Url, allowed_hosts: &[&str]) -> Result<Url, String> {
    Fetch::new()
        .get_with(start, allowed_hosts, None, true)
        .map(|page| page.url)
}

fn parse(text: &str) -> Result<Url, String> {
    let text = text.trim();
    if text.len() > MAX_LINK {
        return Err("链接过长".into());
    }
    let mut url = Url::parse(text).map_err(|_| "请输入有效的公开网页地址")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("请选择无需登录的 HTTP 或 HTTPS 链接".into());
    }
    url.set_fragment(None);
    Ok(url)
}

struct Fetch {
    deadline: Instant,
    control: Option<Arc<Control>>,
}

struct Page {
    url: Url,
    body: String,
    content_type: String,
}

impl Fetch {
    fn new() -> Self {
        Self {
            deadline: Instant::now() + Duration::from_secs(30),
            control: None,
        }
    }

    fn controlled(control: Arc<Control>) -> Self {
        Self {
            control: Some(control),
            ..Self::new()
        }
    }

    fn get(
        &mut self,
        start: &Url,
        allowed_hosts: &[&str],
        path: Option<&str>,
    ) -> Result<Page, String> {
        self.get_with(start, allowed_hosts, path, false)
    }

    fn get_with(
        &mut self,
        start: &Url,
        allowed_hosts: &[&str],
        path: Option<&str>,
        research: bool,
    ) -> Result<Page, String> {
        let mut url = start.clone();
        let mut hosts = allowed_hosts;
        for _ in 0..=5 {
            if self
                .control
                .as_ref()
                .is_some_and(|control| control.stopping())
            {
                return Err("任务已停止".into());
            }
            if research && hosts.is_empty() {
                hosts = research::platform_hosts(&url)?;
            }
            if (!hosts.is_empty()
                && (url.scheme() != "https"
                    || url.port_or_known_default() != Some(443)
                    || !url.host_str().is_some_and(|host| hosts.contains(&host))))
                || path.is_some_and(|path| url.path() != path)
            {
                return Err("链接跳转到不受支持的网站".into());
            }
            let via_research_proxy = research && !hosts.is_empty();
            let target = if via_research_proxy { None } else { pin(&url)? };
            let remaining = self.deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("链接读取超时".into());
            }
            let response = request(
                &url,
                target.as_deref(),
                remaining,
                via_research_proxy,
                self.control.as_deref(),
            )?;
            if matches!(response.status, 301 | 302 | 303 | 307 | 308) {
                let linked = url
                    .join(&response.location)
                    .map_err(|_| "网页跳转地址无效")?;
                if response.location.is_empty() {
                    return Err("网页跳转缺少目标地址".into());
                }
                url = parse(linked.as_str())?;
                continue;
            }
            if !(200..300).contains(&response.status) {
                return Err(format!(
                    "网站未提供可读取的内容（HTTP {}）",
                    response.status
                ));
            }
            return Ok(Page {
                url,
                body: response.body,
                content_type: response.content_type,
            });
        }
        Err("网页跳转次数过多".into())
    }
}

fn pin(url: &Url) -> Result<Option<String>, String> {
    let host = url.host_str().ok_or("链接缺少域名")?;
    let port = url.port_or_known_default().ok_or("网页端口无效")?;
    if let Ok(address) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        return if public_address(address) {
            Ok(None)
        } else {
            Err("仅可读取公开网络地址".into())
        };
    }
    let ips = (host, port)
        .to_socket_addrs()
        .map_err(|_| "网站地址无法解析")?;
    let address = ips
        .map(|socket| socket.ip())
        .filter(|ip| public_address(*ip))
        .min_by_key(|ip| ip.is_ipv6())
        .ok_or("网站未解析到可访问的公开网络地址")?;
    let address = match address {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    };
    Ok(Some(format!("{host}:{port}:{address}")))
}

fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => match address.octets() {
            [0 | 10 | 127, ..]
            | [224..=255, ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 0, 0 | 2, _]
            | [192, 88, 99, _]
            | [192, 168, ..]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _] => false,
            _ => true,
        },
        IpAddr::V6(address) => match address.segments() {
            [0x2000..=0x3fff, ..]
                if !matches!(
                    address.segments(),
                    [0x2001, 0..=0x01ff | 0x0db8, ..] | [0x2002 | 0x3fff, ..]
                ) =>
            {
                true
            }
            _ => false,
        },
    }
}

struct Response {
    status: u16,
    location: String,
    body: String,
    content_type: String,
}

fn request(
    url: &Url,
    target: Option<&str>,
    remaining: Duration,
    research: bool,
    control: Option<&Control>,
) -> Result<Response, String> {
    let limit = if research { 3 * 1024 * 1024 } else { MAX_PAGE };
    let timeout = format!("{:.3}", remaining.as_secs_f64().max(0.001));
    let mut command = super::publishing::system_command("GET", &timeout)?;
    command.args([
        "--proto",
        "=http,https",
        "--globoff",
        "--max-filesize",
        &limit.to_string(),
    ]);
    if research {
        research_proxy(&mut command, "text/html,application/json;q=0.9,*/*;q=0.5");
    } else {
        command.args([
            "--compressed",
            "--user-agent",
            "Mozilla/5.0 (compatible; ContentWorkbench/1.1)",
        ]);
    }
    command.args([
        "--write-out",
        "\n%{http_code}\n%{content_type}\n%{redirect_url}",
    ]);
    if let Some(target) = target {
        command.args(["--resolve", target]);
    }
    let input = format!(
        "url = {}\n",
        serde_json::to_string(url.as_str()).map_err(|_| "网页地址无法准备")?
    );
    let consume = |output: std::process::ChildStdout| {
        let mut raw = Vec::new();
        output
            .take((limit + MAX_LINK + 512) as u64)
            .read_to_end(&mut raw)
            .map_err(|_| "网页响应读取中断")?;
        if raw.len() >= limit + MAX_LINK + 512 {
            return Err("网页内容超过大小限制".into());
        }
        Ok((raw, false))
    };
    let (raw, status) = match control {
        Some(control) => control.execute(command, input.as_bytes(), consume),
        None => Control::default().execute(command, input.as_bytes(), consume),
    }?;
    if !status.success() {
        return Err(if research {
            research_connection_error(status.code())
        } else {
            "网页读取失败，请检查网络和网站访问状态"
        }
        .into());
    }
    let mut parts = raw.rsplitn(4, |byte| *byte == b'\n');
    let location = parts
        .next()
        .and_then(|data| std::str::from_utf8(data).ok())
        .ok_or("网页跳转地址无效")?;
    let content_type = parts
        .next()
        .and_then(|data| std::str::from_utf8(data).ok())
        .ok_or("网页响应类型无效")?;
    let status = parts
        .next()
        .and_then(|data| std::str::from_utf8(data).ok())
        .and_then(|status| status.parse().ok())
        .ok_or("网站响应格式无效")?;
    let data = parts
        .next()
        .filter(|data| data.len() <= limit)
        .ok_or("网页内容超过大小限制")?;
    Ok(Response {
        status,
        location: location.into(),
        body: String::from_utf8_lossy(data).into_owned(),
        content_type: content_type.into(),
    })
}

pub(super) fn research_connection_error(code: Option<i32>) -> &'static str {
    match code {
        Some(7) => "内容雷达未能连接本机研究代理（127.0.0.1:17897），请确认代理已启动",
        Some(28) => "内容雷达连接超时，请稍后重试",
        _ => "研究代理或来源网站不可用，请检查内容雷达连接",
    }
}

pub(super) fn research_proxy(command: &mut std::process::Command, accept: &str) {
    command.args([
        "--noproxy", "", "--proxy", "http://127.0.0.1:17897", "--http1.1",
        "--header", "Accept-Encoding: identity", "--header", &format!("Accept: {accept}"),
        "--user-agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    ]);
}

#[cfg(test)]
#[test]
fn link_import_rejects_nonpublic_addresses_and_invalid_schemes() {
    for address in [
        "127.0.0.1",
        "10.0.0.1",
        "169.254.1.1",
        "198.18.0.1",
        "::1",
        "::ffff:127.0.0.1",
        "fd00::1",
        "2002::1",
    ] {
        assert!(!public_address(address.parse().unwrap()), "{address}");
    }
    assert!(public_address("8.8.8.8".parse().unwrap()));
    assert!(public_address("2606:4700:4700::1111".parse().unwrap()));
    assert!(pin(&parse("http://127.1/local").unwrap()).is_err());
    assert!(parse("ftp://example.com/hidden").is_err());
    assert!(parse("https://user@example.com/").is_err());
    let mut fetch = Fetch::new();
    for url in [
        "http://example.com/api/timedtext",
        "https://example.com:8443/api/timedtext",
        "https://example.com/other",
    ] {
        let result = fetch.get(
            &parse(url).unwrap(),
            &["example.com"],
            Some("/api/timedtext"),
        );
        assert!(matches!(result, Err(message) if message.contains("不受支持")));
    }
}
