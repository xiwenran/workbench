use super::*;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

mod minimax;
use minimax::{directory, sha, write_json, Clip, RATE, VOICE};

const MODEL: &str = "speech-2.8-turbo";
const UNSURE: Failure = (
    StatusCode::CONFLICT,
    "上一笔配音结果待核对，请先查看平台记录。",
);
const QUOTE: Failure = (StatusCode::CONFLICT, "配音费用确认已失效，请重新核对。");
const CACHE_CHANGED: Failure = (
    StatusCode::CONFLICT,
    "已报价的配音缓存发生变化，请重新确认费用。",
);
const CONNECT: Failure = (
    StatusCode::SERVICE_UNAVAILABLE,
    "当前入口尚未连接本人音色，请先导入旁白。",
);
const REQUEST: Failure = (
    StatusCode::BAD_GATEWAY,
    "本次配音结果待核对，请先查看平台记录。",
);
const CANCELLED: Failure = (StatusCode::CONFLICT, "配音任务已停止。");
const LIMIT: Failure = (StatusCode::BAD_REQUEST, "配音文稿为空或超出本次制作限制。");

static QUOTES: LazyLock<Mutex<HashMap<String, Quote>>> = LazyLock::new(Default::default);

struct Quote {
    scope: Scope,
    clips: Vec<Vec<Clip>>,
    emotion: String,
    max_cents: u64,
    activation_fee_included: bool,
    expires: Instant,
    data: Value,
}

#[derive(PartialEq, Eq)]
struct Scope {
    app_data: PathBuf,
    root: PathBuf,
    owner: (u64, u64),
    video: (u64, u64),
    project: String,
    id: String,
    revision: u64,
    script: String,
}

struct Context {
    owner: PathBuf,
    owner_identity: Identity,
    identity: Identity,
    root: PathBuf,
    state: PathBuf,
    project: String,
    id: String,
    revision: u64,
}

impl Context {
    fn load(backend: &Backend, project: &str, id: &str, revision: u64) -> Result<Self, Failure> {
        let (owner, owner_identity) = writable_project(backend, project)?;
        let root = owner.join("video").join(id);
        Ok(Self {
            identity: directory_identity(&root)?,
            state: directory(&backend.engine.app_data, "video-speech")?,
            owner,
            owner_identity,
            root,
            project: project.into(),
            id: id.into(),
            revision,
        })
    }

    fn document(&self) -> Result<Value, Failure> {
        let saved = document(&self.root, &self.project, &self.id)?;
        if saved["revision"] != self.revision {
            return Err(REVISION);
        }
        Ok(saved)
    }

    fn verify(&self, backend: &Backend) -> Result<(), Failure> {
        verify_project(backend, &self.project, &self.owner, &self.owner_identity)?;
        if !same_directory(&self.root, &self.identity)? {
            return Err(NOT_WRITABLE);
        }
        Ok(())
    }

    fn save(&self, backend: &Backend, document: &Value) -> Result<(), Failure> {
        self.verify(backend)?;
        write_json(&self.root, "project.json", document)
    }

    fn scope(&self, saved: &Value) -> Scope {
        Scope {
            app_data: self.state.clone(),
            root: self.root.clone(),
            owner: (self.owner_identity.device, self.owner_identity.inode),
            video: (self.identity.device, self.identity.inode),
            project: self.project.clone(),
            id: self.id.clone(),
            revision: self.revision,
            script: sha(saved["shots"].to_string().as_bytes()),
        }
    }
}

pub(in crate::backend::videos) async fn handle(
    backend: Arc<Backend>,
    id: String,
    quote_only: bool,
    incoming: Incoming,
) -> Response<Body> {
    let body = match Limited::new(incoming, 4096).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "配音参数过大"),
    };
    let runtime = tokio::runtime::Handle::current();
    match tokio::task::spawn_blocking(move || {
        let input: Value = serde_json::from_slice(&body).map_err(|_| BAD_INPUT)?;
        let project = input["projectId"]
            .as_str()
            .filter(|s| is_thread_id(s))
            .ok_or(BAD_INPUT)?;
        let revision = revision(input["revision"].as_u64())?;
        let context = Context::load(&backend, project, &id, revision)?;
        if quote_only {
            let emotion = emotion(input.get("emotion").unwrap_or(&json!("auto")))?.to_owned();
            quote(&backend, &context, &emotion)
        } else {
            let task = prepare(&backend, context, &input["confirmation"])?;
            let started = task.started.clone();
            runtime.spawn_blocking(move || task.run(&backend));
            Ok(started)
        }
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err((status, message))) => error(status, message),
        Err(_) => error(WRITE_FAILED.0, WRITE_FAILED.1),
    }
}

fn emotion(value: &Value) -> Result<&str, Failure> {
    value
        .as_str()
        .filter(|e| matches!(*e, "auto" | "calm"))
        .ok_or(BAD_INPUT)
}

fn idle(saved: &Value) -> Result<(), Failure> {
    if saved["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .any(|job| matches!(job["state"].as_str(), Some("running" | "unknown")))
    {
        return Err(BUSY);
    }
    Ok(())
}

fn quote(backend: &Backend, context: &Context, emotion: &str) -> Result<Value, Failure> {
    let _state_lock = locking::execution(&context.state)?;
    let _lock = locking::acquire(&context.root)?;
    let saved = context.document()?;
    idle(&saved)?;
    context.verify(backend)?;
    minimax::assert_settled(&context.state)?;
    let mut prepared = build_quote(context.scope(&saved), &saved, emotion)?;
    if prepared.data["uncachedPhrases"]
        .as_u64()
        .unwrap_or_default()
        > 0
        && (!cfg!(target_os = "macos") || !backend.production)
    {
        prepared.data["unavailableReason"] = json!(CONNECT.1);
    }
    let data = prepared.data.clone();
    let mut quotes = QUOTES.lock().map_err(|_| BUSY)?;
    quotes.retain(|_, quote| quote.expires > Instant::now());
    if quotes.len() >= 100 {
        let oldest = quotes
            .iter()
            .min_by_key(|(_, quote)| quote.expires)
            .map(|(id, _)| id.clone())
            .ok_or(BUSY)?;
        quotes.remove(&oldest);
    }
    quotes.insert(data["id"].as_str().ok_or(QUOTE)?.to_owned(), prepared);
    Ok(data)
}

fn build_quote(scope: Scope, saved: &Value, emotion: &str) -> Result<Quote, Failure> {
    let narrations = saved["shots"]
        .as_array()
        .filter(|shots| !shots.is_empty())
        .ok_or(LIMIT)?;
    let mut units = 0;
    let mut total = 0;
    let mut chars = 0;
    let mut missing = HashSet::new();
    let mut clips = Vec::with_capacity(narrations.len());
    for shot in narrations {
        let text = shot["narration"].as_str().ok_or(LIMIT)?;
        chars += text.encode_utf16().count();
        if chars > 20_000 {
            return Err(LIMIT);
        }
        let phrases = minimax::split(text);
        if phrases.is_empty() {
            return Err(LIMIT);
        }
        let mut shot_clips = Vec::new();
        for text in phrases {
            let clip = Clip::new(&scope.root, emotion, text)?;
            if !clip.was_cached && missing.insert(clip.key.clone()) {
                units += clip
                    .text
                    .chars()
                    .map(|c| {
                        if ('\u{3400}'..='\u{9fff}').contains(&c) {
                            2
                        } else {
                            c.len_utf16() as u64
                        }
                    })
                    .sum::<u64>();
            }
            total += 1;
            shot_clips.push(clip);
        }
        clips.push(shot_clips);
    }
    let first_fee = if missing.is_empty() || minimax::activated(&scope.app_data)? {
        0
    } else {
        990
    };
    let max_cents = first_fee + units.div_ceil(50);
    let expires = Instant::now() + Duration::from_secs(600);
    let expires_at = (time::OffsetDateTime::now_utc() + time::Duration::minutes(10))
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| WRITE_FAILED)?;
    let data = json!({"id":Uuid::new_v4().to_string(),"label":"本人音色 · Turbo","model":MODEL,
        "emotion":emotion,"maxRmb":max_cents as f64/100.0,"firstUseFeeRmb":first_fee as f64/100.0,
        "textFeeRmb":units as f64/5000.0,"uncachedPhrases":missing.len(),"totalPhrases":total,
        "expiresAt":expires_at,"priceChecked":"2026-12-01"});
    Ok(Quote {
        scope,
        clips,
        emotion: emotion.into(),
        max_cents,
        activation_fee_included: first_fee > 0,
        expires,
        data,
    })
}

struct Task {
    context: Context,
    started: Value,
    quote: Quote,
    id: String,
    allow_paid: bool,
    cancelled: Arc<AtomicBool>,
    _state: locking::OwnedLock,
    _execution: locking::OwnedLock,
}

fn prepare(backend: &Backend, context: Context, confirmation: &Value) -> Result<Task, Failure> {
    let _state = locking::execution(&context.state)?;
    let _execution = locking::execution(&context.root)?;
    let _lock = locking::acquire(&context.root)?;
    let mut saved = context.document()?;
    idle(&saved)?;
    minimax::assert_settled(&context.state)?;
    let quote_id = confirmation["quoteId"]
        .as_str()
        .filter(|s| is_thread_id(s))
        .ok_or(QUOTE)?;
    let emotion = emotion(&confirmation["emotion"])?;
    let limit = confirmation["approvedMaxRmb"]
        .as_f64()
        .filter(|n| n.is_finite())
        .ok_or(QUOTE)?;
    let mut quotes = QUOTES.lock().map_err(|_| BUSY)?;
    let quote = quotes.get(quote_id).ok_or(QUOTE)?;
    verify_confirmation(quote, &context.scope(&saved), emotion, limit)?;
    let paid = quote.clips.iter().flatten().try_fold(false, |paid, clip| {
        let missing = clip.read()?.is_none();
        if clip.was_cached && missing {
            return Err(CACHE_CHANGED);
        }
        Ok(paid || missing)
    })?;
    if paid && (!cfg!(target_os = "macos") || !backend.production) {
        return Err(CONNECT);
    }
    // Activation was part of the confirmed quote. Stop before any platform call if it no longer holds.
    if paid && !quote.activation_fee_included && !minimax::activated(&context.state)? {
        return Err(CACHE_CHANGED);
    }
    let id = Uuid::new_v4().to_string();
    let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
    saved["jobs"].as_array_mut().ok_or(INVALID)?.push(json!({
        "id":id,"kind":"voice","state":"running","revision":context.revision,
        "startedAt":now,"voiceQuoteId":quote_id
    }));
    saved["status"] = json!("making_audio");
    saved["updatedAt"] = json!(now);
    saved.as_object_mut().ok_or(INVALID)?.remove("error");
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut active = backend.video_tasks.lock().map_err(|_| BUSY)?;
    if active.contains_key(&(context.project.clone(), context.id.clone())) {
        return Err(BUSY);
    }
    context.save(backend, &saved)?;
    let quote = quotes.remove(quote_id).ok_or(QUOTE)?;
    active.insert(
        (context.project.clone(), context.id.clone()),
        Arc::clone(&cancelled),
    );
    Ok(Task {
        context,
        started: saved,
        quote,
        id,
        allow_paid: paid,
        cancelled,
        _state,
        _execution,
    })
}

fn verify_confirmation(
    quote: &Quote,
    scope: &Scope,
    emotion: &str,
    limit: f64,
) -> Result<(), Failure> {
    if quote.expires <= Instant::now()
        || &quote.scope != scope
        || quote.emotion != emotion
        || quote.max_cents as f64 / 100.0 != limit
    {
        return Err(QUOTE);
    }
    Ok(())
}

fn finish_error(saved: &mut Value, index: usize, failure: Failure, unknown: bool) {
    saved["jobs"][index]["state"] = json!(if unknown {
        "unknown"
    } else if failure == CANCELLED {
        "cancelled"
    } else {
        "failed"
    });
    saved["jobs"][index]["error"] = json!(failure.1);
    saved["status"] = json!(if unknown { "unknown" } else { "failed" });
    saved["error"] = json!(failure.1);
}

pub(in crate::backend::videos) fn recover(
    backend: &Backend,
    project: &str,
    id: &str,
    revision: u64,
) -> Result<Value, Failure> {
    let context = Context::load(backend, project, id, revision)?;
    let _state = locking::execution(&context.state)?;
    let _execution = locking::execution(&context.root)?;
    let _lock = locking::acquire(&context.root)?;
    let mut saved = context.document()?;
    let index = saved["jobs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .rposition(|j| {
            j["kind"] == "voice" && matches!(j["state"].as_str(), Some("running" | "unknown"))
        })
        .ok_or(BUSY)?;
    if saved["jobs"][index]["revision"] != revision {
        return Err(REVISION);
    }
    minimax::assert_settled(&context.state)?;
    if saved["jobs"][index]["state"] == "unknown" {
        // Absence of a receipt cannot settle a request from another execution profile.
        return Err(UNSURE);
    }
    let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
    saved["updatedAt"] = json!(now);
    saved["jobs"][index]["finishedAt"] = json!(now);
    finish_error(
        &mut saved,
        index,
        (
            StatusCode::CONFLICT,
            "制作已中断，已有完整缓存会在下次制作时核验复用。",
        ),
        false,
    );
    context.save(backend, &saved)?;
    Ok(saved)
}

impl Task {
    fn stopping(&self, backend: &Backend) -> bool {
        self.cancelled.load(Ordering::Acquire) || backend.closing.load(Ordering::Acquire)
    }

    fn run(self, backend: &Backend) {
        let mut provider = minimax::Provider::new(backend.engine.runtime.resources());
        let mut used = false;
        let result = self.generate(
            &mut provider,
            || {
                self.context.verify(backend)?;
                let saved = self.context.document()?;
                if self.context.scope(&saved) != self.quote.scope {
                    return Err(REVISION);
                }
                Ok(())
            },
            || self.stopping(backend),
            &mut used,
        );
        let unknown = minimax::assert_settled(&self.context.state).is_err();
        if let Err(err) = self.finish(backend, result, used, unknown) {
            eprintln!("配音任务无法写入终态：{}", err.1);
        }
        if let Ok(mut active) = backend.video_tasks.lock() {
            active.remove(&(self.context.project.clone(), self.context.id.clone()));
        }
    }

    fn generate(
        &self,
        provider: &mut impl minimax::Transport,
        verify: impl Fn() -> Result<(), Failure>,
        stopping: impl Fn() -> bool,
        used: &mut bool,
    ) -> Result<Audio, Failure> {
        let context = &self.context;
        verify()?;
        let relative = format!("speech/output/{}", self.id);
        let path = directory(&context.root, &relative)?;
        let mut wave = minimax::Wave::open(&path)?;
        let mut captions = Vec::new();
        let mut shot_seconds = Vec::new();
        let mut requested = HashSet::new();
        for clips in &self.quote.clips {
            let before = wave.duration();
            for clip in clips {
                if stopping() {
                    return Err(CANCELLED);
                }
                verify()?;
                let pcm = match clip.read()? {
                    Some(pcm) => pcm,
                    None if clip.was_cached || !self.allow_paid => return Err(CACHE_CHANGED),
                    None => {
                        if !requested.insert(&clip.key)
                            || ((*used || !self.quote.activation_fee_included)
                                && !minimax::activated(&context.state)?)
                        {
                            return Err(CACHE_CHANGED);
                        }
                        if !*used {
                            provider.prepare(&stopping)?;
                        }
                        if stopping() {
                            return Err(CANCELLED);
                        }
                        verify()?;
                        let pcm = self.synthesize(clip, &mut |payload, run| {
                            provider.request(payload, run, &stopping)
                        })?;
                        *used = true;
                        pcm
                    }
                };
                let start = wave.duration();
                wave.append(&pcm)?;
                captions.push(json!({"start":start,"end":wave.duration(),"text":clip.text}));
            }
            shot_seconds.push(wave.duration() - before);
        }
        let duration = wave.duration();
        let (checksum, bytes) = wave.finish()?;
        check_timing(&self.started, duration)?;
        let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
        let asset_id = Uuid::new_v4().to_string();
        let asset = json!({"id":asset_id,"kind":"audio","path":format!("{relative}/voice.wav"),
            "sha256":checksum,"bytes":bytes,"createdAt":now});
        write_json(
            &path,
            "alignment.json",
            &json!({"provider":"minimax","voiceId":VOICE,"model":MODEL,
            "emotion":self.quote.emotion,"sampleRate":RATE,"duration":duration,"captions":captions,
            "shotSeconds":shot_seconds,"quote":self.quote.data}),
        )?;
        Ok(Audio {
            asset,
            captions,
            shot_seconds,
        })
    }

    fn synthesize(
        &self,
        clip: &Clip,
        request: &mut impl FnMut(&str, &Path) -> Result<minimax::Reply, Failure>,
    ) -> Result<Vec<u8>, Failure> {
        let state = &self.context.state;
        let run = directory(state, &format!("runs/{}", Uuid::new_v4()))?;
        let mut receipt = json!({"voiceId":VOICE,"quoteId":self.quote.data["id"],"cacheKey":clip.key,
            "status":"request_inflight","createdAt":crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?,
            "projectId":self.context.project,"videoId":self.context.id,"revision":self.context.revision,"jobId":self.id});
        write_json(&run, "receipt.json", &receipt)?;
        let result = (|| {
            let reply = request(&minimax::payload(clip, &self.quote.emotion), &run)?;
            clip.save(&reply.pcm)?;
            minimax::activate(state)?;
            receipt["status"] = json!("complete");
            if let Some(trace) = reply.trace {
                receipt["traceId"] = json!(trace);
            }
            write_json(&run, "receipt.json", &receipt)?;
            Ok::<_, Failure>(reply.pcm)
        })();
        if result.is_err() {
            receipt["status"] = json!("unknown");
            let _ = write_json(&run, "receipt.json", &receipt);
            return Err(REQUEST);
        }
        result
    }

    fn finish(
        &self,
        backend: &Backend,
        result: Result<Audio, Failure>,
        used: bool,
        unknown: bool,
    ) -> Result<(), Failure> {
        let context = &self.context;
        let _lock = (0..40)
            .find_map(|_| match locking::acquire(&context.root) {
                Err((StatusCode::CONFLICT, _)) => {
                    std::thread::sleep(Duration::from_millis(20));
                    None
                }
                result => Some(result),
            })
            .ok_or(BUSY)??;
        let mut saved = context.document()?;
        let index = saved["jobs"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .position(|job| {
                job["id"] == self.id
                    && job["state"] == "running"
                    && job["voiceQuoteId"] == self.quote.data["id"]
            })
            .ok_or(BUSY)?;
        if context.scope(&saved) != self.quote.scope {
            return Err(REVISION);
        }
        let now = crate::workspace::timestamp().map_err(|_| WRITE_FAILED)?;
        saved["updatedAt"] = json!(now);
        saved["jobs"][index]["finishedAt"] = json!(now);
        saved["jobs"][index]["submitted"] = json!(used || unknown);
        match result {
            Ok(audio) if !unknown && !self.stopping(backend) => {
                let shots = saved["shots"].as_array_mut().ok_or(INVALID)?;
                let script: Vec<Value> =
                    shots.iter().map(|shot| shot["narration"].clone()).collect();
                for (shot, seconds) in shots.iter_mut().zip(audio.shot_seconds) {
                    shot["seconds"] = json!(seconds);
                }
                saved["audioScriptSha256"] = json!(sha(serde_json::to_string(&script)
                    .map_err(|_| INVALID)?
                    .as_bytes()));
                saved["audioAssetId"] = audio.asset["id"].clone();
                saved["assets"]
                    .as_array_mut()
                    .ok_or(INVALID)?
                    .push(audio.asset);
                saved["captions"] = json!(audio.captions);
                saved["revision"] = json!(context.revision + 1);
                saved["status"] = json!("ready");
                saved["jobs"][index]["state"] = json!("complete");
                saved["jobs"][index]["modelCompleted"] = json!(true);
                saved.as_object_mut().ok_or(INVALID)?.remove("approval");
                saved.as_object_mut().ok_or(INVALID)?.remove("error");
            }
            result => finish_error(
                &mut saved,
                index,
                if unknown {
                    REQUEST
                } else {
                    result.err().unwrap_or(CANCELLED)
                },
                unknown,
            ),
        }
        context.save(backend, &saved)
    }
}

struct Audio {
    asset: Value,
    captions: Vec<Value>,
    shot_seconds: Vec<f64>,
}

fn check_timing(saved: &Value, duration: f64) -> Result<(), Failure> {
    for (list, end) in [
        ("drawingActions", "sceneEnd"),
        ("drawingLabels", "end"),
        ("drawingOverlays", "end"),
    ] {
        if let Some(entries) = saved.get(list) {
            if entries.as_array().ok_or(INVALID)?.iter().any(|entry| {
                !entry[end]
                    .as_f64()
                    .is_some_and(|end| (0.0..=duration + 0.001).contains(&end))
            }) {
                return Err((
                    StatusCode::CONFLICT,
                    "原有手绘动作或字幕标注超出本次配音时长，请先核对时间轴。",
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(root: &Path) -> (Context, Value) {
        let root = dunce::canonicalize(root).unwrap();
        let owner = directory(&root, "owner").unwrap();
        let video = directory(&owner, "video/fixture").unwrap();
        let state = directory(&root, "voice-state").unwrap();
        let context = Context {
            owner_identity: directory_identity(&owner).unwrap(),
            identity: directory_identity(&video).unwrap(),
            root: video,
            owner,
            state,
            project: "project-fixture".into(),
            id: "video-fixture".into(),
            revision: 4,
        };
        (
            context,
            json!({"shots":[{"id":"shot-a","narration":"你好。你好。"},{"id":"shot-b","narration":"再见！"}]}),
        )
    }

    fn task(context: Context, saved: Value, quote: Quote) -> Task {
        let _state = locking::execution(&context.state).unwrap();
        let _execution = locking::execution(&context.root).unwrap();
        Task {
            context,
            started: saved,
            quote,
            id: Uuid::new_v4().to_string(),
            allow_paid: true,
            cancelled: Default::default(),
            _state,
            _execution,
        }
    }

    struct FixtureTransport {
        calls: usize,
        connected: usize,
        fail: bool,
    }

    impl minimax::Transport for FixtureTransport {
        fn prepare(&mut self, _: &dyn Fn() -> bool) -> Result<(), Failure> {
            self.connected += 1;
            Ok(())
        }

        fn request(
            &mut self,
            payload: &str,
            run: &Path,
            _: &dyn Fn() -> bool,
        ) -> Result<minimax::Reply, Failure> {
            self.calls += 1;
            let data: Value = serde_json::from_str(payload).unwrap();
            assert_eq!(data["model"], MODEL);
            assert_eq!(data["voice_setting"]["voice_id"], VOICE);
            assert_eq!(data["aigc_watermark"], false);
            assert_eq!(
                minimax::read_json(run, "receipt.json").unwrap().unwrap()["status"],
                "request_inflight"
            );
            if self.fail {
                return Err(REQUEST);
            }
            Ok(minimax::Reply {
                pcm: vec![0; RATE as usize],
                trace: Some("offline-fixture".into()),
            })
        }
    }

    #[test]
    fn original_quote_is_bound_and_paid_fixture_caches_equal_phrases() {
        let temp = tempfile::tempdir().unwrap();
        let (context, saved) = fixture(temp.path());
        let quote = build_quote(context.scope(&saved), &saved, "calm").unwrap();
        assert_eq!(quote.data["uncachedPhrases"], 2);
        assert_eq!(quote.data["totalPhrases"], 3);
        assert_eq!(quote.data["firstUseFeeRmb"], 9.9);
        let fee = quote.data["maxRmb"].as_f64().unwrap();
        assert_eq!(fee, 9.91);
        assert!(verify_confirmation(&quote, &context.scope(&saved), "calm", fee).is_ok());
        assert_eq!(
            verify_confirmation(&quote, &context.scope(&saved), "auto", fee),
            Err(QUOTE)
        );
        assert_eq!(
            verify_confirmation(&quote, &context.scope(&saved), "calm", fee - 0.01),
            Err(QUOTE)
        );
        assert_eq!(
            verify_confirmation(&quote, &context.scope(&saved), "calm", fee + 0.01),
            Err(QUOTE)
        );
        let mut changed = context.scope(&saved);
        changed.revision += 1;
        assert_eq!(
            verify_confirmation(&quote, &changed, "calm", fee),
            Err(QUOTE)
        );
        let mut changed = context.scope(&saved);
        changed.id = "other-fixture".into();
        assert_eq!(
            verify_confirmation(&quote, &changed, "calm", fee),
            Err(QUOTE)
        );
        let mut changed = context.scope(&saved);
        changed.project = "other-project-fixture".into();
        assert_eq!(
            verify_confirmation(&quote, &changed, "calm", fee),
            Err(QUOTE)
        );
        let mut changed = context.scope(&saved);
        changed.script = sha(b"modified");
        assert_eq!(
            verify_confirmation(&quote, &changed, "calm", fee),
            Err(QUOTE)
        );

        let task = task(context, saved.clone(), quote);
        let mut provider = FixtureTransport {
            calls: 0,
            connected: 0,
            fail: false,
        };
        let mut used = false;
        let audio = task
            .generate(&mut provider, || Ok(()), || false, &mut used)
            .unwrap();
        assert!(used);
        assert_eq!((provider.connected, provider.calls), (1, 2));
        assert_eq!(
            audio.captions,
            vec![
                json!({"start":0.0,"end":0.5,"text":"你好。"}),
                json!({"start":0.5,"end":1.0,"text":"你好。"}),
                json!({"start":1.0,"end":1.5,"text":"再见！"})
            ]
        );
        assert_eq!(audio.shot_seconds, vec![1.0, 0.5]);
        let wav = fs::read(
            task.context
                .root
                .join(audio.asset["path"].as_str().unwrap()),
        )
        .unwrap();
        assert_eq!(&wav[..12], b"RIFF\x24\x77\x01\x00WAVE");
        assert_eq!(audio.asset["sha256"], sha(&wav));
        assert!(minimax::assert_settled(&task.context.state).is_ok());
        let cached = build_quote(task.context.scope(&saved), &saved, "calm").unwrap();
        assert_eq!(cached.max_cents, 0);
        assert_eq!(cached.data["uncachedPhrases"], 0);
        assert!(minimax::activated(&task.context.state).unwrap());
    }

    #[test]
    fn unknown_request_blocks_later_quotes_even_with_cached_siblings() {
        let temp = tempfile::tempdir().unwrap();
        let (context, saved) = fixture(temp.path());
        let quote = build_quote(context.scope(&saved), &saved, "auto").unwrap();
        let task = task(context, saved, quote);
        let mut provider = FixtureTransport {
            calls: 0,
            connected: 0,
            fail: true,
        };
        let mut used = false;
        assert_eq!(
            task.generate(&mut provider, || Ok(()), || false, &mut used)
                .err(),
            Some(REQUEST)
        );
        assert_eq!(provider.calls, 1);
        assert_eq!(minimax::assert_settled(&task.context.state), Err(UNSURE));
        drop(task);
        let (context, _) = fixture(temp.path());
        assert_eq!(minimax::assert_settled(&context.state), Err(UNSURE));
    }

    #[test]
    fn cache_only_execution_never_acquires_a_provider_connection() {
        let temp = tempfile::tempdir().unwrap();
        let (context, saved) = fixture(temp.path());
        let quote = build_quote(context.scope(&saved), &saved, "auto").unwrap();
        let mut task = task(context, saved, quote);
        task.allow_paid = false;
        let mut provider = FixtureTransport {
            calls: 0,
            connected: 0,
            fail: false,
        };
        let mut used = false;
        assert_eq!(
            task.generate(&mut provider, || Ok(()), || false, &mut used)
                .err(),
            Some(CACHE_CHANGED)
        );
        assert_eq!((provider.connected, provider.calls), (0, 0));
    }
}

#[cfg(test)]
pub(in crate::backend::videos) fn check_routes(
    call: &(impl Fn(&str, &str, &str, &str) -> Vec<u8> + Sync),
    headers: &str,
    business: &Value,
) {
    let project = business["id"].as_str().unwrap();
    let owner = Path::new(business["path"].as_str().unwrap());
    let id = Uuid::new_v4().to_string();
    let root = directory(owner, &format!("video/{id}")).unwrap();
    let document = json!({"version":1,"id":id,"projectId":project,"revision":4,
        "title":"离线配音项目","template":"handdraw","ratio":"16:9","targetSeconds":30,
        "status":"planned","jobs":[],"assets":[],"captions":[],"outputs":[],
        "shots":[{"id":Uuid::new_v4().to_string(),"narration":"离线验证。"}]});
    write_json(&root, "project.json", &document).unwrap();
    // The key is derived by the Electron adapter's JSON.stringify and SHA-256 contract.
    let key = "07973ab6f4bef8b2d12490ab487eeaca13dea25d0166520908309648996b1089";
    let cache = directory(&root, &format!("speech/minimax-cache/{key}")).unwrap();
    let pcm = vec![0; RATE as usize];
    fs::write(cache.join("voice.pcm"), &pcm).unwrap();
    write_json(
        &cache,
        "receipt.json",
        &json!({"key":key,"sha256":sha(&pcm),"samples":pcm.len()/2}),
    )
    .unwrap();
    let voice = format!("/api/videos/{id}/voice");
    let quote = format!("{voice}/quote");
    let post = |path: &str, input: &Value| call("POST", path, headers, &input.to_string());
    let parse = |response: Vec<u8>| -> Value {
        let text = String::from_utf8(response).unwrap();
        assert!(text.starts_with("HTTP/1.1 200"), "{text}");
        serde_json::from_str(text.split_once("\r\n\r\n").unwrap().1).unwrap()
    };
    let price = parse(post(
        &quote,
        &json!({"projectId":project,"revision":4,"emotion":"auto"}),
    ));
    assert_eq!(price["maxRmb"], 0.0);
    assert_eq!(price["uncachedPhrases"], 0);
    let input = |revision: u64, emotion: &str| {
        json!({"projectId":project,"revision":revision,
        "confirmation":{"quoteId":price["id"],"approvedMaxRmb":0,"emotion":emotion}})
    };
    assert!(post(&voice, &input(4, "calm")).starts_with(b"HTTP/1.1 409"));
    assert!(post(&voice, &input(5, "auto")).starts_with(b"HTTP/1.1 409"));
    assert_eq!(
        parse(post(&voice, &input(4, "auto")))["status"],
        "making_audio"
    );
    let get = format!("/api/videos/{id}?projectId={project}");
    let started = Instant::now();
    let completed = loop {
        let saved = parse(call("GET", &get, headers, ""));
        if saved["status"] != "making_audio" {
            break saved;
        }
        assert!(started.elapsed() < Duration::from_secs(3));
        std::thread::sleep(Duration::from_millis(25));
    };
    assert_eq!(completed["status"], "ready", "{completed}");
    assert_eq!(completed["jobs"][0]["state"], "complete");
    assert_eq!(completed["jobs"][0]["submitted"], false);
    assert_eq!(completed["revision"], 5);
    assert_eq!(
        completed["captions"],
        json!([{"start":0.0,"end":0.5,"text":"离线验证。"}])
    );
    assert!(post(&voice, &input(5, "auto")).starts_with(b"HTTP/1.1 409"));
    let asset = completed["audioAssetId"].as_str().unwrap();
    let url = format!("/api/videos/{id}/media/{asset}?projectId={project}");
    assert!(call("GET", &url, headers, "").starts_with(b"HTTP/1.1 200"));
}
