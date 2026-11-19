use super::super::{
    check, decode_product_response, field, marketing_id, Browser, Events, Page, ORIGIN,
    RESPONSE_LIMIT,
};
use super::{prices, verify_marker, Editor, Form, Plan};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::Url;

const SUBMIT: &str = "/long_task/task/submit";
const DETAIL: &str = "/long_task/task/detail";

pub(in crate::backend::publishing::bitbrowser) fn submit(
    endpoint: &Url,
    plan: &Value,
    editor: &Editor,
    guard: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
    record_task: impl FnOnce(&str) -> Result<(), String>,
) -> Result<String, String> {
    let scope = Plan::new(plan)?;
    let (mut browser, session) = attach(endpoint, &scope, editor, guard)?;
    let token = uuid::Uuid::new_v4().to_string();
    let joins = scope
        .changes
        .iter()
        .filter(|change| change["operation"] == "join")
        .count();
    let reprices = scope.changes.len() - joins;
    let context = json!({"origin":ORIGIN,"path":scope.path,"shop":scope.shop,"marker":editor.marker,
        "create":scope.activity.is_none(),"token":token,"joins":joins,"reprices":reprices});
    {
        let mut form = Form {
            browser: &mut browser,
            page: &editor.page,
            session: &session,
            scope: &scope,
            guard,
        };
        if evaluate(&mut form, &context, "arm", None)? != true {
            return Err("千帆活动页已有提示或已变化".into());
        }
        form.verify()?;
        if evaluate(&mut form, &context, "check", None)? != true {
            return Err("无法确定原活动页的提交按钮".into());
        }
        (form.guard)()?;
        mark()?;
        if evaluate(&mut form, &context, "start", None)? != true {
            return Err("本次活动提交状态待查".into());
        }
        let mut state = wait_dialog(&mut form, &context)?;
        if state == "discount" {
            if evaluate(&mut form, &context, "discount", None)? != true {
                return Err("原低折扣提示已变化".into());
            }
            state = wait_dialog(&mut form, &context)?;
        }
        if state["joins"] != joins || state["deletes"] != 0 || state["reprices"] != reprices {
            return Err("千帆确认框里的新增、改价或移除数与计划不符".into());
        }
    }
    let mut trace = Trace::new();
    let mut early = Vec::new();
    let mut overflow = false;
    check(&mut browser, &session, &editor.page, scope.shop, guard)?;
    let reply = browser.command_observing(
        "Runtime.evaluate",
        json!({"expression":script(&context,"confirm"),"returnByValue":true,"userGesture":true}),
        Some(&session),
        &mut |event| {
            if event["sessionId"] == session
                && event["method"]
                    .as_str()
                    .is_some_and(|method| method.starts_with("Network."))
            {
                if early.len() < 128 {
                    early.push(event.clone());
                } else {
                    overflow = true;
                }
            }
        },
    )?;
    if !reply["exceptionDetails"].is_null() || overflow {
        return Err("千帆活动确认结果待查".into());
    }
    trace.clicked_at = reply["result"]["value"]
        .as_u64()
        .ok_or("千帆活动确认结果待查")?;
    for event in &early {
        trace.observe(&session, event);
    }
    let deadline = Instant::now() + Duration::from_secs(25);
    let id = loop {
        guard()?;
        if let Some(id) = trace.submitted.ready(&editor.page)? {
            break id.to_owned();
        }
        let event = browser
            .read_message(deadline)
            .map_err(|_| "千帆活动任务编号待查")?;
        trace.observe(&session, &event);
    };
    let reply = browser.command_observing(
        "Network.getResponseBody",
        json!({"requestId":id}),
        Some(&session),
        &mut |event| trace.observe(&session, event),
    )?;
    if trace.submitted.ready(&editor.page)? != Some(id.as_str()) {
        return Err("原提交任务回执已变化".into());
    }
    let response = decode_product_response(&reply)?;
    let task = response["data"]["task_id"]
        .as_str()
        .filter(|task| response["success"] == true && valid_task(task))
        .ok_or("千帆未确认本次活动的任务编号")?;
    guard()?;
    record_task(task)?;
    wait_task(
        &mut browser,
        &session,
        &editor.page,
        task,
        scope.activity,
        &mut trace,
        Duration::from_secs(120),
        guard,
    )
}

pub(in crate::backend::publishing::bitbrowser) fn recover_task(
    endpoint: &Url,
    plan: &Value,
    editor: &Editor,
    task: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    if !valid_task(task) {
        return Err("原特价任务编号无效".into());
    }
    let scope = Plan::new(plan)?;
    let (mut browser, session) = attach(endpoint, &scope, editor, guard)?;
    wait_task(
        &mut browser,
        &session,
        &editor.page,
        task,
        scope.activity,
        &mut Trace::new(),
        Duration::from_secs(18),
        guard,
    )
}

fn attach(
    endpoint: &Url,
    scope: &Plan<'_>,
    editor: &Editor,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(Browser, String), String> {
    if editor.page.path != scope.path {
        return Err("原活动编辑页路径已变化".into());
    }
    guard()?;
    let mut browser = Browser::connect_bounded(endpoint, 2 * RESPONSE_LIMIT)?;
    let reply = browser.command(
        "Target.attachToTarget",
        json!({"targetId":editor.target,"flatten":true}),
        None,
    )?;
    let session = field(&reply, "sessionId")?.to_owned();
    verify_marker(&mut browser, editor, &session, scope.shop, false, guard)?;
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
    guard()?;
    Ok((browser, session))
}

fn script(context: &Value, op: &str) -> String {
    let request = json!({"op":op});
    format!("{}({context},{request})", include_str!("submit.js"))
}
fn evaluate<F: Fn() -> Result<(), String>>(
    form: &mut Form<'_, F>,
    context: &Value,
    op: &str,
    gesture: Option<bool>,
) -> Result<Value, String> {
    check(
        form.browser,
        form.session,
        form.page,
        form.scope.shop,
        form.guard,
    )?;
    let reply = form.browser.command(
        "Runtime.evaluate",
        json!({"expression":script(context,op),"returnByValue":true,
        "userGesture":gesture.unwrap_or(false)}),
        Some(form.session),
    )?;
    (form.guard)()?;
    if !reply["exceptionDetails"].is_null() {
        return Err("千帆活动确认控件无法核对".into());
    }
    Ok(reply["result"]["value"].clone())
}

fn wait_dialog<F: Fn() -> Result<(), String>>(
    form: &mut Form<'_, F>,
    context: &Value,
) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let value = evaluate(form, context, "status", None)?;
        if value.is_object() || value == "discount" {
            return Ok(value);
        }
        if value == false || Instant::now() >= deadline {
            return Err("原页未显示可核对的千帆确认框".into());
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

struct Trace {
    clicked_at: u64,
    submitted: Events<'static>,
    detail: Events<'static>,
}
impl Trace {
    fn new() -> Self {
        Self {
            clicked_at: 0,
            submitted: Events::new(SUBMIT, None),
            detail: Events::new(DETAIL, None),
        }
    }
    fn observe(&mut self, session: &str, event: &Value) {
        let request = event["method"] == "Network.requestWillBeSent";
        let params = &event["params"];
        if !request
            || (params["request"]["method"] == "POST"
                && params["wallTime"]
                    .as_f64()
                    .is_some_and(|time| time * 1000.0 >= self.clicked_at as f64))
        {
            self.submitted.observe(session, event);
        }
        self.detail.observe(session, event);
    }
    fn completed_poll(&mut self, page: &Page) -> Result<Option<String>, String> {
        if self.detail.overflow {
            return Err("特价任务响应范围不明，请核对原活动".into());
        }
        let next = self
            .detail
            .requests
            .iter()
            .find(|(_, request)| {
                request.frame == page.frame
                    && request.loader == page.loader
                    && request.received
                    && request.finished
            })
            .map(|(id, _)| id.clone());
        if let Some(id) = &next {
            self.detail.requests.remove(id);
        }
        self.detail
            .requests
            .retain(|_, request| !request.finished || request.received);
        Ok(next)
    }
}

fn wait_task(
    browser: &mut Browser,
    session: &str,
    page: &Page,
    id: &str,
    activity: Option<&str>,
    trace: &mut Trace,
    timeout: Duration,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    let deadline = Instant::now() + timeout;
    loop {
        guard()?;
        if let Some(request) = trace.completed_poll(page)? {
            let response = browser.command_observing(
                "Network.getResponseBody",
                json!({"requestId":request}),
                Some(session),
                &mut |event| trace.observe(session, event),
            )?;
            let payload = decode_product_response(&response)?;
            if let Some(actual) = completed_activity(&payload, id, activity)? {
                return Ok(actual);
            }
        } else {
            let event = browser
                .read_message(deadline)
                .map_err(|_| "千帆活动任务结果待回查")?;
            trace.observe(session, &event);
        }
        if Instant::now() >= deadline {
            return Err("千帆活动任务结果待回查".into());
        }
    }
}

fn valid_task(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}

fn completed_activity(
    payload: &Value,
    expected: &str,
    original: Option<&str>,
) -> Result<Option<String>, String> {
    let task = &payload["data"]["task"];
    if task["id"] != expected {
        return Ok(None);
    }
    let result = &task["result"];
    if payload["success"] != true || result["success"] == false {
        return Err("千帆特价任务返回未成功".into());
    }
    if task["status"] != 3 {
        return Ok(None);
    }
    let failed = result["msg"].as_str().is_some_and(|text| {
        text.split("失败").skip(1).any(|tail| {
            let count: String = tail
                .trim_start()
                .chars()
                .take_while(char::is_ascii_digit)
                .collect();
            !count.is_empty() && count.parse::<u64>().is_ok_and(|number| number > 0)
        })
    });
    if result["success"] != true || !matches!(result["code"].as_i64(), None | Some(200)) || failed {
        return Err("千帆未确认全部目标规格完成".into());
    }
    let reference = &result["extra_json"];
    let data = if let Some(text) = reference.as_str() {
        serde_json::from_str::<Value>(text).ok()
    } else {
        Some(reference.clone())
    };
    let id = data
        .as_ref()
        .and_then(|value| value["groupId"].as_str())
        .filter(|id| marketing_id(id) && original.is_none_or(|original| original == *id))
        .ok_or("任务回执的特价活动编号不符")?;
    Ok(Some(id.into()))
}

pub(in crate::backend::publishing::bitbrowser) fn verify_snapshot(
    plan: &Value,
    snapshot: &Value,
    activity: &str,
) -> Result<(), String> {
    let expected = Plan::new(plan)?;
    let actual = &snapshot["activity"];
    if snapshot["productId"] != expected.product
        || snapshot["sellerId"] != expected.seller
        || snapshot["shopName"] != expected.shop
        || actual["activityId"] != activity
        || ["name", "startAt", "endAt", "autoRenew"]
            .iter()
            .any(|key| actual[*key] != expected.terms[*key])
        || prices(
            snapshot["members"]
                .as_array()
                .ok_or("原活动成员回读不完整")?,
        )? != expected.expected
    {
        return Err("活动编号、时间、成员或价格与确认过的特价计划不符".into());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn qianfan_promotion_task_requires_exact_completed_activity() {
    let id = "a".repeat(24);
    let mut reply = json!({"success":true,"data":{"task":{"id":"task","status":3,"result":{
        "success":true,"code":200,"msg":"失败0个","extra_json":{"groupId":id}}}}});
    assert_eq!(
        completed_activity(&reply, "task", None).unwrap().as_deref(),
        Some(id.as_str())
    );
    assert!(completed_activity(&reply, "other", None).unwrap().is_none());
    assert!(completed_activity(&reply, "task", Some("wrong")).is_err());
    reply["data"]["task"]["result"]["msg"] = json!("失败1个");
    assert!(completed_activity(&reply, "task", None).is_err());
}
