use super::{
    body_json, feishu, plan_file, respond, saved_authorization, verify_scope, Facts, Key, Phase,
    Plan, PlanRow, Platform, ProjectAnchor, Store,
};
use crate::backend::{
    publishing::{
        schedule_scan::attempt::{submit_once, Snapshot},
        yixiaoer::submission::{selected_tags, MusicChoice, Sender},
    },
    Backend, Body,
};
use hyper::{body::Incoming, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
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
) -> Result<String, String> {
    let bytes = if let Some(music) = music {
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
    if send && platform == Platform::Douyin && request.approved_music.is_none() {
        return Err("请先核对抖音图文的配乐预览".into());
    }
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
    let images = plan.materials.as_ref().ok_or("准备清单缺少图片回执")?;
    let image_count = images.picture_count(platform, &key.record_id)?;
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
    let original = ready_record(&batch, row)?.clone();
    let facts = || Facts::open(&backend.engine.app_data, &project, &request.project_id);
    if facts()?.record(&batch.source, &key.record_id)?.is_some() {
        return Err("已有发布尝试或其他发布事实，请查询原回执".into());
    }
    let source_title = original["title"]
        .as_str()
        .filter(|title| !title.trim().is_empty())
        .ok_or("发布标题为空")?;
    let title_limit = (platform == Platform::Douyin).then(|| douyin_title(source_title));
    let title = title_limit.as_deref().unwrap_or(source_title);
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
    let sender = Sender::authorize(backend, platform, &row.account_id, &row.account, &current)?;
    let music = sender.music(backend, request.approved_music.as_ref(), &current)?;
    let music_choice = (platform == Platform::Douyin).then(|| {
        music
            .as_ref()
            .map_or(MusicChoice::Silent, |track| track.choice())
    });
    let approval = fingerprint(
        &plan,
        row,
        sender.approval_identity(),
        music_choice.as_ref(),
    )?;
    if !send {
        images.check_files(&store, &plan, false)?;
        current()?;
        return Ok(
            json!({"projectId":request.project_id,"id":request.id,"recordId":key.record_id,
            "platform":key.platform,"account":row.account,"title":title,"publishTime":row.publish_time,
            "dispatchFingerprint":approval,"description":description,"tags":tags,
            "musicName":music.as_ref().map(|track| &track.text),"approvedMusic":music_choice,
            "imageCount":image_count}),
        );
    }
    if approved != Some(approval.as_str()) {
        return Err("发布账号、配乐或准备清单已变化，请重新确认".into());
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
    let digest = batch.legacy_content_hash(&key.record_id, source_title, description)?;
    let uploaded =
        images.visit_images(&store, &plan, platform, &key.record_id, |mime, bytes| {
            sender.upload(backend, mime, bytes, &current)
        })?;
    let payload = sender.payload(title, description, &tags, &uploaded, music.as_ref())?;

    let through_commit = || {
        current()?;
        if let Some(lease) = account_lease.as_ref() {
            lease.ensure_allowed()?;
        }
        sender.current(backend)
    };
    let _prevent_cancel = store.lock()?;
    let receipt = submit_once(
        &backend.engine.app_data,
        &project,
        &request.project_id,
        &batch.source,
        &key.record_id,
        Snapshot {
            status: "待发布",
            publish_time_ms: (time.unix_timestamp_nanos() / 1_000_000) as i64,
            account_id: &row.account_id,
            account_name: &row.account,
            content_hash: &digest,
            observed_version: original["serverModifiedTime"].as_i64(),
        },
        through_commit,
        || {
            sender.verify_account(backend, &row.account, &current)?;
            let latest =
                feishu::MediaBatch::open(backend, platform, std::slice::from_ref(&key.record_id))?;
            ready_record(&latest, row)?;
            Ok(())
        },
        || sender.post_once(&payload),
    )?;
    Ok(
        json!({"projectId":request.project_id,"id":request.id,"recordId":key.record_id,
        "platform":key.platform,"receipt":receipt}),
    )
}

pub(super) fn ready_record<'a>(
    batch: &'a feishu::MediaBatch,
    prepared: &PlanRow,
) -> Result<&'a Value, String> {
    let id = &prepared.key.record_id;
    let remote = batch.source.records.first().ok_or("飞书原记录已不存在")?;
    let status = match batch.source.platform {
        Platform::Xiaohongshu => "xiaohongshuStatus",
        Platform::Douyin => "douyinStatus",
    };
    if remote["recordId"] != *id
        || batch.source.scope_hash(id)? != prepared.scope_hash
        || remote["recordFingerprint"] != prepared.fingerprint
        || remote[status] != "待发布"
        || remote["published"] == true
        || (batch.source.platform == Platform::Xiaohongshu
            && remote["xiaohongshuPublishChannel"] != prepared.channel)
        || remote["contentType"] != "图文"
    {
        return Err("飞书原图文、渠道或发布状态已变化，请重新核对".into());
    }
    Ok(remote)
}

fn douyin_title(source: &str) -> String {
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
        rows: vec![row],
    };
    let row = &plan.rows[0];
    let original = fingerprint(&plan, row, ("author-a", "team-a", Some("client-a")), None).unwrap();
    assert_ne!(
        original,
        fingerprint(&plan, row, ("author-b", "team-a", Some("client-a")), None).unwrap()
    );
    assert_ne!(
        original,
        fingerprint(&plan, row, ("author-a", "team-a", None), None).unwrap()
    );
}
