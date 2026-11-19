use super::{
    child, directory_current, ensure_dir, product_scope, project_directory, read_limited, settings,
    write_new, Backend,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::Ordering,
};
use time::{
    format_description::well_known::Rfc3339, Date, Month, OffsetDateTime, PrimitiveDateTime,
    UtcOffset,
};
mod submission;
mod writeback;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Action {
    Snapshot {
        scope: Scope,
    },
    Plan {
        scope: Scope,
        revision: String,
        targets: Vec<Target>,
        terms: Option<Terms>,
    },
    Fill {
        scope: Scope,
        plan_revision: String,
        read_only: Option<bool>,
    },
    Submit {
        scope: Scope,
        plan_revision: String,
        confirmed: bool,
    },
    Reconcile {
        scope: Scope,
        plan_revision: String,
    },
    FeishuPreview {
        scope: Scope,
        plan_revision: String,
        product_record_id: String,
    },
    FeishuApply {
        scope: Scope,
        plan_revision: String,
        writeback_revision: String,
        confirmed: bool,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Scope {
    project_id: String,
    product_id: String,
    seller_id: String,
    activity_id: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Kind {
    SinglePpt,
    Bundle,
}
#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Join,
    Reprice,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Target {
    sku_id: String,
    record_id: Option<String>,
    kind: Kind,
    operation: Operation,
    promo_price_fen: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Terms {
    name: String,
    start_at: Option<String>,
    end_at: Option<String>,
    duration_years: Option<u8>,
    auto_renew: Option<bool>,
}

pub(super) fn handle(backend: &Backend, action: Action) -> Result<Value, String> {
    let scope = match &action {
        Action::Snapshot { scope }
        | Action::Plan { scope, .. }
        | Action::Fill { scope, .. }
        | Action::Submit { scope, .. }
        | Action::Reconcile { scope, .. }
        | Action::FeishuPreview { scope, .. }
        | Action::FeishuApply { scope, .. } => scope,
    };
    let (cwd, root) = project_directory(backend, &scope.project_id)?;
    let app = &backend.engine.app_data;
    let binding = settings::qianfan_binding(app)?;
    let guard = || {
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        product_scope(backend, &scope.project_id, &cwd, &root)?;
        if settings::qianfan_binding(app)? != binding {
            return Err("千帆店铺配置已变化".into());
        }
        Ok(())
    };
    guard()?;
    let continuation = match &action {
        Action::Fill { plan_revision, .. }
        | Action::Submit { plan_revision, .. }
        | Action::Reconcile { plan_revision, .. }
        | Action::FeishuPreview { plan_revision, .. }
        | Action::FeishuApply { plan_revision, .. } => Some(plan_revision),
        _ => None,
    };
    if let Some(plan_revision) = continuation {
        if plan_revision.len() != 64
            || !plan_revision
                .bytes()
                .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
        {
            return Err("特价准备计划编号无效".into());
        }
        let goods = child(&root, "商品")?.ok_or("原特价计划不存在")?;
        let library = child(&goods, "千帆单品特价")?.ok_or("原特价计划不存在")?;
        let path = cwd.join("商品").join("千帆单品特价");
        let filename = format!("{plan_revision}.json");
        let bytes = read_limited(&library, &filename, 1_048_576)?;
        let plan: Value = serde_json::from_slice(&bytes).map_err(|_| "原特价计划不可读")?;
        let mut payload = plan.clone();
        payload
            .as_object_mut()
            .ok_or("原特价计划格式无效")?
            .remove("planRevision");
        if plan["planRevision"] != *plan_revision
            || fingerprint(&payload) != *plan_revision
            || plan["productId"] != scope.product_id
            || plan["sellerId"] != scope.seller_id
            || scope
                .activity_id
                .as_ref()
                .is_some_and(|id| plan["activity"]["activityId"] != *id)
            || plan["status"] != "planned"
        {
            return Err("特价活动、成员或原价已变化，请重新生成准备计划".into());
        }
        let current = || {
            guard()?;
            directory_current(&path, &library)
        };
        match &action {
            Action::FeishuPreview {
                product_record_id, ..
            } => {
                return writeback::run(
                    backend,
                    &binding,
                    &plan,
                    writeback::Operation::Preview(product_record_id),
                    &current,
                );
            }
            Action::FeishuApply {
                writeback_revision,
                confirmed: true,
                ..
            } => {
                return writeback::run(
                    backend,
                    &binding,
                    &plan,
                    writeback::Operation::Apply(writeback_revision),
                    &current,
                );
            }
            Action::FeishuApply { .. } => return Err("请核对并确认原飞书回填预览".into()),
            _ => (),
        }
        let editor_name = format!("{plan_revision}.editor.json");
        let attempt_name = format!("{plan_revision}.fill-attempt.json");
        current()?;
        let prior: Option<Value> = match library.symlink_metadata(&editor_name) {
            Ok(_) => Some(
                serde_json::from_slice(&read_limited(&library, &editor_name, 65_536)?)
                    .map_err(|_| "原特价编辑页记录无法读取")?,
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("原特价编辑页记录无法核对".into()),
        };
        if matches!(action, Action::Submit { .. } | Action::Reconcile { .. }) {
            if matches!(
                action,
                Action::Submit {
                    confirmed: false,
                    ..
                }
            ) {
                return Err("请明确确认本次特价计划的提交".into());
            }
            return submission::run(
                backend,
                &binding,
                &plan,
                prior.as_ref(),
                matches!(
                    action,
                    Action::Submit {
                        confirmed: true,
                        ..
                    }
                ),
                &current,
                || {
                    current()?;
                    if read_limited(&library, &filename, 1_048_576)? != bytes {
                        return Err("原特价计划文件已变化".into());
                    }
                    let actual = checked_snapshot(backend, &binding, scope, &current)?;
                    if plan["snapshotRevision"] != actual["revision"]
                        || plan["activity"]["activityId"] != actual["activity"]["activityId"]
                    {
                        return Err("商品原价或活动已变化，请重新生成特价计划".into());
                    }
                    Ok(())
                },
            );
        }
        if prior.is_none() {
            if matches!(
                action,
                Action::Fill {
                    read_only: Some(true),
                    ..
                }
            ) {
                return Err("原活动计划没有可回读的本次编辑页记录".into());
            }
            match library.symlink_metadata(&attempt_name) {
                Ok(_) => return Err("原特价填写尝试未登记编辑页，请先核对比特原窗口".into()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Err("原特价填写记录无法核对".into()),
            }
            let actual = checked_snapshot(backend, &binding, scope, &current)?;
            if plan["snapshotRevision"] != actual["revision"]
                || plan["activity"]["activityId"] != actual["activity"]["activityId"]
            {
                return Err("特价活动、成员或原价已变化，请重新生成准备计划".into());
            }
        }
        return crate::backend::publishing::fill_qianfan_promotion(
            backend,
            &binding,
            &plan,
            &current,
            prior.as_ref(),
            || {
                current()?;
                if read_limited(&library, &filename, 1_048_576)? != bytes {
                    return Err("原特价计划文件已变化".into());
                }
                write_new(
                    &library,
                    &attempt_name,
                    &serde_json::to_vec(&json!({"planRevision":plan_revision,"state":"started"}))
                        .map_err(|_| "特价填写记录无法生成")?,
                )
                .map_err(|_| "已有原特价填写尝试或目录不可写，请先核对原编辑页".to_owned())
            },
            |record| {
                current()?;
                let bytes = serde_json::to_vec(record).map_err(|_| "原特价编辑页记录无法生成")?;
                write_new(&library, &editor_name, &bytes)
                    .map_err(|_| "原特价编辑页记录无法保存".into())
            },
        );
    }
    let snapshot = checked_snapshot(backend, &binding, scope, &guard)?;
    let Action::Plan {
        revision: expected,
        targets,
        terms,
        ..
    } = &action
    else {
        return Ok(snapshot);
    };
    if snapshot["revision"] != *expected {
        return Err("商品原价或活动已变化，请重新查询特价".into());
    }
    let mut plan = build_plan(
        &snapshot,
        targets,
        terms.as_ref(),
        OffsetDateTime::now_utc(),
    )?;
    plan["windowId"] = json!(binding[1]);
    plan["snapshotRevision"] = snapshot["revision"].clone();
    let plan_id = fingerprint(&plan);
    plan["planRevision"] = json!(plan_id);
    let goods = ensure_dir(&root, "商品")?;
    let library = ensure_dir(&goods, "千帆单品特价")?;
    let path = cwd.join("商品").join("千帆单品特价");
    let filename = format!("{plan_id}.json");
    let bytes = serde_json::to_vec_pretty(&plan).map_err(|_| "千帆单品特价计划无法生成")?;
    guard()?;
    directory_current(&path, &library)?;
    match library.symlink_metadata(&filename) {
        Ok(_) => {
            if read_limited(&library, &filename, 1_048_576)? != bytes {
                return Err("同一活动的原计划文件已变化".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            write_new(&library, &filename, &bytes)?
        }
        Err(_) => return Err("千帆特价计划目录无法读取".into()),
    }
    guard()?;
    Ok(json!({"plan":plan,"path":path.join(filename)}))
}

fn checked_snapshot(
    backend: &Backend,
    binding: &[String; 3],
    scope: &Scope,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let mut snapshot = crate::backend::publishing::read_qianfan_promotion(
        backend,
        binding,
        &scope.product_id,
        &scope.seller_id,
        scope.activity_id.as_deref(),
        guard,
    )?;
    for field in ["activities", "members"] {
        if let Some(rows) = snapshot[field].as_array_mut() {
            rows.sort_by_cached_key(Value::to_string);
        }
    }
    let revision = fingerprint(&json!([scope.project_id, binding, snapshot]));
    snapshot["revision"] = json!(revision);
    Ok(snapshot)
}

fn build_plan(
    snapshot: &Value,
    targets: &[Target],
    terms: Option<&Terms>,
    now: OffsetDateTime,
) -> Result<Value, String> {
    if snapshot["needsActivityChoice"] == true {
        return Err("该商品有多个活动，请先选择活动编号".into());
    }
    if targets.is_empty() || targets.len() > 100 {
        return Err("请选择至少一个本次参与的规格".into());
    }
    let sku_rows = snapshot["skus"].as_array().ok_or("原商品规格未读回")?;
    let skus = sku_rows
        .iter()
        .filter_map(|sku| Some((sku["skuId"].as_str()?, sku)))
        .collect::<HashMap<_, _>>();
    let member_rows = snapshot["members"].as_array().ok_or("已有活动规格未读回")?;
    let members = member_rows
        .iter()
        .filter_map(|sku| Some((sku["skuId"].as_str()?, sku["promoPriceFen"].as_u64()?)))
        .collect::<HashMap<_, _>>();
    if skus.len() != sku_rows.len() || members.len() != member_rows.len() {
        return Err("平台规格编号重复或价格缺失".into());
    }
    let activity = &snapshot["activity"];
    let create = activity.is_null();
    if !create && terms.is_some() {
        return Err("已有活动保留活动名称、时间和续期设置".into());
    }
    let mut seen = HashSet::new();
    let mut records = HashSet::new();
    let mut bundle_seen = false;
    let mut changes = Vec::new();
    let mut preserved = Vec::new();
    for target in targets {
        if !seen.insert(&target.sku_id) {
            return Err("目标平台规格重复".into());
        }
        if let Some(record) = &target.record_id {
            if !record.starts_with("rec")
                || !(4..=160).contains(&record.len())
                || !record
                    .bytes()
                    .all(|id| id.is_ascii_alphanumeric() || matches!(id, b'-' | b'_'))
                || !records.insert(record)
            {
                return Err("飞书规格编号无效或重复".into());
            }
        }
        let sku = skus
            .get(target.sku_id.as_str())
            .ok_or("指定规格不属于本次商品")?;
        if target.kind == Kind::Bundle && std::mem::replace(&mut bundle_seen, true) {
            return Err("同一商品只可指定一个「全部打包」规格".into());
        }
        let previous = members.get(target.sku_id.as_str()).copied();
        if target.operation == Operation::Join && previous.is_some() {
            preserved
                .push(json!({"skuId":target.sku_id,"name":sku["name"],"reason":"alreadyJoined"}));
            continue;
        }
        if target.operation == Operation::Reprice && previous.is_none() {
            return Err("改价的规格必须已在指定活动中".into());
        }
        let price = sku["priceFen"].as_u64().ok_or("目标规格原价无法核对")?;
        let promo = target.promo_price_fen.unwrap_or(match target.kind {
            Kind::SinglePpt => 1290,
            Kind::Bundle => 4990,
        });
        if promo == 0 || promo >= price {
            return Err("促销价必须低于选中规格的当前原价".into());
        }
        if previous == Some(promo) {
            preserved.push(json!({"skuId":target.sku_id,"name":sku["name"],"reason":"samePrice"}));
        } else {
            changes.push(
                json!({"skuId":target.sku_id,"name":sku["name"],"recordId":target.record_id,
                "operation": if target.operation==Operation::Join {"join"} else {"reprice"},
                "originalPriceFen":price,"beforePromoPriceFen":previous,"promoPriceFen":promo}),
            );
        }
    }
    let settings = if create {
        new_activity(terms.ok_or("新活动需要明确名称与时间设置")?, now)?
    } else {
        activity.clone()
    };
    Ok(
        json!({"version":1,"status":if changes.is_empty(){"matched"}else{"planned"},
        "productId":snapshot["productId"],"sellerId":snapshot["sellerId"],"shopName":snapshot["shopName"],
        "activity":settings,"changes":changes,"preserved":preserved,"baselineMembers":member_rows}),
    )
}

fn new_activity(terms: &Terms, now: OffsetDateTime) -> Result<Value, String> {
    if terms.name.trim().is_empty()
        || terms.name.trim() != terms.name
        || terms.name.len() > 240
        || terms.name.chars().any(char::is_control)
    {
        return Err("请输入明确的活动名称".into());
    }
    let offset = UtcOffset::from_hms(8, 0, 0).map_err(|_| "活动时区无效")?;
    let parse = |value: &str| -> Result<OffsetDateTime, String> {
        OffsetDateTime::parse(value, &Rfc3339)
            .map(|time| time.to_offset(offset))
            .map_err(|_| "活动时间必须包含日期、时刻和时区".into())
    };
    let start = terms
        .start_at
        .as_deref()
        .map(parse)
        .transpose()?
        .unwrap_or_else(|| now.to_offset(offset));
    let years = terms.duration_years.unwrap_or(1);
    if !(1..=2).contains(&years) {
        return Err("新活动期限须为一年或两年".into());
    }
    let anniversary = |years: u8| {
        let year = start.year() + i32::from(years);
        let date = Date::from_calendar_date(year, start.month(), start.day())
            .or_else(|error| {
                if start.month() == Month::February && start.day() == 29 {
                    Date::from_calendar_date(year, Month::February, 28)
                } else {
                    Err(error)
                }
            })
            .map_err(|_| "活动结束日期无效")?;
        Ok::<_, String>(PrimitiveDateTime::new(date, start.time()).assume_offset(offset))
    };
    let end = terms
        .end_at
        .as_deref()
        .map(parse)
        .transpose()?
        .unwrap_or(anniversary(years)?);
    if end <= start || end > anniversary(2)? {
        return Err("活动结束必须晚于开始且最长两年".into());
    }
    Ok(
        json!({"activityId":null,"name":terms.name,"startAt":start.format(&Rfc3339).map_err(|_|"活动日期无效")?,
        "endAt":end.format(&Rfc3339).map_err(|_|"活动日期无效")?,"autoRenew":terms.auto_renew.unwrap_or(true)}),
    )
}

fn fingerprint(value: &Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string()))
}

#[cfg(test)]
#[test]
fn qianfan_promotion_plan_only_changes_selected_members() {
    let snapshot = json!({"productId":"p","skuId":"seller","activity":{"activityId":"active","name":"原活动","autoRenew":false},"skus":[
        {"skuId":"sku1","name":"第一课","priceFen":1990},{"skuId":"sku2","name":"第二课","priceFen":1990}],
        "members":[{"skuId":"sku1","promoPriceFen":1490}]});
    let now = OffsetDateTime::parse("2028-02-29T00:00:00Z", &Rfc3339).unwrap();
    let join = Target {
        sku_id: "sku1".into(),
        record_id: None,
        kind: Kind::SinglePpt,
        operation: Operation::Join,
        promo_price_fen: None,
    };
    let add = Target {
        sku_id: "sku2".into(),
        record_id: None,
        kind: Kind::SinglePpt,
        operation: Operation::Join,
        promo_price_fen: None,
    };
    let plan = build_plan(&snapshot, &[join, add], None, now).unwrap();
    assert_eq!(plan["changes"][0]["skuId"], "sku2");
    assert_eq!(plan["changes"][0]["promoPriceFen"], 1290);
    assert_eq!(plan["preserved"][0]["skuId"], "sku1");
    assert_eq!(plan["activity"], snapshot["activity"]);
    let terms = Terms {
        name: "测试活动".into(),
        start_at: None,
        end_at: None,
        duration_years: None,
        auto_renew: None,
    };
    let activity = new_activity(&terms, now).unwrap();
    assert_eq!(activity["endAt"], "2029-02-28T08:00:00+08:00");
}
