use super::{
    actual_dir, child, directory_current, ensure_dir, image, image_at, json_response, read,
    response, run_id, text, Backend, Body, Host, Project, PREFIX,
};
use crate::backend::products::write_new;
use hyper::{header, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
};
use uuid::Uuid;

#[cfg(target_os = "macos")]
mod approval;
#[cfg(target_os = "macos")]
mod bridge;
#[cfg(target_os = "macos")]
mod device;
#[cfg(target_os = "macos")]
mod job;
#[cfg(target_os = "macos")]
mod transfer;

#[derive(Clone, Copy)]
pub(in crate::backend) enum Command {
    Start,
    Resume,
    Approve,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    project_id: String,
    note_id: String,
    title: Option<String>,
    tags: Option<Vec<String>>,
    cover_text: Option<String>,
    visual_confirmed: Option<bool>,
    screenshot_sha256: Option<String>,
    trash_originals: Option<bool>,
    music: Option<Value>,
}

pub(super) fn execute(
    backend: Arc<Backend>,
    host: &Host,
    command: Command,
    body: &[u8],
) -> Result<Value, String> {
    let input: Input = serde_json::from_slice(body).map_err(|_| "抖音任务请求无效")?;
    if Uuid::parse_str(&input.note_id).is_err() {
        return Err("原抖音笔记编号无效".into());
    }
    let _write = backend
        .mobile_notes
        .lock()
        .map_err(|_| "手机任务记录当前不可写")?;
    let mut active = backend
        .mobile_run
        .lock()
        .map_err(|_| "手机执行状态不可读")?;
    if active.is_some() {
        return Err("已有手机任务在执行".into());
    }
    let project = Project::open(&backend, host, &input.project_id)?;
    let mut state = host.project_state(&project)?;
    let note = note_mut(&mut state, &input.note_id)?;
    if !note["cleanup"].is_null() || note["status"] == "completed" {
        return Err("本次笔记已有清理记录，请回查原状态".into());
    }
    if matches!(command, Command::Start) && note["runId"].is_string() {
        return Ok(note.clone());
    }
    let trash = matches!(command, Command::Approve) && input.trash_originals == Some(true);
    if !matches!(command, Command::Approve) && input.trash_originals.is_some() {
        return Err("仅在封面和音乐验收时可确认移动原图".into());
    }
    let verified = matches!(command, Command::Approve)
        && receipt(host, note_run(note)?)?["status"] == "verified";
    let runner = if matches!(command, Command::Approve) {
        None
    } else {
        Some(Runner::discover(
            backend.engine.runtime.resources(),
            &host.path,
        )?)
    };
    let (run, payload) = match command {
        Command::Start => {
            let title = text(&json!(input.title), "标题", 100)?;
            if title
                .chars()
                .filter(|ch| !"，。！？、,.!?".contains(*ch))
                .count()
                > 20
            {
                return Err("标题去标点后仍超过 20 字".into());
            }
            let tags = input
                .tags
                .filter(|tags| {
                    tags.len() == 5
                        && tags.iter().collect::<HashSet<_>>().len() == 5
                        && tags.iter().all(|tag| {
                            !tag.is_empty()
                                && tag.len() <= 400
                                && !tag
                                    .chars()
                                    .any(|ch| ch == '#' || ch.is_whitespace() || ch.is_control())
                        })
                })
                .ok_or("请填写五个不重复、不含井号和空格的话题")?;
            let cover = text(&json!(input.cover_text), "封面课题", 100)?;
            let music = if let Some(data) = &input.music {
                music_input(data)?
            } else {
                let prefs = host.preferences()?;
                prefs["music"]
                    .as_array()
                    .and_then(|rows| {
                        rows.iter()
                            .find(|row| row["id"] == prefs["selectedMusicId"])
                    })
                    .cloned()
                    .ok_or("未找到当前默认音乐")?
            };
            let fallback = if input.music.is_some()
                && (music["artist"].is_string() || music["version"].is_string())
            {
                "stop"
            } else {
                "shortest-any"
            };
            let run = Uuid::new_v4().simple().to_string()[..8].to_owned();
            stage(host, note, &run, || project.current(&backend))?;
            register_preflight(host, &run)?;
            note["runId"] = json!(run);
            note["name"] = json!(cover);
            note["title"] = json!(title);
            note["tags"] = json!(tags);
            note["coverText"] = json!(cover);
            note["music"] = music;
            note["musicFallback"] = json!(fallback);
            (run.clone(), device_payload(host, note, &run)?)
        }
        Command::Resume => {
            let run = note_run(note)?.to_owned();
            let prior = receipt(host, &run)?;
            if matches!(
                prior["status"].as_str(),
                Some("content_verified" | "verified")
            ) {
                let mut known = note.clone();
                known["status"] = prior["status"].clone();
                return Ok(known);
            }
            verify_staged(host, note, &run)?;
            (run.clone(), device_payload(host, note, &run)?)
        }
        Command::Approve => {
            let run = note_run(note)?.to_owned();
            if verified
                && !trash
                && input.visual_confirmed.is_none()
                && input.screenshot_sha256.is_none()
            {
                let mut known = note.clone();
                known["status"] = json!("verified");
                return Ok(known);
            }
            let (proof, _) = review_proof(host, note, false, verified)?;
            let hash = proof.meta["sha256"].as_str().ok_or("原验收截图摘要无效")?;
            if input.visual_confirmed != Some(true)
                || input.screenshot_sha256.as_deref() != Some(hash)
            {
                return Err("请查看并确认本次封面及音乐截图".into());
            }
            verify_staged(host, note, &run)?;
            (run.clone(), json!({"run_id":run,"screenshot_sha256":hash}))
        }
    };
    note["status"] = json!("running");
    note.as_object_mut()
        .ok_or("原笔记记录格式无效")?
        .remove("error");
    let view = note.clone();
    project.current(&backend)?;
    host.save(
        &host.projects,
        &host.path.join("projects"),
        &project.name,
        &state,
    )?;
    *active = Some(run.clone());
    let owner = Arc::clone(&backend);
    let original = project.id;
    let note_id = input.note_id;
    let active_run = run.clone();
    let approval_hash = payload["screenshot_sha256"].as_str().map(str::to_owned);
    if std::thread::Builder::new()
        .name("mobile-douyin-worker".into())
        .spawn(move || {
            let result = match runner {
                #[cfg(target_os = "macos")]
                Some(runner) => runner.run(&owner, &original, &note_id, &run, payload),
                #[cfg(target_os = "macos")]
                None => approval_hash
                    .as_deref()
                    .ok_or_else(|| "原验收截图摘要缺失".into())
                    .and_then(|hash| approval::approve(&owner, &original, &note_id, &run, hash)),
                #[cfg(not(target_os = "macos"))]
                _ => Err("此平台不支持抖音草稿任务".into()),
            };
            if let Err(error) = save_outcome(
                &owner,
                &original,
                &note_id,
                &run,
                result,
                approval_hash.as_deref().map(|hash| (hash, trash)),
            ) {
                eprintln!("手机任务结果记录待核对：{error}");
            }
            if let Ok(mut active) = owner.mobile_run.lock() {
                if active.as_deref() == Some(run.as_str()) {
                    *active = None;
                }
            }
        })
        .is_err()
    {
        if active.as_deref() == Some(active_run.as_str()) {
            *active = None;
        }
        return Err("手机任务进程未启动，请保留原任务记录".into());
    }
    Ok(view)
}

fn save_outcome(
    backend: &Backend,
    project: &str,
    id: &str,
    run: &str,
    result: Result<(), String>,
    approved: Option<(&str, bool)>,
) -> Result<(), String> {
    let _write = backend
        .mobile_notes
        .lock()
        .map_err(|_| "手机任务结果暂不可写")?;
    let host = Host::open(&backend.engine.app_data)?;
    let project = Project::open(backend, &host, project)?;
    let mut state = host.project_state(&project)?;
    let note = note_mut(&mut state, id)?;
    if note["runId"] != run {
        return Err("手机任务原笔记归属已变化".into());
    }
    let result = result.and_then(|_| {
        let actual = receipt(&host, run)?;
        let phase = actual["status"].as_str().ok_or("手机未返回任务状态")?;
        if approved.is_some()
            && (phase != "verified"
                || actual["verification"]["cover"] != true
                || actual["verification"]["music_retained"] != true)
        {
            return Err("手机封面或音乐验收仍待核对".into());
        }
        if approved.is_some_and(|(hash, _)| {
            actual["verification"]["visual_review"]["screenshot_sha256"] != hash
                || actual["verification"]["editor_sha256"] != hash
        }) {
            return Err("手机验收回执与本次确认的截图不符".into());
        }
        Ok(phase.to_owned())
    });
    #[cfg(target_os = "macos")]
    let verified = result.as_ref().is_ok_and(|phase| phase == "verified");
    match result {
        Ok(phase) => {
            note["status"] = json!(phase);
            note.as_object_mut()
                .ok_or("原笔记记录格式无效")?
                .remove("error");
        }
        Err(reason) => {
            note["status"] = json!("failed");
            note["error"] = json!(reason);
        }
    }
    project.current(backend)?;
    host.save(
        &host.projects,
        &host.path.join("projects"),
        &project.name,
        &state,
    )?;
    #[cfg(target_os = "macos")]
    if let Some((hash, true)) = approved.filter(|_| verified) {
        return super::cleanup::verified(backend, &host, &project, &mut state, id, hash);
    }
    Ok(())
}

pub(super) fn note_mut<'a>(state: &'a mut Value, id: &str) -> Result<&'a mut Value, String> {
    state["notes"]
        .as_array_mut()
        .and_then(|notes| notes.iter_mut().find(|note| note["id"] == id))
        .ok_or_else(|| "本次笔记不存在".into())
}
pub(super) fn note_run(note: &Value) -> Result<&str, String> {
    note["runId"]
        .as_str()
        .filter(|id| run_id(id))
        .ok_or_else(|| "原手机任务编号缺失或无效".into())
}
fn receipt(host: &Host, run: &str) -> Result<Value, String> {
    if !run_id(run) {
        return Err("原手机任务编号无效".into());
    }
    let Some(states) = child(&host.dir, "states")? else {
        return Ok(Value::Null);
    };
    directory_current(&host.path.join("states"), &states)?;
    read(&states, &format!("{run}.json"), Value::Null)
}

fn register_preflight(host: &Host, run: &str) -> Result<(), String> {
    if !run_id(run) {
        return Err("原手机任务编号无效".into());
    }
    let states = ensure_dir(&host.dir, "states")?;
    directory_current(&host.path.join("states"), &states)?;
    let marker = format!("{run}.launch.json");
    write_new(&states, &marker, b"{\"phase\":\"preflight\"}")
        .map_err(|_| "原手机任务的准备记录无法保存".into())
}

pub(super) fn images(note: &Value) -> Result<&[Value], String> {
    note["images"]
        .as_array()
        .filter(|rows| !rows.is_empty() && rows.len() <= super::MAX_IMAGES)
        .map(Vec::as_slice)
        .ok_or_else(|| "原笔记图片清单无效".into())
}
fn name(index: usize, item: &Value) -> Result<String, String> {
    let suffix = item["extension"]
        .as_str()
        .filter(|ext| matches!(*ext, ".png" | ".jpg" | ".jpeg"))
        .ok_or("原图片类型无效")?;
    Ok(format!("{index}{suffix}"))
}
fn stage(
    host: &Host,
    note: &Value,
    run: &str,
    guard: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let images = images(note)?;
    guard()?;
    let source = ensure_dir(&host.dir, "source")?;
    source
        .create_dir(run)
        .map_err(|_| "本次手机暂存目录无法创建")?;
    let dir = child(&source, run)?.ok_or("手机暂存目录已变化")?;
    let path = host.path.join("source").join(run);
    let result = (|| {
        for (index, item) in images.iter().enumerate() {
            guard()?;
            directory_current(&path, &dir)?;
            let original = PathBuf::from(item["path"].as_str().ok_or("原图片路径缺失")?);
            let image = image(&original, true)?;
            if image.meta["sha256"] != item["sha256"]
                || image.meta["extension"] != item["extension"]
            {
                return Err("原图在准备手机资料时已变化".into());
            }
            write_new(&dir, &name(index, item)?, &image.bytes)?;
        }
        directory_current(&path, &dir)?;
        guard()
    })();
    if result.is_err() && directory_current(&path, &dir).is_ok() {
        let _ = dir.remove_open_dir_all();
    }
    result
}
fn verify_staged(host: &Host, note: &Value, run: &str) -> Result<(), String> {
    let path = host.path.join("source").join(run);
    let dir = actual_dir(&path)?;
    for (index, item) in images(note)?.iter().enumerate() {
        let image = image_at(&path, &dir, &path.join(name(index, item)?), false)?;
        if image.meta["sha256"] != item["sha256"] {
            return Err("原手机任务的暂存图片已变化".into());
        }
    }
    Ok(())
}
fn music_input(data: &Value) -> Result<Value, String> {
    let mut music = json!({"name":text(&data["name"],"歌名",100)?});
    for field in ["artist", "version"] {
        if !data[field].is_null() && data[field] != "" {
            music[field] = json!(text(&data[field], "音乐版本资料", 100)?);
        }
    }
    Ok(music)
}
fn device_payload(host: &Host, note: &Value, run: &str) -> Result<Value, String> {
    if !note["title"].is_string()
        || !note["tags"].is_array()
        || !note["coverText"].is_string()
        || !note["music"]["name"].is_string()
    {
        return Err("原手机任务资料记录不完整".into());
    }
    Ok(
        json!({"run_id":run,"source":host.path.join("source").join(run),"title":note["title"],
        "tags":note["tags"],"cover_text":note["coverText"],"music":note["music"],"music_fallback":note["musicFallback"]}),
    )
}

pub(super) fn review_proof(
    host: &Host,
    note: &Value,
    keep: bool,
    accept_verified: bool,
) -> Result<(super::Image, Value), String> {
    let run = note_run(note)?;
    let state = receipt(host, run)?;
    proof_from_receipt(host, note, &state, keep, accept_verified)
}

fn check_receipt_identity(host: &Host, note: &Value, state: &Value) -> Result<(), String> {
    let images = images(note)?;
    let run = note_run(note)?;
    let source = host.path.join("source").join(run);
    let original_title = state["title_requested"]
        .as_str()
        .or_else(|| state["title"].as_str());
    if state["run_id"] != run
        || state["source"].as_str().map(Path::new) != Some(source.as_path())
        || !note["title"]
            .as_str()
            .is_some_and(|title| Some(title) == original_title)
        || !note["tags"].as_array().is_some_and(|tags| tags.len() == 5)
        || state["tags"] != note["tags"]
        || !note["coverText"].is_string()
        || state["cover_text"] != note["coverText"]
        || !note["music"]["name"].is_string()
        || state["music"] != note["music"]["name"]
        || state["images"].as_array().is_none_or(|saved| {
            saved.len() != images.len()
                || saved
                    .iter()
                    .zip(images)
                    .enumerate()
                    .any(|(index, (old, new))| {
                        old["sha256"] != new["sha256"]
                            || !name(index, new).is_ok_and(|name| {
                                old["source"].as_str().map(Path::new)
                                    == Some(source.join(name).as_path())
                            })
                    })
        })
    {
        return Err("手机回执与本次笔记的原任务资料不符".into());
    }
    Ok(())
}

fn proof_from_receipt(
    host: &Host,
    note: &Value,
    state: &Value,
    keep: bool,
    accept_verified: bool,
) -> Result<(super::Image, Value), String> {
    check_receipt_identity(host, note, state)?;
    let run = note_run(note)?;
    let check = &state["verification"];
    let verified = accept_verified
        && state["status"] == "verified"
        && check["cover"] == true
        && check["music_retained"] == true
        && check["visual_review"]["screenshot_sha256"] == check["editor_sha256"];
    if (state["status"] != "content_verified" && !verified)
        || check["image_count"] != images(note)?.len()
        || check["title"] != true
        || check["tags"] != true
        || check["published"] != false
    {
        return Err("手机尚未完成本次标题、话题和实际图数核对".into());
    }
    let path = PathBuf::from(
        check["editor_screenshot"]
            .as_str()
            .ok_or("验收截图路径缺失")?,
    );
    if path.parent()
        != Some(
            host.path
                .join("states")
                .join(format!("{run}.evidence"))
                .as_path(),
        )
    {
        return Err("本次验收截图不属于原手机任务".into());
    }
    let proof = image_at(&host.path, &host.dir, &path, keep)?;
    if proof.meta["sha256"] != check["editor_sha256"] {
        return Err("本次验收截图已变化".into());
    }
    Ok((proof, state["music_selection"].clone()))
}

pub(super) fn review(
    backend: &Backend,
    host: &Host,
    project: &Project,
    id: &str,
    binary: bool,
) -> Result<Response<Body>, String> {
    let (proof, review) = review_record(backend, host, project, id, binary, None)?;
    if !binary {
        return Ok(json_response(StatusCode::OK, review));
    }
    let mut reply = response(StatusCode::OK, proof.mime, proof.bytes);
    reply.headers_mut().insert(
        header::CACHE_CONTROL,
        hyper::header::HeaderValue::from_static("private, no-store"),
    );
    reply.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        hyper::header::HeaderValue::from_static("nosniff"),
    );
    Ok(reply)
}

pub(super) fn review_record(
    backend: &Backend,
    host: &Host,
    project: &Project,
    id: &str,
    binary: bool,
    expected_run: Option<&str>,
) -> Result<(super::Image, Value), String> {
    let mut notes = host.project_state(project)?;
    let note = note_mut(&mut notes, id)?;
    let run = note_run(note)?;
    if expected_run.is_some_and(|expected| expected != run) {
        return Err("笔记的手机任务已变化，请从抖音草稿页重新带入".into());
    }
    if backend
        .mobile_run
        .lock()
        .map_err(|_| "手机状态不可读")?
        .as_deref()
        == Some(run)
    {
        return Err("请等待手机完成本次回查".into());
    }
    let (proof, music) = review_proof(host, note, binary, note["cleanup"].is_null())?;
    project.current(backend)?;
    let review = json!({"noteId":id,"runId":run,"screenshotSha256":proof.meta["sha256"],
        "screenshotUrl":format!("{PREFIX}notes/{id}/review-image?projectId={}",project.id),
        "imageCount":images(note)?.len(),"music":music});
    Ok((proof, review))
}

struct Runner {
    python: PathBuf,
    script: PathBuf,
    root: PathBuf,
    path: std::ffi::OsString,
    #[cfg(target_os = "macos")]
    adb: PathBuf,
    home: Option<std::ffi::OsString>,
}
impl Runner {
    fn discover(resources: &Path, root: &Path) -> Result<Self, String> {
        let scripts = resources.join("mobile-douyin/scripts");
        let dir = actual_dir(&scripts).map_err(|_| "此候选包缺少 Mac 抖音草稿手机运行资源")?;
        let script = scripts.join("worker.py");
        super::metadata(&dir, "worker.py", 1024 * 1024).map_err(|_| "原手机任务入口不可读取")?;
        let python = [
            "/opt/homebrew/bin/python3",
            "/usr/local/bin/python3",
            "/usr/bin/python3",
        ]
        .into_iter()
        .map(PathBuf::from)
        .find(|path| path.is_file())
        .ok_or("Mac 缺少可用 Python 3 运行环境")?;
        let mut paths = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ];
        let home = std::env::var_os("HOME");
        if let Some(home) = home.as_ref() {
            let sdk = PathBuf::from(home).join("Library/Android/sdk/platform-tools");
            if sdk.is_dir() {
                paths.push(sdk);
            }
        }
        let _adb = paths
            .iter()
            .map(|parent| parent.join("adb"))
            .find(|path| path.is_file())
            .ok_or("Mac 缺少用于连接手机的 ADB")?;
        let path = std::env::join_paths(paths).map_err(|_| "手机系统工具目录无效")?;
        Ok(Self {
            python,
            script,
            root: root.into(),
            path,
            #[cfg(target_os = "macos")]
            adb: _adb,
            home,
        })
    }
    #[cfg(target_os = "macos")]
    fn run(
        &self,
        backend: &Backend,
        project: &str,
        note: &str,
        run: &str,
        mut payload: Value,
    ) -> Result<(), String> {
        let started = std::time::Instant::now();
        let clock = approval::local_time_at(time::OffsetDateTime::now_utc())?
            .format(time::macros::format_description!(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]"
            ))
            .map_err(|_| "原手机任务开始时间无法写入")?;
        let Some(binding) = device::pin(backend, project, note, run, self)? else {
            return Ok(());
        };
        payload["device_serial"] = json!(binding.serial);
        payload["device_receipt_sha256"] = json!(binding.receipt_sha256);
        let expected = match binding.receipt_sha256 {
            Some(digest) => digest,
            None => {
                let prepared = self.invoke("prepare-native", &payload)?;
                if prepared["status"] != "validated" {
                    return Err("手机预检未返回原任务的待传图回执".into());
                }
                prepared["receipt_sha256"]
                    .as_str()
                    .ok_or("手机预检回执摘要缺失")?
                    .to_owned()
            }
        };
        let digest = transfer::run(
            backend,
            project,
            note,
            run,
            self,
            &binding.serial,
            &expected,
        )?;
        if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
            return Err("工作台已关闭，保留手机原任务".into());
        }
        job::resume(
            backend,
            project,
            note,
            run,
            self,
            &binding.serial,
            &digest,
            started,
            &clock,
        )
    }

    #[cfg(target_os = "macos")]
    fn invoke(&self, action: &str, payload: &Value) -> Result<Value, String> {
        let executable = std::env::current_exe().map_err(|_| "无法定位工作台手机界面读取组件")?;
        let mut process=std::process::Command::new(&self.python).args(["-I","-B"])
            .arg("-c").arg("import runpy,sys,pathlib; script=sys.argv.pop(1); sys.argv[0]=script; sys.path.insert(0,str(pathlib.Path(script).parent)); runpy.run_path(script,run_name='__main__')")
            .arg(&self.script).arg("--data-root").arg(&self.root).arg(action)
            .current_dir(&self.root).env_clear().env("PATH",&self.path)
            .env("WORKBENCH_MOBILE_UI_EXE", executable)
            .env("WORKBENCH_MOBILE_ADB_EXE", &self.adb)
            .envs(self.home.as_ref().map(|value|("HOME",value)))
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()
            .map_err(|_|"手机任务辅助进程未启动")?;
        let result = (|| -> Result<Vec<u8>, String> {
            let body = serde_json::to_vec(&payload).map_err(|_| "手机任务参数无效")?;
            process
                .stdin
                .take()
                .ok_or("手机任务输入不可写")?
                .write_all(&body)
                .map_err(|_| "手机任务参数未送达")?;
            let mut output = Vec::new();
            process
                .stdout
                .take()
                .ok_or("手机任务回执不可读")?
                .take(65_537)
                .read_to_end(&mut output)
                .map_err(|_| "手机任务回执读取失败")?;
            if output.len() > 65_536 {
                return Err("手机任务回执超出读取范围".into());
            }
            Ok(output)
        })();
        if result.is_err() {
            let _ = process.kill();
        }
        let status = process.wait().map_err(|_| "手机任务退出状态不可读取")?;
        let output = result?;
        let returned: Value =
            serde_json::from_slice(&output).map_err(|_| "手机任务没有返回可核对的回执")?;
        if !status.success() || !returned["status"].is_string() {
            return Err(returned["error"]
                .as_str()
                .map(|error| error.chars().take(600).collect())
                .unwrap_or_else(|| "手机任务未完成，请核对原手机状态".into()));
        }
        Ok(returned)
    }
}

#[cfg(test)]
#[test]
fn mobile_douyin_task_stages_exact_images_and_checks_visual_proof() {
    let fixture = tempfile::tempdir().unwrap();
    let app = dunce::canonicalize(fixture.path()).unwrap();
    let host = Host::open(&app).unwrap();
    let cover = app.join("0.png");
    image::DynamicImage::new_rgb8(2, 3).save(&cover).unwrap();
    let source = image(&cover, false).unwrap();
    let tags = ["一", "二", "三", "四", "五"];
    let mut note = json!({"images":[source.meta],"runId":"abcdef12","title":"短标题！",
        "tags":tags,"coverText":"封面","music":{"name":"音乐"}});
    stage(&host, &note, "abcdef12", || Ok(())).unwrap();
    register_preflight(&host, "abcdef12").unwrap();
    verify_staged(&host, &note, "abcdef12").unwrap();
    let states = ensure_dir(&host.dir, "states").unwrap();
    assert_eq!(
        read(&states, "abcdef12.launch.json", Value::Null).unwrap()["phase"],
        "preflight"
    );
    assert!(register_preflight(&host, "abcdef12").is_err());
    let evidence = host.path.join("states/abcdef12.evidence");
    ensure_dir(&states, "abcdef12.evidence").unwrap();
    let screenshot = evidence.join("editor.png");
    image::DynamicImage::new_rgb8(5, 3)
        .save(&screenshot)
        .unwrap();
    let proof = image(&screenshot, false).unwrap();
    host.save(
        &states,
        &host.path.join("states"),
        "abcdef12.json",
        &json!({"status":"content_verified","run_id":"abcdef12","source":host.path.join("source/abcdef12"),
        "title":"短标题","title_requested":"短标题！","tags":tags,"cover_text":"封面","music":"音乐",
        "images":[{"source":host.path.join("source/abcdef12/0.png"),"sha256":note["images"][0]["sha256"]}],
        "verification":{"image_count":1,"title":true,"tags":true,"published":false,
            "editor_screenshot":screenshot,"editor_sha256":proof.meta["sha256"]}}),
    )
    .unwrap();
    assert_eq!(
        review_proof(&host, &note, true, false).unwrap().0.bytes,
        std::fs::read(screenshot).unwrap()
    );
    note["images"][0]["sha256"] = json!("wrong");
    assert!(verify_staged(&host, &note, "abcdef12").is_err());
    assert!(review_proof(&host, &note, false, false).is_err());
}
