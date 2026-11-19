use super::{is_thread_id, read_scoped_bytes, view, FILE, MAX_STATUS};
use crate::{file_identity::identify, workspace::write_record_checked_with_limit};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    error::Error,
    io::{self, ErrorKind, Read},
    path::Path,
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const BUNDLE: &str = "com.xili.contentworkbench";
const RECEIVER: &str = "workbench-receiver.json";
const READY: &str = "workbench-ready.json";
const MAX_SHARED_FILE: u64 = 64 * 1024 * 1024;

pub(super) fn receiver_status(
    mut info: Value,
    state: Option<&Value>,
    home: &Path,
    production: bool,
) -> Value {
    if !cfg!(target_os = "macos") || !production {
        return info;
    }
    info["canConfigure"] = true.into();
    info["inbox"] = json!(home.join("Downloads/微信聊天分析/工作台"));
    let Some(state) = state.filter(|state| state["enabled"] == true) else {
        return info;
    };
    let active = inbox(home)
        .and_then(|root| {
            let descriptor = read_scoped_bytes(&root, RECEIVER, 4096)?;
            matched(&root, state, descriptor.as_deref())
        })
        .unwrap_or(false);
    info["enabled"] = active.into();
    info["canScan"] = active.into();
    if !active {
        info["receiverError"] = "接收目录或分享凭据已变化，请重新开启接收。".into();
    }
    info
}

pub(in crate::backend) fn configure(
    app: &Path,
    home: &Path,
    production: bool,
    enabled: bool,
) -> Result<Value, Box<dyn Error>> {
    if !cfg!(target_os = "macos") || !production {
        return Err("当前运行配置不支持修改微信分享接收设置".into());
    }
    configure_local(app, home, enabled)
}

fn configure_local(app: &Path, home: &Path, enabled: bool) -> Result<Value, Box<dyn Error>> {
    let status_dir = trusted_directory(app)?;
    let previous = read_scoped_bytes(&status_dir, FILE, MAX_STATUS)?;
    let mut state: Value = match previous.as_deref() {
        Some(bytes) => serde_json::from_slice(bytes).map_err(|_| "微信接收记录格式有误")?,
        None => json!({"enabled":false,"activation":"","tasks":[]}),
    };
    view(&state)?;
    let status_id = directory_id(&status_dir)?;

    if enabled {
        let root = create_inbox(home)?;
        let before = read_scoped_bytes(&root, RECEIVER, 4096)?;
        let prior_activation = before
            .as_deref()
            .map(|descriptor| claim_descriptor(&root, &state, previous.is_some(), descriptor))
            .transpose()?;
        if matched(&root, &state, before.as_deref()).unwrap_or(false) {
            return Ok(receiver_status(view(&state)?, Some(&state), home, true));
        }
        state["activation"] = uuid::Uuid::new_v4().to_string().into();
        state["enabled"] = true.into();
        state["receiverDirectory"] = directory_tag(&root)?;
        state["previousReceiverActivation"] = json!(prior_activation);
        let next = save_receiver_state(app, &status_dir, status_id, previous.as_deref(), &state)?;
        save_descriptor(app, home, &root, before.as_deref(), &next, &state)
            .map_err(|_| "接收设置尚未同步到系统分享，请重新开启")?;
    } else {
        state["enabled"] = false.into();
        let next = save_receiver_state(app, &status_dir, status_id, previous.as_deref(), &state)?;
        match inbox(home) {
            Err(err) if err.kind() == ErrorKind::NotFound => (),
            Err(_) => return Err("接收已关闭，系统分享凭据暂未同步".into()),
            Ok(root) => {
                let result = (|| -> Result<(), Box<dyn Error>> {
                    let Some(before) = read_scoped_bytes(&root, RECEIVER, 4096)? else {
                        return Ok(());
                    };
                    claim_descriptor(&root, &state, previous.is_some(), &before)?;
                    save_descriptor(app, home, &root, Some(&before), &next, &state)?;
                    Ok(())
                })();
                if result.is_err() {
                    return Err("接收已关闭，系统分享凭据暂未同步".into());
                }
            }
        }
    }
    Ok(receiver_status(view(&state)?, Some(&state), home, true))
}

fn save_receiver_state(
    app: &Path,
    root: &Dir,
    id: (u64, u64),
    previous: Option<&[u8]>,
    state: &Value,
) -> Result<Vec<u8>, Box<dyn Error>> {
    let data = serde_json::to_vec(state)?;
    if data.len() as u64 > MAX_STATUS {
        return Err("微信接收记录超过容量限制".into());
    }
    write_record_checked_with_limit(root, FILE, &data, previous, MAX_STATUS, || {
        if directory_id(&trusted_directory(app)?)? != id {
            return Err(io::Error::other("微信接收资料目录已变化"));
        }
        Ok(())
    })?;
    Ok(data)
}

fn save_descriptor(
    app: &Path,
    home: &Path,
    root: &Dir,
    before: Option<&[u8]>,
    state_bytes: &[u8],
    state: &Value,
) -> Result<(), Box<dyn Error>> {
    let id = directory_id(root)?;
    let data = json!({"version":1,"enabled":state["enabled"],"activation":state["activation"],"bundleId":BUNDLE});
    write_record_checked_with_limit(
        root,
        RECEIVER,
        &serde_json::to_vec(&data)?,
        before,
        4096,
        || {
            if directory_id(&inbox(home)?)? != id
                || read_scoped_bytes(&trusted_directory(app)?, FILE, MAX_STATUS)?.as_deref()
                    != Some(state_bytes)
            {
                return Err(io::Error::other("微信接收目录或设置已变化"));
            }
            Ok(())
        },
    )?;
    Ok(())
}

fn owned_descriptor(bytes: &[u8]) -> io::Result<Value> {
    let descriptor: Value = serde_json::from_slice(bytes).map_err(io::Error::other)?;
    if descriptor["version"] != 1 || descriptor["bundleId"] != BUNDLE {
        return Err(io::Error::other("分享凭据属于其他接收入口"));
    }
    Ok(descriptor)
}

fn claim_descriptor(
    root: &Dir,
    state: &Value,
    has_settings: bool,
    bytes: &[u8],
) -> io::Result<String> {
    let receiver = owned_descriptor(bytes)?;
    check_saved_directory(root, state)?;
    let activation = receiver["activation"]
        .as_str()
        .ok_or_else(|| io::Error::other("分享凭据缺少授权批次"))?;
    let matches_current = state["activation"] == activation
        && (is_thread_id(activation) || (activation.is_empty() && receiver["enabled"] == false));
    let matches_previous = state["previousReceiverActivation"] == activation
        && state.get("receiverDirectory").is_some()
        && is_thread_id(activation);
    if !has_settings || (!matches_current && !matches_previous) {
        return Err(io::Error::other("分享凭据与本机已授权的接收批次不符"));
    }
    Ok(activation.into())
}

fn directory_tag(root: &Dir) -> io::Result<Value> {
    let (device, inode) = directory_id(root)?;
    Ok(json!([device.to_string(), inode.to_string()]))
}

fn check_saved_directory(root: &Dir, state: &Value) -> io::Result<()> {
    if let Some(known) = state.get("receiverDirectory") {
        if *known != directory_tag(root)? {
            return Err(io::Error::other("微信接收目录身份已变化"));
        }
    }
    Ok(())
}

fn matched(root: &Dir, state: &Value, descriptor: Option<&[u8]>) -> io::Result<bool> {
    let Some(activation) = state["activation"].as_str().filter(|id| is_thread_id(id)) else {
        return Ok(false);
    };
    let Some(bytes) = descriptor else {
        return Ok(false);
    };
    let receiver = owned_descriptor(bytes)?;
    check_saved_directory(root, state)?;
    Ok(state["enabled"] == true
        && receiver["enabled"] == true
        && receiver["activation"] == activation)
}

fn create_inbox(home: &Path) -> io::Result<Dir> {
    ["Downloads", "微信聊天分析", "工作台"]
        .into_iter()
        .try_fold(trusted_directory(home)?, |dir, leaf| {
            let result = {
                #[cfg(unix)]
                {
                    use cap_std::fs::{DirBuilder, DirBuilderExt};
                    dir.create_dir_with(leaf, DirBuilder::new().mode(0o700))
                }
                #[cfg(not(unix))]
                dir.create_dir(leaf)
            };
            if let Err(error) = result {
                if error.kind() != ErrorKind::AlreadyExists {
                    return Err(error);
                }
            }
            dir.open_dir_nofollow(leaf)
        })
}

pub(in crate::backend) fn scan(
    app: &Path,
    home: &Path,
    production: bool,
) -> Result<Value, Box<dyn Error>> {
    if !cfg!(target_os = "macos") || !production {
        return Err("此运行配置没有启用微信系统分享接收".into());
    }
    scan_existing(app, home)
}

fn scan_existing(app: &Path, home: &Path) -> Result<Value, Box<dyn Error>> {
    let status_dir = trusted_directory(app)?;
    let original =
        read_scoped_bytes(&status_dir, FILE, MAX_STATUS)?.ok_or("找不到已开启的微信接收设置")?;
    let mut state: Value = serde_json::from_slice(&original).map_err(|_| "微信接收记录格式有误")?;
    view(&state)?;
    let activation = state["activation"]
        .as_str()
        .filter(|activation| is_thread_id(activation))
        .filter(|_| state["enabled"] == true)
        .ok_or("找不到已开启的微信接收设置")?
        .to_owned();
    let root = inbox(home).map_err(|_| "微信接收目录不可读取或已变化")?;
    let descriptor = read_scoped_bytes(&root, RECEIVER, 4096)?.ok_or("缺少微信分享接收凭据")?;
    if !matched(&root, &state, Some(&descriptor))? {
        return Err("微信分享接收凭据与本机设置不符".into());
    }

    let tasks = state["tasks"]
        .as_array_mut()
        .ok_or("微信接收记录格式有误")?;
    let known: HashSet<_> = tasks
        .iter()
        .filter_map(|task| task["id"].as_str())
        .map(str::to_ascii_lowercase)
        .collect();
    let mut pending = Vec::new();
    for entry in root.entries()? {
        let entry = entry?;
        let Ok(id) = entry.file_name().into_string() else {
            continue;
        };
        if !is_thread_id(&id)
            || known.contains(&id.to_ascii_lowercase())
            || !entry.file_type()?.is_dir()
        {
            continue;
        }
        pending.push(id);
    }
    pending.sort_unstable();
    let mut new = Vec::new();
    let timestamp = OffsetDateTime::now_utc().format(&Rfc3339)?;
    let mut seen = known;
    for id in pending {
        if !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        let batch = root.open_dir_nofollow(&id)?;
        let Some(ready) = read_scoped_bytes(&batch, READY, 4096)? else {
            continue;
        };
        let ready_json: Value =
            serde_json::from_slice(&ready).map_err(|_| "微信分享交接凭据格式有误")?;
        if ready_json["version"] != 1 || ready_json["activation"] != activation {
            continue;
        }
        let mut receipt = json!({"id":id,"receivedAt":timestamp,"files":0});
        match verified_digest(&batch, &id) {
            Ok(digest) => {
                if directory_id(&root.open_dir_nofollow(&id)?)? != directory_id(&batch)?
                    || read_scoped_bytes(&batch, READY, 4096)?.as_deref() != Some(&ready)
                {
                    return Err("微信分享批次读取期间发生变化，请重新检查".into());
                }
                receipt["state"] = "received".into();
                receipt["files"] = 1.into();
                receipt["digest"] = format!("{:x}", Sha256::digest(digest.as_bytes())).into();
            }
            Err(()) => {
                receipt["state"] = "failed".into();
                receipt["error"] = "接收文件或清单校验失败".into();
            }
        }
        new.push(receipt);
    }
    if new.is_empty() {
        return Ok(receiver_status(view(&state)?, Some(&state), home, true));
    }
    tasks.splice(0..0, new.into_iter().rev());
    let data = serde_json::to_vec(&state)?;
    if data.len() as u64 > MAX_STATUS {
        return Err("微信接收记录超过容量限制".into());
    }
    let status_identity = directory_id(&status_dir)?;
    let inbox_identity = directory_id(&root)?;
    write_record_checked_with_limit(
        &status_dir,
        FILE,
        &data,
        Some(&original),
        MAX_STATUS,
        || {
            let current_inbox = inbox(home)?;
            if directory_id(&trusted_directory(app)?)? != status_identity
                || directory_id(&current_inbox)? != inbox_identity
                || read_scoped_bytes(&current_inbox, RECEIVER, 4096)?.as_deref()
                    != Some(&descriptor)
            {
                return Err(io::Error::other("微信接收目录或开启状态已变化"));
            }
            Ok(())
        },
    )
    .map_err(|_| "微信接收状态已变化，未保存本轮记录")?;
    Ok(receiver_status(view(&state)?, Some(&state), home, true))
}

fn trusted_directory(path: &Path) -> io::Result<Dir> {
    if dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return Err(io::Error::other("微信接收目录身份已变化"));
    }
    Dir::open_ambient_dir(path, ambient_authority())
}

fn inbox(home: &Path) -> io::Result<Dir> {
    ["Downloads", "微信聊天分析", "工作台"]
        .iter()
        .try_fold(trusted_directory(home)?, |dir, leaf| {
            dir.open_dir_nofollow(leaf)
        })
}

fn directory_id(root: &Dir) -> io::Result<(u64, u64)> {
    let identity = identify(&root.try_clone()?.into_std_file())?;
    Ok((identity.device, identity.inode))
}

fn verified_digest(batch: &Dir, id: &str) -> Result<String, ()> {
    let bytes = read_scoped_bytes(batch, "manifest.json", 64 * 1024)
        .map_err(|_| ())?
        .ok_or(())?;
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if manifest["version"] != 1 || manifest["id"] != id {
        return Err(());
    }
    let file = &manifest["files"]
        .as_array()
        .filter(|files| files.len() == 1)
        .ok_or(())?[0];
    let name = file["name"]
        .as_str()
        .filter(|name| matches!(*name, "input-001.zip" | "input-001.txt"))
        .ok_or(())?;
    let expected_size = file["bytes"]
        .as_u64()
        .filter(|size| (1..=MAX_SHARED_FILE).contains(size))
        .ok_or(())?;
    let expected_hash = file["sha256"]
        .as_str()
        .filter(|hash| {
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or(())?;
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let mut file = batch.open_with(name, &options).map_err(|_| ())?.into_std();
    let before = file.metadata().map_err(|_| ())?;
    let identity = identify(&file).map_err(|_| ())?;
    if !before.is_file() || before.len() != expected_size || identity.links != 1 {
        return Err(());
    }
    let mut digest = Sha256::new();
    let mut remaining = expected_size;
    let mut buf = [0u8; 64 * 1024];
    while remaining != 0 {
        let size = remaining.min(buf.len() as u64) as usize;
        file.read_exact(&mut buf[..size]).map_err(|_| ())?;
        digest.update(&buf[..size]);
        remaining -= size as u64;
    }
    let after = file.metadata().map_err(|_| ())?;
    let current = batch.open_with(name, &options).map_err(|_| ())?.into_std();
    if after.len() != expected_size
        || before.modified().map_err(|_| ())? != after.modified().map_err(|_| ())?
        || identify(&current).map_err(|_| ())? != identity
        || format!("{:x}", digest.finalize()) != expected_hash
        || read_scoped_bytes(batch, "manifest.json", 64 * 1024)
            .map_err(|_| ())?
            .as_deref()
            != Some(&bytes)
    {
        return Err(());
    }
    Ok(expected_hash.into())
}

#[test]
fn wechat_import_receiver_toggle_preserves_history_rotates_authorization_and_respects_descriptor_ownership(
) {
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(fixture.path()).unwrap();
    let app = base.join("profile");
    let home = base.join("home");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&home).unwrap();
    let record = json!({"id":"00000000-0000-4000-8000-000000000002","state":"replied","receivedAt":"2026-11-18T00:00:00Z","identity":"样本身份"});
    fs::write(
        app.join(FILE),
        json!({"enabled":false,"activation":"","tasks":[record]}).to_string(),
    )
    .unwrap();
    let read = |path: &Path| serde_json::from_slice::<Value>(&fs::read(path).unwrap()).unwrap();

    assert!(configure(&app, &home, false, true).is_err());
    let active = configure_local(&app, &home, true).unwrap();
    let descriptor = home.join("Downloads/微信聊天分析/工作台").join(RECEIVER);
    let first = read(&descriptor);
    assert_eq!(active["enabled"], cfg!(target_os = "macos"));
    assert_eq!(first["enabled"], true);
    assert!(first["activation"].as_str().is_some_and(is_thread_id));
    assert_eq!(first["activation"], read(&app.join(FILE))["activation"]);
    configure_local(&app, &home, true).unwrap();
    assert_eq!(read(&descriptor), first);

    let disabled = configure_local(&app, &home, false).unwrap();
    assert_eq!(disabled["enabled"], false);
    assert_eq!(read(&descriptor)["enabled"], false);
    assert_eq!(read(&app.join(FILE))["tasks"][0], record);
    assert!(scan_existing(&app, &home).is_err());
    configure_local(&app, &home, true).unwrap();
    assert_ne!(read(&descriptor)["activation"], first["activation"]);
    let foreign = json!({"version":1,"enabled":true,"bundleId":BUNDLE,
        "activation":"00000000-0000-4000-8000-000000000099"});
    fs::write(&descriptor, foreign.to_string()).unwrap();
    assert!(configure_local(&app, &home, true).is_err());
    assert!(configure_local(&app, &home, false).is_err());
    assert_eq!(read(&descriptor), foreign);
    assert_eq!(read(&app.join(FILE))["enabled"], false);
    assert_eq!(read(&app.join(FILE))["tasks"][0], record);
}

#[test]
fn wechat_import_scan_verifies_activation_and_digest_before_saving_the_legacy_receipt() {
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(fixture.path()).unwrap();
    let app = base.join("profile");
    let home = base.join("home");
    let root = home.join("Downloads/微信聊天分析/工作台");
    fs::create_dir(&app).unwrap();
    fs::create_dir_all(&root).unwrap();
    let activation = "00000000-0000-4000-8000-000000000001";
    let old = "00000000-0000-4000-8000-000000000002";
    let good = "00000000-0000-4000-8000-000000000003";
    let stale = "00000000-0000-4000-8000-000000000004";
    let bad = "00000000-0000-4000-8000-000000000005";
    let state = json!({"enabled":true,"activation":activation,
        "tasks":[{"id":old,"receivedAt":"2026-11-18T00:00:00Z","state":"replied","identity":"样本身份"}]});
    fs::write(app.join(FILE), state.to_string()).unwrap();
    fs::write(
        root.join(RECEIVER),
        json!({"version":1,"enabled":true,"activation":activation,"bundleId":BUNDLE}).to_string(),
    )
    .unwrap();
    let data = b"isolated chat fixture";
    let hash = format!("{:x}", Sha256::digest(data));
    for id in [good, stale, bad] {
        let batch = root.join(id);
        fs::create_dir(&batch).unwrap();
        fs::write(
            batch.join(READY),
            json!({"version":1,"activation":if id == stale {old}else{activation}}).to_string(),
        )
        .unwrap();
        fs::write(
            batch.join("manifest.json"),
            json!({"version":1,"id":id,
            "files":[{"name":"input-001.txt","bytes":data.len(),
            "sha256":if id == bad {"0".repeat(64)}else{hash.clone()}}]})
            .to_string(),
        )
        .unwrap();
        fs::write(batch.join("input-001.txt"), data).unwrap();
    }
    assert!(scan(&app, &home, false).is_err());
    let result = scan_existing(&app, &home).unwrap();
    let rows = result["tasks"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert!(rows
        .iter()
        .any(|row| row["id"] == good && row["state"] == "received" && row["files"] == 1));
    assert!(rows
        .iter()
        .any(|row| row["id"] == bad && row["state"] == "failed"));
    assert!(!rows.iter().any(|row| row["id"] == stale));
    let snapshot = fs::read(app.join(FILE)).unwrap();
    let saved: Value = serde_json::from_slice(&snapshot).unwrap();
    let stored = saved["tasks"].as_array().unwrap();
    assert_eq!(
        stored.iter().find(|row| row["id"] == old).unwrap(),
        &state["tasks"][0]
    );
    let digest = format!("{:x}", Sha256::digest(hash.as_bytes()));
    assert_eq!(
        stored.iter().find(|row| row["id"] == good).unwrap()["digest"],
        digest
    );
    assert_eq!(scan_existing(&app, &home).unwrap(), result);
    assert_eq!(fs::read(app.join(FILE)).unwrap(), snapshot);
    assert_eq!(
        fs::read(root.join(good).join("input-001.txt")).unwrap(),
        data
    );
}
