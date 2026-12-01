use super::{public_history_item, public_value};
use crate::conversation_text::ProtocolFilter;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use tokio::sync::broadcast;

const LIMIT: usize = 100;

#[derive(Default)]
pub struct Journal {
    sequence: u64,
    evicted: u64,
    events: VecDeque<Value>,
    text_filters: HashMap<(String, String, String), ProtocolFilter>,
    replay_turns: HashMap<String, ReplayOrder>,
    resolved_answers: VecDeque<(String, String, String)>,
}

#[derive(Default)]
struct ReplayOrder {
    turn: String,
    progress: Vec<String>,
    compactions: Vec<String>,
}

pub struct Subscription {
    thread: String,
    initial: VecDeque<Value>,
    receiver: broadcast::Receiver<Value>,
    app_data: Option<PathBuf>,
}

impl Journal {
    pub fn sequence(&self) -> u64 {
        self.sequence
    }

    pub fn completed(&self, thread: &str, turn: &str) -> bool {
        self.events.iter().rev().any(|event| event["method"] == "turn/completed"
            && event["params"]["threadId"] == thread && event["params"]["turn"]["id"] == turn)
    }

    pub fn record_answer(&mut self, thread: &Value, turn: &str, request: &str) {
        let Some(thread) = thread.as_str() else { return };
        if self.resolved_answers.len() == LIMIT {
            self.resolved_answers.pop_front();
        }
        self.resolved_answers.push_back((thread.to_owned(), turn.to_owned(), request.to_owned()));
    }

    pub fn answered(&self, thread: &str, turn: &str, request: &str) -> bool {
        self.resolved_answers.iter().any(|(owner, active, id)| owner == thread && active == turn && id == request)
    }

    pub fn record(&mut self, event: &mut Value, epoch: &str) {
        if !event["params"]["threadId"].is_string() {
            return;
        }
        self.filter_text(event);
        self.index_replay_item(event);
        let Some(public) = projection(event) else {
            return;
        };
        self.sequence += 1;
        event["epoch"] = epoch.into();
        event["sequence"] = self.sequence.into();
        event["eventId"] = format!("{epoch}:{}", self.sequence).into();
        // Still-pending requests are supplied by the snapshot, independent of the replay window.
        if event["requestId"].is_string() {
            return;
        }
        let mut public = public;
        for key in ["epoch", "sequence", "eventId"] {
            public[key] = event[key].clone();
        }
        if self.events.len() == LIMIT {
            self.evicted = self
                .events
                .pop_front()
                .and_then(|event| event["sequence"].as_u64())
                .unwrap_or(self.evicted);
        }
        self.events.push_back(public);
    }

    fn index_replay_item(&mut self, event: &mut Value) {
        let params = &event["params"];
        let (Some(thread), Some(turn)) = (params["threadId"].as_str(),
            params["turnId"].as_str().or_else(|| params["turn"]["id"].as_str())) else { return; };
        match event["method"].as_str() {
            Some("turn/started") => {
                if self.replay_turns.len() < 256 || self.replay_turns.contains_key(thread) {
                    let order = self.replay_turns.entry(thread.to_owned()).or_default();
                    if order.turn != turn { *order = ReplayOrder { turn: turn.to_owned(), ..ReplayOrder::default() }; }
                }
                return;
            }
            Some("turn/completed") => {
                if self.replay_turns.get(thread).is_some_and(|order| order.turn == turn) {
                    self.replay_turns.remove(thread);
                }
                return;
            }
            Some("item/started" | "item/completed") => {},
            _ => return,
        }
        let Some(order) = self.replay_turns.get_mut(thread).filter(|order| order.turn == turn) else { return; };
        let item = &params["item"];
        let list = match item["type"].as_str() {
            Some("agentMessage") if item["phase"] == "commentary" && event["method"] == "item/completed" => &mut order.progress,
            Some("contextCompaction") => &mut order.compactions,
            _ => return,
        };
        let Some(id) = item["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 512) else { return; };
        let index = if let Some(index) = list.iter().position(|known| known == id) {
            index
        } else if list.len() < 1024 {
            list.push(id.to_owned());
            list.len() - 1
        } else {
            return;
        };
        event["params"]["timelineReplayIndex"] = index.into();
    }

    fn filter_text(&mut self, event: &mut Value) {
        let params = &event["params"];
        let (Some(thread), Some(turn)) = (
            params["threadId"].as_str(),
            params["turnId"]
                .as_str()
                .or_else(|| params["turn"]["id"].as_str()),
        ) else {
            if event["method"] == "item/agentMessage/delta" && event["params"].is_object() {
                event["params"]["delta"] = "".into();
            }
            return;
        };
        match event["method"].as_str() {
            Some("item/agentMessage/delta") => {
                let (Some(item), Some(delta)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                else {
                    event["params"]["delta"] = "".into();
                    return;
                };
                let key = (thread.to_owned(), turn.to_owned(), item.to_owned());
                if self.text_filters.len() < 256 || self.text_filters.contains_key(&key) {
                    event["params"]["delta"] =
                        self.text_filters.entry(key).or_default().push(delta).into();
                } else {
                    event["params"]["delta"] = "".into();
                }
            }
            Some("turn/completed") => self
                .text_filters
                .retain(|(owner, active, _), _| owner != thread || active != turn),
            _ => (),
        }
    }

    pub fn subscription(
        &self,
        thread: &str,
        epoch: &str,
        after: Option<&str>,
        paged_history: bool,
        requests: Vec<Value>,
        receiver: broadcast::Receiver<Value>,
        app_data: Option<PathBuf>,
    ) -> Subscription {
        let mut initial = VecDeque::new();
        let cursor = after.map(|cursor| {
            cursor
                .split_once(':')
                .and_then(|(saved_epoch, sequence)| {
                    (epoch == saved_epoch)
                        .then_some(sequence)?
                        .parse::<u64>()
                        .ok()
                })
                .filter(|sequence| (self.evicted..=self.sequence).contains(sequence))
        });
        if cursor == Some(None) {
            let earliest = self
                .events
                .iter()
                .find(|event| event["params"]["threadId"] == thread)
                .and_then(|event| event["sequence"].as_u64())
                .unwrap_or(self.sequence);
            initial.push_back(json!({"method":"conversation/eventsGap","params":{"threadId":thread,"reloadRecent":true,
                "currentEpoch":epoch,"earliest":earliest,"latest":self.sequence},
                "eventId":format!("{epoch}:{}", self.sequence),"epoch":epoch,"sequence":self.sequence}));
        } else {
            let completed: HashSet<_> = if paged_history && after.is_none() {
                self.events.iter().filter(|event| event["method"] == "turn/completed" && event["params"]["threadId"] == thread)
                    .filter_map(|event| event["params"]["turn"]["id"].as_str()).collect()
            } else {
                HashSet::new()
            };
            let after = cursor.flatten().unwrap_or(0);
            initial.extend(
                self.events
                    .iter()
                    .filter(|event| {
                        event["params"]["threadId"] == thread
                            && event["params"]["turnId"].as_str().or_else(|| event["params"]["turn"]["id"].as_str())
                                .is_none_or(|id| !completed.contains(id))
                            && event["sequence"]
                                .as_u64()
                                .is_some_and(|sequence| sequence > after)
                    })
                    .cloned(),
            );
        }
        initial.push_back(json!({"method":"conversation/approvalSnapshot","params":{"threadId":thread,"requests":requests}}));
        Subscription {
            thread: thread.to_owned(),
            initial,
            receiver,
            app_data,
        }
    }
}

#[test]
fn resolved_answers_require_the_original_request_turn_and_thread() {
    let mut log = Journal::default();
    log.record_answer(&json!("thread-a"), "turn-a", "request-a");
    assert!(log.answered("thread-a", "turn-a", "request-a"));
    assert!(!log.answered("thread-b", "turn-a", "request-a"));
    assert!(!log.answered("thread-a", "turn-b", "request-a"));
    assert!(!log.answered("thread-a", "turn-a", "request-b"));
}

#[test]
fn replay_order_survives_eviction_without_aliasing_a_later_item() {
    let mut log = Journal::default();
    let mut start = json!({"method":"turn/started","params":{"threadId":"thread","turn":{"id":"turn"}}});
    log.record(&mut start, "clock");
    let item = |id| json!({"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"id":id,"type":"agentMessage","phase":"commentary","text":"同一句话"}}});
    let mut first = item("first");
    log.record(&mut first, "clock");
    for _ in 0..=LIMIT {
        log.record(&mut json!({"method":"thread/tokenUsage/updated","params":{"threadId":"thread"}}), "clock");
    }
    assert!(!log.events.iter().any(|row| row["method"] == "turn/started"));
    let mut second = item("second");
    log.record(&mut second, "clock");
    assert_eq!(first["params"]["timelineReplayIndex"], 0);
    assert_eq!(second["params"]["timelineReplayIndex"], 1);
}

impl Subscription {
    pub async fn next(&mut self) -> Option<String> {
        if let Some(event) = self.initial.pop_front() {
            return Some(frame(event));
        }
        let timeout = tokio::time::sleep(std::time::Duration::from_secs(15));
        tokio::pin!(timeout);
        loop {
            tokio::select! {
                event = self.receiver.recv() => {
                    let event = event.ok()?; // A lagged client reconnects using its last delivered id.
                    if event.is_null() { return None; }
                    if event["params"]["threadId"] == self.thread && event["eventId"].is_string() {
                        if let Some(mut display) = projection(&event) {
                            if let Some(root) = self.app_data.as_ref().filter(|_| has_write_preview(&event)) {
                                let root = root.clone();
                                display = tokio::task::spawn_blocking(move || {
                                    super::approval_preview::hydrate(&root, &event["params"], &mut display["params"]);
                                    display
                                }).await.ok()?;
                            }
                            return Some(frame(display));
                        }
                    }
                }
                _ = &mut timeout => return Some("event: keepalive\ndata: {}\n\n".into()),
            }
        }
    }
}

fn projection(event: &Value) -> Option<Value> {
    let method = event["method"].as_str()?;
    let params = &event["params"];
    if event["requestId"].is_string() && !visible_request(method) {
        return None;
    }
    let mut display = event.clone();
    display["params"] = public_value(params, 0);
    project_approval_url(method, params, &mut display["params"]);
    if params["item"]["type"] == "userMessage" {
        display["params"]["item"] = public_history_item(&params["item"]);
    }
    if params["item"]["type"] == "agentMessage" {
        if let Some(text) = display["params"]["item"]["text"].as_str() {
            display["params"]["item"]["text"] = ProtocolFilter::default().push(text).into();
        }
    }
    if matches!(
        params["item"]["type"].as_str(),
        Some("imageGeneration" | "imageView")
    ) {
        if let Some(item) = display["params"]["item"].as_object_mut() {
            item.remove("path");
            item.remove("result");
            item.insert("mediaStatus".into(), "unavailable".into());
        }
    }
    Some(display)
}

pub fn snapshot_request(
    root: &Path,
    id: &str,
    nonce: &str,
    method: &str,
    params: &Value,
) -> Option<Value> {
    if !visible_request(method) {
        return None;
    }
    let mut display = public_value(params, 0);
    project_approval_url(method, params, &mut display);
    if method == "item/tool/requestUserInput" {
        super::approval_preview::hydrate(root, params, &mut display);
    }
    Some(json!({"requestId":id,"connectionNonce":nonce,"method":method,"params":display}))
}

fn project_approval_url(method: &str, raw: &Value, display: &mut Value) {
    use super::approvals::{verification_host, verification_url, MCP_ELICITATION};
    if method == MCP_ELICITATION && raw["mode"] == "url" {
        if let Some(fields) = display.as_object_mut() {
            fields.remove("url");
            fields.remove("verificationHost");
            if let Some(url) = verification_url(raw) {
                fields.insert("verificationHost".into(), verification_host(&url).into());
            }
        }
    }
}

fn has_write_preview(event: &Value) -> bool {
    event["method"] == "item/tool/requestUserInput"
        && event["requestId"].is_string()
        && event["params"]["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|question| {
                question["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("echo_write_"))
            })
}

fn visible_request(method: &str) -> bool {
    match method {
        "item/tool/requestUserInput"
        | "item/commandExecution/requestApproval"
        | "item/fileChange/requestApproval"
        | "item/permissions/requestApproval"
        | "mcpServer/elicitation/request"
        | "applyPatchApproval"
        | "execCommandApproval" => true,
        _ => false,
    }
}

fn frame(event: Value) -> String {
    let mut result = String::new();
    if event["method"] == "conversation/eventsGap" {
        result.push_str("event: gap\n");
    }
    if let Some(id) = event["eventId"].as_str() {
        result.push_str(&format!("id: {id}\n"));
    }
    result.push_str(&format!("data: {event}\n\n"));
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_user_message_hides_workbench_context() {
        let context = format!(
            "Echo 管线只读入口（当前回合，新旧聊天共用）：本人输入 SHA-256={}。内部参数",
            "a".repeat(64),
        );
        let event = json!({"method":"item/started","params":{"item":{
            "type":"userMessage","id":"input","content":[
                {"type":"text","text":"补充信息"},
                {"type":"text","text":context},
            ],
        }}});
        let visible = projection(&event).unwrap();
        assert_eq!(visible["params"]["item"]["content"], json!([{"type":"text","text":"补充信息"}]));
    }

    #[test]
    fn mcp_verification_projects_the_host_for_live_and_restored_approval() {
        let method = super::super::approvals::MCP_ELICITATION;
        let mut params = json!({"threadId":"fixture-thread","mode":"url","elicitationId":"fixture",
            "url":"https://example.invalid/verify?state=fixture","verificationHost":"spoof.invalid"});
        let live = projection(&json!({"method":method,"requestId":"test","params":params})).unwrap();
        let restored = snapshot_request(Path::new("."), "test", "nonce", method, &params).unwrap();
        for view in [live, restored] {
            assert_eq!(view["params"]["verificationHost"], "example.invalid");
            assert!(view["params"].get("url").is_none());
        }
        for invalid in ["file:///tmp/file", "javascript:void(0)", "http://example.invalid/", "https://label@example.invalid/", "https://example.invalid/\n"] {
            params["url"] = invalid.into();
            let restored = snapshot_request(Path::new("."), "test", "nonce", method, &params).unwrap();
            assert!(restored["params"].get("verificationHost").is_none());
        }
    }

    #[tokio::test]
    async fn replay_is_thread_scoped_and_reports_evicted_cursors() {
        let mut journal = Journal::default();
        let (sender, _) = broadcast::channel(1);
        for index in 0..=LIMIT {
            let thread = if index % 2 == 0 { "first" } else { "second" };
            let mut event = json!({"method":"item/completed","params":{"threadId":thread,"item":{"type":"imageView","path":"private","result":"private"}}});
            journal.record(&mut event, "epoch");
        }
        let mut stale = journal.subscription(
            "first",
            "epoch",
            Some("epoch:0"),
            false,
            vec![],
            sender.subscribe(),
            None,
        );
        assert!(stale.next().await.unwrap().starts_with("event: gap\n"));
        let mut replay = journal.subscription(
            "first",
            "epoch",
            Some("epoch:99"),
            false,
            vec![],
            sender.subscribe(),
            None,
        );
        let event = replay.next().await.unwrap();
        assert!(event.contains("id: epoch:101") && event.contains("\"threadId\":\"first\""));
        assert!(!event.contains("private"));
        assert!(replay
            .next()
            .await
            .unwrap()
            .contains("conversation/approvalSnapshot"));
    }

    #[tokio::test]
    async fn replay_for_paged_history_preserves_the_in_progress_turn_and_reconnect_cursor() {
        let mut journal = Journal::default();
        let (sender, _) = broadcast::channel(1);
        for mut event in [
            json!({"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"earlier","itemId":"old","delta":"旧输出"}}),
            json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"earlier"}}}),
            json!({"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"active","itemId":"new","delta":"正在输出"}}),
        ] {
            journal.record(&mut event, "epoch");
        }
        let mut initial = journal.subscription("thread", "epoch", None, true, vec![], sender.subscribe(), None);
        assert!(initial.next().await.unwrap().contains("正在输出"));
        assert!(initial.next().await.unwrap().contains("conversation/approvalSnapshot"));
        let mut reconnect = journal.subscription("thread", "epoch", Some("epoch:1"), true, vec![], sender.subscribe(), None);
        assert!(reconnect.next().await.unwrap().contains("turn/completed"));
    }
}
