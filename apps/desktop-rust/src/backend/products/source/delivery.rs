use super::{record_id, share_id, text};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
};
use tauri::Url;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

pub(super) fn selected_records(source: &Value) -> Result<Vec<String>, String> {
    let skus = source["skus"]
        .as_array()
        .ok_or("本次核对的飞书规格无法读取")?;
    let mut seen = HashSet::new();
    skus.iter()
        .map(|sku| {
            let id = sku["deliveryShareRecordId"]
                .as_str()
                .filter(|id| record_id(id))
                .ok_or_else(|| {
                    format!(
                        "规格 {} 缺少唯一发货分享记录",
                        sku["recordId"].as_str().unwrap_or_default()
                    )
                })?;
            if !seen.insert(id) {
                return Err("多个规格关联了同一条飞书发货记录".into());
            }
            Ok(id.to_owned())
        })
        .collect()
}

pub(super) struct Verified {
    pub(super) receipt: Value,
    pub(super) fields: Vec<Value>,
}

pub(super) fn verify(
    source: &Value,
    sku_rows: &[Value],
    share_rows: &[Value],
    table: &str,
    note_template: Option<&str>,
) -> Result<Verified, String> {
    verify_at(
        source,
        sku_rows,
        share_rows,
        table,
        OffsetDateTime::now_utc(),
        note_template,
    )
}

fn indexed(rows: &[Value]) -> Result<HashMap<&str, &Value>, String> {
    let mut result = HashMap::new();
    for row in rows {
        let id = row["record_id"]
            .as_str()
            .filter(|id| record_id(id))
            .ok_or("飞书返回缺少记录编号")?;
        if !row["fields"].is_object() || result.insert(id, &row["fields"]).is_some() {
            return Err("飞书返回了重复或无法识别的发货资料".into());
        }
    }
    Ok(result)
}

fn verify_at(
    source: &Value,
    sku_rows: &[Value],
    share_rows: &[Value],
    table: &str,
    now: OffsetDateTime,
    note_template: Option<&str>,
) -> Result<Verified, String> {
    let product = source["productRecordId"]
        .as_str()
        .filter(|id| record_id(id))
        .ok_or("本次发货商品无法核对")?;
    let skus = source["skus"].as_array().ok_or("本次发货规格无法核对")?;
    let shares = selected_records(source)?;
    let sku_records = indexed(sku_rows)?;
    let registry = indexed(share_rows)?;
    if skus.len() != sku_records.len() || shares.len() != registry.len() {
        return Err("飞书没有返回本次全部规格和发货记录".into());
    }
    let mut urls = HashSet::new();
    let mut proof = Vec::with_capacity(skus.len());
    let mut receipts = Vec::with_capacity(skus.len());
    let mut fields = Vec::new();
    for (sku, share_record_id) in skus.iter().zip(shares) {
        let id = sku["recordId"].as_str().ok_or("本次发货规格无法核对")?;
        let sku_fields = sku_records.get(id).ok_or("规格记录与本次核对范围不符")?;
        let share_fields = registry
            .get(share_record_id.as_str())
            .ok_or("分享记录与本次规格不符")?;
        let mut check = || -> Result<_, String> {
            if text(&sku_fields["商品记录ID"]).as_deref() != Some(product)
                || share_id(&sku_fields["发货分享记录"])? != Some(share_record_id.as_str())
                || share_id(&share_fields["关联商品"])? != Some(product)
                || share_id(&share_fields["关联规格"])? != Some(id)
            {
                return Err("分享记录的商品或规格归属不符".into());
            }
            let status = &share_fields["分享状态"];
            if status.as_array().is_some_and(|parts| parts.len() != 1)
                || text(status).as_deref() != Some("有效")
            {
                return Err("分享记录当前状态不是「有效」".into());
            }
            let mut identity = Vec::new();
            for field in ["网盘账号标识", "网盘对象ID", "网盘完整路径"] {
                let expected = identity_text(&sku_fields[field]);
                let observed = identity_text(&share_fields[field]);
                if expected.is_none() || expected != observed {
                    return Err(format!("分享记录与规格的{field}缺失或不符"));
                }
                identity.push(expected);
            }
            let valid_days = share_fields["有效天数"]
                .as_f64()
                .filter(|value| value.is_finite() && *value >= 0.0)
                .ok_or("分享有效天数无效")?;
            let expiry = expires_at(&share_fields["到期时间"], valid_days, now)?;
            let code = text(&share_fields["提取码"])
                .filter(|code| code.len() == 4 && code.bytes().all(|ch| ch.is_ascii_alphanumeric()))
                .ok_or("分享登记缺少四位提取码")?;
            let note = note_template
                .map(|template| verify_delivery_note(template, &code))
                .transpose()?;
            let link = &share_fields["分享链接"];
            let raw = link
                .as_str()
                .or_else(|| link["link"].as_str())
                .ok_or("分享登记缺少完整链接")?;
            let (url_key, delivery_link) = link_identity_and_delivery_url(raw, &code)?;
            if !urls.insert(url_key) {
                return Err("多个规格使用了同一份网盘分享".into());
            }
            Ok((
                expiry,
                json!([id, share_record_id, identity, valid_days, expiry, delivery_link, code]),
                note.map(|note| json!({"recordId":id,"link":delivery_link,"note":note})),
            ))
        };
        let (expiry, evidence, delivery) =
            check().map_err(|error| format!("规格 {id}：{error}"))?;
        proof.push(evidence);
        fields.extend(delivery);
        receipts.push(json!({"recordId":id,"shareRecordId":share_record_id,"expiresAtMs":expiry}));
    }
    let revision = &source["sourceRevision"];
    let digest = Sha256::digest(json!([revision, table, proof]).to_string());
    Ok(Verified {
        receipt: json!({"sourceRevision":revision,"deliveryRevision":format!("{digest:x}"),"skus":receipts}),
        fields,
    })
}

fn verify_delivery_note(template: &str, code: &str) -> Result<String, String> {
    let note = template.replace("{extraction_code}", code);
    if !template.contains("{extraction_code}")
        || !note
            .split(|ch: char| !ch.is_ascii_alphanumeric())
            .any(|part| part == code)
    {
        return Err("发货说明需要在独立位置填写本规格提取码".into());
    }
    for label in ["提取码", "提取密码"] {
        for (index, _) in note.match_indices(label) {
            let suffix = &note[index + label.len()..];
            let code_start = suffix
                .trim_start_matches(|ch: char| ch.is_whitespace() || matches!(ch, ':' | '：'));
            let code_len = code_start
                .bytes()
                .take_while(u8::is_ascii_alphanumeric)
                .count();
            if code_len == 4 && &code_start[..4] != code {
                return Err("发货说明中有与登记结果冲突的提取码".into());
            }
        }
    }
    Ok(note)
}

#[cfg(test)]
#[test]
fn product_delivery_validates_reciprocal_links_expiry_and_private_access() {
    let source = json!({"sourceRevision":"revision","productRecordId":"recProduct","skus":[
        {"recordId":"recFirst","deliveryShareRecordId":"recShareFirst"},
        {"recordId":"recSecond","deliveryShareRecordId":"recShareSecond"},
    ]});
    let sku = |id, share, object| {
        json!({"record_id":id,"fields":{
            "商品记录ID":"recProduct","发货分享记录":{"link_record_ids":[share]},
            "网盘账号标识":"account","网盘对象ID":object,"网盘完整路径":"/课件",
        }})
    };
    let share = |id, sku, object, url, days, expiry| {
        json!({"record_id":id,"fields":{
            "关联商品":["recProduct"],"关联规格":[{"id":sku}],"分享状态":["有效"],
            "网盘账号标识":"account","网盘对象ID":object,"网盘完整路径":"/课件",
            "有效天数":days,"到期时间":expiry,"分享链接":url,"提取码":"a1b2",
        }})
    };
    let skus = vec![
        sku("recSecond", "recShareSecond", 2),
        sku("recFirst", "recShareFirst", 1),
    ];
    let shares = vec![
        share(
            "recShareFirst",
            "recFirst",
            "1",
            "https://pan.baidu.com/s/1ExampleABC?pwd=a1b2",
            0,
            Value::Null,
        ),
        share(
            "recShareSecond",
            "recSecond",
            "2",
            "https://pan.baidu.com/s/1ExampleDEF",
            7,
            json!("2035-05-02T08:00:00+08:00"),
        ),
    ];
    let now = OffsetDateTime::parse("2035-05-01T00:00:00Z", &Rfc3339).unwrap();
    let verify = |rows: &[Value]| verify_at(&source, &skus, rows, "tblShares", now, None);
    let verified = verify(&shares).unwrap();
    assert!(verified.fields.is_empty());
    let with_note = verify_at(
        &source,
        &skus,
        &shares,
        "tblShares",
        now,
        Some("提取码：{extraction_code}。打开链接即可。"),
    )
    .unwrap();
    assert_eq!(
        with_note.fields[0]["link"],
        "https://pan.baidu.com/s/1ExampleABC?pwd=a1b2"
    );
    assert_eq!(
        with_note.fields[1]["link"],
        "https://pan.baidu.com/s/1ExampleDEF?pwd=a1b2"
    );
    let mut legacy_mcp = shares.clone();
    legacy_mcp[1]["fields"]["分享链接"] = json!("https://pan.baidu.com/netdisk/share?surl=ExampleDEF");
    let verified_legacy = verify_at(
        &source,
        &skus,
        &legacy_mcp,
        "tblShares",
        now,
        Some("提取码：{extraction_code}"),
    )
    .unwrap();
    assert_eq!(
        verified_legacy.fields[1]["link"],
        "https://pan.baidu.com/s/1ExampleDEF?pwd=a1b2"
    );
    let mut duplicate_same_surl = shares.clone();
    duplicate_same_surl[1]["fields"]["分享链接"] =
        json!("https://pan.baidu.com/netdisk/share?surl=ExampleABC");
    assert!(verify(&duplicate_same_surl).is_err());
    let receipt = verified.receipt;
    assert_eq!(receipt["skus"][0]["recordId"], "recFirst");
    assert!(receipt["skus"][0]["expiresAtMs"].is_null());
    assert!(receipt["skus"][1]["expiresAtMs"].as_i64().unwrap() > now.unix_timestamp() * 1000);
    let serialized = receipt.to_string();
    for private in ["a1b2", "pan.baidu.com", "/课件"] {
        assert!(!serialized.contains(private));
    }
    assert!(
        verify_delivery_note("提取码：{extraction_code}。打开链接输入提取码。", "a1b2").is_ok()
    );
    assert!(verify_delivery_note("提取码：{extraction_code}。提取码 b2c3", "a1b2").is_err());
    for (field, invalid) in [
        ("关联规格", json!(["recOther"])),
        ("网盘完整路径", json!("/另一商品")),
        ("到期时间", json!(now.unix_timestamp() * 1000)),
        ("提取码", json!("bad")),
        (
            "分享链接",
            json!("https://pan.baidu.com/s/1ExampleDEF?pwd=diff"),
        ),
        (
            "分享链接",
            json!("https://pan.baidu.com/share/init?surl=ExampleABC&from=other"),
        ),
    ] {
        let mut wrong = shares.clone();
        wrong[1]["fields"][field] = invalid;
        assert!(verify(&wrong).is_err(), "{field}");
    }
}

fn identity_text(value: &Value) -> Option<Cow<'_, str>> {
    let text = match value {
        Value::Number(number) if number.as_i64().is_some() || number.as_u64().is_some() => {
            Cow::Owned(number.to_string())
        }
        Value::String(text) => Cow::Borrowed(text.as_str()),
        _ => Cow::Owned(text(value)?),
    };
    (!text.trim().is_empty() && !text.chars().any(char::is_control)).then_some(text)
}

fn expires_at(value: &Value, days: f64, now: OffsetDateTime) -> Result<Option<i64>, String> {
    if value.is_null() {
        return if days == 0.0 {
            Ok(None)
        } else {
            Err("有限期分享缺少到期时间".into())
        };
    }
    let ms = if let Some(raw) = value.as_str() {
        let iso = if raw.as_bytes().get(10) == Some(&b' ') {
            Cow::Owned(raw.replacen(' ', "T", 1))
        } else {
            Cow::Borrowed(raw)
        };
        let time =
            OffsetDateTime::parse(&iso, &Rfc3339).map_err(|_| "分享到期时间缺少时区或格式无效")?;
        (time.unix_timestamp_nanos() / 1_000_000) as i64
    } else {
        value
            .as_f64()
            .filter(|value| value.is_finite() && (0.0..=253_402_300_799_999.0).contains(value))
            .ok_or("分享到期时间无效")? as i64
    };
    if i128::from(ms) * 1_000_000 <= now.unix_timestamp_nanos() {
        return Err("分享已经到期".into());
    }
    Ok(Some(ms))
}

fn link_identity_and_delivery_url(raw: &str, code: &str) -> Result<(String, String), String> {
    let url = Url::parse(raw)
        .ok()
        .filter(|url| {
            raw.len() <= 8192
                && !raw
                    .chars()
                    .any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
                && matches!(url.scheme(), "https" | "http")
                && url.host_str() == Some("pan.baidu.com")
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && url.fragment().is_none()
                && raw
                    .strip_prefix(&format!("{}://", url.scheme()))
                    .and_then(|rest| rest.split(['/', '?', '#']).next())
                    == Some("pan.baidu.com")
        })
        .ok_or("分享链接不是可核对的百度网盘链接")?;
    if url
        .query_pairs()
        .any(|(key, value)| key == "pwd" && value != code)
    {
        return Err("链接内的提取码与登记提取码冲突".into());
    }
    let identifier = |value: &str, max_len: usize| {
        !value.is_empty()
            && value.len() <= max_len
            && value
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
    };
    if let Some(short) = url
        .path()
        .strip_prefix("/s/")
        .filter(|id| identifier(id, 256))
    {
        let canonical = short
            .strip_prefix('1')
            .filter(|id| !id.is_empty())
            .unwrap_or(short);
        return Ok((
            format!("short:{canonical}"),
            format!("https://pan.baidu.com/s/{short}?pwd={code}"),
        ));
    }
    let unique = |field, max_len| {
        let mut values = url
            .query_pairs()
            .filter(|(key, _)| key == field)
            .map(|(_, value)| value);
        values
            .next()
            .filter(|value| identifier(value, max_len) && values.next().is_none())
    };
    match url.path() {
        "/netdisk/share" => unique("surl", 255).map(|id| {
            (
                format!("short:{id}"),
                format!("https://pan.baidu.com/s/1{id}?pwd={code}"),
            )
        }),
        "/share/init" => unique("surl", 255).map(|id| {
            (
                format!("short:{id}"),
                format!("https://pan.baidu.com/s/1{id}?pwd={code}"),
            )
        }),
        "/share/link" => unique("shareid", 256)
            .zip(unique("uk", 256))
            .map(|(id, owner)| (format!("legacy:{owner}:{id}"), raw.to_owned())),
        _ => None,
    }
    .ok_or("分享链接缺少明确的百度分享编号".into())
}
