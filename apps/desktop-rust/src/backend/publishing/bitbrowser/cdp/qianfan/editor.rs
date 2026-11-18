use super::{
    allocate_owned_page, check_page, decode_product_response, field, key, label, product_data,
    verify_allocated_page, Browser, Events, ORIGIN, RESPONSE_LIMIT,
};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::Url;

const PATH: &str = "/app-item/good/create";
const TITLE: &str = "系统已自动在商品标题前拼接品牌名称，请勿重复填写品牌名称。";
const CATEGORY: &str = "电子资源>课件/教案/手抄报";
mod attributes;
mod images;
mod save;
mod specs;
pub(in crate::backend::publishing::bitbrowser) use images::upload as upload_images;
pub(in crate::backend::publishing::bitbrowser) use save::{check_draft, click_save};

#[derive(Clone)]
pub(in crate::backend::publishing::bitbrowser) struct EditorPage {
    target: String,
    frame: String,
    loader: String,
    path: String,
    image_baseline: Option<Vec<Vec<String>>>,
}

pub(in crate::backend::publishing::bitbrowser) fn open_editor(
    endpoint: &Url,
    shop: &str,
    template: &str,
    seller: &str,
    text: [&str; 2],
    skus: &[Value],
    pages: &str,
    prior: Option<&EditorPage>,
    guard: &impl Fn() -> Result<(), String>,
    begin: impl FnOnce() -> Result<(), String>,
    before_edit: impl FnOnce() -> Result<(), String>,
) -> Result<(EditorPage, bool), String> {
    if !key(template)
        || !key(seller)
        || !label(shop, 256)
        || !label(text[0], 4096)
        || text[1].len() > 65536
        || text[1]
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
    {
        return Err("千帆草稿模板、标题或详情描述无法核对".into());
    }
    let query = format!("similarSpuId={template}");
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    if let Some(prior) = prior {
        let targets = browser.command("Target.getTargets", json!({}), None)?;
        let targets = targets["targetInfos"]
            .as_array()
            .ok_or("无法确认上次打开的草稿编辑页")?;
        if targets.iter().any(|page| page["targetId"] == prior.target) {
            let session = attach(&mut browser, &prior.target, guard)?;
            verify(&mut browser, prior, &session, shop, &query, text, guard)?;
            specs::Form {
                browser: &mut browser,
                page: prior,
                session: &session,
                shop,
                query: &query,
                guard,
            }
            .verify(skus)?;
            attributes::Form {
                browser: &mut browser,
                page: prior,
                session: &session,
                shop,
                query: &query,
                guard,
            }
            .wait(pages, false)?;
            show(&mut browser, &prior.target, guard)?;
            return Ok((prior.clone(), true));
        }
        return Err("原千帆编辑页已关闭。请先核对该清单的处理结果".into());
    }
    begin()?;
    guard()?;
    let target = allocate_owned_page(&mut browser, guard, true)?;
    let result = (|| -> Result<EditorPage, String> {
        verify_allocated_page(&mut browser, &target)?;
        let session = attach(&mut browser, &target, guard)?;
        guard()?;
        browser.command(
            "Network.enable",
            json!({"maxResourceBufferSize":RESPONSE_LIMIT,
            "maxTotalBufferSize":2*RESPONSE_LIMIT}),
            Some(&session),
        )?;
        browser.command(
            "Network.setCacheDisabled",
            json!({"cacheDisabled":true}),
            Some(&session),
        )?;
        let mut events = Events::default();
        guard()?;
        let navigation = browser.command_observing(
            "Page.navigate",
            json!({"url":format!("{ORIGIN}{PATH}?{query}")}),
            Some(&session),
            &mut |event| events.observe(&session, event),
        )?;
        if !navigation["errorText"].is_null() {
            return Err("千帆相似商品编辑页无法打开".into());
        }
        let mut page = EditorPage {
            target: target.clone(),
            frame: field(&navigation, "frameId")?.into(),
            loader: field(&navigation, "loaderId")?.into(),
            path: PATH.into(),
            image_baseline: None,
        };
        let deadline = Instant::now() + Duration::from_secs(20);
        let request = loop {
            guard()?;
            if let Some((id, result)) = events.ready(&page.frame, &page.loader)? {
                break (id.to_owned(), result.url.clone());
            }
            let event = browser
                .read_message(deadline)
                .map_err(|_| "千帆未返回新建表单的卖家归属")?;
            events.observe(&session, &event);
        };
        let reply = browser.command_observing(
            "Network.getResponseBody",
            json!({"requestId":request.0}),
            Some(&session),
            &mut |event| events.observe(&session, event),
        )?;
        if events
            .ready(&page.frame, &page.loader)?
            .is_none_or(|(id, result)| id != request.0 || result.url != request.1)
        {
            return Err("千帆新建表单的卖家归属在读取期间变化".into());
        }
        check_seller(&decode_product_response(&reply)?, shop, template, seller)?;
        let before = loop {
            guard()?;
            let check = scoped(&mut browser, &page, &session, shop, &query, guard);
            if check.is_ok() {
                let observed = evaluate(
                    &mut browser,
                    &page.path,
                    &session,
                    &query,
                    shop,
                    None,
                    guard,
                )?;
                if let [Some(title), Some(description)] =
                    [observed[0].as_str(), observed[1].as_str()]
                {
                    break [title.to_owned(), description.to_owned()];
                }
            }
            if Instant::now() >= deadline {
                return Err("未核对到原店铺的电子资源相似商品表单".into());
            }
            std::thread::sleep(Duration::from_millis(160));
        };
        before_edit()?;
        for (index, value) in text.into_iter().enumerate() {
            if before[index] == value {
                continue;
            }
            scoped(&mut browser, &page, &session, shop, &query, guard)?;
            let edit = json!({"index":index,"before":before[index],"value":value});
            if evaluate(
                &mut browser,
                &page.path,
                &session,
                &query,
                shop,
                Some(edit),
                guard,
            )? != true
            {
                return Err("千帆表单字段发生变化，停止填写".into());
            }
        }
        verify(&mut browser, &page, &session, shop, &query, text, guard)?;
        specs::Form {
            browser: &mut browser,
            page: &page,
            session: &session,
            shop,
            query: &query,
            guard,
        }
        .fill(skus)?;
        attributes::Form {
            browser: &mut browser,
            page: &page,
            session: &session,
            shop,
            query: &query,
            guard,
        }
        .fill(pages)?;
        verify(&mut browser, &page, &session, shop, &query, text, guard)?;
        page.image_baseline =
            images::snapshot(&mut browser, &page, &session, shop, &query, skus, guard).ok();
        show(&mut browser, &target, guard)?;
        Ok(page)
    })();
    match result {
        Ok(page) => Ok((page, false)),
        Err(error) => Err(format!("{error}。本次编辑页已保留供核对")),
    }
}

fn check_seller(raw: &Value, shop: &str, template: &str, seller: &str) -> Result<(), String> {
    let data = product_data(raw)?;
    let item = &data["product"]["productDetail"]["item"];
    let template_id = item["itemId"].as_str();
    if item["sellerId"] != seller
        || (!item["itemId"].is_null()
            && template_id.is_none_or(|id| !id.is_empty() && id != template))
        || ["sellerName", "shopName"].iter().any(|key| {
            item[*key]
                .as_str()
                .is_some_and(|value| !value.is_empty() && value.trim() != shop)
        })
    {
        return Err("相似商品编辑页的卖家、模板或店铺与准备清单不符".into());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn qianfan_editor_requires_observed_seller_and_tied_template() {
    let correct = json!({"success":true,"data":{"product":{"productDetail":{"item":{
        "sellerId":"seller","shopName":"模板店","itemId":"template"
    }}}}});
    assert!(check_seller(&correct, "模板店", "template", "seller").is_ok());
    assert!(check_seller(&correct, "模板店", "template", "other-seller").is_err());
    assert!(check_seller(&correct, "模板店", "other-template", "seller").is_err());
    let mut wrong = correct;
    wrong["data"]["product"]["productDetail"]["item"]["sellerId"] = Value::Null;
    assert!(check_seller(&wrong, "模板店", "template", "seller").is_err());
}

fn attach(
    browser: &mut Browser,
    target: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    guard()?;
    let attached = browser.command(
        "Target.attachToTarget",
        json!({"targetId":target,"flatten":true}),
        None,
    )?;
    Ok(field(&attached, "sessionId")?.into())
}

fn scoped(
    browser: &mut Browser,
    page: &EditorPage,
    session: &str,
    shop: &str,
    query: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    check_page(
        browser,
        session,
        &page.frame,
        &page.loader,
        &page.path,
        Some(query),
        shop,
        guard,
        &mut |_| {},
    )
}

fn verify(
    browser: &mut Browser,
    page: &EditorPage,
    session: &str,
    shop: &str,
    query: &str,
    text: [&str; 2],
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    scoped(browser, page, session, shop, query, guard)?;
    if evaluate(browser, &page.path, session, query, shop, None, guard)? != json!(text) {
        return Err("本次编辑页标题或详情与准备清单不符".into());
    }
    Ok(())
}

fn show(
    browser: &mut Browser,
    target: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    guard()?;
    let window = browser.command(
        "Browser.getWindowForTarget",
        json!({"targetId":target}),
        None,
    )?;
    let id = window["windowId"]
        .as_i64()
        .ok_or("无法确认本次商品编辑窗口")?;
    guard()?;
    browser.command(
        "Browser.setWindowBounds",
        json!({"windowId":id,"bounds":{"windowState":"normal"}}),
        None,
    )?;
    guard()?;
    browser.command("Target.activateTarget", json!({"targetId":target}), None)?;
    guard()
}

fn evaluate(
    browser: &mut Browser,
    path: &str,
    session: &str,
    query: &str,
    shop: &str,
    edit: Option<Value>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    guard()?;
    let reply = browser.command(
        "Runtime.evaluate",
        json!({"expression":editor_script(path,query,shop,edit),
        "returnByValue":true,"userGesture":false}),
        Some(session),
    )?;
    if !reply["exceptionDetails"].is_null() {
        return Err("千帆相似商品表单无法核对".into());
    }
    guard()?;
    Ok(reply["result"]["value"].clone())
}

fn editor_script(path: &str, query: &str, shop: &str, edit: Option<Value>) -> String {
    format!(
        r#"(() => {{
      if(location.origin!=={origin} || location.pathname!=={path} || location.search!=={search} || location.hash) return null;
      const shown=el=>el.getClientRects().length&&getComputedStyle(el).visibility==='visible';
      if([...document.querySelectorAll('.d-modal-mask,[role="dialog"],[class*="captcha"]')].some(el=>
          shown(el)&&/当前页面已失效|页面过期提醒|登录|安全验证|验证码/.test(el.innerText||''))) return null;
      const headers=[...document.querySelectorAll('header,[role="banner"],.ark-header,.d-layout-header,.layout-header,.header,[class*="ark-header"]')];
      if(!headers.some(header=>[...header.querySelectorAll('span,a,button,div,p')].some(el=>shown(el)&&(el.innerText||'').trim()==={shop})))return null;
      if(!(document.body?.innerText||'').replace(/\s+/g,'').includes({category}))return null;
      const titles=[...document.querySelectorAll('input[placeholder]')].filter(el=>shown(el)&&el.placeholder==={title});
      const areas=[...document.querySelectorAll('.FormItemLine')].filter(area=>shown(area)&&
          [...area.querySelectorAll('label,span,p,div')].some(el=>shown(el)&&(el.innerText||'').trim()==='详情页描述'));
      const notes=areas.length===1?[...areas[0].querySelectorAll('textarea')].filter(shown):[];
      if(titles.length!==1||notes.length!==1) return null;
      const fields=[titles[0],notes[0]];
      if(fields.some(el=>!el.isConnected||el.disabled||el.readOnly))return null;
      const edit={edit};
      if(!edit) return fields.map(el=>el.value);
      const el=fields[edit.index];
      if(!el||el.value!==edit.before) return false;
      const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto,'value').set.call(el,edit.value);
      el.dispatchEvent(new Event('input',{{bubbles:true}}));
      el.dispatchEvent(new Event('change',{{bubbles:true}}));
      return true;
    }})()"#,
        origin = json!(ORIGIN),
        path = json!(path),
        search = json!(format!("?{query}")),
        shop = json!(shop),
        title = json!(TITLE),
        category = json!(CATEGORY),
        edit = json!(edit)
    )
}
