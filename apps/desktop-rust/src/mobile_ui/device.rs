use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions, OpenOptionsExt};
use std::{
    error::Error,
    ffi::CString,
    fs::File,
    io::{self, Read, Seek},
    os::fd::AsRawFd,
    path::PathBuf,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const PACKAGE: &str = "com.ss.android.ugc.aweme";
const SCREEN_LIMIT: u64 = 24 * 1024 * 1024;

pub(super) struct Device<'a> {
    pub(super) evidence: &'a Dir,
    serial: &'a str,
    pub(super) instance: &'a str,
    adb: PathBuf,
}

impl<'a> Device<'a> {
    pub(super) fn bind(evidence: &'a Dir, serial: &'a str, instance: &'a str) -> Result<Self> {
        if serial.is_empty()
            || serial.len() > 128
            || serial.starts_with('-')
            || !serial
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("手机读取序列号无效".into());
        }
        let adb = std::env::var_os("WORKBENCH_MOBILE_ADB_EXE")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_file())
            .ok_or("缺少与控制会话绑定的 ADB 程序")?;
        let device = Self {
            evidence,
            serial,
            instance,
            adb,
        };
        device.current()?;
        Ok(device)
    }

    pub(super) fn current(&self) -> Result<()> {
        crate::mobile_control::session::current_lease(self.evidence, self.serial, self.instance)
    }

    pub(super) fn command(&self) -> Command {
        let mut command = Command::new(&self.adb);
        command.args(["-P", "5038", "-s", self.serial]);
        command
    }

    pub(super) fn foreground(&self, deadline: Instant) -> Result<()> {
        self.douyin(deadline).map(|_| ())
    }

    pub(super) fn activity(&self, deadline: Instant) -> Result<Option<String>> {
        Ok(self.douyin(deadline)?.activity)
    }

    fn douyin(&self, deadline: Instant) -> Result<Focus> {
        let retry_until = (Instant::now() + Duration::from_millis(1500)).min(deadline);
        loop {
            let mut output = tempfile::tempfile()?;
            self.read(
                &["shell", "dumpsys", "window"],
                &output,
                2 * 1024 * 1024,
                deadline,
            )?;
            output.rewind()?;
            let mut text = String::new();
            if output.take(2 * 1024 * 1024 + 1).read_to_string(&mut text)? > 2 * 1024 * 1024 {
                return Err("手机前台回执超过上限".into());
            }
            if let Some(focus) = window_focus(&text) {
                if focus.app == PACKAGE {
                    return Ok(focus);
                }
                return Err("手机前台不属于抖音，停止输入和读取".into());
            }
            if Instant::now() >= retry_until {
                return Err("无法确认手机前台，保留原任务".into());
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    fn read(&self, args: &[&str], file: &File, limit: u64, deadline: Instant) -> Result<()> {
        self.current()?;
        if Instant::now() >= deadline {
            return Err("手机请求已过期".into());
        }
        let mut child = self
            .command()
            .args(args)
            .stdin(Stdio::null())
            .stdout(file.try_clone()?)
            .stderr(Stdio::null())
            .spawn()?;
        let mut next_check = Instant::now();
        let result = (|| -> Result<()> {
            loop {
                let now = Instant::now();
                if now >= next_check {
                    self.current()?;
                    next_check = now + Duration::from_millis(250);
                }
                if now >= deadline || file.metadata()?.len() > limit {
                    return Err("手机读取超时或内容超过上限".into());
                }
                if let Some(status) = child.try_wait()? {
                    if !status.success() {
                        return Err("手机读取命令失败".into());
                    }
                    self.current()?;
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(25));
            }
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }

    pub(super) fn capture(&self, id: &str, deadline: Instant) -> Result<String> {
        let before = self.douyin(deadline)?;
        let temporary = format!(".{id}.png.part");
        let mut file = self
            .evidence
            .open_with(
                &temporary,
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .follow(FollowSymlinks::No),
            )?
            .into_std();
        let name = format!("{id}.png");
        let result = (|| {
            self.read(
                &["exec-out", "screencap", "-p"],
                &file,
                SCREEN_LIMIT,
                deadline,
            )?;
            if self.douyin(deadline)? != before {
                return Err("截图时手机前台已变化，保留现场".into());
            }
            file.rewind()?;
            complete_png(&mut file)?;
            file.sync_all()?;
            self.current()?;
            if Instant::now() >= deadline {
                return Err("截图结果已过期".into());
            }
            publish(self.evidence, &file, &temporary, &name)?;
            Ok(name)
        })();
        if result.is_err() {
            let owned = self
                .evidence
                .open_with(
                    &temporary,
                    OpenOptions::new()
                        .read(true)
                        .follow(FollowSymlinks::No)
                        .custom_flags(libc::O_NONBLOCK),
                )
                .ok()
                .and_then(|entry| crate::file_identity::identify(&entry.into_std()).ok());
            if owned.is_some() && owned == crate::file_identity::identify(&file).ok() {
                let _ = self.evidence.remove_file(&temporary);
            }
        }
        result
    }
}

fn publish(dir: &Dir, file: &File, temporary: &str, name: &str) -> Result<()> {
    let expected = crate::file_identity::identify(file)?;
    let source = dir
        .open_with(
            temporary,
            OpenOptions::new()
                .read(true)
                .follow(FollowSymlinks::No)
                .custom_flags(libc::O_NONBLOCK),
        )?
        .into_std();
    if expected.links != 1 || crate::file_identity::identify(&source)? != expected {
        return Err("截图暂存文件归属已变化".into());
    }
    let temp = CString::new(temporary)?;
    let final_name = CString::new(name)?;
    let fd = dir.as_raw_fd();
    if unsafe {
        libc::renameatx_np(
            fd,
            temp.as_ptr(),
            fd,
            final_name.as_ptr(),
            libc::RENAME_EXCL,
        )
    } != 0
    {
        return Err(io::Error::last_os_error().into());
    }
    let committed = dir
        .open_with(
            name,
            OpenOptions::new()
                .read(true)
                .follow(FollowSymlinks::No)
                .custom_flags(libc::O_NONBLOCK),
        )?
        .into_std();
    if crate::file_identity::identify(&committed)? != expected {
        return Err("截图原子发布后归属发生变化".into());
    }
    Ok(())
}

fn complete_png(file: &mut File) -> Result<()> {
    let total = file.metadata()?.len();
    if !(36..=SCREEN_LIMIT).contains(&total) {
        return Err("手机截图尺寸或内容不完整".into());
    }
    let mut signature = [0; 8];
    file.read_exact(&mut signature)?;
    if &signature != b"\x89PNG\r\n\x1a\n" {
        return Err("手机截图 PNG 签名无效".into());
    }
    let mut position = 8u64;
    let mut image_data = false;
    let mut buffer = [0; 64 * 1024];
    while position + 12 <= total {
        let mut header = [0; 8];
        file.read_exact(&mut header)?;
        let length = u64::from(u32::from_be_bytes(header[..4].try_into()?));
        let kind = &header[4..];
        let end = position + 12 + length;
        if end > total || (position == 8 && (kind != b"IHDR" || length != 13)) {
            break;
        }
        let mut crc = crc32fast::Hasher::new();
        crc.update(kind);
        let mut remaining = length;
        while remaining > 0 {
            let size = remaining.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..size])?;
            if position == 8
                && (u32::from_be_bytes(buffer[..4].try_into()?) != 1200
                    || u32::from_be_bytes(buffer[4..8].try_into()?) != 2670)
            {
                return Err("手机截图分辨率不符".into());
            }
            crc.update(&buffer[..size]);
            remaining -= size as u64;
        }
        let mut check = [0; 4];
        file.read_exact(&mut check)?;
        if crc.finalize() != u32::from_be_bytes(check) {
            return Err("手机截图有数据块校验错误".into());
        }
        if kind == b"IDAT" {
            image_data = true;
        }
        if kind == b"IEND" {
            if length == 0 && image_data && end == total {
                return Ok(());
            }
            break;
        }
        position = end;
    }
    Err("手机截图没有完整图像结束标志".into())
}

#[derive(Debug, PartialEq, Eq)]
struct Focus {
    window: String,
    app: String,
    activity: Option<String>,
}

fn window_focus(text: &str) -> Option<Focus> {
    fn at(prefix: &str) -> &str {
        prefix
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim_end_matches('}')
    }
    let top = text
        .lines()
        .filter_map(|line| line.trim_start().strip_prefix("mTopFocusedDisplayId="))
        .find_map(|field| at(field).parse::<u32>().ok());
    let has_displays = text
        .lines()
        .any(|line| line.trim_start().starts_with("Display: mDisplayId="));
    let mut display = None;
    let mut observed = None;
    for line in text.lines() {
        let line = line.trim_start();
        if let Some(id) = line.strip_prefix("Display: mDisplayId=") {
            display = at(id).parse::<u32>().ok();
            continue;
        }
        if line.starts_with("WINDOW MANAGER") {
            display = None;
        }
        if has_displays && (display.is_none() || top.is_some_and(|top| Some(top) != display)) {
            continue;
        }
        let Some(value) = line
            .strip_prefix("mCurrentFocus=Window{")
            .and_then(|line| line.split_once('}').map(|(v, _)| v))
        else {
            continue;
        };
        let id = at(value);
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        if observed.is_some_and(|(previous, _)| previous != id) {
            return None;
        }
        observed = Some((id, value));
    }
    let (id, window) = observed?;
    let mut owner = None;
    let mut active = false;
    for line in text.lines().map(str::trim_start) {
        if let Some(header) = line.strip_prefix("Window #") {
            active = header
                .split_once(" Window{")
                .is_some_and(|(index, details)| {
                    !index.is_empty()
                        && index.bytes().all(|byte| byte.is_ascii_digit())
                        && at(details) == id
                });
        }
        if active {
            for token in line
                .split_whitespace()
                .filter_map(|token| token.strip_prefix("package="))
            {
                let token = token.trim_end_matches(['}', ',']);
                if owner.is_some_and(|owner| owner != token) {
                    return None;
                }
                owner = Some(token);
            }
        }
    }
    let app = owner?;
    let activity = window
        .split_whitespace()
        .filter_map(|token| token.split_once('/'))
        .find(|(prefix, class)| *prefix == app && !class.is_empty())
        .map(|(_, class)| {
            if class.starts_with('.') {
                format!("{app}{class}")
            } else {
                class.to_owned()
            }
        });
    Some(Focus {
        window: id.into(),
        app: app.into(),
        activity,
    })
}

#[cfg(test)]
#[test]
fn mobile_capture_selects_the_focused_display_and_rejects_foreign_window() {
    let dump = "mTopFocusedDisplayId=1\n Display: mDisplayId=0\n mCurrentFocus=Window{ca11 u0 com.ss.android.ugc.aweme/.Creator}\n Display: mDisplayId=1\n mCurrentFocus=Window{fade u0 com.other/.Popup}\n WINDOW MANAGER WINDOWS\n Window #0 Window{ca11 u0 com.ss.android.ugc.aweme/.Creator}:\n   mOwnerUid=1 package=com.ss.android.ugc.aweme\n Window #1 Window{fade u0 com.other/.Popup}:\n   mOwnerUid=2 package=com.other\n";
    assert_eq!(window_focus(dump).unwrap().app, "com.other");
    let top = dump.replacen("mTopFocusedDisplayId=1", "mTopFocusedDisplayId=0", 1);
    let focus = window_focus(&top).unwrap();
    assert_eq!(focus.app, PACKAGE);
    assert_eq!(
        focus.activity.as_deref(),
        Some("com.ss.android.ugc.aweme.Creator")
    );
    assert!(window_focus(&top.replace(
        "package=com.ss.android.ugc.aweme",
        "package=com.ss.android.ugc.aweme package=com.other"
    ))
    .is_none());
}

#[cfg(test)]
#[test]
fn mobile_capture_validates_crc_and_publishes_without_overwriting() {
    let fixture = tempfile::tempdir().unwrap();
    let dir = Dir::open_ambient_dir(fixture.path(), cap_std::ambient_authority()).unwrap();
    let pending = fixture.path().join(".capture.part");
    image::DynamicImage::new_rgb8(1200, 2670)
        .save_with_format(&pending, image::ImageFormat::Png)
        .unwrap();
    let mut original = File::open(&pending).unwrap();
    complete_png(&mut original).unwrap();
    std::fs::write(fixture.path().join("result.png"), b"existing").unwrap();
    assert!(publish(&dir, &original, ".capture.part", "result.png").is_err());
    assert_eq!(
        std::fs::read(fixture.path().join("result.png")).unwrap(),
        b"existing"
    );
    publish(&dir, &original, ".capture.part", "new.png").unwrap();
    let mut bytes = std::fs::read(fixture.path().join("new.png")).unwrap();
    bytes[30] ^= 1;
    std::fs::write(fixture.path().join("bad.png"), bytes).unwrap();
    assert!(complete_png(&mut File::open(fixture.path().join("bad.png")).unwrap()).is_err());
}
