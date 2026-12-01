use super::{Inbound, Target};
use crate::conversations::public_value;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const DESKTOP: &str = "当前任务需要确认。请打开工作台核对完整详情并处理。";
const UNMATCHED: &str = "当前没有匹配的微信请求，请按最新提示回复或打开工作台查看。";

static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)password|passwd|credential|secret|token|authorization|\bbearer\b|",
        r"\bapi[-_ ]?key\b|\bsk-[a-z0-9]|\bcli_[a-z0-9]|\.env\b|\.ssh\b|",
        r"\b(?:gh[pousr]_|github_pat_|xox[baprs]-|akia[a-z0-9]{16})|",
        r"\b[A-Z0-9+/=]{32,}\b|\.(?:pem|key)\b|://|-----BEGIN|<workbench-|",
        r"密码|口令|令牌|密钥|验证码|凭证"
    ))
    .expect("fixed pattern")
});

#[derive(Default)]
pub(super) struct Requests {
    open: HashMap<String, Option<Prompt>>,
    // Once another request has appeared in this turn, a bare reply is ambiguous.
    seen: usize,
}

pub(super) struct Prompt {
    kind: Kind,
    code: String,
    displayed_after: u64,
    reply: Option<(bool, Value)>,
    answers: Map<String, Value>,
}

enum Kind {
    Decision { accept: bool },
    Permissions(Value),
    Questions(Vec<Question>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Question {
    id: String,
    header: Option<String>,
    question: String,
    options: Option<Vec<Choice>>,
    is_other: Option<bool>,
    is_secret: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    label: String,
    description: Option<String>,
}

pub(super) fn is_reply(text: &str) -> bool {
    matches!(
        text.split_whitespace().next(),
        Some("/answer" | "/confirm" | "/deny")
    )
}

pub(super) fn is_request(method: &str) -> bool {
    matches!(
        method,
        "item/tool/requestUserInput"
            | "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/permissions/requestApproval"
            | "mcpServer/elicitation/request"
            | "applyPatchApproval"
            | "execCommandApproval"
    )
}

impl Requests {
    pub(super) fn waiting(&self) -> bool {
        !self.open.is_empty()
    }

    pub(super) fn opened(&mut self, id: &str) -> Option<bool> {
        if self.open.contains_key(id) || self.open.len() >= 64 {
            return None;
        }
        self.open.insert(id.to_owned(), None);
        self.seen = self.seen.saturating_add(1);
        Some(self.seen == 1)
    }

    pub(super) fn delivered(&mut self, id: &str, prompt: Prompt) {
        if let Some(slot) = self.open.get_mut(id) {
            *slot = Some(prompt);
        }
    }

    pub(super) fn resolved(&mut self, id: &str) {
        self.open.remove(id);
    }

    pub(super) fn receive(&mut self, message: &Inbound) -> Option<&'static str> {
        let text = message.text.trim();
        let (command, rest) = text.split_once(' ').unwrap_or((text, ""));
        let (first, next) = rest.split_once(' ').unwrap_or((rest, ""));
        if !message.attachments.is_empty() {
            return Some("请单独发送回复指令。");
        }
        let coded = first.len() == 12 && first.bytes().all(|byte| byte.is_ascii_hexdigit());
        let bare_allowed = self.seen == 1 && self.open.len() == 1;
        let prompt = self.open.values_mut().flatten().find(|prompt| {
            if coded {
                prompt.code == first
            } else {
                bare_allowed
                    && message
                        .created_at_ms
                        .is_some_and(|time| time >= prompt.displayed_after)
            }
        });
        let Some(prompt) = prompt else {
            return Some(UNMATCHED);
        };
        if prompt.reply.is_some() {
            return Some("已收到回复，正在提交。");
        }
        let content = if coded { next } else { rest };
        match prompt.prepare(command, content) {
            Ok(result) => {
                prompt.reply = Some((coded, result));
                None
            }
            Err(text) => Some(text),
        }
    }

    pub(super) fn take_reply(&mut self) -> Option<Result<(String, Value), &'static str>> {
        let (id, prompt) = self
            .open
            .iter_mut()
            .find_map(|(id, prompt)| Some((id, prompt.as_mut()?.reply.take()?)))?;
        let (coded, result) = prompt;
        let id = id.clone();
        if !coded && self.seen != 1 {
            return Some(Err("当前有其他确认请求，请使用提示中的请求码回复。"));
        }
        self.open.insert(id.clone(), None);
        Some(Ok((id, result)))
    }
}

impl Prompt {
    pub(super) fn preview(
        method: &str,
        params: &Value,
        target: &Target,
        first: bool,
    ) -> (String, Option<Self>) {
        let token = Uuid::new_v4().simple().to_string();
        let code = &token[..12];
        let Some((kind, mut text)) = detail(method, params, target) else {
            return (DESKTOP.into(), None);
        };
        match &kind {
            Kind::Questions(_) => {
                text.push_str(&format!("\n回复 /answer {code} 编号 答案（或选项数字）。"));
                if first {
                    text.push_str("\n也可回复 /answer 编号 答案。");
                }
            }
            Kind::Decision { accept: false } => {
                text.push_str(&format!(
                    "\n回复 /deny {code} 拒绝，其他决定请在工作台处理。"
                ));
                if first {
                    text.push_str("\n也可回复 /deny。");
                }
            }
            _ => {
                text.push_str(&format!(
                    "\n回复 /confirm {code} 允许本次请求，或 /deny {code} 拒绝。"
                ));
                if first {
                    text.push_str("\n也可直接回复 /confirm 或 /deny。");
                }
            }
        }
        // The transport splits text beyond 3500 characters. Deliver the full
        // preview and its reply instructions together in a single message.
        if text.encode_utf16().count() > 3500 {
            return (DESKTOP.into(), None);
        }
        let displayed_after = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|elapsed| elapsed.as_millis().try_into().ok())
            .unwrap_or(u64::MAX);
        (
            text,
            Some(Self {
                kind,
                code: code.to_owned(),
                displayed_after,
                reply: None,
                answers: Map::new(),
            }),
        )
    }

    fn prepare(&mut self, command: &str, content: &str) -> Result<Value, &'static str> {
        let permitted = command == "/confirm";
        match (&self.kind, command) {
            (Kind::Decision { accept }, "/confirm" | "/deny") if content.is_empty() => {
                if permitted && !accept {
                    return Err("请打开工作台处理本次确认。");
                }
                Ok(json!({"decision":if permitted { "accept" } else { "decline" }}))
            }
            (Kind::Permissions(permissions), "/confirm" | "/deny") if content.is_empty() => {
                let granted = if permitted {
                    permissions.clone()
                } else {
                    json!({})
                };
                Ok(json!({"permissions":granted,"scope":"turn"}))
            }
            (Kind::Questions(questions), "/answer") => {
                let (index, raw) = content
                    .split_once(' ')
                    .ok_or("请按提示发送 /answer 和问题编号及答案。")?;
                let question = numbered(questions, index).ok_or("问题编号无效。")?;
                let raw = raw.trim();
                let options = question.options.as_deref().unwrap_or_default();
                let chosen = numbered(options, raw).map_or(raw, |option| option.label.as_str());
                if !visible_text(chosen) || chosen.encode_utf16().count() > 10_000 {
                    return Err("请在工作台填写此答案。");
                }
                if !options.is_empty()
                    && question.is_other != Some(true)
                    && !options.iter().any(|option| option.label == chosen)
                {
                    return Err("请使用提示中的选项编号。");
                }
                self.answers
                    .insert(question.id.clone(), json!({"answers":[chosen]}));
                if self.answers.len() != questions.len() {
                    return Err("已记录，请继续回答其余问题。");
                }
                Ok(json!({"answers":self.answers}))
            }
            _ => Err("回复格式与当前请求不符，请查看原提示。"),
        }
    }
}

fn numbered<'a, T>(values: &'a [T], index: &str) -> Option<&'a T> {
    values.get(index.parse::<usize>().ok()?.checked_sub(1)?)
}

fn visible_text(text: &str) -> bool {
    !text.trim().is_empty()
        && !text.chars().any(|character| {
            character.is_control() && character != '\n'
                || matches!(character, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
        })
        && !PRIVATE.is_match(text)
        && public_value(&Value::String(text.to_owned()), 0) == text
}

fn known_fields(value: &Value, allowed: &[&str]) -> bool {
    value.as_object().is_some_and(|fields| {
        fields
            .iter()
            .all(|(key, value)| value.is_null() || allowed.contains(&key.as_str()))
    })
}

fn detail(method: &str, params: &Value, target: &Target) -> Option<(Kind, String)> {
    let reason = match params["reason"].as_str() {
        Some(reason) if visible_text(reason) => format!("\n说明：{reason}"),
        None if params["reason"].is_null() => String::new(),
        _ => return None,
    };
    match method {
        "item/tool/requestUserInput" => {
            if !known_fields(params, &["threadId", "turnId", "itemId", "questions"]) {
                return None;
            }
            let questions: Vec<Question> =
                serde_json::from_value(params["questions"].clone()).ok()?;
            let mut ids = HashSet::new();
            if questions.is_empty()
                || questions.len() > 9
                || !questions.iter().all(|question| {
                    !question.id.is_empty()
                        && !question.id.starts_with("echo_write_")
                        && ids.insert(&question.id)
                        && question.is_secret != Some(true)
                        && visible_text(&question.question)
                        && question
                            .header
                            .as_ref()
                            .is_none_or(|header| header.is_empty() || visible_text(header))
                        && question.options.iter().flatten().all(|option| {
                            visible_text(&option.label)
                                && option
                                    .description
                                    .as_ref()
                                    .is_none_or(|text| text.is_empty() || visible_text(text))
                        })
                })
            {
                return None;
            }
            let mut text = "请回答当前任务的问题。".to_owned();
            for (index, question) in questions.iter().enumerate() {
                text.push_str(&format!(
                    "\n{}. {}\n{}",
                    index + 1,
                    question.header.as_deref().unwrap_or(""),
                    question.question
                ));
                for (index, option) in question.options.iter().flatten().enumerate() {
                    text.push_str(&format!("\n  {}）{}", index + 1, option.label));
                    if let Some(description) =
                        option.description.as_ref().filter(|text| !text.is_empty())
                    {
                        text.push_str(&format!("\n    {description}"));
                    }
                }
                if question.is_other == Some(true) {
                    text.push_str("\n  也可输入自定义答案。");
                }
            }
            Some((Kind::Questions(questions), text))
        }
        "item/commandExecution/requestApproval" => {
            if !known_fields(
                params,
                &[
                    "threadId",
                    "turnId",
                    "itemId",
                    "approvalId",
                    "startedAtMs",
                    "kind",
                    "command",
                    "commandActions",
                    "cwd",
                    "reason",
                    "availableDecisions",
                ],
            ) || !params["kind"].is_null() && params["kind"] != "command"
            {
                return None;
            }
            let command = params["command"].as_str()?;
            let cwd = params["cwd"].as_str()?;
            // Commands with arguments that may include protected paths, shell
            // execution, credentials or business actions need desktop review.
            if !matches!(
                command,
                "pwd" | "ls" | "ls -l" | "ls -la" | "ls -al" | "rg --files"
            ) || Path::new(cwd) != target.cwd
                || !visible_text(cwd)
            {
                return None;
            }
            let accept = match params["availableDecisions"].as_array() {
                Some(choices) => choices.iter().any(|choice| choice == "accept"),
                None if params["availableDecisions"].is_null() => true,
                _ => return None,
            };
            Some((
                Kind::Decision { accept },
                format!("需要确认执行命令。\n目录：{cwd}\n命令：{command}{reason}"),
            ))
        }
        "item/permissions/requestApproval" => {
            if !known_fields(
                params,
                &[
                    "threadId",
                    "turnId",
                    "itemId",
                    "startedAtMs",
                    "cwd",
                    "reason",
                    "permissions",
                ],
            ) {
                return None;
            }
            let cwd = params["cwd"].as_str()?;
            let permissions = &params["permissions"];
            let paths = permissions["fileSystem"]["read"].as_array()?;
            if Path::new(cwd) != target.cwd
                || !visible_text(cwd)
                || paths.is_empty()
                || !known_fields(permissions, &["fileSystem"])
                || !known_fields(&permissions["fileSystem"], &["read"])
                || !paths.iter().all(|path| {
                    path.as_str().is_some_and(|path| {
                        let local = Path::new(path);
                        visible_text(path)
                            && target
                                .roots
                                .iter()
                                .any(|root| local.starts_with(&root.path))
                            && dunce::canonicalize(local).ok().as_deref() == Some(local)
                    })
                })
            {
                return None;
            }
            let shown = serde_json::to_string_pretty(permissions).ok()?;
            Some((
                Kind::Permissions(permissions.clone()),
                format!("需要确认本回合的读取权限。\n目录：{cwd}{reason}\n{shown}"),
            ))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target {
            thread: "fixture-thread".into(),
            cwd: "/fixture".into(),
            project: None,
            roots: Vec::new(),
            legacy_policy: None,
        }
    }

    fn message(text: &str, created_at_ms: Option<u64>) -> Inbound {
        Inbound {
            id: "message".into(),
            sender_id: "owner".into(),
            created_at_ms,
            text: text.into(),
            attachments: Vec::new(),
        }
    }

    fn decision() -> Value {
        json!({"threadId":"fixture-thread","turnId":"turn","command":"pwd","cwd":"/fixture"})
    }

    fn register(
        requests: &mut Requests,
        id: &str,
        method: &str,
        params: Value,
    ) -> (String, String) {
        let first = requests.opened(id).unwrap();
        let (text, prompt) = Prompt::preview(method, &params, &target(), first);
        let mut prompt = prompt.unwrap();
        prompt.displayed_after = 10;
        let code = prompt.code.clone();
        requests.delivered(id, prompt);
        (text, code)
    }

    #[test]
    fn bare_reply_requires_a_single_delivered_request_and_fresh_message() {
        let method = "item/commandExecution/requestApproval";
        let mut requests = Requests::default();
        requests.opened("first");
        assert!(requests.receive(&message("/confirm", Some(11))).is_some());
        let mut prompt = Prompt::preview(method, &decision(), &target(), true)
            .1
            .unwrap();
        prompt.displayed_after = 10;
        requests.delivered("first", prompt);
        for time in [None, Some(9)] {
            assert!(requests.receive(&message("/confirm", time)).is_some());
        }
        assert!(!is_reply("确认"));
        assert!(requests.receive(&message("/confirm", Some(11))).is_none());
        let (id, input) = requests.take_reply().unwrap().unwrap();
        assert_eq!(id, "first");
        assert_eq!(input, json!({"decision":"accept"}));
        assert!(requests.take_reply().is_none());
    }

    #[test]
    fn old_or_ambiguous_reply_cannot_approve_a_later_request() {
        let method = "item/commandExecution/requestApproval";
        let mut requests = Requests::default();
        let (_, prior) = register(&mut requests, "first", method, decision());
        assert!(requests.receive(&message("/confirm", Some(11))).is_none());
        let (_, current) = register(&mut requests, "second", method, decision());
        assert!(requests.take_reply().unwrap().is_err());
        requests.resolved("first");
        assert!(requests.receive(&message("/confirm", Some(12))).is_some());
        assert!(requests
            .receive(&message(&format!("/confirm {prior}"), Some(12)))
            .is_some());
        assert!(requests
            .receive(&message(&format!("/deny {current}"), None))
            .is_none());
        let (id, input) = requests.take_reply().unwrap().unwrap();
        assert_eq!(id, "second");
        assert_eq!(input, json!({"decision":"decline"}));
    }

    #[test]
    fn answers_include_all_displayed_questions_and_exact_option_labels() {
        let mut requests = Requests::default();
        let (preview, _) = register(
            &mut requests,
            "questions",
            "item/tool/requestUserInput",
            json!({
                "questions":[
                    {"id":"topic","header":"主题","question":"选哪一课？","options":[{"label":"甲课","description":"第一单元"}]},
                    {"id":"tone","question":"用什么语气？"}
                ]
            }),
        );
        assert!(preview.contains("第一单元"));
        assert_eq!(
            requests.receive(&message("/answer 1 1", Some(11))),
            Some("已记录，请继续回答其余问题。")
        );
        assert!(requests.take_reply().is_none());
        assert!(requests
            .receive(&message("/answer 2 平实", Some(11)))
            .is_none());
        let (id, input) = requests.take_reply().unwrap().unwrap();
        assert_eq!(id, "questions");
        assert_eq!(
            input,
            json!({"answers":{"topic":{"answers":["甲课"]},"tone":{"answers":["平实"]}}})
        );
    }

    #[test]
    fn sensitive_desktop_or_unavailable_approval_is_never_accepted() {
        let question = "item/tool/requestUserInput";
        let method = "item/commandExecution/requestApproval";
        for (method, params) in [
            (
                question,
                json!({"questions":[{"id":"echo_write_example","question":"审批？"}]}),
            ),
            (
                question,
                json!({"questions":[{"id":"input","question":"回答？","isSecret":true}]}),
            ),
            (
                question,
                json!({"questions":[{"id":"input","question":"请输入密码。"}]}),
            ),
            (
                question,
                json!({"questions":[{"id":"input","question":"题".repeat(3500)}]}),
            ),
            (
                method,
                json!({"command":"pwd","cwd":"/fixture","networkApprovalContext":{"host":"example.test"}}),
            ),
            (method, json!({"command":"pwd"})),
            (
                "item/fileChange/requestApproval",
                json!({"grantRoot":"/fixture"}),
            ),
        ] {
            let (text, prompt) = Prompt::preview(method, &params, &target(), true);
            assert_eq!(text, DESKTOP);
            assert!(prompt.is_none());
        }
        let mut requests = Requests::default();
        let mut params = decision();
        params["availableDecisions"] = json!(["acceptForSession", "decline"]);
        register(&mut requests, "deny", method, params);
        assert!(requests.receive(&message("/confirm", Some(11))).is_some());
        assert!(requests.take_reply().is_none());
        assert!(requests.receive(&message("/deny", Some(11))).is_none());
        assert_eq!(
            requests.take_reply().unwrap().unwrap().1,
            json!({"decision":"decline"})
        );
    }
}
