use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::Bytes,
    client::conn::http1,
    header::{HeaderValue, CONTENT_TYPE, HOST},
    Method, Request,
};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    time::Duration,
};
use tauri::Url;

const DEFAULT: &str = "http://127.0.0.1:54345";
const PAGE_SIZE: usize = 100;
const MAX_RESPONSE: usize = 16 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct Connection {
    url: Url,
    socket: SocketAddr,
    key: Option<HeaderValue>,
    pub(super) revision: u64,
}

impl Default for Connection {
    fn default() -> Self {
        Self::new(DEFAULT, None, 0).expect("the default BitBrowser endpoint is a local port")
    }
}

impl Connection {
    pub(super) fn new(
        address: &str,
        key: Option<HeaderValue>,
        revision: u64,
    ) -> Result<Self, String> {
        let url = Url::parse(address.trim()).map_err(|_| "比特连接须为带端口的本机 HTTP 地址")?;
        if url.scheme() != "http"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("比特连接须为带端口的本机 HTTP 地址".into());
        }
        let ip = local_ip(&url)?;
        let port = url
            .port()
            .filter(|port| *port > 0)
            .ok_or("比特连接端口无效")?;
        Ok(Self {
            url,
            socket: SocketAddr::new(ip, port),
            key,
            revision,
        })
    }

    pub(super) fn address(&self) -> &str {
        self.url.as_str()
    }

    pub(super) fn key_configured(&self) -> bool {
        self.key.is_some()
    }

    pub(super) fn with_settings(
        &self,
        address: &str,
        api_key: Option<&str>,
        clear: bool,
    ) -> Result<Self, String> {
        if clear && api_key.is_some() {
            return Err("请分别选择输入或清除比特 API Key".into());
        }
        let next = Self::new(address, None, self.revision.wrapping_add(1))?;
        let key = match api_key {
            Some(value) => {
                let value = value.trim();
                if value.is_empty() || value.len() > 2000 {
                    return Err("比特 API Key 格式无效".into());
                }
                let mut header =
                    HeaderValue::from_str(value).map_err(|_| "比特 API Key 格式无效")?;
                header.set_sensitive(true);
                Some(header)
            }
            None if !clear && self.url == next.url => self.key.clone(),
            None => None,
        };
        Ok(Self { key, ..next })
    }

    pub(super) async fn health(&self) -> Result<(), String> {
        self.post("/health", &json!({})).await?;
        Ok(())
    }

    pub(super) async fn profiles(
        &self,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Vec<Profile>, String> {
        let mut profiles = Vec::new();
        let mut unique = HashSet::new();
        let mut expected_total = None;
        for page in 0..100 {
            guard()?;
            let data = self
                .post("/browser/list", &json!({"page":page,"pageSize":PAGE_SIZE}))
                .await?;
            let total = data["totalNum"]
                .as_u64()
                .filter(|total| *total <= 10_000)
                .ok_or("比特窗口总数无法核对")? as usize;
            if expected_total
                .replace(total)
                .is_some_and(|previous| previous != total)
            {
                return Err("比特窗口列表在查询期间已变化".into());
            }
            let rows = data["list"]
                .as_array()
                .filter(|rows| rows.len() <= PAGE_SIZE)
                .ok_or("比特窗口列表格式无效")?;
            for row in rows {
                let id = row["id"]
                    .as_str()
                    .filter(|id| valid_id(id))
                    .ok_or("比特窗口缺少有效编号")?;
                let name = row["name"]
                    .as_str()
                    .filter(|value| safe_label(value))
                    .ok_or("比特窗口名称无效")?;
                let seq = row["seq"]
                    .as_u64()
                    .filter(|seq| *seq <= 9_007_199_254_740_991)
                    .ok_or("比特窗口序号无效")?;
                if !unique.insert(id.to_owned()) {
                    return Err("比特窗口分页出现重复记录".into());
                }
                profiles.push(Profile {
                    id: id.into(),
                    name: name.into(),
                    seq,
                });
            }
            if profiles.len() == total {
                return Ok(profiles);
            }
            if rows.is_empty() || profiles.len() > total {
                return Err("比特窗口分页未能核对".into());
            }
        }
        Err("比特窗口列表超过读取上限".into())
    }

    pub(super) async fn opened_window(
        &self,
        id: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Option<Url>, String> {
        if !valid_id(id) {
            return Err("比特窗口编号无效".into());
        }
        guard()?;
        let ports = self.post("/browser/ports", &json!({})).await?;
        let ports = ports.as_object().ok_or("比特已打开窗口列表无效")?;
        let Some(port) = ports.get(id) else {
            return Ok(None);
        };
        let port = port
            .as_u64()
            .and_then(|value| u16::try_from(value).ok())
            .or_else(|| port.as_str()?.parse::<u16>().ok())
            .filter(|port| *port > 0)
            .ok_or("比特返回的窗口端口无效")?;
        guard()?;
        let endpoint = devtools_version(port).await?;
        guard()?;
        let latest = self.post("/browser/ports", &json!({})).await?;
        if latest.get(id) != ports.get(id) || devtools_version(port).await? != endpoint {
            return Err("原比特窗口端口已变化，请重新核对".into());
        }
        Ok(Some(endpoint))
    }

    async fn post(&self, path: &str, data: &Value) -> Result<Value, String> {
        self.post_with_timeout(path, data, Duration::from_secs(12))
            .await
    }

    pub(super) async fn alive_pid(&self, profile: &str) -> Result<Option<u32>, String> {
        if !valid_id(profile) {
            return Err("比特窗口编号无效".into());
        }
        let response = self
            .post("/browser/pids/alive", &json!({"ids":[profile]}))
            .await?;
        let values = response.as_object().ok_or("比特存活窗口格式无效")?;
        values
            .get(profile)
            .map(|value| {
                value
                    .as_u64()
                    .and_then(|pid| u32::try_from(pid).ok())
                    .filter(|pid| *pid > 0)
                    .ok_or_else(|| "比特存活窗口进程号无效".into())
            })
            .transpose()
    }

    pub(super) async fn launch(&self, profile: &str, marker: &str) -> Result<Url, String> {
        if !valid_id(profile) || !super::window::valid_marker(marker) {
            return Err("比特启动编号无法核对".into());
        }
        let reply = self
            .post_with_timeout(
                "/browser/open",
                &json!({"id":profile,"args":[marker]}),
                Duration::from_secs(120),
            )
            .await?;
        let address = reply["ws"].as_str().ok_or("比特未返回原窗口调试地址")?;
        let parsed = Url::parse(address).map_err(|_| "比特未返回原窗口调试地址")?;
        debugger_endpoint(address, parsed.port().ok_or("比特未返回调试端口")?)
    }

    async fn post_with_timeout(
        &self,
        path: &str,
        data: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let result = request_with_timeout(
            self.socket,
            Method::POST,
            path,
            self.key.as_ref(),
            Some(data),
            timeout,
        )
        .await?;
        if result["success"] != true {
            return Err("比特本地接口拒绝本次请求，请检查接口设置".into());
        }
        Ok(result["data"].clone())
    }
}

pub(super) async fn devtools_version(port: u16) -> Result<Url, String> {
    let socket = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let response = request(socket, Method::GET, "/json/version", None, None).await?;
    let endpoint = response["webSocketDebuggerUrl"]
        .as_str()
        .ok_or("原比特窗口的调试连接尚未就绪")?;
    debugger_endpoint(endpoint, port)
}

#[derive(Serialize)]
pub(super) struct Profile {
    id: String,
    name: String,
    seq: u64,
}

fn local_ip(url: &Url) -> Result<IpAddr, String> {
    match url.host_str() {
        Some("127.0.0.1" | "localhost") => Ok(Ipv4Addr::LOCALHOST.into()),
        Some("[::1]") => Ok(Ipv6Addr::LOCALHOST.into()),
        _ => Err("比特连接仅接受本机回环地址".into()),
    }
}

pub(super) fn debugger_endpoint(input: &str, port: u16) -> Result<Url, String> {
    let endpoint = Url::parse(input).map_err(|_| "比特窗口返回的调试地址无效")?;
    let prefix = "/devtools/browser/";
    let target = endpoint
        .path()
        .strip_prefix(prefix)
        .filter(|target| valid_id(target));
    let ip = local_ip(&endpoint)?;
    if endpoint.scheme() != "ws"
        || endpoint.port() != Some(port)
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
        || target.is_none()
        || ip != Ipv4Addr::LOCALHOST
    {
        return Err("调试地址与原比特窗口端口不一致".into());
    }
    Ok(endpoint)
}

async fn request(
    socket: SocketAddr,
    method: Method,
    path: &str,
    key: Option<&HeaderValue>,
    data: Option<&Value>,
) -> Result<Value, String> {
    request_with_timeout(socket, method, path, key, data, Duration::from_secs(12)).await
}

async fn request_with_timeout(
    socket: SocketAddr,
    method: Method,
    path: &str,
    key: Option<&HeaderValue>,
    data: Option<&Value>,
    timeout: Duration,
) -> Result<Value, String> {
    if !socket.ip().is_loopback() {
        return Err("比特接口不在本机".into());
    }
    tokio::time::timeout(timeout, async {
        let stream = tokio::net::TcpStream::connect(socket)
            .await
            .map_err(|_| "比特本地连接未就绪")?;
        let (mut client, connection) = http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|_| "比特本地 HTTP 连接失败")?;
        let background = tokio::spawn(connection);
        let result = async {
            let mut request = Request::builder()
                .method(method)
                .uri(path)
                .header(HOST, socket.to_string());
            if let Some(key) = key {
                request = request.header("x-api-key", key);
            }
            let bytes = match data {
                Some(value) => {
                    request = request.header(CONTENT_TYPE, "application/json");
                    serde_json::to_vec(value).map_err(|_| "比特查询参数无效")?
                }
                None => Vec::new(),
            };
            let request = request
                .body(Full::new(Bytes::from(bytes)))
                .map_err(|_| "比特查询请求无效")?;
            let response = client
                .send_request(request)
                .await
                .map_err(|_| "比特本地查询失败")?;
            if !response.status().is_success() {
                return Err(format!(
                    "比特本地接口查询失败（HTTP {}）",
                    response.status().as_u16()
                ));
            }
            let body = Limited::new(response.into_body(), MAX_RESPONSE)
                .collect()
                .await
                .map_err(|_| "比特本地查询响应异常或过大")?;
            serde_json::from_slice(&body.to_bytes()).map_err(|_| "比特本地查询未返回 JSON".into())
        }
        .await;
        background.abort();
        result
    })
    .await
    .map_err(|_| "比特本地查询超时".to_owned())?
}

pub(super) fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}
pub(super) fn safe_label(value: &str) -> bool {
    value.len() <= 4096 && !value.chars().any(char::is_control)
}

#[cfg(test)]
#[tokio::test]
async fn bitbrowser_uses_only_the_bound_local_window_without_forwarding_the_key() {
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
    };
    let local = || TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let source = local();
    let browser = local();
    let browser_port = browser.local_addr().unwrap().port();
    let source_port = source.local_addr().unwrap().port();
    let fixture = |listener: TcpListener, rows: Vec<(&'static str, bool, Value)>| {
        std::thread::spawn(move || {
            for (expected, with_key, data) in rows {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                {
                    let mut input = BufReader::new(&stream);
                    input.read_line(&mut line).unwrap();
                    assert!(line.starts_with(expected), "{line:?}");
                    let mut headers = String::new();
                    loop {
                        let mut field = String::new();
                        input.read_line(&mut field).unwrap();
                        if field == "\r\n" {
                            break;
                        }
                        assert!(!field.is_empty());
                        headers.push_str(&field);
                    }
                    assert_eq!(
                        headers
                            .to_ascii_lowercase()
                            .contains("x-api-key: fixture-local"),
                        with_key
                    );
                }
                let output = data.to_string();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    output.len(),
                    output
                )
                .unwrap();
            }
        })
    };
    let domain = format!("http://127.0.0.1:{source_port}");
    let running = json!({"success":true,"data":{"original-window":browser_port}});
    let broker = fixture(
        source,
        vec![
            ("POST /health ", true, json!({"success":true})),
            (
                "POST /browser/list ",
                true,
                json!({"success":true,"data":{"totalNum":1,"list":[
                    {"id":"original-window","name":"原窗口","seq":1,"note":"fixture-private"}
                ]}}),
            ),
            ("POST /browser/ports ", true, running.clone()),
            ("POST /browser/ports ", true, running.clone()),
            ("POST /browser/ports ", true, running.clone()),
            ("POST /browser/ports ", true, running),
        ],
    );
    let version = json!({"webSocketDebuggerUrl":format!("ws://127.0.0.1:{browser_port}/devtools/browser/fixture-browser")});
    let devtools = fixture(
        browser,
        vec![
            ("GET /json/version ", false, version.clone()),
            ("GET /json/version ", false, version.clone()),
            ("GET /json/version ", false, version.clone()),
            ("GET /json/version ", false, version),
        ],
    );
    let connection = Connection::default()
        .with_settings(&domain, Some("fixture-local"), false)
        .unwrap();
    connection.health().await.unwrap();
    let profiles = json!(connection.profiles(&|| Ok(())).await.unwrap());
    assert_eq!(profiles[0]["id"], "original-window");
    assert!(!profiles.to_string().contains("fixture-private"));
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let registry = super::window::Registry::default();
    let operation = registry.take(&root, "original-window").unwrap();
    let window = operation.acquire(&connection, &|| Ok(())).await.unwrap();
    assert_eq!(window.endpoint.port(), Some(browser_port));
    assert!(!window.requested);
    assert_eq!(
        operation.release(&connection, window, &|| Ok(())).await,
        Ok(false)
    );
    assert!(connection
        .with_settings("http://example.com:1234", None, false)
        .is_err());
    assert!(connection
        .with_settings(&format!("http://localhost:{source_port}"), None, false)
        .unwrap()
        .key
        .is_none());
    broker.join().unwrap();
    devtools.join().unwrap();
}
