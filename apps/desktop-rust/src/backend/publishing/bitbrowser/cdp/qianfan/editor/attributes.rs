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
    fn run(&mut self, action: &str, pages: &str, saved: bool) -> Result<Value, String> {
        scoped(
            self.browser,
            self.page,
            self.session,
            self.shop,
            self.query,
            self.guard,
        )?;
        let context = json!({"origin":ORIGIN,"path":self.page.path,"search":format!("?{}",self.query),
            "shop":self.shop,"category":CATEGORY,"saved":saved});
        let request = json!({"op":action,"pages":pages});
        let script = format!(
            "{}({context},{request})",
            include_str!("attributes_form.js")
        );
        let result = self.browser.command(
            "Runtime.evaluate",
            json!({"expression":script,"returnByValue":true,
            "userGesture":false}),
            Some(self.session),
        )?;
        if !result["exceptionDetails"].is_null() {
            return Err("千帆商品属性控件无法核对".into());
        }
        (self.guard)()?;
        Ok(result["result"]["value"].clone())
    }
    pub(super) fn fill(&mut self, pages: &str) -> Result<(), String> {
        for command in ["manual", "returns", "pagesOpen"] {
            if self.run(command, pages, false)? != true {
                return Err("未能找到清单的页数、开售时间或售后选项".into());
            }
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.run("pagesChoose", pages, false)? != true {
            if Instant::now() >= deadline {
                return Err("千帆页数范围选项无法填写".into());
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        self.wait(pages, false)
    }
    pub(super) fn wait(&mut self, pages: &str, saved: bool) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let state = self.run("read", pages, saved)?;
            if state["pages"] == true
                && state["manual"] == true
                && (saved || state["returns"] == false)
            {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("千帆页数、手工上架或售后设置与准备清单不符".into());
            }
            std::thread::sleep(Duration::from_millis(120));
        }
    }
}
