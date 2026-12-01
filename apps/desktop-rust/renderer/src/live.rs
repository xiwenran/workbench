use serde_json::Value;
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

    pub fn apply_history(&mut self, history: &Value) {
        self.ready = true;
        self.history_text.clear();
        for turn in history["turns"].as_array().into_iter().flatten() {
            if let Some(id) = turn["id"].as_str() {
                if matches!(
                    turn["status"].as_str(),
                    Some("completed" | "failed" | "interrupted")
                ) {
                    self.completed.insert(id.to_owned());
                }
            }
            for item in turn["items"].as_array().into_iter().flatten() {
                if item["type"] == "agentMessage" {
                    if let (Some(id), Some(text)) = (item["id"].as_str(), item["text"].as_str()) {
                        self.history_text.insert(id.to_owned(), text.to_owned());
                    }
                }
            }
        }
        self.items
            .retain(|item| !self.completed.contains(&item.turn));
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
                    item.text.push_str(delta);
                } else {
                    self.items.push(LiveItem {
                        id: id.to_owned(),
                        turn: turn.to_owned(),
                        text: delta.to_owned(),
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
