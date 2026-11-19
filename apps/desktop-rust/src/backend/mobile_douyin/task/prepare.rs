use super::{
    approval,
    bridge::{Phone, Result},
    check_receipt_identity, child, directory_current, images, job, name, note_mut, note_run, read,
    verify_staged, Backend, Host, Project, Runner,
};
use cap_std::fs::Dir;
use serde::Serialize;
use serde_json::{json, ser::Formatter, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, ErrorKind, Write},
    os::fd::AsRawFd,
    time::Instant,
};

pub(super) fn run(
    backend: &Backend,
    project_id: &str,
    note_id: &str,
    run: &str,
    runner: &Runner,
    serial: &str,
) -> std::result::Result<String, String> {
    (|| -> Result<String> {
        let host = Host::open(&backend.engine.app_data)?;
        let project = Project::open(backend, &host, project_id)?;
        let mut project_state = host.project_state(&project)?;
        let note = note_mut(&mut project_state, note_id)?;
        if note_run(note)? != run || !note["cleanup"].is_null() {
            return Err("原笔记的手机任务归属已变化".into());
        }
        let states = child(&host.dir, "states")?.ok_or("原手机回执目录缺失")?;
        let path = host.path.join("states");
        directory_current(&path, &states)?;
        let _lock = approval::workflow_lock(&states)?;
        let receipt_name = format!("{run}.json");
        let launch_name = format!("{run}.launch.json");
        let pending = || pending_launch(&states, &launch_name, &receipt_name, serial);
        let mut launch = pending()?;
        let (mut config, mut receipt) = records(&host, note, run, serial)?;
        let active = || -> Result<()> { Ok(project.current(backend)?) };
        verify_staged(&host, note, run)?;
        active()?;
        let started = Instant::now();
        let started_at = job::stamp()?;
        let account = {
            let mut phone = Phone::open(runner, serial, &states, &path, run, &active)?;
            job::profile_account(&mut phone, &active)?
        };
        config["account"] = json!(account);
        receipt["account"] = json!(account);
        receipt["preflight"] = json!("native_control_and_account_verified");
        receipt["config_sha256"] = json!(config_digest(&config)?);
        receipt["timing"] = json!({"steps":[{"phase":"preflight", "started_at":started_at,
            "completed":true, "seconds":(started.elapsed().as_secs_f64()*1000.0).round()/1000.0}]});
        check_receipt_identity(&host, note, &receipt)?;
        active()?;
        let mut current = host.project_state(&project)?;
        if note_mut(&mut current, note_id)? != note || pending()? != launch {
            return Err("手机预检后本次任务归属已变化，保留原任务".into());
        }

        // The receipt is the handoff. A saved configuration or launch marker alone permits no transfer.
        host.save(
            &host.dir,
            &host.path,
            &format!("{run}.config.json"),
            &config,
        )?;
        host.save(&states, &path, &receipt_name, &receipt)?;
        if unsafe { libc::fsync(states.as_raw_fd()) } != 0 {
            return Err(io::Error::last_os_error().into());
        }
        launch["phase"] = json!("runner_entered");
        host.save(&states, &path, &launch_name, &launch)?;
        let bytes = serde_json::to_vec_pretty(&receipt)?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    })()
    .map_err(|error| error.to_string())
}

fn pending_launch(states: &Dir, launch: &str, receipt: &str, serial: &str) -> Result<Value> {
    match states.symlink_metadata(receipt) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Ok(_) => return Err("手机已有任务回执，请继续原任务".into()),
        Err(error) => return Err(error.into()),
    }
    let launch = read(states, launch, Value::Null)?;
    if launch["phase"] != "preflight" || launch["device_serial"] != serial {
        return Err("原预检设备或任务阶段已变化，保留手机现场".into());
    }
    Ok(launch)
}

fn records(host: &Host, note: &Value, run: &str, serial: &str) -> Result<(Value, Value)> {
    let required = |value: &Value| value.as_str().is_some_and(|value| !value.trim().is_empty());
    let requested = note["title"]
        .as_str()
        .filter(|title| !title.trim().is_empty())
        .ok_or("原手机任务标题缺失")?;
    let title = fit_title(requested)?;
    if !required(&note["coverText"]) || !required(&note["music"]["name"]) {
        return Err("原手机任务封面或音乐资料缺失".into());
    }
    let tags = note["tags"]
        .as_array()
        .filter(|tags| {
            tags.len() == 5
                && tags.iter().all(|tag| {
                    tag.as_str()
                        .is_some_and(|tag| !tag.trim_matches(['#', ' ']).is_empty())
                })
                && tags
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<HashSet<_>>()
                    .len()
                    == 5
        })
        .ok_or("原手机任务需要五个不重复的话题")?;
    let music = &note["music"];
    for field in ["artist", "version"] {
        if !music[field].is_null() && music[field] != "" && !required(&music[field]) {
            return Err("原手机任务音乐作者或版本无效".into());
        }
    }
    let fallback = note["musicFallback"]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or("shortest-any");
    if !matches!(fallback, "stop" | "shortest" | "shortest-any") {
        return Err("原手机任务的音乐替代方式无效".into());
    }
    let source = host.path.join("source").join(run);
    let list = images(note)?.iter().enumerate().map(|(index, item)| {
        let file = name(index, item)?;
        let ext = item["extension"].as_str().ok_or("原图片类型无效")?;
        let digest = item["sha256"].as_str().ok_or("原图片摘要缺失")?;
        Ok(json!({"name":format!("{index:03}{ext}"),"source":source.join(file),"sha256":digest}))
    }).collect::<Result<Vec<_>>>()?;
    let artist = music["artist"].as_str().filter(|value| !value.is_empty());
    let version = music["version"].as_str().filter(|value| !value.is_empty());
    let config = json!({"run_id":run,"serial":serial,"source":source,"title":requested,
        "tag":tags,"cover_text":note["coverText"],"music":music["name"],"music_artist":artist,
        "music_version":version,"music_fallback":fallback,"adb_port":5038});
    let title_body: String = title
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(ch))
        .collect();
    let receipt = json!({"run_id":run,"serial":serial,"source":source,"album":format!("ND_{run}"),
        "title":title,"title_requested":requested,"title_parts":[title_body],"tags":tags,
        "cover_text":note["coverText"],"music":music["name"],"music_artist":artist,"music_version":version,
        "music_fallback":fallback,"images":list,"status":"validated","adb_port":5038,
        "cleanup_keep":[],"cleanup_authorized":false});
    Ok((config, receipt))
}

fn fit_title(text: &str) -> Result<String> {
    let mut chars: Vec<_> = text.chars().collect();
    if chars
        .iter()
        .filter(|ch| !"，。！？、,.!?".contains(**ch))
        .count()
        > 20
    {
        return Err("手机标题去标点后仍超过 20 字".into());
    }
    for index in (0..chars.len()).rev() {
        if chars.len() <= 20 {
            break;
        }
        if "，。！？、,.!?".contains(chars[index]) {
            chars.remove(index);
        }
    }
    Ok(chars.into_iter().collect())
}

// Retain the JSON spacing and key order used by the earlier config fingerprint.
struct ConfigFormat;

impl Formatter for ConfigFormat {
    fn begin_array_value<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> io::Result<()> {
        if first {
            Ok(())
        } else {
            writer.write_all(b", ")
        }
    }
    fn begin_object_key<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> io::Result<()> {
        self.begin_array_value(writer, first)
    }
    fn begin_object_value<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        writer.write_all(b": ")
    }
}

fn config_digest(config: &Value) -> Result<String> {
    let sorted: BTreeMap<_, _> = config
        .as_object()
        .ok_or("原任务配置格式无效")?
        .iter()
        .collect();
    let mut bytes = Vec::new();
    sorted.serialize(&mut serde_json::Serializer::with_formatter(
        &mut bytes,
        ConfigFormat,
    ))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

#[cfg(test)]
#[test]
fn mobile_prepare_preserves_legacy_config_and_refuses_to_replace_a_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let host = Host::open(&root).unwrap();
    let states = super::ensure_dir(&host.dir, "states").unwrap();
    let run = "deadbeef";
    let launch = "deadbeef.launch.json";
    let receipt_name = "deadbeef.json";
    let path = host.path.join("states");
    let note = json!({"runId":run, "title":"这篇资料！适合小学第二学期五年级教师备课。",
        "tags":["甲","乙","丙","丁","戊"],"coverText":"封面","music":{"name":"测试"},
        "images":[{"extension":".png","sha256":"原图摘要"}]});
    let (_, receipt) = records(&host, &note, run, "device-one").unwrap();
    assert_eq!(receipt["title"], "这篇资料！适合小学第二学期五年级教师备课");
    assert_eq!(receipt["images"][0]["name"], "000.png");
    check_receipt_identity(&host, &note, &receipt).unwrap();
    assert_eq!(
        config_digest(&json!({"music":"测试","tag":["甲","乙"],"album":"a"})).unwrap(),
        "574f9a1fdadd90d999836a1191f025cbe2c88099e9caf0a41b283db3793b9058"
    );
    host.save(
        &states,
        &path,
        launch,
        &json!({"phase":"preflight","device_serial":"device-one"}),
    )
    .unwrap();
    assert!(pending_launch(&states, launch, receipt_name, "other-device").is_err());
    assert!(pending_launch(&states, launch, receipt_name, "device-one").is_ok());
    host.save(&states, &path, receipt_name, &receipt).unwrap();
    assert!(pending_launch(&states, launch, receipt_name, "device-one").is_err());
}
