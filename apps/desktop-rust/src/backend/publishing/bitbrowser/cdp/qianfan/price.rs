use super::{
    allocate_owned_page, check_page, close_owned_page, key, label, read, verify_allocated_page,
    Browser, ProductPage, ORIGIN, RESPONSE_LIMIT,
};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::Url;

pub(in crate::backend::publishing::bitbrowser) fn apply_price(
    endpoint: &Url,
    baseline: &Value,
    sku: &str,
    before: u64,
    after: u64,
    guard: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let product = baseline["productId"]
        .as_str()
        .filter(|id| key(id))
        .ok_or("原商品编号无效")?;
    let shop = baseline["shopName"]
        .as_str()
        .filter(|name| label(name, 256))
        .ok_or("原店铺名称无效")?;
    let seller = baseline["sellerId"]
        .as_str()
        .filter(|id| key(id))
        .ok_or("原商品卖家无法核对")?;
    let draft = baseline["draft"].as_bool().ok_or("原商品类型无法核对")?;
    let rows = baseline["skus"].as_array().ok_or("原商品缺少有效规格")?;
    let found = rows
        .iter()
        .find(|row| row["skuId"] == sku && row["priceFen"] == before)
        .and_then(|item| item["name"].as_str())
        .filter(|name| label(name, 4096))
        .ok_or("原规格或价格无法核对")?;
    if rows.iter().filter(|row| row["name"] == found).count() != 1 {
        return Err("原千帆表单存在同名规格，无法安全修改价格".into());
    }
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    let opts = Edit {
        baseline,
        shop,
        product,
        draft,
        seller,
        name: found,
        sku,
        before,
        after,
    };
    owned(&mut browser, guard, |browser, target| {
        let page = read(browser, target, shop, product, draft, Some(seller), guard)?;
        if page.snapshot != *baseline {
            return Err("当前千帆商品或规格已变化，请重新预览".into());
        }
        write_price(browser, &page, &opts, guard, mark)
    })
}

struct Edit<'a> {
    baseline: &'a Value,
    shop: &'a str,
    product: &'a str,
    draft: bool,
    seller: &'a str,
    name: &'a str,
    sku: &'a str,
    before: u64,
    after: u64,
}

fn owned<T>(
    browser: &mut Browser,
    guard: &impl Fn() -> Result<(), String>,
    perform: impl FnOnce(&mut Browser, &str) -> Result<T, String>,
) -> Result<T, String> {
    let target = allocate_owned_page(browser, guard, true)?;
    let result = verify_allocated_page(browser, &target).and_then(|_| perform(browser, &target));
    let close = close_owned_page(browser, &target, &|| Ok(()));
    match (result, close) {
        (Ok(value), Ok(())) => Ok(value),
        (Err(error), Ok(())) => Err(error),
        (Ok(_), Err(_)) => Err("操作结果待核对，独立千帆页未确认关闭".into()),
        (Err(error), Err(_)) => Err(format!("{error}。本次独立千帆页未确认关闭")),
    }
}

fn write_price(
    browser: &mut Browser,
    page: &ProductPage,
    edit: &Edit<'_>,
    guard: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let save = if edit.draft { "保存草稿" } else { "保存" };
    check(browser, page, edit, guard)?;
    if evaluate(browser, page, &save_script(page, save, None), guard)? != true {
        return Err("未识别唯一可用的保存按钮，请核对当前商品编辑页".into());
    }
    let query_price = field_script(page, edit, "read");
    let mut value = evaluate(browser, page, &query_price, guard)?;
    if value.is_null() {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && scroll_prices(browser, page, guard)? {
            std::thread::sleep(Duration::from_millis(120));
            value = evaluate(browser, page, &query_price, guard)?;
            if value.is_string() {
                break;
            }
        }
    }
    if value != edit.before.to_string() {
        return Err("规格行或表单原价格与服务端不一致".into());
    }
    let focused = evaluate(browser, page, &field_script(page, edit, "focus"), guard)?;
    if focused != true {
        return Err("规格价格控件未取得焦点".into());
    }
    replace_selection(
        browser,
        page,
        &format!("{}.{:02}", edit.after / 100, edit.after % 100),
        guard,
    )?;
    if evaluate(browser, page, &query_price, guard)? != edit.after.to_string() {
        return Err("规格变更后的表单价格回读不符".into());
    }
    let fresh = owned(browser, guard, |browser, target| {
        read(
            browser,
            target,
            edit.shop,
            edit.product,
            edit.draft,
            Some(edit.seller),
            guard,
        )
    })?;
    if fresh.snapshot != *edit.baseline {
        return Err("提交前千帆原商品已变化，停止保存".into());
    }
    check(browser, page, edit, guard)?;
    if evaluate(browser, page, &query_price, guard)? != edit.after.to_string() {
        return Err("提交前千帆表单价格已变化".into());
    }
    if evaluate(browser, page, &save_script(page, save, None), guard)? != true {
        return Err("提交前保存按钮已变化".into());
    }
    guard()?;
    mark()?;
    if evaluate(
        browser,
        page,
        &save_script(page, save, Some((edit, &query_price))),
        guard,
    )? != true
    {
        return Err("未取得确定的保存点击回执，请只读回查".into());
    }
    Ok(())
}

fn check(
    browser: &mut Browser,
    page: &ProductPage,
    edit: &Edit<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    check_page(
        browser,
        &page.session,
        &page.frame,
        &page.loader,
        &page.path,
        edit.draft,
        edit.shop,
        guard,
        &mut |_| {},
    )
}

fn evaluate(
    browser: &mut Browser,
    page: &ProductPage,
    script: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    guard()?;
    let reply = browser.command(
        "Runtime.evaluate",
        json!({"expression":script,"returnByValue":true}),
        Some(&page.session),
    )?;
    if !reply["exceptionDetails"].is_null() {
        return Err("千帆表单控件验证未完成".into());
    }
    guard()?;
    Ok(reply["result"]["value"].clone())
}

fn scroll_prices(
    browser: &mut Browser,
    page: &ProductPage,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    let expression = format!(
        r#"(() => {{
      {visible}
      {headings}
      const tables=[...document.querySelectorAll('table')].filter(table=>
          visible(table)&&[...(table.tHead?.rows||[])].some(row=>[...row.cells].some(priceHeading)));
      if(tables.length!==1)return false;
      let port=tables[0].parentElement;
      while(port&&!(getComputedStyle(port).overflowY.match(/auto|scroll/)&&port.scrollHeight>port.clientHeight)){{
        port=port.parentElement;
      }}
      port=port||document.scrollingElement;
      if(!port||!port.clientHeight)return false;
      const before=port.scrollTop;
      port.scrollTop+=Math.max(1,Math.floor(port.clientHeight*0.65));
      return port.scrollTop>before;
    }})()"#,
        visible = visible(page),
        headings = PRICE_HEADINGS
    );
    Ok(evaluate(browser, page, &expression, guard)? == true)
}

fn replace_selection(
    browser: &mut Browser,
    page: &ProductPage,
    text: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    guard()?;
    browser
        .command(
            "Input.insertText",
            json!({"text":text}),
            Some(&page.session),
        )
        .map(|_| ())
}

const PRICE_HEADINGS: &str = r#"
  const priceHeading = cell => {
    const value=(cell.innerText||'').trim().replace(/\s/g,'').replace(/（/g,'(').replace(/）/g,')').replace(/\(元\)$/,'');
    return ['价格','销售价','销售价格','售价'].includes(value);
  };
"#;

fn visible(page: &ProductPage) -> String {
    format!(
        r#"
      if(location.origin!=={origin}||location.pathname!=={path}||location.search!=={search})return null;
      const visible=element=>{{
        if(!element.getClientRects().length)return false;
        for(let node=element;node;node=node.parentElement){{
          const style=getComputedStyle(node);
          if(style.display==='none'||style.visibility!=='visible'||Number(style.opacity)<0.1)return false;
        }}
        return true;
      }};
    "#,
        origin = json!(ORIGIN),
        path = json!(page.path),
        search = json!(if page.draft { "?isDraft=true" } else { "" })
    )
}

fn field_script(page: &ProductPage, edit: &Edit<'_>, action: &str) -> String {
    format!(
        r#"(() => {{
      {visible}
      {headings}
      const name={name},sku={sku};
      const candidates=[...document.querySelectorAll('tbody tr')].filter(row=>{{
        const first=row.cells[0];if(!first||!visible(row))return false;
        const matched=[first,...first.querySelectorAll('span,div,a')].some(el=>visible(el)&&(el.innerText||'').trim()===name);
        return matched&&(!row.hasAttribute('data-sku-id')||row.getAttribute('data-sku-id')===sku);
      }});
      if(candidates.length!==1)return null;
      const row=candidates[0],table=row.closest('table');
      const headers=[...(table?.tHead?.rows||[])].filter(header=>
        header.cells.length===row.cells.length&&[...header.cells].every(cell=>cell.colSpan===1&&cell.rowSpan===1));
      const indexes=new Set(headers.flatMap(header=>[...header.cells].filter(priceHeading).map(cell=>cell.cellIndex)));
      if(indexes.size!==1)return null;
      const column=row.cells[[...indexes][0]];
      if(!column||column.colSpan!==1||[...row.cells].some(cell=>cell.colSpan!==1))return null;
      const fields=[...column.querySelectorAll('input[placeholder="请输入"]')].filter(visible);
      if(fields.length!==1)return null;
      const input=fields[0];
      if(input.disabled||input.readOnly)return null;
      const number=/^([0-9]+)(?:\.([0-9]{{1,2}}))?$/.exec(input.value.trim());
      const fen=number?String(BigInt(number[1])*100n+BigInt((number[2]||'').padEnd(2,'0'))):null;
      if({focus}){{
        if(fen!=={before})return null;
        input.focus();input.select();
        return document.activeElement===input;
      }}
      return fen;
    }})()"#,
        visible = visible(page),
        headings = PRICE_HEADINGS,
        name = json!(edit.name),
        sku = json!(edit.sku),
        focus = action == "focus",
        before = json!(edit.before.to_string())
    )
}

fn save_script(page: &ProductPage, name: &str, check_price: Option<(&Edit<'_>, &str)>) -> String {
    let press = check_price.map_or_else(
        || "return true;".into(),
        |(edit, check)| {
            format!(
                r#"
      if (({check}) !== {expected}) return false;
      button.scrollIntoView({{block:'nearest',inline:'nearest'}});
      const rect=button.getBoundingClientRect();
      const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
      if(!hit||!button.contains(hit))return false;
      button.click();
      return true;
    "#,
                expected = json!(edit.after.to_string())
            )
        },
    );
    format!(
        r#"(() => {{
      {visible}
      const candidates=[...document.querySelectorAll('button,[role="button"]')]
        .filter(button=>visible(button)&&(button.innerText||'').trim()==={name});
      if(candidates.length!==1)return false;
      const button=candidates[0];
      if(button.disabled||button.getAttribute('aria-disabled')==='true'||getComputedStyle(button).pointerEvents==='none')return false;
      {press}
    }})()"#,
        visible = visible(page),
        name = json!(name)
    )
}
