use base64::{engine::general_purpose::STANDARD, Engine};
use std::io;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::timeout,
};

const TIMEOUT: Duration = Duration::from_secs(30);
const IDLE: Duration = Duration::from_secs(90);
const LIMIT: usize = 16;

#[derive(Default)]
struct State {
    received: AtomicU64,
    exceeded: AtomicBool,
    rejected: AtomicBool,
}

pub(super) struct Tunnel {
    pub address: SocketAddrV4,
    pub url: String,
    state: Arc<State>,
    task: JoinHandle<()>,
}

impl Tunnel {
    pub(super) fn open(max_bytes: u64) -> io::Result<Self> {
        let runtime = tokio::runtime::Handle::try_current().map_err(io::Error::other)?;
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, listener.local_addr()?.port());
        let mut secret = [0u8; 24];
        getrandom::fill(&mut secret).map_err(|error| io::Error::other(error.to_string()))?;
        let secret = secret
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let auth = format!("Basic {}", STANDARD.encode(format!("workbench:{secret}")));
        let state = Arc::new(State::default());
        let connections = Arc::clone(&state);
        let task = runtime.spawn(async move {
            let Ok(listener) = TcpListener::from_std(listener) else { return };
            let mut clients = JoinSet::new();
            loop {
                tokio::select! {
                    _ = clients.join_next(), if !clients.is_empty() => {},
                    accepted = listener.accept(), if clients.len() < LIMIT => {
                        let Ok((socket, _)) = accepted else { break };
                        let state = Arc::clone(&connections);
                        let auth = auth.clone();
                        clients.spawn(async move { let _ = connect(socket, &auth, &state, max_bytes).await; });
                    }
                }
            }
        });
        Ok(Self {
            address,
            url: format!("http://workbench:{secret}@{address}"),
            state,
            task,
        })
    }

    pub(super) fn check(&self) -> Result<(), &'static str> {
        if self.state.exceeded.load(Ordering::Acquire) {
            return Err("YouTube 本次传输达到容量上限");
        }
        if self.state.rejected.load(Ordering::Acquire) {
            return Err("YouTube 返回未登记的媒体来源，本次未保存");
        }
        Ok(())
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn connect(
    mut client: TcpStream,
    auth: &str,
    state: &State,
    max_bytes: u64,
) -> io::Result<()> {
    let request = timeout(TIMEOUT, header(&mut client)).await??;
    let mut lines = request.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut claimed = lines.filter_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("proxy-authorization")
            .then_some(value.trim())
    });
    if !claimed
        .next()
        .is_some_and(|value| bool::from(value.as_bytes().ct_eq(auth.as_bytes())))
        || claimed.next().is_some()
    {
        return Ok(());
    }
    let authority = request_line.strip_prefix("CONNECT ").and_then(|line| {
        line.strip_suffix(" HTTP/1.1")
            .or_else(|| line.strip_suffix(" HTTP/1.0"))
    });
    let Some(target) = authority.filter(|target| allowed(target)) else {
        state.rejected.store(true, Ordering::Release);
        client
            .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
            .await?;
        return Ok(());
    };
    if state.exceeded.load(Ordering::Acquire) {
        return Ok(());
    }

    let mut parent = timeout(TIMEOUT, TcpStream::connect((Ipv4Addr::LOCALHOST, 17897))).await??;
    let request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n");
    timeout(TIMEOUT, parent.write_all(request.as_bytes())).await??;
    let response = timeout(TIMEOUT, header(&mut parent)).await??;
    let status = response
        .lines()
        .next()
        .and_then(|line| line.split_ascii_whitespace().nth(1));
    if status != Some("200") {
        return Ok(());
    }
    client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await?;
    let (mut client_read, mut client_write) = client.split();
    let (mut parent_read, mut parent_write) = parent.split();
    let upload = async {
        let _ = tokio::io::copy(&mut client_read, &mut parent_write).await;
    };
    let download = async {
        let mut buffer = [0u8; 32 * 1024];
        loop {
            let count = timeout(IDLE, parent_read.read(&mut buffer)).await??;
            if count == 0 {
                return Ok(());
            }
            if state.received.fetch_add(count as u64, Ordering::AcqRel) + count as u64 > max_bytes {
                state.exceeded.store(true, Ordering::Release);
                return Ok(());
            }
            timeout(IDLE, client_write.write_all(&buffer[..count])).await??;
        }
    };
    tokio::select! { _ = upload => Ok(()), result = download => result }
}

async fn header(input: &mut (impl AsyncRead + Unpin)) -> io::Result<String> {
    let mut bytes = Vec::with_capacity(512);
    while bytes.len() < 4096 {
        bytes.push(input.read_u8().await?);
        if bytes.ends_with(b"\r\n\r\n") {
            return String::from_utf8(bytes)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid header"));
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "header too long",
    ))
}

fn allowed(authority: &str) -> bool {
    let Some(host) = authority.strip_suffix(":443") else {
        return false;
    };
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
        && (matches!(host, "www.youtube.com" | "youtubei.googleapis.com")
            || host.ends_with(".googlevideo.com")
            || host.ends_with(".ytimg.com"))
}

#[tokio::test(flavor = "current_thread")]
async fn authenticated_proxy_rejects_hosts_outside_the_youtube_list() {
    assert!(allowed("www.youtube.com:443"));
    assert!(allowed("r1.sn-a.googlevideo.com:443"));
    assert!(!allowed("www.youtube.com.example:443"));
    assert!(!allowed("www.youtube.com:80"));
    let tunnel = Tunnel::open(1024).unwrap();
    let credentials = tunnel
        .url
        .trim_start_matches("http://")
        .split_once('@')
        .unwrap()
        .0;
    let mut client = TcpStream::connect(tunnel.address).await.unwrap();
    let request = format!(
        "CONNECT 127.0.0.1:443 HTTP/1.1\r\nProxy-Authorization: Basic {}\r\n\r\n",
        STANDARD.encode(credentials)
    );
    client.write_all(request.as_bytes()).await.unwrap();
    let result = timeout(Duration::from_secs(3), header(&mut client))
        .await
        .unwrap()
        .unwrap();
    assert!(result.starts_with("HTTP/1.1 403"));
    assert!(tunnel.check().is_err());
}
