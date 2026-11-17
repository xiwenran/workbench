use super::*;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use hyper::header::{HeaderValue, CONTENT_TYPE};
use hyper::service::service_fn;
use hyper::{Method, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use std::net::{Ipv4Addr, TcpListener};
use std::sync::atomic::AtomicUsize;
use tokio::sync::oneshot;

#[test]
#[ignore = "requires the pinned Codex resources"]
fn native_engine_preserves_approval_and_review_against_an_isolated_provider() {
    let resource = PathBuf::from(
        std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("pinned resources required"),
    );
    let runtime = Runtime::load(&resource).unwrap();
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap();
    let codex = crate::profile::safe_subdir(&home, "codex").unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let (shutdown, stop) = oneshot::channel::<()>();
    let provided = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&provided);
    let provider = thread::spawn(move || serve_fixture(listener, stop, count));
    let mut command = runtime.command(&codex, &home).unwrap();
    let mut flags = vec![
        "model_provider=\"fixture\"".to_owned(),
        "model_providers.fixture.name=\"Offline fixture\"".to_owned(),
        format!("model_providers.fixture.base_url=\"http://{address}/v1\""),
        "model_providers.fixture.wire_api=\"responses\"".to_owned(),
        "model_providers.fixture.requires_openai_auth=false".to_owned(),
        "model_providers.fixture.supports_websockets=false".to_owned(),
        "features.remote_plugin=false".to_owned(),
        "web_search=\"disabled\"".to_owned(),
    ];
    for flag in flags.drain(..) {
        command.arg("-c").arg(flag);
    }
    command.args(["app-server", "--listen", "stdio://"]);
    let server = AppServer::start(command).unwrap();
    let events = server.subscribe();
    let test_runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let thread = server.request("thread/start", json!({"cwd":home,"modelProvider":"fixture","model":"gpt-6-sol",
        "approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":"read-only","historyMode":"legacy"})).unwrap();
    let thread_id = thread["thread"]["id"].as_str().unwrap();
    let turn = server.request("turn/start", json!({"threadId":thread_id,"input":[{"type":"text","text":"验证隔离环境的原生审批。","text_elements":[]}]})).unwrap();
    let turn_id = turn["turn"]["id"].as_str().unwrap();
    let (mut events, approval) = wait_event(
        &test_runtime,
        events,
        "item/commandExecution/requestApproval",
    );
    assert_eq!(approval["params"]["threadId"], thread_id);
    assert_eq!(approval["params"]["turnId"], turn_id);
    let request_id = approval["requestId"].as_str().unwrap();
    let nonce = approval["connectionNonce"].as_str().unwrap();
    assert!(server
        .respond_approval(
            thread_id,
            request_id,
            "expired",
            json!({"decision":"accept"})
        )
        .is_err());
    server
        .respond_approval(thread_id, request_id, nonce, json!({"decision":"decline"}))
        .unwrap();
    assert!(server
        .respond_approval(thread_id, request_id, nonce, json!({"decision":"accept"}))
        .is_err());
    let resolution = wait_event(&test_runtime, events, "serverRequest/resolved");
    events = resolution.0;
    assert_eq!(
        request_key(&resolution.1["params"]["requestId"]).as_deref(),
        Some(request_id)
    );
    let turn_end = wait_event(&test_runtime, events, "turn/completed");
    assert_eq!(turn_end.1["params"]["turn"]["status"], "completed");

    let review = server.request("review/start", json!({"threadId":thread_id,"target":{"type":"custom","instructions":"检查隔离环境的审查结果回读。"},"delivery":"inline"})).unwrap();
    let review_turn = review["turn"]["id"].as_str().unwrap();
    let finished = wait_turn(&test_runtime, turn_end.0, review_turn);
    assert_eq!(finished["params"]["turn"]["status"], "completed");
    let history = server
        .request(
            "thread/read",
            json!({"threadId":thread_id,"includeTurns":true}),
        )
        .unwrap();
    let items = history["thread"]["turns"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|turn| turn["items"].as_array().into_iter().flatten());
    assert!(items
        .into_iter()
        .any(|item| item["type"] == "exitedReviewMode"
            && item["review"]
                .as_str()
                .is_some_and(|text| text.contains("离线审查样本"))));
    assert!(provided.load(Ordering::SeqCst) >= 3);
    drop(server);
    shutdown.send(()).unwrap();
    provider.join().unwrap();
}

fn wait_event(
    runtime: &tokio::runtime::Runtime,
    mut events: broadcast::Receiver<Value>,
    method: &str,
) -> (broadcast::Receiver<Value>, Value) {
    let result = runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["method"].as_str() == Some(method) {
                    return event;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("未收到原生事件 {method}"))
    });
    (events, result)
}

fn wait_turn(
    runtime: &tokio::runtime::Runtime,
    mut events: broadcast::Receiver<Value>,
    id: &str,
) -> Value {
    loop {
        let (remaining, event) = wait_event(runtime, events, "turn/completed");
        if event["params"]["turn"]["id"].as_str() == Some(id) {
            return event;
        }
        events = remaining;
    }
}

fn serve_fixture(listener: TcpListener, mut stop: oneshot::Receiver<()>, count: Arc<AtomicUsize>) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        loop {
            let accepted =
                tokio::select! { _ = &mut stop => break, accepted = listener.accept() => accepted };
            let (socket, _) = accepted.unwrap();
            let count = count.clone();
            tokio::spawn(async move {
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(
                        TokioIo::new(socket),
                        service_fn(move |request| {
                            let count = count.clone();
                            async move {
                                let valid = request.method() == Method::POST
                                    && request.uri().path() == "/v1/responses";
                                let mut result = if valid
                                    && Limited::new(request.into_body(), 4 * 1024 * 1024)
                                        .collect()
                                        .await
                                        .is_ok()
                                {
                                    let number = count.fetch_add(1, Ordering::SeqCst);
                                    Response::new(Full::new(Bytes::from(provider_response(number))))
                                } else {
                                    let mut result = Response::new(Full::new(Bytes::new()));
                                    *result.status_mut() = StatusCode::NOT_FOUND;
                                    result
                                };
                                result.headers_mut().insert(
                                    CONTENT_TYPE,
                                    HeaderValue::from_static("text/event-stream"),
                                );
                                Ok::<_, Infallible>(result)
                            }
                        }),
                    )
                    .await;
            });
        }
    });
}

fn provider_response(number: usize) -> String {
    let id = format!("fixture-response-{number}");
    let item = if number == 0 {
        let args = json!({"cmd":"echo isolated-fixture","sandbox_permissions":"require_escalated","justification":"Isolated approval test"});
        json!({"type":"function_call","call_id":"approval-fixture","name":"exec_command","arguments":args.to_string()})
    } else {
        let text = if number == 1 {
            "收到拒绝决定。".to_owned()
        } else {
            json!({"findings":[],"overall_correctness":"patch is correct","overall_explanation":"离线审查样本","overall_confidence_score":0.95}).to_string()
        };
        json!({"type":"message","role":"assistant","id":format!("fixture-message-{number}"),"content":[{"type":"output_text","text":text}]})
    };
    [json!({"type":"response.created","response":{"id":id}}),json!({"type":"response.output_item.done","item":item}),
        json!({"type":"response.completed","response":{"id":id,"usage":{"input_tokens":0,"input_tokens_details":null,
            "output_tokens":0,"output_tokens_details":null,"total_tokens":0}}})]
        .iter().map(|event| format!("data: {event}\n\n")).collect()
}
