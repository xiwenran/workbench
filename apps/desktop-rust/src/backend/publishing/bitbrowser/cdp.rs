use super::client::debugger_endpoint;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::{Duration, Instant},
};
use tauri::Url;
use tungstenite::{client::client_with_config, protocol::WebSocketConfig, Message, WebSocket};

mod creator;
mod feedback;
pub(super) use feedback::{read_feedback, FeedbackError};
mod qianfan;
pub(super) use qianfan::apply_sku as qianfan_sku;
pub(super) use qianfan::{open_editor as qianfan_editor, EditorPage as QianfanEditorPage};
pub(super) use qianfan::upload_images as qianfan_editor_images;
pub(super) use qianfan::{click_save as qianfan_click_save, check_draft as qianfan_check_draft};
pub(super) use qianfan::snapshot as qianfan_snapshot;
pub(super) use qianfan::promotion_snapshot as qianfan_promotion_snapshot;
pub(super) use qianfan::{promotion_submit,promotion_recover_task,promotion_verify_snapshot};
pub(super) use qianfan::{promotion_fill as qianfan_promotion_fill,PromotionEditor};
mod preview;
pub(super) use creator::observe_published;
pub(super) use preview::prepare_picture;
pub(in crate::backend::publishing) use preview::SubmitOutcome;
pub(super) use preview::{submit_picture, Original, PreparedPage};
pub(in crate::backend::publishing) use preview::{
    topic_names, Declaration, ImageIdentity, Picture,
};
const CREATOR: &str = "https://creator.xiaohongshu.com";
const ACCOUNT_PAGE: &str = "https://creator.xiaohongshu.com/new/note-manager";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(8);
const ACCOUNT_TIMEOUT: Duration = Duration::from_secs(15);

// Inspect only the login state on the known creator page and return fixed labels
// or one account UID. Cookie values and page text never leave this check.
const ACCOUNT: &str = r#"(() => {
  if (location.origin !== 'https://creator.xiaohongshu.com') return {state:'wrong_page'};
  const visible = element => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) < 0.1) return false;
    }
    return true;
  };
  const shown = selector => Array.from(document.querySelectorAll(selector)).some(visible);
  if (shown('[id*="captcha"],[class*="captcha"],iframe[src*="captcha"],[class*="verify-modal"]')) return {state:'challenge'};
  if (/\/(?:login|signin)(?:\/|$)/i.test(location.pathname) ||
      shown('input[type="password"],.login-container,.login-modal')) return {state:'login'};
  const notices = Array.from(document.querySelectorAll('[role="alert"],.el-message,.d-message,.notice,.error-message'))
    .filter(visible).map(item => item.innerText || '').join(' ');
  if (/账号.{0,8}(?:受限|封禁|异常)|禁止发笔记|禁止发布|违反社区规范/.test(notices)) return {state:'restricted'};
  if (/验证码|安全验证|滑块验证/.test(notices)) return {state:'challenge'};
  const auth = [];
  for (const root of document.querySelectorAll('#app,#root,[data-v-app]')) {
    auth.push(root.__vue_app__?.config?.globalProperties?.$store?.state?.Auth?.userInfo);
  }
  if (auth.some(user => user?.guest === true)) return {state:'login'};
  const raw = window.__INITIAL_STATE__?.user?.userInfo;
  const users = [raw?.value === undefined ? raw : raw.value, ...auth].filter(user => user && !user.guest);
  const ids = new Set(users.map(user => user.userId || user.user_id)
    .filter(id => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id)));
  for (const anchor of document.querySelectorAll('header a[href*="/user/profile/"], .user-info a[href*="/user/profile/"], .creator-header a[href*="/user/profile/"]')) {
    try {
      const target = new URL(anchor.href);
      const match = target.pathname.match(/^\/user\/profile\/([0-9a-f]{24})$/);
      if (visible(anchor) && target.origin === 'https://www.xiaohongshu.com' && !target.username && !target.password && match) {
        ids.add(match[1]);
      }
    } catch {}
  }
  if (ids.size > 1) return {state:'conflict'};
  if (ids.size === 1) return {state:'identified', id: Array.from(ids)[0]};
  return {state:'waiting'};
})()"#;

struct Browser {
    socket: WebSocket<TcpStream>,
    next_id: u32,
}

enum AccountStatus {
    Matched(CreatorPage),
    Stopped(&'static str),
}

struct CreatorPage {
    session: String,
    frame: String,
    loader: String,
}

impl Browser {
    fn connect(endpoint: &Url) -> Result<Self, String> {
        Self::connect_bounded(endpoint, 1024 * 1024)
    }

    fn connect_bounded(endpoint: &Url, byte_limit: usize) -> Result<Self, String> {
        let port = endpoint.port().ok_or("比特调试端口无效")?;
        let endpoint = debugger_endpoint(endpoint.as_str(), port)?;
        let socket = TcpStream::connect_timeout(
            &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            COMMAND_TIMEOUT,
        )
        .map_err(|_| "无法连接比特原窗口的调试端口")?;
        socket
            .set_read_timeout(Some(COMMAND_TIMEOUT))
            .and_then(|_| socket.set_write_timeout(Some(COMMAND_TIMEOUT)))
            .map_err(|_| "无法设置比特窗口连接时限")?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(byte_limit))
            .max_frame_size(Some(byte_limit));
        let (socket, _) = client_with_config(endpoint.as_str(), socket, Some(config))
            .map_err(|_| "比特原窗口调试握手失败")?;
        Ok(Self { socket, next_id: 0 })
    }

    fn command(
        &mut self,
        method: &str,
        params: Value,
        session: Option<&str>,
    ) -> Result<Value, String> {
        self.command_observing(method, params, session, &mut |_| {})
    }

    fn command_observing(
        &mut self,
        method: &str,
        params: Value,
        session: Option<&str>,
        observe: &mut impl FnMut(&Value),
    ) -> Result<Value, String> {
        self.next_id = self
            .next_id
            .checked_add(1)
            .ok_or("浏览器调试请求编号耗尽")?;
        let mut request = json!({"id":self.next_id,"method":method,"params":params});
        if let Some(session) = session {
            request["sessionId"] = json!(session);
        }
        self.socket
            .send(Message::Text(request.to_string().into()))
            .map_err(|_| "浏览器调试请求未完成")?;
        let deadline = Instant::now() + COMMAND_TIMEOUT;
        while Instant::now() < deadline {
            let reply = self.read_message(deadline)?;
            if reply["method"].is_string() && reply["id"].is_null() {
                observe(&reply);
                continue;
            }
            if reply["id"] != self.next_id || reply["sessionId"].as_str() != session {
                return Err("浏览器调试回执归属不符".into());
            }
            if reply["error"].is_object() || !reply["result"].is_object() {
                return Err("浏览器调试操作未获确认".into());
            }
            return Ok(reply["result"].clone());
        }
        Err("浏览器调试操作超时".into())
    }

    fn read_message(&mut self, deadline: Instant) -> Result<Value, String> {
        while let Some(time) = deadline.checked_duration_since(Instant::now()) {
            if time.is_zero() {
                break;
            }
            self.socket
                .get_mut()
                .set_read_timeout(Some(time))
                .map_err(|_| "无法设置浏览器调试时限")?;
            match self.socket.read().map_err(|_| "浏览器调试结果未知或超时")? {
                Message::Text(text) => {
                    return serde_json::from_str(&text)
                        .map_err(|_| "浏览器返回了无效调试消息".into())
                }
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => return Err("浏览器调试连接已中断".into()),
            }
        }
        Err("浏览器调试操作超时".into())
    }
}

pub(super) fn verify_account(
    endpoint: &Url,
    expected: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !valid_uid(expected) {
        return Err("原绑定缺少有效的小红书账号 UID".into());
    }
    guard()?;
    let mut browser = Browser::connect(endpoint)?;
    let target = create_owned_page(&mut browser, guard, true)?;
    let verified = verify_page(&mut browser, &target, expected, guard)
        .map_err(|message| format!("{message}。已保留本次核验页"))?;
    if let AccountStatus::Stopped(reason) = verified {
        return Err(format!("{reason}。已保留本次核验页"));
    }
    close_owned_page(&mut browser, &target, guard)
}

fn create_owned_page(
    browser: &mut Browser,
    guard: &impl Fn() -> Result<(), String>,
    minimized: bool,
) -> Result<String, String> {
    let target = allocate_owned_page(browser, guard, minimized)?;
    verify_allocated_page(browser, &target)?;
    Ok(target)
}

fn allocate_owned_page(
    browser: &mut Browser,
    guard: &impl Fn() -> Result<(), String>,
    minimized: bool,
) -> Result<String, String> {
    let listed = browser.command("Target.getTargets", json!({}), None)?;
    let mut existing = HashSet::new();
    for item in listed["targetInfos"]
        .as_array()
        .ok_or("无法核对比特原窗口中的页面")?
    {
        let id = field(item, "targetId")?;
        if !existing.insert(id) {
            return Err("比特原窗口返回了重复页面".into());
        }
    }
    guard()?;
    let mut options = json!({"url":"about:blank","background":minimized,"newWindow":true});
    if minimized {
        options["windowState"] = json!("minimized");
    }
    let created = browser
        .command("Target.createTarget", options, None)
        .map_err(|_| "账号核验页建立结果未知，请保留原窗口并检查是否已有新页")?;
    let target = field(&created, "targetId")?;
    if existing.contains(target) {
        return Err("核验页与已有页面编号冲突".into());
    }
    Ok(target.to_owned())
}

fn verify_allocated_page(browser: &mut Browser, target: &str) -> Result<(), String> {
    let target_info = browser.command("Target.getTargetInfo", json!({"targetId":target}), None)?;
    if target_info["targetInfo"]["targetId"] != target
        || target_info["targetInfo"]["type"] != "page"
        || target_info["targetInfo"]["url"] != "about:blank"
    {
        return Err("核验页的实际归属已变化，请检查原窗口".into());
    }
    Ok(())
}

fn close_owned_page(
    browser: &mut Browser,
    target: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    guard()?;
    let closed = browser
        .command("Target.closeTarget", json!({"targetId":target}), None)
        .is_ok_and(|reply| reply["success"] == true);
    if !closed {
        return Err("账号已对上，但本次核验页未确认关闭，请检查原窗口".into());
    }
    guard()
}

pub(super) fn close_owned_window(endpoint: &Url) -> Result<(), String> {
    let mut browser = Browser::connect(endpoint)?;
    browser
        .command("Browser.close", json!({}), None)
        .map(|_| ())
}

fn verify_page(
    browser: &mut Browser,
    target: &str,
    expected: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<AccountStatus, String> {
    guard()?;
    let attached = browser.command(
        "Target.attachToTarget",
        json!({"targetId":target,"flatten":true}),
        None,
    )?;
    let session = field(&attached, "sessionId")?;
    guard()?;
    let opened = browser.command("Page.navigate", json!({"url":ACCOUNT_PAGE}), Some(session))?;
    if !opened["errorText"].is_null() {
        return Err("小红书创作者页面未能打开".into());
    }
    let frame_id = field(&opened, "frameId")?;
    let loader_id = field(&opened, "loaderId")?;
    let deadline = Instant::now() + ACCOUNT_TIMEOUT;
    while Instant::now() < deadline {
        guard()?;
        let tree = browser.command("Page.getFrameTree", json!({}), Some(session))?;
        let frame = &tree["frameTree"]["frame"];
        if frame["id"] != frame_id || frame["loaderId"] != loader_id {
            std::thread::sleep(Duration::from_millis(180));
            continue;
        }
        if frame["url"]
            .as_str()
            .and_then(|url| Url::parse(url).ok())
            .is_none_or(|url| url.origin().ascii_serialization() != CREATOR)
        {
            return Ok(AccountStatus::Stopped("小红书创作者页已跳转，请核对原账号登录状态"));
        }
        let result = browser.command(
            "Runtime.evaluate",
            json!({"expression":ACCOUNT,
            "returnByValue":true,"awaitPromise":false}),
            Some(session),
        )?;
        if !result["exceptionDetails"].is_null() {
            return Err("无法核对创作者页面的登录账号".into());
        }
        let value = &result["result"]["value"];
        match value["state"].as_str() {
            Some("identified") if value["id"] == expected => {
                let latest = browser.command("Page.getFrameTree", json!({}), Some(session))?;
                let readback = &latest["frameTree"]["frame"];
                if readback["id"] != frame_id
                    || readback["loaderId"] != loader_id
                    || readback["url"] != frame["url"]
                {
                    return Err("账号核验期间创作者页面已变化".into());
                }
                return Ok(AccountStatus::Matched(CreatorPage {
                    session: session.into(),
                    frame: frame_id.into(),
                    loader: loader_id.into(),
                }));
            }
            Some("identified" | "conflict") => return Ok(AccountStatus::Stopped("创作者页面账号与原绑定不一致")),
            Some("challenge") => return Ok(AccountStatus::Stopped("小红书要求安全验证")),
            Some("restricted") => return Ok(AccountStatus::Stopped("小红书页面显示账号受限")),
            Some("login") => return Ok(AccountStatus::Stopped("小红书登录已失效，请核对原账号")),
            Some("waiting") => std::thread::sleep(Duration::from_millis(180)),
            _ => return Err("无法核对创作者页面的登录账号".into()),
        }
    }
    Err("创作者页面未在时限内返回可核对的登录账号".into())
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|text| super::client::valid_id(text))
        .ok_or_else(|| "浏览器未返回可核对的调试编号".into())
}

fn valid_uid(value: &str) -> bool {
    value.len() == 24
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
#[test]
fn bitbrowser_verifies_uid_and_releases_only_its_owned_temporary_page() {
    use std::net::TcpListener;
    let expected = "0123456789abcdef01234567";
    let scenario = |status: Value, matches: bool| {
        let retain_page = !matches;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let endpoint = Url::parse(&format!(
            "ws://127.0.0.1:{}/devtools/browser/fixture",
            listener.local_addr().unwrap().port()
        ))
        .unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut client = tungstenite::accept(stream).unwrap();
            let frame = json!({"frameTree":{"frame":{"id":"original-frame","loaderId":"original-loader","url":ACCOUNT_PAGE}}});
            let mut commands = vec![
                (
                    "Target.getTargets",
                    json!({"targetInfos":[{"targetId":"user-page"}]}),
                ),
                ("Target.createTarget", json!({"targetId":"owned-page"})),
                (
                    "Target.getTargetInfo",
                    json!({"targetInfo":{"targetId":"owned-page","type":"page","url":"about:blank"}}),
                ),
                (
                    "Target.attachToTarget",
                    json!({"sessionId":"owned-session"}),
                ),
                (
                    "Page.navigate",
                    json!({"frameId":"original-frame","loaderId":"original-loader"}),
                ),
                ("Page.getFrameTree", frame.clone()),
                ("Runtime.evaluate", json!({"result":{"value":status}})),
            ];
            if matches {
                commands.push(("Page.getFrameTree", frame));
            }
            if !retain_page {
                commands.push(("Target.closeTarget", json!({"success":true})));
            }
            for (method, result) in commands {
                let message = client.read().unwrap().into_text().unwrap();
                let request: Value = serde_json::from_str(&message).unwrap();
                assert_eq!(request["method"], method);
                let mut response = json!({"id":request["id"],"result":result});
                if let Some(session) = request["sessionId"].as_str() {
                    assert_eq!(session, "owned-session");
                    response["sessionId"] = json!(session);
                }
                if method == "Target.closeTarget" {
                    assert_eq!(request["params"]["targetId"], "owned-page");
                }
                if method == "Page.navigate" {
                    assert_eq!(request["params"]["url"], ACCOUNT_PAGE);
                }
                client
                    .send(Message::Text(response.to_string().into()))
                    .unwrap();
            }
        });
        let result = verify_account(&endpoint, expected, &|| Ok(()));
        server.join().unwrap();
        result
    };
    assert_eq!(
        scenario(json!({"state":"identified","id":expected}), true),
        Ok(())
    );
    assert!(scenario(
        json!({"state":"identified","id":"fedcba9876543210fedcba98"}),
        false
    )
    .unwrap_err()
    .contains("创作者页面账号与原绑定不一致"));
    assert!(scenario(json!({"state":"challenge"}), false)
        .unwrap_err()
        .contains("安全验证"));
}
