use super::{
    body_json, feishu, plan_file, respond, saved_authorization, verify_scope, Facts, Key, Phase,
    Plan, PlanRow, Platform, ProjectAnchor, Store,
};
use crate::backend::{
    publishing::{
        schedule_scan::attempt::{
            check_retry_basis, submit_checked, submit_new_round, submit_receipted, FinalOutcome,
            RetryEvidence, RetryRound, Snapshot, State, WireReceipt,
        },
        yixiaoer::{
            receipts::{lookup_recovery, Recovery},
            submission::{
                approved_card, selected_tags, ApprovedCard, MusicChoice, Sender, SubmissionReceipt,
            },
        },
    },
    Backend, Body,
};
use hyper::{body::Incoming, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{cell::RefCell, sync::Arc};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

#[derive(Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::publishing) struct Submit {
    pub(super) project_id: String,
    pub(super) id: String,
    pub(super) record_id: String,
    pub(super) platform: String,
    pub(super) dispatch_fingerprint: Option<String>,
    pub(super) confirmed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) approved_music: Option<MusicChoice>,
}

#[allow(dead_code)]
pub(in crate::backend::publishing) fn conversation_preview(
    backend: &Backend,
    project: &str,
    preparation: &str,
    record: &str,
    platform: &str,
    alive: &impl Fn() -> Result<(), String>,
) -> Result<(Value, Submit), String> {
    schedule_preview(backend, project, preparation, record, platform, true, alive)
}

pub(super) fn schedule_preview(
    backend: &Backend,
    project: &str,
    preparation: &str,
    record: &str,
    platform: &str,
    future_only: bool,
    alive: &impl Fn() -> Result<(), String>,
) -> Result<(Value, Submit), String> {
    let mut input = Submit {
        project_id: project.into(),
        id: preparation.into(),
        record_id: record.into(),
        platform: platform.into(),
        dispatch_fingerprint: None,
        confirmed: None,
        approved_music: None,
    };
    let mut view = submit(backend, input.clone(), false, alive)?;
    let time = view["publishTime"]
        .as_str()
        .and_then(|raw| OffsetDateTime::parse(raw, &Rfc3339).ok())
        .ok_or("原任务缺少有效发布时间")?;
    if future_only && time <= OffsetDateTime::now_utc() {
        return Err("排期确认须使用未来的原发布时间".into());
    }
    let digest = view
        .as_object_mut()
        .and_then(|fields| fields.remove("dispatchFingerprint"))
        .and_then(|value| value.as_str().map(str::to_owned))
        .ok_or("发布确认摘要无法读取")?;
    if let Some(music) = view
        .as_object_mut()
        .and_then(|fields| fields.remove("approvedMusic"))
        .filter(|value| !value.is_null())
    {
        input.approved_music =
            Some(serde_json::from_value(music).map_err(|_| "发布预览的配乐选择无效")?);
    }
    input.dispatch_fingerprint = Some(digest);
    input.confirmed = Some(true);
    Ok((view, input))
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    body: Incoming,
    send: bool,
) -> Response<Body> {
    let request = match body_json::<Submit>(body).await {
        Ok(input) => input,
        Err(reply) => return reply,
    };
    respond("发布提交状态待核对", move || {
        submit(&backend, request, send, &|| Ok(()))
    })
    .await
}

fn fingerprint(
    plan: &Plan,
    row: &PlanRow,
    owner: (&str, &str, Option<&str>),
    music: Option<&MusicChoice>,
    product: Option<&ApprovedCard>,
) -> Result<String, String> {
    let bytes = if let Some(product) = product {
        serde_json::to_vec(&(plan, &row.key, owner, product))
    } else if let Some(music) = music {
        serde_json::to_vec(&(plan, &row.key, owner, music))
    } else {
        serde_json::to_vec(&(plan, &row.key, owner))
    }
    .map_err(|_| "发布确认摘要无法生成")?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

pub(super) fn submit(
    backend: &Backend,
    request: Submit,
    send: bool,
    schedule_is_current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    submit_inner(backend, request, send, false, schedule_is_current, None)
}

pub(super) fn submit_scheduled(
    backend: &Backend,
    request: Submit,
    schedule_is_current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    submit_inner(backend, request, true, true, schedule_is_current, None)
}

pub(super) fn retry_original(
    backend: &Backend,
    request: Submit,
    schedule_is_current: &impl Fn() -> Result<(), String>,
    before_new_post: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    if request.platform != "xiaohongshu" {
        return Err("原任务补发目前支持小红书蚁小二图文".into());
    }
    submit_inner(
        backend,
        request,
        true,
        false,
        schedule_is_current,
        Some(Box::new(before_new_post)),
    )
}

fn submit_inner(
    backend: &Backend,
    request: Submit,
    send: bool,
    scheduled: bool,
    schedule_is_current: &impl Fn() -> Result<(), String>,
    mut before_new_post: Option<Box<dyn FnOnce() -> Result<(), String> + '_>>,
) -> Result<Value, String> {
    let approved = request.dispatch_fingerprint.as_deref();
    let confirmed = if send {
        request.confirmed == Some(true) && approved.is_some_and(super::hex_digest)
    } else {
        request.confirmed.is_none() && approved.is_none()
    };
    if !confirmed
        || !super::is_thread_id(&request.project_id)
        || !super::is_thread_id(&request.id)
        || !super::valid_record_id(&request.record_id)
    {
        return Err("必须确认准备清单中所选的原图文任务".into());
    }
    let platform = super::platform(&request.platform)?;
    let anchor = ProjectAnchor::open(backend, &request.project_id).map_err(|(_, error)| error)?;
    let project = anchor.open_directory()?;
    let store = Store::open(&project, false)?.ok_or("准备清单不存在")?;
    let _dispatch = send
        .then(|| store.lock_named(&format!(".submission-{}.lock", request.id)))
        .transpose()?;
    let plan = plan_file(&store.dir, &request.project_id, &request.id)?.ok_or("准备清单不存在")?;
    let key = Key {
        platform: request.platform,
        record_id: request.record_id,
    };
    let row = plan
        .rows
        .iter()
        .find(|row| row.key == key)
        .ok_or("记录不在原准备清单")?;
    if plan.phase != Phase::MaterialsReady || row.channel != "蚁小二" {
        return Err("所选记录仍需准备素材或渠道不适用".into());
    }
    let materials = plan.materials.as_ref().ok_or("准备清单缺少素材回执")?;
    let original_plan = serde_json::to_value(&plan).map_err(|_| "准备清单无法核对")?;
    let (authorization, revision, mappings) = saved_authorization(&project)?;
    if !authorization[&key.platform]
        .as_array()
        .is_some_and(|names| names.iter().any(|value| value == &row.account))
        || mappings[&key.platform][&row.account] != row.account_id
    {
        return Err("原发布账号已撤销授权或换绑".into());
    }
    let (source_hash, generation) = feishu::current_scope_hash(backend, platform, &key.record_id)?;
    if source_hash != row.scope_hash {
        return Err("飞书原数据表已变化".into());
    }
    let current = || -> Result<(), String> {
        schedule_is_current()?;
        verify_scope(backend, &anchor, &request.project_id)?;
        store.current()?;
        let (hash, current_generation) =
            feishu::current_scope_hash(backend, platform, &key.record_id)?;
        if hash != source_hash || current_generation != generation {
            return Err("飞书连接已变化，请重新核对".into());
        }
        if saved_authorization(&project)?.1 != revision {
            return Err("发布账号授权已变化，请重新核对".into());
        }
        let live =
            plan_file(&store.dir, &request.project_id, &request.id)?.ok_or("准备清单已变化")?;
        if serde_json::to_value(live).map_err(|_| "准备清单无法核对")? != original_plan {
            return Err("准备清单已变化，请重新核对".into());
        }
        Ok(())
    };

    current()?;
    let batch = feishu::MediaBatch::open(backend, platform, std::slice::from_ref(&key.record_id))?;
    let facts = || Facts::open(&backend.engine.app_data, &project, &request.project_id);
    let recovering = before_new_post.is_some();
    let saved = |facts: &Facts| {
        facts.saved_receipt(
            &row.scope_hash,
            &key.platform,
            &key.record_id,
            &row.account_id,
            &row.account,
            Some(&request.id),
        )
    };
    let mut previous = if recovering { saved(&facts()?)? } else { None };
    if previous
        .as_ref()
        .is_some_and(|item| item.browser_origin.is_some())
    {
        return Err("原回执属于其他发布渠道，请核对原尝试".into());
    }
    let resuming_aborted = previous
        .as_ref()
        .is_some_and(|item| item.state == "aborted");
    let new_round = resolve_new_round(
        &facts()?,
        &batch.source,
        platform,
        &key.record_id,
        &row.scope_hash,
        recovering,
        previous.is_some(),
        resuming_aborted,
    )?;
    if new_round && send && !scheduled && !recovering {
        return Err("飞书已重设为待发布，请通过原排期队列发布新一轮".into());
    }
    let original = if previous.is_some() && !resuming_aborted {
        original_record(&batch.source, row)?
    } else {
        ready_record(&batch.source, row)?
    };
    let is_video = original["contentType"] == "视频";
    if send && platform == Platform::Douyin && !is_video && request.approved_music.is_none() {
        return Err("请先核对抖音图文的配乐预览".into());
    }
    let image_count = if is_video {
        materials.video_summary(platform, &key.record_id)?;
        0
    } else {
        materials.picture_count(platform, &key.record_id)?
    };
    let source_title = original["title"]
        .as_str()
        .filter(|title| !title.trim().is_empty())
        .ok_or("发布标题为空")?;
    let title = limited_title(source_title);
    let description = original["description"].as_str().ok_or("发布正文无效")?;
    let tags = original["tags"]
        .as_array()
        .ok_or("发布话题无效")?
        .iter()
        .map(|value| value.as_str().ok_or("发布话题无效"))
        .collect::<Result<Vec<_>, _>>()?;
    let tags = selected_tags(platform, source_title, &tags);
    let time = OffsetDateTime::parse(&row.publish_time, &Rfc3339).map_err(|_| "原发布时间无效")?;
    if send && time > OffsetDateTime::now_utc() {
        return Err("所选任务尚未到发布时间".into());
    }
    let digest = batch.legacy_content_hash(&key.record_id, source_title, description)?;
    let publish_time_ms = (time.unix_timestamp_nanos() / 1_000_000) as i64;
    let status_key = match platform {
        Platform::Xiaohongshu => "xiaohongshuStatus",
        Platform::Douyin => "douyinStatus",
    };
    let observed_version = original["serverModifiedTime"].as_i64();
    let snapshot = Snapshot {
        status: original[status_key]
            .as_str()
            .ok_or("飞书原发布状态不可核对")?,
        publish_time_ms,
        account_id: &row.account_id,
        account_name: &row.account,
        content_hash: &digest,
        observed_version,
        preparation_id: Some(&request.id),
    };
    let response = |receipt: Value| {
        json!({"projectId":request.project_id,"id":request.id,"recordId":key.record_id,
            "platform":key.platform,"receipt":receipt})
    };
    let mut recovered_without_attempt = None;
    let mut evidence = None;
    if recovering {
        if let Some(previous) = &previous {
            if previous.snapshot["contentHash"] != digest
                || previous.snapshot["publishTimeMs"] != publish_time_ms
            {
                return Err("飞书原发布内容或排期已变化，请重新核对".into());
            }
            if previous.state == "published" {
                return Ok(response(previous.view()));
            }
            if previous.state == "accepted" && !previous.sync["feishuWrite"].is_null() {
                return Ok(response(previous.view()));
            }
        }
        {
            let observed = lookup_recovery(
                backend,
                previous.as_ref().and_then(|item| item.task_id.as_deref()),
                &row.account_id,
                &row.account,
                source_title,
                previous
                    .as_ref()
                    .map_or(Some(publish_time_ms), |item| item.created_at),
                &current,
            )?;
            match observed {
                Recovery::Absent {
                    task_list_hash,
                    checked_at,
                } => {
                    evidence = Some(
                        if previous
                            .as_ref()
                            .is_some_and(|item| item.state == "failed_confirmed")
                        {
                            RetryEvidence::ConfirmedFailure
                        } else {
                            RetryEvidence::Absent {
                                task_list_hash,
                                checked_at,
                            }
                        },
                    );
                }
                Recovery::Failed(id)
                    if previous
                        .as_ref()
                        .is_some_and(|item| item.task_id.as_deref() == Some(id.as_str())) =>
                {
                    let original = previous.as_ref().ok_or("原发布回执无法读取")?;
                    if original.state != "failed_confirmed" {
                        let _prevent_cancel = store.lock_plan(&plan.id)?;
                        facts()?.record_final_outcome(
                            &backend.engine.app_data,
                            &row.scope_hash,
                            original,
                            FinalOutcome::Failed,
                            &current,
                        )?;
                        previous = Some(saved(&facts()?)?.ok_or("原发布回执无法读取")?);
                    }
                    evidence = Some(RetryEvidence::ConfirmedFailure);
                }
                Recovery::Unknown => return Err("尚未核实蚁小二原任务，保留原尝试".into()),
                found => {
                    let (task, state) = match found {
                        Recovery::Published(id) => (id, State::Published),
                        Recovery::Pending(id) => (id, State::Accepted),
                        Recovery::Failed(id) => (id, State::FailedConfirmed),
                        _ => unreachable!(),
                    };
                    if let Some(previous) = &previous {
                        if previous.state == "failed_confirmed" || previous.state == "aborted" {
                            return Err(format!(
                                "蚁小二已有同账号同标题任务 {task}，请核对原任务后再补发"
                            ));
                        }
                        let _prevent_cancel = store.lock_plan(&plan.id)?;
                        if previous.task_id.is_none()
                            || (state == State::Accepted
                                && previous.task_id.as_deref() == Some(task.as_str())
                                && previous.state != "accepted")
                        {
                            facts()?.recover_task(
                                &backend.engine.app_data,
                                &row.scope_hash,
                                previous,
                                &task,
                                state,
                                &current,
                            )?;
                        } else if previous.task_id.as_deref() != Some(task.as_str()) {
                            return Err("蚁小二回查结果与原任务编号不一致".into());
                        } else if state != State::Accepted {
                            let outcome = if state == State::Published {
                                FinalOutcome::Published
                            } else {
                                FinalOutcome::Failed
                            };
                            facts()?.record_final_outcome(
                                &backend.engine.app_data,
                                &row.scope_hash,
                                previous,
                                outcome,
                                &current,
                            )?;
                        }
                        let recovered = saved(&facts()?)?.ok_or("原发布回执无法读取")?;
                        return Ok(response(recovered.view()));
                    }
                    recovered_without_attempt = Some(WireReceipt::Found {
                        task_id: task,
                        state,
                    });
                }
            }
        }
    }
    let verify_remote = || {
        let latest =
            feishu::MediaBatch::open(backend, platform, std::slice::from_ref(&key.record_id))?;
        verify_remote_snapshot(&latest.source, row, observed_version)
    };
    if let Some(found) = recovered_without_attempt {
        let _prevent_cancel = store.lock_plan(&plan.id)?;
        let receipt = if new_round {
            submit_new_round(
                &backend.engine.app_data,
                &project,
                &request.project_id,
                &batch.source,
                &key.record_id,
                snapshot,
                None,
                &current,
                || verify_remote().map(|_| None),
                || Ok(()),
                || Ok(found),
            )?
        } else {
            submit_receipted(
                &backend.engine.app_data,
                &project,
                &request.project_id,
                &batch.source,
                &key.record_id,
                snapshot,
                None,
                &current,
                &verify_remote,
                || Ok(()),
                || Ok(found),
            )?
        };
        return Ok(response(
            serde_json::to_value(receipt).map_err(|_| "发布回执无法读取")?,
        ));
    }
    if !resuming_aborted {
        if let (Some(previous), Some(evidence)) = (&previous, &evidence) {
            check_retry_basis(previous, &snapshot, evidence)?;
        } else if recovering && facts()?.record(&batch.source, &key.record_id, original)?.is_some() {
            return Err("已有其他发布事实，请核对原回执后再补发".into());
        }
    }
    let record_account_failure = platform == Platform::Xiaohongshu
        && (scheduled || (recovering && (previous.is_none() || resuming_aborted)));
    let (sender, account_failure) =
        Sender::authorize(backend, platform, &row.account_id, &row.account, &current)?;
    if let Some(failure) = account_failure.filter(|_| !record_account_failure) {
        return Err(failure.reason().into());
    }
    let sku = original["xiaohongshuCartSkuId"].as_str();
    let read_product = || {
        if platform == Platform::Xiaohongshu && sku.is_none() {
            let name = batch.source.approved_card_filename(&key.record_id)?;
            if crate::backend::publishing::yixiaoer::read_approved_card(&backend.engine.app_data, &name)?.is_some() {
                return Err("飞书原记录的已确认商品规格被移除，请先核对商品卡".into());
            }
        }
        sku.map(|sku| {
            approved_card(
                &backend.engine.app_data,
                &batch.source,
                &key.record_id,
                sku,
                &row.account_id,
            )
        })
        .transpose()
    };
    let approved_product = read_product()?;
    let music = if is_video {
        None
    } else {
        sender.music(backend, request.approved_music.as_ref(), &current)?
    };
    let music_choice = (platform == Platform::Douyin && !is_video).then(|| {
        music
            .as_ref()
            .map_or(MusicChoice::Silent, |track| track.choice())
    });
    let approval = fingerprint(
        &plan,
        row,
        sender.approval_identity(),
        music_choice.as_ref(),
        approved_product.as_ref(),
    )?;
    if !send {
        materials.check_files(&store, &plan, false)?;
        if let Some(product) = &approved_product {
            sender.resolve_product_card(backend, &row.account, product, &current)?;
        }
        current()?;
        let mut preview = json!({"projectId":request.project_id,"id":request.id,"recordId":key.record_id,
            "platform":key.platform,"account":row.account,"title":title,"publishTime":row.publish_time,
            "dispatchFingerprint":approval,"description":description,"tags":tags,
            "musicName":music.as_ref().map(|track| &track.text),"approvedMusic":music_choice,
            "imageCount":image_count});
        if is_video {
            preview["videoCount"] = json!(1);
        }
        if let Some(product) = approved_product {
            preview["productCard"] = serde_json::to_value(product).map_err(|_| "商品卡无法预览")?;
        }
        return Ok(preview);
    }
    if approved != Some(approval.as_str()) {
        return Err("发布账号、配乐或准备清单已变化，请重新确认".into());
    }
    ready_record(&batch.source, row)?;
    if account_failure.is_some() {
        let _prevent_cancel = store.lock_plan(&plan.id)?;
        let checked = if new_round { submit_new_round } else { submit_checked };
        let receipt = checked(
            &backend.engine.app_data,
            &project,
            &request.project_id,
            &batch.source,
            &key.record_id,
            snapshot,
            None,
            &current,
            || {
                let failure = sender
                    .verify_account(backend, &row.account, &current)?
                    .ok_or("蚁小二原账号状态已恢复，请重新核对原排期")?;
                verify_remote()?;
                current()?;
                sender.current(backend)?;
                Ok(Some(failure))
            },
            || Err("账号预检分支禁止提交".into()),
            || Err("账号预检分支禁止提交".into()),
        )?;
        return Ok(response(
            serde_json::to_value(receipt).map_err(|_| "发布回执无法读取")?,
        ));
    }
    let account_lease = if platform == Platform::Xiaohongshu {
        let account = sender.approval_identity().0;
        let lease = crate::backend::publishing::account_safety::AccountLease::for_backend(
            backend,
            "xiaohongshu",
            account,
        )?;
        lease.ensure_allowed()?;
        Some(lease)
    } else {
        None
    };
    if let Some(before_new_post) = before_new_post.take() {
        before_new_post()?;
    }
    let payload = if is_video {
        let mut extracted_cover: Option<Vec<u8>> = None;
        let (uploaded_video, uploaded_cover) = materials.visit_video(
            &store,
            &plan,
            anchor.path(),
            platform,
            &key.record_id,
            |mime, bytes, meta, file, video_path| {
                let mut probe = None;
                let meta = match meta {
                    Some(meta) => meta,
                    None => {
                        let loaded = crate::media::video::PublicationVideoProbe::load(
                            &backend.engine.resources_dir,
                        )?;
                        let info = loaded.check(video_path)?;
                        probe = Some(loaded);
                        super::materials::VideoMeta {
                            duration_ms: (info.duration * 1000.0).round().max(1.0) as u64,
                            width: info.width,
                            height: info.height,
                        }
                    }
                };
                if !materials.video_summary(platform, &key.record_id)?.1 {
                    let loaded = match probe.take() {
                        Some(loaded) => loaded,
                        None => crate::media::video::PublicationVideoProbe::load(
                            &backend.engine.resources_dir,
                        )?,
                    };
                    extracted_cover = Some(loaded.extract_cover_jpeg(video_path)?);
                    probe = Some(loaded);
                }
                const VIDEO_COMPRESS_THRESHOLD_BYTES: u64 = 24 * 1024 * 1024;
                if bytes > VIDEO_COMPRESS_THRESHOLD_BYTES {
                    let loaded = match probe.take() {
                        Some(loaded) => Ok(loaded),
                        None => crate::media::video::PublicationVideoProbe::load(
                            &backend.engine.resources_dir,
                        ),
                    };
                    if let Ok(loaded) = loaded {
                        if let Ok(temp_out) = tempfile::Builder::new()
                            .prefix(".publishing-video-opt-")
                            .suffix(".mp4")
                            .tempfile_in(&backend.engine.app_data)
                        {
                            if let Ok(info) = loaded.compress_for_upload(video_path, temp_out.path()) {
                                if let Ok(mut compressed_file) = std::fs::File::open(temp_out.path()) {
                                    let compressed_bytes = compressed_file
                                        .metadata()
                                        .map(|m| m.len())
                                        .unwrap_or(0);
                                    if compressed_bytes > 0
                                        && compressed_bytes.saturating_mul(100)
                                            <= bytes.saturating_mul(85)
                                    {
                                        eprintln!(
                                            "[publishing.video] compressed before upload: {:.1}MB -> {:.1}MB ({}x{})",
                                            bytes as f64 / (1024.0 * 1024.0),
                                            compressed_bytes as f64 / (1024.0 * 1024.0),
                                            info.width,
                                            info.height
                                        );
                                        let duration_ms =
                                            (info.duration * 1000.0).round().max(1.0) as u64;
                                        return sender.upload_video(
                                            backend,
                                            "video/mp4",
                                            compressed_bytes,
                                            duration_ms,
                                            info.width,
                                            info.height,
                                            &mut compressed_file,
                                            &current,
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                sender.upload_video(
                    backend,
                    mime,
                    bytes,
                    meta.duration_ms,
                    meta.width,
                    meta.height,
                    file,
                    &current,
                )
            },
            |mime, bytes| sender.upload(backend, mime, bytes, &current),
        )?;
        let uploaded_cover = match (uploaded_cover, extracted_cover) {
            (Some(cover), _) => Some(cover),
            (None, Some(jpeg)) => Some(sender.upload(backend, "image/jpeg", &jpeg, &current)?),
            (None, None) => None,
        };
        RefCell::new(sender.video_payload(
            &title,
            description,
            &tags,
            &uploaded_video,
            uploaded_cover.as_ref(),
            music.as_ref(),
        )?)
    } else {
        let uploaded =
            materials.visit_images(&store, &plan, platform, &key.record_id, |mime, bytes| {
                sender.upload(backend, mime, bytes, &current)
            })?;
        RefCell::new(sender.payload(&title, description, &tags, &uploaded, music.as_ref())?)
    };

    let through_commit = || {
        current()?;
        if let Some(lease) = account_lease.as_ref() {
            lease.ensure_allowed()?;
        }
        sender.current(backend)
    };
    let _prevent_cancel = store.lock_plan(&plan.id)?;
    let verify_before_claim = || {
        if let Some(failure) = sender.verify_account(backend, &row.account, &current)? {
            if record_account_failure {
                verify_remote()?;
                through_commit()?;
                return Ok(Some(failure));
            }
            return Err(failure.reason().into());
        }
        if let Some(approved) = &approved_product {
            let product = sender.resolve_product_card(backend, &row.account, approved, &current)?;
            if read_product()?.as_ref() != Some(approved) {
                return Err("商品卡确认记录已变化，请重新核对原预览".into());
            }
            sender.attach_product_card(&mut payload.borrow_mut(), product)?;
        }
        verify_remote()?;
        through_commit()?;
        Ok(None)
    };
    let before_wire = || {
        through_commit()?;
        verify_remote()
    };
    let post = || match sender.post_once(&payload.borrow()) {
        SubmissionReceipt::Accepted(id) => WireReceipt::Accepted(id),
        SubmissionReceipt::Rejected {
            http_status,
            code,
            reason,
        } => WireReceipt::Rejected {
            http_status,
            code,
            reason,
        },
        SubmissionReceipt::Unknown(reason) => WireReceipt::UnknownWithReason(reason),
    };
    let receipt = if let Some(previous) = previous.as_ref().filter(|_| !resuming_aborted) {
        let evidence = evidence.ok_or("缺少原发布尝试的补发依据")?;
        facts()?.submit_retry(
            &backend.engine.app_data,
            &row.scope_hash,
            RetryRound {
                expected: previous,
                evidence,
                snapshot,
            },
            || verify_before_claim().map(|_| ()),
            before_wire,
            post,
        )?
    } else {
        let checked = if new_round { submit_new_round } else { submit_checked };
        checked(
            &backend.engine.app_data,
            &project,
            &request.project_id,
            &batch.source,
            &key.record_id,
            snapshot,
            None,
            &through_commit,
            verify_before_claim,
            before_wire,
            || Ok(post()),
        )?
    };
    Ok(response(
        serde_json::to_value(receipt).map_err(|_| "发布回执无法读取")?,
    ))
}

#[allow(clippy::too_many_arguments)]
fn resolve_new_round(
    facts: &Facts,
    source: &feishu::ScanSource,
    platform: Platform,
    record_id: &str,
    scope_hash: &str,
    recovering: bool,
    has_previous: bool,
    resuming_aborted: bool,
) -> Result<bool, String> {
    if recovering && has_previous && !resuming_aborted {
        return Ok(false);
    }
    let record = source.records.first().ok_or("飞书原记录已不存在")?;
    if facts.record(source, record_id, record)?.is_some() {
        return Err(if recovering {
            "已有其他发布事实，请核对原回执后再补发".into()
        } else {
            "已有发布尝试或其他发布事实，请查询原回执".into()
        });
    }
    Ok(platform == Platform::Xiaohongshu && facts.has_attempt_state(scope_hash)?)
}

pub(super) fn ready_record<'a>(
    source: &'a feishu::ScanSource,
    prepared: &PlanRow,
) -> Result<&'a Value, String> {
    let remote = original_record(source, prepared)?;
    let status = match source.platform {
        Platform::Xiaohongshu => "xiaohongshuStatus",
        Platform::Douyin => "douyinStatus",
    };
    if remote[status] != "待发布"
        || (remote["published"] == true
            && (source.platform == Platform::Douyin || prepared.channel != "蚁小二"))
    {
        return Err("飞书该条已标记发布或非待发布状态，已跳过补发".into());
    }
    if !prepared.matches_fingerprint(remote) {
        return Err("飞书原图文内容或附件已更新，请重新扫描排期".into());
    }
    Ok(remote)
}

fn verify_remote_snapshot(
    source: &feishu::ScanSource,
    prepared: &PlanRow,
    version: Option<i64>,
) -> Result<(), String> {
    let remote = ready_record(source, prepared)?;
    if version.is_none() || remote["serverModifiedTime"].as_i64() != version {
        return Err("飞书原图文或版本已变化，请重新核对".into());
    }
    Ok(())
}

fn original_record<'a>(
    source: &'a feishu::ScanSource,
    prepared: &PlanRow,
) -> Result<&'a Value, String> {
    let id = &prepared.key.record_id;
    let remote = source.records.first().ok_or("飞书原记录已不存在")?;
    let account = match source.platform {
        Platform::Xiaohongshu => "xiaohongshuAccount",
        Platform::Douyin => "douyinAccount",
    };
    if remote[account] != prepared.account {
        return Err("飞书发布账号已变更，请重新扫描排期".into());
    }
    if remote["title"] != prepared.title {
        return Err("飞书标题已修改，请重新扫描排期".into());
    }
    if remote["publishTime"] != prepared.publish_time {
        return Err("飞书排期时间已调整，请重新扫描排期".into());
    }
    if remote["recordId"] != *id
        || source.scope_hash(id)? != prepared.scope_hash
        || (source.platform == Platform::Xiaohongshu
            && remote["xiaohongshuPublishChannel"] != prepared.channel)
        || !matches!(remote["contentType"].as_str(), Some("图文" | "视频"))
    {
        return Err("飞书原图文渠道或类型已变更，请重新扫描排期".into());
    }
    Ok(remote)
}

fn limited_title(source: &str) -> String {
    let mut units = 0;
    source
        .trim()
        .chars()
        .take_while(|ch| {
            units += ch.len_utf16();
            units <= 20
        })
        .collect()
}

#[cfg(test)]
#[test]
fn preview_confirmation_is_bound_to_the_original_platform_account() {
    let row = PlanRow {
        key: Key {
            platform: "xiaohongshu".into(),
            record_id: "record-a".into(),
        },
        title: "样例".into(),
        account: "同一个显示名".into(),
        account_id: "same-provider-id".into(),
        channel: "蚁小二".into(),
        publish_time: "2026-11-19T11:00:00Z".into(),
        scope_hash: "fixture".into(),
        fingerprint: "remote-fingerprint".into(),
        core_fingerprint: None,
        server_modified_time: None,
    };
    let plan = Plan {
        version: 1,
        id: "plan-a".into(),
        project_id: "project-a".into(),
        scan_id: "scan-a".into(),
        created_at: "2026-11-19T09:00:00Z".into(),
        phase: Phase::MaterialsReady,
        cancelled_at: None,
        materials: None,
        materials_cleaned: false,
        rows: vec![row],
    };
    let row = &plan.rows[0];
    let original = fingerprint(
        &plan,
        row,
        ("author-a", "team-a", Some("client-a")),
        None,
        None,
    )
    .unwrap();
    let legacy =
        serde_json::to_vec(&(&plan, &row.key, ("author-a", "team-a", Some("client-a")))).unwrap();
    assert_eq!(original, format!("{:x}", Sha256::digest(legacy)));
    let item: ApprovedCard = serde_json::from_value(
        json!({"accountId":"same-provider-id","skuId":"sku-1","name":"样例商品"}),
    )
    .unwrap();
    assert_ne!(
        original,
        fingerprint(
            &plan,
            row,
            ("author-a", "team-a", Some("client-a")),
            None,
            Some(&item)
        )
        .unwrap()
    );
    assert_eq!(
        limited_title("  123456789012345678😀多余  "),
        "123456789012345678😀"
    );
    assert_eq!(
        limited_title("1234567890123456789😀"),
        "1234567890123456789"
    );
    assert_ne!(
        original,
        fingerprint(
            &plan,
            row,
            ("author-b", "team-a", Some("client-a")),
            None,
            None
        )
        .unwrap()
    );
    assert_ne!(
        original,
        fingerprint(&plan, row, ("author-a", "team-a", None), None, None).unwrap()
    );
}

#[cfg(test)]
#[test]
fn old_preparation_keeps_its_dispatch_fingerprint_and_passes_submission_checks() {
    let mut source = feishu::ScanSource::fixture();
    let scope = source.scope_hash("rec-example").unwrap();
    let legacy = format!(r#"{{"version":1,"id":"plan-a","projectId":"project-a","scanId":"scan-a","createdAt":"2026-11-19T09:00:00Z","phase":"materials_ready","cancelledAt":null,"rows":[{{"key":{{"platform":"xiaohongshu","recordId":"rec-example"}},"title":"样例","account":"示例号","accountId":"account-a","channel":"蚁小二","publishTime":"2026-11-19T11:00:00Z","scopeHash":"{scope}","fingerprint":"legacy"}}]}}"#);
    let plan: Plan = serde_json::from_str(&legacy).unwrap();
    let mut plan_row = plan.rows.first().unwrap();
    assert_eq!(serde_json::to_string(&plan).unwrap(), legacy);
    let approval_bytes = format!(
        r#"[{legacy},{{"platform":"xiaohongshu","recordId":"rec-example"}},["author-a","team-a",null]]"#
    );
    assert_eq!(
        fingerprint(&plan, plan_row, ("author-a", "team-a", None), None, None).unwrap(),
        format!("{:x}", Sha256::digest(approval_bytes))
    );
    source.records.push(json!({
        "recordId":"rec-example","xiaohongshuAccount":"示例号","title":"样例",
        "contentType":"图文","xiaohongshuPublishChannel":"蚁小二","publishTime":"2026-11-19T11:00:00Z",
        "xiaohongshuStatus":"待发布","published":true,"recordFingerprint":"legacy",
        "coreFingerprint":"core","serverModifiedTime":200
    }));
    assert!(ready_record(&source, plan_row).is_ok());
    assert!(verify_remote_snapshot(&source, plan_row, Some(200)).is_ok());
    assert!(verify_remote_snapshot(&source, plan_row, Some(199)).is_err());
    assert!(verify_remote_snapshot(&source, plan_row, None).is_err());
    source.records[0]["recordFingerprint"] = json!("only-note- or-other-status-changed");
    assert!(ready_record(&source, plan_row).is_err());

    let mut current = plan;
    current.rows[0].core_fingerprint = Some("core".into());
    plan_row = &current.rows[0];
    assert!(ready_record(&source, plan_row).is_ok());
    source.records[0]["xiaohongshuStatus"] = json!("已发布");
    assert!(verify_remote_snapshot(&source, plan_row, Some(200)).is_err());
    source.records[0]["xiaohongshuStatus"] = json!("待发布");
    source.records[0]["coreFingerprint"] = json!("different-content");
    assert!(verify_remote_snapshot(&source, plan_row, Some(200)).is_err());

    for (platform, channel) in [
        (Platform::Xiaohongshu, "比特浏览器"),
        (Platform::Douyin, "蚁小二"),
    ] {
        source.platform = platform;
        let row = &mut current.rows[0];
        row.scope_hash = source.scope_hash(&row.key.record_id).unwrap();
        row.key.platform = platform.key().into();
        row.channel = channel.into();
        source.records[0]["coreFingerprint"] = json!("core");
        source.records[0]["xiaohongshuPublishChannel"] = json!(channel);
        source.records[0]["douyinAccount"] = json!("示例号");
        source.records[0]["douyinStatus"] = json!("待发布");
        source.records[0]["published"] = json!(true);
        assert!(ready_record(&source, row)
            .unwrap_err()
            .contains("飞书该条已标记发布"));
        source.records[0]["published"] = json!(false);
        assert!(ready_record(&source, row).is_ok());
    }
    source.platform = Platform::Xiaohongshu;
    let row = &mut current.rows[0];
    row.scope_hash = source.scope_hash(&row.key.record_id).unwrap();
    row.key.platform = "xiaohongshu".into();
    row.channel = "蚁小二".into();
    source.records[0]["xiaohongshuPublishChannel"] = json!("蚁小二");
    source.records[0]["contentType"] = json!("视频");
    assert!(ready_record(&source, row).is_ok());
    source.records[0]["contentType"] = json!("文章");
    assert!(ready_record(&source, row).is_err());
}

#[cfg(test)]
#[test]
fn recovery_allows_new_round_after_synced_failure_or_pre_wire_abort_and_blocks_unsafe_states() {
    use cap_std::{ambient_authority, fs::Dir};
    use std::fs;
    use time::{format_description::well_known::Rfc3339, OffsetDateTime};
    use uuid::Uuid;

    let base = std::env::temp_dir().join(format!("workbench-recovery-new-round-{}", Uuid::new_v4()));
    let app_data = base.join("app");
    let project_path = base.join("project");
    fs::create_dir_all(&app_data).unwrap();
    fs::create_dir_all(&project_path).unwrap();
    let app_data = dunce::canonicalize(&app_data).unwrap();
    let project_path = dunce::canonicalize(&project_path).unwrap();
    let project = Dir::open_ambient_dir(&project_path, ambient_authority()).unwrap();
    let now_ms = (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
    let due_ms = now_ms - 60_000;
    let due_iso = OffsetDateTime::from_unix_timestamp(due_ms / 1_000)
        .unwrap()
        .format(&Rfc3339)
        .unwrap();

    let make_source = |record_id: &str, status: &str, version: i64| {
        let mut source = feishu::ScanSource::fixture();
        source.records.push(json!({
            "recordId": record_id,
            "xiaohongshuAccount": "示例号",
            "title": "样例",
            "contentType": "图文",
            "xiaohongshuPublishChannel": "蚁小二",
            "publishTime": due_iso,
            "xiaohongshuStatus": status,
            "serverModifiedTime": version,
        }));
        source
    };
    let make_snapshot = |version: i64, prep_id: &'static str, hash: &'static str| Snapshot {
        status: "待发布",
        publish_time_ms: due_ms,
        account_id: "acc-1",
        account_name: "示例号",
        content_hash: hash,
        observed_version: Some(version),
        preparation_id: Some(prep_id),
    };
    let hash1 = "1111111111111111111111111111111111111111111111111111111111111111";
    let hash2 = "2222222222222222222222222222222222222222222222222222222222222222";
    let hash3 = "3333333333333333333333333333333333333333333333333333333333333333";

    // 场景 1：旧轮已确认失败且同步飞书，新一轮提交前中断（previous == None），补发应走 submit_new_round 成功；
    // 若飞书版本未超过旧轮水位线或已改状态，则仍严格拦截。
    let rec1 = "recRetryNewRound1";
    let src1_old = make_source(rec1, "待发布", 100);
    let scope1 = src1_old.scope_hash(rec1).unwrap();
    let first = submit_checked(
        &app_data,
        &project,
        "proj-1",
        &src1_old,
        rec1,
        make_snapshot(100, "prep-old", hash1),
        None,
        || Ok(()),
        || Ok(None),
        || Ok(()),
        || {
            Ok(WireReceipt::Rejected {
                http_status: 200,
                code: "1001",
                reason: "检测客户端设备未连接,请稍后再试".into(),
            })
        },
    )
    .unwrap();
    assert_eq!(serde_json::to_value(&first).unwrap()["state"], "failed_confirmed");

    // 旧轮尚未同步飞书时，补发必须拦截
    let src1_new = make_source(rec1, "待发布", 105);
    let facts1 = Facts::open(&app_data, &project, "proj-1").unwrap();
    assert!(resolve_new_round(
        &facts1,
        &src1_new,
        Platform::Xiaohongshu,
        rec1,
        &scope1,
        true,
        false,
        false,
    )
    .is_err());

    // 同步旧轮失败结果（水位线 101）
    let saved1 = facts1
        .saved_receipt(&scope1, "xiaohongshu", rec1, "acc-1", "示例号", Some("prep-old"))
        .unwrap()
        .unwrap();
    facts1
        .sync_final_outcome(&app_data, &scope1, &saved1, |_, mark| {
            mark()?;
            Ok(101)
        })
        .unwrap();

    // 飞书版本 <= 水位线（101）或状态非待发布时仍拦截
    let facts1_synced = Facts::open(&app_data, &project, "proj-1").unwrap();
    let src1_stale = make_source(rec1, "待发布", 101);
    assert!(resolve_new_round(
        &facts1_synced,
        &src1_stale,
        Platform::Xiaohongshu,
        rec1,
        &scope1,
        true,
        false,
        false,
    )
    .is_err());
    let src1_published = make_source(rec1, "已发布", 105);
    assert!(resolve_new_round(
        &facts1_synced,
        &src1_published,
        Platform::Xiaohongshu,
        rec1,
        &scope1,
        true,
        false,
        false,
    )
    .is_err());

    // 飞书重设为待发布且版本 105 > 101：补发通道允许进入 new_round 并真实提交成功
    assert_eq!(
        resolve_new_round(
            &facts1_synced,
            &src1_new,
            Platform::Xiaohongshu,
            rec1,
            &scope1,
            true,
            false,
            false,
        )
        .unwrap(),
        true
    );
    let second = submit_new_round(
        &app_data,
        &project,
        "proj-1",
        &src1_new,
        rec1,
        make_snapshot(105, "prep-new", hash1),
        None,
        || Ok(()),
        || Ok(None),
        || Ok(()),
        || Ok(WireReceipt::Accepted("task-new-round-1".into())),
    )
    .unwrap();
    assert_eq!(serde_json::to_value(&second).unwrap()["state"], "accepted");

    // 场景 2：旧轮失败已同步 + 新一轮提交前中止（aborted），补发应放行并以同版本（105）恢复提交成功
    let rec2 = "recRetryAborted2";
    let src2_old = make_source(rec2, "待发布", 100);
    let scope2 = src2_old.scope_hash(rec2).unwrap();
    submit_checked(
        &app_data,
        &project,
        "proj-1",
        &src2_old,
        rec2,
        make_snapshot(100, "prep-2-old", hash2),
        None,
        || Ok(()),
        || Ok(None),
        || Ok(()),
        || {
            Ok(WireReceipt::Rejected {
                http_status: 200,
                code: "1001",
                reason: "检测客户端设备未连接".into(),
            })
        },
    )
    .unwrap();
    let facts2 = Facts::open(&app_data, &project, "proj-1").unwrap();
    let saved2 = facts2
        .saved_receipt(&scope2, "xiaohongshu", rec2, "acc-1", "示例号", Some("prep-2-old"))
        .unwrap()
        .unwrap();
    facts2
        .sync_final_outcome(&app_data, &scope2, &saved2, |_, mark| {
            mark()?;
            Ok(101)
        })
        .unwrap();
    let src2_new = make_source(rec2, "待发布", 105);
    let aborted = submit_new_round(
        &app_data,
        &project,
        "proj-1",
        &src2_new,
        rec2,
        make_snapshot(105, "prep-2-new", hash2),
        None,
        || Ok(()),
        || Ok(None),
        || Err("HTTPS 安全握手失败，请检查网络或代理设置".into()),
        || panic!("提交前中止不得触发渠道 POST"),
    );
    assert!(aborted.is_err());

    let facts2_after = Facts::open(&app_data, &project, "proj-1").unwrap();
    let prev2 = facts2_after
        .saved_receipt(&scope2, "xiaohongshu", rec2, "acc-1", "示例号", Some("prep-2-new"))
        .unwrap()
        .unwrap();
    assert_eq!(prev2.state, "aborted");
    assert_eq!(
        resolve_new_round(
            &facts2_after,
            &src2_new,
            Platform::Xiaohongshu,
            rec2,
            &scope2,
            true,
            true,
            true,
        )
        .unwrap(),
        true
    );
    let resumed = submit_new_round(
        &app_data,
        &project,
        "proj-1",
        &src2_new,
        rec2,
        make_snapshot(105, "prep-2-new", hash2),
        None,
        || Ok(()),
        || Ok(None),
        || Ok(()),
        || Ok(WireReceipt::Accepted("task-resumed-aborted-2".into())),
    )
    .unwrap();
    assert_eq!(serde_json::to_value(&resumed).unwrap()["state"], "accepted");

    // 场景 3：首轮即提交前中止（aborted，无旧轮有效尝试），补发同样允许恢复提交
    let rec3 = "recRetryFirstAborted3";
    let src3 = make_source(rec3, "待发布", 200);
    let scope3 = src3.scope_hash(rec3).unwrap();
    let first_aborted = submit_checked(
        &app_data,
        &project,
        "proj-1",
        &src3,
        rec3,
        make_snapshot(200, "prep-3", hash3),
        None,
        || Ok(()),
        || Ok(None),
        || Err("HTTPS 安全握手失败，请检查网络或代理设置".into()),
        || panic!("提交前中止不得触发渠道 POST"),
    );
    assert!(first_aborted.is_err());
    let facts3 = Facts::open(&app_data, &project, "proj-1").unwrap();
    let prev3 = facts3
        .saved_receipt(&scope3, "xiaohongshu", rec3, "acc-1", "示例号", Some("prep-3"))
        .unwrap()
        .unwrap();
    assert_eq!(prev3.state, "aborted");
    assert_eq!(
        resolve_new_round(
            &facts3,
            &src3,
            Platform::Xiaohongshu,
            rec3,
            &scope3,
            true,
            true,
            true,
        )
        .unwrap(),
        true
    );
    let resumed3 = submit_new_round(
        &app_data,
        &project,
        "proj-1",
        &src3,
        rec3,
        make_snapshot(200, "prep-3", hash3),
        None,
        || Ok(()),
        || Ok(None),
        || Ok(()),
        || Ok(WireReceipt::Accepted("task-resumed-aborted-3".into())),
    )
    .unwrap();
    assert_eq!(serde_json::to_value(&resumed3).unwrap()["state"], "accepted");

    let _ = fs::remove_dir_all(&base);
}
