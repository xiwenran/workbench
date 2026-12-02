use super::{request_key, ChildStdin, ConnectionState};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::Write,
    sync::{mpsc, Arc, Mutex, Weak},
};

pub(crate) const PUBLISHING: &str = "workbench_publishing";
pub(crate) const PRODUCT: &str = "tuyan_product";
pub(crate) const MOBILE: &str = "tuyan_mobile_douyin";
pub(crate) const BROWSER: &str = "tuyan_browser";
pub(crate) const RESEARCH: &str = "tuyan_research";
pub(crate) type Handler =
    Arc<dyn Fn(&Value, &dyn Fn() -> bool) -> Result<Value, String> + Send + Sync>;

#[derive(Default)]
pub(super) struct Registry {
    bindings: HashMap<String, HashMap<&'static str, Bound>>,
}

struct Bound {
    handler: Handler,
    turn: Option<String>,
    once: bool,
}

impl Registry {
    pub(super) fn bind(&mut self, thread: &str, tool: &'static str, handler: Handler) {
        let tools = self.bindings.entry(thread.to_owned()).or_default();
        let turn = tools.get(tool).and_then(|bound| bound.turn.clone());
        tools.insert(
            tool,
            Bound {
                handler,
                turn,
                once: false,
            },
        );
    }

    pub(super) fn bind_once(&mut self, thread: &str, tool: &'static str, handler: Handler) -> bool {
        let tools = self.bindings.entry(thread.into()).or_default();
        if tools.values().any(|bound| bound.turn.is_some()) {
            return false;
        }
        tools.insert(tool, Bound { handler, turn: None, once: true });
        true
    }

    pub(super) fn discard_once(&mut self, thread: &str, tool: &str) {
        if let Some(tools) = self.bindings.get_mut(thread) {
            if tools.get(tool).is_some_and(|bound| bound.once) {
                tools.remove(tool);
            }
            if tools.is_empty() {
                self.bindings.remove(thread);
            }
        }
    }

    pub(super) fn started(&mut self, thread: &str, turn: &str) {
        if crate::conversations::is_thread_id(turn) {
            if let Some(tools) = self.bindings.get_mut(thread) {
                tools.retain(|_, bound| {
                    if bound.once && bound.turn.as_deref().is_some_and(|prior| prior != turn) {
                        return false;
                    }
                    bound.turn = Some(turn.into());
                    true
                });
            }
        }
    }

    pub(super) fn completed(&mut self, thread: &str, turn: &str) {
        if let Some(tools) = self.bindings.get_mut(thread) {
            tools.retain(|_, bound| {
                if bound.turn.as_deref() == Some(turn) {
                    if bound.once {
                        return false;
                    }
                    bound.turn = None;
                }
                true
            });
            if tools.is_empty() {
                self.bindings.remove(thread);
            }
        }
    }

    fn handler(&self, thread: &str, turn: &str, tool: &str) -> Option<Handler> {
        self.bindings
            .get(thread)
            .and_then(|tools| tools.get(tool))
            .filter(|bound| bound.turn.as_deref() == Some(turn))
            .map(|bound| Arc::clone(&bound.handler))
    }
}

pub(super) struct Dispatch {
    work: mpsc::SyncSender<Job>,
    writer: Weak<Mutex<ChildStdin>>,
}

struct Job {
    rpc_id: Value,
    thread: String,
    turn: String,
    tool: String,
    arguments: Value,
}

impl Dispatch {
    pub(super) fn start(
        connection: Arc<Mutex<ConnectionState>>,
        writer: Weak<Mutex<ChildStdin>>,
    ) -> std::io::Result<Self> {
        let (work, queued) = mpsc::sync_channel::<Job>(4);
        let sink = writer.clone();
        std::thread::Builder::new()
            .name("workbench-host-tool".into())
            .spawn(move || {
                while let Ok(work) = queued.recv() {
                    let handler = connection.lock().ok().and_then(|state| {
                        (!state.closed)
                            .then(|| {
                                state
                                    .host_tools
                                    .handler(&work.thread, &work.turn, &work.tool)
                            })
                            .flatten()
                    });
                    let current = || {
                        connection.lock().is_ok_and(|state| {
                            !state.closed
                                && state
                                    .host_tools
                                    .handler(&work.thread, &work.turn, &work.tool)
                                    .is_some()
                        })
                    };
                    let result = match handler {
                        Some(handler) => handler(&work.arguments, &current),
                        None => Err("工具与当前会话回合不匹配".into()),
                    };
                    let result = if current() {
                        result
                    } else {
                        Err("原会话已结束".into())
                    };
                    if work.tool == BROWSER {
                        if let Ok(data) = result {
                            reply_result(&sink, work.rpc_id, browser_result(data));
                        } else {
                            reply(&sink, work.rpc_id, result);
                        }
                    } else {
                        reply(&sink, work.rpc_id, result);
                    }
                }
            })?;
        Ok(Self { work, writer })
    }

    pub(super) fn deliver(&self, state: &ConnectionState, id: Value, params: Value) {
        if request_key(&id).is_none() {
            return;
        }
        let thread = params["threadId"].as_str().unwrap_or_default();
        let turn = params["turnId"].as_str().unwrap_or_default();
        let tool = params["tool"].as_str().unwrap_or_default();
        if !matches!(tool, PUBLISHING | PRODUCT | MOBILE | BROWSER | RESEARCH) {
            reply(&self.writer, id, Err("这个工作台工具尚未接入重写版，未执行请求。".into()));
            return;
        }
        if !params["namespace"].is_null() || state.host_tools.handler(thread, turn, tool).is_none()
            || (tool == BROWSER && !params["callId"].as_str()
                .is_some_and(|id| !id.trim().is_empty() && id.len() <= 200))
        {
            reply(
                &self.writer,
                id,
                Err("此工具只能在原绑定会话的当前回合使用".into()),
            );
            return;
        }
        let job = Job {
            rpc_id: id,
            thread: thread.into(),
            turn: turn.into(),
            tool: tool.into(),
            arguments: params["arguments"].clone(),
        };
        if let Err(error) = self.work.try_send(job) {
            let pending = match error {
                mpsc::TrySendError::Full(job) | mpsc::TrySendError::Disconnected(job) => job,
            };
            reply(
                &self.writer,
                pending.rpc_id,
                Err("工作台查询暂忙，请稍后重试".into()),
            );
        }
    }
}

fn reply(writer: &Weak<Mutex<ChildStdin>>, id: Value, result: Result<Value, String>) {
    let (mut success, mut text) = match result {
        Ok(data) => (true, data.to_string()),
        Err(message) => (false, message),
    };
    if text.len() > 96 * 1024 {
        success = false;
        text = "查询结果过大，请缩小范围后重试。".into();
    }
    reply_result(writer, id, json!({"success":success,"contentItems":[{"type":"inputText","text":text}]}));
}

fn reply_result(writer: &Weak<Mutex<ChildStdin>>, id: Value, result: Value) {
    let Some(writer) = writer.upgrade() else { return };
    let Ok(mut pipe) = writer.lock() else { return };
    let response = json!({"id":id,"result":result});
    let _ = writeln!(pipe, "{response}");
}

fn browser_result(result: Value) -> Value {
    let mut text_left = 128 * 1024;
    let mut image_left = 4_000_000;
    let mut items = Vec::new();
    for part in result["content"].as_array().into_iter().flatten().take(22) {
        match part["type"].as_str() {
            Some("text") => {
                if let Some(text) = part["text"].as_str().filter(|text| text.len() <= text_left) {
                    text_left -= text.len();
                    items.push(json!({"type":"inputText","text":text}));
                }
            }
            Some("image") => {
                if let (Some(mime @ ("image/png" | "image/jpeg" | "image/webp")), Some(data)) =
                    (part["mimeType"].as_str(), part["data"].as_str().filter(|data| {
                        !data.is_empty() && data.len() <= image_left && data.bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
                    }))
                {
                    image_left -= data.len();
                    items.push(json!({"type":"inputImage","imageUrl":format!("data:{mime};base64,{data}")}));
                }
            }
            _ => {}
        }
    }
    if items.is_empty() {
        return json!({"success":false,"contentItems":[{"type":"inputText","text":"网页结果格式无效。"}]});
    }
    json!({"success":result["isError"] != true,"contentItems":items})
}

#[cfg(test)]
#[test]
fn netdisk_tool_requires_its_declared_thread_and_active_turn() {
    let thread = "00000000-0000-4000-8000-000000000021";
    let turn = "00000000-0000-4000-8000-000000000022";
    let other = "00000000-0000-4000-8000-000000000023";
    let mut registry = Registry::default();
    registry.bind(thread, PRODUCT, Arc::new(|_, _| Ok(json!({}))));
    assert!(registry.bind_once(thread, BROWSER, Arc::new(|_, _| Ok(json!({})))));
    assert!(registry.handler(thread, turn, PRODUCT).is_none());
    registry.started(thread, turn);
    assert!(registry.handler(thread, turn, PRODUCT).is_some());
    assert!(registry.handler(thread, turn, BROWSER).is_some());
    assert!(registry.handler(thread, turn, PUBLISHING).is_none());
    assert!(registry.handler(other, turn, PRODUCT).is_none());
    assert!(registry.handler(thread, other, PRODUCT).is_none());
    registry.completed(thread, turn);
    assert!(registry.handler(thread, turn, PRODUCT).is_none());
    registry.started(thread, other);
    assert!(registry.handler(thread, other, PRODUCT).is_some());
    assert!(registry.handler(thread, other, BROWSER).is_none());
}
