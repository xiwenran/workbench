use super::super::{
    cli_workspace, feishu::Platform, import_confirm, import_preview, sources, Backend, Body,
};
use super::ProjectAnchor;
use crate::{
    backend::{error, json_response},
    codex::AppServer,
    conversations::{is_thread_id, sending::publishing_tool_project},
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Arc, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};

const LIFETIME: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
pub(super) struct Tickets(Mutex<HashMap<String, Arc<Ticket>>>);

struct Ticket {
    scope: Arc<Scope>,
    turn: String,
    expires: Instant,
    view: Value,
    prepared: Value,
    bytes: usize,
    receipt: OnceLock<Value>,
}

impl Ticket {
    fn visible(&self) -> Value {
        let mut view = self.view.clone();
        if let Some(receipt) = self.receipt.get() {
            view["jobId"] = receipt["jobId"].clone();
        }
        view
    }
}

impl Tickets {
    pub(super) fn clear(&self, thread: &str) -> Result<(), String> {
        self.0
            .lock()
            .map_err(|_| "原会话的建档预览暂不可读取")?
            .remove(thread);
        Ok(())
    }

    fn offer(&self, thread: &str, ticket: Ticket) -> Result<(), String> {
        let mut pending = self.0.lock().map_err(|_| "建档预览暂不可保存")?;
        pending.retain(|_, entry| entry.expires > Instant::now());
        if pending.len() >= 30
            || pending.values().map(|entry| entry.bytes).sum::<usize>() + ticket.bytes
                > 64 * 1024 * 1024
        {
            return Err("待确认的建档预览过多，请核对已有预览后再试".into());
        }
        pending.insert(thread.to_owned(), Arc::new(ticket));
        Ok(())
    }

    fn get(&self, thread: &str, id: Option<&str>) -> Result<Option<Arc<Ticket>>, String> {
        let pending = self.0.lock().map_err(|_| "原会话的建档预览暂不可读取")?;
        Ok(pending
            .get(thread)
            .filter(|ticket| {
                ticket.expires > Instant::now()
                    && id.is_none_or(|id| ticket.view["previewId"] == id)
            })
            .cloned())
    }
}

struct Scope {
    server: Weak<AppServer>,
    anchor: Arc<ProjectAnchor>,
    project: String,
}

impl Scope {
    fn connection(&self, backend: &Backend, thread: &str) -> Result<Arc<AppServer>, String> {
        let unavailable = "原发布会话或工作区已变化，请重新预览";
        let server = self
            .server
            .upgrade()
            .filter(|server| server.connected())
            .ok_or(unavailable)?;
        let connection = backend.engine.connection.lock().map_err(|_| unavailable)?;
        if backend.closing.load(Ordering::Acquire)
            || !connection
                .as_ref()
                .is_some_and(|active| Arc::ptr_eq(active, &server))
        {
            return Err(unavailable.into());
        }
        drop(connection);
        let (project, cwd) =
            publishing_tool_project(&backend.engine, thread)?.ok_or(unavailable)?;
        if project != self.project
            || cwd != self.anchor.path()
            || !self.anchor.current(backend, &project)
        {
            return Err(unavailable.into());
        }
        Ok(server)
    }
}

pub(super) struct Session {
    scope: Arc<Scope>,
    scan: Mutex<Option<Scanned>>,
}

struct Scanned {
    id: String,
    sources: Vec<String>,
    notes: Vec<Value>,
}

impl Session {
    pub(super) fn new(server: Weak<AppServer>, anchor: Arc<ProjectAnchor>, project: &str) -> Self {
        Self {
            scope: Arc::new(Scope {
                server,
                anchor,
                project: project.to_owned(),
            }),
            scan: Mutex::new(None),
        }
    }

    pub(super) fn sources(&self, backend: &Backend) -> Result<Value, String> {
        let workspace = cli_workspace(backend, &self.scope.project)?;
        let registered = sources::registered_source_labels(&self.scope.anchor)?;
        Ok(json!({"sources":registered,"selectedSourceIds":workspace["state"]["sourceIds"]}))
    }

    pub(super) fn scan(
        &self,
        backend: &Backend,
        ids: Option<Vec<String>>,
        offset: usize,
        alive: &impl Fn() -> Result<(), String>,
    ) -> Result<Value, String> {
        let ids = match ids {
            Some(ids) => ids,
            None => {
                let workspace = cli_workspace(backend, &self.scope.project)?;
                serde_json::from_value::<Vec<String>>(workspace["state"]["sourceIds"].clone())
                    .map_err(|_| "无法读取排期草稿中已选的来源")?
            }
        };
        if ids.is_empty() {
            return Err("请从当前发布项目已登记的素材中选择来源".into());
        }
        let mut prior = self.scan.lock().map_err(|_| "本会话的素材扫描暂不可读取")?;
        if offset == 0 {
            *prior = None;
            let input = serde_json::Map::from_iter([("sourceIds".into(), json!(ids))]);
            let scan = sources::execute(backend, &self.scope.project, sources::Action::Scan, input)
                .map_err(|(_, message)| message)?;
            alive()?;
            let id = scan["scanId"]
                .as_str()
                .filter(|id| is_thread_id(id))
                .ok_or("素材扫描编号无效")?;
            *prior = Some(Scanned {
                id: id.into(),
                sources: ids.clone(),
                notes: scan_notes(&scan),
            });
        }
        let scan = prior
            .as_ref()
            .filter(|scan| scan.sources == ids)
            .ok_or("请使用本回合原扫描的来源继续查看")?;
        let notes = scan.notes.get(offset..).ok_or("素材列表页码无效")?;
        let page = notes.iter().take(10).collect::<Vec<_>>();
        let next = offset + page.len();
        Ok(
            json!({"notes":page,"total":scan.notes.len(),"nextOffset":(next < scan.notes.len()).then_some(next)}),
        )
    }

    pub(super) fn preview(
        &self,
        backend: &Backend,
        thread: &str,
        records: Vec<Value>,
        alive: &impl Fn() -> Result<(), String>,
    ) -> Result<Value, String> {
        let board = &backend.publishing_approvals.imports;
        board.clear(thread)?;
        let server = self.scope.connection(backend, thread)?;
        let turn = latest_turn(&server, thread)?;
        let turn = turn["id"]
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or("原发布回合不可读取")?;
        alive()?;
        let scan_id = self
            .scan
            .lock()
            .map_err(|_| "原扫描暂不可读取")?
            .as_ref()
            .map(|scan| scan.id.clone())
            .ok_or("请先在本回合扫描已登记的素材")?;
        let input = prepare_records(records, &scan_id)?;
        let id = uuid::Uuid::new_v4().to_string();
        let (view, prepared) = import_preview::build(backend, &self.scope.project, input, &id)?;
        let result = preview_summary(&view, prepared.is_some());
        alive()?;
        self.scope.connection(backend, thread)?;
        if let Some(prepared) = prepared {
            let bytes = serde_json::to_vec(&view)
                .map_err(|_| "建档预览无法保存")?
                .len()
                + serde_json::to_vec(&prepared)
                    .map_err(|_| "建档摘要无法保存")?
                    .len();
            board.offer(
                thread,
                Ticket {
                    scope: Arc::clone(&self.scope),
                    turn: turn.to_owned(),
                    expires: Instant::now() + LIFETIME,
                    view,
                    prepared,
                    bytes,
                    receipt: OnceLock::new(),
                },
            )?;
        }
        Ok(result)
    }
}

fn scan_notes(scan: &Value) -> Vec<Value> {
    scan["topics"].as_array().into_iter().flatten()
        .flat_map(|topic| topic["notes"].as_array().into_iter().flatten())
        .map(|note| {
            let files = |kind: &str| note[kind].as_array().into_iter().flatten()
                .map(|file| json!({"name":file["name"],"index":file["imageIndex"]}))
                .collect::<Vec<_>>();
            json!({"sourceId":note["sourceId"],"noteKey":note["noteKey"],"topic":note["topic"],
                "folderName":note["folderName"],"images":files("images"),"videoCount":note["videoCount"],
                "warnings":note["warnings"]})
        })
        .collect()
}

pub(super) fn note_schema() -> Value {
    json!({"type":"object","additionalProperties":false,
    "required":["sourceId","noteKey","platform","accountName","scheduledAt","title","body"],
    "properties":{"sourceId":{"type":"string"},"noteKey":{"type":"string"},"platform":{"type":"string","enum":["xiaohongshu","douyin"]},
            "accountName":{"type":"string"},"scheduledAt":{"type":"string","description":"北京时间，格式 YYYY-MM-DDTHH:mm+08:00"},
        "title":{"type":"string"},"body":{"type":"string"},"topic":{"type":"string"},
        "tags":{"type":"array","items":{"type":"string"}},"imageIndexes":{"type":"array","items":{"type":"integer","minimum":0}},
        "productCard":{"type":"object","additionalProperties":false,"maxProperties":1,
            "description":"小红书挂商品时，用已查询的规格 ID {skuId} 或商品名称 {keyword}，也可传 {} 按主题匹配。存在歧义时请先澄清。",
            "properties":{"skuId":{"type":"string"},"keyword":{"type":"string"}}}
    }})
}

fn prepare_records(mut records: Vec<Value>, scan_id: &str) -> Result<Value, String> {
    if !(1..=500).contains(&records.len()) {
        return Err("请选择 1 至 500 条笔记".into());
    }
    for note in &mut records {
        let fields = note.as_object_mut().ok_or("笔记内容字段无效")?;
        if fields.keys().any(|field| {
            !matches!(
                field.as_str(),
                "sourceId"
                    | "noteKey"
                    | "platform"
                    | "accountName"
                    | "scheduledAt"
                    | "title"
                    | "body"
                    | "topic"
                    | "tags"
                    | "imageIndexes"
                    | "productCard"
            )
        }) {
            return Err("笔记只能使用本会话已登记的素材及建档字段".into());
        }
        fields.insert("scanId".into(), json!(scan_id));
    }
    Ok(json!({"records":records}))
}

fn preview_summary(view: &Value, confirmable: bool) -> Value {
    let items: Vec<_> = view["records"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["status"] == "failed")
        .take(20)
        .map(|row| json!({"noteKey":row["noteKey"],"error":row["error"]}))
        .collect();
    json!({"status":if confirmable {"needs_confirmation"} else {"not_confirmable"},
        "previewId":if confirmable { view["previewId"].clone() } else { Value::Null },
        "summary":view["summary"],"failures":items})
}

pub(super) fn confirm_in_conversation(
    backend: &Arc<Backend>,
    thread: &str,
    preview_id: &str,
) -> Result<Value, String> {
    if !is_thread_id(preview_id) {
        return Err("建档预览编号无效".into());
    }
    let board = &backend.publishing_approvals.imports;
    let ticket = board
        .get(thread, Some(preview_id))?
        .ok_or("原会话的建档预览已变化或过期，请重新生成预览")?;
    if let Some(receipt) = ticket.receipt.get() {
        return Ok(receipt.clone());
    }
    let receipt = import_confirm::confirm_prepared(
        Arc::clone(backend),
        &ticket.scope.project,
        preview_id,
        &ticket.prepared,
        || ticket.scope.connection(backend, thread).map(|_| ()),
    )?;
    let _ = ticket.receipt.set(receipt.clone());
    Ok(receipt)
}

pub(super) fn account_view(data: &Value) -> Value {
    let mut rows = Vec::new();
    for platform in [Platform::Xiaohongshu, Platform::Douyin] {
        let Some(bindings) = data["authorizationBindings"][platform.key()].as_object() else {
            continue;
        };
        for (name, id) in bindings {
            let Some(id) = id.as_str() else { continue };
            let account = import_preview::current_account(&data["accounts"], platform, name, id);
            let available = account.is_ok_and(|account| {
                account["loginStatus"] == 1
                    && account["frozen"] != true
                    && account["authenticated"] != false
                    && account["operable"] != false
            });
            rows.push(json!({"name":name,"platform":platform.key(),"available":available}));
        }
    }
    json!({"accounts":rows})
}

pub(super) fn job(backend: &Backend, project: &str, id: &str) -> Result<Value, String> {
    let result = import_confirm::job(backend, project, id)?;
    Ok(
        json!({"id":result["id"],"state":result["state"],"progress":result["progress"],
        "message":result["message"],"results":result["results"]}),
    )
}

fn latest_turn(server: &AppServer, thread: &str) -> Result<Value, String> {
    Ok(server.request(
        "thread/turns/list",
        json!({"threadId":thread,"limit":1,"sortDirection":"desc","itemsView":"notLoaded"}),
    )?["data"][0]
        .take())
}

fn check_completed(backend: &Backend, ticket: &Ticket, thread: &str) -> Result<(), String> {
    let server = ticket.scope.connection(backend, thread)?;
    if server.owned_turn(thread).is_some() {
        return Err("请等原发布回合结束后核对预览".into());
    }
    let info = server.request(
        "thread/read",
        json!({"threadId":thread,"includeTurns":false}),
    )?;
    let latest = latest_turn(&server, thread)?;
    if info["thread"]["id"] != thread
        || info["thread"]["cwd"] != json!(ticket.scope.anchor.path())
        || latest["id"] != ticket.turn
        || latest["status"] != "completed"
    {
        return Err("原发布回合已变化，请在本会话重新预览".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Decision {
    preview_id: String,
    confirmed: bool,
}

pub(in crate::backend) fn route<'a>(method: &Method, path: &'a str) -> Option<&'a str> {
    let suffix = match *method {
        Method::GET => "/publishing-preview",
        Method::POST => "/publishing-preview/confirm",
        _ => return None,
    };
    path.strip_prefix("/api/conversations/")?
        .strip_suffix(suffix)
        .filter(|thread| is_thread_id(thread))
}

pub(in crate::backend) async fn handle(
    backend: Arc<Backend>,
    thread: String,
    method: Method,
    body: Incoming,
) -> Response<Body> {
    let mut decision = None;
    if method == Method::POST {
        let Ok(body) = Limited::new(body, 2048).collect().await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "建档确认参数过大");
        };
        match serde_json::from_slice::<Decision>(&body.to_bytes()) {
            Ok(input) if input.confirmed && is_thread_id(&input.preview_id) => {
                decision = Some(input)
            }
            _ => return error(StatusCode::BAD_REQUEST, "请明确确认已核对的原发布预览"),
        };
    }
    match tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let board = &backend.publishing_approvals.imports;
        let Some(decision) = decision else {
            return Ok(board
                .get(&thread, None)?
                .filter(|ticket| check_completed(&backend, ticket, &thread).is_ok())
                .map(|ticket| ticket.visible())
                .unwrap_or_default());
        };
        let _mutation = backend
            .native_mutation
            .lock()
            .map_err(|_| "原发布会话暂不可确认")?;
        let ticket = board
            .get(&thread, Some(&decision.preview_id))?
            .ok_or("原会话的建档预览已变化或过期")?;
        check_completed(&backend, &ticket, &thread)?;
        if let Some(receipt) = ticket.receipt.get() {
            return Ok(receipt.clone());
        }
        let receipt = import_confirm::confirm_prepared(
            Arc::clone(&backend),
            &ticket.scope.project,
            &decision.preview_id,
            &ticket.prepared,
            || ticket.scope.connection(&backend, &thread).map(|_| ()),
        )?;
        let _ = ticket.receipt.set(receipt.clone());
        Ok(receipt)
    })
    .await
    {
        Ok(Ok(value)) => {
            let mut response = json_response(StatusCode::OK, value);
            response.headers_mut().insert(
                hyper::header::CACHE_CONTROL,
                hyper::header::HeaderValue::from_static("private, no-store"),
            );
            response
        }
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "建档确认结果待核对"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_import_ticket_is_thread_scoped_and_retains_only_the_original_card() {
        let project_dir = tempfile::tempdir().unwrap();
        let session = Session::new(
            Weak::new(),
            Arc::new(ProjectAnchor::fixture(project_dir.path())),
            "test-project",
        );
        let tickets = Tickets::default();
        let first = "00000000-0000-4000-8000-000000000001";
        let other = "00000000-0000-4000-8000-000000000002";
        let id = "00000000-0000-4000-8000-000000000003";
        let card = json!({"name":"应用文练习","skuId":"sku-12"});
        let view = json!({"previewId":id,"summary":{"ready":1},
            "records":[{"status":"preview","noteKey":"owned-note","productCard":card}]});
        let prepared = json!({"approvalFingerprint":"approved-digest","proof":{"entries":[{"productCard":card}]}});
        tickets
            .offer(
                first,
                Ticket {
                    scope: Arc::clone(&session.scope),
                    turn: "turn-one".into(),
                    expires: Instant::now() + LIFETIME,
                    view: view.clone(),
                    prepared: prepared.clone(),
                    bytes: 100,
                    receipt: OnceLock::new(),
                },
            )
            .unwrap();
        assert!(tickets.get(other, Some(id)).unwrap().is_none());
        assert!(tickets.get(first, Some(other)).unwrap().is_none());
        let ticket = tickets.get(first, Some(id)).unwrap().unwrap();
        assert_eq!(ticket.visible(), view);
        assert_eq!(ticket.prepared, prepared);
        assert_eq!(ticket.scope.project, "test-project");
        assert_eq!(ticket.turn, "turn-one");
        assert_eq!(
            preview_summary(&view, true),
            json!({"status":"needs_confirmation","summary":{"ready":1},"failures":[]})
        );
        ticket.receipt.set(json!({"jobId":id})).unwrap();
        assert_eq!(
            tickets.get(first, None).unwrap().unwrap().visible()["jobId"],
            id
        );
        tickets.clear(first).unwrap();
        assert!(tickets.get(first, Some(id)).unwrap().is_none());
    }

    #[test]
    fn conversation_import_uses_only_the_current_scan_and_exposes_no_confirm_action() {
        let card = json!({"skuId":"sku-12"});
        let records = prepare_records(
            vec![json!({"sourceId":"source-one","noteKey":"owned-note",
            "imageIndexes":[3,1],"productCard":card})],
            "original-scan",
        )
        .unwrap();
        assert_eq!(records["records"][0]["scanId"], "original-scan");
        assert_eq!(records["records"][0]["imageIndexes"], json!([3, 1]));
        assert_eq!(records["records"][0]["productCard"], card);
        for field in [
            "path",
            "relativePath",
            "projectId",
            "scanId",
            "channel",
            "bitbrowser",
        ] {
            assert!(prepare_records(vec![json!({(field):"unapproved"})], "original-scan").is_err());
        }
        assert!(
            serde_json::from_value::<super::super::Action>(json!({"action":"importConfirm"}))
                .is_err()
        );
        let scope = "/api/conversations/00000000-0000-4000-8000-000000000001/publishing-preview";
        assert!(route(&Method::GET, scope).is_some());
        assert!(route(&Method::POST, scope).is_none());
        let confirm = format!("{scope}/confirm");
        assert!(route(&Method::POST, &confirm).is_some());
        assert!(route(&Method::GET, &confirm).is_none());
        assert!(
            serde_json::from_value::<Decision>(json!({"previewId":"original",
            "confirmed":true,"approvalFingerprint":"model-chosen-digest"}))
            .is_err()
        );
    }
}
