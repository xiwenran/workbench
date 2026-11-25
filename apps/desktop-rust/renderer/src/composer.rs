use serde_json::Value;
use std::collections::HashMap;
use crate::model_choice;

#[derive(Default)]
pub struct Composer {
    pub(super) creating: Option<CreateRequest>,
    pub selection: u32,
    drafts: HashMap<String, Draft>,
    pub loaded: bool,
    pub load_failed: bool,
    catalogue: Value,
    preference: Value,
}

pub(super) struct CreateRequest {
    pub id: u32,
    pub selection: u32,
    pub worktree: bool,
    pub writable: bool,
    pub automatic: bool,
}

#[derive(Default)]
pub struct Draft {
    pub enabled: bool,
    pub workspace_write: bool,
    pub workspace_auto_review: bool,
    pub text_only: bool,
    pub project_linked: bool,
    pub legacy_policy: Value,
    pub legacy_notice: String,
    legacy_refreshing: bool,
    pub busy: bool,
    compacting: bool,
    compact_request: Option<u32>,
    has_turns: bool,
    owned: Option<(String, bool)>,
    stopping: Option<(u32, String)>,
    pub text: String,
    pub error: String,
    pub attachments: Vec<Value>,
    pub preview_tokens: HashMap<String, String>,
    request: Option<u32>,
    submission: Option<Submission>,
    queue: Value,
    cancelling: Option<(u32, Value)>,
    cancel_retry: Option<Value>,
    cancelled_draft: Option<Value>,
    restored_queue: Option<Value>,
    acknowledged_queue: Option<String>,
    persisted: String,
    touched: bool,
    persisted_attachments: Vec<Value>,
    attachments_touched: bool,
    execution: Value,
    persisted_execution: Value,
    execution_touched: bool,
    saving: Option<DraftSave>,
    pub save_error: String,
}

struct DraftSave {
    request: u32,
    text: String,
    attachments: Option<Vec<Value>>,
    execution: Option<Value>,
}

struct Submission {
    id: String,
    target: Option<String>,
    queue: bool,
    policy_key: Option<String>,
    execution: Option<Value>,
}

impl Composer {
    pub fn update_models(&mut self, state: &Value) {
        self.catalogue = state["models"].clone();
        self.preference = state["preference"].clone();
    }

    fn execution(&self, draft: &Draft) -> Option<Value> {
        if !draft.enabled || !draft.legacy_policy.is_null() {
            return None;
        }
        if let Some(pending) = &draft.submission {
            if let Some(selection) = &pending.execution {
                return Some(selection.clone());
            }
        }
        draft.execution["model"].as_str()
            .and_then(|model| model_choice::resolve(&self.catalogue, model, draft.execution["effort"].as_str()))
            .or_else(|| model_choice::preferred(&self.catalogue, &self.preference))
    }

    pub fn execution_state(&self, draft: &Draft) -> Option<Value> {
        Some(serde_json::json!({
            "models":self.catalogue,
            "selected":self.execution(draft)?,
            "disabled":!self.loaded || !draft.can_choose_execution()
        }))
    }

    pub fn select_execution(&mut self, id: &str, value: &Value) {
        if !self.loaded || value["selection"] != self.selection {
            return;
        }
        let Some(model) = value["model"].as_str() else { return; };
        let Some(draft) = self.drafts.get_mut(id).filter(|draft| draft.can_choose_execution()) else { return; };
        if let Some(selection) = model_choice::resolve(&self.catalogue, model, value["effort"].as_str()) {
            draft.execution = selection;
            draft.execution_touched = true;
            draft.save_error.clear();
        }
    }

    pub fn get(&self, id: &str) -> Option<&Draft> {
        self.drafts.get(id)
    }

    pub fn update(&mut self, id: &str, history: &Value) {
        let draft = self.drafts.entry(id.into()).or_default();
        draft.text_only = history["link"]["rustWechatAnalysis"] == true || history["legacyWechatTextOnly"] == true;
        draft.legacy_policy = history["legacySendPolicy"].clone();
        draft.legacy_refreshing = false;
        draft.legacy_notice = match history["legacySendUnavailable"].as_str() {
            Some(_) if history["link"]["hostTaskTools"] == 1 => {
                "此会话绑定的工作台工具尚未接入重写版，可在上一版继续。".into()
            }
            reason => reason.unwrap_or_default().into(),
        };
        draft.workspace_write = history["link"]["rustWorkspaceWrite"].is_object();
        draft.workspace_auto_review = draft.workspace_write && history["link"]["rustApprovalMode"] == "auto";
        draft.enabled = history["link"]["rustReadOnly"] == true || draft.workspace_write
            || history["legacyWechatTextOnly"] == true || draft.legacy_policy["key"].is_string();
        draft.project_linked = history["link"]["projectId"].as_str().is_some_and(crate::thread_id);
        let status = &history["thread"]["status"];
        draft.compacting = history["compacting"] == true;
        draft.busy = status == "active" || status["type"] == "active" || draft.compacting;
        draft.has_turns = history["turns"]
            .as_array()
            .is_some_and(|turns| !turns.is_empty());
        draft.owned = history["ownedTurn"]["id"]
            .as_str()
            .filter(|id| draft.busy && crate::thread_id(id))
            .map(|id| (id.into(), history["ownedTurn"]["canSteer"] == true));
        draft.queue = history["turnQueue"].clone();
        if self.loaded {
            draft.reconcile_cancelled_queue();
        }
    }

    pub fn change_attachments(&mut self, id: &str, action: &Value) {
        if !self.loaded {
            return;
        }
        let Some(draft) = self.drafts.get_mut(id).filter(|draft| draft.can_send() && !draft.text_only) else {
            return;
        };
        if let Some(message) = action["error"].as_str() {
            draft.error = message.into();
            return;
        }
        if let Some(index) = action["remove"]
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .filter(|index| *index < draft.attachments.len())
        {
            draft.attachments.remove(index);
        } else if let Some(incoming) = action["files"].as_array() {
            let mut merged = draft.attachments.clone();
            let mut tokens = Vec::new();
            for file in incoming.iter().filter(|item| {
                item["path"].is_string()
                    && item["name"].is_string()
                    && matches!(item["type"].as_str(), Some("localImage" | "mention" | "skill" | "projectReference"))
            }) {
                if file["type"] == "projectReference" {
                    if draft.project_linked && file["projectId"].is_string() && file["sourceSha256"].is_string() {
                        let reference = serde_json::json!({"path":file["path"],"name":file["name"],
                            "type":"projectReference","projectId":file["projectId"],"sourceSha256":file["sourceSha256"]});
                        if let Some(existing) = merged.iter_mut().find(|item| item["type"] == "projectReference") {
                            *existing = reference;
                        } else {
                            merged.push(reference);
                        }
                    }
                    continue;
                }
                if !merged
                    .iter()
                    .any(|item| item["path"] == file["path"] && item["type"] == file["type"])
                {
                    merged.push(serde_json::json!({"path":file["path"],"name":file["name"],"type":file["type"]}));
                }
                if file["type"] == "localImage" {
                    if let Some(token) = file["previewToken"]
                        .as_str()
                        .filter(|token| crate::thread_id(token))
                    {
                        tokens.push((
                            file["path"].as_str().unwrap_or_default().to_owned(),
                            token.to_owned(),
                        ));
                    }
                }
            }
            if merged.len() > 16 {
                draft.error = "一条消息最多可附加 16 项。".into();
                return;
            }
            draft.preview_tokens.extend(tokens);
            if merged == draft.attachments {
                return;
            }
            draft.attachments = merged;
        } else {
            return;
        }
        draft.error.clear();
        draft.submission = None;
        draft.attachments_touched = true;
        draft.save_error.clear();
    }

    pub fn set_text(&mut self, id: &str, text: &str) {
        if let Some(draft) = self
            .drafts
            .get_mut(id)
            .filter(|draft| draft.enabled && draft.request.is_none() && draft.cancelling.is_none())
        {
            if draft.text != text {
                draft.text = text.into();
                draft.submission = None;
                draft.touched = true;
                draft.save_error.clear();
            }
        }
    }

    pub fn send(
        &mut self,
        id: &str,
        proposed_submission: &str,
        request: u32,
        queue: bool,
    ) -> Option<(&'static str, Value)> {
        if !self.loaded {
            return None;
        }
        let execution = self.drafts.get(id).and_then(|draft| self.execution(draft));
        let draft = self.drafts.get_mut(id).filter(|draft| draft.can_send())?;
        if draft.text.trim().is_empty() && (queue || draft.text_only || draft.attachments.is_empty()) {
            return None;
        }
        let target = draft
            .owned
            .as_ref()
            .filter(|(_, can_steer)| *can_steer)
            .map(|(turn, _)| turn.clone());
        if queue && draft.submission.is_none() && !draft.can_queue() {
            return None;
        }
        draft.request = Some(request);
        draft.error.clear();
        let submission = draft.submission.get_or_insert_with(|| Submission {
            execution: (queue || target.is_none()).then_some(execution).flatten(),
            id: proposed_submission.into(),
            target,
            queue,
            policy_key: draft.legacy_policy["key"].as_str().map(str::to_owned),
        });
        let mut input = serde_json::json!({"text":draft.text,"composerText":draft.text,"submissionId":submission.id});
        if let Some(key) = &submission.policy_key {
            input["legacyPolicy"] = key.as_str().into();
        }
        if let Some(execution) = &submission.execution {
            input["execution"] = execution.clone();
        }
        if !draft.text_only && !draft.attachments.is_empty() {
            input["attachments"] = serde_json::json!(draft.attachments);
        }
        if submission.queue {
            return Some((
                "queue",
                serde_json::json!({"expectedTurnId":submission.target,"input":input}),
            ));
        }
        if let Some(turn) = &submission.target {
            input["expectedTurnId"] = turn.as_str().into();
            return Some(("steer", input));
        }
        Some(("turns", input))
    }

    pub fn cancel_queue(&mut self, id: &str, request: u32) -> Option<String> {
        let draft = self.drafts.get_mut(id).filter(|draft| {
            draft.enabled
                && draft.cancelling.is_none()
                && draft.request.is_none()
                && draft.cancelled_draft.is_none()
        })?;
        let queue_id = draft.queue_item()["id"]
            .as_str()
            .filter(|id| crate::thread_id(id))?
            .to_owned();
        draft.cancelling = Some((request, draft.queue_item().clone()));
        Some(queue_id)
    }

    pub fn finish_cancel_queue(
        &mut self,
        request: u32,
        response: Option<&Value>,
        uncertain: bool,
        error: &str,
    ) -> Option<String> {
        let (id, draft) = self.drafts.iter_mut().find(|(_, draft)| {
            draft
                .cancelling
                .as_ref()
                .is_some_and(|(pending, _)| *pending == request)
        })?;
        let (_, attempted) = draft.cancelling.take()?;
        draft.cancel_retry = uncertain.then_some(attempted);
        if let Some(queued) = response
            .and_then(|value| value.get("queued"))
            .filter(|row| row["input"].is_object())
        {
            draft.queue = Value::Null;
            if draft.text.is_empty() && draft.attachments.is_empty() {
                draft.restore_queued(queued);
            } else {
                draft.cancelled_draft = Some(queued.clone());
                draft.error = "待发送消息已取消。当前草稿保留，输入框空出后可取回原稿。".into();
            }
        } else {
            draft.error = error.into();
        }
        Some(id.clone())
    }

    pub fn restore_cancelled_queue(&mut self, id: &str) -> bool {
        let Some(draft) = self
            .drafts
            .get_mut(id)
            .filter(|draft| draft.can_restore_cancelled())
        else {
            return false;
        };
        let Some(queued) = draft.cancelled_draft.take() else {
            return false;
        };
        draft.restore_queued(&queued);
        true
    }

    pub fn stop(&mut self, id: &str, request: u32) -> Option<String> {
        let draft = self.drafts.get_mut(id).filter(|draft| draft.can_stop())?;
        let turn = draft.owned.as_ref()?.0.clone();
        draft.stopping = Some((request, turn.clone()));
        Some(turn)
    }

    pub fn compact(&mut self, id: &str, request: u32) -> Option<Value> {
        let draft = self.drafts.get_mut(id).filter(|draft| draft.can_compact())?;
        draft.compact_request = Some(request);
        Some(match draft.legacy_policy["key"].as_str() {
            Some(key) => serde_json::json!({"legacyPolicy":key}),
            None => serde_json::json!({}),
        })
    }

    pub fn finish_compact(
        &mut self,
        request: u32,
        accepted: bool,
        message: &str,
        policy_changed: bool,
    ) -> Option<String> {
        let (id, draft) = self
            .drafts
            .iter_mut()
            .find(|(_, draft)| draft.compact_request == Some(request))?;
        draft.compact_request = None;
        if accepted {
            draft.compacting = true;
            draft.busy = true;
        } else {
            draft.error = message.into();
            draft.legacy_refreshing = policy_changed;
        }
        Some(id.clone())
    }

    pub fn finish_stop(&mut self, request: u32, stopped: bool) -> Option<String> {
        let (owner, draft) = self.drafts.iter_mut().find(|(_, draft)| {
            draft
                .stopping
                .as_ref()
                .is_some_and(|(pending, _)| *pending == request)
        })?;
        let (_, target) = draft.stopping.take()?;
        if stopped
            && draft
                .owned
                .as_ref()
                .is_some_and(|(turn, _)| *turn == target)
        {
            draft.owned = None;
        }
        Some(owner.to_owned())
    }

    pub fn finish(
        &mut self,
        request: u32,
        success: bool,
        error: &str,
        policy_changed: bool,
    ) -> Option<String> {
        let (owner, draft) = self
            .drafts
            .iter_mut()
            .find(|(_, draft)| draft.request == Some(request))?;
        draft.request = None;
        if success {
            draft.text.clear();
            draft.attachments.clear();
            draft.attachments_touched = true;
            draft.touched = true;
            draft.submission = None;
            draft.error.clear();
        } else {
            if policy_changed {
                draft.submission = None;
                draft.legacy_refreshing = true;
            }
            draft.error = error.into();
        }
        Some(owner.to_owned())
    }

    pub fn restore(&mut self, snapshot: &Value) {
        let Some(entries) = snapshot.as_object() else {
            self.load_failed = true;
            return;
        };
        for (key, entry) in entries {
            let Some(text) = entry["draft"].as_str().filter(|_| crate::thread_id(key)) else {
                continue;
            };
            let draft = self.drafts.entry(key.to_owned()).or_default();
            draft.persisted = text.into();
            if !draft.touched {
                draft.text = text.into();
            }
            draft.persisted_attachments =
                entry["attachments"].as_array().cloned().unwrap_or_default();
            if !draft.attachments_touched {
                draft.attachments.clone_from(&draft.persisted_attachments);
            }
            draft.persisted_execution = model_choice::stored(&entry["controls"]);
            if !draft.execution_touched {
                draft.execution.clone_from(&draft.persisted_execution);
            }
        }
        self.loaded = true;
        self.load_failed = false;
        for draft in self.drafts.values_mut() {
            draft.reconcile_cancelled_queue();
        }
    }

    pub fn restored_queue_acks(&mut self) -> Vec<(String, String)> {
        self.drafts
            .iter_mut()
            .filter_map(|(thread, draft)| {
                let queued = draft.restored_queue.as_ref()?;
                let id = queued["id"].as_str().filter(|id| crate::thread_id(id))?;
                if !queue_matches(queued, &draft.persisted, &draft.persisted_attachments)
                    || !queue_execution_matches(queued, &draft.persisted_execution)
                {
                    return None;
                }
                let id = id.to_owned();
                draft.acknowledged_queue = Some(id.clone());
                draft.restored_queue = None;
                Some((thread.clone(), id))
            })
            .collect()
    }

    pub fn saves(&mut self) -> Vec<(u32, Value)> {
        if !self.loaded {
            return Vec::new();
        }
        self.drafts
            .iter_mut()
            .filter_map(|(key, draft)| {
                let changed_text = draft.touched && draft.text != draft.persisted;
                let changed_attachments = draft.attachments_touched && draft.attachments != draft.persisted_attachments;
                let changed_execution = draft.execution_touched && draft.execution != draft.persisted_execution;
                if (!changed_text && !changed_attachments && !changed_execution)
                    || draft.request.is_some()
                    || draft.saving.is_some()
                    || !draft.save_error.is_empty()
                {
                    return None;
                }
                let request = crate::next_request();
                let mut input = serde_json::json!({"key":key,"previous":draft.persisted,"draft":draft.text});
                if changed_attachments {
                    input["attachmentChange"] = serde_json::json!({"previous":draft.persisted_attachments,"next":draft.attachments});
                }
                if changed_execution {
                    input["executionChange"] = serde_json::json!({"previous":draft.persisted_execution,"next":draft.execution});
                }
                draft.saving = Some(DraftSave { request, text: draft.text.clone(),
                    attachments: changed_attachments.then(|| draft.attachments.clone()),
                    execution: changed_execution.then(|| draft.execution.clone()) });
                Some((request, input))
            })
            .collect()
    }

    pub fn finish_save(&mut self, request: u32, saved: bool, error: &str) -> bool {
        let Some(draft) = self.drafts.values_mut().find(|draft| {
            draft
                .saving
                .as_ref()
                .is_some_and(|pending| pending.request == request)
        }) else {
            return false;
        };
        let submitted = draft.saving.take().expect("matching save");
        if saved {
            draft.persisted = submitted.text;
            if let Some(attachments) = submitted.attachments {
                draft.persisted_attachments = attachments;
            }
            if let Some(execution) = submitted.execution {
                draft.persisted_execution = execution;
            }
            draft.save_error.clear();
        } else {
            draft.save_error = error.into();
        }
        true
    }

    pub fn event(&mut self, id: &str, event: &Value) -> bool {
        let Some(draft) = self.drafts.get_mut(id) else {
            return false;
        };
        match event["method"].as_str() {
            Some("turn/started") => draft.busy = true,
            Some("turn/completed") => {
                if draft
                    .owned
                    .as_ref()
                    .is_some_and(|(turn, _)| event["params"]["turn"]["id"] != *turn)
                {
                    return false;
                }
                if draft.compacting() && event["params"]["turn"]["status"] == "failed" {
                    draft.error = "会话压缩失败，请查看原生回合后重试。".into();
                }
                draft.owned = None;
                draft.busy = false;
                draft.compacting = false;
            }
            Some("conversation/connectionLost") => {
                draft.owned = None;
                draft.busy = false;
                draft.compacting = false;
            }
            _ => return false,
        }
        true
    }
}

impl Draft {
    fn can_choose_execution(&self) -> bool {
        self.legacy_policy.is_null() && self.can_send() && !self.busy && self.submission.is_none()
    }

    fn restore_queued(&mut self, queued: &Value) {
        let input = &queued["input"];
        self.text = input["text"].as_str().unwrap_or_default().into();
        self.attachments = input["attachments"].as_array().cloned().unwrap_or_default();
        if let Some(execution) = model_choice::pair(&input["execution"]) {
            self.execution = execution;
            self.execution_touched = true;
        }
        self.touched = true;
        self.attachments_touched = true;
        self.submission = None;
        self.error.clear();
        if queued["restorePending"] == true {
            self.restored_queue = Some(queued.clone());
        }
        self.bind_unconfirmed(queued);
    }

    fn bind_unconfirmed(&mut self, queued: &Value) {
        if queued["unconfirmed"] == true && self.submission.is_none() {
            if let Some(id) = queued["input"]["submissionId"]
                .as_str()
                .filter(|id| crate::thread_id(id))
            {
                self.submission = Some(Submission {
                    id: id.into(),
                    target: None,
                    queue: false,
                    policy_key: None,
                    execution: model_choice::pair(&queued["input"]["execution"]),
                });
                self.error = "上次提交未确认。请先核对原会话，重试仍沿用原提交编号。".into();
            }
        }
    }

    fn reconcile_cancelled_queue(&mut self) {
        let receipt = self.queue["cancelled"].clone();
        let Some(id) = receipt["id"].as_str().filter(|id| crate::thread_id(id)) else {
            return;
        };
        if queue_matches(&receipt, &self.text, &self.attachments)
            && queue_execution_matches(&receipt, &self.execution)
        {
            self.bind_unconfirmed(&receipt);
            if receipt["restorePending"] == true && self.acknowledged_queue.as_deref() != Some(id) {
                self.restored_queue = Some(receipt);
                self.cancelled_draft = None;
            }
        } else if receipt["restorePending"] == true
            && self.acknowledged_queue.as_deref() != Some(id)
            && self
                .restored_queue
                .as_ref()
                .is_none_or(|queued| queued["id"] != id)
        {
            self.cancelled_draft = Some(receipt);
        }
    }

    pub fn cancelled_queue(&self) -> Option<&Value> {
        self.cancelled_draft.as_ref()
    }

    pub fn can_restore_cancelled(&self) -> bool {
        self.cancelled_draft.is_some()
            && self.request.is_none()
            && self.text.is_empty()
            && self.attachments.is_empty()
    }
    pub fn can_send(&self) -> bool {
        self.enabled
            && !self.legacy_refreshing
            && self.request.is_none()
            && self.compact_request.is_none()
            && self.stopping.is_none()
            && self.cancelling.is_none()
            && (!self.busy || self.steering())
    }

    pub fn can_compact(&self) -> bool {
        self.can_send()
            && !self.text_only
            && !self.busy
            && self.has_turns
            && self.queue["queued"].is_null()
    }

    pub fn compacting(&self) -> bool {
        self.compacting || self.compact_request.is_some()
    }

    pub fn steering(&self) -> bool {
        self.busy && self.owned.as_ref().is_some_and(|(_, can_steer)| *can_steer)
    }

    pub fn can_stop(&self) -> bool {
        self.busy && self.owned.is_some() && self.stopping.is_none()
    }

    pub fn stopping(&self) -> bool {
        self.stopping.is_some()
    }

    pub fn retrying(&self) -> bool {
        self.submission.is_some() && !self.error.is_empty()
    }

    pub fn queue_item(&self) -> &Value {
        if self.queue["queued"].is_null() {
            self.cancel_retry.as_ref().unwrap_or(&self.queue["failed"])
        } else {
            &self.queue["queued"]
        }
    }

    pub fn queue_error(&self) -> &Value {
        &self.queue["error"]
    }

    pub fn can_queue(&self) -> bool {
        self.steering()
            && self.can_send()
            && self.queue_item().is_null()
            && self.submission.is_none()
            && self.cancelled_draft.is_none()
    }

    pub fn cancelling(&self) -> bool {
        self.cancelling.is_some()
    }
}

fn queue_execution_matches(queued: &Value, selection: &Value) -> bool {
    model_choice::pair(&queued["input"]["execution"]).is_none_or(|execution| &execution == selection)
}

fn queue_matches(queued: &Value, text: &str, attachments: &[Value]) -> bool {
    queued["input"]["text"].as_str() == Some(text)
        && queued["input"]["attachments"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            == attachments
}
