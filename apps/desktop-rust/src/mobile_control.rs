use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    error::Error,
    ffi::OsString,
    io::{self, BufRead, Read, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, TcpStream},
    os::fd::RawFd,
    thread,
    time::{Duration, Instant},
};

const TOUCH: &[u8] = &[
    0x05, 0x0d, 0x09, 0x04, 0xa1, 0x01, 0x09, 0x22, 0xa1, 0x02, 0x09, 0x42, 0x15, 0x00, 0x25, 0x01,
    0x75, 0x01, 0x95, 0x01, 0x81, 0x02, 0x95, 0x07, 0x81, 0x03, 0x09, 0x51, 0x75, 0x08, 0x95, 0x01,
    0x25, 0x7f, 0x81, 0x02, 0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x16, 0x00, 0x00, 0x26, 0xff, 0x7f,
    0x75, 0x10, 0x95, 0x02, 0x81, 0x02, 0xc0, 0x05, 0x0d, 0x09, 0x54, 0x25, 0x7f, 0x75, 0x08, 0x95,
    0x01, 0x81, 0x02, 0xc0,
];
const KEYBOARD: &[u8] = &[
    0x05, 0x01, 0x09, 0x06, 0xa1, 0x01, 0x05, 0x07, 0x19, 0xe0, 0x29, 0xe7, 0x15, 0x00, 0x25, 0x01,
    0x75, 0x01, 0x95, 0x08, 0x81, 0x02, 0x95, 0x01, 0x75, 0x08, 0x81, 0x01, 0x95, 0x05, 0x75, 0x01,
    0x05, 0x08, 0x19, 0x01, 0x29, 0x05, 0x91, 0x02, 0x95, 0x01, 0x75, 0x03, 0x91, 0x01, 0x95, 0x06,
    0x75, 0x08, 0x15, 0x00, 0x25, 0x65, 0x05, 0x07, 0x19, 0x00, 0x29, 0x65, 0x81, 0x00, 0xc0,
];
const TOUCH_ID: u16 = 21;
const KEYBOARD_ID: u16 = 22;
const WIDTH: u16 = 1200;
const HEIGHT: u16 = 2670;
const MAX_TEXT: usize = 16 * 1024;
const MAX_REQUEST: u64 = 100 * 1024;
mod music;
mod save;
mod selection;
pub(crate) mod session;
mod text;
mod verification;

pub(crate) fn command(mut args: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let mut next_fd = || {
        args.next()
            .and_then(|arg| arg.into_string().ok())
            .and_then(|arg| arg.parse::<RawFd>().ok())
            .filter(|fd| *fd >= 3)
            .ok_or("手机控制连接描述符无效")
    };
    let (evidence_fd, parent_fd, cancel_fd) = (next_fd()?, next_fd()?, next_fd()?);
    let serial = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .ok_or("手机序列号无效")?;
    let instance = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .ok_or("手机截图会话编号无效")?;
    let leaf = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .ok_or("手机截图目录名无效")?;
    if evidence_fd == parent_fd
        || cancel_fd == evidence_fd
        || cancel_fd == parent_fd
        || args.next().is_some()
    {
        return Err("手机控制连接参数无效".into());
    }
    for fd in [evidence_fd, parent_fd, cancel_fd] {
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
            return Err("手机会话描述符无法封闭".into());
        }
    }
    let evidence = selection::Evidence::from_descriptor(evidence_fd, instance.clone())?;
    let directory = evidence.directory()?;
    let parent = session::parent_directory(parent_fd, &directory, &leaf)?;
    let cancel = session::Cancellation::monitor(cancel_fd)?;
    let (session, socket) =
        session::Session::open(&serial, &instance, &directory, &parent, cancel)?;
    serve(
        socket,
        Some(evidence),
        io::stdin().lock(),
        io::stdout().lock(),
        || session.verify_input_devices(&directory, &instance),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: u32,
    expires_at_ns: u64,
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Tap {
        x: u16,
        y: u16,
    },
    Swipe {
        x1: u16,
        y1: u16,
        x2: u16,
        y2: u16,
        duration_ms: u16,
    },
    Key {
        key: u8,
        modifiers: u8,
    },
    Clipboard {
        text: String,
    },
    SaveDraft {
        interval_ms: u16,
    },
    SelectImages {
        selection: selection::Input,
    },
    FillDraft {
        fill: text::Input,
    },
    VerifyDraft {
        verify: verification::Input,
    },
    FindMusic {
        music: music::Input,
    },
    UseMusic {
        music: music::UseInput,
    },
}

fn serve(
    socket: TcpStream,
    evidence: Option<selection::Evidence>,
    mut requests: impl BufRead,
    mut replies: impl Write,
    startup: impl FnOnce() -> Result<(), Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    let mut controller = Controller::new(socket)?;
    startup()?;
    write_reply(&mut replies, &json!({"ready":true}))?;
    let mut line = Vec::new();
    let mut last = 0;
    loop {
        line.clear();
        if (&mut requests)
            .take(MAX_REQUEST + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        if line.len() as u64 > MAX_REQUEST || !line.ends_with(b"\n") {
            return Err("手机控制请求长度无效".into());
        }
        let request: Request = serde_json::from_slice(&line).map_err(|_| "手机控制请求格式无效")?;
        if request.id <= last {
            return Err("手机控制请求编号无效".into());
        }
        last = request.id;
        let result = (|| -> Result<Option<Value>, Box<dyn Error>> {
            let base = Instant::now();
            let limit = if matches!(
                &request.action,
                Action::SaveDraft { .. }
                    | Action::SelectImages { .. }
                    | Action::FillDraft { .. }
                    | Action::VerifyDraft { .. }
                    | Action::FindMusic { .. }
                    | Action::UseMusic { .. }
            ) {
                75_000_000_000
            } else {
                8_000_000_000
            };
            let remaining = request
                .expires_at_ns
                .checked_sub(monotonic_ns()?)
                .filter(|value| (1..=limit).contains(value))
                .ok_or("手机控制请求已过期或超出时限")?;
            let deadline = base + Duration::from_nanos(remaining);
            match request.action {
                Action::SaveDraft { interval_ms } => save::run(
                    &mut controller,
                    &mut requests,
                    &mut replies,
                    last,
                    deadline,
                    interval_ms,
                )
                .map(|_| None),
                Action::SelectImages { selection } => selection::run(
                    &mut controller,
                    &mut requests,
                    &mut replies,
                    last,
                    deadline,
                    selection,
                    evidence.as_ref().ok_or("缺少本次手机截图目录")?,
                )
                .map(|_| None),
                Action::FillDraft { fill } => text::run(
                    &mut controller,
                    &mut requests,
                    &mut replies,
                    last,
                    deadline,
                    fill,
                )
                .map(|_| None),
                Action::VerifyDraft { verify } => verification::run(
                    &mut controller,
                    &mut requests,
                    &mut replies,
                    last,
                    deadline,
                    verify,
                    evidence.as_ref().ok_or("缺少本次手机截图目录")?,
                )
                .map(Some),
                Action::FindMusic { music } => music::find(
                    &mut controller,
                    &mut requests,
                    &mut replies,
                    last,
                    deadline,
                    music,
                )
                .map(Some),
                Action::UseMusic { music } => music::apply(
                    &mut controller,
                    &mut requests,
                    &mut replies,
                    last,
                    deadline,
                    music,
                )
                .map(Some),
                action => controller.issue(action, deadline).map(|_| None),
            }
        })();
        match result {
            Ok(Some(value)) => {
                write_reply(&mut replies, &json!({"id":last,"ok":true,"value":value}))?
            }
            Ok(None) => write_reply(&mut replies, &json!({"id":last,"ok":true}))?,
            Err(error) => {
                drop(controller);
                write_reply(&mut replies, &json!({"id":last,"error":error.to_string()}))?;
                return Ok(());
            }
        }
    }
}

// CPython monotonic_ns on this macOS entry uses the same Mach clock.
pub(crate) fn monotonic_ns() -> io::Result<u64> {
    let mut scale = std::mem::MaybeUninit::<libc::mach_timebase_info>::uninit();
    if unsafe { libc::mach_timebase_info(scale.as_mut_ptr()) } != 0 {
        return Err(io::Error::other("手机控制计时来源不可用"));
    }
    let scale = unsafe { scale.assume_init() };
    if scale.denom == 0 {
        return Err(io::Error::other("手机控制计时来源无效"));
    }
    let ticks = unsafe { libc::mach_absolute_time() };
    u64::try_from(u128::from(ticks) * u128::from(scale.numer) / u128::from(scale.denom))
        .map_err(|_| io::Error::other("手机控制时钟超出范围"))
}

fn write_reply(output: &mut impl Write, reply: &Value) -> Result<(), Box<dyn Error>> {
    let mut packet = serde_json::to_vec(reply)?;
    packet.push(b'\n');
    output.write_all(&packet)?;
    output.flush()?;
    Ok(())
}

struct Controller {
    socket: TcpStream,
    drain: Option<thread::JoinHandle<()>>,
}

impl Controller {
    fn new(socket: TcpStream) -> Result<Self, Box<dyn Error>> {
        if !matches!(socket.peer_addr()?, SocketAddr::V4(peer) if *peer.ip() == Ipv4Addr::LOCALHOST)
        {
            return Err("手机控制套接字不属于本机已建立的连接".into());
        }
        socket.set_nonblocking(false)?;
        let mut incoming = socket.try_clone()?;
        let drain = thread::Builder::new()
            .name("mobile-control-drain".into())
            .spawn(move || {
                let mut buffer = [0; 4096];
                loop {
                    match incoming.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(_) => {}
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            })?;
        let mut controller = Self {
            socket,
            drain: Some(drain),
        };
        let deadline = Instant::now() + Duration::from_secs(3);
        controller.send(&create(TOUCH_ID, b"Draft Touch", TOUCH), deadline)?;
        controller.send(&create(KEYBOARD_ID, b"Draft Keyboard", KEYBOARD), deadline)?;
        Ok(controller)
    }

    fn send(&mut self, mut bytes: &[u8], deadline: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            let left = time_left(deadline)?;
            self.socket.set_write_timeout(Some(
                left.min(Duration::from_secs(3))
                    .max(Duration::from_millis(1)),
            ))?;
            match self.socket.write(bytes) {
                Ok(0) => {
                    return Err(io::Error::new(
                        io::ErrorKind::WriteZero,
                        "手机控制连接已关闭",
                    ))
                }
                Ok(count) => bytes = &bytes[count..],
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return Err(io::Error::other("手机控制连接中断，请核对手机现场")),
            }
        }
        Ok(())
    }

    fn issue(&mut self, action: Action, deadline: Instant) -> Result<(), Box<dyn Error>> {
        let short = Duration::from_millis(60);
        match action {
            Action::Tap { x, y } => {
                let (down, up) = (touch(x, y, true)?, touch(x, y, false)?);
                require_time(deadline, short)?;
                self.send(&down, deadline)?;
                thread::sleep(short);
                self.send(&up, deadline)?;
            }
            Action::Swipe {
                x1,
                y1,
                x2,
                y2,
                duration_ms,
            } => {
                let up = touch(x2, y2, false)?;
                touch(x1, y1, true)?;
                if !(1..=6_000).contains(&duration_ms) {
                    return Err("手机滑动时长无效".into());
                }
                let delay = Duration::from_secs_f64(f64::from(duration_ms) / 26_000.0);
                require_time(deadline, delay * 26)?;
                for index in 0..26 {
                    let point = |a: u16, b: u16| {
                        ((u32::from(a) * (25 - index) + u32::from(b) * index + 12) / 25) as u16
                    };
                    self.send(&touch(point(x1, x2), point(y1, y2), true)?, deadline)?;
                    thread::sleep(delay);
                }
                self.send(&up, deadline)?;
            }
            Action::Key { key, modifiers } => {
                require_time(deadline, short)?;
                self.send(
                    &report(KEYBOARD_ID, &[modifiers, 0, key, 0, 0, 0, 0, 0]),
                    deadline,
                )?;
                thread::sleep(short);
                self.send(&report(KEYBOARD_ID, &[0; 8]), deadline)?;
            }
            Action::Clipboard { text } => {
                if text.len() > MAX_TEXT {
                    return Err("手机剪贴板文本超过大小限制".into());
                }
                self.send(&clipboard(text.as_bytes()), deadline)?;
            }
            Action::SaveDraft { .. }
            | Action::SelectImages { .. }
            | Action::FillDraft { .. }
            | Action::VerifyDraft { .. }
            | Action::FindMusic { .. }
            | Action::UseMusic { .. } => return Err("抖音草稿流程需要本次状态回执".into()),
        }
        Ok(())
    }
}

impl Drop for Controller {
    fn drop(&mut self) {
        let deadline = Instant::now() + Duration::from_millis(350);
        for id in [TOUCH_ID, KEYBOARD_ID] {
            let [high, low] = id.to_be_bytes();
            let _ = self.send(&[14, high, low], deadline);
        }
        let _ = self.socket.shutdown(Shutdown::Both);
        if let Some(drain) = self.drain.take() {
            let _ = drain.join();
        }
    }
}

fn time_left(deadline: Instant) -> io::Result<Duration> {
    let time = deadline.saturating_duration_since(Instant::now());
    if time.is_zero() {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "手机控制等待超时，请核对手机现场",
        ));
    }
    Ok(time)
}

fn require_time(deadline: Instant, duration: Duration) -> io::Result<()> {
    if time_left(deadline)? <= duration {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "本次手机操作剩余时间不足",
        ));
    }
    Ok(())
}

fn create(id: u16, name: &[u8], descriptor: &[u8]) -> Vec<u8> {
    let [high, low] = id.to_be_bytes();
    let mut packet = vec![12, high, low, 0, 0, 0, 0, name.len() as u8];
    packet.extend_from_slice(name);
    packet.extend_from_slice(&(descriptor.len() as u16).to_be_bytes());
    packet.extend_from_slice(descriptor);
    packet
}

fn report(id: u16, data: &[u8]) -> Vec<u8> {
    let mut packet = vec![13];
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&(data.len() as u16).to_be_bytes());
    packet.extend_from_slice(data);
    packet
}

fn touch(x: u16, y: u16, down: bool) -> Result<Vec<u8>, &'static str> {
    if x >= WIDTH || y >= HEIGHT {
        return Err("触控坐标越界");
    }
    let scale =
        |value, max| ((u32::from(value) * 32_767 + u32::from(max) / 2) / u32::from(max)) as u16;
    let [xl, xh] = scale(x, WIDTH - 1).to_le_bytes();
    let [yl, yh] = scale(y, HEIGHT - 1).to_le_bytes();
    Ok(report(
        TOUCH_ID,
        &[u8::from(down), 0, xl, xh, yl, yh, u8::from(down)],
    ))
}

fn clipboard(text: &[u8]) -> Vec<u8> {
    let mut packet = vec![9];
    packet.extend_from_slice(&1u64.to_be_bytes());
    packet.push(0);
    packet.extend_from_slice(&(text.len() as u32).to_be_bytes());
    packet.extend_from_slice(text);
    packet
}

#[cfg(test)]
#[test]
fn mobile_control_emits_legacy_hid_frames_and_stops_before_an_invalid_tap() {
    use std::{io::Cursor, net::TcpListener};

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let sender = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut peer, _) = listener.accept().unwrap();
    let deadline = monotonic_ns().unwrap() + 3_000_000_000;
    let input = format!(
        r#"{{"id":1,"expires_at_ns":{deadline},"action":{{"kind":"tap","x":1199,"y":2669}}}}
{{"id":2,"expires_at_ns":{deadline},"action":{{"kind":"clipboard","text":"A"}}}}
{{"id":3,"expires_at_ns":{deadline},"action":{{"kind":"key","key":25,"modifiers":1}}}}
{{"id":4,"expires_at_ns":{deadline},"action":{{"kind":"tap","x":1200,"y":0}}}}
"#
    );
    let mut replies = Vec::new();
    serve(
        sender,
        None,
        Cursor::new(input.as_bytes()),
        &mut replies,
        || Ok(()),
    )
    .unwrap();
    let mut wire = Vec::new();
    peer.read_to_end(&mut wire).unwrap();
    let touch_create = create(TOUCH_ID, b"Draft Touch", TOUCH);
    let keyboard_create = create(KEYBOARD_ID, b"Draft Keyboard", KEYBOARD);
    assert_eq!(&wire[..8], &[12, 0, 21, 0, 0, 0, 0, 11]);
    assert!(wire.starts_with(&[touch_create.clone(), keyboard_create.clone()].concat()));
    let control = [
        &[13, 0, 21, 0, 7, 1, 0, 255, 127, 255, 127, 1][..],
        &[13, 0, 21, 0, 7, 0, 0, 255, 127, 255, 127, 0][..],
        &[9, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, b'A'][..],
        &[13, 0, 22, 0, 8, 1, 0, 25, 0, 0, 0, 0, 0][..],
        &[13, 0, 22, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0][..],
        &[14, 0, 21, 14, 0, 22][..],
    ]
    .concat();
    assert_eq!(&wire[touch_create.len() + keyboard_create.len()..], control);
    let replies: Vec<Value> = std::str::from_utf8(&replies)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies[0], json!({"ready":true}));
    assert_eq!(replies[3], json!({"id":3,"ok":true}));
    assert_eq!(replies[4]["id"], 4);
    assert!(replies[4]["error"].as_str().unwrap().contains("越界"));

    let sender = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut peer, _) = listener.accept().unwrap();
    let request = b"{\"id\":1,\"expires_at_ns\":1,\"action\":{\"kind\":\"tap\",\"x\":0,\"y\":0}}\n";
    let mut replies = Vec::new();
    serve(sender, None, Cursor::new(request), &mut replies, || Ok(())).unwrap();
    let mut wire = Vec::new();
    peer.read_to_end(&mut wire).unwrap();
    assert_eq!(
        &wire[touch_create.len() + keyboard_create.len()..],
        &[14, 0, 21, 14, 0, 22]
    );
    assert!(std::str::from_utf8(&replies).unwrap().contains("已过期"));
}
