use super::{
    allocate_owned_page, check_page, close_owned_page, decode_product_response, field, key, label,
    read, verify_allocated_page, Browser, ORIGIN, RESPONSE_LIMIT,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
use tauri::Url;

const LIST: &str = "/app-promotion/single-item-special-price/list";
const EDIT: &str = "/app-promotion/single-item-special-price/edit/";
const GROUPS: &str = "/promotion/groups";
const MEMBERS: &str = "/promotion/selected/skus";
mod form;
pub(in crate::backend::publishing::bitbrowser) use form::{fill,Editor};
pub(in crate::backend::publishing::bitbrowser) use form::{submit,recover_task,verify_snapshot};

pub(in crate::backend::publishing::bitbrowser) fn snapshot(
    endpoint: &Url,
    shop: &str,
    seller: &str,
    product: &str,
    activity: Option<&str>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if !key(product)
        || !key(seller)
        || !label(shop, 256)
        || activity.is_some_and(|id| !marketing_id(id))
    {
        return Err("千帆特价商品、卖家或活动编号无效".into());
    }
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    let target = allocate_owned_page(&mut browser, guard, true)?;
    let mut owned = None;
    let outcome = (|| {
        verify_allocated_page(&mut browser, &target)?;
        let source = read(
            &mut browser,
            &target,
            shop,
            product,
            false,
            Some(seller),
            guard,
        )?;
        let skus = source.snapshot["skus"]
            .as_array()
            .ok_or("千帆商品规格未核对")?
            .iter()
            .map(|sku| json!({"skuId":sku["skuId"],"name":sku["name"],"priceFen":sku["priceFen"]}))
            .collect::<Vec<_>>();
        let session = source.session;
        let mut events = Events::new(GROUPS, Some(product));
        let list = navigate(&mut browser, &session, LIST, &mut events, guard)?;
        owned = Some((session.clone(), list.clone()));
        wait_query(&mut browser, &session, &list, shop, product, guard)?;
        events = Events::new(GROUPS, Some(product));
        let click = query_script(shop, product, true);
        let started = browser.command_observing(
            "Runtime.evaluate",
            json!({"expression":click,"returnByValue":true}),
            Some(&session),
            &mut |event| events.observe(&session, event),
        )?;
        if !started["exceptionDetails"].is_null() || started["result"]["value"] != true {
            return Err("千帆活动查询表单已变化".into());
        }
        let response = observe_body(&mut browser, &session, &list, &mut events, guard)?;
        check(&mut browser, &session, &list, shop, guard)?;
        let groups = activity_rows(&response)?;
        let selected = match activity {
            Some(id) => Some(
                groups
                    .iter()
                    .find(|row| row["activityId"] == id)
                    .ok_or("指定活动没有出现在当前商品的完整查询中")?,
            ),
            None if groups.len() <= 1 => groups.first(),
            None => None,
        };
        let mut result = json!({"productId":product,"sellerId":seller,"shopName":shop,"skus":skus,
            "activities":groups,"activity":null,"members":[],"needsActivityChoice":selected.is_none()&&groups.len()>1});
        if let Some(selected) = selected {
            let id = selected["activityId"]
                .as_str()
                .ok_or("特价活动编号无法核对")?;
            let path = format!("{EDIT}{id}");
            let mut members = Events::new(MEMBERS, None);
            let page = navigate(&mut browser, &session, &path, &mut members, guard)?;
            owned = Some((session.clone(), page.clone()));
            let response = observe_body(&mut browser, &session, &page, &mut members, guard)?;
            let rows = member_rows(&response, product, id)?;
            let metadata = activity_controls(&mut browser, &session, &page, shop, guard)?;
            result["activity"] = json!({"activityId":id,"name":metadata["name"],"startAt":metadata["startAt"],
                "endAt":metadata["endAt"],"autoRenew":metadata["autoRenew"]});
            result["members"] = json!(rows);
        }
        guard()?;
        Ok(result)
    })();
    if let Some((session, page)) = owned {
        if check(&mut browser, &session, &page, shop, guard).is_ok() {
            let _ = close_owned_page(&mut browser, &target, guard);
        }
    }
    outcome
}

#[derive(Clone,serde::Serialize,serde::Deserialize)]
struct Page {
    frame: String,
    loader: String,
    path: String,
}

fn navigate(
    browser: &mut Browser,
    session: &str,
    path: &str,
    events: &mut Events<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Page, String> {
    guard()?;
    let response = browser.command_observing(
        "Page.navigate",
        json!({"url":format!("{ORIGIN}{path}")}),
        Some(session),
        &mut |event| events.observe(session, event),
    )?;
    if !response["errorText"].is_null() {
        return Err("千帆单品特价页无法打开".into());
    }
    Ok(Page {
        frame: field(&response, "frameId")?.into(),
        loader: field(&response, "loaderId")?.into(),
        path: path.into(),
    })
}

fn check(
    browser: &mut Browser,
    session: &str,
    page: &Page,
    shop: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    check_page(
        browser,
        session,
        &page.frame,
        &page.loader,
        &page.path,
        None,
        shop,
        guard,
        &mut |_| {},
    )
}

fn wait_query(
    browser: &mut Browser,
    session: &str,
    page: &Page,
    shop: &str,
    product: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let end = Instant::now() + Duration::from_secs(12);
    loop {
        guard()?;
        if check(browser, session, page, shop, guard).is_ok() {
            let response = browser.command(
                "Runtime.evaluate",
                json!({"expression":query_script(shop,product,false),"returnByValue":true}),
                Some(session),
            )?;
            if response["result"]["value"] == true {
                return Ok(());
            }
        }
        if Instant::now() >= end {
            return Err("千帆特价查询字段无法定位".into());
        }
        std::thread::sleep(Duration::from_millis(140));
    }
}

fn query_script(shop: &str, product: &str, click: bool) -> String {
    format!(
        r#"(() => {{
    if(location.origin!=={origin}||location.pathname!=={path}||location.search||location.hash)return false;
    {scope}
    const inputs=[...document.querySelectorAll('input[placeholder="请输入商品/规格ID/名称"]')].filter(visible);
    if(inputs.length!==1||inputs[0].disabled||inputs[0].readOnly)return false;
    const input=inputs[0];
    if(!{click}) {{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,{product});
      input.dispatchEvent(new Event('input',{{bubbles:true}}));
      input.dispatchEvent(new Event('change',{{bubbles:true}}));
      return input.value==={product};
    }}
    const buttons=[...document.querySelectorAll('button,[role="button"]')].filter(el=>visible(el)&&(el.innerText||'').trim()==='查询');
    if(input.value!=={product}||buttons.length!==1||buttons[0].disabled||buttons[0].getAttribute('aria-disabled')==='true')return false;
    buttons[0].click();return true;
    }})()"#,
        origin = json!(ORIGIN),
        path = json!(LIST),
        scope = shop_script(shop),
        product = json!(product),
        click = click
    )
}

fn shop_script(shop: &str) -> String {
    format!(
        r#"
    const visible=el=>el.getClientRects().length>0&&getComputedStyle(el).visibility==='visible';
    if([...document.querySelectorAll('.d-modal-mask,[role="dialog"],[class*="captcha"]')].some(el=>
      visible(el)&&/当前页面已失效|登录|安全验证|验证码/.test(el.innerText||'')))return false;
    const regions=document.querySelectorAll('header,[role="banner"],.ark-header,.layout-header,.d-layout-header,.header,[class*="ark-header"]');
    if(![...regions].some(root=>[...root.querySelectorAll('span,a,button,div,p')].some(el=>visible(el)&&(el.innerText||'').trim()==={shop})))return false;
    "#,
        shop = json!(shop)
    )
}

fn activity_controls(
    browser: &mut Browser,
    session: &str,
    page: &Page,
    shop: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let expression = format!(
        r#"(() => {{
    if(location.origin!=={origin}||location.pathname!=={path}||location.search||location.hash)return false;
    {scope}
    const names=[...document.querySelectorAll('input[placeholder="请输入活动名称"]')].filter(visible);
    const dates=[...document.querySelectorAll('.d-daterangepicker-content input')].filter(visible);
    const labeled=[...document.querySelectorAll('label')].filter(el=>visible(el)&&(el.innerText||'').includes('自动续期'));
    const exact=labeled.flatMap(el=>[...el.querySelectorAll('input[type="checkbox"]')]);
    const all=[...document.querySelectorAll('input[type="checkbox"]')].filter(visible);
    const renew=exact.length===1?exact[0]:(exact.length===0&&all.length===1?all[0]:null);
    return names.length===1&&dates.length===2&&renew&&dates.every(el=>el.value)&&names[0].value
       ? {{name:names[0].value,startAt:dates[0].value,endAt:dates[1].value,autoRenew:renew.checked}}:false;
    }})()"#,
        origin = json!(ORIGIN),
        path = json!(page.path),
        scope = shop_script(shop)
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        check(browser, session, page, shop, guard)?;
        let reply = browser.command(
            "Runtime.evaluate",
            json!({"expression":expression,"returnByValue":true}),
            Some(session),
        )?;
        guard()?;
        let result = &reply["result"]["value"];
        if reply["exceptionDetails"].is_null() && result.is_object() {
            return Ok(result.clone());
        }
        if Instant::now() >= deadline {
            return Err("千帆活动名称、时间或续期状态无法核对".into());
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

struct Request {
    url: Url,
    frame: String,
    loader: String,
    received: bool,
    finished: bool,
}
struct Events<'a> {
    route: &'static str,
    product: Option<&'a str>,
    requests: HashMap<String, Request>,
    overflow: bool,
}
impl<'a> Events<'a> {
    fn new(route: &'static str, product: Option<&'a str>) -> Self {
        Self {
            route,
            product,
            requests: HashMap::new(),
            overflow: false,
        }
    }
    fn url(&self, value: &Value) -> Option<Url> {
        let url = Url::parse(value.as_str()?).ok()?;
        (url.origin().ascii_serialization() == ORIGIN
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url.path().ends_with(self.route))
        .then_some(url)
    }
    fn observe(&mut self, session: &str, event: &Value) {
        if event["sessionId"] != session {
            return;
        }
        let p = &event["params"];
        let Ok(id) = field(p, "requestId") else {
            return;
        };
        match event["method"].as_str() {
            Some("Network.requestWillBeSent") => {
                if !p["redirectResponse"].is_null() {
                    self.requests.remove(id);
                    return;
                }
                let request = &p["request"];
                if !matches!(request["method"].as_str(), Some("GET" | "POST")) {
                    return;
                }
                let Some(url) = self.url(&request["url"]) else {
                    return;
                };
                if let Some(product) = self.product {
                    let matches = url.query_pairs().any(|(_, value)| value == product)
                        || request["postData"]
                            .as_str()
                            .and_then(|body| serde_json::from_str::<Value>(body).ok())
                            .is_some_and(|body| contains_exact(&body, product));
                    if !matches {
                        return;
                    }
                }
                let (Ok(frame), Ok(loader)) = (field(p, "frameId"), field(p, "loaderId")) else {
                    return;
                };
                if self.requests.len() >= 32 {
                    self.overflow = true;
                    return;
                }
                self.requests.insert(
                    id.into(),
                    Request {
                        url,
                        frame: frame.into(),
                        loader: loader.into(),
                        received: false,
                        finished: false,
                    },
                );
            }
            Some("Network.responseReceived") => {
                let response = &p["response"];
                let url = self.url(&response["url"]);
                if let Some(request) = self.requests.get_mut(id) {
                    request.received = p["loaderId"] == request.loader
                        && p.get("frameId").is_none_or(|id| id == &request.frame)
                        && matches!(p["type"].as_str(), Some("XHR" | "Fetch"))
                        && response["status"].as_f64() == Some(200.0)
                        && response["fromDiskCache"] != true
                        && response["fromServiceWorker"] != true
                        && url.as_ref() == Some(&request.url);
                }
            }
            Some("Network.loadingFinished") => {
                if let Some(request) = self.requests.get_mut(id) {
                    request.finished = true;
                }
            }
            _ => (),
        }
    }
    fn ready(&self, page: &Page) -> Result<Option<&str>, String> {
        let mut candidates = self
            .requests
            .iter()
            .filter(|(_, request)| request.frame == page.frame && request.loader == page.loader);
        let first = candidates.next();
        if self.overflow || candidates.next().is_some() {
            return Err("千帆活动查询回执不唯一".into());
        }
        match first {
            Some((id, request)) if request.finished && request.received => Ok(Some(id)),
            Some((_, request)) if request.finished => Err("千帆活动查询回执未经确认".into()),
            _ => Ok(None),
        }
    }
}

fn contains_exact(value: &Value, search: &str) -> bool {
    match value {
        Value::String(value) => value == search,
        Value::Object(map) => map.values().any(|value| contains_exact(value, search)),
        Value::Array(values) => values.iter().any(|value| contains_exact(value, search)),
        _ => false,
    }
}

fn observe_body(
    browser: &mut Browser,
    session: &str,
    page: &Page,
    events: &mut Events<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_secs(25);
    let id = loop {
        guard()?;
        if let Some(id) = events.ready(page)? {
            break id.to_owned();
        }
        let event = browser
            .read_message(deadline)
            .map_err(|_| "千帆特价查询未返回完整响应")?;
        events.observe(session, &event);
    };
    let body = browser.command_observing(
        "Network.getResponseBody",
        json!({"requestId":id}),
        Some(session),
        &mut |event| events.observe(session, event),
    )?;
    if events.ready(page)? != Some(id.as_str()) {
        return Err("千帆特价查询响应身份已变化".into());
    }
    guard()?;
    decode_product_response(&body)
}

fn marketing_id(id: &str) -> bool {
    id.len() == 24
        && id
            .bytes()
            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

fn activity_rows(raw: &Value) -> Result<Vec<Value>, String> {
    let data = &raw["data"];
    let rows = data["groups"]
        .as_array()
        .filter(|rows| raw["success"] == true && data["total"].as_u64() == Some(rows.len() as u64))
        .ok_or("千帆活动查询失败或列表仍有分页")?;
    let mut seen = HashSet::new();
    rows.iter()
        .map(|row| {
            let id = row["id"]
                .as_str()
                .filter(|id| marketing_id(id) && seen.insert(*id))
                .ok_or("千帆活动编号缺失或重复")?;
            Ok(json!({"activityId":id,"name":row["name"].as_str()}))
        })
        .collect()
}

fn member_rows(raw: &Value, product: &str, activity: &str) -> Result<Vec<Value>, String> {
    let data = &raw["data"];
    let rows = data["targets"]
        .as_array()
        .filter(|rows| {
            data["total"].as_u64() == Some(rows.len() as u64) && data["response"]["success"] == true
        })
        .ok_or("千帆活动规格列表没有完整读取")?;
    let mut seen = HashSet::new();
    rows.iter()
        .map(|row| {
            let id = row["skuId"]
                .as_str()
                .filter(|id| marketing_id(id) && seen.insert(*id))
                .ok_or("特价规格编号无效或重复")?;
            if row["itemId"] != product || row["groupId"] != activity {
                return Err("活动成员属于其他商品或活动".into());
            }
            let price = crate::backend::product_price_fen(&row["promotionPrice"])
                .ok_or("千帆促销价格无法核对")?;
            Ok(json!({"skuId":id,"promoPriceFen":price}))
        })
        .collect()
}

#[cfg(test)]
#[test]
fn qianfan_promotion_requires_complete_and_owned_activity_rows() {
    let activity = "a".repeat(24);
    let sku = "b".repeat(24);
    let groups = json!({"success":true,"data":{"total":2,"groups":[{"id":activity}]}});
    assert!(activity_rows(&groups).is_err());
    let mut data = json!({"data":{"total":1,"response":{"success":true},"targets":[
        {"itemId":"product","groupId":activity,"skuId":sku,"promotionPrice":"12.90"}]}});
    assert_eq!(
        member_rows(&data, "product", &activity).unwrap()[0]["promoPriceFen"],
        1290
    );
    data["data"]["targets"][0]["itemId"] = "other".into();
    assert!(member_rows(&data, "product", &activity).is_err());
}
