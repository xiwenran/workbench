use super::{field, Browser, ACCOUNT, CREATOR};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::Url;

mod fields;
mod submission;
pub(in crate::backend::publishing) use fields::{topic_names, Declaration};
pub(in crate::backend::publishing) use submission::SubmitOutcome;
pub(in crate::backend::publishing::bitbrowser) use submission::{submit_picture, Original};

const PUBLISH_PAGE: &str =
    "https://creator.xiaohongshu.com/publish/publish?source=official&target=image";
const TITLE: &str = r#"document.querySelector('input[placeholder*="标题"]')"#;
const BODY: &str = r#"document.querySelector('[contenteditable="true"][role="textbox"],.tiptap[contenteditable="true"],.ql-editor[contenteditable="true"]')"#;
const TAB: &str = r#"Array.from(document.querySelectorAll('div.creator-tab')).find(e=>e.textContent.trim()==='上传图文')"#;
const FILE: &str = r#"Array.from(document.querySelectorAll('input[type="file"]')).find(e=>/(?:^|,)(?:image\/[^,]*|\.(?:png|jpe?g|webp))(?:,|$)/i.test(e.accept.replace(/\s/g,'')))"#;
const PICTURES: &str =
    r#"Array.from(document.querySelectorAll('.img-preview-area .pr,.image-item'))"#;
const GUIDE: &str = r#"Array.from(document.querySelectorAll('button.feature-guide__btn')).find(e=>{
  if(!/^(?:我知道了|知道了|关闭提示|完成引导|跳过引导)$/.test(e.textContent.trim()))return false;
  let parent=e.parentElement;
  for(let i=0;parent&&i<6&&parent.tagName!=='BODY'&&parent.tagName!=='HTML';i++,parent=parent.parentElement){
    if(parent.classList.contains('feature-guide')&&[
      '支持裁剪图片大小、选择模版或滤镜、添加贴纸和文字',
      '你可以通过AI修改图片、裁剪图片大小、选择模版或滤镜、添加贴纸和文字'
    ].some(text=>parent.innerText.replace(/\s+/g,'')===('图片可以编辑啦，快来试试吧'+text+e.textContent.trim()).replace(/\s+/g,'')))return true;
  }
  return false;
})"#;

const IMAGE: &str = r#"async (items,index) => {
  const img = items[index]?.querySelector('img');
  const source = img?.currentSrc || img?.src;
  if (!source || !img.complete || !img.naturalWidth || !img.naturalHeight) return null;
  if (source.length > 28 * 1024 * 1024) throw Error('预览地址超过限额');
  const url = new URL(source);
  if (url.username || url.password || (url.protocol !== 'data:' && source.length > 8192) ||
      !(url.protocol === 'blob:' && url.origin === location.origin ||
        url.protocol === 'https:' && url.port === '' && url.hostname.endsWith('.xhscdn.com') ||
        url.protocol === 'data:' && /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+=*$/i.test(source))) {
    throw Error('图片预览来源无法核对');
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 5000);
  let bitmap, canvas;
  try {
    const reply = await fetch(url, {credentials:'omit',redirect:'error',signal:deadline.signal});
    if (!reply.ok || reply.redirected || !reply.body) throw Error('图片预览无法读取');
    const reader = reply.body.getReader(), chunks = [];
    let length = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        length += item.value.byteLength;
        if (length > 20 * 1024 * 1024) throw Error('图片预览超过限额');
        chunks.push(item.value);
      }
    } finally { await reader.cancel(); }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
    bitmap = await createImageBitmap(new Blob([bytes]), {premultiplyAlpha:'none',colorSpaceConversion:'none',imageOrientation:'from-image'});
    const {width,height} = bitmap;
    if (!width || !height || width > 16384 || height > 16384 || width*height > 16000000) throw Error('预览尺寸无法核对');
    canvas = new OffscreenCanvas(width,height);
    const context = canvas.getContext('2d',{willReadFrequently:true,colorSpace:'srgb'});
    context.drawImage(bitmap,0,0);
    const pixels = context.getImageData(0,0,width,height,{colorSpace:'srgb'}).data;
    const hash = async input => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',input)),v=>v.toString(16).padStart(2,'0')).join('');
    return {width,height,sha256:await hash(bytes),pixels:await hash(pixels)};
  } finally {
    clearTimeout(timer);
    bitmap?.close();
    if (canvas) {canvas.width=0;canvas.height=0;}
  }
}"#;

pub(in crate::backend::publishing) struct Picture {
    pub(in crate::backend::publishing) path: PathBuf,
    pub(in crate::backend::publishing) actual: ImageIdentity,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::publishing) struct ImageIdentity {
    pub(in crate::backend::publishing) width: u32,
    pub(in crate::backend::publishing) height: u32,
    pub(in crate::backend::publishing) sha256: String,
    pub(in crate::backend::publishing) pixels: String,
}

#[derive(Clone, Serialize)]
pub(in crate::backend::publishing::bitbrowser) struct PreparedPage {
    pub(super) target: String,
    frame: String,
    loader: String,
    pub(in crate::backend::publishing::bitbrowser) fields: Value,
}

pub(in crate::backend::publishing::bitbrowser) fn prepare_picture(
    endpoint: &Url,
    account: &str,
    title: &str,
    body: &str,
    pictures: &[Picture],
    declaration: Declaration,
    guard: &impl Fn() -> Result<(), String>,
    mark_page: impl FnOnce() -> Result<(), String>,
) -> Result<PreparedPage, String> {
    let topics = fields::topic_names(body)?;
    guard()?;
    let mut browser = Browser::connect(endpoint)?;
    let listed = browser.command("Target.getTargets", json!({}), None)?;
    let mut existing = HashSet::new();
    for item in listed["targetInfos"]
        .as_array()
        .ok_or("无法核对比特原窗口中的页面")?
    {
        if !existing.insert(field(item, "targetId")?) {
            return Err("比特原窗口返回重复页面".into());
        }
    }
    guard()?;
    mark_page()?;
    let created = browser
        .command(
            "Target.createTarget",
            json!({"url":"about:blank","background":false,"newWindow":true}),
            None,
        )
        .map_err(|_| "图文预览页建立结果未知，请检查原比特窗口")?;
    let target = field(&created, "targetId")?;
    if existing.contains(target) {
        return Err("新预览页与已有页面编号冲突".into());
    }
    let owned = browser.command("Target.getTargetInfo", json!({"targetId":target}), None)?;
    if owned["targetInfo"]["url"] != "about:blank"
        || owned["targetInfo"]["type"] != "page"
        || owned["targetInfo"]["targetId"] != target
    {
        return Err("新预览页归属已变化，请检查原窗口".into());
    }
    let attached = browser.command(
        "Target.attachToTarget",
        json!({"targetId":target,"flatten":true}),
        None,
    )?;
    let session = field(&attached, "sessionId")?;
    guard()?;
    let go = browser.command("Page.navigate", json!({"url":PUBLISH_PAGE}), Some(session))?;
    if !go["errorText"].is_null() {
        return Err("小红书图文预览页无法打开".into());
    }
    let mut page = Page {
        browser,
        session,
        frame: field(&go, "frameId")?,
        loader: field(&go, "loaderId")?,
        account,
        guard,
    };
    page.wait(|page| page.ready(), Duration::from_secs(15))?;
    page.wait(
        |page| {
            page.eval(&format!("Boolean({TAB})"), false)
                .map(|v| v == true)
        },
        Duration::from_secs(15),
    )?;
    page.click(TAB)?;
    page.wait(
        |page| {
            page.eval(&format!("Boolean({FILE})"), false)
                .map(|v| v == true)
        },
        Duration::from_secs(15),
    )?;
    if page.count()? != 0 {
        return Err("新预览页已有图片，已保留页面并停止".into());
    }
    for (index, picture) in pictures.iter().enumerate() {
        page.wait(
            |page| {
                page.eval(&format!("Boolean({FILE})"), false)
                    .map(|v| v == true)
            },
            Duration::from_secs(15),
        )?;
        page.check()?;
        let response = page.command(
            "Runtime.evaluate",
            json!({"expression":FILE,"returnByValue":false}),
        )?;
        let file_input = response["result"]["objectId"]
            .as_str()
            .ok_or("找不到原图文上传控件")?;
        let path = picture.path.to_str().ok_or("图文暂存路径无法传给浏览器")?;
        page.check()?;
        let sent = page.command(
            "DOM.setFileInputFiles",
            json!({"files":[path],"objectId":file_input}),
        );
        let released = page.command("Runtime.releaseObject", json!({"objectId":file_input}));
        sent?;
        released?;
        page.wait(
            |page| page.count().map(|n| n == index + 1),
            Duration::from_secs(120),
        )?;
        page.verify_image(index, &picture.actual)?;
    }
    for _ in 0..2 {
        if page.eval(&format!("Boolean({GUIDE})"), false)? != true {
            break;
        }
        page.click(GUIDE)?;
        page.wait(
            |page| {
                page.eval(&format!("!Boolean({GUIDE})"), false)
                    .map(|v| v == true)
            },
            Duration::from_secs(5),
        )?;
    }
    page.wait(
        |page| {
            page.eval(&format!("Boolean({TITLE}) && Boolean({BODY})"), false)
                .map(|v| v == true)
        },
        Duration::from_secs(15),
    )?;
    page.fill(TITLE, title)?;
    page.fill(BODY, body)?;
    page.bind_topics(&topics)?;
    page.declarations(declaration)?;
    if page.count()? != pictures.len() {
        return Err("比特预览的图片数量已变化".into());
    }
    for (index, picture) in pictures.iter().enumerate() {
        page.verify_image(index, &picture.actual)?;
    }
    page.check()?;
    page.verify_text(TITLE, title)?;
    let fields = page.verify_content_settings(body, &topics, declaration)?;
    Ok(PreparedPage {
        target: target.to_owned(),
        frame: page.frame.to_owned(),
        loader: page.loader.to_owned(),
        fields,
    })
}

struct Page<'a, G> {
    browser: Browser,
    session: &'a str,
    frame: &'a str,
    loader: &'a str,
    account: &'a str,
    guard: &'a G,
}

impl<G: Fn() -> Result<(), String>> Page<'_, G> {
    fn command(&mut self, method: &str, params: Value) -> Result<Value, String> {
        (self.guard)()?;
        self.browser.command(method, params, Some(self.session))
    }
    fn eval(&mut self, expression: &str, promise: bool) -> Result<Value, String> {
        let response = self.command(
            "Runtime.evaluate",
            json!({"expression":expression,"returnByValue":true,"awaitPromise":promise}),
        )?;
        if !response["exceptionDetails"].is_null() {
            return Err("比特预览页返回了无法核对的内容".into());
        }
        Ok(response["result"]["value"].clone())
    }
    fn ready(&mut self) -> Result<bool, String> {
        let tree = self.command("Page.getFrameTree", json!({}))?;
        let frame = &tree["frameTree"]["frame"];
        if frame["id"] != self.frame || frame["loaderId"] != self.loader {
            return Ok(false);
        }
        let at = frame["url"]
            .as_str()
            .and_then(|value| Url::parse(value).ok())
            .ok_or("比特预览页地址无法核对")?;
        if at.origin().ascii_serialization() != CREATOR || at.path() != "/publish/publish" {
            return Err("比特预览页已离开原小红书图文编辑器".into());
        }
        let found = self.eval(ACCOUNT, false)?;
        match found["state"].as_str() {
            Some("identified") if found["id"] == self.account => Ok(true),
            Some("waiting") => Ok(false),
            Some("challenge") => Err("小红书要求安全验证，已保留原页".into()),
            Some("login") => Err("小红书登录已失效，已保留原页".into()),
            Some("restricted") => Err("小红书账号受限，已保留原页".into()),
            _ => Err("比特预览页的登录账号与原绑定不一致".into()),
        }
    }
    fn check(&mut self) -> Result<(), String> {
        if self.ready()? {
            Ok(())
        } else {
            Err("比特原图文页面尚未就绪或已变化".into())
        }
    }
    fn wait(
        &mut self,
        test: impl Fn(&mut Self) -> Result<bool, String>,
        time: Duration,
    ) -> Result<(), String> {
        let deadline = Instant::now() + time;
        while Instant::now() < deadline {
            (self.guard)()?;
            if test(self)? {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Err("比特图文预览等待超时，已保留页面".into())
    }
    fn click(&mut self, selector: &str) -> Result<(), String> {
        self.activate(selector, "click")
    }

    fn activate(&mut self, selector: &str, method: &str) -> Result<(), String> {
        self.check()?;
        let expected = json!(self.account);
        let completed = self.eval(
            &format!(
                r#"(() => {{
            const identity = ({ACCOUNT});
            if (location.pathname !== '/publish/publish' ||
                identity.state !== 'identified' || identity.id !== {expected}) return false;
            const e=({selector});
            if (!e || e.disabled) return false;
            e.scrollIntoView({{block:'center'}});
            const r=e.getBoundingClientRect(), s=getComputedStyle(e);
            const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            if (r.width<=0 || r.height<=0 || s.visibility!=='visible' || Number(s.opacity)<0.1 ||
                !(hit===e||e.contains(hit))) return false;
            e.{method}();
            return true;
        }})()"#
            ),
            false,
        )?;
        if completed != true {
            return Err("比特预览的控件不可用或已变化".into());
        }
        Ok(())
    }

    fn fill(&mut self, selector: &str, value: &str) -> Result<(), String> {
        self.activate(selector, "focus")?;
        let read =
            format!("(() => {{const e=({selector}); return e.value ?? e.innerText ?? '';}})()");
        if self.eval(&format!("(() => {{const e=({selector});return Boolean(e&&(e===document.activeElement||e.contains(document.activeElement))&&!String({read}).trim());}})()"), false)? != true {
            return Err("比特预览编辑框已有内容或未取得焦点".into());
        }
        self.check()?;
        self.command("Input.insertText", json!({"text":value}))?;
        if selector == BODY {
            self.verify_body(value)
        } else {
            self.verify_text(selector, value)
        }
    }
    fn verify_text(&mut self, selector: &str, value: &str) -> Result<(), String> {
        let actual = self.eval(
            &format!("(() => {{const e=({selector});return e?.value??e?.innerText??'';}})()"),
            false,
        )?;
        if actual.as_str().map(|text| text.replace("\r\n", "\n"))
            != Some(value.replace("\r\n", "\n"))
        {
            return Err("比特预览中实际填写的文字与原任务不一致".into());
        }
        Ok(())
    }
    fn count(&mut self) -> Result<usize, String> {
        self.check()?;
        self.eval(&format!("({PICTURES}).length"), false)?
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| "比特预览图片数量无法核对".into())
    }
    fn verify_image(&mut self, index: usize, expected: &ImageIdentity) -> Result<(), String> {
        self.wait(
            |page| {
                page.check()?;
                let result = page.eval(&format!("({IMAGE})(({PICTURES}),{index})"), true)?;
                if result.is_null() {
                    return Ok(false);
                }
                let actual: ImageIdentity =
                    serde_json::from_value(result).map_err(|_| "比特预览图片摘要无效")?;
                if !same_picture(&actual, expected) {
                    return Err("比特预览显示的图片与原素材不一致".into());
                }
                Ok(true)
            },
            Duration::from_secs(15),
        )
    }
}

fn same_picture(left: &ImageIdentity, right: &ImageIdentity) -> bool {
    left.width == right.width
        && left.height == right.height
        && (left.sha256 == right.sha256 || left.pixels == right.pixels)
}

#[cfg(test)]
#[test]
fn bitbrowser_preview_image_identity_requires_dimensions_and_complete_digest() {
    use super::*;
    let identity = |hash: &str, pixel: &str, width| ImageIdentity {
        width,
        height: 10,
        sha256: hash.into(),
        pixels: pixel.into(),
    };
    let original = identity("source", "same-pixels", 20);
    assert!(same_picture(
        &identity("source", "different-pixels", 20),
        &original
    ));
    assert!(same_picture(
        &identity("re-encoded", "same-pixels", 20),
        &original
    ));
    assert!(!same_picture(
        &identity("re-encoded", "different-pixels", 20),
        &original
    ));
    assert!(!same_picture(
        &identity("source", "same-pixels", 30),
        &original
    ));
}

#[cfg(test)]
#[test]
fn bitbrowser_preview_fills_only_the_new_bound_editor() {
    use serde_json::json;
    use std::{
        net::{Ipv4Addr, TcpListener},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
    };
    use tungstenite::Message;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let uid = "1234567890abcdef12345678";
    let image = json!({"width":20,"height":10,"sha256":"image","pixels":"pixels"});
    let proof = image.clone();
    let done = Arc::new(AtomicBool::new(false));
    let thread_done = done.clone();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut socket = tungstenite::accept(stream).unwrap();
        let mut uploaded = 0;
        let mut inserted = Vec::new();
        let mut declared = "添加内容类型声明";
        let mut bound_topic = false;
        while let Ok(Message::Text(text)) = socket.read() {
            let request: Value = serde_json::from_str(&text).unwrap();
            let result = match request["method"].as_str().unwrap() {
                "Target.getTargets" => json!({"targetInfos":[{"targetId":"user-page"}]}),
                "Target.createTarget" => json!({"targetId":"prepared-page"}),
                "Target.getTargetInfo" => {
                    json!({"targetInfo":{"targetId":"prepared-page","type":"page","url":"about:blank"}})
                }
                "Target.attachToTarget" => {
                    assert_eq!(request["params"]["targetId"], "prepared-page");
                    json!({"sessionId":"prepared-session"})
                }
                "Page.navigate" => {
                    assert_eq!(request["params"]["url"], PUBLISH_PAGE);
                    json!({"frameId":"original-frame","loaderId":"original-loader"})
                }
                "Page.getFrameTree" => {
                    json!({"frameTree":{"frame":{"id":"original-frame","loaderId":"original-loader","url":PUBLISH_PAGE}}})
                }
                "Runtime.releaseObject" => json!({}),
                "DOM.setFileInputFiles" => {
                    assert_eq!(request["params"]["objectId"], "image-input");
                    assert_eq!(request["params"]["files"], json!(["/fixture/1.png"]));
                    uploaded += 1;
                    json!({})
                }
                "Input.insertText" => {
                    inserted.push(request["params"]["text"].as_str().unwrap().to_owned());
                    json!({})
                }
                "Input.dispatchKeyEvent" => {
                    assert_eq!(request["params"]["key"], "Backspace");
                    json!({})
                }
                "Runtime.evaluate" => {
                    if request["params"]["returnByValue"] == false {
                        json!({"result":{"objectId":"image-input"}})
                    } else {
                        let expr = request["params"]["expression"].as_str().unwrap();
                        let value = if expr == ACCOUNT {
                            json!({"state":"identified","id":uid})
                        } else if expr.contains("OffscreenCanvas") {
                            proof.clone()
                        } else if expr.contains("feature-guide__btn") {
                            json!(false)
                        } else if expr.contains("img-preview-area") {
                            json!(uploaded)
                        } else if expr.contains("getBoundingClientRect")
                            && expr.contains(".editor-length-wrapper")
                        {
                            json!({"title":{"count":2,"limit":20},"body":{"count":8,"limit":1000},
                                "visibility":"公开可见","scheduled":false,"original":false,"declaration":declared})
                        } else if expr.contains("ProseMirror-trailingBreak") {
                            json!("原正文 #课件")
                        } else if expr.starts_with("(() => Array.from")
                            && expr.contains("a.tiptap-topic")
                        {
                            if bound_topic {
                                json!([{"id":uid,"name":"课件"}])
                            } else {
                                json!([])
                            }
                        } else if expr.contains("querySelector('#creator-editor-topic-container')")
                        {
                            json!(false)
                        } else if expr.contains("creator-editor-topic-container .item")
                            && expr.contains("e.click();")
                        {
                            bound_topic = true;
                            json!(true)
                        } else if expr.contains(".d-options-wrapper") && expr.contains("e.click();")
                        {
                            assert!(expr.contains("笔记含AI合成内容"));
                            declared = "笔记含AI合成内容";
                            json!(true)
                        } else if expr.contains("e?.value??e?.innerText") {
                            let index = usize::from(expr.contains("contenteditable"));
                            json!(inserted[index])
                        } else {
                            json!(true)
                        };
                        json!({"result":{"value":value}})
                    }
                }
                other => panic!("unexpected preview command {other}"),
            };
            let mut reply = json!({"id":request["id"],"result":result});
            if request["sessionId"].is_string() {
                reply["sessionId"] = request["sessionId"].clone();
            }
            socket
                .send(Message::Text(reply.to_string().into()))
                .unwrap();
        }
        assert_eq!(uploaded, 1);
        assert_eq!(inserted, ["标题", "原正文 #课件", "#", "课件"]);
        assert_eq!(declared, "笔记含AI合成内容");
        assert!(bound_topic);
        thread_done.store(true, Ordering::Relaxed);
    });
    let endpoint = Url::parse(&format!("ws://{address}/devtools/browser/fixture")).unwrap();
    let picture = Picture {
        path: "/fixture/1.png".into(),
        actual: serde_json::from_value(image).unwrap(),
    };
    let prepared = prepare_picture(
        &endpoint,
        uid,
        "标题",
        "原正文 #课件",
        &[picture],
        Declaration::AiGenerated,
        &|| Ok(()),
        || Ok(()),
    )
    .unwrap();
    assert_eq!(prepared.target, "prepared-page");
    assert_eq!(prepared.fields["topics"][0]["id"], uid);
    assert_eq!(
        prepared.fields["settings"]["declaration"],
        "笔记含AI合成内容"
    );
    server.join().unwrap();
    assert!(done.load(Ordering::Relaxed));
}
