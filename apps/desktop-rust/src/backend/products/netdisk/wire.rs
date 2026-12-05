use super::{FAILURE, ORIGIN};
use crate::backend::publishing::system_command;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Stdio},
    sync::mpsc::{self, Receiver},
    thread::JoinHandle,
    time::{Duration, Instant},
};
use tauri::Url;

const BYTE_LIMIT: u64 = 2 * 1024 * 1024;
const SESSION_LIFE: Duration = Duration::from_secs(20);
const ACKS: &[&[u8]] = &[b"200", b"202", b"204"];

struct Stream {
    child: Child,
    events: Receiver<Event>,
    reader: Option<JoinHandle<()>>,
}

#[derive(Debug, PartialEq, Eq)]
enum Event {
    Endpoint(String),
    Message(String),
}

impl Stream {
    fn open(url: &Url) -> Result<Self, String> {
        let mut command = system_command("GET", "20").map_err(|_| FAILURE)?;
        let url = quote(url.as_str())?;
        let config = format!("url = {url}\nheader = \"Accept: text/event-stream\"\n");
        let child = command
            .args([
                "--globoff",
                "--http1.1",
                "--no-buffer",
                "--dump-header",
                "-",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| FAILURE)?;
        let (sender, events) = mpsc::sync_channel(8);
        let mut stream = Self {
            child,
            events,
            reader: None,
        };
        let stdout = stream.child.stdout.take().ok_or(FAILURE)?;
        stream.reader = Some(
            std::thread::Builder::new()
                .name("workbench-netdisk-stream".into())
                .spawn(move || {
                    let _ = read_stream(stdout, |event| sender.try_send(event).is_ok());
                })
                .map_err(|_| FAILURE)?,
        );
        stream
            .child
            .stdin
            .take()
            .ok_or(FAILURE)?
            .write_all(config.as_bytes())
            .map_err(|_| FAILURE)?;
        Ok(stream)
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

pub(super) struct Session {
    stream: Stream,
    endpoint: Url,
    deadline: Instant,
    next: u64,
}

impl Session {
    pub(super) fn connect(
        token: &str,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Self, String> {
        Self::connect_with_lifetime(token, SESSION_LIFE, guard)
    }

    pub(super) fn connect_with_lifetime(
        token: &str,
        lifetime: Duration,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Self, String> {
        guard()?;
        let deadline = Instant::now() + lifetime;
        let mut url = Url::parse(&format!("{ORIGIN}/sse")).map_err(|_| FAILURE)?;
        url.query_pairs_mut().append_pair("access_token", token);
        let stream = Stream::open(&url)?;
        let Event::Endpoint(remote) = next(&stream, deadline)? else {
            return Err(FAILURE.into());
        };
        guard()?;
        let endpoint = message_url(&url, &remote, token)?;
        Ok(Self {
            stream,
            endpoint,
            deadline,
            next: 0,
        })
    }

    pub(super) fn rpc(
        &mut self,
        method: &str,
        arguments: Value,
        guard: &impl Fn() -> Result<(), String>,
    ) -> Result<Value, String> {
        let notification = method == "notifications/initialized";
        self.next += 1;
        let id = self.next;
        let mut request = json!({"jsonrpc":"2.0","method":method,"params":arguments});
        if !notification {
            request["id"] = id.into();
        }
        let timeout = remaining(self.deadline)?;
        guard()?;
        post(&self.endpoint, &request, timeout)?;
        if notification {
            return Ok(json!({}));
        }
        loop {
            guard()?;
            let Event::Message(text) = next(&self.stream, self.deadline)? else {
                return Err(FAILURE.into());
            };
            let value: Value = serde_json::from_str(&text).map_err(|_| FAILURE)?;
            if value["jsonrpc"] != "2.0" {
                return Err(FAILURE.into());
            }
            if value.get("id").is_none() && value["method"].is_string() {
                continue;
            }
            if value["id"] != id || !value["error"].is_null() || !value["result"].is_object() {
                return Err(FAILURE.into());
            }
            guard()?;
            return Ok(value["result"].clone());
        }
    }
}

fn message_url(origin: &Url, raw: &str, token: &str) -> Result<Url, String> {
    if raw.is_empty() || raw.len() > 2048 || raw.chars().any(char::is_control) {
        return Err(FAILURE.into());
    }
    let allowed = origin.join(raw).map_err(|_| FAILURE)?;
    if allowed.origin() != origin.origin()
        || !allowed.username().is_empty()
        || allowed.password().is_some()
        || allowed.fragment().is_some()
        || !matches!(
            allowed.path(),
            "/message" | "/message/" | "/messages" | "/messages/"
        )
    {
        return Err(FAILURE.into());
    }
    let mut authorization = allowed
        .query_pairs()
        .filter(|(name, _)| name == "access_token");
    if authorization
        .next()
        .is_some_and(|(_, value)| value != token)
        || authorization.next().is_some()
    {
        return Err(FAILURE.into());
    }
    Ok(allowed)
}

fn next(stream: &Stream, deadline: Instant) -> Result<Event, String> {
    stream
        .events
        .recv_timeout(remaining(deadline)?)
        .map_err(|_| FAILURE.into())
}

fn remaining(deadline: Instant) -> Result<Duration, String> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| "网盘连接读取超时，请重试原查询".into())
}

fn post(url: &Url, payload: &Value, time: Duration) -> Result<(), String> {
    let timeout = format!("{:.3}", time.as_secs_f64().max(0.001));
    let mut command = system_command("POST", &timeout).map_err(|_| FAILURE)?;
    let address = quote(url.as_str())?;
    let data = quote(&payload.to_string())?;
    let config = format!(
        "url = {address}\nheader = \"Content-Type: application/json\"\ndata-binary = {data}\n"
    );
    let sink = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let mut child = command
        .args(["--globoff", "--output", sink, "--write-out", "%{http_code}"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILURE)?;
    let sent = child
        .stdin
        .take()
        .ok_or(FAILURE)
        .and_then(|mut stdin| stdin.write_all(config.as_bytes()).map_err(|_| FAILURE));
    if sent.is_err() {
        let _ = child.kill();
    }
    let result = child.wait_with_output().map_err(|_| FAILURE)?;
    sent?;
    if !result.status.success() || !ACKS.contains(&result.stdout.as_slice()) {
        return Err(FAILURE.into());
    }
    Ok(())
}

fn quote(raw: &str) -> Result<String, String> {
    serde_json::to_string(raw).map_err(|_| FAILURE.into())
}

fn read_stream(reader: impl Read, mut deliver: impl FnMut(Event) -> bool) -> Result<(), String> {
    let mut reader = BufReader::new(reader.take(BYTE_LIMIT + 1));
    let mut line = String::new();
    let mut bytes = 0;
    let status = read_line(&mut reader, &mut line, &mut bytes)?;
    if !matches!(
        status
            .split_ascii_whitespace()
            .take(2)
            .collect::<Vec<_>>()
            .as_slice(),
        ["HTTP/1.1" | "HTTP/1.0", "200"]
    ) {
        return Err(FAILURE.into());
    }
    let mut event_stream = false;
    loop {
        let header = read_line(&mut reader, &mut line, &mut bytes)?;
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.eq_ignore_ascii_case("content-type") {
                if value.split(';').next().map(str::trim) != Some("text/event-stream") {
                    return Err(FAILURE.into());
                }
                event_stream = true;
            }
        }
    }
    if !event_stream {
        return Err(FAILURE.into());
    }
    let mut kind = String::new();
    let mut data = Vec::new();
    loop {
        let row = read_line(&mut reader, &mut line, &mut bytes)?;
        if row.is_empty() {
            let item = match kind.as_str() {
                "endpoint" => Some(Event::Endpoint(data.join("\n"))),
                "message" | "" if !data.is_empty() => Some(Event::Message(data.join("\n"))),
                _ => None,
            };
            if let Some(item) = item {
                if !deliver(item) {
                    return Err(FAILURE.into());
                }
            }
            kind.clear();
            data.clear();
        } else if let Some((key, value)) = row.split_once(':') {
            let value = value.strip_prefix(' ').unwrap_or(value);
            match key {
                "event" => kind = value.into(),
                "data" => data.push(value.to_owned()),
                _ => (),
            }
        }
    }
}

fn read_line<'a, R: BufRead>(
    reader: &mut R,
    text: &'a mut String,
    bytes: &mut u64,
) -> Result<&'a str, String> {
    text.clear();
    let count = reader.read_line(text).map_err(|_| FAILURE)? as u64;
    *bytes += count;
    if count == 0 || *bytes > BYTE_LIMIT || !text.ends_with('\n') {
        return Err(FAILURE.into());
    }
    Ok(text.trim_end_matches(['\r', '\n']))
}

#[cfg(test)]
#[test]
fn netdisk_stream_pins_http_status_origin_and_rpc_endpoint() {
    let source = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: endpoint\r\ndata: /messages?session_id=fixture\r\n\r\n: ping\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\ndata: \"id\":1}\n\n";
    let mut events = Vec::new();
    let _ = read_stream(&source[..], |event| {
        events.push(event);
        true
    });
    assert_eq!(
        events,
        vec![
            Event::Endpoint("/messages?session_id=fixture".into()),
            Event::Message("{\"jsonrpc\":\"2.0\",\n\"id\":1}".into())
        ]
    );
    let base = Url::parse(&format!("{ORIGIN}/sse?access_token=fixture")).unwrap();
    assert!(message_url(&base, "/messages?session_id=fixture", "fixture").is_ok());
    for other in [
        "https://foreign.test/messages",
        "//mcp-pan.baidu.com:444/messages",
        "/different",
        "/messages?access_token=other",
        "/messages?access_token=fixture&access_token=fixture",
    ] {
        assert!(message_url(&base, other, "fixture").is_err());
    }
    let mut unexpected = 0;
    let _ = read_stream(&b"HTTP/1.1 302 Found\r\nContent-Type: text/event-stream\r\n\r\nevent: endpoint\ndata: /messages\n\n"[..], |_| {unexpected+=1; true});
    assert_eq!(unexpected, 0);
}
