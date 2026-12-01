use super::{
    field, fields, Browser, Declaration, ImageIdentity, Page, PreparedPage, BODY, PICTURES, TITLE,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::Url;

const CREATE_NOTE: &str = "https://edith.xiaohongshu.com/web_api/sns/v2/note";
const OLD_BUTTON: &str = r#"(() => {
  const buttons=Array.from(document.querySelectorAll('.publish-page-publish-btn button.bg-red'))
    .filter(e=>e.textContent.trim()==='发布');
  return buttons.length===1?buttons[0]:null;
})()"#;

pub(in crate::backend::publishing) enum SubmitOutcome {
    Accepted(String),
    Unknown,
    NotAttempted(String),
}

pub(in crate::backend::publishing::bitbrowser) struct Original<'a> {
    pub(in crate::backend::publishing::bitbrowser) page: &'a PreparedPage,
    pub(in crate::backend::publishing::bitbrowser) account: &'a str,
    pub(in crate::backend::publishing::bitbrowser) title: &'a str,
    pub(in crate::backend::publishing::bitbrowser) body: &'a str,
    pub(in crate::backend::publishing::bitbrowser) images: &'a [ImageIdentity],
    pub(in crate::backend::publishing::bitbrowser) declaration: Declaration,
}

pub(in crate::backend::publishing::bitbrowser) fn submit_picture(
    endpoint: &Url,
    original: &Original<'_>,
    guard: &impl Fn() -> Result<(), String>,
) -> SubmitOutcome {
    let mut pressed = false;
    match run(endpoint, original, guard, &mut pressed) {
        Ok(id) => SubmitOutcome::Accepted(id),
        Err(reason) if !pressed => SubmitOutcome::NotAttempted(reason),
        Err(_) => SubmitOutcome::Unknown,
    }
}

fn run(
    endpoint: &Url,
    original: &Original<'_>,
    guard: &impl Fn() -> Result<(), String>,
    pressed: &mut bool,
) -> Result<String, String> {
    guard()?;
    let mut browser = Browser::connect(endpoint)?;
    let target = original.page.target.as_str();
    let read = browser.command("Target.getTargetInfo", json!({"targetId":target}), None)?;
    if read["targetInfo"]["targetId"] != target || read["targetInfo"]["type"] != "page" {
        return Err("原比特发布页已变化".into());
    }
    let attached = browser.command(
        "Target.attachToTarget",
        json!({"targetId":target,"flatten":true}),
        None,
    )?;
    let session = field(&attached, "sessionId")?;
    let mut page = Page {
        browser,
        session,
        frame: &original.page.frame,
        loader: &original.page.loader,
        account: original.account,
        guard,
    };
    page.check()?;
    let topics = fields::topic_names(original.body)?;
    page.verify_text(TITLE, original.title)?;
    if page.verify_content_settings(original.body, &topics, original.declaration)?
        != original.page.fields
    {
        return Err("原比特发布页的话题、字数或声明已变化".into());
    }
    if page.count()? != original.images.len() {
        return Err("原比特发布页的图片数量已变化".into());
    }
    let snapshot = editor_snapshot();
    let expected = page.eval(&snapshot, false)?;
    validate_snapshot(&expected, original)?;
    for (index, expected) in original.images.iter().enumerate() {
        page.verify_image(index, expected)?;
    }

    page.command(
        "Network.enable",
        json!({"maxResourceBufferSize":1024*1024,
        "maxTotalBufferSize":2*1024*1024,"maxPostDataSize":1024*1024}),
    )?;
    let point = button_point(&mut page)?;
    page.command(
        "Input.dispatchMouseEvent",
        json!({"type":"mouseMoved","x":point.0,"y":point.1}),
    )?;
    if button_point(&mut page)? != point {
        return Err("原发布按钮已移动或被遮挡".into());
    }
    if page.eval(&snapshot, false)? != expected {
        return Err("原比特发布页在点击前已变化".into());
    }
    (page.guard)()?;
    let mut report = Observed::default();
    let mut capture = |event: &Value| report.record(event, session, original);
    *pressed = true;
    page.browser.command_observing(
        "Input.dispatchMouseEvent",
        json!({"type":"mousePressed","button":"left","clickCount":1,"x":point.0,"y":point.1}),
        Some(session),
        &mut capture,
    )?;
    (page.guard)()?;
    let current = page.browser.command_observing(
        "Runtime.evaluate",
        json!({"expression":snapshot,"returnByValue":true}),
        Some(session),
        &mut capture,
    )?;
    if !current["exceptionDetails"].is_null() || current["result"]["value"] != expected {
        return Err("原比特发布页在按下按钮后已变化".into());
    }
    page.browser.command_observing(
        "Input.dispatchMouseEvent",
        json!({"type":"mouseReleased","button":"left","clickCount":1,"x":point.0,"y":point.1}),
        Some(session),
        &mut capture,
    )?;
    let deadline = Instant::now() + Duration::from_secs(30);
    while !report.finished && !report.uncertain {
        let event = page.browser.read_message(deadline)?;
        report.record(&event, session, original);
    }
    let id = report
        .request
        .clone()
        .filter(|_| report.finished && report.success && !report.uncertain)
        .ok_or("未取得可核对的本次创建请求")?;
    let body = page.browser.command_observing(
        "Network.getResponseBody",
        json!({"requestId":id}),
        Some(session),
        &mut |event| report.record(event, session, original),
    )?;
    if report.uncertain {
        return Err("本次发布出现多个相关请求，待核对原页面".into());
    }
    receipt(&body).ok_or_else(|| "本次发布响应没有唯一有效的作品编号".into())
}

fn editor_snapshot() -> String {
    let body = fields::CONTENT.replace("__EDITOR__", BODY);
    let topics = fields::TOPICS.replace("__EDITOR__", BODY);
    let account = super::ACCOUNT;
    format!(
        r#"(() => {{
      if(location.origin!=='https://creator.xiaohongshu.com'||location.pathname!=='/publish/publish')return null;
      const one=selector=>{{const nodes=document.querySelectorAll(selector);if(nodes.length!==1)throw Error('控件不唯一');return nodes[0];}};
      const toggle=label=>{{const rows=Array.from(document.querySelectorAll('.custom-switch-card')).filter(e=>e.querySelector('.custom-switch-text-content')?.textContent.trim()===label);
        if(rows.length!==1)throw Error('开关不唯一');
        const inputs=rows[0].querySelectorAll('input[type="checkbox"]');if(inputs.length!==1)throw Error('开关无法核对');return inputs[0].checked;}};
      return {{account:({account}),title:({TITLE})?.value,body:({body}),topics:({topics}),
        images:({PICTURES}).map(e=>{{const img=e.querySelector('img');return img?[img.currentSrc||img.src,img.naturalWidth,img.naturalHeight]:null;}}),
        declaration:one('.publish-page-content-setting-content .d-select-content').innerText.trim(),
        visibility:one('.permission-card-wrapper .d-select-content').innerText.trim(),
        scheduled:toggle('定时发布'),original:toggle('原创声明')}};
    }})()"#
    )
}

fn validate_snapshot(state: &Value, original: &Original<'_>) -> Result<(), String> {
    let fields = &original.page.fields;
    if state["account"]["state"] != "identified"
        || state["account"]["id"] != original.account
        || state["title"] != original.title
        || state["body"]
            .as_str()
            .map(|value| value.replace("\r\n", "\n"))
            != Some(original.body.replace("\r\n", "\n"))
        || state["topics"] != fields["topics"]
        || state["images"].as_array().is_none_or(|images| {
            images.len() != original.images.len() || images.iter().any(Value::is_null)
        })
        || ["declaration", "visibility", "scheduled", "original"]
            .iter()
            .any(|key| state[*key] != fields["settings"][*key])
    {
        return Err("比特原发布页的最终内容与已确认的预览不一致".into());
    }
    Ok(())
}

fn button_point<G: Fn() -> Result<(), String>>(
    page: &mut Page<'_, G>,
) -> Result<(f64, f64), String> {
    page.check()?;
    let shadow = page.eval("Boolean(document.querySelector('xhs-publish-btn'))", false)? == true;
    let point = if shadow {
        let tree = page.command("Accessibility.getFullAXTree", json!({}))?;
        let nodes = tree["nodes"].as_array().ok_or("无法核对原页面的发布按钮")?;
        let mut matches = nodes.iter().filter(|node| {
            node["ignored"] == false
                && node["role"]["value"] == "button"
                && node["name"]["value"] == "发布"
        });
        let id = matches
            .next()
            .and_then(|node| node["backendDOMNodeId"].as_u64())
            .ok_or("发布按钮不可用")?;
        if matches.next().is_some() {
            return Err("原页面的发布按钮不唯一".into());
        }
        let resolved = page.command("DOM.resolveNode", json!({"backendNodeId":id}))?;
        let object = resolved["object"]["objectId"]
            .as_str()
            .ok_or("无法核对原页面的发布控件")?;
        let point = page.command("Runtime.callFunctionOn", json!({"objectId":object,"returnByValue":true,
            "functionDeclaration":r#"function(){
              const root=this.getRootNode(),host=root.host;
              if(location.origin!=='https://creator.xiaohongshu.com'||location.pathname!=='/publish/publish'
                ||this.tagName!=='BUTTON'||this.textContent.trim()!=='发布'||this.disabled||this.getAttribute('aria-disabled')==='true'
                ||host?.tagName!=='XHS-PUBLISH-BTN'||host.getAttribute('is-publish')==='false'
                ||host.getAttribute('submit-disabled')==='true'||host.getAttribute('submit-loading')==='true')return null;
              for(let n=this;n;n=n.parentElement||n.getRootNode().host){const s=getComputedStyle(n);if(s.display==='none'||s.visibility!=='visible'||Number(s.opacity)<0.1)return null;}
              const r=this.getBoundingClientRect();
              if(r.width<=0||r.height<=0)return null;
              const x=r.x+r.width/2,y=r.y+r.height/2,hit=root.elementFromPoint(x,y);
              return document.elementFromPoint(x,y)===host&&(hit===this||this.contains(hit))?{x,y}:null;
            }"#}));
        let cleanup = page.command("Runtime.releaseObject", json!({"objectId":object}));
        let point = point?;
        cleanup?;
        if !point["exceptionDetails"].is_null() {
            return Err("无法核对原页面的发布按钮".into());
        }
        point["result"]["value"].clone()
    } else {
        page.eval(&format!(r#"(() => {{
          const e=({OLD_BUTTON});
          if(!e||e.disabled||e.getAttribute('aria-disabled')==='true')return null;
          const r=e.getBoundingClientRect(), s=getComputedStyle(e),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
          return r.width>0&&r.height>0&&s.visibility==='visible'&&Number(s.opacity)>=0.1&&(hit===e||e.contains(hit))?{{x,y}}:null;
        }})()"#), false)?
    };
    let x = point["x"]
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or("发布按钮不可见或被遮挡")?;
    let y = point["y"]
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or("发布按钮不可见或被遮挡")?;
    Ok((x, y))
}

#[derive(Default)]
struct Observed {
    request: Option<String>,
    success: bool,
    finished: bool,
    uncertain: bool,
}

impl Observed {
    fn record(&mut self, event: &Value, session: &str, original: &Original<'_>) {
        if event["sessionId"] != session || self.uncertain {
            return;
        }
        let params = &event["params"];
        if event["method"] == "Network.requestWillBeSent" && params["request"]["url"] == CREATE_NOTE
        {
            let found = params["requestId"].as_str();
            if self.request.is_some()
                || found.is_none_or(|id| id.is_empty() || id.len() > 160)
                || params["frameId"] != original.page.frame
                || params["loaderId"] != original.page.loader
                || !matches_original(&params["request"], original.title, original.body)
                || !params["redirectResponse"].is_null()
            {
                self.uncertain = true;
            } else {
                self.request = found.map(str::to_owned);
            }
            return;
        }
        if self
            .request
            .as_deref()
            .is_none_or(|id| params["requestId"] != id)
        {
            return;
        }
        match event["method"].as_str() {
            Some("Network.responseReceived") => {
                self.success =
                    params["response"]["status"] == 200 && params["response"]["url"] == CREATE_NOTE;
                self.uncertain = !self.success;
            }
            Some("Network.loadingFinished") => self.finished = true,
            Some("Network.loadingFailed") => self.uncertain = true,
            _ => (),
        }
    }
}

fn matches_original(request: &Value, title: &str, body: &str) -> bool {
    if request["url"] != CREATE_NOTE || request["method"] != "POST" {
        return false;
    }
    let Some(payload) = request["postData"]
        .as_str()
        .filter(|body| body.len() <= 512 * 1024)
    else {
        return false;
    };
    let Ok(post) = serde_json::from_str::<Value>(payload) else {
        return false;
    };
    let common = &post["common"];
    common["note_id"] == ""
        && common["title"] == title
        && common["desc"]
            .as_str()
            .is_some_and(|value| text_matches(body, value))
}

fn text_matches(body: &str, actual: &str) -> bool {
    if actual.len() > 20_000 {
        return false;
    }
    let normalize = |value: &str| value.replace("\r\n", "\n").replace('\u{a0}', " ");
    let expected = normalize(body);
    let received = normalize(actual);
    let mut characters = expected.chars().peekable();
    let mut paragraphs = String::new();
    while let Some(ch) = characters.next() {
        paragraphs.push(ch);
        if ch == '\n' && characters.peek() == Some(&'\n') {
            paragraphs.push('\t');
        }
    }
    if received == expected || received == paragraphs {
        return true;
    }

    let Ok(tags) = fields::topic_names(body) else {
        return false;
    };
    if tags.is_empty() || received.matches("[话题]#").count() != tags.len() {
        return false;
    }
    // Strip only the known native annotations attached to the expected topics.
    let mut rest = received.as_str();
    let mut plain = String::new();
    for tag in tags {
        let marker = format!("#{tag}[话题]#");
        let Some((before, after)) = rest.split_once(&marker) else {
            return false;
        };
        if before.contains("[话题]#") {
            return false;
        }
        plain.push_str(before);
        plain.push('#');
        plain.push_str(tag);
        rest = after;
    }
    plain.push_str(rest);
    plain == expected || plain == paragraphs
}

fn receipt(response: &Value) -> Option<String> {
    let raw = response["body"]
        .as_str()
        .filter(|value| value.len() <= 640 * 1024)?;
    let body: Value = if response["base64Encoded"].as_bool()? {
        let decoded = STANDARD.decode(raw).ok()?;
        if STANDARD.encode(&decoded) != raw {
            return None;
        }
        serde_json::from_slice(&decoded).ok()?
    } else {
        serde_json::from_str(raw).ok()?
    };
    if body.get("success").is_some_and(|value| value != true)
        || body.get("code").is_some_and(|value| value != 0)
        || (body["success"] != true && body["code"] != 0)
    {
        return None;
    }
    let data = body["data"].as_object()?;
    let mut variants = ["id", "noteId", "note_id"]
        .iter()
        .filter_map(|key| data.get(*key));
    let first = variants
        .next()?
        .as_str()
        .filter(|id| super::super::valid_uid(id))?;
    if variants.any(|value| value != first) {
        return None;
    }
    Some(first.into())
}

#[cfg(test)]
#[test]
fn bitbrowser_submit_requires_the_exact_create_response() {
    let accepted = "0123456789abcdef01234567";
    let requested = json!({"url":CREATE_NOTE,"method":"POST","postData":json!({"common":
        {"note_id":"","title":"原标题","desc":"原内容 #话题[话题]#"}}).to_string()});
    assert!(matches_original(&requested, "原标题", "原内容 #话题"));
    assert!(!matches_original(&requested, "另一个标题", "原内容 #话题"));
    assert!(receipt(&json!({"base64Encoded":false,"body":json!({"success":true,"data":{"noteId":accepted}}).to_string()})).is_some());
    assert!(receipt(&json!({"base64Encoded":false,"body":json!({"success":true,"data":{"noteId":accepted,"id":"different"}}).to_string()})).is_none());
}

#[cfg(test)]
#[test]
fn bitbrowser_submit_rejects_changed_editor_and_unrelated_requests() {
    let account = "0123456789abcdef01234567";
    let editor = json!({"account":{"state":"identified","id":account},"title":"原标题",
        "body":"原内容","topics":[],"images":[["blob:https://creator.xiaohongshu.com/picture",1,1]],
        "declaration":"添加内容类型声明","visibility":"公开可见","scheduled":false,"original":false});
    let page = PreparedPage {
        target: "target".into(),
        frame: "frame".into(),
        loader: "loader".into(),
        fields: json!({"topics":[],"settings":{"declaration":editor["declaration"],
            "visibility":editor["visibility"],"scheduled":false,"original":false}}),
    };
    let original = Original {
        page: &page,
        account,
        title: "原标题",
        body: "原内容",
        images: &[ImageIdentity {
            width: 1,
            height: 1,
            sha256: String::new(),
            pixels: String::new(),
        }],
        declaration: Declaration::None,
    };
    assert!(validate_snapshot(&editor, &original).is_ok());
    for (field, changed_value) in [
        ("body", json!("修改后的正文")),
        ("scheduled", json!(true)),
        ("images", json!([])),
    ] {
        let mut changed = editor.clone();
        changed[field] = changed_value;
        assert!(validate_snapshot(&changed, &original).is_err());
    }

    let request = json!({"sessionId":"session","method":"Network.requestWillBeSent","params":{
        "requestId":"create","frameId":page.frame,"loaderId":page.loader,"request":{
            "url":CREATE_NOTE,"method":"POST","postData":json!({"common":{
                "note_id":"","title":original.title,"desc":original.body}}).to_string()}}});
    let mut other_session = request.clone();
    other_session["sessionId"] = json!("other");
    let mut watch = Observed::default();
    watch.record(&other_session, "session", &original);
    assert!(watch.request.is_none() && !watch.uncertain);
    watch.record(&request, "session", &original);
    assert_eq!(watch.request.as_deref(), Some("create"));
    watch.record(&request, "session", &original);
    assert!(watch.uncertain);

    let mut wrong_frame = request;
    wrong_frame["params"]["frameId"] = json!("other-frame");
    let mut watch = Observed::default();
    watch.record(&wrong_frame, "session", &original);
    assert!(watch.request.is_none() && watch.uncertain);
}
