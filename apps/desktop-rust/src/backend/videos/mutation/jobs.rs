use super::*;
use crate::media::video::material;
use std::error::Error;
use std::sync::{atomic::Ordering, Mutex};
use std::time::Duration;

mod legacy;

static RENDER: Mutex<()> = Mutex::new(());
const NEED_APPROVAL: Failure = (StatusCode::CONFLICT, "请先查看并确认当前版本的短样");
const CHANGED: Failure = (StatusCode::CONFLICT, "短样或渲染素材已变化，请重新预览");
const INVALID_INPUTS: Failure = (StatusCode::BAD_REQUEST, "视频素材或渲染组件无法通过校验");

pub(in crate::backend::videos) async fn render(
    backend: Arc<Backend>,
    id: String,
    action: RenderAction,
    incoming: Incoming,
) -> Response<Body> {
    let input = async {
        let body = Limited::new(incoming, 4096)
            .collect()
            .await
            .map_err(|_| (StatusCode::PAYLOAD_TOO_LARGE, "视频预览参数过大"))?;
        let data: Value = serde_json::from_slice(&body.to_bytes()).map_err(|_| BAD_INPUT)?;
        let project = data["projectId"]
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or(BAD_INPUT)?;
        Ok::<_, Failure>((project.to_owned(), revision(data["revision"].as_u64())?))
    }
    .await;
    let (project, revision) = match input {
        Ok(value) => value,
        Err((status, message)) => return error(status, message),
    };
    let runtime = tokio::runtime::Handle::current();
    match tokio::task::spawn_blocking(move || {
        if action == RenderAction::Approve {
            return approve(&backend, &project, &id, revision);
        }
        if action == RenderAction::Cancel {
            return cancel(&backend, &project, &id, revision);
        }
        let task = prepare(
            &backend,
            &project,
            &id,
            revision,
            action == RenderAction::Final,
        )?;
        backend
            .video_tasks
            .lock()
            .map_err(|_| BUSY)?
            .insert((project, id), Arc::clone(&task.cancelled));
        let started = task.started.clone();
        runtime.spawn_blocking(move || task.run(&backend));
        Ok::<_, Failure>(started)
    })
    .await
    {
        Ok(Ok(started)) => json_response(StatusCode::OK, started),
        Ok(Err((status, message))) => error(status, message),
        Err(_) => error(WRITE_FAILED.0, WRITE_FAILED.1),
    }
}

struct Task {
    project: String,
    id: String,
    job: String,
    root: PathBuf,
    owner: PathBuf,
    owner_identity: Identity,
    video_identity: Identity,
    revision: u64,
    started: Value,
    inputs: Inputs,
    final_export: bool,
    cancelled: Arc<std::sync::atomic::AtomicBool>,
    _execution: locking::OwnedLock,
}

enum Inputs {
    Material(material::Inputs),
    Legacy(legacy::Inputs),
}

impl Inputs {
    fn load(resources: &Path, root: &Path, saved: &Value) -> Result<Self, Box<dyn Error>> {
        if material::supports(saved) {
            return Ok(Self::Material(material::Inputs::load(
                resources, root, saved,
            )?));
        }
        Ok(Self::Legacy(legacy::Inputs::load(resources, root, saved)?))
    }

    fn fingerprint(&self) -> &str {
        match self {
            Self::Material(inputs) => &inputs.fingerprint,
            Self::Legacy(inputs) => &inputs.fingerprint,
        }
    }

    fn renderer(&self) -> &'static str {
        match self {
            Self::Material(_) => "rust-material",
            Self::Legacy(_) => "workbench-video-adapter",
        }
    }

    fn verify(&self, stopping: &impl Fn() -> bool) -> Result<(), Box<dyn Error>> {
        match self {
            Self::Material(inputs) => inputs.verify(),
            Self::Legacy(inputs) => inputs.verify(stopping),
        }
    }
}

fn cancel(backend: &Backend, project: &str, id: &str, expected: u64) -> Result<Value, Failure> {
    let (owner, _) = writable_project(backend, project)?;
    let root = owner.join("video").join(id);
    let _lock = locking::acquire(&root)?;
    let saved = document(&root, project, id)?;
    if saved["revision"] != expected {
        return Err(REVISION);
    }
    let active = backend.video_tasks.lock().map_err(|_| BUSY)?;
    let task = active.get(&(project.into(), id.into())).ok_or((
        StatusCode::CONFLICT,
        "当前任务不在本执行端运行，请核对原执行端状态",
    ))?;
    if !saved["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .any(|job| job["state"] == "running")
    {
        return Err((StatusCode::CONFLICT, "视频任务已经结束"));
    }
    task.store(true, Ordering::Release);
    Ok(saved)
}

fn prepare(
    backend: &Backend,
    project: &str,
    id: &str,
    revision: u64,
    final_export: bool,
) -> Result<Task, Failure> {
    let (owner, owner_identity) = writable_project(backend, project)?;
    let root = owner.join("video").join(id);
    let video_identity = directory_identity(&root)?;
    let execution = locking::execution(&root)?;
    let _lock = locking::acquire(&root)?;
    let mut started = document(&root, project, id)?;
    if started["revision"] != revision {
        return Err(REVISION);
    }
    if final_export && started["approval"]["revision"] != revision {
        return Err(NEED_APPROVAL);
    }
    if !started["shots"].as_array().is_some_and(|shots| {
        !shots.is_empty()
            && shots.iter().all(|shot| {
                shot["seconds"]
                    .as_f64()
                    .is_some_and(|seconds| seconds > 0.0)
            })
    }) {
        return Err((StatusCode::BAD_REQUEST, "请先按实际旁白对齐每个镜头的时长"));
    }
    if started["audioAssetId"].as_str().is_none()
        || !started["captions"]
            .as_array()
            .is_some_and(|captions| !captions.is_empty())
    {
        return Err((StatusCode::BAD_REQUEST, "请先导入旁白音频和已对齐字幕"));
    }
    ensure_idle(&started)?;
    let resources = backend.engine.runtime.resources();
    let loaded = Inputs::load(resources, &root, &started);
    let inputs = if final_export {
        match loaded {
            Ok(inputs)
                if started["approval"]["fingerprint"] == inputs.fingerprint()
                    && verify_preview(&root, &started, revision, &inputs).is_ok() =>
            {
                inputs
            }
            _ => {
                verify_project(backend, project, &owner, &owner_identity)?;
                if !same_directory(&root, &video_identity)? {
                    return Err(NOT_WRITABLE);
                }
                invalidate_approval(&root, &mut started)?;
                return Err(CHANGED);
            }
        }
    } else {
        loaded.map_err(|error| {
            eprintln!("视频输入检查失败：{error}");
            INVALID_INPUTS
        })?
    };
    let job = Uuid::new_v4().to_string();
    let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
    started["status"] = json!("rendering");
    started["updatedAt"] = json!(now);
    started.as_object_mut().ok_or(INVALID)?.remove("error");
    started["jobs"].as_array_mut().ok_or(INVALID)?.push(json!({
        "id":job,"kind":"render","state":"running","revision":revision,"startedAt":now,
        "fingerprint":inputs.fingerprint(),"renderer":inputs.renderer(),
        "outputKind": if final_export { "final" } else { "preview" }
    }));
    verify_project(backend, project, &owner, &owner_identity)?;
    if !same_directory(&root, &video_identity)? {
        return Err(NOT_WRITABLE);
    }
    crate::workspace::write_json(&root.join("project.json"), &started).map_err(|_| WRITE_FAILED)?;
    Ok(Task {
        project: project.into(),
        id: id.into(),
        job,
        root,
        owner,
        owner_identity,
        video_identity,
        revision,
        started,
        inputs,
        final_export,
        cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        _execution: execution,
    })
}

fn ensure_idle(saved: &Value) -> Result<(), Failure> {
    if saved["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .any(|job| matches!(job["state"].as_str(), Some("running" | "unknown")))
    {
        Err(BUSY)
    } else {
        Ok(())
    }
}

fn approve(backend: &Backend, project: &str, id: &str, revision: u64) -> Result<Value, Failure> {
    let (owner, identity) = writable_project(backend, project)?;
    let root = owner.join("video").join(id);
    let root_identity = directory_identity(&root)?;
    let _execution = locking::execution(&root)?;
    let _lock = locking::acquire(&root)?;
    let mut saved = document(&root, project, id)?;
    if saved["revision"] != revision {
        return Err(REVISION);
    }
    ensure_idle(&saved)?;
    let preview = saved["outputs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .rev()
        .find(|entry| entry["kind"] == "preview" && entry["revision"] == revision)
        .ok_or(NEED_APPROVAL)?;
    let valid = Inputs::load(backend.engine.runtime.resources(), &root, &saved)
        .ok()
        .filter(|input| {
            preview["fingerprint"] == input.fingerprint()
                && verify_preview(&root, &saved, revision, input).is_ok()
        });
    verify_project(backend, project, &owner, &identity)?;
    if !same_directory(&root, &root_identity)? {
        return Err(NOT_WRITABLE);
    }
    let Some(inputs) = valid else {
        invalidate_approval(&root, &mut saved)?;
        return Err(CHANGED);
    };
    let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
    saved["approval"] =
        json!({"revision":revision,"fingerprint":inputs.fingerprint(),"approvedAt":now});
    saved["updatedAt"] = json!(now);
    saved["status"] = json!("approved");
    saved.as_object_mut().ok_or(INVALID)?.remove("error");
    crate::workspace::write_json(&root.join("project.json"), &saved).map_err(|_| WRITE_FAILED)?;
    Ok(saved)
}

fn invalidate_approval(root: &Path, record: &mut Value) -> Result<(), Failure> {
    record.as_object_mut().ok_or(INVALID)?.remove("approval");
    record["status"] = json!("planned");
    record["error"] = json!(CHANGED.1);
    record["updatedAt"] = json!(crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?);
    crate::workspace::write_json(&root.join("project.json"), record).map_err(|_| WRITE_FAILED)
}

fn verify_preview(
    root: &Path,
    record: &Value,
    revision: u64,
    inputs: &Inputs,
) -> Result<(), Failure> {
    let output = record["outputs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .rev()
        .find(|entry| {
            entry["kind"] == "preview"
                && entry["revision"] == revision
                && entry["fingerprint"] == inputs.fingerprint()
        })
        .ok_or(NEED_APPROVAL)?;
    verify_output(root, output, inputs)
}

fn verify_output(root: &Path, output: &Value, inputs: &Inputs) -> Result<(), Failure> {
    let report_path = output["report"]
        .as_str()
        .filter(|path| path.starts_with("render/") && path.ends_with("/report.json"))
        .ok_or(CHANGED)?;
    let folder = Path::new(report_path).parent().ok_or(CHANGED)?;
    let file = open_file(root, report_path)?;
    let report: Value =
        serde_json::from_reader(io::BufReader::new(file.take(256 * 1024))).map_err(|_| CHANGED)?;
    if report["fingerprint"] != inputs.fingerprint()
        || report["fullDecode"] != "pass"
        || report["renderer"] != inputs.renderer()
    {
        return Err(CHANGED);
    }
    for (field, filename) in [
        ("video", "film.mp4"),
        ("cover", "cover.png"),
        ("subtitles", "captions.srt"),
    ] {
        let path = output[field]
            .as_str()
            .filter(|path| Path::new(path) == folder.join(filename))
            .ok_or(CHANGED)?;
        let mut file = open_file(root, path)?;
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash).map_err(|_| CHANGED)?;
        if report["hashes"][filename] != format!("{:x}", hash.finalize()) {
            return Err(CHANGED);
        }
    }
    Ok(())
}

pub(super) fn recover_render(
    backend: &Backend,
    root: &Path,
    saved: &mut Value,
    job: &str,
) -> Result<bool, Failure> {
    let jobs = saved["jobs"].as_array().ok_or(INVALID)?;
    let index = jobs
        .iter()
        .position(|entry| entry["id"] == job)
        .ok_or(INVALID)?;
    let entry = &jobs[index];
    let kind = match entry["outputKind"].as_str() {
        Some("preview") => "preview",
        Some("final") => "final",
        _ => return Ok(false),
    };
    let Some(fingerprint) = entry["fingerprint"].as_str() else {
        return Ok(false);
    };
    let relative = format!("render/{job}");
    if matches!(
        open_file(root, &format!("{relative}/report.json")),
        Err(MISSING)
    ) {
        return Ok(false);
    }
    let inputs =
        Inputs::load(backend.engine.runtime.resources(), root, saved).map_err(|_| CHANGED)?;
    if inputs.fingerprint() != fingerprint
        || entry["renderer"] != inputs.renderer()
        || kind == "final" && saved["approval"]["fingerprint"] != fingerprint
    {
        return Err(CHANGED);
    }
    let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
    let recovered = output_for(
        job,
        kind,
        saved["revision"].as_u64().ok_or(INVALID)?,
        fingerprint,
        &now,
    );
    verify_output(root, &recovered, &inputs)?;
    let outputs = saved["outputs"].as_array_mut().ok_or(INVALID)?;
    if !outputs
        .iter()
        .any(|output| output["report"] == recovered["report"])
    {
        outputs.push(recovered);
    }
    saved["jobs"][index]["state"] = json!("complete");
    saved["jobs"][index]["finishedAt"] = json!(now);
    saved["updatedAt"] = json!(now);
    saved["status"] = json!(if kind == "final" {
        "complete"
    } else {
        "preview_ready"
    });
    saved.as_object_mut().ok_or(INVALID)?.remove("error");
    Ok(true)
}

fn output_for(job: &str, kind: &str, revision: u64, fingerprint: &str, created_at: &str) -> Value {
    let relative = format!("render/{job}");
    json!({"kind":kind,"revision":revision,"fingerprint":fingerprint,
        "video":format!("{relative}/film.mp4"),"cover":format!("{relative}/cover.png"),
        "subtitles":format!("{relative}/captions.srt"),"report":format!("{relative}/report.json"),
        "createdAt":created_at
    })
}

impl Task {
    fn run(self, backend: &Backend) {
        let result = self.render(backend);
        let stopping =
            || backend.closing.load(Ordering::Acquire) || self.cancelled.load(Ordering::Acquire);
        let changed = !stopping() && self.inputs.verify(&stopping).is_err();
        if let Err(error) = self.finish(backend, &result, changed) {
            eprintln!("视频任务无法写入终态：{}", error.1);
        }
        if let Ok(mut active) = backend.video_tasks.lock() {
            active.remove(&(self.project.clone(), self.id.clone()));
        }
    }

    fn render(&self, backend: &Backend) -> Result<Value, Box<dyn Error>> {
        let _queue = RENDER.lock().map_err(|_| "视频资源队列不可用")?;
        let stopping =
            || backend.closing.load(Ordering::Acquire) || self.cancelled.load(Ordering::Acquire);
        if stopping() {
            return Err("视频任务已停止".into());
        }
        self.verify(backend).map_err(|(_, message)| message)?;
        let parent = self.root.join("render");
        match fs::create_dir(&parent) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        open_directory(&parent).map_err(|(_, message)| message)?;
        match &self.inputs {
            Inputs::Material(inputs) => {
                inputs.verify()?;
                material::render(
                    inputs,
                    &self.root,
                    &self.started,
                    &parent.join(&self.job),
                    self.final_export,
                    &stopping,
                )?;
            }
            Inputs::Legacy(inputs) => inputs.render(&self.job, self.final_export, &stopping)?,
        }
        let output = output_for(
            &self.job,
            if self.final_export {
                "final"
            } else {
                "preview"
            },
            self.revision,
            self.inputs.fingerprint(),
            &crate::workspace::timestamp()?,
        );
        verify_output(&self.root, &output, &self.inputs).map_err(|(_, message)| message)?;
        Ok(output)
    }

    fn verify(&self, backend: &Backend) -> Result<(), Failure> {
        verify_project(backend, &self.project, &self.owner, &self.owner_identity)?;
        if !same_directory(&self.root, &self.video_identity)? {
            return Err(NOT_WRITABLE);
        }
        Ok(())
    }

    fn finish(
        &self,
        backend: &Backend,
        result: &Result<Value, Box<dyn Error>>,
        changed: bool,
    ) -> Result<(), Failure> {
        self.verify(backend)?;
        let mut locks = (0..40).map(|_| {
            let result = locking::acquire(&self.root);
            if result
                .as_ref()
                .is_err_and(|(status, _)| *status == StatusCode::CONFLICT)
            {
                std::thread::sleep(Duration::from_millis(20));
            }
            result
        });
        let _lock = locks
            .find(|lock| {
                !lock
                    .as_ref()
                    .is_err_and(|(status, _)| *status == StatusCode::CONFLICT)
            })
            .unwrap_or(Err(BUSY))?;
        let mut saved = document(&self.root, &self.project, &self.id)?;
        let index = saved["jobs"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .position(|job| job["id"] == self.job && job["state"] == "running")
            .ok_or(BUSY)?;
        if saved["revision"] != self.revision {
            return Err(REVISION);
        }
        let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
        saved["updatedAt"] = json!(now);
        saved["jobs"][index]["finishedAt"] = json!(now);
        let changed = changed
            || [
                "title",
                "template",
                "ratio",
                "audioAssetId",
                "music",
                "captions",
                "shots",
                "assets",
                "drawingActions",
                "drawingLabels",
                "drawingOverlays",
                "drawingStyle",
                "drawingTool",
                "sfx",
            ]
            .iter()
            .any(|key| saved[*key] != self.started[*key]);
        let cancelled =
            backend.closing.load(Ordering::Acquire) || self.cancelled.load(Ordering::Acquire);
        match result {
            Ok(output) if !changed && !cancelled => {
                saved["jobs"][index]["state"] = json!("complete");
                saved["outputs"]
                    .as_array_mut()
                    .ok_or(INVALID)?
                    .push(output.clone());
                if saved["approval"]["fingerprint"] != output["fingerprint"] {
                    saved.as_object_mut().ok_or(INVALID)?.remove("approval");
                }
                saved["status"] = json!(if self.final_export {
                    "complete"
                } else {
                    "preview_ready"
                });
            }
            _ => {
                let message = if changed {
                    saved.as_object_mut().ok_or(INVALID)?.remove("approval");
                    CHANGED.1
                } else if cancelled {
                    "视频任务已停止"
                } else if self.final_export {
                    "整片导出失败，请核对分镜、素材和时长"
                } else {
                    "短样生成失败，请核对分镜、素材和时长"
                };
                saved["jobs"][index]["state"] =
                    json!(if cancelled { "cancelled" } else { "failed" });
                saved["jobs"][index]["error"] = json!(message);
                saved["status"] = json!("failed");
                saved["error"] = json!(message);
                if let Err(detail) = result {
                    eprintln!("视频任务失败（{}）：{}", self.job, detail);
                }
            }
        }
        self.verify(backend)?;
        crate::workspace::write_json(&self.root.join("project.json"), &saved)
            .map_err(|_| WRITE_FAILED)?;
        Ok(())
    }
}
