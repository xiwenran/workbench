use super::{AppServer, Approval, ConnectionState};
use crate::conversations::approvals::{verification_host, verification_url, MCP_ELICITATION};
use serde_json::{json, Value};
use tauri::Url;

const STALE: &str = "验证请求已变化，请重新查看当前会话";
const UNKNOWN: &str = "浏览器已打开，工具是否收到确认仍待核对";

#[derive(PartialEq, Eq)]
pub(crate) struct Verification {
    thread: String,
    key: String,
    nonce: String,
    id: Value,
    url: Url,
    server: String,
    elicitation: String,
}

impl Verification {
    pub(crate) fn thread(&self) -> &str {
        &self.thread
    }

    pub(crate) fn description(&self) -> String {
        let mut message = format!(
            "请求工具　{}\n目标域名　{}\n完整地址　{}\n\n将在默认浏览器中打开。",
            self.server,
            verification_host(&self.url),
            self.url
        );
        if self
            .url
            .host_str()
            .is_some_and(|host| host.split('.').any(|part| part.starts_with("xn--")))
        {
            message.push_str("\n目标含国际化域名编码，请核对来源。");
        }
        message
    }
}

impl AppServer {
    pub(crate) fn prepare_mcp_verification(
        &self,
        thread: &str,
        key: &str,
        nonce: &str,
    ) -> Result<Verification, String> {
        let mut state = self.state.lock().map_err(|_| STALE)?;
        let request = self.pending_verification(&mut state, thread, key, nonce)?;
        if request.opening_verification {
            return Err(STALE.into());
        }
        snapshot(request, thread, key, nonce)
    }

    pub(crate) fn open_mcp_verification<G>(
        &self,
        plan: &Verification,
        open: impl FnOnce(&Url) -> Result<(), String>,
        authorize_reply: impl FnOnce() -> Result<G, String>,
    ) -> Result<(), String> {
        {
            let mut state = self.state.lock().map_err(|_| STALE)?;
            let request =
                self.pending_verification(&mut state, &plan.thread, &plan.key, &plan.nonce)?;
            if request.opening_verification
                || snapshot(request, &plan.thread, &plan.key, &plan.nonce)? != *plan
            {
                return Err(STALE.into());
            }
            request.opening_verification = true;
        }
        let opened = open(&plan.url);
        let guard = if opened.is_ok() {
            authorize_reply().map(Some)
        } else {
            Ok(None)
        };
        let error = if opened.is_ok() { UNKNOWN } else { STALE };
        let mut state = self.state.lock().map_err(|_| error)?;
        let request = self
            .pending_verification(&mut state, &plan.thread, &plan.key, &plan.nonce)
            .map_err(|_| error)?;
        if !request.opening_verification
            || snapshot(request, &plan.thread, &plan.key, &plan.nonce)
                .ok()
                .as_ref()
                != Some(plan)
        {
            return Err(error.into());
        }
        request.opening_verification = false;
        opened?;
        let _guard = guard.map_err(|_| UNKNOWN)?;
        request.answered = true;
        self.write(json!({"id":plan.id,"result":{"action":"accept"}}))
            .map_err(|_| UNKNOWN.into())
    }

    fn pending_verification<'a>(
        &self,
        state: &'a mut ConnectionState,
        thread: &str,
        key: &str,
        nonce: &str,
    ) -> Result<&'a mut Approval, String> {
        if state.closed || nonce != self.connection_nonce {
            return Err(STALE.into());
        }
        state
            .approvals
            .get_mut(key)
            .filter(|request| {
                !request.answered
                    && request.method == MCP_ELICITATION
                    && request.params["threadId"] == thread
            })
            .ok_or_else(|| STALE.into())
    }
}

fn snapshot(
    request: &Approval,
    thread: &str,
    key: &str,
    nonce: &str,
) -> Result<Verification, String> {
    let url = verification_url(&request.params).ok_or("验证地址无效或不安全")?;
    let server = request.params["serverName"]
        .as_str()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or("MCP 工具")
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(160)
        .collect();
    Ok(Verification {
        thread: thread.into(),
        key: key.into(),
        nonce: nonce.into(),
        id: request.id.clone(),
        url,
        server,
        elicitation: request.params["elicitationId"]
            .as_str()
            .unwrap_or_default()
            .into(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{path::Path, process::Command, time::Duration};

    #[test]
    fn mcp_verification_uses_the_native_pending_request_and_sends_only_accept() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", r#"
          IFS= read -r line || exit 1
          printf '%s\n' '{"id":1,"result":{}}'
          IFS= read -r line || exit 1
          IFS= read -r line || exit 1
          printf '%s\n' '{"id":2,"result":{}}' '{"id":"mcp-fixture","method":"mcpServer/elicitation/request","params":{"threadId":"fixture-thread","serverName":"Fixture","mode":"url","elicitationId":"planned","url":"https://example.invalid/verify?state=fixture"}}'
          IFS= read -r line || exit 1
          if [ "$line" = '{"id":"mcp-fixture","result":{"action":"accept"}}' ]; then
            printf '%s\n' '{"method":"fixture/ack","params":{"accepted":true}}'
          fi
        "#]);
        let server = AppServer::start(command).unwrap();
        let mut events = server.subscribe();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        server.request("fixture/verification", json!({})).unwrap();
        let event = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(3), events.recv()).await })
            .unwrap()
            .unwrap();
        let nonce = event["connectionNonce"].as_str().unwrap();
        let key = event["requestId"].as_str().unwrap();
        assert!(server
            .prepare_mcp_verification("other-thread", key, nonce)
            .is_err());
        assert!(server
            .prepare_mcp_verification("fixture-thread", key, "old-nonce")
            .is_err());
        assert!(server
            .respond_approval(
                Path::new("."),
                "fixture-thread",
                key,
                nonce,
                json!({"action":"accept"})
            )
            .is_err());

        let plan = server
            .prepare_mcp_verification("fixture-thread", key, nonce)
            .unwrap();
        assert!(plan
            .description()
            .contains("https://example.invalid/verify?state=fixture"));
        assert!(server
            .open_mcp_verification(&plan, |_| Err("browser fixture failed".into()), || Ok(()))
            .is_err());
        let moved = server.open_mcp_verification(
            &plan,
            |_| Ok(()),
            || Err::<(), _>("window switched".into()),
        );
        assert_eq!(moved.unwrap_err(), UNKNOWN);
        assert!(server
            .prepare_mcp_verification("fixture-thread", key, nonce)
            .is_ok());
        server
            .open_mcp_verification(
                &plan,
                |url| {
                    assert_eq!(url.as_str(), "https://example.invalid/verify?state=fixture");
                    assert!(server
                        .open_mcp_verification(&plan, |_| panic!("must not open twice"), || Ok(()))
                        .is_err());
                    Ok(())
                },
                || Ok(()),
            )
            .unwrap();
        assert!(server
            .open_mcp_verification(
                &plan,
                |_| panic!("answered request must not reopen"),
                || Ok(())
            )
            .is_err());
        let ack = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(3), events.recv()).await })
            .unwrap()
            .unwrap();
        assert_eq!(ack["params"]["accepted"], true);
    }
}
