use super::{Fetch, Url};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

const HOSTS: &[&str] = &[
    "www.xiaohongshu.com",
    "xiaohongshu.com",
    "mall.xiaohongshu.com",
];
const API_HOST: &str = "mall.xiaohongshu.com";
const API_PATH: &str = "/api/store/jpd/edith/detail/h5/toc";
const SECTIONS: &[&str] = &[
    "descriptionH5",
    "priceH5",
    "sellerH5",
    "carouselH5",
    "graphicDetailsV4",
    "selectedH5",
];

pub(super) fn target(url: &Url) -> Result<Option<String>, String> {
    if !url.host_str().is_some_and(|host| HOSTS.contains(&host)) {
        return Ok(None);
    }
    let mut ids = BTreeSet::new();
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    if let Some((prefix, id)) = path.rsplit_once('/') {
        if prefix.rsplit('/').next().is_some_and(|segment| {
            matches!(segment, "goods-detail" | "goods" | "product" | "products")
        }) && !id.is_empty()
        {
            ids.insert(id.to_owned());
        }
    }
    for (_, id) in url.query_pairs().filter(|(key, value)| {
        matches!(
            key.as_ref(),
            "item_id" | "sku_id" | "goods_id" | "product_id"
        ) && !value.is_empty()
    }) {
        ids.insert(id.into_owned());
    }
    if ids.len() > 1 {
        return Err("商品标识存在歧义，请使用单个商品分享链接".into());
    }
    let Some(id) = ids.into_iter().next() else {
        return Ok(None);
    };
    if !(1..=128).contains(&id.len())
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("商品标识无效".into());
    }
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("请选择小红书官方 HTTPS 商品链接".into());
    }
    Ok(Some(id))
}

pub(super) fn collect(fetch: &mut Fetch, id: &str) -> Result<(Value, String), String> {
    let mut url =
        Url::parse(&format!("https://{API_HOST}{API_PATH}")).map_err(|_| "商品接口地址无效")?;
    url.query_pairs_mut()
        .append_pair("version", "0.0.5")
        .append_pair("item_id", id);
    let page = fetch.get_with(&url, &[API_HOST], Some(API_PATH), true)?;
    let mut returned = page.url.query_pairs().filter(|(key, _)| key == "item_id");
    if !returned.next().is_some_and(|(_, item)| item == id) || returned.next().is_some() {
        return Err("商品接口跳转后的标识不一致".into());
    }
    let raw: Value = serde_json::from_str(&page.body).map_err(|_| "商品接口未返回有效 JSON")?;
    Ok((parse_product(&raw, id)?, page.body))
}

fn parse_product(raw: &Value, id: &str) -> Result<Value, String> {
    let data = raw
        .get("data")
        .filter(|data| data.is_object())
        .ok_or("商品接口未返回成功的商品数据")?;
    if raw["success"] == false
        || raw
            .get("error_code")
            .is_some_and(|code| code.as_i64() != Some(0))
    {
        return Err("商品接口未返回成功的商品数据".into());
    }
    let templates = data["template_data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row.is_object());
    let mut sections = Map::new();
    for section in SECTIONS {
        let mut entries = std::iter::once(data)
            .chain(templates.clone())
            .filter_map(|container| container.get(*section).filter(|entry| entry.is_object()));
        if let Some(value) = entries.next() {
            if entries.any(|entry| entry != value) {
                return Err("商品接口包含冲突字段，请核对来源".into());
            }
            sections.insert((*section).to_owned(), value.clone());
        }
    }
    if sections.is_empty() {
        return Err("商品接口未返回可识别字段".into());
    }
    let sections = Value::Object(sections);
    let description = &sections["descriptionH5"];
    let sku = text(&description["skuId"]);
    if sku.is_some_and(|sku| sku != id) {
        return Err("返回商品标识与请求不一致".into());
    }
    let target = format!("https://www.xiaohongshu.com/goods-detail/{id}");
    let verified = sku.zip(text(&description["name"]));
    let (kind, item, product) = if let Some((sku, title)) = verified {
        let price = &sections["priceH5"];
        let seller = &sections["sellerH5"];
        let highlighted = amount(&price["highlightPrice"]);
        let deal = amount(&price["dealPrice"]["price"]);
        let specification = text(&sections["selectedH5"]["text"]);
        let sales = text(&price["itemAnalysisDataText"]);
        let shop = text(&seller["name"]);
        let shop_sales = text(&seller["salesVolume"]);
        let carousel = image_urls(&sections["carouselH5"]);
        let detail = image_urls(&sections["graphicDetailsV4"]);
        let image_count = carousel.len() + detail.len();
        let summary = format!("所选规格：{}\n展示价格：{}\n到手价：{}\n商品展示销量：{}\n近 30 天销量：未取得\n店铺：{}\n店铺展示销量：{}",
            specification.unwrap_or("未取得"), highlighted.map_or_else(|| "未取得".into(), ToString::to_string),
            deal.map_or_else(|| "未取得".into(), ToString::to_string), sales.unwrap_or("未取得"),
            shop.unwrap_or("未取得"), shop_sales.unwrap_or("未取得"));
        (
            "product",
            json!({"title":title,"text":summary,"url":target,"imageCount":image_count,"comments":[]}),
            json!({"skuId":sku,"title":title,"selectedSpecification":specification,
            "prices":{"highlighted":{"value":highlighted,"label":"页面突出展示价格","sourceField":"priceH5.highlightPrice"},
                "deal":{"value":deal,"label":text(&price["dealPrice"]["priceText"]),"sourceField":"priceH5.dealPrice"}},
            "sales":{"raw":sales,"scope":"platform_displayed","sourceField":"priceH5.itemAnalysisDataText"},
            "rolling30DaySales":null,
            "seller":{"id":text(&seller["id"]),"name":shop,"followersRaw":text(&seller["fansAmount"]),
                "salesRaw":shop_sales,"scoreRaw":text(&seller["sellerScore"])},
            "stockStatusRaw":sections["carouselH5"]["stockStatus"],"carouselImages":carousel,"detailImages":detail}),
        )
    } else {
        (
            "product_probe",
            json!({"title":"商品字段待核对","text":"来源已返回部分商品字段，商品编号或标题尚未取得。",
            "url":target,"imageCount":0,"comments":[]}),
            Value::Null,
        )
    };
    Ok(
        json!({"kind":kind,"source":"xhs-public-h5","status":"partial","target":target,
        "warnings":["销量采用页面展示口径。近 30 天销量尚未取得，到手价以实际结算页面为准。"],
        "item":item,"evidenceData":{"productId":id,"sections":sections,"product":product}}),
    )
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn amount(value: &Value) -> Option<&serde_json::Number> {
    value
        .as_number()
        .filter(|value| value.as_f64().is_some_and(|number| number >= 0.0))
}

fn image_urls(section: &Value) -> Vec<String> {
    section["images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let raw = text(&entry["url"])?;
            let url = if raw.starts_with("//") {
                Url::parse(&format!("https:{raw}"))
            } else {
                Url::parse(raw)
            }
            .ok()?;
            (matches!(url.scheme(), "http" | "https")
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none())
            .then(|| url.to_string())
        })
        .collect()
}

#[cfg(test)]
#[test]
fn research_product_keeps_the_displayed_metrics_separate_and_checks_the_sku() {
    let location = |url| Url::parse(url).unwrap();
    assert_eq!(
        target(&location(
            "https://www.xiaohongshu.com/goods-detail/sku_A?sku_id=sku_A"
        ))
        .unwrap()
        .as_deref(),
        Some("sku_A")
    );
    assert!(target(&location(
        "https://mall.xiaohongshu.com/product?item_id=A&sku_id=B"
    ))
    .is_err());
    assert_eq!(
        target(&location(
            "https://mall.xiaohongshu.com.invalid/goods-detail/A"
        ))
        .unwrap(),
        None
    );
    let raw = json!({"data":{"template_data":[
        {"descriptionH5":{"skuId":"sku_A","name":"测试商品"}},
        {"priceH5":{"highlightPrice":29,"dealPrice":{"price":25},"itemAnalysisDataText":"已售 20"}},
        {"sellerH5":{"name":"店铺","salesVolume":"100"}},
        {"selectedH5":{"text":"蓝色"}}
    ]}});
    let observed = parse_product(&raw, "sku_A").unwrap();
    assert_eq!(observed["status"], "partial");
    assert_eq!(
        observed["evidenceData"]["product"]["sales"]["raw"],
        "已售 20"
    );
    assert_eq!(
        observed["evidenceData"]["product"]["seller"]["salesRaw"],
        "100"
    );
    assert!(observed["evidenceData"]["product"]["rolling30DaySales"].is_null());
    assert!(parse_product(&raw, "sku_B").is_err());
    let mut conflict = raw;
    conflict["data"]["priceH5"] = json!({"highlightPrice":99});
    assert!(parse_product(&conflict, "sku_A").is_err());
}
