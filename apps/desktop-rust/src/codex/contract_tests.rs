use super::*;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use hyper::header::{HeaderValue, CONTENT_TYPE};
use hyper::service::service_fn;
use hyper::{Method, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use std::io::{BufRead, BufReader, Read};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::atomic::AtomicUsize;
use tokio::sync::oneshot;

#[cfg(unix)]
#[test]
fn collaboration_answer_is_scoped_and_confirms_only_a_sent_native_reply() {
    let mut fixture = Command::new("/bin/sh");
    fixture.args(["-c", r#"
        IFS= read -r initialize || exit 1
        printf '%s\n' '{"id":1,"result":{}}'
        IFS= read -r initialized || exit 1
        printf '%s\n' '{"id":"cancelled","method":"item/tool/requestUserInput","params":{"threadId":"owner","turnId":"active","questions":[{"id":"prompt","options":[{"label":"是"}]}]}}'
        printf '%s\n' '{"method":"serverRequest/resolved","params":{"threadId":"owner","requestId":"cancelled"}}'
        printf '%s\n' '{"id":"question","method":"item/tool/requestUserInput","params":{"threadId":"owner","turnId":"active","questions":[{"id":"prompt","options":[{"label":"是"}]}]}}'
        IFS= read -r reply || exit 1
        case "$reply" in
            *'"id":"question"'*'"answers"'*) ;;
            *) exit 1 ;;
        esac
        printf '%s\n' '{"method":"serverRequest/resolved","params":{"threadId":"wrong-owner","requestId":"question"}}'
        printf '%s\n' '{"method":"serverRequest/resolved","params":{"threadId":"owner","requestId":"question"}}'
        IFS= read -r finish
    "#]);
    let server = AppServer::start(fixture).unwrap();
    let wait = |ready: &dyn Fn() -> bool| {
        let until = std::time::Instant::now() + Duration::from_secs(2);
        while !ready() {
            assert!(std::time::Instant::now() < until, "native fixture did not respond");
            std::thread::sleep(Duration::from_millis(5));
        }
    };
    wait(&|| server.collaboration_questions("owner", "active").is_ok_and(|requests|
        requests.iter().any(|request| request["requestId"] == "question")));
    assert!(server.collaboration_questions("owner", "old").unwrap().is_empty());
    assert!(server.collaboration_questions("wrong-owner", "active").unwrap().is_empty());
    let root = tempfile::tempdir().unwrap();
    let answers = json!({"answers":{"prompt":{"answers":["是"]}}});
    assert!(server.respond_scoped_approval(root.path(), "owner", "question", "wrong-nonce",
        answers.clone(), Some("active")).is_err());
    assert!(server.respond_scoped_approval(root.path(), "owner", "question", server.connection_nonce(),
        answers.clone(), Some("old")).is_err());
    assert!(server.respond_scoped_approval(root.path(), "wrong-owner", "question", server.connection_nonce(),
        answers.clone(), Some("active")).is_err());
    server.respond_scoped_approval(root.path(), "owner", "question", server.connection_nonce(),
        answers, Some("active")).unwrap();
    wait(&|| server.collaboration_answer_resolved("owner", "active", "question"));
    assert!(!server.collaboration_answer_resolved("wrong-owner", "active", "question"));
    assert!(!server.collaboration_answer_resolved("owner", "old", "question"));
    assert!(!server.collaboration_answer_resolved("owner", "active", "cancelled"));
}

#[test]
#[ignore = "requires the pinned Codex resources"]
fn collaboration_runs_handoffs_and_recovers_with_an_isolated_provider() {
    use crate::backend::Engine;
    use crate::conversations::{collab_executor as native, sending};
    use crate::workspace::{write_json, Workspace};

    let resource = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
    let runtime = Runtime::load(&resource).unwrap();
    assert_eq!(runtime.version(), "0.169.1");
    let root = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(root.path()).unwrap();
    let data = crate::profile::safe_subdir(&home, "appData").unwrap();
    let codex = crate::profile::safe_subdir(&data, "codex").unwrap();
    let project = crate::profile::safe_subdir(&home, "project").unwrap();
    let state = crate::profile::safe_subdir(&data, "state").unwrap();
    let db = rusqlite::Connection::open(state.join("content-workbench.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, status TEXT,
        primary_language TEXT, created_at TEXT, updated_at TEXT, last_opened_at TEXT);").unwrap();
    db.execute("INSERT INTO projects VALUES ('fixture', '协作样本', ?, 'draft', 'zh', '0', '0', '0')",
        [project.to_str().unwrap()]).unwrap();
    drop(db);
    let workspace = Workspace::new(data.clone(), home.join("projects"));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let (shutdown, stop) = oneshot::channel::<()>();
    let count = Arc::new(AtomicUsize::new(2));
    let served = count.clone();
    let provider = thread::spawn(move || serve_fixture(listener, stop, served, Default::default(),
        Default::default(), Default::default(), Default::default(), Default::default()));
    let fixture = |runtime: &Runtime| {
        let mut command = runtime.command(&codex, &home).unwrap();
        for config in [
            "model_provider=\"fixture\"".into(),
            "model_providers.fixture.name=\"Offline fixture\"".into(),
            format!("model_providers.fixture.base_url=\"http://{address}/v1\""),
            "model_providers.fixture.wire_api=\"responses\"".into(),
            "model_providers.fixture.requires_openai_auth=false".into(),
            "model_providers.fixture.supports_websockets=false".into(),
            "features.remote_plugin=false".into(),
            "web_search=\"disabled\"".into(),
        ] {
            command.arg("-c").arg(config);
        }
        command.args(["app-server", "--listen", "stdio://"]);
        Arc::new(AppServer::start(command).unwrap())
    };
    let server = fixture(&runtime);
    let engine = Engine { runtime, app_data:data.clone(), codex_home:codex.clone(), home:home.clone(),
        connection:Mutex::new(Some(server.clone())) };
    let events = server.subscribe();
    let time = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
    let environments = json!([{"environmentId":"local","cwd":project,"runtimeWorkspaceRoots":[project]}]);
    let parent_policy = "fixture-parent";
    let parent = server.request("thread/start", json!({"cwd":project,"modelProvider":"fixture","model":"gpt-6.2-sol",
        "approvalPolicy":"never","approvalsReviewer":"user","environments":environments,
        "permissions":parent_policy,"dynamicTools":[],"historyMode":"legacy","config":{"model_reasoning_effort":"medium",
        "default_permissions":parent_policy,"permissions":{(parent_policy):{"extends":":read-only",
        "filesystem":{(project.to_str().unwrap()):"write"},"network":{"enabled":false}}}}})).unwrap();
    let owner = parent["thread"]["id"].as_str().unwrap();
    write_json(&data.join("codex-managed-conversation-links.json"), &json!([
        {"threadId":owner,"cwd":project,"provider":"fixture","projectId":"fixture"}
    ])).unwrap();
    let turn = server.request("turn/start", json!({"threadId":owner,"permissions":parent_policy,
        "environments":environments,"model":"gpt-6.2-sol","effort":"medium","approvalPolicy":"never","approvalsReviewer":"user",
        "input":[{"type":"text","text":"确认项目现场","text_elements":[]}]})).unwrap();
    assert_eq!(wait_turn(&time, events, turn["turn"]["id"].as_str().unwrap())["params"]["turn"]["status"], "completed");

    let document = project.join("draft.md");
    let task = json!({"taskId":uuid::Uuid::new_v4().to_string(),"controllerThreadId":owner,
        "projectId":"fixture","cwd":project,"generation":1,"contract":{"name":"隔离执行","goal":"形成离线结果","writableFiles":[document]}});
    let start_worker = |mut task: Value, continuation: Option<&str>| {
        let mut receipt = None;
        let events = server.subscribe();
        let turn = native::start(&engine, &workspace, owner, &task, continuation, |thread, execution| {
            receipt = Some((thread.to_owned(), execution.clone()));
            Ok(())
        }).unwrap();
        let (id, execution) = receipt.unwrap();
        task["executorThreadId"] = id.into();
        task["execution"] = execution;
        task["currentTurnId"] = json!(turn);
        assert_eq!(wait_turn(&time, events, &turn)["params"]["turn"]["status"], "completed");
        assert_eq!(native::read(&engine, &workspace, &task, true).unwrap()["id"], turn);
        task
    };
    let mut task = start_worker(task, None);
    let worker = task["executorThreadId"].as_str().unwrap().to_owned();
    assert!(sending::turn(&engine, &workspace, &worker, &json!({"text":"请求另开回合"}), false).is_err());
    let mut wrong = task.clone();
    wrong["projectId"] = "another".into();
    assert!(native::read(&engine, &workspace, &wrong, false).is_err());
    let mut wrong = task.clone();
    wrong["contract"]["writableFiles"] = json!([project]);
    assert!(native::read(&engine, &workspace, &wrong, false).is_err());
    let delivery_events = server.subscribe();
    let delivery = native::send(&engine, &workspace, &task, "仅向原执行者补充").unwrap();
    assert!(delivery.new_turn);
    assert_eq!(delivery.previous_turn["id"], task["currentTurnId"]);
    task["currentTurnId"] = json!(delivery.turn_id);
    assert_eq!(wait_turn(&time, delivery_events, &delivery.turn_id)["params"]["turn"]["status"], "completed");

    let mut next_worker = task.clone();
    next_worker["generation"] = 2.into();
    next_worker["executorThreadId"] = Value::Null;
    next_worker["currentTurnId"] = Value::Null;
    let next_worker = start_worker(next_worker, Some("按原合同接续"));
    assert_ne!(next_worker["executorThreadId"], task["executorThreadId"]);
    assert_eq!(native::read(&engine, &workspace, &task, false).unwrap()["id"], task["currentTurnId"]);

    let evidence = native::controller_evidence(&engine, &workspace, owner).unwrap();
    let abandoned_preview = uuid::Uuid::new_v4().to_string();
    let failed = native::start_controller(&engine, &workspace, owner, &abandoned_preview, &evidence,
        "这条消息不应送出", |_, _| Err("隔离样本阻断回执".into()));
    assert_eq!(failed.unwrap_err(), "隔离样本阻断回执");
    assert_eq!(native::controller_evidence(&engine, &workspace, owner).unwrap(), evidence);
    let preview = uuid::Uuid::new_v4().to_string();
    let replacement_events = server.subscribe();
    let mut candidate = None;
    let new_turn = native::start_controller(&engine, &workspace, owner, &preview, &evidence, "接续同一项目的已有任务", |id, link| {
        assert_eq!(link["controllerContinuation"]["state"], "candidate");
        candidate = Some(id.to_owned());
        Ok(())
    }).unwrap();
    let candidate = candidate.unwrap();
    assert!(sending::turn(&engine, &workspace, owner, &json!({"text":"绕过移交"}), false).is_err());
    assert!(sending::turn(&engine, &workspace, &candidate, &json!({"text":"提前接管"}), false).is_err());
    assert_eq!(wait_turn(&time, replacement_events, &new_turn)["params"]["turn"]["status"], "completed");
    native::verify_controller_candidate(&engine, &workspace, &candidate, &new_turn).unwrap();
    assert_eq!(native::controller_source_evidence(&engine, &workspace, owner, &preview).unwrap(), evidence);
    assert!(native::controller_source_evidence(&engine, &workspace, owner, &uuid::Uuid::new_v4().to_string()).is_err());
    native::finish_controller(&engine, owner, &candidate, &preview).unwrap();
    native::finish_controller(&engine, owner, &candidate, &preview).unwrap();
    assert!(native::controller(&engine, &workspace, owner).is_err());
    assert!(native::controller(&engine, &workspace, &candidate).is_ok());

    // Lose the app-server's loaded session state; the rollout is the native recovery evidence.
    drop(engine.connection.lock().unwrap().take());
    drop(server);
    let restarted = fixture(&engine.runtime);
    *engine.connection.lock().unwrap() = Some(restarted.clone());
    assert_eq!(native::read(&engine, &workspace, &next_worker, false).unwrap()["status"], "completed");
    let continued_events = restarted.subscribe();
    let next = sending::turn(&engine, &workspace, &candidate, &json!({"text":"移交后继续原项目"}), false).unwrap();
    assert_eq!(wait_turn(&time, continued_events, next["turnId"].as_str().unwrap())["params"]["turn"]["status"], "completed");
    assert!(!document.exists());
    assert_eq!(count.load(Ordering::SeqCst), 8);
    shutdown.send(()).unwrap();
    provider.join().unwrap();
}

#[test]
#[ignore = "requires the pinned Codex resources"]
fn native_engine_preserves_approval_and_review_against_an_isolated_provider() {
    let resource = PathBuf::from(
        std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").expect("pinned resources required"),
    );
    let runtime = Runtime::load(&resource).unwrap();
    let supports_process_paging = runtime.version() == "0.169.1";
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap();
    let app_data = crate::profile::safe_subdir(&home, "appData").unwrap();
    let codex = crate::profile::safe_subdir(&app_data, "codex").unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let (shutdown, stop) = oneshot::channel::<()>();
    let provided = Arc::new(AtomicUsize::new(0));
    let mention_seen = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let review_tool_count = Arc::new(AtomicUsize::new(usize::MAX));
    let continuation_seen = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fixed_rules_received = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hold_seen = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let count = Arc::clone(&provided);
    let seen = Arc::clone(&mention_seen);
    let tools = review_tool_count.clone();
    let holding = hold_seen.clone();
    let continuing = continuation_seen.clone();
    let rules = fixed_rules_received.clone();
    let provider = thread::spawn(move || serve_fixture(listener, stop, count, seen, tools, holding, continuing, rules));
    let config_path = codex.join("config.toml");
    let fixture_config = format!("[mcp_servers.recovery_fixture]\nurl = \"http://{address}/mcp\"\nenabled = true\n");
    fs::write(&config_path, &fixture_config).unwrap();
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
    let server = Arc::new(AppServer::start(command).unwrap());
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
    use crate::backend::{Engine, Server};
    let renderer = crate::profile::safe_subdir(&home, "renderer").unwrap();
    fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
    fs::write(renderer.join("workbench.wasm"), []).unwrap();
    let links_path = app_data.join("codex-managed-conversation-links.json");
    let http = Server::start(
        renderer,
        Engine {
            runtime,
            app_data,
            codex_home: codex,
            home: home.clone(),
            connection: Mutex::new(Some(server.clone())),
        },
    )
    .unwrap();
    let origin = http.origin();
    let exchange = post(
        &origin,
        "/_desktop/session",
        &format!("x-tuyan-launch: {}\r\n", http.launch_code),
        "",
    );
    assert!(exchange.starts_with("HTTP/1.1 200"));
    let cookie = exchange
        .lines()
        .find_map(|line| line.strip_prefix("set-cookie: "))
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let session = format!("Cookie: {cookie}\r\n");
    let events_route = format!("/api/conversations/{thread_id}/events");
    let mut stream = open_events(&origin, &events_route, &session, "old:0");
    let gap = next_sse(&mut stream);
    assert_eq!(gap["method"], "conversation/eventsGap");
    let snapshot = next_sse(&mut stream);
    assert_eq!(snapshot["method"], "conversation/approvalSnapshot");
    assert_eq!(snapshot["params"]["requests"][0]["requestId"], request_id);
    assert_eq!(snapshot["params"]["requests"][0]["connectionNonce"], nonce);
    let mut replay = open_events(&origin, &events_route, &session, &format!("{nonce}:0"));
    let first = next_sse(&mut replay);
    assert_eq!(first["params"]["threadId"], thread_id);
    assert_eq!(first["epoch"], nonce);
    assert!(first["requestId"].is_null());
    drop(replay);
    let route = format!("/api/conversations/{thread_id}/approvals/{request_id}");
    let decline = json!({"connectionNonce":nonce,"decision":"decline"}).to_string();
    assert!(post(&origin, &route, "", &decline).starts_with("HTTP/1.1 401"));
    let other_thread =
        format!("/api/conversations/00000000-0000-4000-8000-000000000001/approvals/{request_id}");
    assert!(post(&origin, &other_thread, &session, &decline).starts_with("HTTP/1.1 400"));
    assert!(post(
        &origin,
        &route,
        &session,
        r#"{"connectionNonce":"expired","decision":"accept"}"#
    )
    .starts_with("HTTP/1.1 400"));
    fs::write(
        &links_path,
        json!([{"threadId":thread_id,"hostTask":{}}]).to_string(),
    )
    .unwrap();
    let rejected = post(&origin, &route, &session, &decline);
    assert!(rejected.starts_with("HTTP/1.1 400") && rejected.contains("只接受文本答案"));
    fs::write(&links_path, "[]").unwrap();
    let reply = post(&origin, &route, &session, &decline);
    assert!(
        reply.starts_with("HTTP/1.1 200"),
        "choices: {}\n{reply}",
        approval["params"]["availableDecisions"]
    );
    assert!(post(&origin, &route, &session, &decline).starts_with("HTTP/1.1 400"));
    let resolved = (0..64)
        .map(|_| next_sse(&mut stream))
        .find(|event| event["method"] == "serverRequest/resolved")
        .unwrap();
    assert_eq!(
        request_key(&resolved["params"]["requestId"]).as_deref(),
        Some(request_id)
    );
    let mut reconnect = open_events(
        &origin,
        &events_route,
        &session,
        resolved["eventId"].as_str().unwrap(),
    );
    let snapshot = (0..64)
        .map(|_| next_sse(&mut reconnect))
        .find(|event| event["method"] == "conversation/approvalSnapshot")
        .unwrap();
    assert_eq!(snapshot["params"]["requests"], json!([]));
    drop(reconnect);
    drop(stream);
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
    let directory = json!({"cwd":home}).to_string();
    assert!(post(
        &origin,
        "/api/conversations/directories",
        &session,
        &directory
    )
    .starts_with("HTTP/1.1 201"));
    let created = post(&origin, "/api/conversations", &session, &directory);
    assert!(created.starts_with("HTTP/1.1 201"), "{created}");
    let created: Value = serde_json::from_str(created.split_once("\r\n\r\n").unwrap().1).unwrap();
    let new_thread = created["thread"]["id"].as_str().unwrap();
    let recent_path = format!("/api/conversations/{new_thread}?recent=1");
    let empty_history = empty_request("GET", &origin, &recent_path, &session);
    assert!(empty_history.starts_with("HTTP/1.1 200"), "{empty_history}");
    let empty_history: Value = serde_json::from_str(empty_history.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(empty_history["turns"], json!([]));
    let turns = format!("/api/conversations/{new_thread}/turns");
    let original = format!("/api/conversations/{thread_id}/turns");
    assert!(post(
        &origin,
        &original,
        &session,
        r#"{"text":"既有会话不得绕过规则"}"#
    )
    .starts_with("HTTP/1.1 400"));
    let events = server.subscribe();
    let before_submit = provided.load(Ordering::SeqCst);
    let input =
        json!({"text":"请回覆隔离测试","submissionId":"00000000-0000-4000-8000-000000000003",
             "execution":{"model":"gpt-6-sol","effort":"medium"}});
    let sent = post(&origin, &turns, &session, &input.to_string());
    assert!(sent.starts_with("HTTP/1.1 201"), "{sent}");
    let sent: Value = serde_json::from_str(sent.split_once("\r\n\r\n").unwrap().1).unwrap();
    let turn = sent["turnId"].as_str().unwrap();
    let duplicate = post(&origin, &turns, &session, &input.to_string());
    assert!(duplicate.starts_with("HTTP/1.1 201"), "{duplicate}");
    let duplicate: Value =
        serde_json::from_str(duplicate.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(duplicate, sent);
    let mut changed_model = input.clone();
    changed_model["execution"]["effort"] = "high".into();
    assert!(post(&origin, &turns, &session, &changed_model.to_string()).starts_with("HTTP/1.1 400"));
    assert!(post(
        &origin,
        &turns,
        &session,
        &json!({"text":"different","submissionId":input["submissionId"]}).to_string()
    )
    .starts_with("HTTP/1.1 400"));
    let terminal = wait_turn(&test_runtime, events, turn);
    assert_eq!(terminal["params"]["threadId"], new_thread);
    assert_eq!(terminal["params"]["turn"]["status"], "completed");
    assert_eq!(provided.load(Ordering::SeqCst), before_submit + 1);
    let native = server.request("thread/read", json!({"threadId":new_thread})).unwrap();
    let rollout = native["thread"]["path"].as_str().unwrap();
    let context = fs::read_to_string(rollout).unwrap().lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|event| event["type"] == "turn_context" && event["payload"]["turn_id"] == turn).unwrap();
    assert_eq!(context["payload"]["model"], "gpt-6-sol");
    assert_eq!(context["payload"]["effort"], "medium");
    println!("原生会话模型与思考强度回读通过");
    let picture = home.join("附件.png");
    image::RgbImage::from_pixel(2, 2, image::Rgb([31, 82, 151]))
        .save(&picture)
        .unwrap();
    let attachments = json!([
        {"path":picture,"name":"附件.png","type":"localImage"},
        {"path":home.join("renderer"),"name":"界面资料","type":"mention"}
    ]);
    assert!(post(&origin, &turns, &session, &json!({"text":input["text"],"submissionId":input["submissionId"],"attachments":attachments}).to_string()).starts_with("HTTP/1.1 400"));
    let malformed = json!({"text":"", "attachments":[{"path":home.join(".git"),"name":"受保护目录","type":"mention"}]});
    assert!(post(&origin, &turns, &session, &malformed.to_string()).starts_with("HTTP/1.1 400"));
    let events = server.subscribe();
    let accepted = post(
        &origin,
        &turns,
        &session,
        &json!({"text":"","attachments":attachments}).to_string(),
    );
    assert!(accepted.starts_with("HTTP/1.1 201"), "{accepted}");
    let accepted: Value = serde_json::from_str(accepted.split_once("\r\n\r\n").unwrap().1).unwrap();
    let attachment_turn = accepted["turnId"].as_str().unwrap();
    let completed = wait_turn(&test_runtime, events, attachment_turn);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    let attachment_history = server
        .request(
            "thread/read",
            json!({"threadId":new_thread,"includeTurns":true}),
        )
        .unwrap();
    let persisted = attachment_history["thread"]["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|turn| turn["id"] == attachment_turn)
        .unwrap();
    let message = persisted["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "userMessage")
        .unwrap();
    let content = message["content"].as_array().unwrap();
    assert!(content
        .iter()
        .any(|item| item["type"] == "localImage" && item["path"].as_str() == picture.to_str()));
    assert!(
        mention_seen.load(Ordering::SeqCst),
        "原生引擎未在模型请求中传递文件引用；历史类型：{:?}",
        content
            .iter()
            .filter_map(|item| item["type"].as_str())
            .collect::<Vec<_>>()
    );
    let active_events = server.subscribe();
    let held = post(&origin, &turns, &session, r#"{"text":"fixture-hold-active","submissionId":"00000000-0000-4000-8000-000000000020"}"#);
    assert!(held.starts_with("HTTP/1.1 201"), "{held}");
    let held: Value = serde_json::from_str(held.split_once("\r\n\r\n").unwrap().1).unwrap();
    let active_turn = held["turnId"].as_str().unwrap();
    wait_for_hold(&hold_seen);
    let steer_route = format!("/api/conversations/{new_thread}/steer");
    let stop_route = format!("/api/conversations/{new_thread}/interrupt");
    let queue_route = format!("/api/conversations/{new_thread}/queue");
    let compact_route = format!("/api/conversations/{new_thread}/compact");
    assert!(post(&origin, &compact_route, &session, "{}").starts_with("HTTP/1.1 400"));
    let queue_id = "00000000-0000-4000-8000-000000000044";
    let queued = json!({"expectedTurnId":active_turn,"input":{"text":"取消的排队正文","submissionId":queue_id}}).to_string();
    let accepted = post(&origin, &queue_route, &session, &queued);
    assert!(accepted.starts_with("HTTP/1.1 200"), "{accepted}");
    let queue_file = links_path.with_file_name("conversation-queued-drafts.json");
    let pending: Value = serde_json::from_slice(&fs::read(&queue_file).unwrap()).unwrap();
    assert_eq!(pending[new_thread]["pending"]["input"]["text"], "取消的排队正文");
    let retry = post(&origin, &queue_route, &session, &queued);
    assert_eq!(retry.split_once("\r\n\r\n").unwrap().1, accepted.split_once("\r\n\r\n").unwrap().1);
    let unrelated = json!({"expectedTurnId":active_turn,"input":{"text":"另一条"}}).to_string();
    assert!(post(&origin, &queue_route, &session, &unrelated).starts_with("HTTP/1.1 400"));
    let wrong = format!("{queue_route}?id=00000000-0000-4000-8000-000000000045");
    assert!(delete(&origin, &wrong, &session).starts_with("HTTP/1.1 409"));
    let cancel = format!("{queue_route}?id={queue_id}");
    let cancelled = delete(&origin, &cancel, &session);
    assert!(cancelled.starts_with("HTTP/1.1 200") && cancelled.contains("取消的排队正文"), "{cancelled}");
    assert_eq!(delete(&origin, &cancel, &session).split_once("\r\n\r\n").unwrap().1,
        cancelled.split_once("\r\n\r\n").unwrap().1);
    let persisted_cancel: Value = serde_json::from_slice(&fs::read(&queue_file).unwrap()).unwrap();
    assert!(persisted_cancel[new_thread]["pending"].is_null());
    assert_eq!(persisted_cancel[new_thread]["cancelled"]["input"]["text"], "取消的排队正文");
    assert_eq!(persisted_cancel[new_thread]["cancelled"]["restorePending"], true);
    let taken = delete(&origin, &format!("{cancel}&restored=1"), &session);
    assert!(taken.starts_with("HTTP/1.1 200") && taken.contains("\"restored\":true"), "{taken}");
    let taken_on_disk: Value = serde_json::from_slice(&fs::read(&queue_file).unwrap()).unwrap();
    assert_eq!(taken_on_disk[new_thread]["cancelled"]["restorePending"], false);
    let stale = json!({"expectedTurnId":attachment_turn}).to_string();
    assert!(post(&origin, &stop_route, &session, &stale).starts_with("HTTP/1.1 400"));
    let steering = json!({"expectedTurnId":active_turn,"text":"隔离追加正文","submissionId":"00000000-0000-4000-8000-000000000021"}).to_string();
    let steered = post(&origin, &steer_route, &session, &steering);
    assert!(steered.starts_with("HTTP/1.1 200"), "{steered}");
    assert_eq!(post(&origin, &steer_route, &session, &steering).split_once("\r\n\r\n").unwrap().1,
        steered.split_once("\r\n\r\n").unwrap().1);
    hold_seen.store(false, Ordering::SeqCst);
    let terminal = wait_turn(&test_runtime, active_events, active_turn);
    assert_eq!(terminal["params"]["turn"]["status"], "completed");
    let continued = server.request("thread/turns/list", json!({"threadId":new_thread,"limit":1,"sortDirection":"desc","itemsView":"full"})).unwrap();
    assert_eq!(continued["data"][0]["id"], active_turn);
    let appended: Vec<_> = continued["data"][0]["items"].as_array().unwrap().iter()
        .flat_map(|item| item["content"].as_array().into_iter().flatten())
        .filter(|part| part["text"] == "隔离追加正文").collect();
    assert_eq!(appended.len(), 1, "{continued}");
    assert!(!continued.to_string().contains("取消的排队正文"));

    let controlled = server.subscribe();
    let held = post(&origin, &turns, &session, r#"{"text":"fixture-hold-active","submissionId":"00000000-0000-4000-8000-000000000022"}"#);
    assert!(held.starts_with("HTTP/1.1 201"), "{held}");
    let held: Value = serde_json::from_str(held.split_once("\r\n\r\n").unwrap().1).unwrap();
    let stopped_turn = held["turnId"].as_str().unwrap();
    wait_for_hold(&hold_seen);
    let after_stop = json!({"expectedTurnId":stopped_turn,"input":{"text":"停止后的排队正文",
        "submissionId":"00000000-0000-4000-8000-000000000046"}}).to_string();
    let queued = post(&origin, &queue_route, &session, &after_stop);
    assert!(queued.starts_with("HTTP/1.1 200"), "{queued}");
    let wrong_turn = json!({"expectedTurnId":active_turn,"text":"晚到追加"}).to_string();
    assert!(post(&origin, &steer_route, &session, &wrong_turn).starts_with("HTTP/1.1 400"));
    let stopping = json!({"expectedTurnId":stopped_turn}).to_string();
    let queued_events = server.subscribe();
    let stopped = post(&origin, &stop_route, &session, &stopping);
    assert!(stopped.starts_with("HTTP/1.1 200"), "{stopped}");
    let terminal = wait_turn(&test_runtime, controlled, stopped_turn);
    hold_seen.store(false, Ordering::SeqCst);
    assert_eq!(terminal["params"]["turn"]["status"], "interrupted");
    let (queued_events, next) = wait_event(&test_runtime, queued_events, "conversation/queueStarted");
    assert_eq!(next["params"]["threadId"], new_thread);
    let queued_turn = next["params"]["turnId"].as_str().unwrap();
    assert_ne!(queued_turn, stopped_turn);
    let status = wait_turn(&test_runtime, queued_events, queued_turn);
    assert_eq!(status["params"]["turn"]["status"], "completed");
    let history = server.request("thread/turns/list", json!({"threadId":new_thread,"limit":2,"sortDirection":"desc","itemsView":"full"})).unwrap();
    assert_eq!(history["data"][0]["id"], queued_turn);
    assert!(history.to_string().contains("停止后的排队正文"));
    assert!(!history.to_string().contains("取消的排队正文"));
    let compact_events = server.subscribe();
    let before_compact = provided.load(Ordering::SeqCst);
    let compacted = post(&origin, &compact_route, &session, "");
    assert!(compacted.starts_with("HTTP/1.1 200"), "{compacted}");
    let (compact_events, started) = wait_event(&test_runtime, compact_events, "turn/started");
    assert_eq!(started["params"]["threadId"], new_thread);
    let compact_id = started["params"]["turn"]["id"].as_str().unwrap();
    assert_ne!(compact_id, queued_turn);
    let terminal = wait_turn(&test_runtime, compact_events, compact_id);
    assert_eq!(terminal["params"]["turn"]["status"], "completed", "{terminal}");
    assert!(provided.load(Ordering::SeqCst) > before_compact);
    assert!(!server.compacting(new_thread));
    let after_compact = server.request("thread/read", json!({"threadId":new_thread,"includeTurns":true})).unwrap();
    assert!(after_compact["thread"]["turns"].as_array().unwrap().iter().any(|turn| turn["id"] == queued_turn));
    assert!(after_compact["thread"]["turns"].as_array().unwrap().iter()
        .flat_map(|turn| turn["items"].as_array().into_iter().flatten()).any(|item| item["type"] == "contextCompaction"));
    let log = fs::read_to_string(after_compact["thread"]["path"].as_str().unwrap()).unwrap();
    assert!(log.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).any(|row| row["type"] == "compacted"));
    let recent = empty_request("GET", &origin, &recent_path, &session);
    assert!(recent.starts_with("HTTP/1.1 200"), "{recent}");
    let recent: Value = serde_json::from_str(recent.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(recent["thread"]["id"], new_thread);
    assert!(recent["thread"].get("turns").is_none());
    assert_eq!(recent["turns"].as_array().unwrap().last().unwrap()["id"], compact_id);
    let first = server.request("thread/turns/list", json!({"threadId":new_thread,"limit":1,"sortDirection":"desc","itemsView":"full"})).unwrap();
    let cursor = first["nextCursor"].as_str().unwrap();
    let encoded = percent_encoding::utf8_percent_encode(cursor, percent_encoding::NON_ALPHANUMERIC);
    let earlier = empty_request("GET", &origin, &format!("/api/conversations/{new_thread}?before={encoded}"), &session);
    assert!(earlier.starts_with("HTTP/1.1 200"), "{earlier}");
    let earlier: Value = serde_json::from_str(earlier.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(earlier["threadId"], new_thread);
    assert_eq!(earlier["turns"].as_array().unwrap().last().unwrap()["id"], queued_turn);
    let native_reply = history["data"][0]["items"].as_array().unwrap().iter()
        .find(|item| item["type"] == "agentMessage").unwrap();
    let save = |before| post(&origin, "/api/history/save-reply", &session, &json!({
        "threadId":new_thread,"turnId":queued_turn,"itemId":native_reply["id"],"before":before
    }).to_string());
    let saved = save(cursor);
    assert!(saved.starts_with("HTTP/1.1 200"), "{saved}");
    let saved: Value = serde_json::from_str(saved.split_once("\r\n\r\n").unwrap().1).unwrap();
    let retried = save("expired-fixture-cursor");
    let retried: Value = serde_json::from_str(retried.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert!(saved["item"]["id"].is_string());
    assert_eq!(saved["item"]["id"], retried["item"]["id"]);
    let detail = format!("/api/history/detail?projectId={}&id={}", saved["item"]["projectId"].as_str().unwrap(), saved["item"]["id"].as_str().unwrap());
    let saved_body = empty_request("GET", &origin, &detail, &session);
    let saved_body: Value = serde_json::from_str(saved_body.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(saved_body["text"], native_reply["text"]);
    let item = percent_encoding::utf8_percent_encode(native_reply["id"].as_str().unwrap(), percent_encoding::NON_ALPHANUMERIC);
    let full_path = format!("/api/conversations/{new_thread}/message-text?turnId={queued_turn}&itemId={item}&before={encoded}");
    let full = empty_request("GET", &origin, &full_path, &session);
    assert!(full.starts_with("HTTP/1.1 200"), "{full}");
    let full: Value = serde_json::from_str(full.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(full["text"], saved_body["text"]);
    assert_eq!(full["turnId"], queued_turn);
    let continues = server.subscribe();
    let continued = post(&origin, &turns, &session, r#"{"text":"压缩后在同一个会话继续。","submissionId":"00000000-0000-4000-8000-000000000047"}"#);
    assert!(continued.starts_with("HTTP/1.1 201"), "{continued}");
    let continued: Value = serde_json::from_str(continued.split_once("\r\n\r\n").unwrap().1).unwrap();
    let terminal = wait_turn(&test_runtime, continues, continued["turnId"].as_str().unwrap());
    assert_eq!(terminal["params"]["threadId"], new_thread);
    assert_eq!(terminal["params"]["turn"]["status"], "completed");
    let events = server.subscribe();
    let original = server.request("thread/start", json!({"cwd":home,"modelProvider":"fixture","model":"gpt-6-sol","historyMode":"legacy"})).unwrap();
    let recovery_thread = original["thread"]["id"].as_str().unwrap();
    let baseline_tools = server.request("mcpServerStatus/list", json!({"threadId":recovery_thread,"detail":"full"})).unwrap();
    assert!(baseline_tools["data"].as_array().unwrap().iter().any(|server|
        server["tools"].as_object().is_some_and(|tools| tools.contains_key("fixture_history_probe"))), "{baseline_tools}");
    let interrupted = server.request("turn/start", json!({"threadId":recovery_thread,
        "input":[{"type":"text","text":"fixture-hold-for-interrupt","text_elements":[]}]})).unwrap();
    let interrupted_id = interrupted["turn"]["id"].as_str().unwrap();
    wait_for_hold(&hold_seen);
    server.request("turn/interrupt", json!({"threadId":recovery_thread,"turnId":interrupted_id})).unwrap();
    let interrupted = wait_turn(&test_runtime, events, interrupted_id);
    hold_seen.store(false, Ordering::SeqCst);
    assert_eq!(interrupted["params"]["turn"]["status"], "interrupted");
    let mut links: Vec<Value> = serde_json::from_slice(&fs::read(&links_path).unwrap()).unwrap();
    links.push(json!({"threadId":recovery_thread,"cwd":home,"provider":"fixture"}));
    fs::write(&links_path, json!(links).to_string()).unwrap();
    let recovery_path = links_path.with_file_name("conversation-recovery.json");
    fs::write(&recovery_path, json!([{"id":"interrupted-fixture","epoch":"old-epoch","threadId":recovery_thread,
        "cwd":home,"turnId":interrupted_id,"review":true,"startedAt":"2026-11-18T00:00:00Z"}]).to_string()).unwrap();
    let endpoint = "/api/conversations/recovery/interrupted-fixture";
    assert!(post(&origin, endpoint, &session, "{}").starts_with("HTTP/1.1 400"));
    let blocked = post(&origin, endpoint, &session, r#"{"confirmed":true,"mode":"continue"}"#);
    assert!(blocked.starts_with("HTTP/1.1 409") && blocked.contains("需要先核对"), "{blocked}");
    let last = links.last_mut().unwrap();
    last["echoHooks"] = json!({"version":"registered-fixture"});
    fs::write(&links_path, json!(links).to_string()).unwrap();
    let bound = post(&origin, endpoint, &session, r#"{"confirmed":true}"#);
    assert!(bound.starts_with("HTTP/1.1 409"), "{bound}");
    assert!(bound.contains("Echo 执行检查包"));
    links.last_mut().unwrap().as_object_mut().unwrap().remove("echoHooks");
    fs::write(&links_path, json!(links).to_string()).unwrap();
    let recovery_rows: Value = serde_json::from_slice(&fs::read(&recovery_path).unwrap()).unwrap();
    let mut pending_rows = recovery_rows.clone();
    pending_rows[0]["rustReviewPending"] = true.into();
    fs::write(&recovery_path, pending_rows.to_string()).unwrap();
    let pending = post(&origin, endpoint, &session, r#"{"confirmed":true}"#);
    assert!(pending.starts_with("HTTP/1.1 409"), "{pending}");
    assert!(pending.contains("上次提交状态未确认"));
    fs::write(&recovery_path, recovery_rows.to_string()).unwrap();
    let native = server.request("thread/read", json!({"threadId":recovery_thread,"includeTurns":false})).unwrap();
    let rollout = PathBuf::from(native["thread"]["path"].as_str().unwrap());
    let history_bytes = fs::read(&rollout).unwrap();
    let newline = history_bytes.iter().position(|byte| *byte == b'\n').unwrap();
    let mut session_meta: Value = serde_json::from_slice(&history_bytes[..newline]).unwrap();
    session_meta["payload"]["dynamic_tools"] = json!([{"type":"function","name":"fixture_dynamic_probe",
        "description":"Isolated tool fixture","inputSchema":{"type":"object"}}]);
    let mut registered = session_meta.to_string().into_bytes();
    registered.extend_from_slice(&history_bytes[newline..]);
    fs::write(&rollout, registered).unwrap();
    let dynamic = post(&origin, endpoint, &session, r#"{"confirmed":true}"#);
    assert!(dynamic.starts_with("HTTP/1.1 409"), "{dynamic}");
    assert!(dynamic.contains("原会话注册了宿主工具"));
    fs::write(&rollout, history_bytes).unwrap();
    let review_events = server.subscribe();
    let accepted = post(&origin, endpoint, &session, r#"{"confirmed":true}"#);
    assert!(accepted.starts_with("HTTP/1.1 201"), "{accepted}");
    let resumed: Value = serde_json::from_str(accepted.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(resumed["threadId"], recovery_thread);
    assert_ne!(resumed["turnId"], interrupted_id);
    let finished = wait_turn(&test_runtime, review_events, resumed["turnId"].as_str().unwrap());
    assert_eq!(finished["params"]["turn"]["status"], "completed");
    assert_eq!(review_tool_count.load(Ordering::SeqCst), 0);
    assert_eq!(fs::read_to_string(&config_path).unwrap(), fixture_config);
    let review_history = server.request("thread/turns/list", json!({"threadId":recovery_thread,"limit":1,"sortDirection":"desc","itemsView":"full"})).unwrap();
    assert!(review_history["data"][0]["items"].as_array().unwrap().iter().any(|item| item["type"] == "agentMessage"));
    assert!(post(&origin, endpoint, &session, r#"{"confirmed":true}"#).starts_with("HTTP/1.1 409"));
    let events = server.subscribe();
    let continuing = server.request("turn/start", json!({"threadId":recovery_thread,
        "input":[{"type":"text","text":"fixture-hold-for-interrupt-ready","text_elements":[]}]})).unwrap();
    let previous = continuing["turn"]["id"].as_str().unwrap();
    wait_for_hold(&hold_seen);
    server.request("turn/interrupt", json!({"threadId":recovery_thread,"turnId":previous})).unwrap();
    let interrupted = wait_turn(&test_runtime, events, previous);
    hold_seen.store(false, Ordering::SeqCst);
    assert_eq!(interrupted["params"]["turn"]["status"], "interrupted");
    #[cfg(unix)]
    let mut original_engine = std::process::Command::new("/usr/bin/true").spawn().unwrap();
    #[cfg(windows)]
    let mut original_engine = std::process::Command::new("cmd.exe").args(["/d", "/c", "exit", "0"]).spawn().unwrap();
    let exited_pid = original_engine.id();
    assert!(original_engine.wait().unwrap().success());
    let entry = json!({"id":"ready-fixture","epoch":"exited-epoch","threadId":recovery_thread,
        "cwd":home,"turnId":previous,"processId":exited_pid,"startedAt":"2026-11-18T00:01:00Z"});
    fs::write(&recovery_path, json!([entry]).to_string()).unwrap();
    let events = server.subscribe();
    let ready = "/api/conversations/recovery/ready-fixture";
    links.last_mut().unwrap()["researchUnresolvedOperations"] = json!({"operationHash":"malformed-fixture"});
    fs::write(&links_path, json!(links).to_string()).unwrap();
    let malformed = post(&origin, ready, &session, r#"{"confirmed":true,"mode":"continue"}"#);
    assert!(malformed.starts_with("HTTP/1.1 409") && malformed.contains("需要先核对"), "{malformed}");
    links.last_mut().unwrap().as_object_mut().unwrap().remove("researchUnresolvedOperations");
    fs::write(&links_path, json!(links).to_string()).unwrap();
    let accepted = post(&origin, ready, &session, r#"{"confirmed":true,"mode":"continue"}"#);
    assert!(accepted.starts_with("HTTP/1.1 201"), "{accepted}");
    let accepted: Value = serde_json::from_str(accepted.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(accepted["threadId"], recovery_thread);
    let turn_id = accepted["turnId"].as_str().unwrap();
    assert_ne!(turn_id, previous);
    let finished = wait_turn(&test_runtime, events, turn_id);
    assert_eq!(finished["params"]["turn"]["status"], "completed");
    let restored_tools = server.request("mcpServerStatus/list", json!({"threadId":recovery_thread,"detail":"full"})).unwrap();
    assert!(restored_tools["data"].as_array().unwrap().iter().any(|server|
        server["tools"].as_object().is_some_and(|tools| tools.contains_key("fixture_history_probe"))), "{restored_tools}");
    assert!(continuation_seen.load(Ordering::SeqCst));
    let context = fs::read_to_string(&rollout).unwrap().lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["type"] == "turn_context" && row["payload"]["turn_id"] == turn_id).unwrap();
    assert_eq!(context["payload"]["approval_policy"], "on-request");
    assert_eq!(context["payload"]["sandbox_policy"]["type"], "read-only");
    assert_ne!(context["payload"]["sandbox_policy"]["network_access"], true);
    assert_eq!(fs::read_to_string(&config_path).unwrap(), fixture_config);
    assert!(post(&origin, ready, &session, r#"{"confirmed":true,"mode":"continue"}"#).starts_with("HTTP/1.1 409"));
    let draft_file = links_path.with_file_name("codex-managed-conversation-client-state.json");
    let mut drafts = json!({recovery_thread:{"draft":"","controls":{"model":"gpt-6-sol","effort":"medium",
        "mode":"default","approvalMode":"request","permissions":":workspace"}}});
    fs::write(&draft_file, drafts.to_string()).unwrap();
    let history_path = format!("/api/conversations/{recovery_thread}");
    let original_rollout = fs::read(&rollout).unwrap();
    let newline = original_rollout.iter().position(|byte| *byte == b'\n').unwrap();
    let mut meta: Value = serde_json::from_slice(&original_rollout[..newline]).unwrap();
    meta["payload"]["dynamic_tools"] = json!([{"type":"function","name":"fixture_only","description":"offline fixture","inputSchema":{"type":"object"}}]);
    let mut bound = meta.to_string().into_bytes();
    bound.extend_from_slice(&original_rollout[newline..]);
    fs::write(&rollout, bound).unwrap();
    let unavailable = empty_request("GET", &origin, &history_path, &session);
    assert!(unavailable.contains("原会话注册了宿主工具") && !unavailable.contains("legacySendPolicy"));
    fs::write(&rollout, original_rollout).unwrap();
    let legacy = empty_request("GET", &origin, &history_path, &session);
    assert!(legacy.starts_with("HTTP/1.1 200"), "{legacy}");
    let history: Value = serde_json::from_str(legacy.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(history["legacySendPolicy"]["permissions"], ":workspace");
    let stamp = history["legacySendPolicy"]["key"].as_str().unwrap();
    let text = json!({"text":"旧会话确认权限后手动发送","legacyPolicy":stamp,"submissionId":"00000000-0000-4000-8000-000000000048"}).to_string();
    let route = format!("{history_path}/turns");
    drafts[recovery_thread]["controls"]["approvalMode"] = "full".into();
    fs::write(&draft_file, drafts.to_string()).unwrap();
    let unsupported = post(&origin, &route, &session, &text);
    assert!(unsupported.starts_with("HTTP/1.1 409") && unsupported.contains("legacyPolicyChanged"), "{unsupported}");
    drafts[recovery_thread]["controls"]["approvalMode"] = "request".into();
    drafts[recovery_thread]["controls"]["permissions"] = ":read-only".into();
    fs::write(&draft_file, drafts.to_string()).unwrap();
    let stale = post(&origin, &route, &session, &text);
    assert!(stale.starts_with("HTTP/1.1 409") && stale.contains("legacyPolicyChanged"), "{stale}");
    drafts[recovery_thread]["controls"]["permissions"] = ":workspace".into();
    fs::write(&draft_file, drafts.to_string()).unwrap();
    let events = server.subscribe();
    let response = post(&origin, &route, &session, &text);
    assert!(response.starts_with("HTTP/1.1 201"), "{response}");
    let body = response.split_once("\r\n\r\n").unwrap().1;
    let reply: Value = serde_json::from_str(body).unwrap();
    let turn = reply["turnId"].as_str().unwrap();
    let (events, approval) = wait_event(&test_runtime, events, "item/commandExecution/requestApproval");
    assert_eq!(approval["params"]["threadId"], recovery_thread);
    assert_eq!(approval["params"]["turnId"], turn);
    let approval_route = format!("{history_path}/approvals/{}", approval["requestId"].as_str().unwrap());
    let decline = json!({"connectionNonce":approval["connectionNonce"],"decision":"decline"}).to_string();
    assert!(post(&origin, &approval_route, &session, &decline).starts_with("HTTP/1.1 200"));
    let completed = wait_turn(&test_runtime, events, turn);
    assert_eq!(completed["params"]["threadId"], recovery_thread);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    drafts[recovery_thread]["controls"]["permissions"] = ":read-only".into();
    fs::write(&draft_file, drafts.to_string()).unwrap();
    assert_eq!(post(&origin, &route, &session, &text).split_once("\r\n\r\n").unwrap().1, body);
    let context = fs::read_to_string(&rollout).unwrap().lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["type"] == "turn_context" && row["payload"]["turn_id"] == turn).unwrap();
    assert_eq!(context["payload"]["approval_policy"], "on-request");
    assert_eq!(context["payload"]["sandbox_policy"]["type"], "workspace-write");
    assert_eq!(context["payload"]["model"], "gpt-6-sol");
    assert_eq!(context["payload"]["effort"], "medium");
    assert_eq!(fs::read_to_string(&config_path).unwrap(), fixture_config);
    let controls = drafts[recovery_thread]["controls"].as_object_mut().unwrap();
    controls.remove("model");
    controls.remove("effort");
    let catalogue = crate::account::models_from_server(&server).unwrap();
    let default = catalogue.as_array().unwrap().iter().find(|model| model["isDefault"] == true).unwrap();
    let effort = default["defaultReasoningEffort"].as_str().unwrap();
    if let Some(tier) = default["serviceTiers"].as_array().and_then(|tiers| tiers.first()).and_then(|tier| tier["id"].as_str()) {
        controls.insert("serviceTier".into(), tier.into());
    }
    fs::write(&draft_file, drafts.to_string()).unwrap();
    let current = empty_request("GET", &origin, &history_path, &session);
    let current: Value = serde_json::from_str(current.split_once("\r\n\r\n").unwrap().1).unwrap();
    let text = json!({"text":"沿用旧版默认模型","legacyPolicy":current["legacySendPolicy"]["key"],
        "submissionId":"00000000-0000-4000-8000-000000000050"}).to_string();
    let events = server.subscribe();
    let fallback = post(&origin, &route, &session, &text);
    assert!(fallback.starts_with("HTTP/1.1 201"), "{fallback}");
    let body: Value = serde_json::from_str(fallback.split_once("\r\n\r\n").unwrap().1).unwrap();
    let turn = body["turnId"].as_str().unwrap();
    assert_eq!(wait_turn(&test_runtime, events, turn)["params"]["turn"]["status"], "completed");
    let context = fs::read_to_string(&rollout).unwrap().lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["type"] == "turn_context" && row["payload"]["turn_id"] == turn).unwrap();
    assert_eq!(context["payload"]["model"], default["model"]);
    assert_eq!(context["payload"]["effort"], effort);
    let controls = drafts[recovery_thread]["controls"].as_object_mut().unwrap();
    controls.remove("serviceTier");
    let sol = catalogue.as_array().unwrap().iter().find(|model| model["model"] == "gpt-6-sol").unwrap();
    if let Some(tier) = sol["serviceTiers"].as_array().and_then(|tiers| tiers.first()).and_then(|tier| tier["id"].as_str()) {
        controls.insert("serviceTier".into(), tier.into());
    }
    fs::write(&draft_file, drafts.to_string()).unwrap();
    fs::write(links_path.with_file_name("codex-managed-model-preference.json"), r#"{"model":"gpt-6-sol","effort":"high"}"#).unwrap();
    let legacy = empty_request("GET", &origin, &history_path, &session);
    let history: Value = serde_json::from_str(legacy.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(history["legacySendPolicy"]["permissions"], ":read-only");
    let text = json!({"text":"沿用账号模型偏好","legacyPolicy":history["legacySendPolicy"]["key"],
        "submissionId":"00000000-0000-4000-8000-000000000049"}).to_string();
    let events = server.subscribe();
    let fallback = post(&origin, &route, &session, &text);
    assert!(fallback.starts_with("HTTP/1.1 201"), "{fallback}");
    let body: Value = serde_json::from_str(fallback.split_once("\r\n\r\n").unwrap().1).unwrap();
    let turn = body["turnId"].as_str().unwrap();
    assert_eq!(wait_turn(&test_runtime, events, turn)["params"]["turn"]["status"], "completed");
    let context = fs::read_to_string(&rollout).unwrap().lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["type"] == "turn_context" && row["payload"]["turn_id"] == turn).unwrap();
    assert_eq!(context["payload"]["sandbox_policy"]["type"], "read-only");
    assert_eq!(context["payload"]["model"], "gpt-6-sol");
    assert_eq!(context["payload"]["effort"], "high");
    let legacy_compact = format!("{history_path}/compact");
    let stale = json!({"legacyPolicy":stamp}).to_string();
    let rejected = post(&origin, &legacy_compact, &session, &stale);
    assert!(rejected.starts_with("HTTP/1.1 409") && rejected.contains("legacyPolicyChanged"), "{rejected}");
    assert!(post(&origin, &legacy_compact, &session, "{}").starts_with("HTTP/1.1 400"));
    let current_policy = json!({"legacyPolicy":history["legacySendPolicy"]["key"]}).to_string();
    let events = server.subscribe();
    let compacted = post(&origin, &legacy_compact, &session, &current_policy);
    assert!(compacted.starts_with("HTTP/1.1 200"), "{compacted}");
    let (events, started) = wait_event(&test_runtime, events, "turn/started");
    assert_eq!(started["params"]["threadId"], recovery_thread);
    let compact_id = started["params"]["turn"]["id"].as_str().unwrap();
    let terminal = wait_turn(&test_runtime, events, compact_id);
    assert_eq!(terminal["params"]["turn"]["status"], "completed", "{terminal}");
    let saved = server.request("thread/read", json!({"threadId": recovery_thread, "includeTurns": true})).unwrap();
    let turns = saved["thread"]["turns"].as_array().unwrap();
    assert!(turns.iter().any(|row| row["id"] == turn));
    assert!(turns.iter().filter(|row| row["id"] == compact_id).flat_map(|row| row["items"].as_array().into_iter().flatten())
        .any(|item| item["type"] == "contextCompaction"));
    assert_eq!(fs::read_to_string(&config_path).unwrap(), fixture_config);
    drafts[recovery_thread]["controls"]["approvalMode"] = "auto".into();
    drafts[recovery_thread]["controls"]["permissions"] = ":workspace".into();
    fs::write(&draft_file, drafts.to_string()).unwrap();
    let auto_history = empty_request("GET", &origin, &history_path, &session);
    let auto_history: Value = serde_json::from_str(auto_history.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(auto_history["legacySendPolicy"]["approvalMode"], "auto", "{auto_history}");
    assert_eq!(auto_history["legacySendPolicy"]["permissions"], ":workspace");
    let auto_input = json!({"text":"原自动审批模式续聊样本","legacyPolicy":auto_history["legacySendPolicy"]["key"]});
    let events = server.subscribe();
    let auto_reply = post(&origin, &route, &session, &auto_input.to_string());
    assert!(auto_reply.starts_with("HTTP/1.1 201"), "{auto_reply}");
    let auto_reply: Value = serde_json::from_str(auto_reply.split_once("\r\n\r\n").unwrap().1).unwrap();
    let auto_turn = auto_reply["turnId"].as_str().unwrap();
    assert_eq!(wait_turn(&test_runtime, events, auto_turn)["params"]["turn"]["status"], "completed");
    let context = fs::read_to_string(&rollout).unwrap().lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["type"] == "turn_context" && row["payload"]["turn_id"] == auto_turn).unwrap();
    assert_eq!(context["payload"]["approval_policy"], "on-request");
    assert_eq!(context["payload"]["sandbox_policy"]["type"], "workspace-write");
    assert_eq!(fs::read_to_string(&config_path).unwrap(), fixture_config);
    drafts[recovery_thread]["controls"]["approvalMode"] = "request".into();
    drafts[recovery_thread]["controls"]["permissions"] = ":read-only".into();
    fs::write(&draft_file, drafts.to_string()).unwrap();
    let packages = draft_file.parent().unwrap().join("echo-rule-packages");
    fs::create_dir_all(&packages).unwrap();
    let (_, recovery_package) = write_echo_fixture(&packages, "RECOVERY");
    #[cfg(unix)]
    let hook_probe = register_test_hook(&server, &test_runtime, &home, &config_path, &fixture_config, &links_path);
    links.last_mut().unwrap()["echo"] = json!({"sha256":recovery_package["sha256"],"adapterVersion":3,"scope":"codex-rules"});
    fs::write(&links_path, json!(links).to_string()).unwrap();
    let history = empty_request("GET", &origin, &history_path, &session);
    assert!(!history.contains("ECHO_FIXTURE_MECHANISM"));
    fixed_rules_received.store(false, Ordering::SeqCst);
    let events = server.subscribe();
    let interrupted = server.request("turn/start", json!({"threadId":recovery_thread,
        "input":[{"type":"text","text":"fixture-hold-for-interrupt-echo","text_elements":[]}]})).unwrap();
    let previous = interrupted["turn"]["id"].as_str().unwrap();
    wait_for_hold(&hold_seen);
    server.request("turn/interrupt", json!({"threadId":recovery_thread,"turnId":previous})).unwrap();
    assert_eq!(wait_turn(&test_runtime, events, previous)["params"]["turn"]["status"], "interrupted");
    hold_seen.store(false, Ordering::SeqCst);
    fs::write(&recovery_path, json!([{"id":"echo-ready-fixture","epoch":"exited-epoch","threadId":recovery_thread,
        "cwd":home,"turnId":previous,"processId":exited_pid,"startedAt":"2026-11-18T00:02:00Z"}]).to_string()).unwrap();
    let events = server.subscribe();
    let response = post(&origin, "/api/conversations/recovery/echo-ready-fixture", &session, r#"{"confirmed":true,"mode":"continue"}"#);
    assert!(response.starts_with("HTTP/1.1 201"), "{response}");
    let reply: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
    let completed = wait_turn(&test_runtime, events, reply["turnId"].as_str().unwrap());
    assert_eq!(completed["params"]["threadId"], recovery_thread);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    assert!(fixed_rules_received.load(Ordering::SeqCst));
    #[cfg(unix)]
    assert_eq!(fs::read_to_string(&hook_probe).unwrap(), "trusted fixture ran\n");
    let (package_path, package) = write_echo_fixture(&packages, "SEND");
    links.last_mut().unwrap()["echo"]["sha256"] = package["sha256"].clone();
    fs::write(&links_path, json!(links).to_string()).unwrap();
    let history = empty_request("GET", &origin, &history_path, &session);
    let history: Value = serde_json::from_str(history.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(history["legacySendPolicy"]["permissions"], ":read-only");
    let request = json!({"text":"验证固定 Echo 规则发送","legacyPolicy":history["legacySendPolicy"]["key"],
        "submissionId":"00000000-0000-4000-8000-000000000051"}).to_string();
    let mut tampered = package.clone();
    tampered["content"] = "另一份规则".into();
    fs::write(&package_path, tampered.to_string()).unwrap();
    let before = provided.load(Ordering::SeqCst);
    let denied = post(&origin, &route, &session, &request);
    assert!(denied.starts_with("HTTP/1.1 400") && denied.contains("版本包"), "{denied}");
    assert_eq!(provided.load(Ordering::SeqCst), before);
    fs::write(&package_path, package.to_string()).unwrap();
    fixed_rules_received.store(false, Ordering::SeqCst);
    let events = server.subscribe();
    let response = post(&origin, &route, &session, &request);
    assert!(response.starts_with("HTTP/1.1 201"), "{response}");
    let reply: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
    let completed = wait_turn(&test_runtime, events, reply["turnId"].as_str().unwrap());
    assert_eq!(completed["params"]["threadId"], recovery_thread);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    assert!(fixed_rules_received.load(Ordering::SeqCst));
    #[cfg(unix)]
    assert_eq!(fs::read_to_string(&hook_probe).unwrap(), "trusted fixture ran\n");
    let history = empty_request("GET", &origin, &history_path, &session);
    assert!(!history.contains("ECHO_FIXTURE_MECHANISM"));
    #[cfg(unix)]
    if let Some(source) = std::env::var_os("WORKBENCH_TEST_ECHO_HOOK_PACKAGE") {
        let (binding, settings_file, settings) = stage_bound_hook_fixture(Path::new(&source), config_path.parent().unwrap(), draft_file.parent().unwrap());
        links.last_mut().unwrap()["echoHooks"] = binding.clone();
        fs::write(&links_path, json!(links).to_string()).unwrap();
        let mut missing = settings.clone();
        missing["owned"].as_array_mut().unwrap().pop();
        fs::write(&settings_file, missing.to_string()).unwrap();
        let unavailable = empty_request("GET", &origin, &history_path, &session);
        assert!(unavailable.contains("Echo 检查登记无法核对") && !unavailable.contains("legacySendPolicy"), "{unavailable}");
        fs::write(settings_file, settings.to_string()).unwrap();
        let extra = draft_file.parent().unwrap().join("echo-hook-packages").join(binding["sha256"].as_str().unwrap()).join("bin/unregistered-fixture");
        fs::write(&extra, "未登记文件").unwrap();
        let unavailable = empty_request("GET", &origin, &history_path, &session);
        assert!(unavailable.contains("Echo 执行检查包") && !unavailable.contains("legacySendPolicy"));
        fs::rename(extra, draft_file.with_file_name("unregistered-fixture")).unwrap();
        let history = empty_request("GET", &origin, &history_path, &session);
        let history: Value = serde_json::from_str(history.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert!(history["legacySendPolicy"]["key"].is_string(), "{}", history["legacySendUnavailable"]);
        let request = json!({"text":"原生 Echo 执行检查夹具","legacyPolicy":history["legacySendPolicy"]["key"],
            "submissionId":"00000000-0000-4000-8000-000000000053"}).to_string();
        let events = server.subscribe();
        let response = post(&origin, &route, &session, &request);
        assert!(response.starts_with("HTTP/1.1 201"), "{response}");
        let reply: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
        let (events, hook) = wait_event(&test_runtime, events, "hook/completed");
        assert_eq!(hook["params"]["threadId"], recovery_thread);
        assert_eq!(hook["params"]["run"]["eventName"], "userPromptSubmit");
        assert_eq!(hook["params"]["run"]["status"], "completed", "{hook}");
        assert_eq!(wait_turn(&test_runtime, events, reply["turnId"].as_str().unwrap())["params"]["turn"]["status"], "completed");
        let audit = draft_file.parent().unwrap().join("echo-hook-state").join(binding["sha256"].as_str().unwrap())
            .join(recovery_thread).join("audit/closeout.jsonl");
        let audit = fs::read_to_string(audit).unwrap();
        let last: Value = serde_json::from_str(audit.lines().last().unwrap()).unwrap();
        assert_eq!(last["check"], "closeout");
        assert!(last["exitCode"].is_number());
        assert_eq!(fs::read_to_string(&hook_probe).unwrap(), "trusted fixture ran\n");
    }
    let writable = crate::profile::safe_subdir(&home, "writable-fixture").unwrap();
    let directory = json!({"cwd":writable});
    assert!(post(&origin, "/api/conversations/directories", &session, &directory.to_string()).starts_with("HTTP/1.1 201"));
    assert!(post(&origin, "/api/conversations", &session, &json!({"cwd":writable,"access":"full"}).to_string()).starts_with("HTTP/1.1 400"));
    let opened = post(&origin, "/api/conversations", &session, &json!({"cwd":writable,"access":"workspace"}).to_string());
    assert!(opened.starts_with("HTTP/1.1 201"), "{opened}");
    let opened: Value = serde_json::from_str(opened.split_once("\r\n\r\n").unwrap().1).unwrap();
    let writable_thread = opened["thread"]["id"].as_str().unwrap();
    assert!(opened["link"]["rustWorkspaceWrite"].is_object());
    let events = server.subscribe();
    let route = format!("/api/conversations/{writable_thread}/turns");
    let response = post(&origin, &route, &session, r#"{"text":"普通项目会话写入样本"}"#);
    assert!(response.starts_with("HTTP/1.1 201"), "{response}");
    let outcome: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
    let turn = outcome["turnId"].as_str().unwrap();
    assert_eq!(wait_turn(&test_runtime, events, turn)["params"]["turn"]["status"], "completed");
    let native = server.request("thread/read", json!({"threadId":writable_thread,"includeTurns":false})).unwrap();
    let raw = fs::read_to_string(native["thread"]["path"].as_str().unwrap()).unwrap();
    let context = raw.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["type"] == "turn_context" && row["payload"]["turn_id"] == turn).unwrap();
    assert_eq!(context["payload"]["approval_policy"], "on-request");
    assert_eq!(context["payload"]["sandbox_policy"]["type"], "workspace-write");
    assert_ne!(context["payload"]["sandbox_policy"]["network_access"], true);
    assert!(raw.contains("workspace-write-fixture"));
    if supports_process_paging {
        let history = empty_request("GET", &origin, &format!("/api/conversations/{writable_thread}?recent=1"), &session);
        let history: Value = serde_json::from_str(history.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(history["turns"][0]["hasExecutionDetails"], true);
        let path = format!("/api/conversations/{writable_thread}/process?turnId={turn}");
        let result = empty_request("GET", &origin, &path, &session);
        assert!(result.starts_with("HTTP/1.1 200"), "{result}");
        let details: Value = serde_json::from_str(result.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(details["turnId"], turn);
        assert!(details["items"].as_array().unwrap().iter().any(|item| item["kind"] == "commandExecution"));
        assert!(!result.contains("project-fixture.txt") && !result.contains("sandbox-exec"));
    }
    if cfg!(target_os = "macos") && raw.contains("sandbox-exec: sandbox_apply: Operation not permitted") {
        eprintln!("当前隔离环境拒绝启动内层沙盒，项目实际落盘留待联测");
    } else {
        assert_eq!(fs::read_to_string(writable.join("project-fixture.txt")).unwrap().trim(), "fixture");
    }
    fs::rename(&writable, home.join("moved-writable-fixture")).unwrap();
    fs::create_dir(&writable).unwrap();
    let changed = post(&origin, &route, &session, r#"{"text":"普通项目会话写入样本"}"#);
    assert!(changed.starts_with("HTTP/1.1 400") && changed.contains("工作目录已变化"), "{changed}");
    assert!(!writable.join("project-fixture.txt").exists());
    #[cfg(target_os = "macos")]
    {
        let main = crate::profile::safe_subdir(&home, "worktree-source-fixture").unwrap();
        let linked = home.join("linked-worktree-fixture");
        let git = |args: &[&str]| {
            let result = Command::new("/usr/bin/git").current_dir(&main).env_clear()
                .env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_GLOBAL", "/dev/null")
                .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"])
                .args(args).output().unwrap();
            assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        };
        git(&["init", "--template=", "-b", "main"]);
        git(&["commit", "--allow-empty", "-m", "fixture"]);
        git(&["worktree", "add", "-b", "linked-fixture", linked.to_str().unwrap()]);
        let registration = json!({"cwd":main}).to_string();
        assert!(post(&origin, "/api/conversations/directories", &session, &registration).starts_with("HTTP/1.1 201"));
        let request = json!({"cwd":linked,"worktreeOf":main,"access":"workspace"}).to_string();
        let selected = post(&origin, "/api/conversations", &session, &request);
        assert!(selected.starts_with("HTTP/1.1 201"), "{selected}");
        let selected: Value = serde_json::from_str(selected.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(selected["thread"]["cwd"], json!(linked));
        let identity = serde_json::from_value(selected["link"]["rustWorkspaceWrite"].clone()).unwrap();
        assert!(crate::file_identity::matches_directory(&linked, &identity));
        assert!(!crate::file_identity::matches_directory(&main, &identity));
        let unrelated = json!({"cwd":linked,"worktreeOf":writable,"access":"workspace"}).to_string();
        assert!(post(&origin, "/api/conversations", &session, &unrelated).starts_with("HTTP/1.1 400"));
        let invalid = json!({"cwd":linked,"worktreeOf":main,"access":"read-only","approvalMode":"auto"}).to_string();
        assert!(post(&origin, "/api/conversations", &session, &invalid).starts_with("HTTP/1.1 400"));
        let auto = json!({"cwd":linked,"worktreeOf":main,"access":"workspace","approvalMode":"auto"}).to_string();
        let selected = post(&origin, "/api/conversations", &session, &auto);
        assert!(selected.starts_with("HTTP/1.1 201"), "{selected}");
        let selected: Value = serde_json::from_str(selected.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(selected["link"]["rustApprovalMode"], "auto");
        assert_eq!(selected["thread"]["cwd"], json!(linked));
        let thread = selected["thread"]["id"].as_str().unwrap();
        let route = format!("/api/conversations/{thread}/turns");
        let events = server.subscribe();
        let response = post(&origin, &route, &session, r#"{"text":"新工作树自动审查模式"}"#);
        assert!(response.starts_with("HTTP/1.1 201"), "{response}");
        let response: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(wait_turn(&test_runtime, events, response["turnId"].as_str().unwrap())["params"]["turn"]["status"], "completed");
    }
    drop(http);
    drop(server);
    shutdown.send(()).unwrap();
    provider.join().unwrap();
}

#[cfg(unix)]
fn stage_bound_hook_fixture(source: &Path, codex: &Path, app_data: &Path) -> (Value, PathBuf, Value) {
    let source = dunce::canonicalize(source).unwrap();
    let sha = source.file_name().unwrap().to_str().unwrap();
    let old_data = source.parent().unwrap().parent().unwrap();
    let root = app_data.join("echo-hook-packages").join(sha);
    fs::create_dir_all(&root).unwrap();
    let manifest = fs::read(source.join("manifest.json")).unwrap();
    fs::write(root.join("manifest.json"), &manifest).unwrap();
    let manifest: Value = serde_json::from_slice(&manifest).unwrap();
    for relative in manifest["files"].as_object().unwrap().keys() {
        let target = root.join(relative);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::copy(source.join(relative), target).unwrap();
    }
    let old_settings: Value = serde_json::from_slice(&fs::read(old_data.join("echo-hook-settings.json")).unwrap()).unwrap();
    let previous: Value = serde_json::from_slice(&fs::read(old_data.join("codex/hooks.json")).unwrap()).unwrap();
    let hooks_file = codex.join("hooks.json");
    let mut hooks: Value = serde_json::from_slice(&fs::read(&hooks_file).unwrap()).unwrap();
    let settings_file = app_data.join("echo-hook-settings.json");
    let mut settings: Value = serde_json::from_slice(&fs::read(&settings_file).unwrap()).unwrap();
    for row in old_settings["owned"].as_array().unwrap().iter().filter(|row| row["sha256"] == sha) {
        let event = row["event"].as_str().unwrap();
        let mut group = previous["hooks"][event][row["index"].as_u64().unwrap() as usize].clone();
        let old = group["hooks"][0]["command"].as_str().unwrap();
        let command = old.replace(source.to_str().unwrap(), root.to_str().unwrap());
        assert_ne!(command, old);
        group["hooks"][0]["command"] = command.as_str().into();
        let matcher = group["matcher"].as_str().map(|value| format!("\"matcher\":{},", serde_json::to_string(value).unwrap())).unwrap_or_default();
        let raw = format!(r#"{{{matcher}"hooks":[{{"type":"command","command":{},"timeout":30}}]}}"#, serde_json::to_string(&command).unwrap());
        if hooks["hooks"][event].is_null() { hooks["hooks"][event] = json!([]); }
        let groups = hooks["hooks"][event].as_array_mut().unwrap();
        let index = groups.len();
        groups.push(group);
        settings["owned"].as_array_mut().unwrap().push(json!({"sha256":sha,"event":event,"index":index,
            "definitionSha256":format!("{:x}",Sha256::digest(raw.as_bytes())),"command":command}));
    }
    fs::write(hooks_file, hooks.to_string()).unwrap();
    fs::write(&settings_file, settings.to_string()).unwrap();
    (json!({"sha256":sha,"engineVersion":manifest["engineVersion"],"adapterVersion":manifest["adapterVersion"]}), settings_file, settings)
}

fn echo_fixture_rules(label: &str) -> String {
    let padding = "offline fixture rule ".repeat(700);
    format!("固定规则目录\n# 一、通用核（双端共用）\nECHO_FIXTURE_KERNEL_{label}\n{padding}\nECHO_FIXTURE_MIDDLE_{label}\n{padding}\n# 二、Codex 端机制层\nECHO_FIXTURE_MECHANISM_{label}\n")
}

fn write_echo_fixture(packages: &Path, label: &str) -> (PathBuf, Value) {
    let rules = echo_fixture_rules(label);
    let kernel = rules.find("# 一、").unwrap();
    let mechanism = rules.find("# 二、").unwrap();
    let hash = format!("{:x}", Sha256::digest(rules.as_bytes()));
    let package = json!({"adapterVersion":1,"scope":"common-kernel","sha256":hash,"bytes":rules.len(),"readAt":"2026-11-18T00:00:00Z",
        "sourcePath":"echo-workflow:portable-v1/config/AGENTS.md","content":rules,"commonKernel":&rules[kernel..mechanism],
        "sections":{"commonKernel":{"startByte":kernel,"endByte":mechanism},"desktopMechanism":{"startByte":mechanism,"endByte":rules.len()}}});
    let path = packages.join(format!("{hash}.json"));
    fs::write(&path, package.to_string()).unwrap();
    (path, package)
}

fn echo_fixture_delivered(payload: &Value, label: &str) -> bool {
    let mut fragments = Vec::new();
    let mut ordered = false;
    for item in payload["input"].as_array().into_iter().flatten() {
        for text in item["content"].as_array().into_iter().flatten().filter_map(|item| item["text"].as_str()) {
            if item["role"] == "user" && text.contains("ECHO_FIXTURE_MIDDLE_") { return false; }
            if item["role"] != "developer" { continue; }
            let Some((key, body)) = text.strip_prefix('<').and_then(|text| text.split_once('>')) else { continue; };
            let Some(index) = key.strip_prefix("tuyan.echo.").and_then(|value| value.parse::<usize>().ok()) else { continue; };
            if index == 0 {
                fragments.clear();
                ordered = true;
            }
            let Some(value) = body.strip_suffix(&format!("</{key}>")) else { ordered = false; continue; };
            ordered &= index == fragments.len();
            fragments.push(value);
        }
    }
    let source = include_str!("../../../../packages/core/src/echo-rule-package.ts");
    let read_literal = |name: &str| -> String {
        let (_, rest) = source.split_once(name).unwrap();
        serde_json::from_str(rest.lines().next().unwrap().trim_end_matches(';')).unwrap()
    };
    let environment = source.split_once("const CODEX_RULES_ENVIRONMENT = `").unwrap().1.split_once("`;").unwrap().0.replace("\\n", "\n");
    let expected = format!("{}{}{environment}{}", read_literal("const CODEX_RULES_PREFIX = "), echo_fixture_rules(label), read_literal("const CODEX_RULES_LANGUAGE = "));
    ordered && fragments.concat() == expected
}

#[cfg(unix)]
fn register_test_hook(server: &AppServer, runtime: &tokio::runtime::Runtime, home: &Path, config: &Path, original_config: &str, links: &Path) -> PathBuf {
    let marker = home.join("trusted-hook-fixture.log");
    let command = format!("printf 'trusted fixture ran\\n' >> '{}'; printf '%s\\n' '{{\"continue\":true}}'", marker.display());
    let hook_path = config.with_file_name("hooks.json");
    // Retain the original registration key order when computing its definition identity.
    let definition = format!(r#"{{"hooks":[{{"type":"command","command":{},"timeout":30}}]}}"#, serde_json::to_string(&command).unwrap());
    fs::write(&hook_path, format!(r#"{{"hooks":{{"UserPromptSubmit":[{definition}]}}}}"#)).unwrap();
    let listing = server.request("hooks/list", json!({"cwds":[home]})).unwrap();
    let hook = listing["data"][0]["hooks"].as_array().unwrap().iter().find(|hook| hook["command"] == command).unwrap();
    let key = hook["key"].as_str().unwrap();
    let hash = hook["currentHash"].as_str().unwrap();
    let settings = json!({"enabled":true,"owned":[{"sha256":"f".repeat(64),"event":"UserPromptSubmit","index":0,
        "definitionSha256":format!("{:x}",Sha256::digest(definition.as_bytes())),"command":command}]});
    fs::write(links.with_file_name("echo-hook-settings.json"), settings.to_string()).unwrap();
    fs::write(config, format!("{original_config}\n[features]\nhooks = true\n[hooks.state.{}]\nenabled = true\ntrusted_hash = {}\n",
        serde_json::to_string(key).unwrap(), serde_json::to_string(hash).unwrap())).unwrap();
    let events = server.subscribe();
    let thread = server.request("thread/start", json!({"cwd":home,"modelProvider":"fixture","model":"gpt-6-sol","historyMode":"legacy",
        "config":{"features.hooks":true,"hooks.state":{key:{"enabled":true,"trusted_hash":hash}}}})).unwrap();
    let turn = server.request("turn/start", json!({"threadId":thread["thread"]["id"],
        "input":[{"type":"text","text":"隔离 Hook 正向夹具","text_elements":[]}]})).unwrap();
    assert_eq!(wait_turn(runtime, events, turn["turn"]["id"].as_str().unwrap())["params"]["turn"]["status"], "completed");
    assert_eq!(fs::read_to_string(&marker).unwrap(), "trusted fixture ran\n");
    marker
}

fn wait_for_hold(hold: &std::sync::atomic::AtomicBool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !hold.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    assert!(hold.load(Ordering::SeqCst), "隔离模型还未收到待控制回合");
}

fn post(origin: &str, path: &str, headers: &str, body: &str) -> String {
    let host = origin.strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(host).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream, "POST {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{headers}\r\n{body}", body.len()).unwrap();
    read_fixture_response(stream)
}

fn delete(origin: &str, path: &str, headers: &str) -> String {
    empty_request("DELETE", origin, path, headers)
}

fn empty_request(method: &str, origin: &str, path: &str, headers: &str) -> String {
    let host = origin.strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(host).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nConnection: close\r\n{headers}\r\n").unwrap();
    read_fixture_response(stream)
}

fn read_fixture_response(stream: TcpStream) -> String {
    let mut reader = BufReader::new(stream);
    let mut head = String::new();
    let mut length = None;
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0, "incomplete HTTP headers");
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = Some(value.trim().parse::<usize>().unwrap());
            }
        }
        head.push_str(&line);
        if line == "\r\n" { break; }
    }
    let mut body = vec![0; length.expect("fixture response must declare its size")];
    reader.read_exact(&mut body).unwrap();
    head.push_str(std::str::from_utf8(&body).unwrap());
    head
}

fn open_events(origin: &str, path: &str, headers: &str, cursor: &str) -> BufReader<TcpStream> {
    let host = origin.strip_prefix("http://").unwrap();
    let mut socket = TcpStream::connect(host).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(socket, "GET {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nLast-Event-ID: {cursor}\r\n{headers}\r\n").unwrap();
    let mut reader = BufReader::new(socket);
    let mut status = String::new();
    reader.read_line(&mut status).unwrap();
    assert!(status.starts_with("HTTP/1.1 200"), "{status}");
    reader
}

fn next_sse(reader: &mut BufReader<TcpStream>) -> Value {
    let mut line = String::new();
    loop {
        line.clear();
        assert_ne!(
            reader.read_line(&mut line).unwrap(),
            0,
            "event stream ended"
        );
        if let Some(data) = line.strip_prefix("data: ") {
            return serde_json::from_str(data).unwrap();
        }
    }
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

#[test]
#[ignore = "requires the pinned Codex and Echo runtime resources"]
fn native_old_product_continues_with_bound_echo_and_product_tools() {
    use crate::{backend::{Engine, Server}, conversations::{echo_hooks, echo_rules}, profile::safe_subdir};
    let resource = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
    let runtime = Runtime::load(&resource).unwrap();
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap();
    let app_data = safe_subdir(&home, "appData").unwrap();
    let codex = safe_subdir(&app_data, "codex").unwrap();
    let project = safe_subdir(&home, "project").unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let (shutdown, stop) = oneshot::channel::<()>();
    let product_worked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let product_seen = product_worked.clone();
    let hold = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hold_seen = hold.clone();
    let handoff_worked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let handoff_seen = handoff_worked.clone();
    let provider = thread::spawn(move || serve_fixture(listener, stop, Arc::new(AtomicUsize::new(2)),
        product_seen, Default::default(), hold_seen, handoff_seen, Default::default()));
    fs::write(codex.join("config.toml"), format!(
        "model_provider=\"fixture\"\n[model_providers.fixture]\nname=\"Offline fixture\"\nbase_url=\"http://{address}/v1\"\nwire_api=\"responses\"\nrequires_openai_auth=false\nsupports_websockets=false\n"
    )).unwrap();
    // Use the local fixture for newly created threads as well as explicitly resumed ones.
    let echo_home = safe_subdir(&home, ".codex").unwrap();
    fs::write(echo_home.join("config.toml"), "sandbox_mode = \"workspace-write\"\napproval_policy = \"on-request\"\napprovals_reviewer = \"auto_review\"\n[sandbox_workspace_write]\nnetwork_access = true\n").unwrap();
    let mut command = runtime.command(&codex, &home).unwrap();
    command.args(["app-server", "--listen", "stdio://"]);
    let connection = Arc::new(AppServer::start(command).unwrap());
    let engine = Engine { runtime, app_data, codex_home: codex, home, connection: Mutex::new(Some(connection)) };
    let status = echo_rules::import_source(&engine).unwrap();
    let rule = echo_rules::read_package(&engine, status["snapshot"]["sha256"].as_str().unwrap()).unwrap();
    assert!(rule["content"].as_str().unwrap().contains("允许对其他项目执行常规"));
    let server = engine.server().unwrap();
    let mut config = json!({});
    let binding = echo_hooks::configure_new(&engine, &server, project.to_str().unwrap(), &mut config).unwrap();
    assert_eq!(binding["adapterVersion"], 3);
    assert_eq!(config["hooks.state"].as_object().unwrap().values().filter(|row| row["enabled"] == true).count(), 3);
    let time = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();

    let links = engine.app_data.join("codex-managed-conversation-links.json");
    let drafts = engine.app_data.join("codex-managed-conversation-client-state.json");
    let renderer = safe_subdir(root.path(), "renderer").unwrap();
    fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
    fs::write(renderer.join("workbench.wasm"), []).unwrap();
    let http = Server::start(renderer, engine).unwrap();
    let origin = http.origin();
    let exchange = post(&origin, "/_desktop/session", &format!("x-tuyan-launch: {}\r\n", http.launch_code), "");
    let cookie = exchange.lines().find_map(|line| line.strip_prefix("set-cookie: ")).unwrap().split(';').next().unwrap();
    let session = format!("Cookie: {cookie}\r\n");
    let bootstrap = empty_request("GET", &origin, "/api/bootstrap", &session);
    let bootstrap: Value = serde_json::from_str(bootstrap.split_once("\r\n\r\n").unwrap().1).unwrap();
    let product = &bootstrap["businessWorkspaces"]["products"];
    let old = server.request("thread/start", json!({"cwd":product["path"], "modelProvider":"fixture","model":"gpt-6-sol",
        "approvalPolicy":"on-request","sandbox":"read-only","historyMode":"paginated","dynamicTools":[
            {"name":"tuyan_product","description":"原商品工具","inputSchema":{"type":"object","required":["operation","arguments"],
                "properties":{"operation":{"type":"string"},"arguments":{"type":"object"}}}}
        ]})).unwrap();
    let id = old["thread"]["id"].as_str().unwrap();
    let events = server.subscribe();
    let seed = server.request("turn/start", json!({"threadId":id,"input":[{"type":"text","text":"旧商品历史样本","text_elements":[]}]})).unwrap();
    wait_turn(&time, events, seed["turn"]["id"].as_str().unwrap());
    fs::write(&links, json!([{"threadId":id,"cwd":product["path"],"projectId":product["id"],"provider":"fixture","hostTaskTools":1,
        "echo":{"adapterVersion":3,"scope":"codex-rules","sha256":status["snapshot"]["sha256"]},"echoHooks":binding}]).to_string()).unwrap();
    fs::write(drafts, json!({id:{"draft":"","controls":{"model":"gpt-6-sol","effort":"medium",
        "mode":"plan","approvalMode":"request","permissions":":workspace"}}}).to_string()).unwrap();
    let path = format!("/api/conversations/{id}");
    let history = empty_request("GET", &origin, &path, &session);
    let history: Value = serde_json::from_str(history.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(history["legacySendPolicy"]["productTools"], true, "{history}");
    let events = server.subscribe();
    let response = post(&origin,&format!("{path}/turns"),&session,&json!({"text":"legacy-product-fixture-read",
        "workingMode":"plan","legacyPolicy":history["legacySendPolicy"]["key"]}).to_string());
    assert!(response.starts_with("HTTP/1.1 201"), "{response}");
    let response: Value = serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
    wait_turn(&time, events, response["turnId"].as_str().unwrap());
    assert!(product_worked.load(Ordering::SeqCst), "旧商品会话没有回传商品工作区的只读结果");

    let batch = http.seed_directory_resume_fixture(product["id"].as_str().unwrap()).unwrap();
    let send_product = |text: &str| {
        let events = server.subscribe();
        let reply = post(&origin, &format!("{path}/turns"), &session, &json!({
            "text":text,"workingMode":"default","legacyPolicy":history["legacySendPolicy"]["key"]
        }).to_string());
        assert!(reply.starts_with("HTTP/1.1 201"), "{reply}");
        let reply: Value = serde_json::from_str(reply.split_once("\r\n\r\n").unwrap().1).unwrap();
        let turn = reply["turnId"].as_str().unwrap().to_owned();
        wait_turn(&time, events, &turn);
        turn
    };
    let status = || -> Value {
        let reply = post(&origin, "/api/xiaohongshu-products/drive/upload", &session, &json!({
            "mode":"directory","phase":"status","projectId":product["id"],"batchId":batch["batchId"]
        }).to_string());
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        serde_json::from_str(reply.split_once("\r\n\r\n").unwrap().1).unwrap()
    };
    let wait_status = |expected: &str| {
        let until = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let saved = status();
            if saved["status"] == expected && saved["active"] != true { return saved; }
            assert!(std::time::Instant::now() < until, "{saved}");
            thread::sleep(Duration::from_millis(20));
        }
    };
    send_product("继续刚才那批 fixture-directory-recover");
    let product_thread = server.request("thread/read", json!({"threadId":id,"includeTurns":false})).unwrap();
    let product_rollout = fs::read_to_string(product_thread["thread"]["path"].as_str().unwrap()).unwrap();
    assert!(product_rollout.lines().any(|line| line.contains("function_call_output")
        && line.contains("directory-recover-call") && line.contains("manifestSha256")), "{}",
        product_rollout.lines().filter(|line| line.contains("function_call_output") && line.contains("directory-"))
            .collect::<Vec<_>>().join("\n"));
    assert_eq!(wait_status("planned")["results"]["existing.txt"]["status"], "verified");
    let approval = json!({"batchId":batch["batchId"],"manifestSha256":batch["manifestSha256"],"confirmed":true}).to_string();
    let card_route = |turn: &str| format!("/api/xiaohongshu-products/drive/upload/preview/{id}/{turn}");
    let outdated = card_route(&send_product("请核对原批次 fixture-directory-card-a"));
    let preview = empty_request("GET", &origin, &outdated, &session);
    assert!(preview.contains(batch["batchId"].as_str().unwrap()), "{preview}");
    send_product("先等等，我要再看一下");
    let stale = post(&origin, &outdated, &session, &approval);
    assert!(stale.contains("重新核对上传清单"), "{stale}");
    assert_eq!(status()["status"], "planned");
    let current = card_route(&send_product("按同一批准备续传 fixture-directory-card-b"));
    let confirmed = post(&origin, &current, &session, &approval);
    assert!(confirmed.starts_with("HTTP/1.1 200"), "{confirmed}");
    let done = wait_status("complete");
    assert_eq!(done["batchId"], batch["batchId"]);
    assert_eq!(done["results"]["existing.txt"]["fsId"], "2");
    assert_eq!(done["results"]["resume.txt"]["fsId"], "3");
    assert!(delete(&origin, &current, &session).contains("该批次已经确认"));

    let events = server.subscribe();
    let active = post(&origin, &format!("{path}/turns"), &session, &json!({"text":"fixture-hold-active",
        "workingMode":"default","legacyPolicy":history["legacySendPolicy"]["key"]}).to_string());
    assert!(active.starts_with("HTTP/1.1 201"), "{active}");
    let active: Value = serde_json::from_str(active.split_once("\r\n\r\n").unwrap().1).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(6);
    while !hold.load(Ordering::SeqCst) && std::time::Instant::now() < deadline { thread::sleep(Duration::from_millis(20)); }
    assert!(hold.load(Ordering::SeqCst));
    let queued = post(&origin, &format!("{path}/queue"), &session, &json!({"expectedTurnId":active["turnId"],
        "input":{"text":"legacy-product-queued-message","workingMode":"default"}}).to_string());
    hold.store(false, Ordering::SeqCst);
    assert!(queued.starts_with("HTTP/1.1 200"), "{queued}");
    let (events, started) = wait_event(&time, events, "conversation/queueStarted");
    wait_turn(&time, events, started["params"]["turnId"].as_str().unwrap());
    let latest = server.request("thread/turns/list", json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"})).unwrap();
    assert!(latest.to_string().contains("legacy-product-queued-message"));
    let log = server.request("thread/read", json!({"threadId":id,"includeTurns":false})).unwrap();
    let contexts = fs::read_to_string(log["thread"]["path"].as_str().unwrap()).unwrap().lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok()).filter(|line| line["type"] == "turn_context")
        .map(|line| line["payload"].clone()).collect::<Vec<_>>();
    assert!(contexts.iter().any(|entry| entry["collaboration_mode"]["mode"] == "plan"));
    let executed = contexts.last().unwrap();
    assert_eq!(executed["collaboration_mode"]["mode"], "default");
    assert_eq!(executed["sandbox_policy"]["type"], "workspace-write");

    let historical = server.request("thread/start", json!({"cwd":project,"modelProvider":"fixture","model":"gpt-6-sol",
        "approvalPolicy":"on-request","sandbox":"read-only","historyMode":"legacy"})).unwrap();
    let historical_id = historical["thread"]["id"].as_str().unwrap();
    let events = server.subscribe();
    let seed = server.request("turn/start", json!({"threadId":historical_id,"input":[{"type":"text","text":"原目录商品摘录样本","text_elements":[]}]})).unwrap();
    wait_turn(&time, events, seed["turn"]["id"].as_str().unwrap());
    let mut registered: Vec<Value> = serde_json::from_slice(&fs::read(&links).unwrap()).unwrap();
    registered.push(json!({"threadId":historical_id,"cwd":project,"projectId":product["id"],"provider":"fixture"}));
    fs::write(&links, serde_json::to_vec(&registered).unwrap()).unwrap();
    fs::write(links.with_file_name("codex-managed-conversation-preferences.json"), json!({"pinnedThreads":[
        {"id":historical_id,"title":"旧商品置顶","cwd":project}],"collapsedCwds":[],"hiddenCwds":[]}).to_string()).unwrap();
    let mut page = tauri::Url::parse(&format!("{origin}/api/conversations")).unwrap();
    page.query_pairs_mut().append_pair("cwd", product["path"].as_str().unwrap()).append_pair("projectId", product["id"].as_str().unwrap())
        .append_pair("archived", "0").append_pair("includePinned", "1");
    let result = empty_request("GET", &origin, &format!("{}?{}", page.path(), page.query().unwrap()), &session);
    assert!(result.starts_with("HTTP/1.1 200"), "{result}");
    let page: Value = serde_json::from_str(result.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(page["pinnedThreads"][0]["id"], historical_id);
    assert!(page["threads"].as_array().unwrap().iter().all(|row| row["id"] != historical_id));

    let request = json!({"projectId":product["id"],"requestId":uuid::Uuid::new_v4(),"task":"upload","sourceThreadId":historical_id});
    let endpoint = "/api/xiaohongshu-products/conversations";
    let opened = post(&origin, endpoint, &session, &request.to_string());
    assert!(opened.starts_with("HTTP/1.1 201") || opened.starts_with("HTTP/1.1 200"), "{opened}");
    let opened: Value = serde_json::from_str(opened.split_once("\r\n\r\n").unwrap().1).unwrap();
    let new_id = opened["thread"]["id"].as_str().unwrap();
    assert_ne!(new_id, historical_id);
    assert_eq!(opened["link"]["historySource"]["sourceProductThreadId"], historical_id);
    let events = server.subscribe();
    let sent = post(&origin, &format!("/api/conversations/{new_id}/turns"), &session,
        &json!({"text":"product-handoff-fixture-read","execution":{"model":"gpt-6-sol","effort":"medium"}}).to_string());
    assert!(sent.starts_with("HTTP/1.1 201"), "{sent}");
    let sent: Value = serde_json::from_str(sent.split_once("\r\n\r\n").unwrap().1).unwrap();
    wait_turn(&time, events, sent["turnId"].as_str().unwrap());
    assert!(handoff_worked.load(Ordering::SeqCst), "未收到带原会话摘录及商品工具的新回合");

    let research = &bootstrap["businessWorkspaces"]["research"];
    let job = uuid::Uuid::new_v4().to_string();
    let job_dir = Path::new(research["path"].as_str().unwrap()).join("research/collections").join(&job);
    fs::create_dir_all(&job_dir).unwrap();
    fs::write(job_dir.join("job.json"), json!({
        "id":job,"projectId":research["id"],"source":"link","target":"https://example.test/work",
        "createdAt":"2026-12-02T00:00:00Z","status":"complete","title":"雷达隔离回执样本",
        "message":"本地样本","warnings":[],"items":[{"title":"样本作品","text":"样本文字","comments":[]}]
    }).to_string()).unwrap();
    let ordinary = post(&origin, "/api/conversations", &session,
        &json!({"projectId":research["id"],"cwd":research["path"]}).to_string());
    assert!(ordinary.starts_with("HTTP/1.1 201"), "{ordinary}");
    let ordinary: Value = serde_json::from_str(ordinary.split_once("\r\n\r\n").unwrap().1).unwrap();
    let ordinary_id = ordinary["thread"]["id"].as_str().unwrap();
    let ordinary_turn = format!("/api/conversations/{ordinary_id}/turns");
    let events = server.subscribe();
    let sent = post(&origin, &ordinary_turn, &session, &json!({
        "text":"这个结果不对，帮我查一下 fixture-research-jobs",
        "researchJobId":job,
        "approvalPreset":"request",
        "execution":{"model":"gpt-6-sol","effort":"medium"}
    }).to_string());
    assert!(sent.starts_with("HTTP/1.1 201"), "{sent}");
    let sent: Value = serde_json::from_str(sent.split_once("\r\n\r\n").unwrap().1).unwrap();
    let turn = wait_turn(&time, events, sent["turnId"].as_str().unwrap());
    assert_eq!(turn["params"]["threadId"], ordinary_id);
    let thread = server.request("thread/read", json!({"threadId":ordinary_id,"includeTurns":false})).unwrap();
    let file = fs::read_to_string(thread["thread"]["path"].as_str().unwrap()).unwrap();
    let metadata: Value = serde_json::from_str(file.lines().next().unwrap()).unwrap();
    let names: Vec<_> = metadata["payload"]["dynamic_tools"].as_array().unwrap().iter()
        .filter_map(|tool| tool["name"].as_str()).collect();
    assert!(names.contains(&"tuyan_browser") && names.contains(&"tuyan_research"));
    assert!(file.lines().any(|line| line.contains("tuyan.research-selection") && line.contains(&job)));
    assert!(file.contains("research-jobs-call") && file.contains("雷达隔离回执样本"),
        "原生记录未收到已保存的雷达任务：{}",
        file.lines().filter(|line| line.contains("function_call_output") && line.contains("research-jobs-call"))
            .collect::<Vec<_>>().join("\n"));
    #[cfg(unix)]
    {
        let extra = safe_subdir(&root.path().canonicalize().unwrap(), "fixture-extra-source").unwrap();
        let events = server.subscribe();
        let sent = post(&origin, &ordinary_turn, &session, &json!({
            "text":format!("fixture-extra-directory {}",extra.display()),
            "approvalPreset":"request",
            "execution":{"model":"gpt-6-sol","effort":"medium"}
        }).to_string());
        assert!(sent.starts_with("HTTP/1.1 201"), "{sent}");
        let sent: Value = serde_json::from_str(sent.split_once("\r\n\r\n").unwrap().1).unwrap();
        let turn_id = sent["turnId"].as_str().unwrap();
        let (events, approval) = wait_event(&time, events, "item/permissions/requestApproval");
        assert_eq!(approval["params"]["threadId"], ordinary_id);
        assert_eq!(approval["params"]["turnId"], turn_id);
        assert!(approval["params"]["permissions"].to_string().contains(extra.to_str().unwrap()));
        let route = format!("/api/conversations/{ordinary_id}/approvals/{}", approval["requestId"].as_str().unwrap());
        let reply = post(&origin, &route, &session, &json!({
            "connectionNonce":approval["connectionNonce"],"permissions":approval["params"]["permissions"],"scope":"turn"
        }).to_string());
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        let done = wait_turn(&time, events, turn_id);
        assert_eq!(done["params"]["threadId"], ordinary_id);
        let proof = fs::read_to_string(extra.join("fixture-proof.txt"));
        assert_eq!(proof.as_deref().ok(), Some("works"), "{}",
            fs::read_to_string(thread["thread"]["path"].as_str().unwrap()).unwrap().lines()
                .filter(|line| line.contains("extra-directory-write-call") || line.contains("extra-directory-permissions-call"))
                .collect::<Vec<_>>().join("\n"));
        assert_eq!(server.request("thread/read", json!({"threadId":ordinary_id,"includeTurns":false}))
            .unwrap()["thread"]["cwd"], research["path"]);
    }
    let business_manifest = links.with_file_name("business-workspaces.json");
    let skill_path = links.parent().unwrap().join("codex/skills/social-research/SKILL.md");
    let send_plain = |text, warning: bool, preset: Option<&str>| {
        let events = server.subscribe();
        let mut input = json!({"text":text,"workingMode":"default","execution":{"model":"gpt-6-sol","effort":"medium"}});
        if let Some(preset) = preset { input["approvalPreset"] = preset.into(); }
        let sent = post(&origin, &ordinary_turn, &session, &input.to_string());
        assert!(sent.starts_with("HTTP/1.1 201"), "{sent}");
        let sent: Value = serde_json::from_str(sent.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(sent["warning"].is_string(), warning);
        let turn_id = sent["turnId"].as_str().unwrap();
        wait_turn(&time, events, turn_id);
        turn_id.to_owned()
    };
    send_plain("没有项目技能也可普通聊天", false, None);
    fs::create_dir_all(skill_path.parent().unwrap()).unwrap();
    fs::write(&skill_path, "---\nname: social-research\ndescription: Isolated workbench project skill fixture.\n---\n\nFixture only.\n").unwrap();
    server.request("skills/config/write", json!({"path":skill_path,"enabled":false})).unwrap();
    send_plain("项目技能停用后也可普通聊天", false, None);
    let selected = post(&origin, &ordinary_turn, &session, &json!({"text":"显式选择已停用技能",
        "attachments":[{"type":"skill","name":"social-research","path":skill_path}]}).to_string());
    assert!(selected.starts_with("HTTP/1.1 400") && selected.contains("所选技能已停用"), "{selected}");
    let registration = fs::read(&business_manifest).unwrap();
    fs::write(&business_manifest, "{").unwrap();
    send_plain("项目技能登记读取失败后也可普通聊天", true, None);
    fs::write(&business_manifest, registration).unwrap();
    let rollout = server.request("thread/read", json!({"threadId":ordinary_id,"includeTurns":false})).unwrap();
    let rollout = rollout["thread"]["path"].as_str().unwrap().to_owned();
    for (preset, reviewer, network) in [("request", "user", false), ("auto", "auto_review", false), ("custom", "auto_review", true)] {
        let id = send_plain("在原雷达会话验证切换审批", false, Some(preset));
        let resumed = server.request("thread/resume", json!({"threadId":ordinary_id,"excludeTurns":true})).unwrap();
        assert_eq!(resumed["thread"]["id"], ordinary_id);
        assert_eq!(resumed["approvalsReviewer"], reviewer, "preset={preset}");
        let context = fs::read_to_string(&rollout).unwrap().lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|row| row["type"] == "turn_context" && row["payload"]["turn_id"] == id).unwrap();
        assert_eq!(context["payload"]["approval_policy"], "on-request", "preset={preset}");
        assert_eq!(context["payload"]["sandbox_policy"]["network_access"], network, "preset={preset}");
        eprintln!("审批样本 {preset}: reviewer={reviewer}, network={network}");
    }

    drop(http);
    shutdown.send(()).unwrap();
    provider.join().unwrap();
}

fn serve_fixture(
    listener: TcpListener,
    mut stop: oneshot::Receiver<()>,
    count: Arc<AtomicUsize>,
    mention_seen: Arc<std::sync::atomic::AtomicBool>,
    review_tool_count: Arc<AtomicUsize>,
    hold_seen: Arc<std::sync::atomic::AtomicBool>,
    continuation_seen: Arc<std::sync::atomic::AtomicBool>,
    fixed_rules_received: Arc<std::sync::atomic::AtomicBool>,
) {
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
            let mention_seen = mention_seen.clone();
            let review_tool_count = review_tool_count.clone();
            let hold_seen = hold_seen.clone();
            let continuation_seen = continuation_seen.clone();
            let fixed_rules_received = fixed_rules_received.clone();
            tokio::spawn(async move {
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(
                        TokioIo::new(socket),
                        service_fn(move |request| {
                            let count = count.clone();
                            let mention_seen = mention_seen.clone();
                            let review_tool_count = review_tool_count.clone();
                            let hold_seen = hold_seen.clone();
                            let continuation_seen = continuation_seen.clone();
                            let fixed_rules_received = fixed_rules_received.clone();
                            async move {
                                if request.method() == Method::POST && request.uri().path() == "/mcp" {
                                    let body = Limited::new(request.into_body(), 64 * 1024).collect().await.unwrap().to_bytes();
                                    let message: Value = serde_json::from_slice(&body).unwrap();
                                    return Ok::<_, Infallible>(fixture_mcp_response(&message));
                                }
                                let valid = request.method() == Method::POST
                                    && request.uri().path() == "/v1/responses";
                                let body = if valid {
                                    Limited::new(request.into_body(), 4 * 1024 * 1024)
                                        .collect()
                                        .await
                                        .ok()
                                } else {
                                    None
                                };
                                let mut result = if let Some(body) = body {
                                    let bytes = body.to_bytes();
                                    let payload: Value = serde_json::from_slice(&bytes).unwrap();
                                    let text = std::str::from_utf8(&bytes).unwrap();
                                    let latest = payload["input"].as_array()
                                        .and_then(|items| items.iter().rfind(|item| item["role"] == "user"))
                                        .map(Value::to_string).unwrap_or_default();
                                    let reviewing = latest.contains("请只依据本会话已保存的消息核对上次进度");
                                    if latest.contains("legacy-product-fixture-read") && text.contains("商品工作区操作结果") {
                                        mention_seen.store(true, Ordering::SeqCst);
                                    }
                                    let handoff = text.contains("product-handoff-fixture-read");
                                    if handoff {
                                        eprintln!("handoff fixture: history={} result={}", text.contains("原目录商品摘录样本"), text.contains("outputDirectory"));
                                        if text.contains("原目录商品摘录样本") && text.contains("outputDirectory") && text.contains("handoff-tool-call") {
                                            continuation_seen.store(true, Ordering::SeqCst);
                                        }
                                    }
                                    if latest.contains("验证固定 Echo 规则发送") {
                                        fixed_rules_received.store(echo_fixture_delivered(&payload, "SEND"), Ordering::SeqCst);
                                    } else if latest.contains("请从本会话已保存的进度继续这次中断的任务") && text.contains("fixture-hold-for-interrupt-echo") {
                                        fixed_rules_received.store(echo_fixture_delivered(&payload, "RECOVERY"), Ordering::SeqCst);
                                    }
                                    if latest.contains("请从本会话已保存的进度继续这次中断的任务")
                                        && text.contains("fixture-hold-for-interrupt-ready") {
                                        continuation_seen.store(true, Ordering::SeqCst);
                                    }
                                    if latest.contains("fixture-hold-active") {
                                        assert!(payload["tools"].is_null() || payload["tools"].as_array().is_some_and(|tools|
                                            tools.iter().all(|tool| !matches!(tool["name"].as_str(), Some("create_goal" | "get_goal" | "update_goal")))), "普通回合仍可启动原生目标");
                                    }
                                    if !reviewing && (latest.contains("fixture-hold-for-interrupt") || latest.contains("fixture-hold-active")) {
                                        hold_seen.store(true, Ordering::SeqCst);
                                        let _ = tokio::time::timeout(Duration::from_secs(30), async {
                                            while hold_seen.load(Ordering::SeqCst) {
                                                tokio::time::sleep(Duration::from_millis(20)).await;
                                            }
                                        }).await;
                                    }
                                    if reviewing && text.contains("fixture-hold-for-interrupt") {
                                        review_tool_count.store(payload["tools"].as_array().map_or(0, Vec::len), Ordering::SeqCst);
                                    }
                                    if std::str::from_utf8(&bytes).is_ok_and(|text| text.contains("界面资料")) {
                                        mention_seen.store(true, Ordering::SeqCst);
                                    }
                                    let number = count.fetch_add(1, Ordering::SeqCst);
                                    let approval = latest.contains("旧会话确认权限后手动发送") && !text.contains("legacy-approval-fixture");
                                    let write = latest.contains("普通项目会话写入样本") && !text.contains("workspace-write-fixture");
                                    let response = if latest.contains("legacy-product-fixture-read") && !text.contains("legacy-product-call-fixture") {
                                        assert!(text.contains("当前回合已接回原商品工具"));
                                        fixture_events(number, json!({"type":"function_call","id":"product-tool-fixture","call_id":"legacy-product-call-fixture",
                                            "name":"tuyan_product","arguments":"{\"operation\":\"workspace\",\"arguments\":{}}"}))
                                    } else if handoff && !text.contains("handoff-tool-call") {
                                        fixture_events(number, json!({"type":"function_call","id":"handoff-tool-fixture","call_id":"handoff-tool-call",
                                            "name":"tuyan_product","arguments":"{\"operation\":\"workspace\",\"arguments\":{}}"}))
                                    } else if latest.contains("fixture-directory-recover") && !text.contains("directory-recover-call") {
                                        let prior = payload["input"].as_array().into_iter().flatten()
                                            .find(|item| item["type"] == "function_call_output" && item["call_id"] == "directory-find-call");
                                        if let Some(prior) = prior {
                                            let matches: Value = serde_json::from_str(prior["output"].as_str().unwrap()).unwrap();
                                            let batch = &matches["result"]["batches"][0];
                                            fixture_events(number, json!({"type":"function_call","id":"fixture-directory-recover","call_id":"directory-recover-call",
                                                "name":"tuyan_product","arguments":json!({"operation":"netdisk_upload","arguments":{
                                                    "mode":"chatRecover","batchId":batch["batchId"],"manifestSha256":batch["manifestSha256"]
                                                }}).to_string()}))
                                        } else {
                                            fixture_events(number, json!({"type":"function_call","id":"fixture-directory-find","call_id":"directory-find-call",
                                                "name":"tuyan_product","arguments":json!({"operation":"netdisk_upload",
                                                    "arguments":{"mode":"chatStatus","sourcePath":"resume-fixture","remoteDirectory":"/apps/testing/resume"}
                                                }).to_string()}))
                                        }
                                    } else if let Some(card) = ["fixture-directory-card-a","fixture-directory-card-b"].into_iter()
                                        .find(|card| latest.contains(card) && !payload["input"].as_array().into_iter().flatten()
                                            .any(|item| item["type"] == "function_call_output" && item["call_id"] == *card)) {
                                        fixture_events(number, json!({"type":"function_call","id":format!("{card}-request"),"call_id":card,
                                            "name":"tuyan_product","arguments":json!({"operation":"netdisk_upload","arguments":{
                                                "mode":"chatDirectory","batchId":"a".repeat(32)
                                            }}).to_string()}))
                                    } else if latest.contains("fixture-research-jobs") && !text.contains("research-jobs-call") {
                                        fixture_events(number, json!({"type":"function_call","id":"research-jobs-fixture","call_id":"research-jobs-call",
                                            "name":"tuyan_research","arguments":"{\"operation\":\"jobs\"}"}))
                                    } else if let Some(directory) = payload["input"].as_array().into_iter().flatten()
                                        .rfind(|item| item["role"] == "user")
                                        .and_then(|item| item["content"].as_array())
                                        .and_then(|parts| parts.iter().find_map(|part| part["text"].as_str()?.strip_prefix("fixture-extra-directory "))) {
                                        if !text.contains("extra-directory-permissions-call") {
                                            fixture_events(number, json!({"type":"function_call","id":"fixture-extra-request","call_id":"extra-directory-permissions-call",
                                                "name":"request_permissions","arguments":json!({"reason":"隔离源码目录演练","permissions":{
                                                    "file_system":{"write":[directory]}
                                                }}).to_string()}))
                                        } else if !text.contains("extra-directory-write-call") {
                                            fixture_events(number, json!({"type":"function_call","id":"fixture-extra-write","call_id":"extra-directory-write-call",
                                                "name":"exec_command","arguments":json!({"cmd":"printf works > fixture-proof.txt","workdir":directory}).to_string()}))
                                        } else { provider_response(number, false, false) }
                                    } else { provider_response(number, approval, write) };
                                    Response::new(Full::new(Bytes::from(response)))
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

fn fixture_mcp_response(message: &Value) -> Response<Full<Bytes>> {
    if message["id"].is_null() {
        return Response::builder().status(StatusCode::ACCEPTED).body(Full::new(Bytes::new())).unwrap();
    }
    let result = match message["method"].as_str() {
        Some("initialize") => json!({"protocolVersion":message["params"]["protocolVersion"],
            "capabilities":{"tools":{}},"serverInfo":{"name":"Recovery fixture","version":"1.0.0"}}),
        Some("tools/list") => json!({"tools":[{"name":"fixture_history_probe","description":"Isolated fixture", "inputSchema":{"type":"object","properties":{}}}]}),
        _ => return Response::builder().header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(json!({"jsonrpc":"2.0","id":message["id"],"error":{"code":-32601,"message":"Method not found"}}).to_string()))).unwrap(),
    };
    Response::builder().header(CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(json!({"jsonrpc":"2.0","id":message["id"],"result":result}).to_string()))).unwrap()
}

fn provider_response(number: usize, legacy_approval: bool, workspace_write: bool) -> String {
    let item = if workspace_write {
        json!({"type":"function_call","call_id":"workspace-write-fixture","name":"exec_command",
            "arguments":json!({"cmd":"echo fixture > project-fixture.txt"}).to_string()})
    } else if number == 0 || legacy_approval {
        let args = json!({"cmd":"echo isolated-fixture","sandbox_permissions":"require_escalated","justification":"Isolated approval test"});
        json!({"type":"function_call","call_id":if legacy_approval { "legacy-approval-fixture" } else { "approval-fixture" },"name":"exec_command","arguments":args.to_string()})
    } else {
        let text = if number == 1 {
            "收到拒绝决定。".to_owned()
        } else {
            json!({"findings":[],"overall_correctness":"patch is correct","overall_explanation":"离线审查样本","overall_confidence_score":0.95}).to_string()
        };
        json!({"type":"message","role":"assistant","id":format!("fixture-message-{number}"),"content":[{"type":"output_text","text":text}]})
    };
    fixture_events(number, item)
}

fn fixture_events(number: usize, item: Value) -> String {
    let id = format!("fixture-response-{number}");
    [json!({"type":"response.created","response":{"id":id}}),json!({"type":"response.output_item.done","item":item}),
        json!({"type":"response.completed","response":{"id":id,"usage":{"input_tokens":0,"input_tokens_details":null,
            "output_tokens":0,"output_tokens_details":null,"total_tokens":0}}})]
        .iter().map(|event| format!("data: {event}\n\n")).collect()
}
