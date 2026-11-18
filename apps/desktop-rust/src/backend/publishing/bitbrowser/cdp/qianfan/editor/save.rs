use super::{
    attach, attributes, images, scoped, specs, verify, Browser, EditorPage, CATEGORY, ORIGIN,
    RESPONSE_LIMIT,
};
use crate::backend::publishing::bitbrowser::cdp::qianfan::{
    allocate_owned_page, close_owned_page, decode_product_response, field, read,
    verify_allocated_page,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tauri::Url;

pub(in crate::backend::publishing::bitbrowser) fn click_save(
    endpoint: &Url,
    page: &EditorPage,
    shop: &str,
    template: &str,
    text: [&str; 2],
    skus: &[Value],
    pages: &str,
    pictures: &[Vec<String>],
    guard: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<String, String> {
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    let session = attach(&mut browser, &page.target, guard)?;
    let query = format!("similarSpuId={template}");
    let watch = uuid::Uuid::new_v4().to_string();
    let final_form = ready_form(&page.path, &query, shop, text, pages, skus, pictures)?;
    scoped(&mut browser, page, &session, shop, &query, guard)?;
    let expression = save_script(&page.path, &query, shop, &watch, "arm", &final_form);
    let armed = browser.command(
        "Runtime.evaluate",
        json!({"expression":expression,"returnByValue":true}),
        Some(&session),
    )?;
    if !armed["exceptionDetails"].is_null() || armed["result"]["value"] != true {
        return Err("无法锁定千帆草稿编辑页的本次核对".into());
    }
    verify(&mut browser, page, &session, shop, &query, text, guard)?;
    specs::Form {
        browser: &mut browser,
        page,
        session: &session,
        shop,
        query: &query,
        guard,
    }
    .verify(skus)?;
    attributes::Form {
        browser: &mut browser,
        page,
        session: &session,
        shop,
        query: &query,
        guard,
    }
    .wait(pages, false)?;
    if images::snapshot(&mut browser, page, &session, shop, &query, skus, guard)? != pictures {
        return Err("原编辑页图片与已核对的清单不符".into());
    }
    guard()?;
    browser.command(
        "Network.enable",
        json!({"maxResourceBufferSize":RESPONSE_LIMIT,
        "maxTotalBufferSize":2*RESPONSE_LIMIT}),
        Some(&session),
    )?;
    scoped(&mut browser, page, &session, shop, &query, guard)?;
    let expression = save_script(&page.path, &query, shop, &watch, "check", &final_form);
    let ready = browser.command(
        "Runtime.evaluate",
        json!({"expression":expression,"returnByValue":true}),
        Some(&session),
    )?;
    if !ready["exceptionDetails"].is_null() || ready["result"]["value"] != true {
        return Err("没有唯一可用的千帆保存草稿按钮，或页面仍有必填问题".into());
    }
    guard()?;
    mark()?;
    scoped(&mut browser, page, &session, shop, &query, guard)?;
    let expression = save_script(&page.path, &query, shop, &watch, "click", &final_form);
    let mut initial = Vec::new();
    let mut overflow = false;
    let clicked = browser.command_observing(
        "Runtime.evaluate",
        json!({"expression":expression,
        "returnByValue":true,"userGesture":true}),
        Some(&session),
        &mut |event| {
            if event["sessionId"] == session
                && event["method"]
                    .as_str()
                    .is_some_and(|method| method.starts_with("Network."))
            {
                if initial.len() < 128 {
                    initial.push(event.clone());
                } else {
                    overflow = true;
                }
            }
        },
    )?;
    if !clicked["exceptionDetails"].is_null() || overflow {
        return Err("千帆草稿保存结果待核对".into());
    }
    let clicked_at = clicked["result"]["value"]
        .as_u64()
        .ok_or("千帆草稿保存结果待核对")?;
    let mut events = SaveEvents {
        not_before: clicked_at,
        ..Default::default()
    };
    for event in &initial {
        events.observe(event, &session, &page.frame, &page.loader);
    }

    let deadline = Instant::now() + Duration::from_secs(25);
    let id = loop {
        guard()?;
        if let Some(request) = events.finished()? {
            break request.to_owned();
        }
        let incoming = browser
            .read_message(deadline)
            .map_err(|_| "千帆草稿保存回执待查")?;
        events.observe(&incoming, &session, &page.frame, &page.loader);
    };
    let response = browser.command_observing(
        "Network.getResponseBody",
        json!({"requestId":id}),
        Some(&session),
        &mut |event| events.observe(event, &session, &page.frame, &page.loader),
    )?;
    if events.finished()? != Some(id.as_str()) {
        return Err("千帆草稿保存回执发生变化".into());
    }
    guard()?;
    draft_id(&decode_product_response(&response)?)
}

pub(in crate::backend::publishing::bitbrowser) fn check_draft(
    endpoint: &Url,
    shop: &str,
    seller: &str,
    id: &str,
    text: [&str; 2],
    skus: &[Value],
    pages: &str,
    pictures: &[Vec<String>],
    delivery: &[String],
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !valid_id(id) {
        return Err("原千帆草稿编号无效".into());
    }
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    let target = allocate_owned_page(&mut browser, guard, true)?;
    let mut original = None;
    let outcome = (|| {
        verify_allocated_page(&mut browser, &target)?;
        let draft = read(&mut browser, &target, shop, id, true, Some(seller), guard)?;
        let page = EditorPage {
            target: target.clone(),
            frame: draft.frame,
            loader: draft.loader,
            path: draft.path,
            image_baseline: None,
        };
        let query = "isDraft=true";
        original = Some((page.clone(), draft.session.clone()));
        if draft.returns_code != Some(2) {
            return Err("千帆保存回读的售后字段与准备清单不符".into());
        }
        if draft.snapshot["title"] != text[0]
            || draft.snapshot["skus"].as_array().is_none_or(|rows| {
                rows.len() != skus.len()
                    || rows
                        .iter()
                        .zip(skus)
                        .enumerate()
                        .any(|(index, (row, sku))| {
                            row["name"] != sku["name"]
                                || row["priceFen"] != sku["priceFen"]
                                || row["stock"] != sku["stock"]
                                || !specs::saved_delivery_matches(
                                    &row["deliveryLink"],
                                    &row["deliveryContent"],
                                    delivery.get(index),
                                )
                        })
            })
        {
            return Err("千帆保存回读的商品或规格字段与准备清单不符".into());
        }
        verify(
            &mut browser,
            &page,
            &draft.session,
            shop,
            query,
            text,
            guard,
        )?;
        specs::Form {
            browser: &mut browser,
            page: &page,
            session: &draft.session,
            shop,
            query,
            guard,
        }
        .verify_saved(skus, delivery)?;
        attributes::Form {
            browser: &mut browser,
            page: &page,
            session: &draft.session,
            shop,
            query,
            guard,
        }
        .wait(pages, true)?;
        let observed = images::snapshot(
            &mut browser,
            &page,
            &draft.session,
            shop,
            query,
            skus,
            guard,
        )?;
        if picture_paths(&observed)? != picture_paths(pictures)? {
            return Err("千帆保存回读的图片分组或顺序与准备清单不符".into());
        }
        Ok(())
    })();
    if let Some((page, session)) = original {
        if scoped(&mut browser, &page, &session, shop, "isDraft=true", guard).is_ok() {
            let _ = close_owned_page(&mut browser, &target, guard);
        }
    }
    outcome
}

fn picture_paths(groups: &[Vec<String>]) -> Result<Vec<Vec<String>>, String> {
    groups
        .iter()
        .map(|group| {
            group
                .iter()
                .map(|image| images::original_url(image).map(|url| url.path().to_owned()))
                .collect()
        })
        .collect()
}

fn valid_id(id: &str) -> bool {
    id.len() == 24
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn draft_id(response: &Value) -> Result<String, String> {
    if response["success"] != true || !matches!(response["code"].as_i64(), Some(0 | 200)) {
        return Err("千帆未确认草稿保存，请先查回原结果".into());
    }
    let data = &response["data"];
    let ids = if let Some(text) = data.as_str() {
        vec![text]
    } else {
        ["draftId", "draft_id", "id", "spuId"]
            .into_iter()
            .filter_map(|field| data[field].as_str())
            .collect()
    };
    let unique = ids
        .into_iter()
        .filter(|id| valid_id(id))
        .collect::<std::collections::HashSet<_>>();
    if unique.len() != 1 {
        return Err("千帆未给出唯一草稿编号，请先查回原结果".into());
    }
    Ok(unique.into_iter().next().ok_or("草稿编号缺失")?.into())
}

#[derive(Default)]
struct SaveEvents {
    requests: HashMap<String, SaveRequest>,
    overflow: bool,
    not_before: u64,
}
struct SaveRequest {
    url: Url,
    responded: bool,
    finished: bool,
}

fn save_url(value: &Value) -> Option<Url> {
    let url = Url::parse(value.as_str()?).ok()?;
    let path = url.path().to_ascii_lowercase();
    let mut segments = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>();
    let last = segments.pop()?;
    let compact = last.replace(['_', '-'], "");
    let draft = matches!(
        compact.as_str(),
        "draft"
            | "drafts"
            | "savedraft"
            | "createdraft"
            | "adddraft"
            | "updatedraft"
            | "draftsave"
            | "draftcreate"
            | "draftadd"
            | "draftupdate"
    ) || (matches!(last, "save" | "create" | "add" | "update" | "upsert")
        && segments
            .last()
            .is_some_and(|parent| matches!(*parent, "draft" | "drafts")));
    (url.origin().ascii_serialization() == ORIGIN
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && draft)
        .then_some(url)
}

impl SaveEvents {
    fn observe(&mut self, event: &Value, session: &str, frame: &str, loader: &str) {
        if event["sessionId"] != session {
            return;
        }
        let params = &event["params"];
        let Ok(id) = field(params, "requestId") else {
            return;
        };
        match event["method"].as_str() {
            Some("Network.requestWillBeSent") => {
                if !params["redirectResponse"].is_null() && self.requests.contains_key(id) {
                    self.overflow = true;
                } else if params["frameId"] == frame
                    && params["loaderId"] == loader
                    && params["wallTime"]
                        .as_f64()
                        .is_some_and(|time| time * 1000.0 >= self.not_before as f64)
                    && matches!(
                        params["request"]["method"].as_str(),
                        Some("POST" | "PUT" | "PATCH")
                    )
                    && params["redirectResponse"].is_null()
                {
                    if let Some(url) = save_url(&params["request"]["url"]) {
                        if !self.requests.is_empty() {
                            self.overflow = true;
                        } else {
                            self.requests.insert(
                                id.into(),
                                SaveRequest {
                                    url,
                                    responded: false,
                                    finished: false,
                                },
                            );
                        }
                    }
                }
            }
            Some("Network.responseReceived") => {
                if let Some(request) = self.requests.get_mut(id) {
                    let response = &params["response"];
                    request.responded = params["loaderId"] == loader
                        && params.get("frameId").is_none_or(|value| value == frame)
                        && matches!(params["type"].as_str(), Some("XHR" | "Fetch"))
                        && response["status"]
                            .as_u64()
                            .is_some_and(|status| (200..300).contains(&status))
                        && response["fromDiskCache"] != true
                        && response["fromServiceWorker"] != true
                        && save_url(&response["url"]).as_ref() == Some(&request.url);
                }
            }
            Some("Network.loadingFinished") => {
                if let Some(request) = self.requests.get_mut(id) {
                    request.finished = true;
                }
            }
            Some("Network.loadingFailed") => {
                if self.requests.contains_key(id) {
                    self.overflow = true;
                }
            }
            _ => (),
        }
    }
    fn finished(&self) -> Result<Option<&str>, String> {
        if self.overflow {
            return Err("千帆草稿保存响应不唯一或未完成，请核对原页".into());
        }
        if let Some((id, request)) = self.requests.iter().next() {
            if request.finished {
                return if request.responded {
                    Ok(Some(id))
                } else {
                    Err("千帆保存响应未确认".into())
                };
            }
        }
        Ok(None)
    }
}

fn ready_form(
    path: &str,
    query: &str,
    shop: &str,
    text: [&str; 2],
    pages: &str,
    skus: &[Value],
    pictures: &[Vec<String>],
) -> Result<String, String> {
    let context = json!({"origin":ORIGIN,"path":path,"search":format!("?{query}"),
        "shop":shop,"category":CATEGORY});
    Ok(format!(
        r#"(() => {{
      if(JSON.stringify({text_check})!==JSON.stringify({text})) return false;
      const scope={context};
      const attrs={attributes}(scope,{{op:'read',pages:{pages}}});
      if(!attrs||attrs.pages!==true||attrs.manual!==true||attrs.returns!==false)return false;
      const images={images};
      const selected={selectors};
      const expected={pictures};
      if(selected.length!==expected.length)return false;
      return selected.every((selector,index)=>JSON.stringify(images(scope,{{...selector,op:'read'}}))===JSON.stringify(expected[index]));
    }})()"#,
        text_check = super::editor_script(path, query, shop, None),
        text = json!(text),
        context = context,
        attributes = include_str!("attributes_form.js"),
        pages = json!(pages),
        images = include_str!("images_form.js"),
        selectors = json!(images::selectors(skus)?),
        pictures = json!(pictures)
    ))
}

fn save_script(
    path: &str,
    query: &str,
    shop: &str,
    watch: &str,
    phase: &str,
    form: &str,
) -> String {
    format!(
        r#"(() => {{
      if(location.origin!=={origin}||location.pathname!=={path}||location.search!=={search}||location.hash)return false;
      const visible=el=>el.getClientRects().length&&getComputedStyle(el).visibility==='visible';
      const notices=[...document.querySelectorAll('.d-modal-mask,[role="dialog"],[role="alert"],[class*="captcha"]')];
      if(notices.some(el=>visible(el)&&/当前页面已失效|登录|安全验证|验证码|错误项|[1-9]\d*\s*项必填/.test(el.innerText||'')))return false;
      const headers=[...document.querySelectorAll('header,[role="banner"],.ark-header,.d-layout-header,.layout-header,.header,[class*="ark-header"]')];
      if(!headers.some(header=>[...header.querySelectorAll('span,a,button,div,p')].some(el=>visible(el)&&(el.innerText||'').trim()==={shop})))return false;
      if(!(document.body?.innerText||'').replace(/\s+/g,'').includes({category}))return false;
      const state=window.__tuyanDraftSaveWatch;
      if({phase}==='arm') {{
        state?.controller?.abort();
        const controller=new AbortController();
        const current={{token:{watch},dirty:false,controller}};
        window.__tuyanDraftSaveWatch=current;
        for(const event of ['input','change','pointerdown','keydown']) {{
          document.addEventListener(event,()=>{{current.dirty=true;}},{{capture:true,signal:controller.signal}});
        }}
        return true;
      }}
      if(!state||state.token!=={watch}||state.dirty||!({form})) return false;
      const buttons=[...document.querySelectorAll('button,[role="button"]')].filter(el=>visible(el)&&(el.innerText||'').trim()==='保存草稿');
      if(buttons.length!==1)return false;
      const button=buttons[0];
      if(button.disabled||button.getAttribute('aria-disabled')==='true'||getComputedStyle(button).pointerEvents==='none')return false;
      if({phase}==='click') {{
        button.scrollIntoView({{block:'nearest',inline:'nearest'}});
        const rect=button.getBoundingClientRect();
        const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
        if(!hit||!button.contains(hit))return false;
        state.controller.abort();
        delete window.__tuyanDraftSaveWatch;
        const clickedAt=Date.now();
        button.click();
        return clickedAt;
      }}
      return true;
    }})()"#,
        origin = json!(ORIGIN),
        path = json!(path),
        search = json!(format!("?{query}")),
        shop = json!(shop),
        category = json!(CATEGORY),
        watch = json!(watch),
        phase = json!(phase),
        form = form
    )
}

#[cfg(test)]
#[test]
fn qianfan_draft_save_receipt_requires_one_successful_draft_id() {
    assert_eq!(
        draft_id(&json!({"success":true,"code":0,"data":{"draftId":"a".repeat(24)}})).unwrap(),
        "a".repeat(24)
    );
    assert!(draft_id(
        &json!({"success":true,"code":200,"data":{"id":"a".repeat(24),"draftId":"b".repeat(24)}})
    )
    .is_err());
    assert!(draft_id(&json!({"success":false,"code":0,"data":"a".repeat(24)})).is_err());
    assert!(save_url(&json!(
        "https://ark.xiaohongshu.com.example.test/draft/save"
    ))
    .is_none());
    assert!(save_url(&json!("https://ark.xiaohongshu.com/draft/list")).is_none());
    let url = "https://ark.xiaohongshu.com/api/product/draft/save";
    let mut events = SaveEvents {
        not_before: 1001,
        ..Default::default()
    };
    let request = |id, time| {
        json!({"sessionId":"session","method":"Network.requestWillBeSent",
        "params":{"requestId":id,"frameId":"frame","loaderId":"loader","wallTime":time,
            "request":{"method":"POST","url":url}}})
    };
    events.observe(&request("old", 1.0), "session", "frame", "loader");
    events.observe(&request("save", 1.002), "session", "frame", "loader");
    events.observe(&json!({"sessionId":"session","method":"Network.responseReceived","params":{
        "requestId":"save","loaderId":"loader","frameId":"frame","type":"XHR","response":{"status":200,"url":url}
    }}),"session","frame","loader");
    events.observe(&json!({"sessionId":"session","method":"Network.loadingFinished","params":{"requestId":"save"}}),
        "session","frame","loader");
    assert_eq!(events.finished().unwrap(), Some("save"));
    events.observe(&request("duplicate", 1.003), "session", "frame", "loader");
    assert!(events.finished().is_err());
}
