use super::{
    bitbrowser, cli_workspace,
    collation::Collator,
    feishu::{self, ImportWriter, Platform, ProjectAnchor},
    import_confirm, import_schedule,
    local::schedule::scheduled_time,
    sources::{import_material, ImportMaterial},
    yixiaoer::{self, ApprovedCard, CardSelection},
    Backend, Body,
};
use crate::{
    backend::{error, json_response},
    conversations::is_thread_id,
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering as Sort,
    collections::{BTreeMap, HashMap, HashSet},
    sync::{atomic::Ordering, Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
pub(in crate::backend) struct Previews(Mutex<HashMap<String, (Instant, Box<[u8]>)>>);

impl Previews {
    pub(super) fn lookup(&self, id: &str) -> Result<Value, String> {
        let state = self.0.lock().map_err(|_| "预览凭据暂不可读取")?;
        let (_, bytes) = state
            .get(id)
            .filter(|(expires, _)| *expires > Instant::now())
            .ok_or("预览已过期，请重新预览")?;
        serde_json::from_slice(bytes).map_err(|_| "预览凭据格式无效".into())
    }

    fn insert(&self, id: String, proof: Value) -> Result<(), String> {
        let bytes = serde_json::to_vec(&proof).map_err(|_| "预览凭据无法保存")?;
        let mut state = self.0.lock().map_err(|_| "预览凭据暂不可保存")?;
        let now = Instant::now();
        state.retain(|_, (expires, _)| *expires > now);
        if state.len() >= 30
            || state
                .values()
                .map(|(_, bytes)| bytes.len())
                .sum::<usize>()
                .saturating_add(bytes.len())
                > 64 * 1024 * 1024
        {
            return Err("当前待确认的预览较多，请先核对已有预览".into());
        }
        state.insert(
            id,
            (now + Duration::from_secs(30 * 60), bytes.into_boxed_slice()),
        );
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    channel: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "card_selection"
    )]
    product_card: Option<CardSelection>,
    bitbrowser: Option<BitBrowser>,
    source_id: String,
    scan_id: String,
    note_key: String,
    image_indexes: Option<Vec<usize>>,
    platform: String,
    account_name: String,
    scheduled_at: String,
    title: String,
    body: String,
    #[serde(default)]
    tags: Vec<String>,
    topic: Option<String>,
}

fn card_selection<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<CardSelection>, D::Error> {
    CardSelection::deserialize(input).map(Some)
}

pub(super) const PRODUCT_CARD_FIELD: &str = "小红书挂车规格ID";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BitBrowser {
    binding_id: String,
    review: Review,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Review {
    rights_confirmed: bool,
    facts_confirmed: bool,
    platform_rules_confirmed: bool,
    ai_generated: bool,
    commercial: bool,
}

struct MaterialEntry {
    input: Entry,
    platform: Platform,
    material: ImportMaterial,
    topic: String,
    minute: i64,
    fingerprint: String,
}

struct Ready {
    material: MaterialEntry,
    fields: Value,
    binding: Value,
    existing: Option<String>,
    card: Option<ApprovedCard>,
}

struct AccountSnapshot {
    value: Value,
    connection: [u8; 32],
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let Ok(body) = Limited::new(body, 2 * 1024 * 1024).collect().await else {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "建档预览参数过大");
    };
    let Ok(Value::Object(mut input)) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return error(StatusCode::BAD_REQUEST, "建档预览参数无效");
    };
    let Some(project) = input
        .remove("projectId")
        .and_then(|id| id.as_str().filter(|id| is_thread_id(id)).map(str::to_owned))
    else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    match tokio::task::spawn_blocking(move || preview(&backend, &project, Value::Object(input)))
        .await
    {
        Ok(Ok(result)) => json_response(StatusCode::OK, result),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "建档预览未完成"),
    }
}

pub(in crate::backend) fn preview(
    backend: &Backend,
    project: &str,
    input: Value,
) -> Result<Value, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let (view, prepared) = build(backend, project, input, &id)?;
    if let Some(prepared) = prepared {
        backend.publishing_import_previews.insert(id, prepared)?;
    }
    Ok(view)
}

pub(super) fn build(
    backend: &Backend,
    project: &str,
    input: Value,
    id: &str,
) -> Result<(Value, Option<Value>), String> {
    if !input.as_object().is_some_and(|input| input.len() == 1) {
        return Err("建档预览参数无效".into());
    }
    let records = input["records"]
        .as_array()
        .filter(|rows| (1..=500).contains(&rows.len()))
        .ok_or("请选择 1 至 500 条笔记")?;
    let owner = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let generation = feishu::integration_state(backend)?.generation();
    let current = || -> Result<(), String> {
        if backend.closing.load(Ordering::Acquire) || !owner.current(backend, project) {
            return Err("发布工作区已变化，请重新预览".into());
        }
        if feishu::integration_state(backend)?.generation() != generation {
            return Err("飞书连接已更新，请重新预览".into());
        }
        Ok(())
    };
    current()?;
    let workspace = cli_workspace(backend, project)?;
    let sort = Collator::default_locale()?;
    let mut results = vec![Value::Null; records.len()];
    let mut drafts = Vec::new();
    for (index, value) in records.iter().enumerate() {
        match prepare(backend, project, value, &workspace, &sort) {
            Ok(draft) => drafts.push((index, draft)),
            Err(message) => {
                results[index] = failed(value["noteKey"].as_str().unwrap_or_default(), &message)
            }
        }
    }
    let platforms: Vec<_> = drafts.iter().map(|(_, draft)| draft.platform).collect();
    let mut schemas = HashMap::new();
    for platform in [Platform::Xiaohongshu, Platform::Douyin] {
        if platforms.contains(&platform) {
            schemas.insert(
                platform.key(),
                feishu::import_schema(backend, platform, &current),
            );
        }
    }
    // Reuse the same Feishu record read for duplicate checks and schedule occupancy.
    let remote = if platforms.is_empty() {
        Vec::new()
    } else {
        feishu::schedule_rows(backend, project, &platforms, &current)?
    };
    let accounts = drafts
        .iter()
        .any(|(_, draft)| draft.input.channel.as_deref() != Some("bitbrowser"))
        .then(|| {
            let connection = yixiaoer::feedback_connection_binding(backend)?;
            let value = yixiaoer::accounts(backend, project).map_err(|(_, message)| message)?;
            if yixiaoer::feedback_connection_binding(backend)? != connection {
                return Err("蚁小二连接已更新，请重新预览".to_owned());
            }
            Ok(AccountSnapshot { value, connection })
        });
    let mut ready = Vec::new();
    let mut seen = HashSet::new();
    let mut cards = HashMap::new();
    for (index, draft) in drafts {
        let note = draft.input.note_key.clone();
        let outcome = (|| -> Result<(Value, Option<Ready>), String> {
            current()?;
            let (fields, destination) = schemas
                .get(draft.platform.key())
                .ok_or("飞书表字段不可读取")?
                .as_ref()
                .map_err(Clone::clone)?;
            let account = match &accounts {
                Some(Ok(list)) => Some(list),
                Some(Err(message)) if draft.input.channel.as_deref() != Some("bitbrowser") => {
                    return Err(message.clone())
                }
                _ => None,
            };
            schema(
                draft.platform,
                draft.input.channel.as_deref(),
                draft.input.product_card.is_some(),
                fields,
            )?;
            let binding = binding(backend, &owner, project, &draft, account)?;
            draft.material.verify(&owner, &current)?;
            let product_card = if let Some(selection) = &draft.input.product_card {
                let query = selection.query(&draft.topic)?;
                let account_id = binding["id"].as_str().ok_or("商品卡发布账号无效")?;
                let key = (
                    draft.input.account_name.clone(),
                    account_id.to_owned(),
                    query,
                );
                let resolved = cards.entry(key.clone()).or_insert_with(|| {
                    yixiaoer::preview_card(backend, &key.0, &key.1, &key.2, &current)
                });
                Some(resolved.clone()?)
            } else {
                None
            };
            if !seen.insert((draft.platform.key(), draft.fingerprint.clone())) {
                return Err("同一批次含有重复导入指纹".into());
            }
            let mut candidates = remote.iter().filter(|row| {
                row.platform == draft.platform && row.fingerprint == draft.fingerprint
            });
            let duplicate = candidates.next();
            if candidates.next().is_some() {
                return Err("飞书同平台存在多个相同导入指纹，请先核对".into());
            }
            let link = duplicate
                .map(|row| {
                    row.record["recordId"]
                        .as_str()
                        .map(str::to_owned)
                        .ok_or("已有飞书记录编号无效")
                })
                .transpose()?;
            let bit = draft.input.channel.as_deref() == Some("bitbrowser");
            let mut recovered = None;
            let mut payload = fields_for(&draft);
            let mut visible = json!({"noteKey":note,"status":"preview","fingerprint":draft.fingerprint,
                "title":draft.input.title,"description":draft.input.body,"tags":draft.input.tags,
                "accountName":draft.input.account_name,"scheduledAt":draft.input.scheduled_at,
                "topic":draft.topic,"platform":draft.input.platform,
                "imageCount":draft.material.images.len(),"videoCount":draft.material.videos.len()});
            if let Some(card) = &product_card {
                payload[PRODUCT_CARD_FIELD] = json!(card.sku_id);
                visible["productCard"] = json!(card);
            }
            if draft.platform == Platform::Xiaohongshu && !fields.contains_key("小红书发布渠道")
            {
                payload
                    .as_object_mut()
                    .expect("fields_for returns an object")
                    .remove("小红书发布渠道");
            }
            if let Some(record) = &link {
                let original = duplicate.ok_or("原飞书记录已变化")?;
                if let Some(card) = &product_card {
                    let mut writer =
                        ImportWriter::open(backend, draft.platform, destination, &current)?;
                    let saved = yixiaoer::read_approved_card(
                        &backend.engine.app_data,
                        &writer.card_filename(record)?,
                    )?;
                    if original.record["xiaohongshuCartSkuId"] != card.sku_id
                        || original.record["xiaohongshuAccount"] != draft.input.account_name
                        || original.record["xiaohongshuPublishChannel"] != "蚁小二"
                        || saved.as_ref().is_some_and(|saved| saved != card)
                    {
                        return Err("同指纹原记录的商品卡与本次选择不一致，请核对原笔记".into());
                    }
                    if saved.is_none() {
                        let record = writer
                            .locate(&draft.fingerprint, &current)?
                            .filter(|row| {
                                row["recordId"] == *record
                                    && row["recordFingerprint"]
                                        == original.record["recordFingerprint"]
                            })
                            .ok_or("原飞书记录已变化，请核对原记录")?;
                        let hashes = draft
                            .material
                            .images
                            .iter()
                            .map(|file| file.sha256())
                            .collect::<Vec<_>>();
                        import_confirm::verify_card_recovery(
                            &owner,
                            project,
                            &writer,
                            &draft.fingerprint,
                            card,
                            &payload,
                            &hashes,
                            &record,
                        )?;
                        recovered = Some(
                            record["recordFingerprint"]
                                .as_str()
                                .ok_or("原飞书记录身份无效")?
                                .to_owned(),
                        );
                    }
                }
                if !bit && recovered.is_none() {
                    if product_card.is_some() {
                        visible["status"] = json!("skipped");
                        visible["recordId"] = json!(record);
                        return Ok((visible, None));
                    }
                    return Ok((
                        json!({"noteKey":note,"status":"skipped","recordId":record,
                        "fingerprint":draft.fingerprint}),
                        None,
                    ));
                }
                if bit {
                    recovered = Some(verify_recovered(backend, &draft, original, &current)?);
                }
            }
            if let Some(record) = &link {
                visible["recordId"] = json!(record);
            }
            Ok((
                visible,
                Some(Ready {
                    material: draft,
                    fields: payload,
                    binding: json!({"account":binding,"destination":destination,"recoveredRecordFingerprint":recovered}),
                    existing: link,
                    card: product_card,
                }),
            ))
        })();
        match outcome {
            Ok((visible, prepared)) => {
                results[index] = visible;
                if let Some(prepared) = prepared {
                    ready.push((index, prepared));
                }
            }
            Err(message) => results[index] = failed(&note, &message),
        }
    }
    current()?;
    let mut approvals = json!([]);
    if !ready.is_empty() {
        let mut schedule = Vec::new();
        let mut topics = HashMap::new();
        let mut recovering = Vec::new();
        let mut inconsistent = false;
        for (_, row) in &ready {
            let draft = &row.material;
            inconsistent |= topics
                .insert(draft.input.note_key.clone(), draft.topic.clone())
                .is_some_and(|previous| previous != draft.topic);
            schedule.push(
                json!({"noteKey":draft.input.note_key,"account":draft.input.account_name,
                "platform":draft.input.platform,"publishTime":draft.input.scheduled_at}),
            );
            if let Some(record) = &row.existing {
                recovering.push((draft.platform, record.clone()));
            }
        }
        let validation = if inconsistent {
            Err("同一篇笔记的跨平台主题须一致".into())
        } else {
            import_schedule::validate_prepared(
                &owner,
                project,
                &workspace,
                &schedule,
                &topics,
                &remote,
                &recovering,
            )
        };
        match validation {
            Ok(validation) => approvals = validation["approvals"].clone(),
            Err(message) => {
                for (index, row) in &ready {
                    results[*index] = failed(&row.material.input.note_key, &message);
                }
                ready.clear();
            }
        }
    }
    current()?;
    if cli_workspace(backend, project)? != workspace {
        return Err("工作台排期草稿已变化，请重新预览".into());
    }
    if let Some(Ok(snapshot)) = &accounts {
        if yixiaoer::feedback_connection_binding(backend)? != snapshot.connection {
            return Err("蚁小二连接已更新，请重新预览".into());
        }
        let (_, revision, _) = yixiaoer::saved_authorization(&owner.open_directory()?)?;
        if snapshot.value["authorizationRevision"] != revision {
            return Err("发布账号授权已更新，请重新预览".into());
        }
    }
    for (_, entry) in ready
        .iter()
        .filter(|(_, entry)| entry.material.input.channel.as_deref() == Some("bitbrowser"))
    {
        let (binding, revision) = bitbrowser::bindings_for_preview(
            backend,
            &owner,
            project,
            &entry.material.input.account_name,
        )?;
        let selected = &entry.binding["account"];
        if selected["binding"] != binding || selected["revision"] != revision {
            return Err("比特账号绑定已更新，请重新预览".into());
        }
    }
    current()?;
    let failures = results
        .iter()
        .filter(|value| value["status"] == "failed")
        .count();
    let mut output = json!({"previewId":id,"records":results,"summary":{
        "total":records.len(),"ready":ready.len(),
        "skipped":results.iter().filter(|value|value["status"]=="skipped").count(),"failed":failures}});
    let mut prepared = None;
    if !ready.is_empty() && failures == 0 {
        let proof = json!({"previewId":id,"projectId":project,"connectionGeneration":generation,
            "workspaceRevision":workspace["revision"],"entries":ready.iter().map(|(_,row)|json!({
                "input":row.material.input,"topic":row.material.topic,"fingerprint":row.material.fingerprint,
                "fields":row.fields,"source":row.material.material.proof(),"binding":row.binding,
                "existingRecordId":row.existing,"productCard":row.card,
            })).collect::<Vec<_>>(),"approvals":approvals});
        let approval = if approvals.as_array().is_some_and(|rows| !rows.is_empty())
            || ready.iter().any(|(_, entry)| entry.card.is_some())
        {
            Some(sha(&proof.to_string()))
        } else {
            None
        };
        prepared = Some(json!({"proof":proof,"approvalFingerprint":approval}));
        if let Some(approval) = approval {
            output["approvalFingerprint"] = json!(approval);
            output["approvals"] = approvals;
        }
    }
    Ok((output, prepared))
}

fn prepare(
    backend: &Backend,
    project: &str,
    value: &Value,
    workspace: &Value,
    sort: &Collator,
) -> Result<MaterialEntry, String> {
    if !value["scanId"].as_str().is_some_and(is_thread_id) {
        return Err("请使用素材扫描返回的 scanId 核对本次图片选择".into());
    }
    let input: Entry = serde_json::from_value(value.clone()).map_err(|_| "笔记字段格式无效")?;
    let platform = import_schedule::platform(&json!(input.platform))?;
    if !is_thread_id(&input.source_id)
        || !text(&input.note_key, 4096)
        || !text(&input.account_name, 200)
        || input.account_name.trim() != input.account_name
        || !text(&input.title, 200)
        || !text(&input.body, 30000)
        || input.tags.len() > 30
        || input
            .tags
            .iter()
            .any(|tag| tag.encode_utf16().count() > 100 || tag.contains('\0'))
    {
        return Err("笔记来源、账号、标题、正文或标签无效".into());
    }
    if !matches!(
        input.channel.as_deref(),
        None | Some("yixiaoer" | "bitbrowser")
    ) || (input.channel.as_deref() == Some("bitbrowser")) != input.bitbrowser.is_some()
    {
        return Err("发布渠道与账号绑定不符".into());
    }
    let minute = scheduled_time(&json!(input.scheduled_at))?.1;
    let material = import_material(
        backend,
        project,
        &input.scan_id,
        &input.source_id,
        &input.note_key,
        input.image_indexes.as_deref(),
    )?;
    if input.product_card.is_some()
        && (platform != Platform::Xiaohongshu
            || input.bitbrowser.is_some()
            || material.images.is_empty()
            || !material.videos.is_empty())
    {
        return Err("商品卡仅支持蚁小二渠道的小红书图文笔记".into());
    }
    let original_topic = input
        .topic
        .as_deref()
        .filter(|topic| !topic.is_empty())
        .unwrap_or(&material.topic);
    let topic = input
        .topic
        .as_deref()
        .filter(|topic| !topic.is_empty())
        .or_else(|| {
            workspace["state"]["topicOverrides"][material.topic.as_str()]
                .as_str()
                .filter(|topic| !topic.is_empty())
        })
        .unwrap_or(&material.topic)
        .to_owned();
    if !text(original_topic, 500) || !text(&topic, 500) {
        return Err("笔记主题无效".into());
    }
    let files = material
        .images
        .iter()
        .chain(&material.videos)
        .map(|file| (file.name.as_str(), file.size))
        .collect();
    let fingerprint = legacy_fingerprint(
        sort,
        original_topic,
        &material.folder,
        &input.platform,
        &input.account_name,
        files,
    )?;
    Ok(MaterialEntry {
        input,
        platform,
        material,
        topic,
        minute,
        fingerprint,
    })
}

fn text(value: &str, limit: usize) -> bool {
    !value.trim().is_empty() && value.encode_utf16().count() <= limit && !value.contains('\0')
}

fn sha(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn legacy_fingerprint(
    sort: &Collator,
    topic: &str,
    folder: &str,
    platform: &str,
    account: &str,
    mut files: Vec<(&str, u64)>,
) -> Result<String, String> {
    let mut names: Vec<_> = files.iter().map(|(name, _)| *name).collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut error = None;
    files.sort_by(|a, b| match sort.compare(a.0, b.0) {
        Ok(order) => order,
        Err(message) => {
            error = Some(message);
            Sort::Equal
        }
    });
    if let Some(error) = error {
        return Err(error);
    }
    let sizes = files
        .into_iter()
        .map(|(_, size)| size.to_string())
        .collect::<Vec<_>>()
        .join(",");
    Ok(sha(&[
        topic,
        folder,
        platform,
        account,
        &names.join(","),
        &sizes,
    ]
    .join("|")))
}

fn schema(
    platform: Platform,
    channel: Option<&str>,
    product_card: bool,
    known: &BTreeMap<String, u64>,
) -> Result<(), String> {
    let mut fields = vec![
        ("导入指纹", 1),
        ("标题", 1),
        ("正文", 1),
        ("标签", 1),
        ("发布时间", 5),
        ("内容类型", 3),
        ("素材", 17),
    ];
    match platform {
        Platform::Xiaohongshu => {
            fields.extend([("小红书账号", 3), ("小红书发布状态", 3)]);
            if channel == Some("bitbrowser") || known.contains_key("小红书发布渠道") {
                fields.push(("小红书发布渠道", 3));
            }
            if product_card {
                fields.push((PRODUCT_CARD_FIELD, 1));
            }
        }
        Platform::Douyin => fields.extend([("抖音账号", 3), ("笔记主题", 1)]),
    }
    for (field, expected) in fields {
        let kind = known
            .get(field)
            .ok_or_else(|| format!("飞书表缺少「{field}」字段"))?;
        if *kind != expected && !(field == "笔记主题" && *kind == 3) {
            return Err(format!("飞书字段「{field}」类型与建档要求不符"));
        }
    }
    Ok(())
}

fn binding(
    backend: &Backend,
    owner: &ProjectAnchor,
    project: &str,
    draft: &MaterialEntry,
    accounts: Option<&AccountSnapshot>,
) -> Result<Value, String> {
    let input = &draft.input;
    if let Some(bit) = &input.bitbrowser {
        if draft.platform != Platform::Xiaohongshu
            || !draft.material.videos.is_empty()
            || draft.material.images.is_empty()
            || draft.material.images.len() > 18
        {
            return Err("比特渠道仅支持 1 至 18 张图片的小红书图文".into());
        }
        let review = &bit.review;
        if draft.minute
            <= time::OffsetDateTime::now_utc()
                .unix_timestamp()
                .div_euclid(60)
            || !review.rights_confirmed
            || !review.facts_confirmed
            || !review.platform_rules_confirmed
        {
            return Err("比特建档须核对内容声明并选择未来排期".into());
        }
        let content = std::iter::once(input.body.as_str())
            .chain(input.tags.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        if input.title.encode_utf16().count() > 20
            || input.title.contains(['\r', '\n'])
            || content.encode_utf16().count() > 1000
            || draft.material.images.iter().any(|file| {
                file.size > 50 * 1024 * 1024
                    || !std::path::Path::new(&file.name)
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .is_some_and(|ext| {
                            matches!(
                                ext.to_ascii_lowercase().as_str(),
                                "jpg" | "jpeg" | "png" | "webp"
                            )
                        })
            })
        {
            return Err("比特图文须符合标题、正文及图片格式和大小限制".into());
        }
        if review.commercial
            && !["广告", "商业合作", "推广"]
                .iter()
                .any(|marker| content.contains(*marker))
            || [
                "全网第一",
                "百分之百有效",
                "保证收益",
                "稳赚",
                "包过",
                "永久不封",
                "绝不封号",
                "绝不被检测",
            ]
            .iter()
            .any(|marker| input.title.contains(*marker) || content.contains(*marker))
        {
            return Err("请先核对文案中的商业声明或绝对化表述".into());
        }
        let (binding, revision) =
            bitbrowser::bindings_for_preview(backend, owner, project, &input.account_name)?;
        if binding["id"] != bit.binding_id {
            return Err("比特账号绑定与当前工作区不符".into());
        }
        return Ok(json!({"channel":"bitbrowser","binding":binding,"revision":revision}));
    }
    let accounts = accounts.ok_or("请先在工作台核对蚁小二授权")?;
    let platform = draft.platform.key();
    let id = accounts.value["authorizationBindings"][platform][&input.account_name]
        .as_str()
        .ok_or("目标账号未授权或缺少平台账号映射")?;
    let account = current_account(
        &accounts.value["accounts"],
        draft.platform,
        &input.account_name,
        id,
    )?;
    if account["loginStatus"] != 1
        || account["frozen"] == true
        || account["operable"] == false
        || account["authenticated"] == false
    {
        return Err("目标账号当前受限，请先在工作台核对".into());
    }
    Ok(
        json!({"channel":"yixiaoer","id":id,"revision":accounts.value["authorizationRevision"],
        "connection":accounts.connection}),
    )
}

pub(super) fn current_account<'a>(
    accounts: &'a Value,
    platform: Platform,
    name: &str,
    expected: &str,
) -> Result<&'a Value, String> {
    let mut matches = accounts.as_array().into_iter().flatten().filter(|account| {
        (account["platformName"] == platform.key() || account["platformName"] == platform.name())
            && account["aliases"]
                .as_array()
                .is_some_and(|aliases| aliases.iter().any(|alias| alias == name))
    });
    matches
        .next()
        .filter(|account| matches.next().is_none() && account["id"] == expected)
        .ok_or_else(|| "原账号名称已变化或有歧义，请重新核对授权".into())
}

fn fields_for(draft: &MaterialEntry) -> Value {
    let input = &draft.input;
    let mut fields = json!({"标题":input.title,"正文":input.body,"标签":input.tags.join("\n"),
        "导入指纹":draft.fingerprint,"发布时间":draft.minute*60_000,
        "内容类型":if draft.material.videos.is_empty(){"图文"}else{"视频"}});
    match draft.platform {
        Platform::Xiaohongshu => {
            fields["小红书账号"] = json!(input.account_name);
            fields["小红书发布状态"] = json!("待处理");
            fields["小红书发布渠道"] = if input.bitbrowser.is_some() {
                json!("比特浏览器")
            } else {
                json!("蚁小二")
            };
        }
        Platform::Douyin => {
            fields["抖音账号"] = json!(input.account_name);
            fields["笔记主题"] = json!(draft.topic);
        }
    }
    fields
}

fn verify_recovered(
    backend: &Backend,
    draft: &MaterialEntry,
    row: &feishu::ScheduleRow,
    current: &impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    let input = &draft.input;
    let record = &row.record;
    let time = record["publishTime"]
        .as_str()
        .and_then(|value| {
            time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339).ok()
        })
        .map(|time| time.unix_timestamp().div_euclid(60));
    if record["title"] != input.title
        || record["description"] != input.body
        || record["tags"] != json!(input.tags)
        || record["xiaohongshuAccount"] != input.account_name
        || record["xiaohongshuPublishChannel"] != "比特浏览器"
        || record["xiaohongshuStatus"] != "待处理"
        || record["contentType"] != "图文"
        || time != Some(draft.minute)
    {
        return Err("已有飞书记录与本次待恢复任务不符".into());
    }
    let id = record["recordId"]
        .as_str()
        .ok_or("原飞书记录编号无效")?
        .to_owned();
    let version = record["recordFingerprint"]
        .as_str()
        .ok_or("原飞书记录缺少有效身份")?;
    current()?;
    let mut media = feishu::MediaBatch::open(backend, draft.platform, std::slice::from_ref(&id))?;
    let unchanged = |batch: &feishu::MediaBatch| {
        batch
            .source
            .records
            .as_slice()
            .first()
            .is_some_and(|row| row["recordId"] == id && row["recordFingerprint"] == version)
    };
    if !unchanged(&media) {
        return Err("原飞书记录已变化，请重新预览".into());
    }
    let assets: Vec<_> = media
        .assets
        .get(&id)
        .ok_or("原飞书记录缺少附件")?
        .iter()
        .filter(|asset| !asset.cover)
        .cloned()
        .collect();
    if assets.len() != draft.material.images.len() {
        return Err("原飞书记录的附件数量与本批素材不同".into());
    }
    for (file, asset) in draft.material.images.iter().zip(&assets) {
        current()?;
        if file.size != asset.size {
            return Err("原飞书记录的附件与本批素材不同".into());
        }
        let mut temporary = tempfile::tempfile().map_err(|_| "无法暂存原飞书附件以核对")?;
        let (size, digest) = media.download(asset, &mut temporary, current)?;
        if size != file.size || digest != file.sha256() {
            return Err("原飞书记录的附件与本批素材不同".into());
        }
    }
    current()?;
    media.refresh_records()?;
    current()?;
    if !unchanged(&media) {
        return Err("原飞书记录在附件核对期间变化，请重新预览".into());
    }
    Ok(version.into())
}

fn failed(note: &str, error: &str) -> Value {
    json!({"noteKey":note,"status":"failed","error":error})
}

#[cfg(test)]
#[test]
fn import_preview_matches_legacy_fingerprint_and_table_requirements() {
    let sort = Collator::default_locale().unwrap();
    let hash = legacy_fingerprint(
        &sort,
        "主题",
        "模板",
        "xiaohongshu",
        "账号",
        vec![("2.png", 2), ("10.png", 10), ("封面.png", 1)],
    )
    .unwrap();
    assert_eq!(
        hash,
        "9fea148d599c13b6dfc7e2cdbf86e9d899ff8480ab3f91625f49edc4182face5"
    );
    let mut fields = [
        ("导入指纹", 1),
        ("标题", 1),
        ("正文", 1),
        ("标签", 1),
        ("发布时间", 5),
        ("内容类型", 3),
        ("素材", 17),
        ("小红书账号", 3),
        ("小红书发布状态", 3),
    ]
    .into_iter()
    .map(|(name, kind)| (name.to_owned(), kind))
    .collect::<BTreeMap<_, _>>();
    assert!(schema(Platform::Xiaohongshu, Some("bitbrowser"), false, &fields).is_err());
    assert!(schema(Platform::Xiaohongshu, None, false, &fields).is_ok());
    assert!(schema(Platform::Xiaohongshu, None, true, &fields).is_err());
    fields.insert(PRODUCT_CARD_FIELD.into(), 3);
    assert!(schema(Platform::Xiaohongshu, None, true, &fields).is_err());
    fields.insert(PRODUCT_CARD_FIELD.into(), 1);
    assert!(schema(Platform::Xiaohongshu, None, true, &fields).is_ok());
    fields.insert("小红书发布渠道".into(), 3);
    assert!(schema(Platform::Xiaohongshu, Some("bitbrowser"), false, &fields).is_ok());
    fields.insert("素材".into(), 1);
    assert!(schema(Platform::Xiaohongshu, Some("bitbrowser"), false, &fields).is_err());
    assert!(schema(Platform::Douyin, None, false, &fields).is_err());
    let accounts = json!([
        {"id":"old","platformName":"小红书","aliases":["已改名"]},
        {"id":"new","platformName":"小红书","aliases":["原名称"]},
    ]);
    assert!(current_account(&accounts, Platform::Xiaohongshu, "原名称", "old").is_err());
    assert!(current_account(&accounts, Platform::Xiaohongshu, "原名称", "new").is_ok());
}
