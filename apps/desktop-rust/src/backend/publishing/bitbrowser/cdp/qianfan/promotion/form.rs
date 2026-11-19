use super::{
    allocate_owned_page, check, field, label, marketing_id, member_rows, navigate, observe_body,
    read, verify_allocated_page, Browser, Events, Page, EDIT, MEMBERS, ORIGIN, RESPONSE_LIMIT,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    time::{Duration, Instant},
};
use tauri::Url;
use time::{format_description::well_known::Rfc3339, macros::format_description, OffsetDateTime};

const CREATE: &str = "/app-promotion/single-item-special-price/create";
mod submit;
pub(in crate::backend::publishing::bitbrowser) use submit::{submit,recover_task,verify_snapshot};
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(in crate::backend::publishing::bitbrowser) struct Editor {
    target: String,
    page: Page,
    marker: String,
}

pub(in crate::backend::publishing::bitbrowser) fn fill(
    endpoint: &Url,
    plan: &Value,
    existing: Option<&Editor>,
    guard: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
    opened: impl FnOnce(&Editor) -> Result<(), String>,
) -> Result<(Editor, bool), String> {
    let scope = Plan::new(plan)?;
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    if let Some(editor) = existing {
        let tabs = browser.command("Target.getTargets", json!({}), None)?;
        if editor.page.path != scope.path
            || !tabs["targetInfos"]
                .as_array()
                .is_some_and(|tabs| tabs.iter().any(|tab| tab["targetId"] == editor.target))
        {
            return Err("原特价填写页已经关闭或变化，请先核对原现场".into());
        }
        let attached = browser.command(
            "Target.attachToTarget",
            json!({"targetId":editor.target,"flatten":true}),
            None,
        )?;
        let session = field(&attached, "sessionId")?;
        verify_marker(&mut browser, editor, session, scope.shop, false, guard)?;
        show(&mut browser, &editor.target, guard)?;
        Form {
            browser: &mut browser,
            page: &editor.page,
            session,
            scope: &scope,
            guard,
        }
        .verify()?;
        return Ok((editor.clone(), true));
    }
    mark()?;
    guard()?;
    let target = allocate_owned_page(&mut browser, guard, true)?;
    let result = (|| {
        verify_allocated_page(&mut browser, &target)?;
        let original = read(
            &mut browser,
            &target,
            scope.shop,
            scope.product,
            false,
            Some(scope.seller),
            guard,
        )?;
        let rows = original.snapshot["skus"]
            .as_array()
            .ok_or("现役商品规格无法核对")?;
        for change in scope.changes {
            let id = &change["skuId"];
            if !rows
                .iter()
                .any(|row| row["skuId"] == *id && row["priceFen"] == change["originalPriceFen"])
            {
                return Err("指定规格或商品现役原价已变化".into());
            }
        }
        let session = original.session;
        let mut events = Events::new(MEMBERS, None);
        let page = navigate(&mut browser, &session, &scope.path, &mut events, guard)?;
        if let Some(activity) = scope.activity {
            let response = observe_body(&mut browser, &session, &page, &mut events, guard)?;
            let actual = prices(&member_rows(&response, scope.product, activity)?)?;
            if actual != scope.baseline {
                return Err("活动成员或原特价已变化，请重新准备计划".into());
            }
        }
        let editor = Editor {
            target: target.clone(),
            page,
            marker: uuid::Uuid::new_v4().to_string(),
        };
        verify_marker(&mut browser, &editor, &session, scope.shop, true, guard)?;
        opened(&editor)?;
        let mut form = Form {
            browser: &mut browser,
            page: &editor.page,
            session: &session,
            scope: &scope,
            guard,
        };
        form.fill()?;
        show(&mut browser, &target, guard)?;
        Ok(editor)
    })()
    .map_err(|error: String| format!("{error}。保留本次特价编辑页供核对"));
    result.map(|page| (page, false))
}

fn verify_marker(
    browser: &mut Browser,
    editor: &Editor,
    session: &str,
    shop: &str,
    set: bool,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    check(browser, session, &editor.page, shop, guard)?;
    let expression = format!(
        r#"(() => {{
        if(location.origin!=={origin}||location.pathname!=={path}||location.search||location.hash)return false;
        if({set}) Object.defineProperty(window,'__tuyanPromotionEditor',{{value:{marker}}});
        return window.__tuyanPromotionEditor==={marker};
    }})()"#,
        origin = json!(ORIGIN),
        path = json!(editor.page.path),
        marker = json!(editor.marker),
        set = set
    );
    let value = browser.command(
        "Runtime.evaluate",
        json!({"expression":expression,"returnByValue":true}),
        Some(session),
    )?;
    if !value["exceptionDetails"].is_null() || value["result"]["value"] != true {
        return Err("原特价编辑页归属已变化".into());
    }
    guard()
}

fn show(
    browser: &mut Browser,
    target: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    guard()?;
    let result = browser.command(
        "Browser.getWindowForTarget",
        json!({"targetId":target}),
        None,
    )?;
    let id = result["windowId"]
        .as_i64()
        .ok_or("原特价编辑窗口无法定位")?;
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

type Prices = BTreeMap<String, Option<u64>>;
struct Plan<'a> {
    path: String,
    activity: Option<&'a str>,
    shop: &'a str,
    seller: &'a str,
    product: &'a str,
    terms: Value,
    changes: &'a [Value],
    baseline: Prices,
    expected: Prices,
}
impl Plan<'_> {
    fn new(plan: &Value) -> Result<Plan<'_>, String> {
        let product = plan["productId"]
            .as_str()
            .filter(|id| marketing_id(id))
            .ok_or("原商品编号无法核对")?;
        let seller = plan["sellerId"]
            .as_str()
            .filter(|id| super::key(id))
            .ok_or("原卖家编号无法核对")?;
        let shop = plan["shopName"]
            .as_str()
            .filter(|name| label(name, 256))
            .ok_or("原店铺名称无法核对")?;
        let activity = plan["activity"]["activityId"].as_str();
        if !plan["activity"]["activityId"].is_null() && activity.is_none_or(|id| !marketing_id(id))
        {
            return Err("原特价活动编号无法核对".into());
        }
        let path = activity.map_or_else(|| CREATE.to_owned(), |id| format!("{EDIT}{id}"));
        let changes = plan["changes"]
            .as_array()
            .filter(|changes| !changes.is_empty())
            .ok_or("没有待填写的促销变化")?;
        let baseline = prices(
            plan["baselineMembers"]
                .as_array()
                .ok_or("原活动成员无法核对")?,
        )?;
        let mut expected = baseline.clone();
        let mut seen = HashSet::new();
        for change in changes {
            let id = change["skuId"]
                .as_str()
                .filter(|id| marketing_id(id) && seen.insert(*id))
                .ok_or("目标特价规格无效或重复")?;
            let original = change["originalPriceFen"].as_u64().ok_or("原价无法核对")?;
            let next = change["promoPriceFen"]
                .as_u64()
                .filter(|price| *price > 0 && *price < original)
                .ok_or("活动价无法核对")?;
            match change["operation"].as_str() {
                Some("join") if !baseline.contains_key(id) => (),
                Some("reprice")
                    if baseline.get(id).copied().flatten()
                        == change["beforePromoPriceFen"].as_u64()
                        && baseline.contains_key(id) =>
                {
                    ()
                }
                _ => return Err("所选特价规格与活动原成员不符".into()),
            }
            expected.insert(id.into(), Some(next));
        }
        let terms = &plan["activity"];
        let date = |field: &str| -> Result<String, String> {
            let value = terms[field].as_str().ok_or("原计划活动时间缺失")?;
            if activity.is_some() {
                return Ok(value.into());
            }
            OffsetDateTime::parse(value, &Rfc3339)
                .map_err(|_| "活动时间不能解析")?
                .format(format_description!(
                    "[year]-[month]-[day] [hour]:[minute]:[second]"
                ))
                .map_err(|_| "原计划活动时间无法显示".into())
        };
        let name = terms["name"]
            .as_str()
            .filter(|name| label(name, 4096))
            .ok_or("原计划活动名称缺失")?;
        let renew = terms["autoRenew"].as_bool().ok_or("原计划续期状态缺失")?;
        Ok(Plan {
            path,
            activity,
            shop,
            seller,
            product,
            terms: json!({"name":name,"startAt":date("startAt")?,
            "endAt":date("endAt")?,"autoRenew":renew}),
            changes,
            baseline,
            expected,
        })
    }
}

fn prices(rows: &[Value]) -> Result<Prices, String> {
    let mut result = Prices::new();
    for row in rows {
        let id = row["skuId"]
            .as_str()
            .filter(|id| marketing_id(id))
            .ok_or("活动原成员无效")?;
        let price = row["promoPriceFen"]
            .as_u64()
            .filter(|price| *price > 0)
            .ok_or("活动原促销价格无效")?;
        if result.insert(id.into(), Some(price)).is_some() {
            return Err("活动原成员重复".into());
        }
    }
    Ok(result)
}

struct Form<'a, F> {
    browser: &'a mut Browser,
    page: &'a Page,
    session: &'a str,
    scope: &'a Plan<'a>,
    guard: &'a F,
}
impl<F: Fn() -> Result<(), String>> Form<'_, F> {
    fn run(&mut self, action: Value) -> Result<Value, String> {
        check(
            self.browser,
            self.session,
            self.page,
            self.scope.shop,
            self.guard,
        )?;
        let scope = json!({"origin":ORIGIN,"path":self.page.path,"shop":self.scope.shop,
            "product":self.scope.product,"create":self.scope.activity.is_none()});
        let script = format!("{}({scope},{action})", include_str!("form.js"));
        let reply = self.browser.command(
            "Runtime.evaluate",
            json!({"expression":script,"returnByValue":true,
            "userGesture":false}),
            Some(self.session),
        )?;
        if !reply["exceptionDetails"].is_null() {
            return Err("千帆特价控件无法核对".into());
        }
        (self.guard)()?;
        Ok(reply["result"]["value"].clone())
    }

    fn apply(&mut self, action: Value) -> Result<(), String> {
        if self.run(action)? != true {
            return Err("千帆特价控件与准备计划不符".into());
        }
        Ok(())
    }

    fn wait(&mut self, action: Value, accept: impl Fn(&Value) -> bool) -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            let value = self.run(action.clone())?;
            if accept(&value) {
                return Ok(value);
            }
            if Instant::now() >= deadline {
                return Err("千帆活动页面未在时限内准备好".into());
            }
            std::thread::sleep(Duration::from_millis(140));
        }
    }

    fn step(&mut self, picker: bool) -> Result<bool, String> {
        let moved = self.run(json!({"op":"scroll","picker":picker}))? == true;
        if moved {
            std::thread::sleep(Duration::from_millis(100));
        }
        Ok(moved)
    }

    fn rows(&mut self, expand: bool) -> Result<Vec<Value>, String> {
        if expand {
            self.apply(json!({"op":"expandPrices"}))?;
        }
        self.run(json!({"op":"top","picker":false}))?;
        let mut order = Vec::new();
        let mut found = BTreeMap::new();
        for _ in 0..150 {
            let value = self.run(json!({"op":"rows"}))?;
            for row in value.as_array().ok_or("无法核对同一商品的促销规格行")? {
                let id = row["id"]
                    .as_str()
                    .filter(|id| marketing_id(id))
                    .ok_or("促销规格行编号无法核对")?;
                if found.contains_key(id) {
                    if found.get(id) != Some(row) {
                        return Err("核对期间同一促销规格发生变化".into());
                    }
                } else {
                    found.insert(id.to_owned(), row.clone());
                    order.push(row.clone());
                }
            }
            if !self.step(false)? {
                return Ok(order);
            }
        }
        Err("千帆促销规格列表未完整读取".into())
    }

    fn fill(&mut self) -> Result<(), String> {
        self.wait(json!({"op":"meta"}), Value::is_object)?;
        if self.scope.activity.is_none() {
            self.apply(json!({"op":"name","value":self.scope.terms["name"]}))?;
            for (index, field) in ["startAt", "endAt"].into_iter().enumerate() {
                self.apply(json!({"op":"date","index":index,"value":self.scope.terms[field]}))?;
            }
            self.apply(json!({"op":"renew","value":self.scope.terms["autoRenew"]}))?;
            self.apply(json!({"op":"renewConfirm"}))?;
        }
        self.meta()?;
        let current = to_prices(&self.rows(!self.scope.baseline.is_empty())?)?;
        if current != self.scope.baseline {
            return Err("原活动表单的成员或活动价已变化".into());
        }
        let joins = self
            .scope
            .changes
            .iter()
            .filter(|change| change["operation"] == "join")
            .filter_map(|change| change["skuId"].as_str())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if !joins.is_empty() {
            self.choose(&joins)?;
        }
        let initialized = self.rows(true)?;
        let current = to_prices(&initialized)?;
        if current.keys().ne(self.scope.expected.keys())
            || self
                .scope
                .baseline
                .iter()
                .any(|(id, price)| current.get(id) != Some(price))
        {
            return Err("选品后的成员范围或原价不符，停止填写".into());
        }
        self.run(json!({"op":"top","picker":false}))?;
        for row in &initialized {
            let id = row["id"].as_str().ok_or("活动规格编号无效")?;
            if let Some(change) = self
                .scope
                .changes
                .iter()
                .find(|change| change["skuId"] == id)
            {
                let cents = change["promoPriceFen"].as_u64().ok_or("目标促销价无效")?;
                let next = format!("{}.{:02}", cents / 100, cents % 100);
                let mut set = false;
                for _ in 0..150 {
                    let result =
                        self.run(json!({"op":"price","id":id,"before":row["price"],"value":next}))?;
                    if result == true {
                        set = true;
                        break;
                    }
                    if result == false || !self.step(false)? {
                        break;
                    }
                }
                if !set {
                    return Err("活动价控件未定位或原值被改变".into());
                }
            }
        }
        self.verify()
    }

    fn choose(&mut self, joins: &[String]) -> Result<(), String> {
        if self.scope.activity.is_some() {
            self.apply(json!({"op":"promptJoin"}))?;
        }
        self.wait(json!({"op":"addProduct"}), |value| value == true)?;
        self.wait(json!({"op":"search"}), |value| value == true)?;
        self.wait(json!({"op":"productFound"}), |value| value == true)?;
        self.apply(json!({"op":"expand"}))?;
        self.run(json!({"op":"top","picker":true}))?;
        let mut remaining = joins.iter().collect::<HashSet<_>>();
        for _ in 0..150 {
            for id in joins {
                if !remaining.contains(id) {
                    continue;
                }
                let value = self.run(json!({"op":"selectSku","id":id}))?;
                if value == false {
                    return Err("所选规格不可加入活动".into());
                }
                if value == true {
                    remaining.remove(id);
                }
            }
            if remaining.is_empty() {
                break;
            }
            if !self.step(true)? {
                break;
            }
        }
        if !remaining.is_empty() {
            return Err("选品窗口未找到全部指定规格".into());
        }
        self.apply(json!({"op":"acceptSelection","count":joins.len()}))
    }

    fn meta(&mut self) -> Result<(), String> {
        let expected = self.scope.terms.clone();
        self.wait(json!({"op":"meta"}), |value| *value == expected)
            .map(|_| ())
    }

    fn verify(&mut self) -> Result<(), String> {
        self.meta()?;
        if to_prices(&self.rows(false)?)? != self.scope.expected {
            return Err("特价填写回读的成员或价格与准备计划不符".into());
        }
        Ok(())
    }
}

fn to_prices(rows: &[Value]) -> Result<Prices, String> {
    let mut data = Prices::new();
    for row in rows {
        let id = row["id"]
            .as_str()
            .filter(|id| marketing_id(id))
            .ok_or("促销规格编号无效")?;
        let price = row["price"]
            .as_str()
            .and_then(|price| price.parse::<u64>().ok());
        if price.is_none() && row["empty"] != true {
            return Err("活动表单中已有无法解析的促销价格".into());
        }
        if data.insert(id.into(), price).is_some() {
            return Err("活动表单中有重复规格".into());
        }
    }
    Ok(data)
}
