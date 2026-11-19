use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions, OpenOptionsExt};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    error::Error,
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime},
};

const ASSET: &[u8] =
    include_bytes!("../../../../resources/mobile-douyin/scripts/android/DraftUiReader.jar");
const SOURCE: &[u8] =
    include_bytes!("../../../../resources/mobile-douyin/scripts/android/DraftUiReader.java");
const MANIFEST: &[u8] =
    include_bytes!("../../../../resources/mobile-douyin/scripts/android/DraftUiReader.json");

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(PartialEq, Eq)]
pub(super) struct FrameStamp {
    identity: crate::file_identity::Identity,
    bytes: u64,
    modified: SystemTime,
}

pub(super) fn screenshot(dir: &Dir, instance: &str, id: &str, fresh: bool) -> Result<FrameStamp> {
    let prefix = format!("{instance}-");
    let sequence = |value: &str| -> Option<u32> {
        let number = value.strip_prefix(&prefix)?;
        if !(4..=8).contains(&number.len()) || !number.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        number.parse().ok()
    };
    let wanted = sequence(id).ok_or("截图不属于本次手机会话")?;
    let mut latest = None;
    for entry in dir.entries()? {
        let name = entry?.file_name();
        if let Some(value) = name
            .to_str()
            .and_then(|name| name.strip_suffix(".png"))
            .and_then(sequence)
        {
            latest = latest.max(Some(value));
        }
    }
    if latest != Some(wanted) {
        return Err("手机界面读取需要当前会话中最新截图".into());
    }
    let mut file = dir
        .open_with(
            format!("{id}.png"),
            OpenOptions::new()
                .read(true)
                .follow(FollowSymlinks::No)
                .custom_flags(libc::O_NONBLOCK),
        )?
        .into_std();
    let metadata = file.metadata()?;
    let stamp = FrameStamp {
        identity: crate::file_identity::identify(&file)?,
        bytes: metadata.len(),
        modified: metadata.modified()?,
    };
    let valid_age = match SystemTime::now().duration_since(stamp.modified) {
        Ok(age) => age <= Duration::from_secs(3),
        Err(error) => error.duration() <= Duration::from_secs(1),
    };
    if !metadata.is_file()
        || stamp.identity.links != 1
        || !(36..=24 * 1024 * 1024).contains(&stamp.bytes)
        || (fresh && !valid_age)
    {
        return Err("手机截图不完整或已过期".into());
    }
    let mut header = [0u8; 24];
    file.read_exact(&mut header)?;
    let width = u32::from_be_bytes(header[16..20].try_into()?);
    let height = u32::from_be_bytes(header[20..24].try_into()?);
    let mut footer = [0u8; 12];
    file.seek(SeekFrom::End(-12))?;
    file.read_exact(&mut footer)?;
    if &header[..8] != b"\x89PNG\r\n\x1a\n"
        || &header[12..16] != b"IHDR"
        || (width, height) != (1200, 2670)
        || &footer != b"\x00\x00\x00\x00IEND\xae\x42\x60\x82"
    {
        return Err("手机截图缺少完整 PNG 证据".into());
    }
    Ok(stamp)
}

#[derive(Deserialize)]
struct Manifest {
    jar_sha256: String,
    source_sha256: String,
    min_api: u32,
    protocol: String,
    network_listener: bool,
}

fn verify_asset() -> Result<String> {
    let manifest: Manifest = serde_json::from_slice(MANIFEST)?;
    if manifest.jar_sha256 != format!("{:x}", Sha256::digest(ASSET))
        || manifest.source_sha256 != format!("{:x}", Sha256::digest(SOURCE))
        || manifest.protocol != "read-only-stdin-v1"
        || manifest.min_api != 33
        || manifest.network_listener
    {
        return Err("只读界面组件与其随包声明不符".into());
    }
    Ok(manifest.jar_sha256)
}

pub(super) struct Reader(Child);

impl Reader {
    pub(super) fn start(
        evidence: &Dir,
        serial: &str,
        instance: &str,
    ) -> Result<(Reader, ChildStdin, ChildStdout)> {
        if serial.is_empty()
            || serial.len() > 128
            || serial.starts_with('-')
            || !serial
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("手机读取序列号无效".into());
        }
        let current = || crate::mobile_control::session::current_lease(evidence, serial, instance);
        current()?;
        let digest = verify_asset()?;
        let adb = std::env::var_os("WORKBENCH_MOBILE_ADB_EXE")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_file())
            .ok_or("缺少与控制会话绑定的 ADB 程序")?;
        let device = || {
            let mut process = Command::new(&adb);
            process.args(["-P", "5038", "-s", serial]);
            process
        };
        let remote = format!("/data/local/tmp/draft-ui-{instance}.jar");
        let mut bytes = tempfile::tempfile()?;
        bytes.write_all(ASSET)?;
        bytes.rewind()?;
        let mut upload = Reader(
            device()
                .args([
                    "shell",
                    "-T",
                    "-e",
                    "none",
                    &format!("umask 077; set -C; cat > {remote}"),
                ])
                .stdin(bytes)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?,
        );
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            current()?;
            if let Some(status) = upload.0.try_wait()? {
                if !status.success() {
                    return Err("手机只读组件未完成资源写入".into());
                }
                break;
            }
            if Instant::now() >= deadline {
                return Err("手机只读组件资源写入超时".into());
            }
            thread::sleep(Duration::from_millis(30));
        }
        let log = evidence
            .open_with(
                format!("{instance}-reader.log"),
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .follow(FollowSymlinks::No),
            )?
            .into_std();
        current()?;
        let launch=format!("set -- $(sha256sum {remote}); [ \"$1\" = {digest} ] || exit 1; CLASSPATH={remote}:/data/local/tmp/scrcpy-draft-{instance}.jar exec app_process / DraftUiReader");
        let mut child = Reader(
            device()
                .args(["shell", "-T", "-e", "none", &launch])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(log)
                .spawn()?,
        );
        let input = child.0.stdin.take().ok_or("手机界面读取输入管道缺失")?;
        let output = child.0.stdout.take().ok_or("手机界面读取输出管道缺失")?;
        Ok((child, input, output))
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match self.0.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(40)),
                _ => break,
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(test)]
#[test]
fn mobile_ui_reader_bundled_component_matches_manifest() {
    verify_asset().unwrap();
}

#[cfg(test)]
#[test]
fn mobile_ui_reader_requires_the_latest_complete_screenshot() {
    let temporary = tempfile::tempdir().unwrap();
    let dir = Dir::open_ambient_dir(temporary.path(), cap_std::ambient_authority()).unwrap();
    let instance = "1a2b3c4d";
    assert!(screenshot(&dir, instance, "1a2b3c4d-0001", true).is_err());
    let image = image::DynamicImage::new_rgb8(1200, 2670);
    image
        .save(temporary.path().join("1a2b3c4d-0001.png"))
        .unwrap();
    assert!(screenshot(&dir, instance, "1a2b3c4d-0001", true).is_ok());
    std::fs::write(temporary.path().join("1a2b3c4d-0002.png"), b"unfinished").unwrap();
    assert!(screenshot(&dir, instance, "1a2b3c4d-0001", false).is_err());
    assert!(screenshot(&dir, instance, "1a2b3c4d-0002", true).is_err());
}
