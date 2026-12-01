use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::oneshot;

mod native;
mod visual;

pub(in crate::backend::videos) use native::available as model_available;
use native::UNKNOWN;
const STOPPED: Failure = (StatusCode::CONFLICT, "视频任务已停止");
const NO_RESULT: Failure = (
    StatusCode::BAD_REQUEST,
    "原回合已结束，但没有可用成品，原会话结果已保留",
);
const NEED_QUOTE: Failure = (StatusCode::CONFLICT, "请先核对并确认当前版本的画面生成内容");

pub(in crate::backend::videos) async fn handle(
    backend: Arc<Backend>,
    id: String,
    action: ModelAction,
    body: Incoming,
) -> Response<Body> {
    let Ok(raw) = Limited::new(body, 128 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "视频任务参数过大");
    };
    let Ok(input) = serde_json::from_slice::<Value>(&raw.to_bytes()) else {
        return error(BAD_INPUT.0, BAD_INPUT.1);
    };
    let Some(project) = input["projectId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .map(str::to_owned)
    else {
        return error(BAD_INPUT.0, BAD_INPUT.1);
    };
    let version = match revision(input["revision"].as_u64()) {
        Ok(version) => version,
        Err((status, message)) => return error(status, message),
    };
    let queue = tokio::runtime::Handle::current();
    let (started, chat) = oneshot::channel();
    let result = tokio::task::spawn_blocking(move || {
        if action == ModelAction::Recover {
            return recover(&backend, &project, &id, version);
        }
        if action == ModelAction::ImageQuote {
            let (owner, _) = writable_project(&backend, &project)?;
            let root = owner.join("video").join(&id);
            let doc = document(&root, &project, &id)?;
            check_version(&doc, version)?;
            return visual::image_quote(&doc, &root, &input);
        }
        let task = Task::prepare(&backend, project, id, action, version, input)?;
        backend.video_tasks.lock().map_err(|_| BUSY)?.insert(
            (task.project.clone(), task.id.clone()),
            Arc::clone(&task.cancelled),
        );
        let saved = task.snapshot.clone();
        queue.spawn_blocking(move || task.run(&backend, started));
        Ok(saved)
    })
    .await;
    let value = match result {
        Ok(Ok(_)) if action == ModelAction::Chat => chat.await.unwrap_or(Err(UNKNOWN)),
        Ok(result) => result,
        Err(_) => Err(WRITE_FAILED),
    };
    match value {
        Ok(value) => json_response(StatusCode::OK, value),
        Err((status, message)) => error(status, message),
    }
}

#[derive(Clone)]
struct Reference {
    path: String,
    hash: String,
}

impl Reference {
    fn from_asset(asset: &Value) -> Result<Self, Failure> {
        let path = asset["path"]
            .as_str()
            .filter(|path| content_type("image", path).is_some())
            .ok_or(INVALID)?;
        let hash = asset["sha256"]
            .as_str()
            .filter(|hash| hash.len() == 64 && hash.bytes().all(|ch| ch.is_ascii_hexdigit()))
            .ok_or(INVALID)?;
        Ok(Self {
            path: path.into(),
            hash: hash.into(),
        })
    }

    fn verify(&self, root: &Path) -> Result<(), Failure> {
        let file = open_file(root, &self.path)?;
        let length = file.metadata().map_err(file_error)?.len();
        if length == 0 || length > crate::visual_output::MAX_IMAGE_BYTES {
            return Err(INVALID);
        }
        let mut hashing = Sha256::new();
        if io::copy(&mut file.take(length + 1), &mut hashing).map_err(file_error)? != length
            || format!("{:x}", hashing.finalize()) != self.hash
        {
            return Err((StatusCode::CONFLICT, "登记的参考图已变化，请重新导入"));
        }
        Ok(())
    }
}

struct RequestInput {
    id: String,
    purpose: &'static str,
    prompt: String,
    references: Vec<Reference>,
    shot: Option<String>,
    stage: Option<&'static str>,
}

struct Task {
    project: String,
    id: String,
    root: PathBuf,
    owner: PathBuf,
    owner_identity: Identity,
    root_identity: Identity,
    revision: u64,
    job: String,
    action: ModelAction,
    input: Value,
    snapshot: Value,
    cancelled: Arc<AtomicBool>,
    _execution: locking::OwnedLock,
}

impl Task {
    fn prepare(
        backend: &Backend,
        project: String,
        id: String,
        action: ModelAction,
        version: u64,
        input: Value,
    ) -> Result<Self, Failure> {
        let (owner, owner_identity) = writable_project(backend, &project)?;
        let root = owner.join("video").join(&id);
        let root_identity = directory_identity(&root)?;
        let execution = locking::execution(&root)?;
        let _lock = locking::acquire(&root)?;
        let mut snapshot = document(&root, &project, &id)?;
        check_version(&snapshot, version)?;
        if backend.closing.load(Ordering::Acquire) {
            return Err(STOPPED);
        }
        let job = Uuid::new_v4().to_string();
        let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
        let mut entry = json!({"id":job,"revision":version,"state":"running","startedAt":now,
            "previousStatus":snapshot["status"]});
        let kind = match action {
            ModelAction::Plan => {
                if snapshot["brief"]
                    .as_str()
                    .is_none_or(|text| text.trim().is_empty())
                    && snapshot["sources"].as_array().is_none_or(Vec::is_empty)
                {
                    return Err((StatusCode::BAD_REQUEST, "请先补充视频要求或资料"));
                }
                sources::verify(backend, &snapshot)?;
                snapshot["status"] = json!("draft");
                "plan"
            }
            ModelAction::Chat => {
                sources::bounded(&input["text"], 20000, false)?;
                let thread = native::bound_thread(backend, &root, "creation")?;
                if input["threadId"] != thread {
                    return Err((StatusCode::CONFLICT, "主创会话与当前视频不匹配"));
                }
                "chat"
            }
            ModelAction::Images => {
                let quote = visual::image_quote(&snapshot, &root, &input)?;
                if input["confirmation"]["id"] != quote["id"] {
                    return Err(NEED_QUOTE);
                }
                entry["shotIds"] = json!(quote["shots"]
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .map(|row| &row["id"])
                    .collect::<Vec<_>>());
                entry["completedShotIds"] = json!([]);
                entry["imageConfirmation"] = quote;
                snapshot["status"] = json!("making_images");
                "image"
            }
            _ => return Err(BAD_INPUT),
        };
        entry["kind"] = json!(kind);
        snapshot["jobs"].as_array_mut().ok_or(INVALID)?.push(entry);
        snapshot.as_object_mut().ok_or(INVALID)?.remove("error");
        snapshot["updatedAt"] = json!(now);
        verify_project(backend, &project, &owner, &owner_identity)?;
        if !same_directory(&root, &root_identity)? {
            return Err(NOT_WRITABLE);
        }
        save_project(&root, &snapshot)?;
        Ok(Task {
            project,
            id,
            root,
            owner,
            owner_identity,
            root_identity,
            revision: version,
            job,
            action,
            input,
            snapshot,
            cancelled: Arc::new(AtomicBool::new(false)),
            _execution: execution,
        })
    }

    fn stopping(&self, backend: &Backend) -> bool {
        backend.closing.load(Ordering::Acquire) || self.cancelled.load(Ordering::Acquire)
    }

    fn run(self, backend: &Backend, started: oneshot::Sender<Result<Value, Failure>>) {
        let mut started = Some(started);
        let result = self.work(backend, &mut started);
        if let Err(failure) = self.change(backend, |doc, row| {
            let pending = row["submitted"] == true
                && row["modelCompleted"] != true
                && result != Err(NO_RESULT);
            let partial = row["completedShotIds"]
                .as_array()
                .is_some_and(|ids| !ids.is_empty());
            match result {
                Ok(()) => finish(doc, row, "complete", None, self.action != ModelAction::Chat),
                Err((_, message)) => {
                    let state = if pending || result == Err(UNKNOWN) && row["submitted"] == true {
                        "unknown"
                    } else if self.stopping(backend) {
                        "cancelled"
                    } else {
                        "failed"
                    };
                    finish(
                        doc,
                        row,
                        state,
                        Some(message),
                        partial
                            || (self.action == ModelAction::Images
                                && row.get("imageRequestSent").is_some()
                                && state != "unknown"),
                    )
                }
            }
        }) {
            eprintln!("视频模型任务终态未登记：{}", failure.1);
        }
        if let Some(started) = started {
            let _ = started.send(Err(result.err().unwrap_or(NO_RESULT)));
        }
        if let Ok(mut active) = backend.video_tasks.lock() {
            active.remove(&(self.project.clone(), self.id.clone()));
        }
    }

    fn work(
        &self,
        backend: &Backend,
        started: &mut Option<oneshot::Sender<Result<Value, Failure>>>,
    ) -> Result<(), Failure> {
        if self.stopping(backend) {
            return Err(STOPPED);
        }
        if self.action == ModelAction::Images {
            let entry = self.snapshot["jobs"]
                .as_array()
                .and_then(|rows| rows.last())
                .ok_or(INVALID)?;
            return self.images(backend, &entry["imageConfirmation"], started);
        }
        let prompt = if self.action == ModelAction::Chat {
            format!("继续当前视频的创作讨论，给出修改建议或回答问题。通过「按会话更新分镜」采用建议。当前分镜：{}\n本轮要求：\n{}",
                self.snapshot["shots"], self.input["text"].as_str().ok_or(BAD_INPUT)?)
        } else {
            sources::verify(backend, &self.snapshot)?;
            visual::plan_prompt(&self.snapshot)?
        };
        let response = self.turn(
            backend,
            RequestInput {
                id: self.job.clone(),
                purpose: "creation",
                prompt,
                references: visual::references(&self.snapshot)?,
                shot: None,
                stage: None,
            },
            started,
        )?;
        self.change(backend, |doc, _| {
            let answer = visual::text(&response.1)?;
            if self.action == ModelAction::Plan {
                visual::apply_plan(doc, answer)?;
            }
            Ok(())
        })
    }

    fn images(
        &self,
        backend: &Backend,
        quote: &Value,
        started: &mut Option<oneshot::Sender<Result<Value, Failure>>>,
    ) -> Result<(), Failure> {
        let mut references = visual::references(&self.snapshot)?;
        if let Some(fallback) = quote.get("fallbackReference") {
            let asset = visual::download_reference(&self.root, fallback)?;
            self.change(backend, |doc, _| {
                let assets = doc["assets"].as_array_mut().ok_or(INVALID)?;
                if !assets.iter().any(|entry| entry["id"] == asset["id"]) {
                    assets.push(asset.clone());
                }
                let refs = doc["referenceAssetIds"].as_array_mut().ok_or(INVALID)?;
                if !refs.contains(&asset["id"]) {
                    refs.push(asset["id"].clone());
                }
                Ok(())
            })?;
            references.push(Reference::from_asset(&asset)?);
        }
        for shot in quote["shots"].as_array().ok_or(INVALID)? {
            if self.stopping(backend) {
                return Err(STOPPED);
            }
            let id = shot["id"].as_str().ok_or(INVALID)?;
            let asset = if shot["generate"] == true {
                let (thread, turn) = self.turn(
                    backend,
                    RequestInput {
                        id: format!("{}:{id}", self.job),
                        purpose: "image",
                        prompt: shot["prompt"].as_str().ok_or(INVALID)?.to_owned(),
                        references: references.clone(),
                        shot: Some(id.to_owned()),
                        stage: None,
                    },
                    started,
                )?;
                let asset =
                    visual::store_image(backend, &self.root, &thread, &turn, &self.job, id)?;
                self.change(backend, |doc, row| {
                    visual::adopt_image(doc, row, id, &asset)?;
                    row["modelCompleted"] = json!(true);
                    Ok(())
                })?;
                asset
            } else {
                visual::image_asset(&self.snapshot, &shot["imageAssetId"])?.clone()
            };
            if let Some(stage) = visual::stage(&self.snapshot) {
                let prompt = visual::calibration_prompt(&self.snapshot, id, stage)?;
                let (_, turn) = self.turn(
                    backend,
                    RequestInput {
                        id: format!("{}:parts:{id}", self.job),
                        purpose: "creation",
                        prompt,
                        references: vec![Reference::from_asset(&asset)?],
                        shot: Some(id.to_owned()),
                        stage: Some(stage),
                    },
                    started,
                )?;
                self.change(backend, |doc, row| {
                    visual::apply_calibration(doc, row, id, stage, &asset, visual::text(&turn)?)
                })?;
            }
        }
        Ok(())
    }

    fn turn(
        &self,
        backend: &Backend,
        input: RequestInput,
        started: &mut Option<oneshot::Sender<Result<Value, Failure>>>,
    ) -> Result<(String, Value), Failure> {
        self.change(backend, |_, row| {
            row["modelRequestId"] = json!(input.id);
            row["modelPurpose"] = json!(input.purpose);
            if let Some(shot) = &input.shot {
                row["shotId"] = json!(shot);
            }
            for key in ["submitted", "modelCompleted", "turnId", "threadId", "stage"] {
                row.as_object_mut().ok_or(INVALID)?.remove(key);
            }
            if let Some(stage) = input.stage {
                row["stage"] = json!(stage);
            }
            Ok(())
        })?;
        let (thread, turn) = native::execute(backend, self, &input, |thread, turn| {
            self.change(backend, |_, row| {
                row["threadId"] = json!(thread);
                row["submitted"] = json!(true);
                if input.purpose == "image" {
                    row["imageRequestSent"] = json!(true);
                }
                if let Some(turn) = turn {
                    row["turnId"] = json!(turn);
                }
                Ok(())
            })?;
            if self.action == ModelAction::Chat {
                if let (Some(turn), Some(sender)) = (turn, turn.and_then(|_| started.take())) {
                    let _ = sender.send(Ok(json!({"turnId":turn})));
                }
            }
            Ok(())
        })?;
        if input.purpose != "image" || turn["status"] != "completed" {
            self.change(backend, |_, row| {
                row["modelCompleted"] = json!(true);
                Ok(())
            })?;
        }
        if turn["status"] != "completed" {
            return Err(NO_RESULT);
        }
        Ok((thread, turn))
    }

    fn change(
        &self,
        backend: &Backend,
        apply: impl FnOnce(&mut Value, &mut Value) -> Result<(), Failure>,
    ) -> Result<(), Failure> {
        verify_project(backend, &self.project, &self.owner, &self.owner_identity)?;
        if !same_directory(&self.root, &self.root_identity)? {
            return Err(NOT_WRITABLE);
        }
        let _lock = locking::acquire(&self.root)?;
        let mut doc = document(&self.root, &self.project, &self.id)?;
        if doc["revision"] != self.revision {
            return Err(REVISION);
        }
        change_job(&mut doc, &self.job, apply)?;
        save_project(&self.root, &doc)
    }
}

fn save_project(root: &Path, doc: &Value) -> Result<(), Failure> {
    crate::workspace::write_json(&root.join("project.json"), doc).map_err(|_| WRITE_FAILED)
}

fn check_version(doc: &Value, version: u64) -> Result<(), Failure> {
    if doc["revision"] != version {
        return Err(REVISION);
    }
    if doc["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .any(active_job)
    {
        return Err(BUSY);
    }
    Ok(())
}

fn active_job(row: &Value) -> bool {
    matches!(row["state"].as_str(), Some("running" | "unknown"))
}

fn change_job(
    doc: &mut Value,
    id: &str,
    apply: impl FnOnce(&mut Value, &mut Value) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let index = doc["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .position(|row| row["id"] == id && active_job(row))
        .ok_or(BUSY)?;
    let mut row = doc["jobs"][index].clone();
    apply(doc, &mut row)?;
    doc["jobs"][index] = row;
    doc["updatedAt"] = json!(crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?);
    Ok(())
}

fn finish(
    doc: &mut Value,
    row: &mut Value,
    state: &str,
    detail: Option<&str>,
    edited: bool,
) -> Result<(), Failure> {
    row["state"] = json!(state);
    row["finishedAt"] = json!(crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?);
    let fields = doc.as_object_mut().ok_or(INVALID)?;
    fields.remove("error");
    row.as_object_mut().ok_or(INVALID)?.remove("error");
    if edited {
        fields.remove("approval");
        doc["revision"] = json!(doc["revision"].as_u64().ok_or(INVALID)? + 1);
        if state == "unknown" {
            row["recoveryRevision"] = doc["revision"].clone();
        }
    }
    doc["status"] =
        if state == "complete" && row["kind"] == "chat" && row["previousStatus"].is_string() {
            row["previousStatus"].clone()
        } else if state == "complete" {
            json!("planned")
        } else {
            json!(if state == "unknown" {
                "unknown"
            } else {
                "failed"
            })
        };
    if let Some(detail) = detail {
        doc["error"] = json!(detail);
        row["error"] = json!(detail);
    }
    Ok(())
}

fn recover(backend: &Backend, project: &str, id: &str, version: u64) -> Result<Value, Failure> {
    let (owner, owner_identity) = writable_project(backend, project)?;
    let root = owner.join("video").join(id);
    let root_identity = directory_identity(&root)?;
    let initial = document(&root, project, id)?;
    if initial["revision"] != version {
        return Err(REVISION);
    }
    if initial["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .rev()
        .find(|row| active_job(row))
        .is_some_and(|row| row["kind"] == "voice")
    {
        return voice::recover(backend, project, id, version);
    }
    let _execution = locking::execution(&root)?;
    let _lock = locking::acquire(&root)?;
    let mut doc = document(&root, project, id)?;
    if doc["revision"] != version {
        return Err(REVISION);
    }
    let Some(row) = doc["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .rev()
        .find(|row| active_job(row))
        .cloned()
    else {
        return Ok(doc);
    };
    if row["revision"] != version && row["recoveryRevision"] != version {
        return Err(REVISION);
    }
    let job = row["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or(INVALID)?;
    if row["kind"] == "render" {
        locking::assert_legacy_render_settled(&root)?;
        if jobs::recover_render(backend, &root, &mut doc, job)? {
            verify_project(backend, project, &owner, &owner_identity)?;
            if !same_directory(&root, &root_identity)? {
                return Err(NOT_WRITABLE);
            }
            save_project(&root, &doc)?;
            return Ok(doc);
        }
    }
    if row["kind"] == "voice" {
        return Err(BUSY);
    }
    let pending = if matches!(row["kind"].as_str(), Some("chat" | "plan" | "image")) {
        recover_result(backend, &root, &row, job)?
    } else {
        None
    };
    let adopted = if let Some((thread, turn)) = pending {
        let mut candidate = doc.clone();
        let applied = change_job(&mut candidate, job, |doc, row| {
            row["threadId"] = json!(thread);
            row["turnId"] = turn["id"].clone();
            row["modelCompleted"] = json!(true);
            if turn["status"] != "completed" {
                return finish(
                    doc,
                    row,
                    "failed",
                    Some(NO_RESULT.1),
                    row["kind"] == "image",
                );
            }
            let complete = match row["kind"].as_str() {
                Some("plan") => {
                    visual::apply_plan(doc, visual::text(&turn)?)?;
                    true
                }
                Some("chat") => {
                    visual::text(&turn)?;
                    true
                }
                Some("image") => visual::recover_image(backend, &root, doc, row, &thread, &turn)?,
                _ => return Err(INVALID),
            };
            finish(
                doc,
                row,
                if complete { "complete" } else { "failed" },
                (!complete).then_some("已核对原请求并保留成品，可继续制作缺少的镜头"),
                row["kind"] != "chat",
            )
        });
        if let Err((status, message)) = applied {
            let image_adoption = row["kind"] == "image" && row["stage"].is_null();
            if image_adoption && (status, message) != NO_RESULT
                || !matches!(status, StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND)
            {
                return Err((status, message));
            }
            change_job(&mut doc, job, |doc, row| {
                row["threadId"] = json!(thread);
                row["turnId"] = turn["id"].clone();
                row["modelCompleted"] = json!(true);
                finish(doc, row, "failed", Some(message), row["kind"] == "image")
            })?;
        } else {
            doc = candidate;
        }
        true
    } else {
        false
    };
    if !adopted {
        change_job(&mut doc, job, |doc, row| {
            finish(
                doc,
                row,
                "failed",
                Some("原任务已中断，已保留可用素材"),
                row["kind"] == "image",
            )
        })?;
    }
    verify_project(backend, project, &owner, &owner_identity)?;
    if !same_directory(&root, &root_identity)? {
        return Err(NOT_WRITABLE);
    }
    save_project(&root, &doc)?;
    Ok(doc)
}

fn recover_result(
    backend: &Backend,
    root: &Path,
    row: &Value,
    job: &str,
) -> Result<Option<(String, Value)>, Failure> {
    let stage = matches!(
        row["stage"].as_str(),
        Some("drawing-parts" | "character-layers")
    );
    let image = row["kind"] == "image";
    let purpose = if image && !stage { "image" } else { "creation" };
    let request = if let Some(id) = row["modelRequestId"].as_str() {
        let expected = if image {
            let shot = row["shotId"]
                .as_str()
                .filter(|id| is_thread_id(id))
                .ok_or(INVALID)?;
            if stage {
                format!("{job}:parts:{shot}")
            } else {
                format!("{job}:{shot}")
            }
        } else {
            job.to_owned()
        };
        if id != expected || row["modelPurpose"] != purpose {
            return Err(INVALID);
        }
        expected
    } else if image {
        let Some(shot) = row["shotId"].as_str().filter(|id| is_thread_id(id)) else {
            return if row["submitted"] == true {
                Err(UNKNOWN)
            } else {
                Ok(None)
            };
        };
        if stage {
            format!("{job}:parts:{shot}")
        } else {
            format!("{job}:{shot}")
        }
    } else {
        job.to_owned()
    };
    let response = native::recover(backend, root, purpose, &request)?;
    if let Some((thread, turn)) = &response {
        if row["threadId"].as_str().is_some_and(|id| id != thread)
            || row["turnId"].as_str().is_some_and(|id| turn["id"] != id)
        {
            return Err(INVALID);
        }
    } else if row["submitted"] == true {
        return Err(UNKNOWN);
    }
    Ok(response)
}
