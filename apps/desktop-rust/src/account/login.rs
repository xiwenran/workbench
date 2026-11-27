use crate::codex::AppServer;
use serde_json::json;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::Url;

const LOGIN_FAILED: &str = "登录未完成，请重试";

struct Pending {
    id: String,
    server: Arc<AppServer>,
}

#[derive(Default)]
pub(crate) struct LoginState {
    inner: Mutex<Status>,
}

#[derive(Default)]
struct Status {
    pending: Option<Pending>,
    error: Option<&'static str>,
}

impl LoginState {
    pub(crate) fn start(
        &self,
        server: Arc<AppServer>,
        closing: &AtomicBool,
        open: impl FnOnce(&Url) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut state = self.inner.lock().map_err(|_| "登录状态暂不可用")?;
        if closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        if state
            .pending
            .as_ref()
            .is_some_and(|pending| pending.server.connected())
        {
            return Err("已有登录正在等待浏览器确认".into());
        }
        state.pending = None;
        state.error = None;
        let account = server
            .request("account/read", json!({"refreshToken":false}))
            .map_err(|_| "无法读取 Codex 账号状态")?;
        if !account["account"].is_null() {
            return Err("当前工作台已连接 Codex".into());
        }
        let response = server
            .request("account/login/start", json!({"type":"chatgpt"}))
            .map_err(|_| "无法发起 Codex 登录，请稍后重试")?;
        let id = response["loginId"]
            .as_str()
            .filter(|id| crate::conversations::is_thread_id(id))
            .ok_or("Codex 登录请求编号无效")?;
        let pending = Pending {
            id: id.into(),
            server,
        };
        let launch = response["authUrl"]
            .as_str()
            .and_then(official_url)
            .ok_or_else(|| "Codex 登录地址无效".to_string())
            .and_then(|url| open(&url));
        if let Err(error) = launch {
            if Self::cancel_pending(&pending).is_err() && pending.server.connected() {
                state.pending = Some(pending);
            }
            return Err(error);
        }
        state.pending = Some(pending);
        Ok(())
    }

    pub(crate) fn status(&self) -> (bool, Option<&'static str>) {
        let Ok(mut state) = self.inner.lock() else {
            return (false, Some("登录状态暂不可用"));
        };
        let outcome = state.pending.as_ref().and_then(|pending| {
            pending
                .server
                .take_login_result(&pending.id)
                .or_else(|| (!pending.server.connected()).then_some(false))
        });
        if let Some(success) = outcome {
            state.pending = None;
            state.error = (!success).then_some(LOGIN_FAILED);
        }
        (state.pending.is_some(), state.error)
    }

    pub(crate) fn cancel(&self) -> Result<(), String> {
        let mut state = self.inner.lock().map_err(|_| "登录状态暂不可用")?;
        if let Some(pending) = &state.pending {
            if pending.server.connected() {
                Self::cancel_pending(pending).map_err(|_| "取消登录未确认，请稍后重试")?;
            }
        }
        state.pending = None;
        state.error = None;
        Ok(())
    }

    pub(crate) fn logout(&self, server: Arc<AppServer>) -> Result<(), String> {
        let mut state = self.inner.lock().map_err(|_| "登录状态暂不可用")?;
        if let Some(pending) = state.pending.take() {
            if pending.server.connected() {
                let _ = Self::cancel_pending(&pending);
            }
        }
        state.error = None;
        server
            .request("account/logout", json!({}))
            .map_err(|error| format!("退出登录失败：{error}"))?;
        Ok(())
    }

    pub(crate) fn login_api_key(&self, server: Arc<AppServer>, api_key: &str) -> Result<(), String> {
        let key = api_key.trim();
        if key.is_empty() || key.len() > 8192 || key.chars().any(char::is_control) {
            return Err("API 密钥格式无效".into());
        }
        let mut state = self.inner.lock().map_err(|_| "登录状态暂不可用")?;
        if let Some(pending) = state.pending.take() {
            if pending.server.connected() {
                let _ = Self::cancel_pending(&pending);
            }
        }
        state.error = None;
        server
            .request("account/login/start", json!({"type":"apiKey","apiKey":key}))
            .map_err(|error| format!("使用 API 密钥连接失败：{error}"))?;
        Ok(())
    }

    fn cancel_pending(pending: &Pending) -> Result<(), String> {
        let response = pending
            .server
            .request("account/login/cancel", json!({"loginId":pending.id}))?;
        match response["status"].as_str() {
            Some("canceled" | "cancelled" | "notFound") => Ok(()),
            _ => Err("Codex 未确认取消登录".into()),
        }
    }
}

fn official_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.host_str() == Some("auth.openai.com")
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/oauth/authorize"
        && url.fragment().is_none())
    .then_some(url)
}

pub(crate) fn open_in_browser(verified: &Url) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        if Command::new("/usr/bin/open")
            .arg(verified.as_str())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
        {
            return Ok(());
        }
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let action = [111, 112, 101, 110, 0];
        let url: Vec<u16> = verified.as_str().encode_utf16().chain([0]).collect();
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                action.as_ptr(),
                url.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        };
        if result as isize > 32 {
            return Ok(());
        }
    }
    Err("无法打开默认浏览器，请检查系统浏览器设置".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the fixed bundled Codex runtime"]
    fn native_login_start_and_cancel_in_isolated_profile() {
        let resource =
            std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("需要固定 Codex 资源目录");
        let runtime = crate::codex::Runtime::load(std::path::Path::new(&resource)).unwrap();
        let fixture = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(fixture.path()).unwrap();
        let codex = crate::profile::safe_subdir(&root, "codex").unwrap();
        let home = crate::profile::safe_subdir(&root, "home").unwrap();
        let server = Arc::new(runtime.connect(&codex, &home).unwrap());
        let state = LoginState::default();
        let mut browser_requested = false;
        assert!(official_url("https://auth.openai.com.example/oauth/authorize").is_none());
        let mut url_with_user = Url::parse("https://auth.openai.com/oauth/authorize").unwrap();
        url_with_user.set_username("example-user").unwrap();
        assert!(official_url(url_with_user.as_str()).is_none());
        state
            .start(Arc::clone(&server), &AtomicBool::new(false), |url| {
                assert_eq!(url.host_str(), Some("auth.openai.com"));
                browser_requested = true;
                Ok(())
            })
            .unwrap();
        assert!(browser_requested);
        assert!(state.status().0);
        state.cancel().unwrap();
        assert!(!state.status().0);
        let read = server
            .request("account/read", json!({"refreshToken":false}))
            .unwrap();
        assert!(read["account"].is_null());
        println!("固定 Codex 隔离登录发起、官方地址校验与取消通过");
    }
}
