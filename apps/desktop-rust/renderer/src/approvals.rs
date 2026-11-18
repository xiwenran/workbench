use crate::approval_forms::{self, MCP, QUESTION};
use crate::transcript::{escape, url_value};
use serde_json::{json, Value};
use std::fmt::Write;

#[derive(Default)]
pub struct Approvals {
    generation: u32,
    entries: Vec<Entry>,
    next_key: u32,
}

struct Entry {
    key: u32,
    id: String,
    nonce: String,
    method: String,
    params: Value,
    submission: Option<u32>,
    error: Option<String>,
}

impl Approvals {
    pub fn new(generation: u32) -> Self {
        Self {
            generation,
            ..Self::default()
        }
    }

    pub fn receive(&mut self, generation: u32, event: &Value) -> bool {
        if self.generation != generation {
            return false;
        }
        let nonce = event["connectionNonce"].as_str();
        match event["method"].as_str() {
            Some("conversation/approvalSnapshot") => {
                let Some(requests) = event["params"]["requests"].as_array() else {
                    return false;
                };
                self.entries.retain(|entry| {
                    requests.iter().any(|request| {
                        request["requestId"] == entry.id
                            && request["connectionNonce"] == entry.nonce
                    })
                });
                for request in requests {
                    self.insert(request);
                }
                true
            }
            Some("conversation/eventsGap") => {
                self.entries.clear();
                true
            }
            Some("conversation/connectionLost") => {
                self.entries
                    .retain(|entry| Some(entry.nonce.as_str()) != nonce);
                true
            }
            Some("serverRequest/resolved" | "conversation/approvalExpired") => {
                let id = &event["params"]["requestId"];
                self.entries.retain(|entry| {
                    Some(entry.nonce.as_str()) != nonce
                        || !(id == &entry.id
                            || id.as_number().is_some_and(|id| id.to_string() == entry.id))
                });
                true
            }
            _ => self.insert(event),
        }
    }

    fn insert(&mut self, event: &Value) -> bool {
        let (Some(id), Some(nonce), Some(method)) = (
            event["requestId"].as_str(),
            event["connectionNonce"].as_str(),
            event["method"].as_str(),
        ) else {
            return false;
        };
        if !matches!(
            method,
            QUESTION
                | MCP
                | "item/commandExecution/requestApproval"
                | "item/fileChange/requestApproval"
                | "execCommandApproval"
                | "applyPatchApproval"
                | "item/permissions/requestApproval"
        ) || self
            .entries
            .iter()
            .any(|entry| entry.id == id && entry.nonce == nonce)
        {
            return false;
        }
        self.next_key += 1;
        self.entries.push(Entry {
            key: self.next_key,
            id: id.to_owned(),
            nonce: nonce.to_owned(),
            method: method.to_owned(),
            params: event["params"].clone(),
            submission: None,
            error: None,
        });
        true
    }

    pub fn submit(
        &mut self,
        thread: &str,
        generation: u32,
        key: u32,
        accept: bool,
        request: u32,
    ) -> Option<(String, String)> {
        if self.generation != generation {
            return None;
        }
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| entry.key == key && entry.submission.is_none())?;
        let reply = entry.reply(accept)?;
        Some(entry.begin_submission(thread, request, reply))
    }

    pub fn submit_form(
        &mut self,
        thread: &str,
        generation: u32,
        key: u32,
        fields: &Value,
        request: u32,
    ) -> Option<(String, String)> {
        if self.generation != generation {
            return None;
        }
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| entry.key == key && entry.submission.is_none())?;
        if !matches!(entry.method.as_str(), QUESTION | MCP) {
            return None;
        }
        let Some(mut reply) = approval_forms::answer(&entry.method, &entry.params, fields) else {
            entry.error = Some("请核对各项回答后再提交。".into());
            return None;
        };
        if let Err(error) =
            crate::approval_validation::validate(&entry.method, &entry.params, &reply)
        {
            entry.error = Some(error.into());
            return None;
        }
        reply["connectionNonce"] = entry.nonce.as_str().into();
        Some(entry.begin_submission(thread, request, reply))
    }

    pub fn finish(&mut self, request: u32, success: bool, error: &str) -> bool {
        let Some(index) = self
            .entries
            .iter()
            .position(|entry| entry.submission == Some(request))
        else {
            return false;
        };
        if success {
            self.entries.remove(index);
        } else {
            self.entries[index].submission = None;
            self.entries[index].error = Some(error.to_owned());
        }
        true
    }

    pub fn render(&self) -> String {
        let mut html = String::new();
        for entry in &self.entries {
            if matches!(entry.method.as_str(), QUESTION | MCP) {
                entry.render_form(&mut html, self.generation);
                continue;
            }
            entry.render_decision(&mut html, self.generation);
        }
        html
    }
}

impl Entry {
    fn begin_submission(&mut self, thread: &str, request: u32, reply: Value) -> (String, String) {
        self.submission = Some(request);
        self.error = None;
        let path = format!(
            "/api/conversations/{thread}/approvals/{}",
            url_value(&self.id)
        );
        (path, reply.to_string())
    }

    fn render_decision(&self, html: &mut String, generation: u32) {
        let entry = self;
        let title = match entry.method.as_str() {
            "item/fileChange/requestApproval" | "applyPatchApproval" => "确认文件修改",
            "item/permissions/requestApproval" => "确认权限范围",
            _ => "确认执行命令",
        };
        write!(html, "<section class=\"approval-card\" aria-label=\"{title}\"><strong>{title}</strong><pre>{}</pre>",
                escape(&serde_json::to_string_pretty(&entry.params).expect("JSON value"))).unwrap();
        for (accept, label) in [(false, "拒绝"), (true, "批准本次")] {
            if entry.reply(accept).is_none() {
                continue;
            }
            let disabled = if entry.submission.is_some() {
                " disabled"
            } else {
                ""
            };
            write!(html, "<button type=\"button\" data-approval=\"{}\" data-generation=\"{generation}\" data-accept=\"{}\"{disabled}>{label}</button>", entry.key, u8::from(accept)).unwrap();
        }
        if let Some(error) = &entry.error {
            write!(html, "<p role=\"alert\">{}</p>", escape(error)).unwrap();
        }
        html.push_str("</section>");
    }

    fn render_form(&self, html: &mut String, generation: u32) {
        let title = if self.method == QUESTION {
            "回答问题"
        } else {
            "工具请求填写信息"
        };
        let disabled = if self.submission.is_some() {
            " disabled"
        } else {
            ""
        };
        write!(html,"<section class=\"approval-card\" aria-label=\"{title}\"><strong>{title}</strong><form data-approval-form=\"{}\" data-generation=\"{generation}\"><fieldset{disabled}>",self.key).unwrap();
        if self.method == MCP {
            if let Some(server) = self.params["serverName"]
                .as_str()
                .filter(|name| !name.is_empty())
            {
                write!(html, "<p>{}</p>", escape(server)).unwrap();
            }
            if let Some(message) = self.params["message"]
                .as_str()
                .or_else(|| self.params["description"].as_str())
            {
                write!(html, "<p>{}</p>", escape(message)).unwrap();
            }
        }
        if let Some(fields) = approval_forms::fields(&self.method, &self.params) {
            html.push_str(&fields);
            let submit = if self.method == QUESTION {
                "提交回答"
            } else {
                "提交信息"
            };
            write!(html, "<button type=\"submit\">{submit}</button>").unwrap();
        } else {
            html.push_str("<p>此请求无法在当前界面填写。</p>");
        }
        if self.method == MCP {
            write!(html,"<button type=\"button\" data-approval=\"{}\" data-generation=\"{generation}\" data-accept=\"0\"{disabled}>取消请求</button>",self.key).unwrap();
        }
        if let Some(error) = &self.error {
            write!(html, "<p role=\"alert\">{}</p>", escape(error)).unwrap();
        }
        html.push_str("</fieldset></form></section>");
    }

    fn reply(&self, accept: bool) -> Option<Value> {
        if self.method == QUESTION {
            return None;
        }
        if self.method == MCP {
            return (!accept).then(|| json!({"connectionNonce":self.nonce,"action":"cancel"}));
        }
        if self.method == "item/permissions/requestApproval" {
            let permissions = if accept {
                Value::Object(self.params["permissions"].as_object()?.clone())
            } else {
                json!({})
            };
            return Some(
                json!({"connectionNonce":self.nonce,"permissions":permissions,"scope":"turn"}),
            );
        }
        let legacy = matches!(
            self.method.as_str(),
            "execCommandApproval" | "applyPatchApproval"
        );
        let decision = match (legacy, accept) {
            (false, false) => "decline",
            (false, true) => "accept",
            (true, false) => "abort",
            (true, true) => "approved",
        };
        if accept
            && self.params["availableDecisions"]
                .as_array()
                .is_some_and(|decisions| !decisions.iter().any(|value| value == decision))
        {
            return None;
        }
        Some(json!({"connectionNonce":self.nonce,"decision":decision}))
    }
}
