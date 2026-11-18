use super::{scoped, Browser, EditorPage, CATEGORY, ORIGIN};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

pub(super) struct Form<'a, F> {
    pub(super) browser: &'a mut Browser,
    pub(super) page: &'a EditorPage,
    pub(super) session: &'a str,
    pub(super) shop: &'a str,
    pub(super) query: &'a str,
    pub(super) guard: &'a F,
}

impl<F: Fn() -> Result<(), String>> Form<'_, F> {
    fn run(&mut self, request: Value) -> Result<Value, String> {
        scoped(
            self.browser,
            self.page,
            self.session,
            self.shop,
            self.query,
            self.guard,
        )?;
        let scope = json!({"origin":ORIGIN,"path":self.page.path,"search":format!("?{}",self.query),
            "shop":self.shop,"category":CATEGORY});
        let script = format!("{}({scope},{request})", include_str!("specs_form.js"));
        let reply = self.browser.command(
            "Runtime.evaluate",
            json!({"expression":script,"returnByValue":true,
            "userGesture":false}),
            Some(self.session),
        )?;
        if !reply["exceptionDetails"].is_null() {
            return Err("千帆规格区控件无法核对".into());
        }
        (self.guard)()?;
        Ok(reply["result"]["value"].clone())
    }

    fn names(&mut self) -> Result<(Vec<String>, bool), String> {
        let state = self.run(json!({"op":"names"}))?;
        let values = state["names"].as_array().ok_or("无法核对千帆的套装规格")?;
        let names = values
            .iter()
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or("千帆返回无效规格名称")
            })
            .collect::<Result<Vec<_>, _>>()?;
        if names.iter().collect::<std::collections::HashSet<_>>().len() != names.len() {
            return Err("千帆编辑页含同名规格，无法唯一定位".into());
        }
        let group = state["group"].as_bool().ok_or("无法核对千帆规格分组")?;
        Ok((names, group))
    }

    fn wait_names(&mut self, expected: &[String], group: bool) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let (names, ready) = self.names()?;
            if names == expected && (!group || ready) {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("千帆规格集合或排列未更新到准备清单".into());
            }
            std::thread::sleep(Duration::from_millis(120));
        }
    }

    fn replace_names(&mut self, expected: &[String]) -> Result<(), String> {
        let (mut names, _) = self.names()?;
        if names == expected {
            return Ok(());
        }
        while !names.is_empty() {
            self.apply(json!({"op":"remove","before":names}))?;
            names.pop();
            self.wait_names(&names, false)?;
        }
        self.apply(json!({"op":"kind"}))?;
        self.wait_names(&[], true)?;
        for name in expected {
            self.apply(json!({"op":"add","name":name,"before":names}))?;
            names.push(name.clone());
            self.wait_names(&names, true)?;
        }
        Ok(())
    }

    fn row(&mut self, name: &str, names: &[String], search: bool) -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut at_end = false;
        loop {
            let row = self.run(json!({"op":"read","name":name,"before":names}))?;
            if row.is_object() && (search || row["disabled"] != true) {
                return Ok(row);
            }
            if Instant::now() >= deadline || at_end {
                return Err("无法从千帆编辑页定位本次规格行的售价、库存和发货控件".into());
            }
            if search {
                at_end = self.run(json!({"op":"scroll"}))? != true;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
    }

    pub(super) fn fill(&mut self, skus: &[Value]) -> Result<(), String> {
        let names = sku_names(skus)?;
        self.replace_names(&names)?;
        self.run(json!({"op":"top"}))?;
        for (sku, name) in skus.iter().zip(&names) {
            let mut state = self.row(name, &names, true)?;
            if state["disabled"] == true {
                self.apply(json!({"op":"enable","name":name,"before":names}))?;
                state = self.row(name, &names, false)?;
            }
            if !matches_sku(&state, sku) {
                let values = state["values"]
                    .as_array()
                    .ok_or("规格控件未进入可填写状态")?;
                self.apply(
                    json!({"op":"write","name":name,"before":names,"values":values,"sku":sku}),
                )?;
            }
        }
        self.verify(skus)
    }

    pub(super) fn verify(&mut self, skus: &[Value]) -> Result<(), String> {
        self.verify_with(skus, |_, observed, sku| matches_sku(observed, sku))
    }

    pub(super) fn verify_saved(
        &mut self,
        skus: &[Value],
        delivery: &[String],
    ) -> Result<(), String> {
        self.verify_with(skus, |index, observed, sku| {
            observed["priceFen"]
                .as_str()
                .and_then(|value| value.parse::<u64>().ok())
                == sku["priceFen"].as_u64()
                && observed["stock"]
                    .as_str()
                    .and_then(|value| value.parse::<u64>().ok())
                    == sku["stock"].as_u64()
                && saved_delivery_matches(&observed["link"], &observed["note"], delivery.get(index))
        })
    }

    fn verify_with(
        &mut self,
        skus: &[Value],
        matches: impl Fn(usize, &Value, &Value) -> bool,
    ) -> Result<(), String> {
        let names = sku_names(skus)?;
        if self.names()?.0 != names {
            return Err("已填写的规格与原准备清单不符".into());
        }
        self.run(json!({"op":"top"}))?;
        for (index, (sku, name)) in skus.iter().zip(&names).enumerate() {
            let row = self.row(name, &names, true)?;
            if !matches(index, &row, sku) {
                return Err("千帆规格价格、库存或发货字段未按准备清单保留".into());
            }
        }
        Ok(())
    }

    fn apply(&mut self, request: Value) -> Result<(), String> {
        if self.run(request)? != true {
            return Err("千帆规格控件与已核对状态不符，停止填写".into());
        }
        Ok(())
    }
}

pub(super) fn saved_delivery_matches(link: &Value, note: &Value, proof: Option<&String>) -> bool {
    link.as_str()
        .zip(note.as_str())
        .zip(proof)
        .is_some_and(|((link, note), proof)| {
            crate::backend::draft_delivery_digest(link, note) == *proof
        })
}

fn sku_names(skus: &[Value]) -> Result<Vec<String>, String> {
    if skus.is_empty() {
        return Err("准备清单没有可填写的规格".into());
    }
    skus.iter()
        .map(|sku| {
            sku["name"]
                .as_str()
                .filter(|name| !name.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| "准备清单规格名称无效".into())
        })
        .collect()
}

fn matches_sku(observed: &Value, sku: &Value) -> bool {
    ["priceFen", "stock", "link", "note"]
        .iter()
        .all(|field| sku[*field].is_string() && observed[*field] == sku[*field])
}
