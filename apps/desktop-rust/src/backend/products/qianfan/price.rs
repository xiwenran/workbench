use super::{compatible_sku_snapshot, read, Input, SkuValue};
use crate::backend::{
    products::{
        ambient, directory_current, ensure_dir, product_scope, project_directory, read_limited,
        settings, Backend,
    },
    publishing::{apply_qianfan_sku, private_new_file},
};
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};

const MAX_RECORD: u64 = 6 * 1024 * 1024;
const MAX_PRICE: u64 = 9_007_199_254_740_991;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(in crate::backend::products) enum Action {
    Plan {
        project_id: String,
        product_id: String,
        draft: bool,
        expected_seller_id: String,
        sku_id: String,
        price_fen: u64,
    },
    PlanField {
        project_id: String,
        product_id: String,
        draft: bool,
        expected_seller_id: String,
        sku_id: String,
        value: SkuValue,
    },
    Read {
        project_id: String,
        edit_id: String,
    },
    ReadProduct {
        project_id: String,
        product_id: String,
        draft: bool,
    },
    Approve {
        project_id: String,
        edit_id: String,
        revision: String,
        confirmed: bool,
    },
    Reconcile {
        project_id: String,
        edit_id: String,
        revision: String,
    },
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Planned,
    Submitting,
    Unknown,
    Verified,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    project: String,
    cwd: PathBuf,
    binding: [String; 3],
    baseline: Value,
    sku: String,
    name: String,
    before: SkuValue,
    after: SkuValue,
    status: Status,
}

impl Record {
    fn revision(&self) -> Result<String, String> {
        let bytes = serde_json::to_vec(self).map_err(|_| "原价格记录无法核对")?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
    fn view(&self, key: &str) -> Result<Value, String> {
        let status = if self.status == Status::Submitting {
            Status::Unknown
        } else {
            self.status
        };
        let mut view = json!({"editId":key,"revision":self.revision()?,"status":status,
            "productId":self.baseline["productId"],"shopName":self.baseline["shopName"],"sellerId":self.baseline["sellerId"],
            "draft":self.baseline["draft"],"skuId":self.sku,"skuName":self.name,"kind":self.after.kind(),
            "before":self.before,"after":self.after});
        if matches!(self.after, SkuValue::Price(_)) {
            view["beforePriceFen"] = view["before"].clone();
            view["afterPriceFen"] = view["after"].clone();
        }
        Ok(view)
    }
    fn input(&self) -> Result<Input, String> {
        let product = self.baseline["productId"]
            .as_str()
            .ok_or("原商品编号无效")?;
        let draft = self.baseline["draft"]
            .as_bool()
            .ok_or("原千帆商品类型无效")?;
        let seller = self.baseline["sellerId"].as_str().ok_or("原卖家编号无效")?;
        Ok(Input {
            project_id: self.project.clone(),
            product_id: product.into(),
            draft: Some(draft),
            expected_seller_id: Some(seller.into()),
        })
    }
}
fn record_key(project: &str, product: &str, draft: bool) -> String {
    format!(
        "{:x}",
        Sha256::digest(json!([project, product, draft]).to_string())
    )
}
fn file_name(key: &str) -> Result<String, String> {
    if key.len() == 64
        && key
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(format!("{key}.json"))
    } else {
        Err("千帆价格计划编号无效".into())
    }
}

struct Journal {
    path: PathBuf,
    dir: Dir,
}
impl Journal {
    fn open(app: &Path) -> Result<Self, String> {
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let base = ensure_dir(&root, "product-workspace")?;
        let dir = ensure_dir(&base, "qianfan-prices")?;
        let journal = Self {
            path: app.join("product-workspace/qianfan-prices"),
            dir,
        };
        journal.current()?;
        Ok(journal)
    }
    fn current(&self) -> Result<(), String> {
        directory_current(&self.path, &self.dir)
    }
    fn read(&self, key: &str) -> Result<Option<Record>, String> {
        let name = file_name(key)?;
        self.current()?;
        match self.dir.symlink_metadata(&name) {
            Ok(_) => (),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("原价格记录无法读取".into()),
        }
        let record: Record = serde_json::from_slice(&read_limited(&self.dir, &name, MAX_RECORD)?)
            .map_err(|_| "原价格记录无法读取")?;
        let input = record.input()?;
        if record.baseline["nonPriceFingerprint"]
            .as_str()
            .is_none_or(|fingerprint| file_name(fingerprint).is_err())
        {
            return Err("原价格计划缺少完整商品基线".into());
        }
        if !matches!(record.after, SkuValue::Price(_))
            && record.baseline["nonEditableFingerprint"]
                .as_str()
                .is_none_or(|value| file_name(value).is_err())
        {
            return Err("原规格计划缺少完整商品基线".into());
        }
        if record_key(
            &record.project,
            &input.product_id,
            input.draft == Some(true),
        ) != key
            || !valid_value(&record.after)
            || original(&record.baseline, &record.sku, &record.after)?
                != (record.name.as_str(), record.before.clone())
        {
            return Err("原价格计划和商品归属无法核对".into());
        }
        Ok(Some(record))
    }
    fn save(&self, key: &str, record: &Record) -> Result<(), String> {
        let name = file_name(key)?;
        self.current()?;
        let bytes = serde_json::to_vec(record).map_err(|_| "原价格记录无法保存")?;
        if bytes.len() as u64 > MAX_RECORD {
            return Err("当前商品价格基线超过可保存范围".into());
        }
        let mut temp = tempfile::Builder::new()
            .prefix(".qianfan-price-")
            .make_in(&self.path, private_new_file)
            .map_err(|_| "价格私有回执无法创建")?;
        temp.write_all(&bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| "价格回执无法写入")?;
        let temp = temp.into_temp_path();
        self.current()?;
        self.dir
            .rename(
                temp.file_name().ok_or("价格暂存回执无效")?,
                &self.dir,
                &name,
            )
            .map_err(|_| "价格回执无法保存")?;
        #[cfg(unix)]
        self.dir
            .try_clone()
            .and_then(|dir| dir.into_std_file().sync_all())
            .map_err(|_| "价格回执无法同步")?;
        Ok(())
    }
}

fn original<'a>(
    baseline: &'a Value,
    sku: &str,
    after: &SkuValue,
) -> Result<(&'a str, SkuValue), String> {
    let rows = baseline["skus"]
        .as_array()
        .ok_or("千帆商品未返回规格清单")?;
    let item = rows
        .iter()
        .find(|row| row["skuId"] == sku)
        .ok_or("原商品没有此规格编号")?;
    let name = item["name"].as_str().ok_or("原千帆规格无法核对名称")?;
    if matches!(after, SkuValue::Delivery { .. })
        && baseline["skuFieldFingerprints"][sku]["deliveryKnown"] != true
    {
        return Err("千帆没有返回完整的原发货链接和说明，暂不能编辑".into());
    }
    let previous = after.in_row(item).ok_or("原千帆规格字段无法核对")?;
    if rows.iter().filter(|row| row["name"] == name).count() != 1 {
        return Err("存在同名千帆规格，暂时无法唯一定位编辑控件".into());
    }
    if let SkuValue::Name(next) = after {
        if rows
            .iter()
            .any(|row| row["skuId"] != sku && row["name"] == *next)
        {
            return Err("新规格名称已在此商品使用".into());
        }
    }
    Ok((name, previous))
}

fn valid_value(value: &SkuValue) -> bool {
    match value {
        SkuValue::Price(price) => (1..=MAX_PRICE).contains(price),
        SkuValue::Name(name) => {
            !name.is_empty()
                && name == name.trim()
                && name.len() <= 4096
                && !name.chars().any(char::is_control)
        }
        SkuValue::Delivery { link, content } => {
            (link.is_empty()
                || (link.len() <= 8192
                    && !link.chars().any(char::is_control)
                    && tauri::Url::parse(link).ok().is_some_and(|url| {
                        matches!(url.scheme(), "http" | "https")
                            && url.host_str().is_some()
                            && url.username().is_empty()
                            && url.password().is_none()
                    })))
                && content.len() <= 16384
                && !content
                    .chars()
                    .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
        }
    }
}

fn expected(record: &Record) -> Result<Value, String> {
    let mut state = record.baseline.clone();
    let row = state["skus"]
        .as_array_mut()
        .and_then(|rows| rows.iter_mut().find(|row| row["skuId"] == record.sku))
        .ok_or("无法从原商品定位规格")?;
    record.after.apply(row);
    Ok(state)
}

fn matches_saved(record: &Record, observed: &Value) -> Result<bool, String> {
    let mut expected = expected(record)?;
    let kind = record.after.kind();
    if kind == "price" && expected.get("skuFieldFingerprints").is_none() {
        return Ok(compatible_sku_snapshot(&expected, observed));
    }
    let mut observed = observed.clone();
    let found = observed["skus"]
        .as_array_mut()
        .and_then(|rows| rows.iter_mut().find(|row| row["skuId"] == record.sku));
    let Some(row) = found else {
        return Ok(false);
    };
    if record.after.in_row(row).as_ref() != Some(&record.after) {
        return Ok(false);
    }
    record.after.apply(row);
    for snapshot in [&mut expected, &mut observed] {
        let field = snapshot["skuFieldFingerprints"][&record.sku]
            .as_object_mut()
            .and_then(|fields| fields.remove(kind));
        if field.is_none() {
            return Ok(false);
        }
        if kind != "price" {
            snapshot
                .as_object_mut()
                .ok_or("规格读回格式无效")?
                .remove("nonPriceFingerprint");
        }
    }
    Ok(expected == observed)
}

pub(in crate::backend::products) fn handle(
    backend: &Backend,
    operation: Action,
    active: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    active()?;
    let _lock = backend
        .product_prices
        .lock()
        .map_err(|_| "千帆价格记录暂不可修改")?;
    let project = match &operation {
        Action::Plan { project_id, .. }
        | Action::PlanField { project_id, .. }
        | Action::Read { project_id, .. }
        | Action::ReadProduct { project_id, .. }
        | Action::Approve { project_id, .. }
        | Action::Reconcile { project_id, .. } => project_id,
    };
    let (cwd, root) = project_directory(backend, project)?;
    let binding = settings::qianfan_binding(&backend.engine.app_data)?;
    let journal = Journal::open(&backend.engine.app_data)?;
    let scope = || {
        active()?;
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        product_scope(backend, project, &cwd, &root)?;
        if settings::qianfan_binding(&backend.engine.app_data)? != binding {
            return Err("原千帆窗口和店铺已变化，请重新核对".into());
        }
        journal.current()
    };
    scope()?;
    let planned = match &operation {
        Action::Plan {
            product_id,
            draft,
            expected_seller_id,
            sku_id,
            price_fen,
            ..
        } => Some((
            product_id,
            *draft,
            expected_seller_id,
            sku_id,
            SkuValue::Price(*price_fen),
        )),
        Action::PlanField {
            product_id,
            draft,
            expected_seller_id,
            sku_id,
            value,
            ..
        } => Some((
            product_id,
            *draft,
            expected_seller_id,
            sku_id,
            value.clone(),
        )),
        _ => None,
    };
    if let Some((product_id, draft, seller, sku, after)) = planned {
        if seller.is_empty() || !valid_value(&after) {
            return Err("请提供有效的规格变更与原卖家编号".into());
        }
        let key = record_key(project, product_id, draft);
        if let Some(previous) = journal.read(&key)? {
            if matches!(previous.status, Status::Submitting | Status::Unknown) {
                if previous.cwd == cwd && previous.binding == binding {
                    return previous.view(&key);
                }
                return Err("原商品保存结果待核对，请按原店铺恢复".into());
            }
        }
        let baseline = read(
            backend,
            Input {
                project_id: project.clone(),
                product_id: product_id.clone(),
                draft: Some(draft),
                expected_seller_id: Some(seller.clone()),
            },
            &scope,
        )?;
        let (name, before) = original(&baseline, sku, &after)?;
        if after == before {
            return Err("新值与原规格一致".into());
        }
        let name = name.to_owned();
        let record = Record {
            project: project.clone(),
            cwd: cwd.clone(),
            binding: binding.clone(),
            baseline,
            sku: sku.clone(),
            name,
            before,
            after,
            status: Status::Planned,
        };
        scope()?;
        journal.save(&key, &record)?;
        return record.view(&key);
    }
    let key = match &operation {
        Action::Read { edit_id, .. }
        | Action::Approve { edit_id, .. }
        | Action::Reconcile { edit_id, .. } => edit_id.clone(),
        Action::ReadProduct {
            product_id, draft, ..
        } => record_key(project, product_id, *draft),
        _ => unreachable!(),
    };
    let mut record = journal.read(&key)?.ok_or("未找到本次千帆规格计划")?;
    if record.project != *project || record.cwd != cwd || record.binding != binding {
        return Err("规格计划属于其他商品工作区、比特窗口或店铺".into());
    }
    match &operation {
        Action::Read { .. } | Action::ReadProduct { .. } => (),
        Action::Approve {
            revision,
            confirmed: true,
            ..
        } => {
            if record.revision()? != *revision {
                return Err("规格计划或回执已变化，请重新读取".into());
            }
            if record.status == Status::Planned {
                commit(backend, &journal, &key, &mut record, &scope)?;
            }
        }
        Action::Reconcile { revision, .. } => {
            if record.revision()? != *revision {
                return Err("规格回执已变化，请重新读取".into());
            }
            if matches!(record.status, Status::Submitting | Status::Unknown) {
                reconcile(backend, &journal, &key, &mut record, &scope)?;
            }
        }
        _ => return Err("请本人核对原规格和变更内容后确认".into()),
    }
    scope()?;
    record.view(&key)
}

fn commit(
    backend: &Backend,
    journal: &Journal,
    key: &str,
    record: &mut Record,
    scope: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let [address, window, _] = record.binding.clone();
    let baseline = record.baseline.clone();
    let sku = record.sku.clone();
    let mut marked = false;
    let before = record.before.clone();
    let after = record.after.clone();
    let outcome = apply_qianfan_sku(
        backend,
        &address,
        &window,
        &baseline,
        &sku,
        &before,
        &after,
        scope,
        || {
            record.status = Status::Submitting;
            journal.save(key, record)?;
            marked = true;
            Ok(())
        },
    );
    if !marked {
        return outcome.and(Err("原价格保存未取得提交记录".into()));
    }
    scope()?;
    record.status = Status::Unknown;
    journal.save(key, record)?;
    // A click report alone is not sufficient, including when the original
    // browser connection was lost. Only a fresh business read closes the item.
    let _ = outcome;
    reconcile(backend, journal, key, record, scope)
}

fn reconcile(
    backend: &Backend,
    journal: &Journal,
    key: &str,
    record: &mut Record,
    scope: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    match read(backend, record.input()?, scope) {
        Ok(snapshot) if matches_saved(record, &snapshot)? => {
            scope()?;
            record.status = Status::Verified;
            journal.save(key, record)
        }
        Ok(_) | Err(_) => {
            scope()?;
            if record.status == Status::Submitting {
                record.status = Status::Unknown;
                journal.save(key, record)?;
            }
            Ok(())
        }
    }
}

#[cfg(test)]
#[test]
fn qianfan_price_expected_snapshot_changes_only_one_price_and_persists_unknown() {
    let temp = tempfile::tempdir().unwrap();
    let path = dunce::canonicalize(temp.path()).unwrap();
    let journal = Journal::open(&path).unwrap();
    let mut record = Record {
        cwd: path,
        project: "project".into(),
        binding: ["addr".into(), "window".into(), "shop".into()],
        baseline: json!({"productId":"one","sellerId":"seller","draft":false,"nonPriceFingerprint":"a".repeat(64),"skus":[
            {"skuId":"s1","name":"第一课","priceFen":199,"stock":10},
            {"skuId":"s2","name":"第二课","priceFen":299,"stock":20}
        ]}),
        sku: "s1".into(),
        name: "第一课".into(),
        before: SkuValue::Price(199),
        after: SkuValue::Price(239),
        status: Status::Planned,
    };
    let plan = record.revision().unwrap();
    let expected = expected(&record).unwrap();
    assert_eq!(
        expected["skus"][0],
        json!({"skuId":"s1","name":"第一课","priceFen":239,"stock":10})
    );
    assert_eq!(expected["skus"][1], record.baseline["skus"][1]);
    let key = record_key("project", "one", false);
    record.status = Status::Submitting;
    journal.save(&key, &record).unwrap();
    let mut new = journal.read(&key).unwrap().unwrap();
    assert_ne!(new.revision().unwrap(), plan);
    assert_eq!(new.view(&key).unwrap()["status"], "unknown");
    assert_eq!(serde_json::to_value(&new).unwrap()["after"], 239);
    let mut modern = expected;
    modern["nonEditableFingerprint"] = json!("b".repeat(64));
    modern["skuFieldFingerprints"] = json!({});
    assert!(matches_saved(&new, &modern).unwrap());

    new.baseline["nonEditableFingerprint"] = json!("b".repeat(64));
    new.baseline["skuFieldFingerprints"] = json!({
        "s1":{"name":"names1","price":"price1","delivery":"delivery1","deliveryKnown":true},
        "s2":{"name":"names2","price":"price2","delivery":"delivery2","deliveryKnown":false}
    });
    new.before = SkuValue::Name("第一课".into());
    new.after = SkuValue::Name("新名称".into());
    let mut observed = self::expected(&new).unwrap();
    observed["nonPriceFingerprint"] = json!("c".repeat(64));
    observed["skuFieldFingerprints"]["s1"]["name"] = json!("updated");
    assert!(matches_saved(&new, &observed).unwrap());
    observed["skuFieldFingerprints"]["s2"]["delivery"] = json!("unrelated raw change");
    assert!(!matches_saved(&new, &observed).unwrap());

    let delivery = SkuValue::Delivery {
        link: String::new(),
        content: "发货说明".into(),
    };
    assert!(original(&new.baseline, "s2", &delivery).is_err());
    assert!(original(&new.baseline, "s1", &delivery).is_ok());
    new.baseline["skus"][1]["name"] = "第一课".into();
    assert!(original(&new.baseline, "s1", &new.after).is_err());
}
