use super::{
    allocate_owned_page, check_page, close_owned_page, key, label, read, verify_allocated_page,
    Browser, ProductPage, ORIGIN, RESPONSE_LIMIT,
};
use crate::backend::{compatible_sku_snapshot, SkuValue};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::Url;

pub(in crate::backend::publishing::bitbrowser) fn apply_sku(
    endpoint: &Url,
    baseline: &Value,
    sku: &str,
    before: &SkuValue,
    after: &SkuValue,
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
        .find(|row| row["skuId"] == sku && before.in_row(row).as_ref() == Some(before))
        .and_then(|item| item["name"].as_str())
        .filter(|name| label(name, 4096))
        .ok_or("原规格或价格无法核对")?;
    if rows.iter().filter(|row| row["name"] == found).count() != 1 {
        return Err("原千帆表单存在同名规格，无法唯一定位".into());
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
        if !compatible_sku_snapshot(baseline, &page.snapshot) {
            return Err("当前千帆商品或规格已变化，请重新预览".into());
        }
        write_fields(browser, &page, &opts, guard, mark)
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
    before: &'a SkuValue,
    after: &'a SkuValue,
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

#[derive(Clone, Copy)]
enum Field {
    Price,
    Name,
    Link,
    Content,
}
struct Change {
    field: Field,
    before: String,
    after: String,
    typed: String,
}

fn fields(edit: &Edit<'_>) -> Result<Vec<Change>, String> {
    let change = |field, before: String, after: String, typed: String| Change {
        field,
        before,
        after,
        typed,
    };
    Ok(match (edit.before, edit.after) {
        (SkuValue::Price(before), SkuValue::Price(after)) => vec![change(
            Field::Price,
            before.to_string(),
            after.to_string(),
            format!("{}.{:02}", after / 100, after % 100),
        )],
        (SkuValue::Name(before), SkuValue::Name(after)) => vec![change(
            Field::Name,
            before.clone(),
            after.clone(),
            after.clone(),
        )],
        (
            SkuValue::Delivery { link, content },
            SkuValue::Delivery {
                link: next_link,
                content: next_content,
            },
        ) => vec![
            change(
                Field::Link,
                link.clone(),
                next_link.clone(),
                next_link.clone(),
            ),
            change(
                Field::Content,
                content.clone(),
                next_content.clone(),
                next_content.clone(),
            ),
        ],
        _ => return Err("规格计划前后字段不一致".into()),
    })
}

fn write_fields(
    browser: &mut Browser,
    page: &ProductPage,
    edit: &Edit<'_>,
    guard: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let changes = fields(edit)?;
    let save = if edit.draft { "保存草稿" } else { "保存" };
    check(browser, page, edit, guard)?;
    if evaluate(browser, page, &save_script(page, save, None), guard)? != true {
        return Err("未识别唯一可用的保存按钮，请核对当前商品编辑页".into());
    }
    let mut final_guards = Vec::with_capacity(changes.len());
    for change in &changes {
        let query = field_script(page, edit, change, false, false);
        let mut value = evaluate(browser, page, &query, guard)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while value.is_null() && Instant::now() < deadline && scroll_prices(browser, page, guard)? {
            std::thread::sleep(Duration::from_millis(120));
            value = evaluate(browser, page, &query, guard)?;
        }
        if value != change.before {
            return Err("规格行或表单原字段与服务端不一致".into());
        }
        if change.before != change.after {
            if evaluate(
                browser,
                page,
                &field_script(page, edit, change, false, true),
                guard,
            )? != true
            {
                return Err("指定规格控件未取得焦点".into());
            }
            replace_selection(browser, page, &change.typed, guard)?;
        }
        let query = field_script(page, edit, change, true, false);
        if evaluate(browser, page, &query, guard)? != change.after {
            return Err("规格变更后的表单字段回读不符".into());
        }
        final_guards.push((query, change.after.as_str()));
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
    if !compatible_sku_snapshot(edit.baseline, &fresh.snapshot) {
        return Err("提交前千帆原商品已变化，停止保存".into());
    }
    check(browser, page, edit, guard)?;
    for (query, value) in &final_guards {
        if evaluate(browser, page, query, guard)? != *value {
            return Err("提交前千帆表单内容已变化".into());
        }
    }
    if evaluate(browser, page, &save_script(page, save, None), guard)? != true {
        return Err("提交前保存按钮已变化".into());
    }
    guard()?;
    mark()?;
    if evaluate(
        browser,
        page,
        &save_script(page, save, Some(&final_guards)),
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
        edit.draft.then_some("isDraft=true"),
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
    if text.is_empty() {
        for event in ["keyDown", "keyUp"] {
            guard()?;
            browser.command(
                "Input.dispatchKeyEvent",
                json!({"type":event,"key":"Backspace","code":"Backspace",
                "windowsVirtualKeyCode":8,"nativeVirtualKeyCode":8}),
                Some(&page.session),
            )?;
        }
        Ok(())
    } else {
        browser
            .command(
                "Input.insertText",
                json!({"text":text}),
                Some(&page.session),
            )
            .map(|_| ())
    }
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

const ROW: &str = r#"
  const candidates=[...document.querySelectorAll('tbody tr')].filter(row=>{
    const first=row.cells[0];if(!first||!visible(row))return false;
    const matched=[first,...first.querySelectorAll('span,div,a')].some(el=>visible(el)&&(el.innerText||'').trim()===name);
    return matched&&(!row.hasAttribute('data-sku-id')||row.getAttribute('data-sku-id')===sku);
  });
  if(candidates.length!==1)return null;
  const row=candidates[0];
"#;

const SALE: &str = r#"
  const table=row.closest('table');
  const headers=[...(table?.tHead?.rows||[])].filter(header=>
    header.cells.length===row.cells.length&&[...header.cells].every(cell=>cell.colSpan===1&&cell.rowSpan===1));
  const indexes=new Set(headers.flatMap(header=>[...header.cells].filter(priceHeading).map(cell=>cell.cellIndex)));
  if(indexes.size!==1)return null;
  const column=row.cells[[...indexes][0]];
  if(!column||column.colSpan!==1||[...row.cells].some(cell=>cell.colSpan!==1))return null;
  const fields=[...column.querySelectorAll('input[placeholder="请输入"]')].filter(visible);
"#;

const NAME: &str = r#"
  const fields=[...document.querySelectorAll('div[id^="anchor-cell-variantValue"] input[placeholder="请输入规格值"]')]
    .filter(input=>visible(input)&&input.value===name&&
      (!input.closest('[data-sku-id]')||input.closest('[data-sku-id]').getAttribute('data-sku-id')===sku));
"#;

fn field_script(
    page: &ProductPage,
    edit: &Edit<'_>,
    change: &Change,
    after: bool,
    focus: bool,
) -> String {
    let name = if after && matches!(change.field, Field::Name) {
        change.after.as_str()
    } else {
        edit.name
    };
    let selector = match change.field {
        Field::Price => format!("{PRICE_HEADINGS}{ROW}{SALE}"),
        Field::Name => NAME.into(),
        Field::Link | Field::Content => {
            let placeholder = match change.field {
                Field::Link => "请输入准确的发货内容链接",
                _ => "请输入准确的发货内容说明",
            };
            format!("{ROW} const fields=[...row.querySelectorAll('input[placeholder],textarea[placeholder]')].filter(input=>visible(input)&&input.placeholder.startsWith({}));",json!(placeholder))
        }
    };
    let value = if matches!(change.field, Field::Price) {
        r#"
      const number=/^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(input.value.trim());
      const result=number?String(BigInt(number[1])*100n+BigInt((number[2]||'').padEnd(2,'0'))):null;
    "#
    } else {
        "const result=input.value;"
    };
    format!(
        r#"(() => {{
      {visible}
      const name={name},sku={sku};{selector}
      if(fields.length!==1)return null;
      const input=fields[0];
      if(input.disabled||input.readOnly)return null;
      {value}
      if({focus}){{
        if(result!=={before})return null;
        input.focus();input.select();
        return document.activeElement===input;
      }}
      return result;
    }})()"#,
        visible = visible(page),
        name = json!(name),
        sku = json!(edit.sku),
        selector = selector,
        value = value,
        focus = focus,
        before = json!(change.before)
    )
}

fn save_script(page: &ProductPage, name: &str, checks: Option<&[(String, &str)]>) -> String {
    let press = checks.map_or_else(
        || "return true;".into(),
        |checks| {
            let verify = checks
                .iter()
                .map(|(check, value)| format!("if (({check}) !== {}) return false;", json!(value)))
                .collect::<Vec<_>>()
                .join("\n");
            format!(
                r#"
          {verify}
          button.scrollIntoView({{block:'nearest',inline:'nearest'}});
          const rect=button.getBoundingClientRect();
          const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
          if(!hit||!button.contains(hit))return false;
          button.click();
          return true;
        "#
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
