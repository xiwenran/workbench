use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

const FAILURE: &str = "工作台微信通信进程已断开";
const MAX_RESPONSE: usize = 2 * 1024 * 1024;

macro_rules! vendor {
    ($file:literal) => {
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/core/src/vendor/wechat/",
            $file
        ))
    };
}

const QR_FILES: &[(&str, &str)] = &[
    ("QR8bitByte.cjs", vendor!("qr/QR8bitByte.cjs")),
    ("QRBitBuffer.cjs", vendor!("qr/QRBitBuffer.cjs")),
    (
        "QRErrorCorrectLevel.cjs",
        vendor!("qr/QRErrorCorrectLevel.cjs"),
    ),
    ("QRMaskPattern.cjs", vendor!("qr/QRMaskPattern.cjs")),
    ("QRMath.cjs", vendor!("qr/QRMath.cjs")),
    ("QRMode.cjs", vendor!("qr/QRMode.cjs")),
    ("QRPolynomial.cjs", vendor!("qr/QRPolynomial.cjs")),
    ("QRRSBlock.cjs", vendor!("qr/QRRSBlock.cjs")),
    ("QRUtil.cjs", vendor!("qr/QRUtil.cjs")),
    ("index.cjs", vendor!("qr/index.cjs")),
    ("LICENSE.txt", vendor!("qr/LICENSE.txt")),
];

fn supported_version(version: &str) -> bool {
    let mut parts = version.trim().trim_start_matches('v').split('.');
    let major = parts.next().and_then(|part| part.parse::<u32>().ok());
    let minor = parts.next().and_then(|part| part.parse::<u32>().ok());
    major
        .zip(minor)
        .is_some_and(|(major, minor)| major > 22 || (major == 22 && minor >= 6))
}

pub(super) fn node(resources: &Path, production: bool) -> Option<PathBuf> {
    let relative = if cfg!(windows) {
        "wechat-runtime/bin/node.exe"
    } else {
        "wechat-runtime/bin/node"
    };
    let packaged = resources.join(relative);
    if packaged.exists() || production {
        return (dunce::canonicalize(&packaged).ok().as_ref() == Some(&packaged)
            && usable(&packaged))
        .then_some(packaged);
    }
    #[cfg(windows)]
    let candidates = [PathBuf::from(std::env::var_os("ProgramFiles")?).join("nodejs/node.exe")];
    #[cfg(not(windows))]
    let candidates = [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]
    .map(PathBuf::from);
    candidates
        .into_iter()
        .filter_map(|path| dunce::canonicalize(path).ok())
        .find(|path| usable(path))
}

fn usable(path: &Path) -> bool {
    path.is_file()
        && command(path)
            .arg("--version")
            .output()
            .ok()
            .is_some_and(|result| {
                result.status.success()
                    && std::str::from_utf8(&result.stdout).is_ok_and(supported_version)
            })
}

fn command(binary: &Path) -> Command {
    let mut command = Command::new(binary);
    command.env_clear();
    for key in [
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TMP",
        "TEMP",
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "NODE_USE_ENV_PROXY",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
}

type Response = Result<Value, String>;
type Waiters = HashMap<u64, mpsc::SyncSender<Response>>;

#[derive(Default)]
struct Wire {
    open: AtomicBool,
    pending: Mutex<Waiters>,
}

pub(super) struct Worker {
    child: Mutex<Child>,
    input: Mutex<ChildStdin>,
    wire: Arc<Wire>,
    next: AtomicU64,
    _source: tempfile::TempDir,
}

impl Worker {
    pub(super) fn start(
        runtime: &Path,
        root: &Path,
        events: impl Fn(Value) + Send + 'static,
    ) -> Result<Self, String> {
        let source = tempfile::tempdir().map_err(|_| "微信通信运行目录无法创建")?;
        let entry = stage(source.path()).map_err(|_| "微信通信运行文件无法准备")?;
        let mut child = command(runtime)
            .current_dir(source.path())
            .env("TUYAN_WECHAT_DATA_DIR", root)
            .arg("--experimental-strip-types")
            .arg(entry)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "微信通信进程无法启动")?;
        let input = child.stdin.take().expect("piped stdin");
        let output = child.stdout.take().expect("piped stdout");
        let wire = Arc::new(Wire::default());
        wire.open.store(true, Ordering::Release);
        let listener = Arc::clone(&wire);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let mut line = Vec::new();
            loop {
                line.clear();
                if bounded_line(&mut reader, &mut line).is_err() || line.is_empty() {
                    break;
                }
                let Ok(value) = serde_json::from_slice::<Value>(&line) else {
                    break;
                };
                if let Some(id) = value["id"].as_u64() {
                    let waiter = listener
                        .pending
                        .lock()
                        .ok()
                        .and_then(|mut pending| pending.remove(&id));
                    if let Some(waiter) = waiter {
                        let result = if value["ok"] == true {
                            Ok(value["value"].clone())
                        } else {
                            Err(value["error"]
                                .as_str()
                                .unwrap_or("微信通信未完成")
                                .to_owned())
                        };
                        let _ = waiter.send(result);
                    }
                } else {
                    events(value);
                }
            }
            listener.open.store(false, Ordering::Release);
            if let Ok(mut pending) = listener.pending.lock() {
                pending.clear();
            }
            events(json!({"event":"stopped"}));
        });
        Ok(Self {
            child: Mutex::new(child),
            input: Mutex::new(input),
            wire,
            next: AtomicU64::new(0),
            _source: source,
        })
    }

    pub(super) fn alive(&self) -> bool {
        self.wire.open.load(Ordering::Acquire)
    }

    pub(super) fn request(&self, command: &str, fields: Value) -> Response {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut request = fields;
        request["id"] = id.into();
        request["command"] = command.into();
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.wire.pending.lock().map_err(|_| FAILURE)?;
            if !self.alive() {
                return Err(FAILURE.into());
            }
            pending.insert(id, tx);
        }
        let written = self.input.lock().ok().is_some_and(|mut input| {
            serde_json::to_writer(&mut *input, &request).is_ok() && input.write_all(b"\n").is_ok()
        });
        let result = if written {
            let seconds = if matches!(command, "sendImage" | "sendFile") {
                150
            } else {
                50
            };
            rx.recv_timeout(Duration::from_secs(seconds))
                .unwrap_or_else(|failure| {
                    Err(match failure {
                        mpsc::RecvTimeoutError::Timeout => {
                            "微信操作超时，结果未确认，请刷新状态".into()
                        }
                        mpsc::RecvTimeoutError::Disconnected => FAILURE.into(),
                    })
                })
        } else {
            Err(FAILURE.into())
        };
        if let Ok(mut pending) = self.wire.pending.lock() {
            pending.remove(&id);
        }
        result
    }

    pub(super) fn stop(&self) {
        self.wire.open.store(false, Ordering::Release);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}

fn bounded_line(reader: &mut impl BufRead, result: &mut Vec<u8>) -> std::io::Result<()> {
    loop {
        let bytes = reader.fill_buf()?;
        if bytes.is_empty() {
            return Ok(());
        }
        let newline = bytes.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(bytes.len(), |position| position + 1);
        if result.len() + count > MAX_RESPONSE {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        result.extend_from_slice(&bytes[..count]);
        reader.consume(count);
        if newline.is_some() {
            return Ok(());
        }
    }
}

fn stage(folder: &Path) -> std::io::Result<PathBuf> {
    let entry = folder.join("worker.mjs");
    let qr = folder.join("qr");
    fs::create_dir(&qr)?;
    for (name, source) in QR_FILES {
        fs::write(qr.join(name), source)?;
    }
    fs::write(folder.join("LICENSE.txt"), vendor!("LICENSE.txt"))?;
    fs::write(
        folder.join("channel-config.mts"),
        vendor!("channel-config.ts"),
    )?;
    fs::write(
        folder.join("wechat-transport.mts"),
        vendor!("wechat-transport.ts")
            .replace("\"./channel-config.js\"", "\"./channel-config.mts\""),
    )?;
    fs::write(&entry, include_str!("worker.mjs"))?;
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_reads_only_one_bounded_message() {
        let mut reader = BufReader::new(&b"{\"one\":1}\n{\"two\":2}\n"[..]);
        let mut line = Vec::new();
        bounded_line(&mut reader, &mut line).unwrap();
        assert_eq!(line, b"{\"one\":1}\n");
        line.clear();
        bounded_line(&mut reader, &mut line).unwrap();
        assert_eq!(line, b"{\"two\":2}\n");
        assert!(
            bounded_line(&mut BufReader::new(&b"x\n"[..]), &mut vec![0; MAX_RESPONSE]).is_err()
        );
    }

    #[test]
    fn isolated_worker_reads_empty_profile_without_contacting_wechat() {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let Some(runtime) = node(&root, false) else {
            return;
        };
        let worker = Worker::start(&runtime, &root, |_| {}).unwrap();
        assert_eq!(
            worker.request("status", json!({})).unwrap(),
            json!({"loggedIn":false})
        );
    }
}
