use super::{product_scope, project_directory, settings, Backend};
use crate::backend::publishing::product_records;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::atomic::Ordering,
};
mod delivery;
mod draft;
mod images;
mod save;
pub(super) use draft::readback as readback_draft;
pub(super) use draft::Request as DraftRequest;
pub(crate) use save::delivery_digest as draft_delivery_digest;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    pub(super) product_record_id: String,
    pub(super) sku_record_ids: Vec<String>,
    pub(super) source_shop: String,
}

pub(super) fn read(
    backend: &Backend,
    project: &str,
    input: Input,
    active: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    load(backend, project, input, Action::Read, active)
}

pub(super) fn download(
    backend: &Backend,
    project: &str,
    input: Input,
    revision: &str,
) -> Result<Value, String> {
    load(backend, project, input, Action::Download(revision), &|| {
        Ok(())
    })
}

pub(super) fn check_delivery(
    backend: &Backend,
    project: &str,
    input: Input,
    revision: &str,
    share_table: &str,
) -> Result<Value, String> {
    load(
        backend,
        project,
        input,
        Action::CheckDelivery {
            revision,
            share_table,
        },
        &|| Ok(()),
    )
}

pub(super) fn prepare_draft(
    backend: &Backend,
    project: &str,
    input: Input,
    revision: &str,
    request: DraftRequest,
    editor_revision: Option<&str>,
    operation: DraftOperation,
) -> Result<Value, String> {
    load(
        backend,
        project,
        input,
        Action::PrepareDraft {
            revision,
            request: &request,
            editor_revision,
            operation,
        },
        &|| Ok(()),
    )
}

#[derive(Clone, Copy)]
pub(super) enum DraftOperation {
    Prepare,
    Editor,
    Images,
    Save,
}

#[derive(Clone, Copy)]
enum Action<'a> {
    Read,
    Download(&'a str),
    CheckDelivery {
        revision: &'a str,
        share_table: &'a str,
    },
    PrepareDraft {
        revision: &'a str,
        request: &'a DraftRequest,
        editor_revision: Option<&'a str>,
        operation: DraftOperation,
    },
}

fn load(
    backend: &Backend,
    project: &str,
    input: Input,
    action: Action<'_>,
    active: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    active()?;
    if !record_id(&input.product_record_id)
        || input.sku_record_ids.is_empty()
        || input.sku_record_ids.len() > 100
        || input.sku_record_ids.iter().any(|id| !record_id(id))
        || input.sku_record_ids.iter().collect::<HashSet<_>>().len() != input.sku_record_ids.len()
        || input.source_shop.is_empty()
        || input.source_shop.trim() != input.source_shop
        || input.source_shop.len() > 1024
        || input.source_shop.chars().any(char::is_control)
    {
        return Err("请提供飞书源店铺、商品编号和不重复的规格记录编号".into());
    }
    let (cwd, root) = project_directory(backend, project)?;
    let app = &backend.engine.app_data;
    let profile = settings::feishu_profile(app)?;
    let guard = || {
        active()?;
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        product_scope(backend, project, &cwd, &root)?;
        if settings::feishu_profile(app)? != profile {
            return Err("商品飞书配置已变化，请重新读取".into());
        }
        Ok(())
    };
    let mut records = product_records(
        &profile,
        &input.product_record_id,
        &input.sku_record_ids,
        &guard,
    )?;
    let mut result = preview(&input, &records.product, &records.skus)?;
    let source = json!([
        project,
        profile[0],
        profile[2],
        profile[3],
        profile[4],
        result["sourceRevision"]
    ]);
    result["sourceRevision"] = json!(format!("{:x}", Sha256::digest(source.to_string())));
    guard()?;
    let revision = match action {
        Action::Read => None,
        Action::Download(revision)
        | Action::CheckDelivery { revision, .. }
        | Action::PrepareDraft { revision, .. } => Some(revision),
    };
    if let Some(revision) = revision {
        if result["sourceRevision"] != revision {
            return Err("飞书商品资料已变化，请重新读取后再操作".into());
        }
    }
    match action {
        Action::Read => Ok(result),
        Action::Download(_) => {
            images::store(&cwd, &root, &result, &guard, |image, output, current| {
                records.download_image(image.record, image.field, image.index, output, &current)
            })
        }
        Action::CheckDelivery { share_table, .. } => {
            let ids = delivery::selected_records(&result)?;
            let shares = records.delivery_records(share_table, &ids, &guard)?;
            let receipt = delivery::verify(&result, &records.skus, &shares, share_table, None)?;
            guard()?;
            Ok(receipt.receipt)
        }
        Action::PrepareDraft {
            request,
            editor_revision,
            operation,
            ..
        } => {
            let ids = delivery::selected_records(&result)?;
            let shares = records.delivery_records(&request.share_table_id, &ids, &guard)?;
            let receipt = delivery::verify(
                &result,
                &records.skus,
                &shares,
                &request.share_table_id,
                Some(&request.note_template),
            )?;
            if receipt.receipt["deliveryRevision"] != request.delivery_revision {
                return Err("发货分享已变化，请重新核对后准备草稿".into());
            }
            draft::prepare(
                backend,
                project,
                &cwd,
                &root,
                &result,
                request,
                &receipt.fields,
                editor_revision,
                operation,
                &guard,
            )
        }
    }
}

fn record_id(value: &str) -> bool {
    value.starts_with("rec")
        && (4..=160).contains(&value.len())
        && value
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}

fn text(value: &Value) -> Option<String> {
    if let Some(value) = value.as_str() {
        return Some(value.to_owned());
    }
    if let Some(parts) = value.as_array() {
        return parts
            .iter()
            .map(|part| part.as_str().or_else(|| part["text"].as_str()))
            .collect();
    }
    value["text"]
        .as_str()
        .or_else(|| value["name"].as_str())
        .map(str::to_owned)
}

pub(crate) fn price_fen(value: &Value) -> Option<u64> {
    let decimal = match value {
        Value::String(text) => text.trim().to_owned(),
        Value::Number(number) => number.to_string(),
        _ => return None,
    };
    let (yuan, fraction) = decimal.split_once('.').unwrap_or((&decimal, ""));
    let digits = |value: &str| value.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(yuan) || !digits(fraction) {
        return None;
    }
    let fraction = fraction.trim_end_matches('0');
    let cents = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<u64>().ok()?.checked_mul(10)?,
        2 => fraction.parse().ok()?,
        _ => return None,
    };
    let result = yuan
        .parse::<u64>()
        .ok()?
        .checked_mul(100)?
        .checked_add(cents)?;
    (result > 0).then_some(result)
}

fn natural(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        let number = value.as_f64()?;
        (number >= 0.0 && number <= 9_007_199_254_740_991.0 && number.fract() == 0.0)
            .then_some(number as u64)
    })
}

fn asset_list(value: &Value, maximum: usize) -> Result<Vec<Value>, String> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    value.as_array().filter(|rows| rows.len() <= maximum).ok_or("飞书商品图片字段格式或数量无效")?
        .iter()
        .map(|entry| {
            let name = entry["name"].as_str().filter(|name| !name.is_empty() && name.len() <= 1024
                && !name.chars().any(char::is_control)).ok_or("飞书图片缺少有效文件名")?;
            let size = entry["size"].as_u64().filter(|size| *size > 0).ok_or("飞书图片缺少有效文件大小")?;
            let token = entry["file_token"].as_str().filter(|token| !token.is_empty()
                && token.len() <= 160 && token.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_')))
                .ok_or("飞书图片缺少有效附件编号")?;
            Ok(json!({"name":name,"bytes":size,"fileIdentity":format!("{:x}", Sha256::digest(token))}))
        }).collect()
}

fn share_id(value: &Value) -> Result<Option<&str>, String> {
    let ids = value
        .get("link_record_ids")
        .or_else(|| value.get("record_ids"))
        .unwrap_or(value);
    if ids.is_null() {
        return Ok(None);
    }
    let ids = ids.as_array().ok_or("规格发货分享关联的格式无效")?;
    match ids.as_slice() {
        [] => Ok(None),
        [entry] => entry
            .as_str()
            .or_else(|| entry["record_id"].as_str())
            .or_else(|| entry["id"].as_str())
            .filter(|id| record_id(id))
            .map(Some)
            .ok_or("规格发货分享关联编号无效".into()),
        _ => Err("每个规格须关联唯一的发货分享记录".into()),
    }
}

fn preview(input: &Input, product: &Value, rows: &[Value]) -> Result<Value, String> {
    let fields = &product["fields"];
    if product["record_id"] != input.product_record_id
        || text(&fields["店铺"]).as_deref() != Some(input.source_shop.as_str())
    {
        return Err("飞书商品记录或源店铺与指定范围不符".into());
    }
    let title = text(&fields["商品标题"])
        .filter(|text| !text.trim().is_empty())
        .ok_or("飞书商品缺少标题")?;
    let description = text(&fields["详情页描述"]);
    let main = asset_list(&fields["主图"], 10)?;
    let details = asset_list(&fields["详情图"], 100)?;
    let ordered: HashMap<_, _> = rows
        .iter()
        .filter_map(|row| Some((row["record_id"].as_str()?, row)))
        .collect();
    if ordered.len() != input.sku_record_ids.len() || rows.len() != ordered.len() {
        return Err("飞书未返回完整的规格记录".into());
    }
    let mut names = HashSet::new();
    let mut skus = Vec::with_capacity(ordered.len());
    for id in &input.sku_record_ids {
        let row = &ordered.get(id.as_str()).ok_or("飞书未返回指定规格记录")?["fields"];
        if text(&row["商品记录ID"]).as_deref() != Some(input.product_record_id.as_str()) {
            return Err("指定规格关联到其他飞书商品".into());
        }
        let name = text(&row["规格名称"])
            .filter(|name| !name.trim().is_empty())
            .ok_or("飞书规格缺少名称")?;
        if !names.insert(name.clone()) {
            return Err("飞书商品存在同名规格".into());
        }
        let price =
            price_fen(row.get("商品规格价").unwrap_or(&row["价格"])).ok_or("飞书规格价格无效")?;
        let stock = [&row["库存"], &fields["默认库存"]]
            .into_iter()
            .find(|value| !value.is_null())
            .map(|value| natural(value).ok_or("飞书规格或商品库存无效"))
            .transpose()?
            .unwrap_or(1000);
        let images = asset_list(&row["规格图"], 1)?;
        skus.push(json!({"recordId":id,"name":name,"priceFen":price,"stock":stock,"pages":natural(&row["页数"]),
            "images":images,"deliveryShareRecordId":share_id(&row["发货分享记录"])?}));
    }
    let mut summary = json!({"productRecordId":input.product_record_id,"sourceShop":input.source_shop,
        "title":title,"description":description,"mainImages":main,"detailImages":details,"skus":skus});
    summary.sort_all_objects();
    summary["sourceRevision"] = json!(format!("{:x}", Sha256::digest(summary.to_string())));
    Ok(summary)
}

#[cfg(test)]
#[test]
fn product_source_preserves_sku_order_and_does_not_return_attachment_credentials() {
    let input = Input {
        product_record_id: "recProduct".into(),
        source_shop: "资料店".into(),
        sku_record_ids: vec!["recSecond".into(), "recFirst".into()],
    };
    let image = json!({"name":"封面.png","size":4096,"file_token":"attachment-private",
        "url":"https://example.invalid/private"});
    let product = json!({"record_id":"recProduct","fields":{
        "商品标题":[{"text":"小学"},{"text":"课件"}],"店铺":"资料店","默认库存":99,"主图":[image]}});
    let sku = |id, name, stock| {
        json!({"record_id":id,"fields":{
        "商品记录ID":"recProduct","规格名称":name,"商品规格价":"2.10","库存":stock,
        "发货分享记录":{"link_record_ids":["recShare"]}}})
    };
    let mut rows = vec![
        sku("recFirst", "第一课", json!(4)),
        sku("recSecond", "第二课", Value::Null),
    ];
    let result = preview(&input, &product, &rows).unwrap();
    assert_eq!(result["skus"][0]["recordId"], "recSecond");
    assert_eq!(result["skus"][0]["priceFen"], 210);
    assert_eq!(result["skus"][0]["stock"], 99);
    assert_eq!(result["skus"][1]["stock"], 4);
    assert_eq!(result["skus"][0]["deliveryShareRecordId"], "recShare");
    assert!(!result.to_string().contains("attachment-private"));
    assert!(!result.to_string().contains("https://example.invalid"));
    rows[0]["fields"]["商品记录ID"] = json!("recOther");
    assert!(preview(&input, &product, &rows).is_err());
}
