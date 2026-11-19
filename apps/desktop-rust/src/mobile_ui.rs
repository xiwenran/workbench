use base64::{engine::general_purpose::STANDARD, Engine as _};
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
    fs::File,
    io::{self, BufRead, Read, Write},
    os::fd::{AsRawFd, FromRawFd, RawFd},
    time::{Duration, Instant},
};

const ANDROID_LINE: usize = 4 * 1024 * 1024;
const HOST_LINE: usize = 8 * 1024 * 1024;
const REQUEST_LINE: u64 = 512;

pub(crate) fn command(mut args: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let mut next_fd = || {
        args.next()
            .and_then(|arg| arg.into_string().ok())
            .and_then(|arg| arg.parse::<RawFd>().ok())
            .filter(|fd| *fd >= 3)
            .ok_or("手机界面读取管道编号无效")
    };
    let (request, response) = (next_fd()?, next_fd()?);
    if request == response || args.next().is_some() {
        return Err("手机界面读取管道参数无效".into());
    }
    pipe(request, libc::O_WRONLY)?;
    pipe(response, libc::O_RDONLY)?;
    // This subprocess owns the two validated inherited descriptors.
    let request = unsafe { File::from_raw_fd(request) };
    let response = unsafe { File::from_raw_fd(response) };
    serve(request, response, io::stdin().lock(), io::stdout().lock())
}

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
    timeout_ms: u64,
}

fn serve(
    mut device_input: File,
    device_output: File,
    mut requests: impl BufRead,
    mut replies: impl Write,
) -> Result<(), Box<dyn Error>> {
    let mut device = Lines {
        pipe: device_output,
        pending: Vec::new(),
    };
    let mut log_budget = 16 * 1024;
    let startup = Instant::now() + Duration::from_secs(10);
    loop {
        let line = device.next(startup)?;
        if line == b"READY" {
            break;
        }
        if line.starts_with(b"XML ") || line.starts_with(b"ERR ") {
            return Err("手机界面组件握手前返回了意外证据".into());
        }
        log_line(&line, &mut log_budget);
    }
    reply(&mut replies, &json!({"ready":true}))?;
    let mut raw = Vec::new();
    loop {
        raw.clear();
        if (&mut requests)
            .take(REQUEST_LINE + 1)
            .read_until(b'\n', &mut raw)?
            == 0
        {
            return Ok(());
        }
        if raw.len() as u64 > REQUEST_LINE || !raw.ends_with(b"\n") {
            return Err("手机界面读取请求过大或不完整".into());
        }
        let request: Request = serde_json::from_slice(&raw)?;
        if request.id.is_empty()
            || request.id.len() > 64
            || !request
                .id
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            || !(1..=8_000).contains(&request.timeout_ms)
        {
            return Err("手机界面读取请求编号或等待时间无效".into());
        }
        let deadline = Instant::now() + Duration::from_millis(request.timeout_ms);
        let got = (|| -> Result<Value, Box<dyn Error>> {
            wait(device_input.as_raw_fd(), libc::POLLOUT, deadline)?;
            device_input.write_all(format!("DUMP {}\n", request.id).as_bytes())?;
            loop {
                let line = device.next(deadline)?;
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

struct Lines {
    pipe: File,
    pending: Vec<u8>,
}
impl Lines {
    fn next(&mut self, deadline: Instant) -> Result<Vec<u8>, Box<dyn Error>> {
        let mut scanned = 0;
        let mut bytes = [0; 16 * 1024];
        loop {
            if let Some(split) = self.pending[scanned..]
                .iter()
                .position(|byte| *byte == b'\n')
            {
                let split = split + scanned;
                if split >= ANDROID_LINE {
                    return Err("界面响应超过大小上限".into());
                }
                let rest = self.pending.split_off(split + 1);
                let mut line = std::mem::replace(&mut self.pending, rest);
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return Ok(line);
            }
            scanned = self.pending.len();
            if scanned >= ANDROID_LINE {
                return Err("界面响应超过大小上限".into());
            }
            wait(self.pipe.as_raw_fd(), libc::POLLIN, deadline)?;
            match self.pipe.read(&mut bytes) {
                Ok(0) => return Err("只读界面组件已退出，查看本次 reader.log".into()),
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
        io::{BufReader, Cursor},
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
        assert_eq!(line, "DUMP first-0001\n");
        writeln!(device_output, "XML first-0001 {}", STANDARD.encode(xml)).unwrap();
        line.clear();
        requests.read_line(&mut line).unwrap();
        assert_eq!(line, "DUMP next-0002\n");
        writeln!(device_output, "XML first-0001 {}", STANDARD.encode(xml)).unwrap();
    });
    let input = br#"{"id":"first-0001","timeout_ms":2000}
{"id":"next-0002","timeout_ms":2000}
"#;
    let mut output = Vec::new();
    serve(host_writer, host_reader, Cursor::new(input), &mut output).unwrap();
    device.join().unwrap();
    let packets: Vec<Value> = std::str::from_utf8(&output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(packets[0], json!({"ready":true}));
    assert_eq!(packets[1]["xml"], STANDARD.encode(xml));
    assert_eq!(packets[1]["nodes"].as_array().unwrap().len(), 2);
    assert_eq!(
        packets[1]["nodes"][0],
        json!({"text":"A &B\nC","x":10,"y":15,
        "bounds":[0,0,20,30],"resource_id":"view","editable":true,"clickable":true})
    );
    assert_eq!(packets[1]["nodes"][1]["text"], "Album");
    assert_eq!(packets[2]["id"], "next-0002");
    assert!(packets[2]["error"].as_str().unwrap().contains("编号不符"));
    assert!(packets[2].get("nodes").is_none());
    assert!(parse_xml(b"<hierarchy><node></hierarchy>").is_err());
    let distinct = parse_xml("<hierarchy><node text=\"添加标题\" class=\"EditText\" bounds=\"[0,0][20,30]\" focused=\"true\" showing-hint=\"true\"/><node text=\"添加标题\" class=\"EditText\" bounds=\"[0,40][20,70]\" focused=\"false\" showing-hint=\"false\"/></hierarchy>".as_bytes()).unwrap();
    assert_eq!(distinct[0].actual_text.as_deref(), Some(""));
    assert_eq!(distinct[0].focused, Some(true));
    assert_eq!(distinct[1].actual_text.as_deref(), Some("添加标题"));
}
