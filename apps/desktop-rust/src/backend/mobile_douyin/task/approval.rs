use super::{
    child, directory_current, note_mut, proof_from_receipt, read, verify_staged, Backend, Host,
    Project,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions, OpenOptionsExt};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs::File, os::fd::AsRawFd};
use time::{
    format_description::BorrowedFormatItem, macros::format_description, OffsetDateTime,
    PrimitiveDateTime, UtcOffset,
};

const OLD_TIME: &[BorrowedFormatItem<'static>] =
    format_description!("[year]-[month]-[day]T[hour]:[minute]:[second][optional [.[subsecond]]]");
const RECEIPT_TIME: &[BorrowedFormatItem<'static>] =
    format_description!("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]");

pub(super) fn approve(
    backend: &Backend,
    project_id: &str,
    note_id: &str,
    run: &str,
    screenshot: &str,
) -> Result<(), String> {
    let host = Host::open(&backend.engine.app_data)?;
    let project = Project::open(backend, &host, project_id)?;
    let mut project_state = host.project_state(&project)?;
    let note = note_mut(&mut project_state, note_id)?;
    if super::note_run(note)? != run || !note["cleanup"].is_null() {
        return Err("原笔记的手机任务已变化".into());
    }
    let path = host.path.join("states");
    let states = child(&host.dir, "states")?.ok_or("原手机验收记录缺失")?;
    directory_current(&path, &states)?;
    let _lock = workflow_lock(&states)?;
    let receipt_name = format!("{run}.json");
    let timing_name = format!("{run}.timing.json");
    let mut receipt = read(&states, &receipt_name, Value::Null)?;
    let (proof, _) = proof_from_receipt(&host, note, &receipt, false, true)?;
    if proof.meta["sha256"] != screenshot {
        return Err("本次验收截图已变化".into());
    }
    verify_staged(&host, note, run)?;
    let already_verified = receipt["status"] == "verified";
    let previous = read(&states, &timing_name, Value::Null)?;
    let now = if already_verified {
        None
    } else {
        Some(local_time()?)
    };
    let timing = record(&mut receipt, &previous, screenshot, now)?;
    project.current(backend)?;
    if !already_verified {
        host.save(&states, &path, &receipt_name, &receipt)?;
    }
    if let Some(timing) = timing {
        host.save(&states, &path, &timing_name, &timing)?;
    }
    Ok(())
}

pub(super) fn workflow_lock(states: &Dir) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NONBLOCK)
        .follow(FollowSymlinks::No);
    let file = states
        .open_with("workflow.lock", &options)
        .map_err(|_| "原手机任务锁无法打开")?
        .into_std();
    if !file.metadata().is_ok_and(|metadata| metadata.is_file())
        || !crate::file_identity::identify(&file).is_ok_and(|id| id.links == 1)
    {
        return Err("原手机任务锁不是有效的普通文件".into());
    }
    // Keep the same flock used by the compatible phone worker.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("已有手机操作在执行，请等待原任务结束".into());
    }
    Ok(file)
}

fn local_time() -> Result<PrimitiveDateTime, String> {
    local_time_at(OffsetDateTime::now_utc())
}

pub(super) fn local_time_at(now: OffsetDateTime) -> Result<PrimitiveDateTime, String> {
    let seconds = now.unix_timestamp();
    let mut civil = std::mem::MaybeUninit::<libc::tm>::uninit();
    // localtime_r writes only to this frame's storage and preserves the legacy local time format.
    if unsafe { libc::localtime_r(&seconds, civil.as_mut_ptr()) }.is_null() {
        return Err("手机验收时间无法读取".into());
    }
    let zone = unsafe { civil.assume_init() }.tm_gmtoff;
    let zone = i32::try_from(zone)
        .ok()
        .and_then(|value| UtcOffset::from_whole_seconds(value).ok())
        .ok_or("手机验收时区无法读取")?;
    let local = now.to_offset(zone);
    Ok(PrimitiveDateTime::new(local.date(), local.time()))
}

// An interrupted receipt/report write is repaired from the original approval timestamp.
fn record(
    receipt: &mut Value,
    previous: &Value,
    screenshot: &str,
    approved_at: Option<PrimitiveDateTime>,
) -> Result<Option<Value>, String> {
    if let Some(approved_at) = approved_at {
        let time = approved_at
            .format(RECEIPT_TIME)
            .map_err(|_| "手机验收时间无法写入")?;
        let history = receipt
            .as_object_mut()
            .ok_or("原验收回执无法读取")?
            .entry("history")
            .or_insert_with(|| json!([]));
        history
            .as_array_mut()
            .ok_or("原验收历史格式无效")?
            .push(json!({"status":"verified","time":time}));
        receipt["status"] = json!("verified");
        receipt["verification"]["cover"] = json!(true);
        receipt["verification"]["music_retained"] = json!(true);
        receipt["verification"]["visual_review"] =
            json!({"screenshot_sha256":screenshot,"time":time});
    }
    let execution = &receipt["timing"]["executions"];
    if execution.is_null() {
        return Ok(None);
    }
    let executions = execution.as_array().ok_or("原手机耗时记录格式无效")?;
    let Some(first) = executions.first() else {
        return Ok(None);
    };
    if approved_at.is_none()
        && previous["status"] == "verified"
        && previous["started_at"] == first["started_at"]
    {
        return Ok(None);
    }
    let ended_text = receipt["verification"]["visual_review"]["time"]
        .as_str()
        .ok_or("原视觉验收时间缺失")?;
    execution_report(receipt, ended_text, &receipt["status"])
}

pub(super) fn execution_report(
    receipt: &Value,
    ended_text: &str,
    status: &Value,
) -> Result<Option<Value>, String> {
    let execution = &receipt["timing"]["executions"];
    if execution.is_null() {
        return Ok(None);
    }
    let executions = execution.as_array().ok_or("原手机耗时记录格式无效")?;
    let Some(first) = executions.first() else {
        return Ok(None);
    };
    let began_text = first["started_at"]
        .as_str()
        .ok_or("原手机任务开始时间缺失")?;
    let began =
        PrimitiveDateTime::parse(began_text, OLD_TIME).map_err(|_| "原手机任务开始时间无效")?;
    let ended =
        PrimitiveDateTime::parse(ended_text, OLD_TIME).map_err(|_| "原手机任务结束时间无效")?;
    let elapsed = (ended - began).as_seconds_f64();
    let seconds = |value: &Value| {
        value
            .as_f64()
            .filter(|s| s.is_finite() && *s >= 0.0)
            .ok_or("原手机耗时记录的秒数无效")
    };
    let ms = |s: f64| (s * 1_000.0).round_ties_even() / 1_000.0;
    let mut phases = BTreeMap::new();
    if let Some(steps) = receipt["timing"]["steps"].as_array() {
        for step in steps {
            let name = step["phase"].as_str().ok_or("原手机任务的耗时阶段缺失")?;
            let total = phases.entry(name).or_insert(0.0);
            *total = ms(*total + seconds(&step["seconds"])?);
        }
    }
    let mut active = 0.0;
    let mut failed = 0usize;
    let mut code_changed = false;
    for run in executions {
        active += seconds(&run["seconds"])?;
        failed += usize::from(run["failed"].as_bool().ok_or("原手机任务的耗时结果缺失")?);
        code_changed |= run["code_sha256"] != first["code_sha256"];
    }
    let outside = ms((elapsed - active).max(0.0));
    let other = ms((active - phases.values().sum::<f64>()).max(0.0));
    Ok(Some(
        json!({"status":status,"started_at":began_text,"ended_at":ended_text,
        "total_seconds":ms(elapsed),"execution_seconds":ms(active),"outside_execution_seconds":outside,
        "phase_seconds":phases,"connection_and_navigation_seconds":other,"failed_executions":failed,
        "code_changed":code_changed,"uninterrupted":status=="verified" && executions.len()==1 && failed==0,"executions":executions}),
    ))
}

#[cfg(test)]
#[test]
fn mobile_douyin_approval_repairs_timing_without_adding_an_execution_or_duplicate_approval() {
    let start = "2026-11-19T08:00:00";
    let finish = "2026-11-19T08:00:15.125000";
    let mut original = json!({"status":"content_verified","history":[{"status":"content_verified","time":start}],
        "verification":{"title":true,"editor_sha256":"screenshot"},
        "timing":{"steps":[{"phase":"select","seconds":3.125}],
            "executions":[{"action":"resume","started_at":start,"seconds":8.0,"failed":false,"code_sha256":"original"}]}});
    let stamp = PrimitiveDateTime::parse(finish, OLD_TIME).unwrap();
    let timing = record(&mut original, &Value::Null, "screenshot", Some(stamp))
        .unwrap()
        .unwrap();
    assert_eq!(
        original["verification"]["visual_review"],
        json!({"screenshot_sha256":"screenshot","time":finish})
    );
    assert_eq!(original["history"].as_array().unwrap().len(), 2);
    assert_eq!(timing["outside_execution_seconds"], 7.125);
    assert_eq!(timing["connection_and_navigation_seconds"], 4.875);
    assert_eq!(timing["uninterrupted"], true);
    let saved = original.clone();
    let repaired = record(
        &mut original,
        &json!({"status":"content_verified"}),
        "screenshot",
        None,
    )
    .unwrap();
    assert_eq!(repaired, Some(timing.clone()));
    assert_eq!(original, saved);
    assert_eq!(
        record(&mut original, &timing, "screenshot", None).unwrap(),
        None
    );
}

#[cfg(test)]
#[test]
#[ignore = "requires the pinned bundled Codex runtime"]
fn mobile_douyin_approval_accepts_the_original_screenshot_without_a_phone_worker() {
    use crate::{
        backend::{Engine, Server},
        codex::Runtime,
        profile::safe_subdir,
    };
    use std::{
        fs,
        path::PathBuf,
        sync::Mutex,
        thread,
        time::{Duration, Instant},
    };

    let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let app_data = safe_subdir(&root, "appData").unwrap();
    let renderer = safe_subdir(&root, "renderer").unwrap();
    fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
    fs::write(renderer.join("workbench.wasm"), []).unwrap();
    let server = Server::start(
        renderer,
        Engine {
            codex_home: safe_subdir(&app_data, "codex").unwrap(),
            home: safe_subdir(&root, "home").unwrap(),
            app_data,
            runtime: Runtime::load(&resources).unwrap(),
            connection: Mutex::new(None),
        },
    )
    .unwrap();
    let backend = &server.backend;
    assert!(!backend
        .engine
        .runtime
        .resources()
        .join("mobile-douyin/scripts/worker.py")
        .exists());
    let boot = backend.workspace.bootstrap().unwrap();
    let host = Host::open(&backend.engine.app_data).unwrap();
    let project_id = boot["businessWorkspaces"]["mobile"]["id"].as_str().unwrap();
    let project = Project::open(backend, &host, project_id).unwrap();
    let note_id = uuid::Uuid::new_v4().to_string();
    let run = "1abc234d";
    let image = root.join("0.png");
    let states = super::ensure_dir(&host.dir, "states").unwrap();
    super::ensure_dir(&states, &format!("{run}.evidence")).unwrap();
    let shot = host.path.join(format!("states/{run}.evidence/review.png"));
    let picture = image::DynamicImage::new_rgb8(2, 2);
    picture.save(&image).unwrap();
    picture.save(&shot).unwrap();
    let tags = ["一", "二", "三", "四", "五"];
    let note = json!({"id":note_id,"runId":run,"title":"短标题","tags":tags,
        "coverText":"封面","music":{"name":"音乐"},"images":[super::image(&image,false).unwrap().meta]});
    super::stage(&host, &note, run, || Ok(())).unwrap();
    host.save(
        &host.projects,
        &host.path.join("projects"),
        &project.name,
        &json!({"notes":[note]}),
    )
    .unwrap();
    let hash = super::image(&shot, false).unwrap().meta["sha256"].clone();
    let mut receipt = json!({"status":"content_verified","run_id":"deadbeef","source":host.path.join(format!("source/{run}")),
        "title_requested":"短标题","tags":tags,"cover_text":"封面","music":"音乐",
        "images":[{"source":host.path.join(format!("source/{run}/0.png")),"sha256":note["images"][0]["sha256"]}],
        "verification":{"image_count":1,"title":true,"tags":true,"published":false,"editor_screenshot":shot,"editor_sha256":hash}});
    let save = |receipt: &Value| {
        host.save(
            &states,
            &host.path.join("states"),
            &format!("{run}.json"),
            receipt,
        )
        .unwrap()
    };
    save(&receipt);
    assert!(approve(backend, project_id, &note_id, run, hash.as_str().unwrap()).is_err());
    receipt["run_id"] = json!(run);
    save(&receipt);
    let lock = workflow_lock(&states).unwrap();
    assert!(approve(backend, project_id, &note_id, run, hash.as_str().unwrap()).is_err());
    drop(lock);
    let submit = |hash: &Value| {
        let body = json!({"projectId":project_id,"noteId":note_id,"visualConfirmed":true,"screenshotSha256":hash});
        super::execute(
            backend.clone(),
            &host,
            super::Command::Approve,
            &serde_json::to_vec(&body).unwrap(),
        )
    };
    assert!(submit(&json!("wrong")).is_err());
    assert_eq!(submit(&hash).unwrap()["status"], "running");
    let deadline = Instant::now() + Duration::from_secs(3);
    while backend.mobile_run.lock().unwrap().is_some() {
        assert!(Instant::now() < deadline, "native approval did not finish");
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        host.project_state(&project).unwrap()["notes"][0]["status"],
        "verified"
    );
    let receipt = super::receipt(&host, run).unwrap();
    assert_eq!(receipt["status"], "verified");
    assert_eq!(
        receipt["verification"]["visual_review"]["screenshot_sha256"],
        hash
    );
    assert!(image.exists());
}
