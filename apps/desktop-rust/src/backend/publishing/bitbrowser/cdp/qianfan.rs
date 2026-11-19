use super::{allocate_owned_page, close_owned_page, field, verify_allocated_page, Browser};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
use tauri::Url;
mod editor;
mod price;
mod promotion;
pub(in crate::backend::publishing::bitbrowser) use promotion::snapshot as promotion_snapshot;
pub(in crate::backend::publishing::bitbrowser) use promotion::{
    submit as promotion_submit,recover_task as promotion_recover_task,verify_snapshot as promotion_verify_snapshot,
};
pub(in crate::backend::publishing::bitbrowser) use promotion::{fill as promotion_fill,Editor as PromotionEditor};
pub(in crate::backend::publishing::bitbrowser) use editor::{
    check_draft, click_save, open_editor, upload_images, EditorPage,
};
pub(in crate::backend::publishing::bitbrowser) use price::apply_sku;

const ORIGIN: &str = "https://ark.xiaohongshu.com";
const PAGE: &str = "/app-item/good/edit/";
const RESPONSE_LIMIT: usize = 4 * 1024 * 1024;
const TIME: Duration = Duration::from_secs(30);

pub(in crate::backend::publishing::bitbrowser) fn snapshot(
    endpoint: &Url,
    shop: &str,
    product: &str,
    draft: bool,
    seller: Option<&str>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if !key(product) || seller.is_some_and(|id| !key(id)) || !label(shop, 256) {
        return Err("千帆原商品、卖家或店铺编号无效".into());
    }
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    let target = allocate_owned_page(&mut browser, guard, true)?;
    let result = verify_allocated_page(&mut browser, &target)
        .and_then(|_| read(&mut browser, &target, shop, product, draft, seller, guard))
        .map(|page| page.snapshot);
    // This exact target was allocated by our RPC on this socket. A changed
    // product scope cancels the read, and still permits closing this owned tab.
    let closed = close_owned_page(&mut browser, &target, &|| Ok(()));
    match (result, closed) {
        (Ok(value), Ok(())) => Ok(value),
        (Ok(_), Err(_)) => Err("已读取商品，但本次独立核对页的关闭未确认".into()),
        (Err(reason), Ok(())) => Err(reason),
        (Err(reason), Err(_)) => Err(format!("{reason}。本次独立核对页的关闭未确认")),
    }
}

struct ProductPage {
    snapshot: Value,
    session: String,
    frame: String,
    loader: String,
    path: String,
    draft: bool,
    returns_code: Option<u64>,
}

fn read(
    browser: &mut Browser,
    target: &str,
    shop: &str,
    product: &str,
    draft: bool,
    seller: Option<&str>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<ProductPage, String> {
    guard()?;
    let attached = browser.command(
        "Target.attachToTarget",
        json!({"targetId":target,"flatten":true}),
        None,
    )?;
    let session = field(&attached, "sessionId")?;
    guard()?;
    browser.command(
        "Network.enable",
        json!({"maxResourceBufferSize":RESPONSE_LIMIT,
        "maxTotalBufferSize":2*RESPONSE_LIMIT}),
        Some(session),
    )?;
    browser.command(
        "Network.setCacheDisabled",
        json!({"cacheDisabled":true}),
        Some(session),
    )?;
    let path = format!("{PAGE}{product}");
    let address = format!("{ORIGIN}{path}{}", if draft { "?isDraft=true" } else { "" });
    let mut events = Events::default();
    guard()?;
    let navigation = browser.command_observing(
        "Page.navigate",
        json!({"url":address}),
        Some(session),
        &mut |value| events.observe(session, value),
    )?;
    if !navigation["errorText"].is_null() {
        return Err("千帆商品页无法打开".into());
    }
    let frame = field(&navigation, "frameId")?;
    let loader = field(&navigation, "loaderId")?;
    let deadline = Instant::now() + TIME;
    let (request, source) = loop {
        guard()?;
        if let Some((id, response)) = events.ready(frame, loader)? {
            break (id.to_owned(), response.url.clone());
        }
        let event = browser
            .read_message(deadline)
            .map_err(|_| "千帆未返回原商品的服务端只读结果")?;
        events.observe(session, &event);
    };
    check_page(
        browser,
        session,
        frame,
        loader,
        &path,
        draft.then_some("isDraft=true"),
        shop,
        guard,
        &mut |value| events.observe(session, value),
    )?;
    guard()?;
    let response = browser.command_observing(
        "Network.getResponseBody",
        json!({"requestId":request}),
        Some(session),
        &mut |value| events.observe(session, value),
    )?;
    if events
        .ready(frame, loader)?
        .is_none_or(|(id, response)| id != request || response.url != source)
    {
        return Err("千帆只读结果在读取期间发生变化".into());
    }
    let raw = decode_product_response(&response)?;
    let returns_code =
        count(&product_data(&raw)?["product"]["productDetail"]["item"]["freeReturn"]);
    let result = product_snapshot(raw, shop, product, draft, seller)?;
    check_page(
        browser,
        session,
        frame,
        loader,
        &path,
        draft.then_some("isDraft=true"),
        shop,
        guard,
        &mut |value| events.observe(session, value),
    )?;
    if events
        .ready(frame, loader)?
        .is_none_or(|(latest, _)| latest != request)
    {
        return Err("原千帆商品读取结果已变化".into());
    }
    guard()?;
    Ok(ProductPage {
        snapshot: result,
        session: session.into(),
        frame: frame.into(),
        loader: loader.into(),
        path,
        draft,
        returns_code,
    })
}

fn decode_product_response(response: &Value) -> Result<Value, String> {
    let body = response["body"]
        .as_str()
        .filter(|body| body.len() <= 2 * RESPONSE_LIMIT)
        .ok_or("千帆商品响应超出有界读取范围")?;
    match response["base64Encoded"].as_bool() {
        Some(false) if body.len() <= RESPONSE_LIMIT => serde_json::from_str(body),
        Some(true) => {
            let bytes = STANDARD
                .decode(body)
                .map_err(|_| "千帆商品响应格式无法核对")?;
            if bytes.len() > RESPONSE_LIMIT {
                return Err("千帆商品响应超出有界读取范围".into());
            }
            serde_json::from_slice(&bytes)
        }
        _ => return Err("千帆商品响应格式无法核对".into()),
    }
    .map_err(|_| "千帆商品响应格式无法核对".into())
}

#[derive(Default)]
struct Events {
    requests: HashMap<String, Request>,
    responses: HashMap<String, Response>,
    overflow: bool,
}
struct Request {
    frame: String,
    loader: String,
    url: Url,
}
struct Response {
    url: Url,
    completed: bool,
}

fn publish_render(value: &Value) -> Option<Url> {
    let target = Url::parse(value.as_str()?).ok()?;
    if target.origin().ascii_serialization() == ORIGIN
        && target.username().is_empty()
        && target.password().is_none()
        && target.fragment().is_none()
        && target.path().ends_with("/product/publish_render")
    {
        Some(target)
    } else {
        None
    }
}

impl Events {
    fn observe(&mut self, session: &str, value: &Value) {
        if value["sessionId"] != session {
            return;
        }
        let data = &value["params"];
        let Some(id) = data["requestId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 160)
        else {
            return;
        };
        match value["method"].as_str() {
            Some("Network.requestWillBeSent") => {
                let req = &data["request"];
                if !matches!(req["method"].as_str(), Some("GET" | "POST"))
                    || !data["redirectResponse"].is_null()
                {
                    self.requests.remove(id);
                    self.responses.remove(id);
                    return;
                }
                let Some(url) = publish_render(&req["url"]) else {
                    return;
                };
                let (Ok(frame), Ok(loader)) = (field(data, "frameId"), field(data, "loaderId"))
                else {
                    return;
                };
                if self.requests.len() >= 32 {
                    self.overflow = true;
                    return;
                }
                self.requests.insert(
                    id.into(),
                    Request {
                        frame: frame.into(),
                        loader: loader.into(),
                        url,
                    },
                );
            }
            Some("Network.responseReceived") => {
                let Some(req) = self.requests.get(id) else {
                    return;
                };
                let actual = &data["response"];
                if data.get("frameId").is_some_and(|id| id != &req.frame)
                    || data["loaderId"] != req.loader
                    || actual["status"].as_f64() != Some(200.0)
                    || actual["fromDiskCache"] == true
                    || actual["fromServiceWorker"] == true
                    || !matches!(data["type"].as_str(), Some("XHR" | "Fetch"))
                {
                    return;
                }
                if let Some(url) = publish_render(&actual["url"]).filter(|url| url == &req.url) {
                    self.responses.insert(
                        id.into(),
                        Response {
                            url,
                            completed: false,
                        },
                    );
                }
            }
            Some("Network.loadingFinished") => {
                if let Some(response) = self.responses.get_mut(id) {
                    response.completed = true;
                }
            }
            Some("Network.loadingFailed") => {
                self.requests.remove(id);
                self.responses.remove(id);
            }
            _ => (),
        }
    }
    fn ready(&self, frame: &str, loader: &str) -> Result<Option<(&str, &Response)>, String> {
        if self.overflow {
            return Err("千帆返回过多商品读取请求".into());
        }
        let mut owned = self.responses.iter().filter(|(id, _)| {
            self.requests
                .get(*id)
                .is_some_and(|req| req.frame == frame && req.loader == loader)
        });
        let first = owned.next();
        if owned.next().is_some() {
            return Err("同一千帆页出现多个商品读取响应，未确认唯一结果".into());
        }
        Ok(first
            .filter(|(_, state)| state.completed)
            .map(|(id, state)| (id.as_str(), state)))
    }
}

fn check_page(
    browser: &mut Browser,
    session: &str,
    frame: &str,
    loader: &str,
    path: &str,
    query: Option<&str>,
    shop: &str,
    guard: &impl Fn() -> Result<(), String>,
    observe: &mut impl FnMut(&Value),
) -> Result<(), String> {
    guard()?;
    let trees =
        browser.command_observing("Page.getFrameTree", json!({}), Some(session), observe)?;
    let top = &trees["frameTree"]["frame"];
    if top["id"] != frame || top["loaderId"] != loader {
        return Err("原千帆商品页面已跳转或重新加载".into());
    }
    let url = top["url"]
        .as_str()
        .and_then(|text| Url::parse(text).ok())
        .ok_or("千帆原商品页面地址无法核对")?;
    if url.origin().ascii_serialization() != ORIGIN
        || url.path() != path
        || url.query() != query
        || url.fragment().is_some()
    {
        return Err("千帆已离开原商品页，请核对比特窗口中的登录与店铺状态".into());
    }
    let expression = format!(
        r#"(() => {{
      if (location.origin!=={origin} || location.pathname!=={path} || location.search!=={search}) return 'wrong';
      const visible=element=>element.getClientRects().length>0&&getComputedStyle(element).visibility==='visible';
      const warning=[...document.querySelectorAll('.d-modal-mask,[role="dialog"],[class*="captcha"]')].some(el=>
        visible(el)&&/当前页面已失效|页面过期提醒|登录|安全验证|验证码/.test(el.innerText||''));
      if(warning)return 'stale';
      const groups=document.querySelectorAll('header,[role="banner"],.ark-header,.d-layout-header,.layout-header,.header,[class*="ark-header"]');
      const expected={shop};
      for(const group of groups){{
        for(const node of group.querySelectorAll('span,a,button,div,p')){{
          if((node.innerText||'').trim()===expected&&visible(node))return 'matched';
        }}
      }}
      return 'unknown';
    }})()"#,
        origin = json!(ORIGIN),
        path = json!(path),
        search = json!(query.map_or_else(String::new, |query| format!("?{query}"))),
        shop = json!(shop)
    );
    guard()?;
    let checked = browser.command_observing(
        "Runtime.evaluate",
        json!({"expression":expression,"returnByValue":true}),
        Some(session),
        observe,
    )?;
    if !checked["exceptionDetails"].is_null() || checked["result"]["value"] != "matched" {
        return Err("无法从原千帆页面确认店铺，或登录和安全状态需要核对".into());
    }
    guard()
}

fn key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn label(text: &str, limit: usize) -> bool {
    !text.trim().is_empty() && text.len() <= limit && !text.chars().any(char::is_control)
}
fn count(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
}

fn product_data(raw: &Value) -> Result<Value, String> {
    if raw["success"] != true {
        return Err("千帆未确认商品只读请求成功".into());
    }
    match &raw["data"] {
        Value::String(text) => {
            serde_json::from_str(text).map_err(|_| "千帆商品只读结构无法核对".into())
        }
        value if value.is_object() => Ok(value.clone()),
        _ => Err("千帆商品只读结构无法核对".into()),
    }
}

fn product_snapshot(
    raw: Value,
    shop: &str,
    product: &str,
    draft: bool,
    seller: Option<&str>,
) -> Result<Value, String> {
    let data = product_data(&raw)?;
    let detail = &data["product"]["productDetail"];
    let mut non_price = data["product"].clone();
    if let Some(skus) = non_price
        .get_mut("productDetail")
        .and_then(|detail| detail.get_mut("skuList"))
        .and_then(Value::as_array_mut)
    {
        for sku in skus {
            if let Some(price) = sku.get_mut("basePriceInfo").and_then(Value::as_object_mut) {
                price.remove("price");
            }
        }
    }
    non_price.sort_all_objects();
    let encoded = serde_json::to_vec(&non_price).map_err(|_| "千帆商品完整内容无法核对")?;
    let non_price_fingerprint = format!("{:x}", Sha256::digest(encoded));
    if let Some(skus) = non_price
        .get_mut("productDetail")
        .and_then(|value| value.get_mut("skuList"))
        .and_then(Value::as_array_mut)
    {
        for sku in skus {
            if let Some(delivery) = sku.get_mut("deliveryInfo").and_then(Value::as_object_mut) {
                delivery.remove("deliveryLink");
                delivery.remove("deliveryContent");
            }
            if let Some(variants) = sku.get_mut("skuVariantInfos").and_then(Value::as_array_mut) {
                for variant in variants {
                    if let Some(value) = variant.as_object_mut() {
                        value.remove("variantValue");
                    }
                }
            }
        }
    }
    let encoded = serde_json::to_vec(&non_price).map_err(|_| "千帆规格编辑基线无法核对")?;
    let non_editable_fingerprint = format!("{:x}", Sha256::digest(encoded));
    let item = &detail["item"];
    let owner = item["sellerId"]
        .as_str()
        .filter(|id| key(id) && seller.is_none_or(|bound| *id == bound))
        .ok_or("商品卖家与已确认的店铺身份不符")?;
    if item["itemId"] != product
        || ["sellerName", "shopName"].iter().any(|name| {
            item.get(*name)
                .and_then(Value::as_str)
                .is_some_and(|name| !name.is_empty() && name.trim() != shop)
        })
    {
        return Err("千帆响应属于其他商品或店铺".into());
    }
    let title = ["title", "itemName", "name"]
        .iter()
        .find_map(|key| item[*key].as_str())
        .filter(|value| label(value, 4096));
    let raw_rows = match &detail["skuList"] {
        Value::Array(rows) => rows.as_slice(),
        Value::Null if draft => &[],
        _ => return Err("千帆商品缺少可核对的规格列表".into()),
    };
    let mut ids = HashSet::new();
    let mut field_fingerprints = serde_json::Map::new();
    let mut rows = Vec::with_capacity(raw_rows.len());
    for raw in raw_rows {
        if raw["itemId"] != product {
            return Err("千帆规格属于其他商品".into());
        }
        let id = raw["skuId"]
            .as_str()
            .filter(|id| key(id) && ids.insert(*id))
            .ok_or("千帆规格编号无效或重复")?;
        let name = raw["skuVariantInfos"]
            .as_array()
            .filter(|values| values.len() == 1)
            .and_then(|values| values[0]["variantValue"].as_str())
            .filter(|name| label(name, 4096))
            .ok_or("千帆当前规格结构无法核对为单规格")?;
        let image = match &raw["specImage"] {
            Value::Null => String::new(),
            Value::Object(image) => match image.get("path") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(path)) if path.is_empty() => String::new(),
                Some(Value::String(path)) => asset_path(path)?,
                _ => return Err("千帆规格图路径结构异常".into()),
            },
            _ => return Err("千帆规格图结构异常".into()),
        };
        let price = count(&raw["basePriceInfo"]["price"]);
        let stock = raw["baseStockInfos"]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .try_fold(0u64, |sum, row| sum.checked_add(count(&row["stock"])?))
            })
            .flatten();
        if !draft && (price.is_none() || stock.is_none()) {
            return Err("千帆正式商品的价格或库存无法核对".into());
        }
        let delivery = &raw["deliveryInfo"];
        let link = delivery.get("deliveryLink");
        let content = delivery.get("deliveryContent");
        let delivery_known = [(link, 8192), (content, 16384)]
            .iter()
            .all(|(field, limit)| {
                field.is_some_and(|value| {
                    value.is_null() || value.as_str().is_some_and(|text| text.len() <= *limit)
                })
            });
        let raw_field = |value: Option<&Value>| json!([value.is_some(), value]);
        let raw_fields = [
            ("price", raw_field(raw["basePriceInfo"].get("price"))),
            ("name", json!(name)),
            ("delivery", json!([raw_field(link), raw_field(content)])),
        ];
        let mut fingerprints = raw_fields
            .into_iter()
            .map(|(key, field)| {
                (
                    key.to_string(),
                    json!(format!("{:x}", Sha256::digest(field.to_string()))),
                )
            })
            .collect::<serde_json::Map<String, Value>>();
        fingerprints.insert("deliveryKnown".into(), json!(delivery_known));
        field_fingerprints.insert(id.to_string(), json!(fingerprints));
        rows.push(
            json!({"skuId":id,"name":name,"priceFen":price,"stock":stock,"imagePath":image,
            "deliveryLink":link.and_then(Value::as_str).filter(|value|value.len()<=8192),
            "deliveryContent":content.and_then(Value::as_str).filter(|value|value.len()<=16384),
            "available":raw["available"].as_bool(),"buyable":raw["buyable"].as_bool()}),
        );
    }
    let images = item["images"]
        .as_array()
        .map(|images| {
            images
                .iter()
                .map(|img| asset_path(img["path"].as_str().ok_or("千帆商品主图无法核对")?))
                .collect::<Result<Vec<_>, String>>()
        })
        .transpose()?;
    Ok(
        json!({"productId":product,"sellerId":owner,"shopName":shop,"draft":draft,"title":title,
        "nonPriceFingerprint":non_price_fingerprint,
        "nonEditableFingerprint":non_editable_fingerprint,
        "skuFieldFingerprints":field_fingerprints,
        "mainImages":images,"freeReturn":item["freeReturn"].as_bool(),
        "expectedPurchaseTime":count(&item["expectedPurchaseTime"]),"skus":rows}),
    )
}

fn asset_path(value: &str) -> Result<String, String> {
    let path = value.trim_start_matches('/');
    if !label(path, 4096)
        || path.contains(['\\', ':', '?', '#'])
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("千帆返回了异常商品素材路径".into());
    }
    Ok(format!("/{path}"))
}

#[cfg(test)]
#[test]
fn qianfan_product_snapshot_rejects_wrong_ownership_and_accepts_empty_sku_images() {
    let base = json!({"success":true,"data":{"product":{"productDetail":{
        "item":{"itemId":"one","sellerId":"seller","shopName":"备案店"},
        "skuList":[{"itemId":"one","skuId":"sku-one","skuVariantInfos":[{"variantValue":"第一课"}],
            "specImage":{"path":null},"basePriceInfo":{"price":199},"baseStockInfos":[{"stock":3},{"stock":2}],
            "deliveryInfo":{"deliveryLink":"https://test.example/one","deliveryContent":"说明"}}]}}}});
    let value = product_snapshot(base.clone(), "备案店", "one", false, Some("seller")).unwrap();
    assert_eq!(value["skus"][0]["imagePath"], "");
    assert_eq!(value["skus"][0]["priceFen"], 199);
    assert_eq!(value["skus"][0]["stock"], 5);
    assert_eq!(
        value["skuFieldFingerprints"]["sku-one"]["deliveryKnown"],
        true
    );
    let mut next = base.clone();
    next["data"]["product"]["productDetail"]["skuList"][0]["basePriceInfo"]["price"] = 239.into();
    let price = product_snapshot(next.clone(), "备案店", "one", false, Some("seller")).unwrap();
    assert_eq!(price["nonPriceFingerprint"], value["nonPriceFingerprint"]);
    assert_eq!(
        price["nonEditableFingerprint"],
        value["nonEditableFingerprint"]
    );
    assert_ne!(
        price["skuFieldFingerprints"]["sku-one"]["price"],
        value["skuFieldFingerprints"]["sku-one"]["price"]
    );
    next["data"]["product"]["productDetail"]["item"]["description"] = "修改过的详情".into();
    let description = product_snapshot(next, "备案店", "one", false, Some("seller")).unwrap();
    assert_ne!(
        description["nonPriceFingerprint"],
        value["nonPriceFingerprint"]
    );
    assert!(product_snapshot(base.clone(), "其他店", "one", false, None).is_err());
    assert!(product_snapshot(base.clone(), "备案店", "one", false, Some("other")).is_err());
    let mut changed = base;
    changed["data"]["product"]["productDetail"]["skuList"][0]["itemId"] = "other".into();
    assert!(product_snapshot(changed, "备案店", "one", false, None).is_err());
}

#[cfg(test)]
#[test]
fn qianfan_uses_only_observed_response_on_the_owned_frame() {
    let url = format!("{ORIGIN}/product/publish_render");
    let response = json!({"sessionId":"scope","method":"Network.responseReceived","params":{
        "requestId":"req.1","frameId":"frame","loaderId":"loader","type":"XHR","response":{"status":200,"url":url}}});
    let request = json!({"sessionId":"scope","method":"Network.requestWillBeSent","params":{
        "requestId":"req.1","frameId":"frame","loaderId":"loader","request":{"method":"POST","url":url}}});
    let done = json!({"sessionId":"scope","method":"Network.loadingFinished","params":{"requestId":"req.1"}});
    let mut events = Events::default();
    events.observe("scope", &response);
    assert!(events.ready("frame", "loader").unwrap().is_none());
    events.observe("scope", &request);
    events.observe("scope", &response);
    events.observe("scope", &done);
    assert!(events.ready("other", "loader").unwrap().is_none());
    assert_eq!(events.ready("frame", "loader").unwrap().unwrap().0, "req.1");
    assert!(!publish_render(&json!(
        "https://ark.xiaohongshu.com.example/product/publish_render"
    ))
    .is_some());
}

#[cfg(test)]
#[test]
fn qianfan_observes_native_snapshot_in_one_owned_tab() {
    use std::{
        net::{Ipv4Addr, TcpListener},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
    };
    use tungstenite::Message;
    for scenario in ["read", "cancelled", "unverified"] {
        let active = Arc::new(AtomicBool::new(true));
        let server_active = active.clone();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let endpoint = Url::parse(&format!(
            "ws://127.0.0.1:{}/devtools/browser/fixture",
            listener.local_addr().unwrap().port()
        ))
        .unwrap();
        let side = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut connection = tungstenite::accept(stream).unwrap();
            let address = format!("{ORIGIN}{PAGE}fixture");
            let network = format!("{ORIGIN}/product/publish_render");
            let framed =
                json!({"frameTree":{"frame":{"id":"frame","loaderId":"loader","url":address}}});
            let checked = json!({"result":{"value":"matched"}});
            let data = json!({"success":true,"data":{"product":{"productDetail":{
                "item":{"itemId":"fixture","sellerId":"seller","shopName":"备案店","title":"课件"},
                "skuList":[]
            }}}});
            let mut expected = vec![
                (
                    "Target.getTargets",
                    json!({"targetInfos":[{"targetId":"untouched"}]}),
                ),
                ("Target.createTarget", json!({"targetId":"owned"})),
                (
                    "Target.getTargetInfo",
                    json!({"targetInfo":{"targetId":"owned","type":"page","url":"about:blank"}}),
                ),
                ("Target.attachToTarget", json!({"sessionId":"scope"})),
                ("Network.enable", json!({})),
                ("Network.setCacheDisabled", json!({})),
                (
                    "Page.navigate",
                    json!({"frameId":"frame","loaderId":"loader"}),
                ),
                ("Page.getFrameTree", framed.clone()),
                ("Runtime.evaluate", checked.clone()),
                (
                    "Network.getResponseBody",
                    json!({"body":data.to_string(),"base64Encoded":false}),
                ),
                ("Page.getFrameTree", framed),
                ("Runtime.evaluate", checked),
                ("Target.closeTarget", json!({"success":true})),
            ];
            if scenario == "cancelled" {
                expected.drain(7..12);
            }
            if scenario == "unverified" {
                expected.drain(3..12);
            }
            for (method, mut result) in expected {
                let message: Value =
                    serde_json::from_str(&connection.read().unwrap().into_text().unwrap()).unwrap();
                assert_eq!(message["method"], method);
                let params = &message["params"];
                if method == "Page.navigate" {
                    assert_eq!(params["url"], address);
                    let events = [
                        json!({"sessionId":"scope","method":"Network.requestWillBeSent","params":{"requestId":"req.1","frameId":"frame","loaderId":"loader","request":{"method":"POST","url":network}}}),
                        json!({"sessionId":"scope","method":"Network.responseReceived","params":{"requestId":"req.1","frameId":"frame","loaderId":"loader","type":"XHR","response":{"status":200,"url":network}}}),
                        json!({"sessionId":"scope","method":"Network.loadingFinished","params":{"requestId":"req.1"}}),
                    ];
                    for event in events {
                        connection
                            .send(Message::Text(event.to_string().into()))
                            .unwrap();
                    }
                    if scenario == "cancelled" {
                        server_active.store(false, Ordering::Release);
                    }
                }
                if scenario == "unverified" && method == "Target.getTargetInfo" {
                    result["targetInfo"]["url"] = "https://test.example/unexpected".into();
                }
                if method == "Target.closeTarget" {
                    assert_eq!(params["targetId"], "owned");
                }
                if method == "Target.createTarget" {
                    assert_eq!(params["windowState"], "minimized");
                }
                if method == "Network.getResponseBody" {
                    assert_eq!(params["requestId"], "req.1");
                }
                let mut reply = json!({"id":message["id"],"result":result});
                if message["sessionId"].is_string() {
                    reply["sessionId"] = message["sessionId"].clone();
                }
                connection
                    .send(Message::Text(reply.to_string().into()))
                    .unwrap();
            }
        });
        let result = snapshot(
            &endpoint,
            "备案店",
            "fixture",
            false,
            Some("seller"),
            &|| {
                if active.load(Ordering::Acquire) {
                    Ok(())
                } else {
                    Err("fixture cancelled".into())
                }
            },
        );
        match scenario {
            "read" => assert_eq!(result.unwrap()["title"], "课件"),
            "cancelled" => assert_eq!(result.unwrap_err(), "fixture cancelled"),
            _ => assert!(result.unwrap_err().contains("归属已变化")),
        }
        side.join().unwrap();
    }
}
