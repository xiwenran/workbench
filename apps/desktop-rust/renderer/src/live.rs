use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

#[derive(Default)]
pub struct Timeline {
    generation: u32,
    epoch: String,
    sequence: u64,
    ready: bool,
    items: Vec<LiveItem>,
    completed: HashSet<String>,
    history_text: HashMap<String, String>,
}

struct LiveItem {
    id: String,
    turn: String,
    text: String,
    finalized: bool,
}

fn final_text(item: &Value) -> Option<&str> {
    if item["type"] != "agentMessage" || item["phase"] != "final_answer" {
        return None;
    }
    item["text"].as_str().filter(|text| !text.trim().is_empty())
}

impl Timeline {
    pub fn accepts(&self, generation: u32, event: &Value) -> bool {
        if self.generation != generation {
            return false;
        }
        let (Some(epoch), Some(sequence)) = (event["epoch"].as_str(), event["sequence"].as_u64())
        else {
            return false;
        };
        event["method"] == "conversation/eventsGap"
            || self.epoch != epoch
            || sequence > self.sequence
    }
    pub fn new(generation: u32) -> Self {
        Self {
            generation,
            ..Self::default()
        }
    }

    pub fn apply_history(&mut self, history: &mut Value) {
        self.ready = true;
        self.history_text.clear();
        for turn in history["turns"].as_array_mut().into_iter().flatten() {
            let Some(id) = turn["id"].as_str().map(str::to_owned) else {
                continue;
            };
            let ended = matches!(
                turn["status"].as_str(),
                Some("completed" | "failed" | "interrupted" | "cancelled")
            );
            let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) else {
                continue;
            };
            if ended {
                self.completed.insert(id.clone());
                // A terminal snapshot can arrive before its final item is visible in history.
                self.items.retain(|live| {
                    if live.turn != id {
                        return true;
                    }
                    if !live.finalized {
                        return false;
                    }
                    let reply = json!({
                        "id": live.id, "type": "agentMessage", "phase": "final_answer", "text": live.text
                    });
                    if let Some(stored) = items.iter_mut().find(|item| item["id"] == live.id) {
                        if stored["type"] != "agentMessage" || final_text(stored).is_some() {
                            return false;
                        }
                        *stored = reply;
                    } else {
                        items.push(reply);
                    }
                    true
                });
            }
            for item in items {
                if item["type"] == "agentMessage" {
                    if let (Some(id), Some(text)) = (item["id"].as_str(), item["text"].as_str()) {
                        self.history_text.insert(id.to_owned(), text.to_owned());
                    }
                }
            }
        }
    }

    pub fn ready(&self) -> bool {
        self.ready
    }

    pub fn receive(&mut self, generation: u32, event: &Value) -> bool {
        if !self.accepts(generation, event) {
            return false;
        }
        let (Some(epoch), Some(sequence)) = (event["epoch"].as_str(), event["sequence"].as_u64())
        else {
            return false;
        };
        let method = event["method"].as_str();
        let gap = method == Some("conversation/eventsGap");
        if gap || self.epoch != epoch {
            self.items.clear();
            self.epoch = epoch.to_owned();
        }
        self.sequence = sequence;
        let params = &event["params"];
        match method {
            Some("conversation/eventsGap" | "conversation/connectionLost" | "conversation/queueStarted" | "conversation/queueFailed") => true,
            Some("turn/completed") => params["turn"]["id"]
                .as_str()
                .is_none_or(|id| !self.completed.contains(id)),
            Some("item/completed") => {
                let item = &params["item"];
                let (Some(turn), Some(id), Some(text)) = (
                    params["turnId"].as_str(),
                    item["id"].as_str(),
                    final_text(item),
                ) else {
                    return false;
                };
                if let Some(live) = self
                    .items
                    .iter_mut()
                    .find(|live| live.turn == turn && live.id == id)
                {
                    live.text = text.to_owned();
                    live.finalized = true;
                } else {
                    self.items.push(LiveItem {
                        id: id.to_owned(),
                        turn: turn.to_owned(),
                        text: text.to_owned(),
                        finalized: true,
                    });
                }
                self.completed.contains(turn)
            }
            Some("item/agentMessage/delta") => {
                let (Some(turn), Some(id), Some(delta)) = (
                    params["turnId"].as_str(),
                    params["itemId"].as_str(),
                    params["delta"].as_str(),
                ) else {
                    return false;
                };
                if self.completed.contains(turn) || delta.is_empty() {
                    return false;
                }
                if let Some(item) = self
                    .items
                    .iter_mut()
                    .find(|item| item.id == id && item.turn == turn)
                {
                    if !item.finalized {
                        item.text.push_str(delta);
                    }
                } else {
                    self.items.push(LiveItem {
                        id: id.to_owned(),
                        turn: turn.to_owned(),
                        text: delta.to_owned(),
                        finalized: false,
                    });
                }
                false
            }
            _ => false,
        }
    }

    pub fn render(&self) -> String {
        let mut output = String::new();
        if !self.ready {
            return output;
        }
        for item in &self.items {
            if self.completed.contains(&item.turn) {
                continue;
            }
            let text = match self.history_text.get(&item.id) {
                Some(history) => item.text.strip_prefix(history).unwrap_or_default(),
                None => &item.text,
            };
            if !text.is_empty() {
                write!(
                    output,
                    "<article class=\"message message--assistant\"><p>{}</p></article>",
                    crate::transcript::escape(text)
                )
                .expect("string formatting");
            }
        }
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn history(turn: &str, items: Value) -> Value {
        json!({"turns":[{"id":turn,"status":"completed","items":items}]})
    }

    fn final_event(sequence: u64, turn: &str) -> Value {
        json!({"epoch":"e","sequence":sequence,"method":"item/completed","params":{
            "turnId":turn,"item":{"id":"reply","type":"agentMessage","phase":"final_answer","text":"本轮结果"}
        }})
    }

    #[test]
    fn terminal_history_keeps_the_live_reply_until_the_saved_reply_arrives() {
        let mut timeline = Timeline::new(1);
        timeline.apply_history(&mut json!({"turns":[]}));
        assert!(!timeline.receive(1, &final_event(1, "turn")));
        assert!(timeline.render().contains("本轮结果"));

        for old in [
            json!([]),
            json!([{"id":"reply","type":"agentMessage","phase":"commentary","text":"先核对"}]),
            json!([{"id":"reply","type":"agentMessage","phase":"final_answer","text":""}]),
        ] {
            let mut snapshot = history("turn", old);
            timeline.apply_history(&mut snapshot);
            assert_eq!(snapshot["turns"][0]["items"].as_array().unwrap().len(), 1);
            assert_eq!(snapshot["turns"][0]["items"][0]["text"], "本轮结果");
            assert!(timeline.render().is_empty());
        }
        let mut saved = history(
            "turn",
            json!([{"id":"reply","type":"agentMessage","phase":"final_answer","text":"已保存的完整结果"}]),
        );
        timeline.apply_history(&mut saved);
        assert_eq!(saved["turns"][0]["items"][0]["text"], "已保存的完整结果");
        assert!(timeline.items.is_empty());
    }

    #[test]
    fn final_event_after_terminal_snapshot_refreshes_its_own_turn() {
        let mut timeline = Timeline::new(1);
        let mut ended = json!({"turns":[
            {"id":"unrelated","status":"completed","items":[]},
            {"id":"turn","status":"completed","items":[]}
        ]});
        timeline.apply_history(&mut ended);
        assert!(timeline.receive(1, &final_event(1, "turn")));
        timeline.apply_history(&mut ended);
        assert_eq!(ended["turns"][0]["items"], json!([]));
        assert_eq!(ended["turns"][1]["items"][0]["text"], "本轮结果");
    }
}
