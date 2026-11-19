use base64::{engine::general_purpose::STANDARD, Engine as _};
use cap_std::fs::Dir;
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    error::Error,
    ffi::OsString,
    io::{self, Read, Write},
    os::fd::{AsRawFd, RawFd},
    time::{Duration, Instant},
};
mod bootstrap;
mod device;

const ANDROID_LINE: usize = 4 * 1024 * 1024;
const HOST_LINE: usize = 8 * 1024 * 1024;
const REQUEST_LINE: usize = 512;

pub(crate) fn command(mut args: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let descriptor = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .and_then(|arg| arg.parse::<RawFd>().ok())
        .filter(|fd| *fd >= 3)
        .ok_or("手机界面读取目录描述符无效")?;
    let serial = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .ok_or("手机界面读取序列号无效")?;
    let instance = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .ok_or("手机界面读取会话编号无效")?;
    if args.next().is_some()
        || unsafe { libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC) } != 0
    {
        return Err("手机界面读取描述符参数无效".into());
    }
    let directory = Dir::from_std_file(crate::mobile_control::session::inherited(
        descriptor,
        libc::S_IFDIR,
    )?);
    let mut stdout = io::stdout().lock();
    let device = device::Device::bind(&directory, &serial, &instance)?;
    let (_reader, input, output) = match bootstrap::Reader::start(&device) {
        Ok(reader) => reader,
        Err(error) => {
            reply(&mut stdout, &json!({"error":error.to_string()}))?;
            return Err(error);
        }
    };
    serve(
        input,
        output,
        io::stdin().lock(),
        stdout,
        &instance,
        || device.current(),
        |id, fresh| bootstrap::screenshot(&directory, &instance, id, fresh),
        |request, deadline| match request.kind {
            Kind::Capture => Ok(json!({"shot":device.capture(&request.id,deadline)?})),
            Kind::Foreground => {
                device.foreground(deadline)?;
                Ok(json!({"ok":true}))
            }
            Kind::Activity => Ok(json!({"activity":device.activity(deadline)?})),
            Kind::Dump => Err("手机界面请求用途无效".into()),
        },
    )
}

#[cfg(test)]
fn pipe(fd: RawFd, mode: libc::c_int) -> Result<(), Box<dyn Error>> {
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0
        || flags & libc::O_ACCMODE != mode
        || unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0
        || unsafe { stat.assume_init() }.st_mode & libc::S_IFMT != libc::S_IFIFO
    {
        return Err("手机界面读取需要对应方向的专用管道".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: String,
    expires_at_ns: u64,
    #[serde(default)]
    kind: Kind,
}

#[derive(Default, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Kind {
    #[default]
    Dump,
    Capture,
    Foreground,
    Activity,
}

fn serve<S: PartialEq>(
    mut device_input: impl Write + AsRawFd,
    device_output: impl Read + AsRawFd,
    requests: impl Read + AsRawFd,
    mut replies: impl Write,
    instance: &str,
    current: impl Fn() -> Result<(), Box<dyn Error>>,
    snapshot: impl Fn(&str, bool) -> Result<S, Box<dyn Error>>,
    action: impl Fn(&Request, Instant) -> Result<Value, Box<dyn Error>>,
) -> Result<(), Box<dyn Error>> {
    let mut device = Lines {
        pipe: device_output,
        pending: Vec::new(),
    };
    let mut host = Lines {
        pipe: requests,
        pending: Vec::new(),
    };
    let mut log_budget = 16 * 1024;
    let startup = Instant::now() + Duration::from_secs(10);
    loop {
        let line = device
            .next(Some(startup), ANDROID_LINE, &current)?
            .ok_or("手机只读组件未完成握手")?;
        if line == b"READY" {
            break;
        }
        if line.starts_with(b"XML ") || line.starts_with(b"ERR ") {
            return Err("手机界面组件握手前返回了意外证据".into());
        }
        log_line(&line, &mut log_budget);
    }
    current()?;
    reply(&mut replies, &json!({"ready":true}))?;
    let (mut last_capture, mut last_dump) = (0, 0);
    loop {
        let Some(raw) = host.next(None, REQUEST_LINE, &current)? else {
            return Ok(());
        };
        let request: Request = serde_json::from_slice(&raw)?;
        let limit = if request.kind == Kind::Capture {
            20_000_000_000
        } else {
            8_000_000_000
        };
        let sequence = request
            .id
            .split_once('-')
            .filter(|(prefix, number)| {
                *prefix == instance
                    && (4..=8).contains(&number.len())
                    && number.bytes().all(|byte| byte.is_ascii_digit())
            })
            .and_then(|(_, number)| number.parse::<u32>().ok());
        let got = (|| -> Result<Value, Box<dyn Error>> {
            let base = Instant::now();
            let remaining = request
                .expires_at_ns
                .checked_sub(crate::mobile_control::monotonic_ns()?)
                .filter(|time| (1..=limit).contains(time))
                .ok_or("手机证据请求已过期或超出时限")?;
            let deadline = base + Duration::from_nanos(remaining);
            current()?;
            match request.kind {
                Kind::Capture => {
                    let sequence = sequence
                        .filter(|value| *value > last_capture)
                        .ok_or("截图编号不属于当前手机会话的新截图")?;
                    let mut frame = action(&request, deadline)?;
                    last_capture = sequence;
                    frame["id"] = json!(request.id);
                    return Ok(frame);
                }
                Kind::Foreground | Kind::Activity => {
                    let marker = if request.kind == Kind::Foreground {
                        "window"
                    } else {
                        "activity"
                    };
                    if request.id != format!("{instance}-{marker}") {
                        return Err("前台回读与当前手机会话不符".into());
                    }
                    let mut frame = action(&request, deadline)?;
                    frame["id"] = json!(request.id);
                    return Ok(frame);
                }
                Kind::Dump => {
                    let sequence = sequence
                        .filter(|value| *value == last_capture && *value > last_dump)
                        .ok_or("界面回读需要本次会话刚生成的截图")?;
                    last_dump = sequence;
                }
            }
            let before = snapshot(&request.id, true)?;
            wait(device_input.as_raw_fd(), libc::POLLOUT, deadline)?;
            device_input.write_all(format!("DUMP {}\n", request.id).as_bytes())?;
            loop {
                let line = device
                    .next(Some(deadline), ANDROID_LINE, &current)?
                    .ok_or("只读界面组件已退出")?;
                if line.starts_with(b"XML ") || line.starts_with(b"ERR ") {
                    let mut fields = line.splitn(3, |byte| *byte == b' ');
                    let kind = fields.next().unwrap_or_default();
                    if fields.next() != Some(request.id.as_bytes()) {
                        return Err("界面响应与本次截图编号不符".into());
                    }
                    let payload = fields.next().ok_or("手机界面响应缺少内容")?;
                    let xml = STANDARD.decode(payload)?;
                    if kind == b"ERR" {
                        let detail: String =
                            String::from_utf8_lossy(&xml).chars().take(240).collect();
                        return Err(format!("界面读取失败：{detail}").into());
                    }
                    let nodes = parse_xml(&xml)?;
                    if Instant::now() >= deadline {
                        return Err("手机界面读取超时，已停止".into());
                    }
                    current()?;
                    if snapshot(&request.id, false)? != before {
                        return Err("手机截图在回读期间发生变化".into());
                    }
                    return Ok(
                        json!({"id":request.id,"xml":std::str::from_utf8(payload)?,"nodes":nodes}),
                    );
                }
                log_line(&line, &mut log_budget);
            }
        })();
        match got {
            Ok(frame) => reply(&mut replies, &frame)?,
            Err(error) => {
                reply(
                    &mut replies,
                    &json!({"id":request.id,"error":error.to_string()}),
                )?;
                return Ok(());
            }
        }
    }
}

fn reply(output: &mut impl Write, frame: &Value) -> Result<(), Box<dyn Error>> {
    let bytes = serde_json::to_vec(frame)?;
    if bytes.len() + 1 > HOST_LINE {
        return Err("手机界面证据超过大小上限".into());
    }
    output.write_all(&bytes)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

fn log_line(line: &[u8], remaining: &mut usize) {
    let size = line.len().min(512).min(*remaining);
    if size != 0 {
        eprintln!("{}", String::from_utf8_lossy(&line[..size]));
        *remaining -= size;
    }
}

pub(crate) struct Lines<R> {
    pipe: R,
    pending: Vec<u8>,
}
impl<R: Read + AsRawFd> Lines<R> {
    pub(crate) fn new(pipe: R) -> Self {
        Self {
            pipe,
            pending: Vec::new(),
        }
    }

    pub(crate) fn next(
        &mut self,
        deadline: Option<Instant>,
        limit: usize,
        current: &impl Fn() -> Result<(), Box<dyn Error>>,
    ) -> Result<Option<Vec<u8>>, Box<dyn Error>> {
        let mut scanned = 0;
        let mut bytes = [0; 16 * 1024];
        let mut incomplete = None;
        current()?;
        loop {
            if let Some(split) = self.pending[scanned..]
                .iter()
                .position(|byte| *byte == b'\n')
            {
                let split = split + scanned;
                if split >= limit {
                    return Err("界面响应超过大小上限".into());
                }
                let rest = self.pending.split_off(split + 1);
                let mut line = std::mem::replace(&mut self.pending, rest);
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return Ok(Some(line));
            }
            scanned = self.pending.len();
            if scanned >= limit {
                return Err("界面响应超过大小上限".into());
            }
            let now = Instant::now();
            if deadline.is_none() && incomplete.is_none() && scanned != 0 {
                incomplete = Some(now + Duration::from_secs(2));
            }
            let finish = deadline.or(incomplete);
            if finish.is_some_and(|finish| now >= finish) {
                return Err("等待手机界面回执已超时".into());
            }
            let tick = now + Duration::from_millis(250);
            match wait(
                self.pipe.as_raw_fd(),
                libc::POLLIN,
                finish.map_or(tick, |finish| finish.min(tick)),
            ) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                    current()?;
                    continue;
                }
                Err(error) => return Err(error.into()),
            }
            match self.pipe.read(&mut bytes) {
                Ok(0) if self.pending.is_empty() => return Ok(None),
                Ok(0) => return Err("手机界面读取回执不完整".into()),
                Ok(length) => self.pending.extend_from_slice(&bytes[..length]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            }
        }
    }
}

pub(crate) fn wait(fd: RawFd, events: libc::c_short, deadline: Instant) -> io::Result<()> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "只读界面组件超时，停止读取旧树",
            ));
        }
        let mut descriptor = libc::pollfd {
            fd,
            events,
            revents: 0,
        };
        let status = unsafe {
            libc::poll(
                &mut descriptor,
                1,
                remaining.as_millis().max(1) as libc::c_int,
            )
        };
        if status > 0 {
            if descriptor.revents & (events | libc::POLLHUP) != 0 {
                return Ok(());
            }
            return Err(io::Error::other("手机界面读取管道关闭"));
        }
        if status < 0 {
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}

#[derive(Serialize)]
struct Node {
    text: String,
    x: u32,
    y: u32,
    bounds: [u32; 4],
    resource_id: String,
    editable: bool,
    clickable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    actual_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    focused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_hint: Option<String>,
}

fn parse_xml(xml: &[u8]) -> Result<Vec<Node>, Box<dyn Error>> {
    let mut reader = Reader::from_str(std::str::from_utf8(xml)?);
    let mut depth = 0usize;
    let mut root = false;
    let mut seen = HashSet::new();
    let mut nodes = Vec::new();
    loop {
        let event = reader.read_event()?;
        match &event {
            Event::Start(element) | Event::Empty(element) => {
                if depth == 0 {
                    if root || element.name().as_ref() != b"hierarchy" {
                        return Err("手机界面证据结构无效".into());
                    }
                    root = true;
                } else if element.name().as_ref() == b"node" {
                    if let Some(node) = parse_node(element)? {
                        if seen.insert((
                            node.text.clone(),
                            node.bounds,
                            node.actual_text.clone(),
                            node.focused,
                        )) {
                            nodes.push(node);
                        }
                        if nodes.len() > 5_000 {
                            return Err("手机界面节点超过大小上限".into());
                        }
                    }
                }
                if matches!(event, Event::Start(_)) {
                    depth += 1;
                }
                if depth > 128 {
                    return Err("手机界面层级超过大小上限".into());
                }
            }
            Event::End(_) => depth = depth.checked_sub(1).ok_or("手机界面证据结构无效")?,
            Event::Eof if root && depth == 0 => return Ok(nodes),
            Event::Text(text) if text.iter().all(u8::is_ascii_whitespace) => {}
            Event::Decl(_) if !root => {}
            Event::Comment(_) => {}
            _ => return Err("手机界面证据结构无效".into()),
        }
    }
}

fn parse_node(element: &BytesStart<'_>) -> Result<Option<Node>, Box<dyn Error>> {
    let (mut text, mut description, mut hint, mut resource, mut class) = (
        String::new(),
        String::new(),
        String::new(),
        String::new(),
        String::new(),
    );
    let (mut clickable, mut bounds) = (false, None);
    let (mut focused, mut showing_hint, mut raw_text) = (None, None, None);
    for entry in element.attributes() {
        let entry = entry?;
        let decode = || -> Result<String, Box<dyn Error>> {
            let raw = std::str::from_utf8(entry.value.as_ref())?;
            // Preserve character references while matching XML attribute whitespace rules.
            let normalized = if raw.contains(['\n', '\r', '\t']) {
                std::borrow::Cow::Owned(raw.replace("\r\n", " ").replace(['\n', '\r', '\t'], " "))
            } else {
                std::borrow::Cow::Borrowed(raw)
            };
            Ok(quick_xml::escape::unescape(&normalized)?.into_owned())
        };
        match entry.key.as_ref() {
            b"text" => {
                text = decode()?;
                raw_text = Some(text.clone());
            }
            b"content-desc" => description = decode()?,
            b"hint" => hint = decode()?,
            b"resource-id" => resource = decode()?,
            b"class" => class = decode()?,
            b"clickable" => clickable = decode()? == "true",
            b"focused" => focused = decode()?.parse::<bool>().ok(),
            b"showing-hint" => showing_hint = decode()?.parse::<bool>().ok(),
            b"bounds" => bounds = parse_bounds(&decode()?),
            _ => {}
        }
    }
    let Some([x1, y1, x2, y2]) = bounds else {
        return Ok(None);
    };
    let editable = class.ends_with("EditText");
    let input_hint = (editable && !hint.is_empty()).then(|| hint.clone());
    let actual_text = if editable {
        raw_text
            .zip(showing_hint)
            .map(|(value, hint)| if hint { String::new() } else { value })
    } else {
        None
    };
    let Some(text) = [text, description, hint]
        .into_iter()
        .find(|value| !value.is_empty())
        .or_else(|| editable.then(String::new))
    else {
        return Ok(None);
    };
    Ok(Some(Node {
        text,
        x: x1 + (x2 - x1) / 2,
        y: y1 + (y2 - y1) / 2,
        bounds: [x1, y1, x2, y2],
        resource_id: resource,
        editable,
        clickable,
        actual_text,
        focused: focused.filter(|_| editable),
        input_hint,
    }))
}

fn parse_bounds(text: &str) -> Option<[u32; 4]> {
    let (first, second) = text
        .strip_prefix('[')?
        .strip_suffix(']')?
        .split_once("][")?;
    let number = |value: &str| {
        value
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| value.parse::<u32>().ok())
            .flatten()
    };
    let (x1, y1) = first.split_once(',')?;
    let (x2, y2) = second.split_once(',')?;
    let [x1, y1, x2, y2] = [number(x1)?, number(y1)?, number(x2)?, number(y2)?];
    (x1 < x2 && y1 < y2).then_some([x1, y1, x2, y2])
}

#[cfg(test)]
#[test]
fn mobile_ui_reader_correlates_live_device_evidence_and_rejects_a_stale_frame() {
    use std::{
        fs::File,
        io::{BufRead, BufReader},
        os::fd::OwnedFd,
    };

    let (device_requests, host_writer) = io::pipe().unwrap();
    let (host_reader, mut device_output) = io::pipe().unwrap();
    let host_writer = File::from(OwnedFd::from(host_writer));
    let host_reader = File::from(OwnedFd::from(host_reader));
    pipe(host_writer.as_raw_fd(), libc::O_WRONLY).unwrap();
    pipe(host_reader.as_raw_fd(), libc::O_RDONLY).unwrap();
    let xml = b"<hierarchy><node text=\"A\t&amp;B&#10;C\" bounds=\"[0,0][20,30]\" resource-id=\"view\" class=\"android.widget.EditText\" clickable=\"true\"/><node text=\"A &amp;B&#10;C\" bounds=\"[0,0][20,30]\"/><node text=\"\" content-desc=\"Album\" hint=\"Hint\" bounds=\"[20,30][40,50]\"/></hierarchy>";
    let device = std::thread::spawn(move || {
        let mut requests = BufReader::new(device_requests);
        device_output.write_all(b"READY\r\n").unwrap();
        let mut line = String::new();
        requests.read_line(&mut line).unwrap();
        assert_eq!(line, "DUMP 1234abcd-0001\n");
        writeln!(device_output, "XML 1234abcd-0001 {}", STANDARD.encode(xml)).unwrap();
        line.clear();
        requests.read_line(&mut line).unwrap();
        assert_eq!(line, "DUMP 1234abcd-0002\n");
        writeln!(device_output, "XML 1234abcd-0001 {}", STANDARD.encode(xml)).unwrap();
    });
    let expiry = crate::mobile_control::monotonic_ns().unwrap() + 5_000_000_000;
    let input = format!(
        r#"{{"id":"1234abcd-0001","expires_at_ns":{expiry},"kind":"capture"}}
{{"id":"1234abcd-0001","expires_at_ns":{expiry}}}
{{"id":"1234abcd-0002","expires_at_ns":{expiry},"kind":"capture"}}
{{"id":"1234abcd-0002","expires_at_ns":{expiry}}}
"#
    );
    let (host_input, mut host_messages) = io::pipe().unwrap();
    host_messages.write_all(input.as_bytes()).unwrap();
    drop(host_messages);
    let mut output = Vec::new();
    serve(
        host_writer,
        host_reader,
        host_input,
        &mut output,
        "1234abcd",
        || Ok(()),
        |_, _| Ok(()),
        |request, _| Ok(json!({"shot":format!("{}.png",request.id)})),
    )
    .unwrap();
    device.join().unwrap();
    let packets: Vec<Value> = std::str::from_utf8(&output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(packets[0], json!({"ready":true}));
    assert_eq!(packets[1]["shot"], "1234abcd-0001.png");
    assert_eq!(packets[2]["xml"], STANDARD.encode(xml));
    assert_eq!(packets[2]["nodes"].as_array().unwrap().len(), 2);
    assert_eq!(
        packets[2]["nodes"][0],
        json!({"text":"A &B\nC","x":10,"y":15,
        "bounds":[0,0,20,30],"resource_id":"view","editable":true,"clickable":true})
    );
    assert_eq!(packets[2]["nodes"][1]["text"], "Album");
    assert_eq!(packets[4]["id"], "1234abcd-0002");
    assert!(packets[4]["error"].as_str().unwrap().contains("编号不符"));
    assert!(packets[4].get("nodes").is_none());
    assert!(parse_xml(b"<hierarchy><node></hierarchy>").is_err());
    let distinct = parse_xml("<hierarchy><node text=\"添加标题\" class=\"EditText\" bounds=\"[0,0][20,30]\" focused=\"true\" showing-hint=\"true\"/><node text=\"添加标题\" class=\"EditText\" bounds=\"[0,40][20,70]\" focused=\"false\" showing-hint=\"false\"/></hierarchy>".as_bytes()).unwrap();
    assert_eq!(distinct[0].actual_text.as_deref(), Some(""));
    assert_eq!(distinct[0].focused, Some(true));
    assert_eq!(distinct[1].actual_text.as_deref(), Some("添加标题"));
}

#[cfg(test)]
#[test]
fn mobile_ui_reader_leaves_an_idle_pipe_when_its_control_session_expires() {
    use std::cell::Cell;
    let (reader, _open_writer) = io::pipe().unwrap();
    let mut lines = Lines {
        pipe: reader,
        pending: Vec::new(),
    };
    let checks = Cell::new(0);
    let failure = lines
        .next(None, REQUEST_LINE, &|| {
            checks.set(checks.get() + 1);
            if checks.get() > 1 {
                return Err("控制会话结束".into());
            }
            Ok(())
        })
        .unwrap_err();
    assert_eq!(failure.to_string(), "控制会话结束");
}
