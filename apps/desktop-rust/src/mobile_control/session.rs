use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions, OpenOptionsExt};
use std::{
    error::Error,
    fs::File,
    io::{self, Read, Seek, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpStream},
    os::{
        fd::{AsRawFd, FromRawFd, RawFd},
        unix::fs::MetadataExt,
    },
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const ADB_PORT: &str = "5038";
const SCRCPY: &str = "5.0.1";

#[derive(Default)]
pub(super) struct Cancellation {
    stopped: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
    control_lease: Mutex<Option<File>>,
}

impl Cancellation {
    pub(super) fn monitor(fd: RawFd) -> Result<Arc<Self>> {
        let mut pipe = inherited(fd, libc::S_IFIFO)?;
        let signal = Arc::new(Self::default());
        let watcher = Arc::clone(&signal);
        thread::Builder::new()
            .name("mobile-cancellation".into())
            .spawn(move || {
                let _ = pipe.read(&mut [0]);
                watcher.stopped.store(true, Ordering::Release);
                if let Ok(mut active) = watcher.control_lease.lock() {
                    drop(active.take());
                }
                if let Ok(socket) = watcher.socket.lock() {
                    if let Some(socket) = socket.as_ref() {
                        let _ = socket.shutdown(Shutdown::Both);
                    }
                }
            })?;
        Ok(signal)
    }

    fn attach(&self, socket: &TcpStream) -> Result<()> {
        let mut active = self.socket.lock().map_err(|_| "手机会话取消状态不可读")?;
        self.current()?;
        *active = Some(socket.try_clone()?);
        Ok(())
    }

    fn current(&self) -> Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            return Err("本次手机控制已取消".into());
        }
        Ok(())
    }
}

pub(crate) fn inherited(fd: RawFd, kind: libc::mode_t) -> Result<File> {
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0
        || flags & libc::O_ACCMODE != libc::O_RDONLY
        || unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0
        || unsafe { stat.assume_init() }.st_mode & libc::S_IFMT != kind
    {
        return Err("手机会话描述符类型不符".into());
    }
    // The native helper owns this validated inherited descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

pub(super) fn parent_directory(fd: RawFd, evidence: &Dir, leaf: &str) -> Result<Dir> {
    if !leaf.strip_suffix(".evidence").is_some_and(|name| {
        name == "preflight"
            || name.len() == 8
                && name
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) {
        return Err("手机会话证据目录名无效".into());
    }
    let dir = Dir::from_std_file(inherited(fd, libc::S_IFDIR)?);
    let candidate = dir.open_dir_nofollow(leaf)?.into_std_file().metadata()?;
    let selected = evidence.try_clone()?.into_std_file().metadata()?;
    if (candidate.dev(), candidate.ino()) != (selected.dev(), selected.ino()) {
        return Err("手机锁与证据目录不属于同一任务".into());
    }
    Ok(dir)
}

pub(super) struct Session {
    adb: PathBuf,
    serial: String,
    _device_lock: File,
    server: Option<Child>,
    cancel: Arc<Cancellation>,
    startup_deadline: Instant,
}

impl Session {
    pub(super) fn open(
        serial: &str,
        instance: &str,
        evidence: &Dir,
        parent: &Dir,
        cancel: Arc<Cancellation>,
    ) -> Result<(Self, TcpStream)> {
        if serial.is_empty()
            || serial.len() > 128
            || serial.starts_with('-')
            || !serial
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("本次手机序列号无效".into());
        }
        let adb = std::env::var_os("WORKBENCH_MOBILE_ADB_EXE")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_file())
            .ok_or("本次手机缺少已绑定的 ADB 程序")?;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .follow(FollowSymlinks::No)
            .custom_flags(libc::O_NONBLOCK);
        let device_lock = parent
            .open_with(format!("device-{serial}.lock"), &options)?
            .into_std();
        if !device_lock.metadata()?.is_file()
            || crate::file_identity::identify(&device_lock)?.links != 1
            || unsafe { libc::flock(device_lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0
        {
            return Err("原手机正在使用或会话锁无效".into());
        }
        let scid = format!("{:08x}", Uuid::new_v4().as_u128() as u32 & 0x7fff_ffff);
        let remote_socket = format!("localabstract:scrcpy_{scid}");
        let mut session = Self {
            adb,
            serial: serial.into(),
            _device_lock: device_lock,
            server: None,
            cancel,
            startup_deadline: Instant::now() + Duration::from_secs(35),
        };
        let connected = session.read(session.global(&["devices", "-l"]), Duration::from_secs(5))?;
        if !usb_authorized(&connected, serial) {
            return Err("本次原手机未以已授权 USB 连接".into());
        }
        let scrcpy = std::env::var_os("PATH")
            .into_iter()
            .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("scrcpy"))
            .find(|path| path.is_file())
            .ok_or("缺少 scrcpy，无法启动手机控制")?
            .canonicalize()?;
        let version = session.read(
            with_args(Command::new(&scrcpy), &["--version"]),
            Duration::from_secs(5),
        )?;
        if !version.lines().any(|line| {
            let mut fields = line.split_whitespace();
            fields.next() == Some("scrcpy") && fields.next() == Some(SCRCPY)
        }) {
            return Err("手机控制协议要求原 scrcpy 5.0.1".into());
        }
        let jar = scrcpy
            .parent()
            .and_then(std::path::Path::parent)
            .ok_or("scrcpy 目录无效")?
            .join("share/scrcpy/scrcpy-server");
        if !jar.is_file() {
            return Err("缺少 scrcpy 服务端文件".into());
        }
        let remote_jar = format!("/data/local/tmp/scrcpy-draft-{instance}.jar");
        let local_jar = jar.to_str().ok_or("scrcpy 服务端路径无效")?;
        session.read(
            session.device(&["push", local_jar, &remote_jar]),
            Duration::from_secs(12),
        )?;
        let log = evidence
            .open_with(
                format!("{instance}-server.log"),
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .follow(FollowSymlinks::No),
            )?
            .into_std();
        session.cancel.current()?;
        session.server = Some(
            session
                .device(&[
                    "shell",
                    &format!("CLASSPATH={remote_jar}"),
                    "app_process",
                    "/",
                    "com.genymobile.scrcpy.Server",
                    SCRCPY,
                    &format!("scid={scid}"),
                    "tunnel_forward=true",
                    "video=false",
                    "audio=false",
                    "control=true",
                    "cleanup=false",
                    "clipboard_autosync=false",
                    "send_device_meta=false",
                    "send_dummy_byte=true",
                    "power_on=false",
                ])
                .stdin(Stdio::null())
                .stdout(log.try_clone()?)
                .stderr(log)
                .spawn()?,
        );
        let deadline = session
            .startup_deadline
            .min(Instant::now() + Duration::from_secs(8));
        let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, ADB_PORT.parse()?);
        while Instant::now() < deadline {
            session.cancel.current()?;
            if session
                .server
                .as_mut()
                .ok_or("原手机控制进程缺失")?
                .try_wait()?
                .is_some()
            {
                return Err("scrcpy 服务端退出，查看本次 server.log".into());
            }
            if let Ok(stream) = connect_control(address.into(), serial, &remote_socket) {
                session.cancel.attach(&stream)?;
                return Ok((session, stream));
            }
            thread::sleep(Duration::from_millis(100));
        }
        Err("原生手机控制连接超时".into())
    }

    pub(super) fn verify_input_devices(&self, evidence: &Dir, instance: &str) -> Result<()> {
        thread::sleep(Duration::from_millis(500));
        let inputs = self.read(
            self.device(&["shell", "dumpsys", "input"]),
            Duration::from_secs(5),
        )?;
        if !["Draft Touch", "Draft Keyboard"]
            .iter()
            .all(|name| inputs.contains(name))
        {
            return Err("手机未注册本次触控和键盘".into());
        }
        let mut lease = evidence
            .open_with(
                lease_name(instance)?,
                OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .mode(0o600)
                    .follow(FollowSymlinks::No),
            )?
            .into_std();
        if unsafe { libc::flock(lease.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err("手机会话证明无法持有".into());
        }
        lease.write_all(self.serial.as_bytes())?;
        let mut active = self
            .cancel
            .control_lease
            .lock()
            .map_err(|_| "手机控制会话状态不可用")?;
        self.cancel.current()?;
        *active = Some(lease);
        Ok(())
    }

    fn global(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.adb);
        command.args(["-P", ADB_PORT]).args(args);
        command
    }
    fn device(&self, args: &[&str]) -> Command {
        let mut command = self.global(&["-s", &self.serial]);
        command.args(args);
        command
    }
    fn read(&self, cmd: Command, limit: Duration) -> Result<String> {
        output(
            cmd,
            self.startup_deadline.min(Instant::now() + limit),
            &self.cancel,
        )
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Ok(mut active) = self.cancel.control_lease.lock() {
            drop(active.take());
        }
        if let Some(mut child) = self.server.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn lease_name(instance: &str) -> Result<String> {
    if instance.len() != 8
        || !instance
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("手机会话编号无效".into());
    }
    Ok(format!(".{instance}-control.lock"))
}

pub(crate) fn current_lease(dir: &Dir, serial: &str, instance: &str) -> Result<()> {
    let mut file = dir
        .open_with(
            lease_name(instance)?,
            OpenOptions::new()
                .read(true)
                .follow(FollowSymlinks::No)
                .custom_flags(libc::O_NONBLOCK),
        )?
        .into_std();
    if !file.metadata()?.is_file() || crate::file_identity::identify(&file)?.links != 1 {
        return Err("手机会话证明不是普通文件".into());
    }
    let mut owner = String::new();
    (&mut file).take(129).read_to_string(&mut owner)?;
    if owner != serial
        || unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } == 0
        || io::Error::last_os_error().kind() != io::ErrorKind::WouldBlock
    {
        return Err("手机界面读取与当前活跃控制会话不符".into());
    }
    Ok(())
}

fn connect_control(address: SocketAddr, serial: &str, target: &str) -> io::Result<TcpStream> {
    let limit = Some(Duration::from_millis(500));
    let mut stream = TcpStream::connect_timeout(&address, limit.unwrap())?;
    stream.set_read_timeout(limit)?;
    stream.set_write_timeout(limit)?;
    adb_service(&mut stream, &format!("host:transport:{serial}"))?;
    adb_service(&mut stream, target)?;
    let mut dummy = [1];
    stream.read_exact(&mut dummy)?;
    if dummy[0] != 0 {
        return Err(io::Error::other("原 scrcpy 控制握手不符"));
    }
    stream.set_read_timeout(None)?;
    stream.set_write_timeout(None)?;
    Ok(stream)
}

fn adb_service(stream: &mut TcpStream, name: &str) -> io::Result<()> {
    stream.write_all(format!("{:04X}{name}", name.len()).as_bytes())?;
    let mut status = [0; 4];
    stream.read_exact(&mut status)?;
    if &status != b"OKAY" {
        return Err(io::Error::other("原手机 ADB 连接未就绪"));
    }
    Ok(())
}

fn with_args(mut command: Command, args: &[&str]) -> Command {
    command.args(args);
    command
}

fn output(mut command: Command, deadline: Instant, cancel: &Cancellation) -> Result<String> {
    cancel.current()?;
    let mut file = tempfile::tempfile()?;
    let mut child = command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(file.try_clone()?)
        .spawn()?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err("手机会话命令失败".into()),
            Ok(None)
                if Instant::now() < deadline
                    && !cancel.stopped.load(Ordering::Acquire)
                    && file.metadata().is_ok_and(|meta| meta.len() <= 512 * 1024) =>
            {
                thread::sleep(Duration::from_millis(25))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("手机会话命令超时或已取消".into());
            }
        }
    }
    file.rewind()?;
    let mut text = String::new();
    if file.take(512 * 1024 + 1).read_to_string(&mut text)? > 512 * 1024 {
        return Err("手机会话回执超出上限".into());
    }
    Ok(text)
}

fn usb_authorized(list: &str, expected: &str) -> bool {
    list.lines()
        .filter(|line| {
            let mut fields = line.split_whitespace();
            fields.next() == Some(expected)
                && fields.next() == Some("device")
                && fields.any(|field| field.starts_with("usb:") && field.len() > 4)
        })
        .count()
        == 1
}

#[cfg(test)]
#[test]
fn mobile_session_connects_only_to_the_bound_service_and_cancels_its_channel() {
    use std::{
        io,
        net::TcpListener,
        os::fd::{IntoRawFd, OwnedFd},
    };
    let expected = "localabstract:scrcpy_12345678";
    let (reader, writer) = io::pipe().unwrap();
    let cancel = Cancellation::monitor(OwnedFd::from(reader).into_raw_fd()).unwrap();
    let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = server.local_addr().unwrap();
    let fake = thread::spawn(move || {
        let (mut peer, _) = server.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        for expected in ["host:transport:sample", expected] {
            let mut length = [0; 4];
            peer.read_exact(&mut length).unwrap();
            let count = usize::from_str_radix(std::str::from_utf8(&length).unwrap(), 16).unwrap();
            let mut bytes = vec![0; count];
            peer.read_exact(&mut bytes).unwrap();
            assert_eq!(bytes, expected.as_bytes());
            peer.write_all(b"OKAY").unwrap();
        }
        peer.write_all(&[0]).unwrap();
        assert_eq!(peer.read(&mut [0]).unwrap(), 0);
    });
    let socket = connect_control(address, "sample", expected).unwrap();
    cancel.attach(&socket).unwrap();
    drop(writer);
    fake.join().unwrap();
    assert!(cancel.current().is_err());
}

#[cfg(test)]
#[test]
fn mobile_ui_reader_requires_the_original_active_control_lease() {
    let fixture = tempfile::tempdir().unwrap();
    let dir = Dir::open_ambient_dir(fixture.path(), cap_std::ambient_authority()).unwrap();
    let id = "1234abcd";
    let mut active = dir
        .open_with(
            lease_name(id).unwrap(),
            OpenOptions::new().write(true).create_new(true),
        )
        .unwrap()
        .into_std();
    active.write_all(b"original-usb").unwrap();
    assert!(current_lease(&dir, "original-usb", id).is_err());
    assert_eq!(
        unsafe { libc::flock(active.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
        0
    );
    assert!(current_lease(&dir, "original-usb", id).is_ok());
    assert!(current_lease(&dir, "other-usb", id).is_err());
    drop(active);
    assert!(current_lease(&dir, "original-usb", id).is_err());
}
