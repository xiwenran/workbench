use super::{attach, scoped, show, specs, verify, Browser, EditorPage, CATEGORY, ORIGIN};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    process::Stdio,
    time::{Duration, Instant},
};
use tauri::Url;

type Proof = Vec<Vec<String>>;
const MAX_IMAGE: u64 = 50 * 1024 * 1024;
const BATCH_BYTES: u64 = 20 * 1024 * 1024;

pub(super) fn snapshot<F: Fn() -> Result<(), String>>(
    browser: &mut Browser,
    page: &EditorPage,
    session: &str,
    shop: &str,
    query: &str,
    skus: &[Value],
    guard: &F,
) -> Result<Proof, String> {
    Form {
        browser,
        page,
        session,
        shop,
        query,
        guard,
    }
    .snapshot(skus)
}

pub(in crate::backend::publishing::bitbrowser) fn upload(
    endpoint: &Url,
    page: &EditorPage,
    shop: &str,
    template: &str,
    text: [&str; 2],
    skus: &[Value],
    files: &Value,
    prior: Option<&Proof>,
    guard: &impl Fn() -> Result<(), String>,
    mut started: impl FnMut() -> Result<(), String>,
) -> Result<Proof, String> {
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * super::RESPONSE_LIMIT)?;
    let session = attach(&mut browser, &page.target, guard)?;
    let query = format!("similarSpuId={template}");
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
    let mut form = Form {
        browser: &mut browser,
        page,
        session: &session,
        shop,
        query: &query,
        guard,
    };
    let before = form.snapshot(skus)?;
    let groups = files
        .as_array()
        .filter(|groups| groups.len() == before.len())
        .ok_or("本次商品图片分组无法核对")?;
    if let Some(prior) = prior {
        if *prior != before {
            return Err("原千帆编辑页的图片已变化，请先回查原页".into());
        }
        for (urls, group) in before.iter().zip(groups) {
            let expected = group["files"]
                .as_array()
                .filter(|files| files.len() == urls.len())
                .ok_or("原千帆图片回执与清单不一致")?;
            for (url, file) in urls.iter().zip(expected) {
                verify_original(url, file, guard)?;
            }
        }
        return Ok(before);
    }
    if page.image_baseline.as_ref() != Some(&before) {
        return Err("原千帆图片与开启编辑页时不符，请先核对原页".into());
    }
    let selectors = selectors(skus)?;
    let mut batches = Vec::with_capacity(groups.len());
    for (selector, group) in selectors.iter().zip(groups) {
        if group["kind"] != selector["kind"] || group["name"] != selector["name"] {
            return Err("图片目标与原规格不一致".into());
        }
        batches.push(batch_files(group)?);
    }
    let mut completed = Vec::with_capacity(groups.len());
    for ((selector, previous), batches) in selectors.iter().zip(before).zip(batches) {
        form.clear(selector, previous)?;
        let mut preview = Vec::new();
        for batch in batches {
            form.upload_batch(selector, &mut preview, batch, &mut started)?;
        }
        completed.push(preview);
    }
    if form.snapshot(skus)? != completed {
        return Err("千帆图片分组或顺序在上传后变化".into());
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
    show(&mut browser, &page.target, guard)?;
    Ok(completed)
}

pub(super) fn selectors(skus: &[Value]) -> Result<Vec<Value>, String> {
    let mut result = vec![
        json!({"kind":"main","name":""}),
        json!({"kind":"detail","name":""}),
    ];
    for sku in skus {
        let name = sku["name"].as_str().ok_or("本次图片规格无法核对")?;
        result.push(json!({"kind":"sku","name":name}));
    }
    Ok(result)
}

fn batch_files(group: &Value) -> Result<Vec<&[Value]>, String> {
    let files = group["files"]
        .as_array()
        .filter(|files| !files.is_empty())
        .ok_or("有商品图片分组为空")?;
    if group["kind"] == "sku" && files.len() != 1 {
        return Err("每个规格需要唯一图片".into());
    }
    let mut batches = Vec::new();
    let mut start = 0;
    let mut total = 0;
    for (index, file) in files.iter().enumerate() {
        let size = file["bytes"]
            .as_u64()
            .filter(|size| (1..=MAX_IMAGE).contains(size))
            .ok_or("商品图片大小无效或超过 50 MiB")?;
        if file["path"].as_str().is_none_or(str::is_empty)
            || file["sha256"]
                .as_str()
                .is_none_or(|value| value.len() != 64)
        {
            return Err("商品图片传输副本无效".into());
        }
        if index > start && (index - start >= 50 || total + size > BATCH_BYTES) {
            batches.push(&files[start..index]);
            start = index;
            total = 0;
        }
        total += size;
    }
    batches.push(&files[start..]);
    Ok(batches)
}

struct Form<'a, F> {
    browser: &'a mut Browser,
    page: &'a EditorPage,
    session: &'a str,
    shop: &'a str,
    query: &'a str,
    guard: &'a F,
}
impl<F: Fn() -> Result<(), String>> Form<'_, F> {
    fn check(&mut self) -> Result<(), String> {
        scoped(
            self.browser,
            self.page,
            self.session,
            self.shop,
            self.query,
            self.guard,
        )
    }
    fn evaluate(
        &mut self,
        selector: &Value,
        request: Value,
        by_value: bool,
    ) -> Result<Value, String> {
        self.check()?;
        let mut params = selector.clone();
        params
            .as_object_mut()
            .ok_or("千帆图片分组无效")?
            .extend(request.as_object().ok_or("千帆图片操作无效")?.clone());
        let scope = json!({"origin":ORIGIN,"path":self.page.path,"search":format!("?{}",self.query),
            "shop":self.shop,"category":CATEGORY});
        let expression = format!("{}({scope},{params})", include_str!("images_form.js"));
        let reply = self.browser.command(
            "Runtime.evaluate",
            json!({"expression":expression,
            "returnByValue":by_value,"userGesture":false}),
            Some(self.session),
        )?;
        if !reply["exceptionDetails"].is_null() {
            return Err("千帆图片表单控件无法核对".into());
        }
        (self.guard)()?;
        Ok(reply["result"].clone())
    }
    fn read(&mut self, selector: &Value) -> Result<Vec<String>, String> {
        let result = self.evaluate(selector, json!({"op":"read"}), true)?;
        result["value"]
            .as_array()
            .ok_or("千帆图片预览位置无法唯一核对")?
            .iter()
            .map(|value| {
                original_url(value.as_str().ok_or("千帆图片预览地址无效")?)
                    .map(|url| url.to_string())
            })
            .collect()
    }
    fn snapshot(&mut self, skus: &[Value]) -> Result<Proof, String> {
        selectors(skus)?
            .iter()
            .map(|selector| self.read(selector))
            .collect()
    }
    fn click(
        &mut self,
        target: &Value,
        action: &str,
        before: &[String],
        count: usize,
    ) -> Result<(), String> {
        let result = self.evaluate(
            target,
            json!({"op":action,"before":before,"count":count}),
            true,
        )?;
        if result["value"] != true {
            return Err("千帆图片控件与本次准备清单不符".into());
        }
        Ok(())
    }
    fn wait<T>(
        &mut self,
        limit: u64,
        mut attempt: impl FnMut(&mut Self) -> Result<Option<T>, String>,
    ) -> Result<T, String> {
        let end = Instant::now() + Duration::from_secs(limit);
        loop {
            if let Some(value) = attempt(self)? {
                return Ok(value);
            }
            if Instant::now() >= end {
                return Err("千帆图片回执未在时限内完成，请核对原页".into());
            }
            std::thread::sleep(Duration::from_millis(180));
        }
    }
    fn clear(&mut self, selector: &Value, mut before: Vec<String>) -> Result<(), String> {
        while !before.is_empty() {
            let point = self.evaluate(selector, json!({"op":"point","before":before}), true)?;
            let x = point["value"]["x"]
                .as_f64()
                .ok_or("无法定位本次要替换的模板图片")?;
            let y = point["value"]["y"]
                .as_f64()
                .ok_or("无法定位本次要替换的模板图片")?;
            self.check()?;
            self.browser.command(
                "Input.dispatchMouseEvent",
                json!({"type":"mouseMoved","x":x,"y":y}),
                Some(self.session),
            )?;
            self.click(selector, "remove", &before, 0)?;
            before.pop();
            self.wait(5, |form| Ok((form.read(selector)? == before).then_some(())))?;
        }
        Ok(())
    }
    fn upload_batch(
        &mut self,
        selector: &Value,
        preview: &mut Vec<String>,
        batch: &[Value],
        started: &mut impl FnMut() -> Result<(), String>,
    ) -> Result<(), String> {
        let count = batch.len();
        self.click(selector, "open", preview, count)?;
        self.wait(8, |form| {
            let result =
                form.evaluate(selector, json!({"op":"spaceReady","before":preview}), true)?;
            Ok((result["value"] == true).then_some(()))
        })?;
        self.click(selector, "local", preview, count)?;
        let object = self.wait(8, |form| {
            let result = form.evaluate(
                selector,
                json!({"op":"input","before":preview,"count":count}),
                false,
            )?;
            Ok(result["objectId"].as_str().map(str::to_owned))
        })?;
        self.check()?;
        started()?;
        self.check()?;
        let files = batch
            .iter()
            .map(|file| file["path"].as_str().ok_or("本次图片副本路径无效"))
            .collect::<Result<Vec<_>, _>>()?;
        let sent = self.browser.command(
            "DOM.setFileInputFiles",
            json!({"objectId":object,"files":files}),
            Some(self.session),
        );
        let _ = self.browser.command(
            "Runtime.releaseObject",
            json!({"objectId":object}),
            Some(self.session),
        );
        sent?;
        self.wait(90, |form| {
            let result = form.evaluate(selector, json!({"op":"status","before":preview}), true)?;
            if result["value"]["failure"] == true {
                return Err("千帆上报图片上传失败，已保留原页面".into());
            }
            Ok((result["value"]["success"] == count).then_some(()))
        })?;
        self.click(selector, "confirm", preview, count)?;
        let after = self.wait(20, |form| {
            let actual = form.read(selector)?;
            if !actual.starts_with(preview) {
                return Err("千帆图片顺序与原分组不符".into());
            }
            Ok((actual.len() == preview.len() + count).then_some(actual))
        })?;
        for (url, file) in after[preview.len()..].iter().zip(batch) {
            verify_original(url, file, self.guard)?;
        }
        *preview = after;
        Ok(())
    }
}

pub(super) fn original_url(raw: &str) -> Result<Url, String> {
    let mut url = Url::parse(raw).map_err(|_| "千帆图片原地址无效")?;
    let host = url.host_str().unwrap_or_default();
    if url.scheme() != "https"
        || !(host.ends_with(".xhscdn.com") || host.ends_with(".xiaohongshu.com"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !url.path().strip_prefix("/arkgoods/").is_some_and(|path| {
            !path.is_empty()
                && path.split('/').all(|part| {
                    !part.is_empty()
                        && part != "."
                        && part != ".."
                        && part.bytes().all(|ch| {
                            ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_' | b'.')
                        })
                })
        })
    {
        return Err("千帆图片原地址未通过正式平台范围核对".into());
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn verify_original(
    raw: &str,
    file: &Value,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let url = original_url(raw)?;
    let size = file["bytes"].as_u64().ok_or("图片清单大小无效")?;
    guard()?;
    let mut command = crate::backend::publishing::system_command("GET", "30")?;
    let mut process = command
        .args([
            "--fail",
            "--max-filesize",
            &size.to_string(),
            "--write-out",
            "%{stderr}%{http_code}",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "无法核对平台图片原字节")?;
    let read = (|| {
        let address = serde_json::to_string(url.as_str()).map_err(|_| "平台图片地址无法读取")?;
        process
            .stdin
            .take()
            .ok_or("平台图片连接无法准备")?
            .write_all(format!("url = {address}\n").as_bytes())
            .map_err(|_| "平台图片连接未就绪")?;
        let mut bytes = process
            .stdout
            .take()
            .ok_or("平台图片无法读取")?
            .take(size + 1);
        let mut digest = Sha256::new();
        let copied =
            std::io::copy(&mut bytes, &mut digest).map_err(|_| "平台图片原字节读取失败")?;
        if copied != size || file["sha256"] != format!("{:x}", digest.finalize()) {
            return Err("平台图片原字节与清单不一致，请回查原页".to_owned());
        }
        Ok(())
    })();
    if read.is_err() {
        let _ = process.kill();
    }
    let result = process
        .wait_with_output()
        .map_err(|_| "平台图片回读未取得结果")?;
    read?;
    if !result.status.success() || result.stderr != b"200" {
        return Err("平台图片原地址回读未完成".into());
    }
    guard()
}

#[cfg(test)]
#[test]
fn qianfan_images_only_use_official_original_bytes() {
    assert_eq!(
        original_url("https://media.xhscdn.com/arkgoods/test.png?auth=short#part")
            .unwrap()
            .as_str(),
        "https://media.xhscdn.com/arkgoods/test.png"
    );
    for url in [
        "https://media.xhscdn.com.example.test/arkgoods/test.png",
        "https://media.xhscdn.com/arkgoods/test.png!thumb",
        "https://media.xhscdn.com/arkgoods/%2e%2e/test.png",
    ] {
        assert!(original_url(url).is_err());
    }
}
