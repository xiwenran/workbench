use super::{
    schedule_scan::{
        browser_preview_confirmed, browser_submit_confirmed, conversation_enqueue, BrowserApproval,
        ChatSchedule, PublicationReview,
    },
    Backend, ProjectAnchor,
};
use crate::backend::publishing::bitbrowser::Declaration;
use crate::backend::{error, json_response, Body};
use crate::conversations::{is_thread_id, sending::publishing_tool_project};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

const LIFE: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub(in crate::backend) struct Board {
    schedules: Mutex<HashMap<String, Ticket>>,
    pub(super) imports: super::import::Tickets,
}

struct Ticket {
    id: String,
    project: String,
    anchor: Arc<ProjectAnchor>,
    input: ApprovedInput,
    preview: Value,
    phase: Phase,
    expires: Instant,
    declaration: Option<Declaration>,
    review: Option<PublicationReview>,
}

enum Phase {
    Pending,
    Saving,
    Enqueued(Value),
    Dismissed,
}

#[derive(Clone)]
pub(super) enum ApprovedInput {
    Schedule(ChatSchedule),
    Browser(BrowserApproval),
    BrowserSubmit(BrowserApproval),
}

impl Ticket {
    fn response(&self) -> Value {
        let status = match &self.phase {
            Phase::Pending => "pending",
            Phase::Saving => "saving",
            Phase::Enqueued(_) if matches!(&self.input, ApprovedInput::Browser(_)) => {
                "browser_preview_ready"
            }
            Phase::Enqueued(_) if matches!(&self.input, ApprovedInput::BrowserSubmit(_)) => {
                "browser_submitted"
            }
            Phase::Enqueued(_) => "enqueued",
            Phase::Dismissed => "dismissed",
        };
        let job = match &self.phase {
            Phase::Enqueued(job) => Some(job),
            _ => None,
        };
        json!({"approvalId":self.id,"status":status,"preview":self.preview,"job":job})
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Decision {
    approval_id: String,
    confirm: bool,
    declaration: Option<Declaration>,
    review: Option<PublicationReview>,
}

impl Board {
    pub(super) fn offer(
        &self,
        thread: &str,
        project: &str,
        anchor: ProjectAnchor,
        input: ApprovedInput,
        preview: Value,
    ) -> Result<Value, String> {
        let mut tickets = self.schedules.lock().map_err(|_| "排期确认暂不可用")?;
        tickets.retain(|_, ticket| {
            ticket.expires > Instant::now() || matches!(ticket.phase, Phase::Saving)
        });
        if tickets
            .get(thread)
            .is_some_and(|ticket| matches!(ticket.phase, Phase::Saving))
        {
            return Err("此会话正在保存原排期确认".into());
        }
        let ticket = Ticket {
            id: Uuid::new_v4().to_string(),
            project: project.into(),
            anchor: Arc::new(anchor),
            input,
            preview,
            phase: Phase::Pending,
            expires: Instant::now() + LIFE,
            declaration: None,
            review: None,
        };
        let response = ticket.response();
        tickets.insert(thread.into(), ticket);
        Ok(response)
    }

    fn get(
        &self,
        backend: &Backend,
        thread: &str,
        project: &str,
        cwd: &Path,
    ) -> Result<Value, String> {
        let tickets = self.schedules.lock().map_err(|_| "排期确认暂不可用")?;
        Ok(tickets
            .get(thread)
            .filter(|ticket| {
                (ticket.expires > Instant::now() || matches!(ticket.phase, Phase::Saving))
                    && ticket.project == project
            })
            .filter(|ticket| ticket.anchor.path() == cwd && ticket.anchor.current(backend, project))
            .map(Ticket::response)
            .unwrap_or_default())
    }

    fn decide(
        &self,
        thread: &str,
        project: &str,
        decision: Decision,
        enqueue: impl FnOnce(
            Arc<ProjectAnchor>,
            ApprovedInput,
            Option<Declaration>,
            Option<PublicationReview>,
        ) -> Result<Value, String>,
    ) -> Result<Value, String> {
        if !is_thread_id(&decision.approval_id) {
            return Err("排期确认编号无效".into());
        }
        let (anchor, input) = {
            let mut tickets = self.schedules.lock().map_err(|_| "排期确认暂不可用")?;
            let ticket = tickets
                .get_mut(thread)
                .filter(|ticket| {
                    ticket.project == project
                        && ticket.id == decision.approval_id
                        && ticket.expires > Instant::now()
                })
                .ok_or("原会话的排期确认已变化或过期")?;
            if decision.confirm
                && matches!(&ticket.input, ApprovedInput::Browser(_))
                    != decision.declaration.is_some()
            {
                return Err("请为比特图文预览明确选择内容类型声明".into());
            }
            if decision.confirm {
                match (&ticket.input, decision.review) {
                    (ApprovedInput::BrowserSubmit(_), Some(review)) if review.complete() => (),
                    (ApprovedInput::BrowserSubmit(_), _) => {
                        return Err("请先确认原图文的授权、事实和平台规则".into())
                    }
                    (_, None) => (),
                    _ => return Err("此操作不接受正式发布确认".into()),
                }
            }
            match ticket.phase {
                Phase::Pending if decision.confirm => {
                    ticket.phase = Phase::Saving;
                    ticket.declaration = decision.declaration;
                    ticket.review = decision.review;
                }
                Phase::Pending => {
                    ticket.phase = Phase::Dismissed;
                    return Ok(ticket.response());
                }
                Phase::Enqueued(_)
                    if decision.confirm
                        && ticket.declaration == decision.declaration
                        && ticket.review == decision.review =>
                {
                    return Ok(ticket.response())
                }
                Phase::Saving => return Err("正在保存此排期，请核对原任务".into()),
                _ => return Err("此排期确认已经结束".into()),
            }
            (Arc::clone(&ticket.anchor), ticket.input.clone())
        };
        let result = enqueue(anchor, input, decision.declaration, decision.review);
        let mut tickets = self
            .schedules
            .lock()
            .map_err(|_| "排期已处理，请查询原任务")?;
        let ticket = tickets
            .get_mut(thread)
            .filter(|ticket| ticket.id == decision.approval_id)
            .ok_or("排期已处理，请查询原任务")?;
        match result {
            Ok(job) => {
                ticket.phase = Phase::Enqueued(job);
                Ok(ticket.response())
            }
            Err(error) => {
                ticket.phase = Phase::Pending;
                ticket.declaration = None;
                ticket.review = None;
                Err(error)
            }
        }
    }
}

pub(in crate::backend) fn route<'a>(method: &Method, path: &'a str) -> Option<&'a str> {
    if !matches!(*method, Method::GET | Method::POST) {
        return None;
    }
    path.strip_prefix("/api/conversations/")?
        .strip_suffix("/publishing-approval")
        .filter(|thread| is_thread_id(thread))
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    thread: String,
    method: Method,
    body: Incoming,
) -> Response<Body> {
    let decision = if method == Method::POST {
        let Ok(body) = Limited::new(body, 2048).collect().await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "排期确认参数过大");
        };
        match serde_json::from_slice::<Decision>(&body.to_bytes()) {
            Ok(decision) => Some(decision),
            Err(_) => return error(StatusCode::BAD_REQUEST, "排期确认参数无效"),
        }
    } else {
        None
    };
    match tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let Some((project, cwd)) = publishing_tool_project(&backend.engine, &thread)? else {
            return if decision.is_none() {
                Ok(Value::Null)
            } else {
                Err("此会话没有发布项目授权".into())
            };
        };
        let Some(decision) = decision else {
            return backend
                .publishing_approvals
                .get(&backend, &thread, &project, &cwd);
        };
        backend.publishing_approvals.decide(
            &thread,
            &project,
            decision,
            |anchor, input, declaration, review| {
                let current = || {
                    if backend.closing.load(std::sync::atomic::Ordering::Acquire)
                        || anchor.path() != cwd
                        || !anchor.current(&backend, &project)
                    {
                        return Err("本会话的发布工作区已变化，请重新预览".into());
                    }
                    Ok(())
                };
                match input {
                    ApprovedInput::Schedule(approval) => {
                        conversation_enqueue(&backend, approval, &current)
                    }
                    ApprovedInput::Browser(approval) => browser_preview_confirmed(
                        &backend,
                        approval,
                        declaration.ok_or("缺少已经确认的内容声明")?,
                        &current,
                    ),
                    ApprovedInput::BrowserSubmit(approval) => browser_submit_confirmed(
                        &backend,
                        approval,
                        review.ok_or("缺少用户的正式发布确认")?,
                        &current,
                    ),
                }
            },
        )
    })
    .await
    {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "排期确认结果待核对"),
    }
}

pub(super) fn confirm_in_conversation(
    backend: &Arc<Backend>,
    thread: &str,
    project: &str,
    approval_id: &str,
    declaration: Option<Value>,
    review: Option<Value>,
) -> Result<Value, String> {
    let (_, cwd) = publishing_tool_project(&backend.engine, thread)?
        .ok_or("此会话没有发布项目授权")?;
    let declaration: Option<Declaration> = declaration
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| "内容声明参数无效")?;
    let review: Option<PublicationReview> = review
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| "正式发布确认参数无效")?;
    backend.publishing_approvals.decide(
        thread,
        project,
        Decision {
            approval_id: approval_id.to_owned(),
            confirm: true,
            declaration,
            review,
        },
        |anchor, input, declaration, review| {
            let current = || {
                if backend.closing.load(std::sync::atomic::Ordering::Acquire)
                    || anchor.path() != cwd
                    || !anchor.current(backend, project)
                {
                    return Err("本会话的发布工作区已变化，请重新预览".into());
                }
                Ok(())
            };
            match input {
                ApprovedInput::Schedule(approval) => {
                    conversation_enqueue(backend, approval, &current)
                }
                ApprovedInput::Browser(approval) => browser_preview_confirmed(
                    backend,
                    approval,
                    declaration.ok_or("缺少已经确认的内容声明")?,
                    &current,
                ),
                ApprovedInput::BrowserSubmit(approval) => browser_submit_confirmed(
                    backend,
                    approval,
                    review.ok_or("缺少用户的正式发布确认")?,
                    &current,
                ),
            }
        },
    )
}

#[cfg(test)]
#[test]
fn original_conversation_can_confirm_an_approval_once() {
    let board = Board::default();
    let root = tempfile::tempdir().unwrap();
    let ticket = board.offer(
        "original-thread",
        "original-project",
        ProjectAnchor::fixture(root.path()),
        ApprovedInput::Schedule(serde_json::from_value(json!({"projectId":"original-project","id":"original-plan","recordId":"original-record",
            "platform":"xiaohongshu","dispatchFingerprint":"frozen","confirmed":true})).unwrap()),
        json!({"title":"原图文"}),
    ).unwrap();
    let request = || Decision {
        approval_id: ticket["approvalId"].as_str().unwrap().to_owned(),
        confirm: true,
        declaration: None,
        review: None,
    };
    assert!(board
        .decide(
            "different-thread",
            "original-project",
            request(),
            |_, _, _, _| panic!("different owner")
        )
        .is_err());
    assert!(board
        .decide(
            "original-thread",
            "different-project",
            request(),
            |_, _, _, _| panic!("different project")
        )
        .is_err());
    let first = board
        .decide(
            "original-thread",
            "original-project",
            request(),
            |_, approved, declaration, review| {
                assert!(declaration.is_none());
                assert!(review.is_none());
                let ApprovedInput::Schedule(approved) = approved else {
                    panic!("unexpected preview action")
                };
                assert_eq!(
                    serde_json::to_value(approved).unwrap()["recordId"],
                    "original-record"
                );
                Ok(json!({"id":"original-job"}))
            },
        )
        .unwrap();
    assert_eq!(first["status"], "enqueued");
    assert_eq!(
        board
            .decide(
                "original-thread",
                "original-project",
                request(),
                |_, _, _, _| panic!("duplicate queue entry")
            )
            .unwrap(),
        first
    );
    board
        .schedules
        .lock()
        .unwrap()
        .get_mut("original-thread")
        .unwrap()
        .expires = Instant::now();
    assert!(board
        .decide(
            "original-thread",
            "original-project",
            request(),
            |_, _, _, _| panic!("expired approval")
        )
        .is_err());
}
