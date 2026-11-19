use super::super::{
    ambient, directory_current, ensure_dir, read_limited, settings, write_new, Backend,
};
use super::{fingerprint, submission};
use crate::backend::publishing::product_records;
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::ErrorKind,
    path::{Path, PathBuf},
};
use time::OffsetDateTime;

const PRICE: &str = "已核验促销价";
const TIME: &str = "特价核验时间";
const STATE: &str = "执行状态";
const NOTE: &str = "处理结果";
const LIMIT: u64 = 1_048_576;

#[derive(Clone, Copy)]
pub(super) enum Operation<'a> {
    Preview(&'a str),
    Apply(&'a str),
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Intent {
    plan_revision: String,
    activity: String,
    destination: String,
    product_record: String,
    rows: Vec<Row>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    id: String,
    sku: String,
    price: u64,
    time: u64,
    before: String,
    note: String,
}

pub(super) fn run(
    backend: &Backend,
    binding: &[String; 3],
    plan: &Value,
    operation: Operation<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    submission::with_verified(backend, binding, plan, guard, |activity, active| {
        let app = &backend.engine.app_data;
        let plan_revision = plan["planRevision"].as_str().ok_or("原特价计划版本无效")?;
        let profile = settings::feishu_profile(app)?;
        let destination = fingerprint(&json!([profile[0], profile[2], profile[3], profile[4]]));
        let state = State::open(app, plan_revision)?;
        let current = || {
            active()?;
            state.current()?;
            if settings::feishu_profile(app)? != profile {
                return Err("原飞书连接或规格表已变化".into());
            }
            Ok(())
        };
        let targets = targets(plan)?;
        let ids = targets
            .iter()
            .map(|(record, _, _)| record.to_string())
            .collect::<Vec<_>>();
        let loaded = match operation {
            Operation::Apply(revision) => {
                if !digest(revision) {
                    return Err("本次飞书回写确认版本无效".into());
                }
                let intent: Intent = state
                    .get(&format!("{revision}.json"))?
                    .ok_or("原飞书回写预览不存在")?;
                if fingerprint(
                    &serde_json::to_value(&intent).map_err(|_| "原飞书回写预览无法核对")?,
                ) != revision
                    || intent.plan_revision != plan_revision
                    || intent.activity != activity
                    || intent.destination != destination
                    || intent.rows.len() != targets.len()
                    || intent
                        .rows
                        .iter()
                        .zip(&targets)
                        .any(|(row, (id, sku, price))| {
                            row.id != *id || row.sku != *sku || row.price != *price
                        })
                {
                    return Err("原飞书回写范围或确认内容已变化".into());
                }
                Some((revision, intent))
            }
            Operation::Preview(_) => None,
        };
        let parent = match (&operation, &loaded) {
            (Operation::Preview(id), _) => *id,
            (_, Some((_, intent))) => intent.product_record.as_str(),
            _ => return Err("缺少原飞书商品记录".into()),
        };
        if !record_id(parent) {
            return Err("请指定原飞书商品记录编号".into());
        }
        current()?;
        let mut records = product_records(&profile, parent, &ids, &current)?;
        let platform = plan["productId"].as_str().ok_or("原千帆商品编号缺失")?;
        let product_name = owns_product(&records.product, parent, platform)?;
        let fields = records.promotion_fields(&current)?;
        schema(&fields)?;
        let indexed = records
            .skus
            .iter()
            .filter_map(|row| Some((row["record_id"].as_str()?, row)))
            .collect::<HashMap<_, _>>();
        for (record, sku, _) in &targets {
            let row = indexed.get(record).ok_or("原飞书规格未读回")?;
            owns(row, record, sku, parent)?;
        }
        if let Some((revision, intent)) = loaded {
            return apply(&state, plan, &intent, revision, &mut records, &current);
        }
        let stamp = u64::try_from(OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000)
            .map_err(|_| "原核验时间无法记录")?;
        let rows = targets
            .iter()
            .map(|(id, sku, price)| {
                let row = indexed.get(id).ok_or("原飞书规格未读回")?;
                change(row, id, sku, *price, stamp, activity)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let intent = Intent {
            plan_revision: plan_revision.into(),
            activity: activity.into(),
            destination,
            product_record: parent.into(),
            rows,
        };
        let revision =
            fingerprint(&serde_json::to_value(&intent).map_err(|_| "飞书回写预览无法生成")?);
        current()?;
        state.put(&format!("{revision}.json"), &intent)?;
        Ok(
            json!({"state":"writeback_preview","planRevision":plan_revision,"writebackRevision":revision,
            "productId":plan["productId"],"sellerId":plan["sellerId"],"activityId":activity,
            "productRecordId":parent,"productName":product_name,"baseId":profile[2],"skuTableId":profile[4],
            "targets":intent.rows.iter().map(|row|json!({"recordId":row.id,"skuId":row.sku,
                "promoPriceFen":row.price})).collect::<Vec<_>>()}),
        )
    })
}

fn owns_product(row: &Value, record: &str, platform: &str) -> Result<String, String> {
    if row["record_id"] != record {
        return Err("本次飞书商品回读不符".into());
    }
    let fields = &row["fields"];
    let id = text(&fields["平台商品ID"])?;
    let expected_path = format!("/app-item/good/edit/{platform}");
    let link = &fields["商品后台链接"];
    let link = link["link"]
        .as_str()
        .map(str::to_owned)
        .map(Ok)
        .unwrap_or_else(|| text(link))?;
    let link = link.trim();
    if !id.is_empty() && id != platform {
        return Err("飞书商品的平台编号与原千帆商品不符".into());
    }
    if id.is_empty() && link.is_empty() {
        return Err("飞书商品须有原千帆商品编号或后台链接".into());
    }
    if !link.is_empty() {
        let address = if let Some((_, address)) = link
            .strip_suffix(')')
            .and_then(|text| text.split_once("]("))
        {
            address
        } else {
            link
        };
        let parsed = tauri::Url::parse(address).map_err(|_| "飞书千帆后台链接无效")?;
        if parsed.origin().ascii_serialization() != "https://ark.xiaohongshu.com"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.path() != expected_path
            || parsed
                .query_pairs()
                .any(|(key, value)| key == "isDraft" && value != "false")
        {
            return Err("飞书商品的后台链接与原千帆商品不符".into());
        }
    }
    let title = text(&fields["商品标题"])?;
    if title.trim().is_empty() || title.len() > 4096 {
        return Err("原飞书商品标题无法核对".into());
    }
    Ok(title)
}

fn targets(plan: &Value) -> Result<Vec<(&str, &str, u64)>, String> {
    let changes = plan["changes"]
        .as_array()
        .filter(|rows| !rows.is_empty() && rows.len() <= 100)
        .ok_or("本次没有可回填的特价规格")?;
    let mut records = HashSet::new();
    let mut skus = HashSet::new();
    changes
        .iter()
        .map(|row| {
            let id = row["recordId"]
                .as_str()
                .filter(|id| record_id(id) && records.insert(*id))
                .ok_or("每个目标规格须在原特价计划中提供唯一飞书记录编号")?;
            let sku = row["skuId"]
                .as_str()
                .filter(|sku| sku.len() == 24 && digest_chars(sku) && skus.insert(*sku))
                .ok_or("原千帆规格编号无效或重复")?;
            let price = row["promoPriceFen"]
                .as_u64()
                .filter(|price| *price > 0 && *price <= 9_007_199_254_740_991)
                .ok_or("已核对的千帆促销价无法写回")?;
            Ok((id, sku, price))
        })
        .collect()
}

fn schema(fields: &[Value]) -> Result<(), String> {
    for (name, field_type) in [(PRICE, 2), (TIME, 5), (STATE, 3), (NOTE, 1)] {
        let mut matching = fields.iter().filter(|row| row["field_name"] == name);
        let field = matching
            .next()
            .filter(|row| row["type"] == field_type)
            .ok_or_else(|| format!("飞书规格表缺少可用字段「{name}」"))?;
        if matching.next().is_some() {
            return Err(format!("飞书规格表有重复字段「{name}」"));
        }
        if name == STATE
            && !field["property"]["options"]
                .as_array()
                .is_some_and(|options| options.iter().any(|option| option["name"] == "已提交"))
        {
            return Err("飞书规格表「执行状态」缺少现有「已提交」选项".into());
        }
    }
    Ok(())
}

fn owns(row: &Value, id: &str, sku: &str, parent: &str) -> Result<(), String> {
    let fields = &row["fields"];
    if row["record_id"] != id
        || text(&fields["商品记录ID"]).as_deref() != Ok(parent)
        || text(&fields["平台规格ID"]).as_deref() != Ok(sku)
    {
        return Err("飞书规格的商品或千帆规格归属与原计划不符".into());
    }
    Ok(())
}

fn text(value: &Value) -> Result<String, String> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) => Ok(text.clone()),
        Value::Array(parts) => parts
            .iter()
            .map(|part| {
                if part.as_object().is_some_and(|part| {
                    part.keys()
                        .all(|key| matches!(key.as_str(), "text" | "type"))
                }) && (part["type"].is_null() || part["type"] == "text")
                {
                    return part["text"].as_str().ok_or("飞书文本结构无法核对");
                }
                part.as_str()
                    .ok_or("飞书原字段含不同类型的内容，无法无损追加")
            })
            .collect::<Result<String, _>>()
            .map_err(str::to_owned),
        _ => Err("飞书原字段无法核对为文本".into()),
    }
}

fn status(value: &Value) -> bool {
    value == "已提交"
        || value
            .as_array()
            .is_some_and(|values| values.len() == 1 && values[0] == "已提交")
}
fn note_line(price: u64, activity: &str) -> String {
    format!(
        "单品特价提交并回读核验成功；促销价：{}.{:02}元；活动ID：{activity}",
        price / 100,
        price % 100
    )
}
fn append(original: &str, line: &str) -> String {
    if original.lines().any(|existing| existing == line) {
        return original.into();
    }
    if original.is_empty() {
        return line.into();
    }
    format!("{original}\n{line}")
}
fn baseline(fields: &Value) -> String {
    fingerprint(&json!([
        fields[PRICE],
        fields[TIME],
        fields[STATE],
        fields[NOTE]
    ]))
}
fn change(
    raw: &Value,
    id: &str,
    sku: &str,
    price: u64,
    stamp: u64,
    activity: &str,
) -> Result<Row, String> {
    let fields = &raw["fields"];
    let original = text(&fields[NOTE])?;
    let note = append(&original, &note_line(price, activity));
    if note.len() > 80_000 {
        return Err("飞书「处理结果」过长，无法无损追加".into());
    }
    let time = if note == original
        && status(&fields[STATE])
        && crate::backend::product_price_fen(&fields[PRICE]) == Some(price)
    {
        fields[TIME]
            .as_u64()
            .filter(|time| *time > 0)
            .unwrap_or(stamp)
    } else {
        stamp
    };
    Ok(Row {
        id: id.into(),
        sku: sku.into(),
        price,
        time,
        before: baseline(fields),
        note: fingerprint(&json!(note)),
    })
}
fn matches(raw: &Value, row: &Row) -> bool {
    let fields = &raw["fields"];
    crate::backend::product_price_fen(&fields[PRICE]) == Some(row.price)
        && fields[TIME].as_u64() == Some(row.time)
        && status(&fields[STATE])
        && text(&fields[NOTE]).is_ok_and(|note| fingerprint(&json!(note)) == row.note)
}
fn payload(raw: &Value, row: &Row, activity: &str) -> Result<Value, String> {
    let fields = &raw["fields"];
    if baseline(fields) != row.before {
        return Err("飞书规格相关字段自预览后已变化".into());
    }
    let note = append(&text(&fields[NOTE])?, &note_line(row.price, activity));
    if fingerprint(&json!(note)) != row.note {
        return Err("飞书追加内容与确认预览不符".into());
    }
    let price = json!(row.price as f64 / 100.0);
    if crate::backend::product_price_fen(&price) != Some(row.price) {
        return Err("飞书价格格式无法保留原数值".into());
    }
    Ok(json!({(PRICE):price,(TIME):row.time,(STATE):"已提交",(NOTE):note}))
}

fn apply(
    state: &State,
    plan: &Value,
    intent: &Intent,
    revision: &str,
    records: &mut crate::backend::publishing::ProductRecords,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    match state.get::<Value>("approved.json")? {
        Some(prior) if prior["revision"] == revision => (),
        Some(_) => return Err("本次活动已有其他飞书回写确认，请先回查原版本".into()),
        None => {
            for row in &intent.rows {
                let original = records
                    .skus
                    .iter()
                    .find(|item| item["record_id"] == row.id)
                    .ok_or("原飞书规格未读回")?;
                if !matches(original, row) {
                    payload(original, row, &intent.activity)?;
                }
            }
            guard()?;
            state.put("approved.json", &json!({"revision":revision}))?;
        }
    }
    let mut results = Vec::with_capacity(intent.rows.len());
    for row in &intent.rows {
        let result = (|| -> Result<(bool, Option<String>), String> {
            let original = records.refresh_promotion_row(&row.id, guard)?;
            owns(&original, &row.id, &row.sku, &intent.product_record)?;
            if matches(&original, row) {
                return Ok((true, None));
            }
            let attempt = format!("{}.attempt.json", row.id);
            if state.get::<Value>(&attempt)?.is_some() {
                return Ok((false, Some("原规格回写结果待回查".into())));
            }
            payload(&original, row, &intent.activity)?;
            guard()?;
            state.put(&attempt, &json!({"revision":revision,"recordId":row.id}))?;
            // Bitable's update API does not take the previously read field values.
            let latest = records.refresh_promotion_row(&row.id, guard)?;
            owns(&latest, &row.id, &row.sku, &intent.product_record)?;
            if matches(&latest, row) {
                return Ok((true, None));
            }
            let fields = payload(&latest, row, &intent.activity)?;
            let updated = records.update_promotion_row(&row.id, &fields, guard);
            let observed = records.refresh_promotion_row(&row.id, guard)?;
            owns(&observed, &row.id, &row.sku, &intent.product_record)?;
            if matches(&observed, row) {
                return Ok((true, None));
            }
            Ok((
                false,
                Some(
                    updated
                        .err()
                        .unwrap_or_else(|| "飞书字段实际读回待确认".into()),
                ),
            ))
        })();
        let (ok, reason) = result.unwrap_or_else(|reason| (false, Some(reason)));
        results.push(json!({"recordId":row.id,"skuId":row.sku,"verified":ok,"reason":reason}));
    }
    let verified = results.iter().filter(|row| row["verified"] == true).count();
    Ok(
        json!({"state":if verified==intent.rows.len(){"writeback_verified"}else{"writeback_pending"},
        "planRevision":intent.plan_revision,"writebackRevision":revision,"activityId":intent.activity,
        "productId":plan["productId"],"sellerId":plan["sellerId"],"verifiedCount":verified,"targets":results}),
    )
}

fn record_id(id: &str) -> bool {
    id.starts_with("rec")
        && (4..=160).contains(&id.len())
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}
fn digest(id: &str) -> bool {
    id.len() == 64 && digest_chars(id)
}
fn digest_chars(id: &str) -> bool {
    id.bytes()
        .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

struct State {
    dir: Dir,
    path: PathBuf,
}
impl State {
    fn open(app: &Path, revision: &str) -> Result<Self, String> {
        if !digest(revision) {
            return Err("原特价计划编号无效".into());
        }
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let base = ensure_dir(
            &ensure_dir(&root, "product-workspace")?,
            "qianfan-promotion-feishu",
        )?;
        let dir = ensure_dir(&base, revision)?;
        let path = app
            .join("product-workspace")
            .join("qianfan-promotion-feishu")
            .join(revision);
        directory_current(&path, &dir)?;
        Ok(Self { dir, path })
    }
    fn current(&self) -> Result<(), String> {
        directory_current(&self.path, &self.dir)
    }
    fn get<T: serde::de::DeserializeOwned>(&self, name: &str) -> Result<Option<T>, String> {
        self.current()?;
        match self.dir.symlink_metadata(name) {
            Ok(_) => (),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("飞书特价回写记录无法读取".into()),
        }
        serde_json::from_slice(&read_limited(&self.dir, name, LIMIT)?)
            .map(Some)
            .map_err(|_| "飞书特价回写记录格式无效".into())
    }
    fn put(&self, name: &str, value: &impl Serialize) -> Result<(), String> {
        self.current()?;
        let bytes = serde_json::to_vec(value).map_err(|_| "飞书特价回写记录无法生成")?;
        if bytes.len() as u64 > LIMIT {
            return Err("飞书回写记录超出可保存范围".into());
        }
        write_new(&self.dir, name, &bytes)
            .map_err(|_| "已有回写记录或无法保存，请回查原规格".to_owned())?;
        #[cfg(unix)]
        self.dir
            .try_clone()
            .and_then(|dir| dir.into_std_file().sync_all())
            .map_err(|_| "飞书回写记录未同步")?;
        self.current()
    }
}

#[cfg(test)]
#[test]
fn qianfan_promotion_writeback_preserves_unchanged_values_and_rejects_drift() {
    let activity = "a".repeat(24);
    let sku = "b".repeat(24);
    let mut product = json!({"record_id":"recProduct","fields":{"商品标题":"课堂课件"}});
    assert!(owns_product(&product, "recProduct", "platform").is_err());
    product["fields"]["商品后台链接"] =
        json!({"link":"https://ark.xiaohongshu.com/app-item/good/edit/platform"});
    assert_eq!(
        owns_product(&product, "recProduct", "platform").unwrap(),
        "课堂课件"
    );
    assert!(owns_product(&product, "recProduct", "other").is_err());
    product["fields"]["商品后台链接"] =
        json!({"link":"https://ark.xiaohongshu.com/app-item/good/edit/platform?isDraft=true"});
    assert!(owns_product(&product, "recProduct", "platform").is_err());
    let mut raw = json!({"record_id":"recSku","fields":{"商品记录ID":"recProduct","平台规格ID":sku,
        (PRICE):19.90,(TIME):1600,(STATE):"已提交",(NOTE):[{"type":"text","text":"此前记录"}]}});
    assert!(owns(&raw, "recSku", &sku, "recProduct").is_ok());
    assert!(owns(&raw, "recSku", &sku, "recOther").is_err());
    let row = change(&raw, "recSku", &sku, 1290, 1700, &activity).unwrap();
    let output = payload(&raw, &row, &activity).unwrap();
    assert_eq!(output[PRICE], 12.90);
    assert!(output[NOTE].as_str().unwrap().starts_with("此前记录\n"));
    raw["fields"][NOTE] = json!("另一次结果");
    assert!(payload(&raw, &row, &activity).is_err());
    for (key, value) in output.as_object().unwrap() {
        raw["fields"][key] = value.clone();
    }
    assert!(matches(&raw, &row));
    let again = change(&raw, "recSku", &sku, 1290, 1800, &activity).unwrap();
    assert_eq!(again.time, 1700);
    assert_eq!(again.note, row.note);
}
