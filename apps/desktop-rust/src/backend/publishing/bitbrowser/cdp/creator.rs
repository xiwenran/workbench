use super::{
    close_owned_page, create_owned_page, valid_uid, verify_page, AccountStatus, Browser,
    CreatorPage, ACCOUNT, ACCOUNT_TIMEOUT,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};
use tauri::Url;
use time::{
    macros::{format_description, offset},
    PrimitiveDateTime,
};

const READ_PUBLISHED: &str = r#"(key, start) => {
  const elements=Array.from(document.querySelectorAll('[role="tab"],button,.tab,.tab-item,.tabs-item,.d-tabs-item,.d-tabs-tab,.tab-content'))
    .filter(e=>/^已发布(?:\s*[（(]?\d+[）)]?)?$/.test(e.textContent.trim()));
  const tabs=elements.filter(e=>!elements.some(other=>other!==e&&e.contains(other)));
  if(tabs.length!==1)return null;
  const tab=tabs[0];
  if(start){
    const rect=tab.getBoundingClientRect(),x=rect.x+rect.width/2,y=rect.y+rect.height/2;
    const hit=document.elementFromPoint(x,y);
    if(!rect.width||!rect.height||!hit||!tab.contains(hit)||tab.disabled||tab.getAttribute('aria-disabled')==='true')return null;
    if(globalThis[key])throw Error('已操作过筛选控件');
    const state={last:0};globalThis[key]=state;
    new MutationObserver(records=>{
      for(const record of records){
        const target=record.target.nodeType===1?record.target:record.target.parentElement;
        const nodes=[...record.addedNodes,...record.removedNodes];
        if(target?.closest?.('.note-card')||nodes.some(n=>{const e=n.nodeType===1?n:n.parentElement;
          return e&&(e.matches?.('.note-card')||e.closest?.('.note-card')||e.querySelector?.('.note-card')||/暂无笔记|还没有发布|暂无作品/.test(e.textContent||''));}))state.last=Date.now();
      }
    }).observe(document.body,{subtree:true,childList:true,characterData:true});
    tab.click();
    return true;
  }
  const state=globalThis[key];
  const active=tab.getAttribute('aria-selected')==='true'||/(?:^|\s)(?:active|selected|is-active|tab-active|tab-item--active)(?:\s|$)/.test(tab.className);
  if(!state?.last||Date.now()-state.last<500||!active||document.querySelector('[aria-busy="true"],.d-loading,.loading-mask'))return null;
  const cards=Array.from(document.querySelectorAll('.note-card'));
  if(cards.length>1000||(!cards.length&&!/暂无笔记|还没有发布|暂无作品/.test(document.body.innerText)))return null;
  return cards.map(card=>{
    const target=JSON.parse(card.getAttribute('data-impression')||'null')?.noteTarget;
    return {id:target?.type==='NoteTarget'?target.value?.noteId:'',title:card.querySelector('.note-card__title')?.textContent.trim(),
      publishedAt:card.innerText.match(/(?:^|\n)(\d{4}-\d\d-\d\d \d\d:\d\d)(?:\n|$)/)?.[1],blocked:/审核中|未通过/.test(card.innerText)};
  });
}"#;

pub(in crate::backend::publishing::bitbrowser) fn observe_published(
    endpoint: &Url,
    account: &str,
    id: &str,
    title: &str,
    submitted_at: i64,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    if !valid_uid(account) || !valid_uid(id) || submitted_at <= 0 {
        return Err("原比特回执缺少可核对的账号、作品编号或提交时间".into());
    }
    guard()?;
    let mut browser = Browser::connect(endpoint)?;
    let target = create_owned_page(&mut browser, guard, false)?;
    let page = match verify_page(&mut browser, &target, account, guard)? {
        AccountStatus::Matched(page) => page,
        AccountStatus::Stopped(reason) => return Err(format!("{reason}。已保留本次核验页")),
    };
    let key = json!(format!("workbenchCreatorCheck-{}", uuid::Uuid::new_v4()));
    let deadline = Instant::now() + ACCOUNT_TIMEOUT;
    let mut selected = false;
    let mut confirmed = false;
    while Instant::now() < deadline {
        guard()?;
        check_page(&mut browser, &page)?;
        let start = !selected;
        let expression = format!(
            r#"(() => {{
            const identity=({ACCOUNT});
            if(location.pathname!=='/new/note-manager'||identity.state!=='identified'||identity.id!=={account})return {{same:false}};
            return {{same:true,value:({READ_PUBLISHED})({key},{start})}};
        }})()"#,
            account = json!(account)
        );
        let reply = browser.command(
            "Runtime.evaluate",
            json!({"expression":expression,"returnByValue":true}),
            Some(&page.session),
        )?;
        if !reply["exceptionDetails"].is_null() {
            return Err("创作者中心的已发布列表无法核对，保留本次页面".into());
        }
        let state = &reply["result"]["value"];
        if state["same"] != true {
            return Err("创作者中心账号或页面已变化，保留本次页面".into());
        }
        if state["value"].is_array() && selected {
            check_page(&mut browser, &page)?;
            confirmed = matching_post(&state["value"], id, title, submitted_at)?;
            break;
        }
        selected |= state["value"] == true;
        std::thread::sleep(Duration::from_millis(200));
    }
    close_owned_page(&mut browser, &target, guard)?;
    Ok(confirmed)
}

pub(super) fn check_page(browser: &mut Browser, page: &CreatorPage) -> Result<(), String> {
    let tree = browser.command("Page.getFrameTree", json!({}), Some(&page.session))?;
    let frame = &tree["frameTree"]["frame"];
    let owner = frame["url"].as_str().and_then(|url| Url::parse(url).ok());
    if frame["id"] != page.frame
        || frame["loaderId"] != page.loader
        || owner.is_none_or(|url| {
            url.origin().ascii_serialization() != super::CREATOR
                || url.path() != "/new/note-manager"
        })
    {
        return Err("创作者中心核验页已变化，保留本次页面".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    id: String,
    title: String,
    published_at: String,
    blocked: bool,
}

fn matching_post(rows: &Value, id: &str, title: &str, submitted_at: i64) -> Result<bool, String> {
    let cards: Vec<Card> =
        serde_json::from_value(rows.clone()).map_err(|_| "创作者中心已发布作品字段不完整")?;
    if cards.len() > 1000 {
        return Err("创作者中心已发布列表无法核对".into());
    }
    let mut ids = HashSet::new();
    let mut matched = false;
    for card in &cards {
        if !valid_uid(&card.id)
            || !ids.insert(card.id.as_str())
            || card.title.is_empty()
            || card.title.len() > 2000
        {
            return Err("创作者中心作品归属不明确".into());
        }
        let published = PrimitiveDateTime::parse(
            &card.published_at,
            format_description!("[year]-[month]-[day] [hour]:[minute]"),
        )
        .map_err(|_| "创作者中心发布时间无法核对")?
        .assume_offset(offset!(+8))
        .unix_timestamp()
            * 1000;
        matched |= card.id == id
            && card.title == title
            && !card.blocked
            && (submitted_at.saturating_sub(120_000)..=submitted_at.saturating_add(600_000))
                .contains(&published);
    }
    Ok(matched)
}

#[cfg(test)]
#[test]
fn bitbrowser_creator_requires_the_original_post_title_time_and_published_state() {
    let id = "0123456789abcdef01234567";
    let submitted = time::macros::datetime!(2026-11-18 22:00:05 +8).unix_timestamp() * 1000;
    let card = json!({"id":id,"title":"原标题","publishedAt":"2026-11-18 22:00","blocked":false});
    let rows = json!([card]);
    assert!(matching_post(&rows, id, "原标题", submitted).unwrap());
    assert!(!matching_post(&rows, "1123456789abcdef01234567", "原标题", submitted).unwrap());
    assert!(!matching_post(&rows, id, "另一个标题", submitted).unwrap());
    assert!(!matching_post(&rows, id, "原标题", submitted - 720_000).unwrap());
    assert!(matching_post(&json!([card, card]), id, "原标题", submitted).is_err());
    let mut blocked = rows;
    blocked[0]["blocked"] = json!(true);
    assert!(!matching_post(&blocked, id, "原标题", submitted).unwrap());
}
