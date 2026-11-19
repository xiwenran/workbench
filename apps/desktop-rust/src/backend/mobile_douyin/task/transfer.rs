use super::{
    approval, check_receipt_identity, child, device, directory_current, image_at, images, name,
    note_mut, note_run, Backend, Host, Project, Runner,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{Seek, Write},
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};
use time::{macros::format_description, OffsetDateTime};
use uuid::Uuid;

pub(super) fn run(
    backend: &Backend,
    project_id: &str,
    note_id: &str,
    run: &str,
    runner: &Runner,
    serial: &str,
    expected: &str,
) -> Result<String, String> {
    let host = Host::open(&backend.engine.app_data)?;
    let project = Project::open(backend, &host, project_id)?;
    let mut projects = host.project_state(&project)?;
    let note = note_mut(&mut projects, note_id)?;
    if note_run(note)? != run || !note["cleanup"].is_null() {
        return Err("原笔记的手机任务归属已变化".into());
    }
    let states_path = host.path.join("states");
    let states = child(&host.dir, "states")?.ok_or("原手机回执目录缺失")?;
    directory_current(&states_path, &states)?;
    let _lock = approval::workflow_lock(&states)?;
    let filename = format!("{run}.json");
    let read = || super::super::read_limited(&states, &filename, super::super::LIMIT);
    let bytes = read()?;
    if format!("{:x}", Sha256::digest(&bytes)) != expected {
        return Err("手机任务在传图前已变化，请回查原任务".into());
    }
    let mut state: Value = serde_json::from_slice(&bytes).map_err(|_| "原手机回执格式无效")?;
    check_receipt_identity(&host, note, &state)?;
    if state["serial"] != serial || (!state["adb_port"].is_null() && state["adb_port"] != 5038) {
        return Err("原手机设备与传图预检不符".into());
    }
    if state["status"] != "validated" {
        return Ok(expected.into());
    }
    let album = format!("ND_{run}");
    if state["album"] != album || state["preflight"] != "native_control_and_account_verified" {
        return Err("本次手机相册或预检归属不符".into());
    }
    let source = host.path.join("source").join(run);
    let anchor = super::actual_dir(&source)?;
    let files = local_files(note, &state, &source)?;
    let clock = OffsetDateTime::now_utc();
    let started = Instant::now();
    let started_at = approval::local_time_at(clock)?
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]"
        ))
        .map_err(|_| "传图开始时间无效")?;
    let save = |state: &Value| {
        project.current(backend)?;
        host.save(&states, &states_path, &filename, state)
    };
    let base = match state.get("image_timestamp") {
        None => clock.unix_timestamp(),
        Some(value) => value
            .as_i64()
            .filter(|time| *time > 0)
            .ok_or("原相册排序时间无效")?,
    };
    let stamps = (0..files.len())
        .map(|index| {
            let at = OffsetDateTime::from_unix_timestamp(base - index as i64 * 2)
                .map_err(|_| "原相册排序时间无效")?;
            approval::local_time_at(at)?
                .format(format_description!(
                    "[year][month][day][hour][minute].[second]"
                ))
                .map_err(|_| "原相册排序时间无效".into())
        })
        .collect::<Result<Vec<_>, String>>()?;
    state["image_timestamp"] = json!(base);
    save(&state)?;
    device::usb_ready(runner, Some(serial), &backend.closing)?;
    let shell = |command: &str, input| {
        project.current(backend)?;
        let lock = format!("/data/local/tmp/workbench-douyin-{run}.lock");
        // The remote process holds this descriptor even if the local ADB process stops.
        let locked = format!("exec 9>>{lock} && flock -n 9 && {{ {command}; }}");
        device::command(
            runner,
            &["-s", serial, "shell", "-T", "-e", "none", &locked],
            input,
            &backend.closing,
        )
    };
    let snapshot = |file: &LocalFile| {
        let image = image_at(&source, &anchor, &file.path, true)?;
        if image.meta["sha256"] != file.sha256 {
            return Err("本次暂存原图已变化，停止传图".into());
        }
        let mut frozen = tempfile::tempfile_in(&host.path).map_err(|_| "原图传输缓冲无法创建")?;
        frozen
            .write_all(&image.bytes)
            .and_then(|_| frozen.rewind())
            .map_err(|_| "原图传输缓冲无法读取")?;
        Ok(frozen)
    };
    let staged = stage(
        &album, &files, &stamps, &mut state, &shell, &snapshot, &save,
    );
    let timing = state
        .as_object_mut()
        .ok_or("原手机回执格式无效")?
        .entry("timing")
        .or_insert_with(|| json!({}));
    let steps = timing
        .as_object_mut()
        .ok_or("手机传图耗时记录无效")?
        .entry("steps")
        .or_insert_with(|| json!([]));
    steps.as_array_mut().ok_or("手机传图耗时记录无效")?.push(json!({"phase":"transfer",
        "started_at":started_at,"completed":staged.is_ok(),"seconds":(started.elapsed().as_secs_f64()*1000.0).round()/1000.0}));
    if staged.is_ok() {
        state["status"] = json!("staged_verified");
    }
    save(&state)?;
    staged?;
    Ok(format!("{:x}", Sha256::digest(read()?)))
}

struct LocalFile {
    path: PathBuf,
    name: String,
    sha256: String,
}

fn local_files(
    note: &Value,
    state: &Value,
    root: &std::path::Path,
) -> Result<Vec<LocalFile>, String> {
    let mut tokens = BTreeSet::new();
    images(note)?
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let local = name(index, item)?;
            let extension = item["extension"].as_str().ok_or("本次暂存原图扩展名缺失")?;
            let target = format!("{index:03}{extension}");
            let task = &state["images"][index];
            if task["name"] != target || (!task["staged"].is_null() && !task["staged"].is_boolean())
            {
                return Err("本次手机相册文件清单与登记不符".into());
            }
            if let Some(token) = task.get("workbench_transfer_temp") {
                let token = token
                    .as_str()
                    .filter(|value| is_hex(value, 32))
                    .ok_or("原传图暂存编号无效")?;
                if task["staged"] == true || !tokens.insert(token) {
                    return Err("原传图暂存记录重复或与阶段不符".into());
                }
            }
            let sha256 = item["sha256"]
                .as_str()
                .filter(|digest| is_hex(digest, 64))
                .ok_or("本次暂存原图摘要无效")?
                .to_owned();
            Ok(LocalFile {
                path: root.join(local),
                name: target,
                sha256,
            })
        })
        .collect()
}

fn is_hex(value: &str, count: usize) -> bool {
    value.len() == count
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn remote_digest(
    shell: &impl Fn(&str, Option<File>) -> Result<String, String>,
    path: &str,
) -> Result<Option<String>, String> {
    let query = format!("if [ -L {path} ]; then exit 1; elif [ -f {path} ]; then sha256sum {path}; elif [ -e {path} ]; then exit 1; else printf '%s' WORKBENCH_ABSENT; fi");
    let result = shell(&query, None)?;
    if result.trim() == "WORKBENCH_ABSENT" {
        return Ok(None);
    }
    result
        .split_whitespace()
        .next()
        .filter(|value| is_hex(value, 64))
        .map(|value| Some(value.into()))
        .ok_or_else(|| "手机图片摘要未返回".into())
}

fn stage(
    album: &str,
    files: &[LocalFile],
    stamps: &[String],
    state: &mut Value,
    shell: &impl Fn(&str, Option<File>) -> Result<String, String>,
    snapshot: &impl Fn(&LocalFile) -> Result<File, String>,
    save: &impl Fn(&Value) -> Result<(), String>,
) -> Result<(), String> {
    let root = format!("/sdcard/Pictures/{album}");
    shell(&format!("test ! -L {root} && mkdir -p {root}"), None)?;
    for (index, (file, stamp)) in files.iter().zip(stamps).enumerate() {
        let target = format!("{root}/{}", file.name);
        let current = remote_digest(shell, &target)?;
        let present = current.as_deref() == Some(file.sha256.as_str());
        if state["images"][index]["staged"] == true {
            if !present {
                return Err("已传手机图片发生变化，请核对原任务".into());
            }
            continue;
        }
        let token = match state["images"][index].get("workbench_transfer_temp") {
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|id| is_hex(id, 32))
                    .ok_or("原传图暂存编号无效")?
                    .to_owned(),
            ),
            None => None,
        };
        let mut part = token.map(|token| format!("{root}/.workbench-{token}.part"));
        if !present {
            let received = match part.as_deref() {
                Some(path) => remote_digest(shell, path)?,
                None => None,
            };
            if current.is_some() && received.as_deref() != Some(file.sha256.as_str()) {
                return Err("本次相册有归属未确认的同名图片，已保留原文件".into());
            }
            let ready = received.as_deref() == Some(file.sha256.as_str());
            if part.is_none() || (received.is_some() && !ready) {
                let token = Uuid::new_v4().simple().to_string();
                let path = format!("{root}/.workbench-{token}.part");
                if remote_digest(shell, &path)?.is_some() {
                    return Err("手机传图暂存已存在".into());
                }
                state["images"][index]["workbench_transfer_temp"] = json!(token);
                save(state)?;
                part = Some(path);
            }
            let path = part.as_deref().ok_or("手机传图暂存记录缺失")?;
            if !ready {
                let frozen = snapshot(file)?;
                shell(
                    &format!("test ! -L {path} && (set -C; cat > {path})"),
                    Some(frozen),
                )?;
                if remote_digest(shell, path)?.as_deref() != Some(file.sha256.as_str()) {
                    return Err("手机暂存图片校验失败".into());
                }
            }
            let owner = format!("{path}.owner");
            shell(&write_album_file(path, &target, &owner, &file.sha256), None)?;
            if remote_digest(shell, &target)?.as_deref() != Some(file.sha256.as_str()) {
                return Err("手机相册副本校验失败".into());
            }
        }
        shell(
            &format!("test -f {target} && test ! -L {target} && touch -c -t {stamp} {target}"),
            None,
        )?;
        shell(
            &format!(
                "am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://{target}"
            ),
            None,
        )?;
        if let Some(path) = part {
            match remote_digest(shell, &path)? {
                Some(digest) if digest == file.sha256 => {
                    shell(&format!("rm -f {path}.owner {path}"), None)?;
                }
                Some(_) => return Err("本次传图暂存内容已变化，保留现场".into()),
                None => {}
            }
        }
        let item = state["images"][index]
            .as_object_mut()
            .ok_or("原手机图片记录无效")?;
        item.insert("staged".into(), json!(true));
        item.remove("workbench_transfer_temp");
        save(state)?;
    }
    let query = format!("content query --uri content://media/external/images/media --projection _display_name:datetaken --where \"bucket_display_name='{album}'\"");
    let mut rows = BTreeMap::new();
    for attempt in 0..4 {
        rows = album_rows(&shell(&query, None)?)?;
        if rows.len() >= files.len() || attempt == 3 {
            break;
        }
        thread::sleep(Duration::from_millis(500));
    }
    let ordered = files
        .iter()
        .map(|file| rows.get(&file.name).copied())
        .collect::<Option<Vec<_>>>();
    if rows.len() != files.len() || ordered.is_none() {
        return Err("手机相册索引与本次登记图片不符".into());
    }
    if !ordered.is_some_and(|order| order.windows(2).all(|pair| pair[0] > pair[1])) {
        return Err("手机相册页面排序与本次编号不符".into());
    }
    Ok(())
}

fn write_album_file(part: &str, target: &str, owner: &str, sha256: &str) -> String {
    // Reopen an incomplete final file only through the inode allocated by this
    // attempt and only while its bytes still match the prefix we supplied.
    format!(
        r#"
test -f {part} && test ! -L {part} && test ! -L {target} && test ! -L {owner} || exit 1
exec 7<{part} || exit 1
set -- $(sha256sum /proc/self/fd/7); [ "$1" = {sha256} ] || exit 1
if [ -f {owner} ]; then
  IFS= read -r owned < {owner} && test -f {target} || exit 1
  exec 8<>{target} || exit 1
  [ "$(stat -Lc '%d:%i' /proc/self/fd/8)" = "$owned" ] || exit 1
  size=$(stat -Lc '%s' /proc/self/fd/8) || exit 1
  [ "$size" -le "$(stat -Lc '%s' /proc/self/fd/7)" ] || exit 1
  expected=$(head -c "$size" /proc/self/fd/7 | sha256sum) || exit 1
  actual=$(sha256sum /proc/self/fd/8) || exit 1
  [ "${{expected%% *}}" = "${{actual%% *}}" ] || exit 1
else
  set -C
  exec 8>{target} || exit 1
  owned=$(stat -Lc '%d:%i' /proc/self/fd/8) || exit 1
  printf '%s\n' "$owned" > {owner} || exit 1
fi
cat <&7 >&8"#
    )
    .trim()
    .to_owned()
}

fn album_rows(output: &str) -> Result<BTreeMap<String, u64>, String> {
    let mut rows = BTreeMap::new();
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("Row:"))
    {
        let (name, stamp) = line
            .split_once("_display_name=")
            .and_then(|(_, values)| values.split_once(", datetaken="))
            .ok_or("手机相册索引格式无效")?;
        let stamp = stamp
            .trim()
            .parse::<u64>()
            .map_err(|_| "手机相册索引时间无效")?;
        if rows.insert(name.into(), stamp).is_some() {
            return Err("手机相册索引有重复页".into());
        }
    }
    Ok(rows)
}

#[cfg(test)]
#[test]
fn mobile_douyin_transfer_uses_the_registered_bytes_and_skips_finished_pages() {
    use std::{
        cell::{Cell, RefCell},
        io::Read,
    };

    let dir = tempfile::tempdir().unwrap();
    let data = b"example phone image";
    let sha = format!("{:x}", Sha256::digest(data));
    let files = [
        LocalFile {
            path: dir.path().join("0.png"),
            name: "000.png".into(),
            sha256: sha.clone(),
        },
        LocalFile {
            path: dir.path().join("1.png"),
            name: "001.png".into(),
            sha256: sha.clone(),
        },
    ];
    let stamps = ["202611190800.02".into(), "202611190800.00".into()];
    let remote = RefCell::new(BTreeMap::from([(
        "/sdcard/Pictures/ND_0123abcd/000.png".to_owned(),
        sha.clone(),
    )]));
    let transfers = Cell::new(0);
    let interrupted = Cell::new(true);
    let shell = |command: &str, input: Option<File>| -> Result<String, String> {
        if let Some(mut input) = input {
            let mut bytes = Vec::new();
            input.read_to_end(&mut bytes).unwrap();
            assert_eq!(bytes, data);
            let (_, path) = command.rsplit_once(" > ").unwrap();
            remote.borrow_mut().insert(
                path.trim_end_matches(')').into(),
                format!("{:x}", Sha256::digest(bytes)),
            );
            transfers.set(transfers.get() + 1);
        } else if let Some(part) = command
            .lines()
            .find_map(|line| line.strip_prefix("exec 7<"))
        {
            let part = part.split_whitespace().next().unwrap();
            let target = command
                .lines()
                .find_map(|line| line.trim().strip_prefix("exec 8<>"))
                .unwrap()
                .split_whitespace()
                .next()
                .unwrap();
            let mut state = remote.borrow_mut();
            let digest = state.get(part).unwrap().clone();
            if interrupted.replace(false) {
                state.insert(target.into(), "a".repeat(64));
                state.insert(format!("{part}.owner"), "fake-device:inode".into());
                return Err("connection dropped".into());
            }
            assert!(state.contains_key(&format!("{part}.owner")));
            assert!(command.contains("/proc/self/fd/8"));
            state.insert(target.into(), digest);
        } else if let Some((_, path)) = command.split_once("sha256sum ") {
            let (path, _) = path.split_once(';').unwrap();
            return Ok(remote
                .borrow()
                .get(path)
                .cloned()
                .unwrap_or_else(|| "WORKBENCH_ABSENT".into()));
        } else if let Some(paths) = command.strip_prefix("rm -f ") {
            for path in paths.split_whitespace() {
                remote.borrow_mut().remove(path);
            }
        } else if command.starts_with("content query ") {
            return Ok("Row: 0 _display_name=001.png, datetaken=1000\nRow: 1 _display_name=000.png, datetaken=3000".into());
        }
        Ok(String::new())
    };
    let snapshot = |_: &LocalFile| {
        let mut file = tempfile::tempfile_in(dir.path()).unwrap();
        file.write_all(data).unwrap();
        file.rewind().unwrap();
        Ok(file)
    };
    let mut state = json!({"images":[{"staged":true},{}]});
    assert!(stage(
        "ND_0123abcd",
        &files,
        &stamps,
        &mut state,
        &shell,
        &snapshot,
        &|_| Ok(())
    )
    .is_err());
    assert_ne!(state["images"][1]["staged"], true);
    for _ in 0..2 {
        stage(
            "ND_0123abcd",
            &files,
            &stamps,
            &mut state,
            &shell,
            &snapshot,
            &|_| Ok(()),
        )
        .unwrap();
    }
    assert_eq!(transfers.get(), 1);
    assert_eq!(state["images"][1]["staged"], true);
    remote.borrow_mut().insert(
        "/sdcard/Pictures/ND_0123abcd/001.png".into(),
        "f".repeat(64),
    );
    assert!(stage(
        "ND_0123abcd",
        &files,
        &stamps,
        &mut state,
        &shell,
        &snapshot,
        &|_| Ok(())
    )
    .is_err());
    assert_eq!(transfers.get(), 1);
}
