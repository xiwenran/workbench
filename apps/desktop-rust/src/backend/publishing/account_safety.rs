use crate::file_identity::{identify, Identity};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{self, BufReader, Read, Write},
    path::{Path, PathBuf},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const LEGACY_RECEIPT: &str =
    "未持久保存本次创建响应的作品编号，保留未知结果，请人工核验，勿重复发布";

pub(super) struct AccountLease {
    held: LegacyLease,
    platform: String,
    account: String,
    file: String,
}

pub(super) struct LegacyLease {
    root: Dir,
    path: PathBuf,
    directory: Identity,
    lock: String,
    identity: Identity,
}

impl AccountLease {
    pub(super) fn for_backend(
        backend: &crate::backend::Backend,
        platform: &str,
        account: &str,
    ) -> Result<Self, String> {
        let home = if cfg!(test) {
            backend.engine.home.clone()
        } else {
            current_user_home()?
        };
        Self::take(&home, platform, account)
    }

    pub(super) fn take(home: &Path, platform: &str, account: &str) -> Result<Self, String> {
        if !matches!(platform, "xiaohongshu" | "x")
            || !(1..=128).contains(&account.len())
            || !account
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err("原发布账本账号无效".into());
        }
        let key = format!(
            "{:x}",
            Sha256::digest(format!("{platform}:{account}").as_bytes())
        );
        let root = ledger_root(home).map_err(|_| "原发布账本目录无法读取")?;
        let path = home.join(".local/share/content-workbench/publishing");
        let held = LegacyLease::take(root, path, &key)?;
        Ok(Self {
            held,
            platform: platform.into(),
            account: account.into(),
            file: format!("{key}.json"),
        })
    }

    pub(super) fn verify(&self) -> Result<(), String> {
        self.held.verify()
    }

    pub(super) fn ensure_allowed(&self) -> Result<(), String> {
        self.verify()?;
        if let Some(state) = read(&self.held.root, &self.file)? {
            allowed(&state, &self.platform, &self.account)?;
        }
        self.verify()
    }

    pub(super) fn paused(&self) -> Result<bool, String> {
        self.verify()?;
        let mut paused = false;
        if let Some(state) = read(&self.held.root, &self.file)? {
            let (attempts, _) = validate(&state, &self.platform, &self.account)?;
            paused = account_paused(&state["stop"], attempts);
        }
        self.verify()?;
        Ok(paused)
    }
}

impl LegacyLease {
    pub(super) fn for_workspace(anchor: &super::feishu::ProjectAnchor) -> Result<Self, String> {
        let root = anchor
            .open_directory()?
            .open_dir_nofollow(".publishing")
            .map_err(|_| "原发布目录无法核对")?;
        Self::take(root, anchor.path().join(".publishing"), "workspace")
    }

    fn take(root: Dir, path: PathBuf, key: &str) -> Result<Self, String> {
        let directory = identify(
            &root
                .try_clone()
                .map_err(|_| "原发布账本目录无法读取")?
                .into_std_file(),
        )
        .map_err(|_| "原发布账本目录不可核对")?;
        absent(&root, &format!("{key}.recovery"))?;
        let lock = format!("{key}.lock");
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut opened = root
            .open_with(&lock, &options)
            .map_err(|_| "原发布操作正被占用，或上次异常退出，请先核对状态")?;
        let identity = identify(
            &opened
                .try_clone()
                .map_err(|_| "原账号锁不可核对")?
                .into_std(),
        )
        .map_err(|_| "原账号锁不可核对")?;
        let result = Self {
            root,
            path,
            directory,
            lock,
            identity,
        };
        opened
            .write_all(json!({"pid":std::process::id()}).to_string().as_bytes())
            .and_then(|_| opened.sync_all())
            .map_err(|_| "原账号锁未能保存")?;
        drop(opened);
        result.verify()?;
        Ok(result)
    }

    pub(super) fn verify(&self) -> Result<(), String> {
        let saved = crate::file_identity::open_read_only(&self.path)
            .and_then(|file| identify(&file))
            .map_err(|_| "原发布账本目录已变化")?;
        if saved.device != self.directory.device
            || saved.inode != self.directory.inode
            || dunce::canonicalize(&self.path).ok().as_deref() != Some(self.path.as_path())
        {
            return Err("原发布账本目录已变化".into());
        }
        let actual = file_identity(&self.root, &self.lock).map_err(|_| "原账号锁已变化")?;
        if actual != self.identity {
            return Err("原账号锁已变化".into());
        }
        let recovery = self.lock.strip_suffix(".lock").ok_or("原账号锁名称不符")?;
        absent(&self.root, &format!("{recovery}.recovery"))
    }
}

impl AccountLease {
    pub(super) fn pause(&self, reason: &str) -> Result<(), String> {
        self.verify()?;
        let root = &self.held.root;
        let mut state = read(root, &self.file)?.unwrap_or_else(|| {
            json!({"version":1,"platform":self.platform,"accountId":self.account,
                "attempts":[],"acknowledgements":[]})
        });
        validate(&state, &self.platform, &self.account)?;
        let now = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .map_err(|_| "原账号暂停时间不可用")?;
        state["stop"] = json!({"scope":"account","reason":reason,"at":now});
        let saved = serde_json::to_vec(&state).map_err(|_| "原账号暂停记录无法编码")?;
        let temporary = format!(".pause-{}", uuid::Uuid::new_v4());
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut output = root
            .open_with(&temporary, &options)
            .map_err(|_| "原账号暂停记录无法建立")?;
        (|| {
            output
                .write_all(&saved)
                .and_then(|_| output.sync_all())
                .map_err(|_| "原账号暂停记录无法保存")?;
            let written = identify(
                &output
                    .try_clone()
                    .map_err(|_| "原账号暂停记录无法核对")?
                    .into_std(),
            )
            .map_err(|_| "原账号暂停记录无法核对")?;
            drop(output);
            self.verify()?;
            if file_identity(root, &temporary).ok() != Some(written) {
                return Err("原账号暂停临时记录已变化".into());
            }
            root.rename(&temporary, root, &self.file)
                .map_err(|_| "原账号暂停记录无法替换")?;
            #[cfg(unix)]
            root.try_clone()
                .and_then(|dir| dir.into_std_file().sync_all())
                .map_err(|_| "原账号暂停记录尚未确认同步")?;
            self.verify()
        })()
    }
}

fn current_user_home() -> Result<PathBuf, String> {
    #[cfg(unix)]
    let expected = {
        use std::{ffi::CStr, os::unix::ffi::OsStrExt, ptr};
        let mut record = std::mem::MaybeUninit::<libc::passwd>::uninit();
        let mut result = ptr::null_mut();
        let mut storage = vec![0u8; 64 * 1024];
        let status = unsafe {
            libc::getpwuid_r(
                libc::geteuid(),
                record.as_mut_ptr(),
                storage.as_mut_ptr().cast(),
                storage.len(),
                &mut result,
            )
        };
        if status != 0 || result.is_null() {
            return Err("无法核对系统用户目录，发布已停止".into());
        }
        let directory = unsafe { (*result).pw_dir };
        if directory.is_null() {
            return Err("系统用户目录不可用，发布已停止".into());
        }
        PathBuf::from(std::ffi::OsStr::from_bytes(
            unsafe { CStr::from_ptr(directory) }.to_bytes(),
        ))
    };
    #[cfg(windows)]
    let expected = {
        use std::{os::windows::ffi::OsStringExt, ptr};
        use windows_sys::Win32::{
            System::Com::CoTaskMemFree,
            UI::Shell::{FOLDERID_Profile, SHGetKnownFolderPath},
        };
        let mut directory = ptr::null_mut();
        let status =
            unsafe { SHGetKnownFolderPath(&FOLDERID_Profile, 0, ptr::null_mut(), &mut directory) };
        if directory.is_null() {
            return Err("无法核对系统用户目录，发布已停止".into());
        }
        if status < 0 {
            unsafe { CoTaskMemFree(directory.cast()) };
            return Err("无法核对系统用户目录，发布已停止".into());
        }
        let mut length = 0;
        while length < 32768 && unsafe { *directory.add(length) } != 0 {
            length += 1;
        }
        let value =
            unsafe { std::ffi::OsString::from_wide(std::slice::from_raw_parts(directory, length)) };
        unsafe { CoTaskMemFree(directory.cast()) };
        if length == 32768 {
            return Err("系统用户目录无效，发布已停止".into());
        }
        PathBuf::from(value)
    };
    let path = dunce::canonicalize(expected).map_err(|_| "系统用户目录无法读取，发布已停止")?;
    let inherited = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    if !path.is_dir()
        || inherited
            .is_some_and(|value| dunce::canonicalize(value).ok().as_deref() != Some(path.as_path()))
    {
        return Err("原发布账本的用户目录无法确认，发布已停止".into());
    }
    Ok(path)
}

impl Drop for LegacyLease {
    fn drop(&mut self) {
        if file_identity(&self.root, &self.lock).ok().as_ref() != Some(&self.identity) {
            return;
        }
        let name = format!(".release-{}", uuid::Uuid::new_v4());
        if move_noclobber(&self.root, &self.lock, &name, &self.identity).is_err() {
            return;
        }
        if file_identity(&self.root, &name).ok().as_ref() == Some(&self.identity) {
            let _ = self.root.remove_file(&name);
        } else if let Ok(actual) = file_identity(&self.root, &name) {
            let _ = move_noclobber(&self.root, &name, &self.lock, &actual);
        }
    }
}

fn ledger_root(home: &Path) -> io::Result<Dir> {
    if dunce::canonicalize(home)? != home {
        return Err(io::Error::other("发布账本根目录不可用"));
    }
    let mut dir = Dir::open_ambient_dir(home, ambient_authority())?;
    for part in [".local", "share", "content-workbench", "publishing"] {
        match dir.create_dir(part) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
            _ => (),
        }
        dir = dir.open_dir_nofollow(part)?;
    }
    Ok(dir)
}

fn absent(dir: &Dir, name: &str) -> Result<(), String> {
    match dir.symlink_metadata(name) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err("原发布账号正在恢复，请稍后核对".into()),
    }
}

fn file(dir: &Dir, name: &str) -> io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let opened = dir.open_with(name, &options)?.into_std();
    if !opened.metadata()?.is_file() || identify(&opened)?.links != 1 {
        return Err(io::Error::other("原发布账本文件归属无法核对"));
    }
    Ok(opened)
}

fn file_identity(dir: &Dir, name: &str) -> io::Result<Identity> {
    identify(&file(dir, name)?)
}

fn read(dir: &Dir, name: &str) -> Result<Option<Value>, String> {
    let opened = match file(dir, name) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("原发布账本不可读取，已停止提交".into()),
    };
    let before = opened.metadata().map_err(|_| "原发布账本不可读取")?;
    let time = before.modified().map_err(|_| "原发布账本不可读取")?;
    let mut input = BufReader::new((&opened).take(before.len().saturating_add(1)));
    let data = serde_json::from_reader(&mut input).map_err(|_| "原发布账本格式无效，已停止提交")?;
    let after = opened.metadata().map_err(|_| "原发布账本不可读取")?;
    if input.get_ref().limit() != 1
        || after.len() != before.len()
        || after.modified().ok() != Some(time)
    {
        return Err("原发布账本在读取时已变化".into());
    }
    Ok(Some(data))
}

#[cfg(target_os = "macos")]
fn move_noclobber(root: &Dir, old: &str, new: &str, _expected: &Identity) -> io::Result<()> {
    crate::file_identity::rename_relative_noclobber_to(root, root, old.as_ref(), new.as_ref())
}

#[cfg(windows)]
fn move_noclobber(root: &Dir, old: &str, new: &str, expected: &Identity) -> io::Result<()> {
    use cap_std::fs::OpenOptionsExt;
    let mut options = OpenOptions::new();
    options
        .read(true)
        .follow(FollowSymlinks::No)
        .access_mode(0x8000_0000 | 0x0001_0000);
    let handle = root.open_with(old, &options)?.into_std();
    if identify(&handle)? != *expected {
        return Err(io::Error::other("原发布账号锁已变化"));
    }
    crate::file_identity::rename_open_noclobber(&handle, root, new.as_ref())
}

fn validate<'a>(
    state: &'a Value,
    platform: &str,
    account: &str,
) -> Result<(&'a [Value], &'a [Value]), String> {
    if state["version"] != 1 || state["platform"] != platform || state["accountId"] != account {
        return Err("原发布账本与账号不符，已停止提交".into());
    }
    let attempts = state["attempts"]
        .as_array()
        .ok_or("原发布尝试记录无法读取")?;
    let acknowledgements = state["acknowledgements"]
        .as_array()
        .ok_or("原发布确认记录无法读取")?;
    if attempts.iter().any(|attempt| {
        attempt["id"].as_str().is_none_or(str::is_empty)
            || !attempt["contentKey"].as_str().is_some_and(|key| {
                key.len() == 64
                    && key
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
            })
            || !attempt["stateFile"]
                .as_str()
                .is_some_and(|path| Path::new(path).is_absolute())
            || !matches!(
                attempt["stage"].as_str(),
                Some("preparing" | "prepared" | "submitting" | "unknown" | "failed" | "published")
            )
    }) {
        return Err("原发布尝试记录格式无效，已停止提交".into());
    }
    Ok((attempts, acknowledgements))
}

fn account_paused(stop: &Value, attempts: &[Value]) -> bool {
    if stop.is_null() || stop["scope"] == "attempt" {
        return false;
    }
    let old_receipt = stop.get("scope").is_none()
        && stop["reason"] == LEGACY_RECEIPT
        && instant(&stop["at"]).is_some_and(|paused| {
            attempts.iter().any(|attempt| {
                attempt["stage"] == "unknown"
                    && instant(&attempt["updatedAt"]).is_some_and(|at| {
                        paused >= at && (paused - at).whole_milliseconds() <= 1000
                    })
            })
        });
    !old_receipt
}

fn allowed(state: &Value, platform: &str, account: &str) -> Result<(), String> {
    let (attempts, acknowledgements) = validate(state, platform, account)?;
    if account_paused(&state["stop"], attempts) {
        return Err("原发布账本标记该账号已暂停，请先核对账号状态".into());
    }
    let released: HashSet<_> = acknowledgements
        .iter()
        .flat_map(|row| row["attemptIds"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
        .collect();
    if attempts.iter().any(|row| {
        matches!(row["stage"].as_str(), Some("preparing" | "submitting"))
            && !row["id"].as_str().is_some_and(|id| released.contains(id))
    }) {
        return Err("原账本仍有准备中或提交中的任务，请先核对原任务".into());
    }
    Ok(())
}

fn instant(value: &Value) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(value.as_str()?, &Rfc3339).ok()
}

#[cfg(test)]
#[test]
fn bitbrowser_feedback_uses_shared_workspace_lock() {
    let fixture = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(fixture.path()).unwrap();
    let publishing = path.join(".publishing");
    std::fs::create_dir(&publishing).unwrap();
    let anchor = super::feishu::ProjectAnchor::fixture(&path);
    let lock = publishing.join("workspace.lock");
    std::fs::write(&lock, br#"{"pid":1}"#).unwrap();
    assert!(LegacyLease::for_workspace(&anchor).is_err());
    assert_eq!(std::fs::read(&lock).unwrap(), br#"{"pid":1}"#);
    std::fs::remove_file(&lock).unwrap();
    let held = LegacyLease::for_workspace(&anchor).unwrap();
    assert!(held.verify().is_ok());
    assert!(LegacyLease::for_workspace(&anchor).is_err());
    drop(held);
    assert!(!lock.exists());
}

#[cfg(test)]
#[test]
fn publishing_account_safety_keeps_old_pause_and_exclusive_account_lock() {
    let fixture = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(fixture.path()).unwrap();
    let account = "0123456789abcdef01234567";
    let lease = AccountLease::take(&home, "xiaohongshu", account).unwrap();
    assert!(AccountLease::take(&home, "xiaohongshu", account).is_err());
    assert!(lease.ensure_allowed().is_ok());
    let mut state = json!({"version":1,"platform":"xiaohongshu","accountId":account,
        "attempts":[],"acknowledgements":[],"stop":{"scope":"account","reason":"身份不符"}});
    lease
        .held
        .root
        .write(&lease.file, state.to_string())
        .unwrap();
    assert!(lease.ensure_allowed().is_err());
    assert!(lease.paused().unwrap());
    drop(lease);
    let fresh = AccountLease::take(&home, "xiaohongshu", account).unwrap();
    assert!(fresh.ensure_allowed().is_err());
    state["stop"] = json!({"scope":"attempt","reason":"旧未知回执"});
    fresh
        .held
        .root
        .write(&fresh.file, state.to_string())
        .unwrap();
    assert!(fresh.ensure_allowed().is_ok());
    assert!(!fresh.paused().unwrap());
    state["attempts"] = json!([{"id":"prior","stage":"submitting","contentKey":"a".repeat(64),"stateFile":home.join("prior.json")}]);
    fresh
        .held
        .root
        .write(&fresh.file, state.to_string())
        .unwrap();
    assert!(fresh.ensure_allowed().is_err());
    state["acknowledgements"] = json!([{"attemptIds":["prior"]}]);
    fresh
        .held
        .root
        .write(&fresh.file, state.to_string())
        .unwrap();
    assert!(fresh.ensure_allowed().is_ok());
    fresh.pause("安全验证").unwrap();
    let saved = read(&fresh.held.root, &fresh.file).unwrap().unwrap();
    assert_eq!(saved["attempts"], state["attempts"]);
    assert_eq!(saved["acknowledgements"], state["acknowledgements"]);
    assert_eq!(saved["stop"]["scope"], "account");
    assert!(fresh.ensure_allowed().is_err());
}
