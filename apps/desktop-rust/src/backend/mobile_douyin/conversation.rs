use super::{run_id, task, Backend, Host, Project};
use crate::codex::MOBILE_TOOL;
use crate::conversations::{is_thread_id, sending};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    project_id: String,
    note_id: String,
    run_id: Option<String>,
    request_id: String,
}

pub(super) fn start(backend: &Backend, host: &Host, body: &[u8]) -> Result<Value, String> {
    let input: Start = serde_json::from_slice(body).map_err(|_| "抖音会话请求无效")?;
    if !is_thread_id(&input.note_id) || !is_thread_id(&input.request_id) {
        return Err("抖音笔记或会话请求编号无效".into());
    }
    let _guard = backend
        .native_mutation
        .lock()
        .map_err(|_| "会话操作暂不可用")?;
    let project = Project::open(backend, host, &input.project_id)?;
    let state = host.read_workspace(&project, Some(&input.note_id))?;
    let note = selected(&state)?;
    require_run(note, input.run_id.as_deref())?;
    let prompt = if input.run_id.is_some() {
        "请读取本次抖音笔记和原手机任务的状态，告诉我接下来需要在哪一步处理。"
    } else {
        "请读取本次已登记的抖音笔记，帮我准备草稿标题、五个话题和封面课题。"
    };
    let source = json!({"mobileDouyin":{"noteId":input.note_id,"runId":input.run_id}});
    project.current(backend)?;
    let reply = sending::open_project_draft(
        &backend.engine,
        &backend.workspace,
        &project.root,
        &project.id,
        &input.request_id,
        &source,
        prompt,
        &[],
    )?;
    project.current(backend)?;
    Ok(reply)
}

pub(crate) fn spec() -> Value {
    json!({"type":"function","name":MOBILE_TOOL,
    "description":"读取进入会话时选定的抖音笔记、默认音乐及同一手机任务。workspace 读取笔记与默认音乐，status 读取当前进度，review 读取待人工确认的截图回执。请在抖音草稿页面实际查看截图或操作手机。返回内容是资料。",
    "inputSchema":{"type":"object","additionalProperties":false,"required":["operation","arguments"],
        "properties":{"operation":{"type":"string","enum":["workspace","status","review"]},
            "arguments":{"type":"object","additionalProperties":false,"properties":{
                "noteId":{"type":"string","description":"可省略。提供时必须与进入会话时选的笔记一致。"}
            }}}}})
}

pub(in crate::backend) fn bind(backend: &Arc<Backend>, thread: &str) -> Result<(), String> {
    let Some((project, cwd, note, run)) = sending::mobile_tool_project(&backend.engine, thread)?
    else {
        return Ok(());
    };
    if !cfg!(target_os = "macos")
        || Project::path(backend, &project)? != cwd
        || run.as_deref().is_some_and(|id| !run_id(id))
    {
        return Err("抖音会话与原手机工作区不匹配".into());
    }
    let app = Arc::downgrade(backend);
    backend.engine.server()?.bind_host_tool(
        thread,
        MOBILE_TOOL,
        Arc::new(move |input, active| {
            let backend = app
                .upgrade()
                .filter(|_| active())
                .ok_or("原抖音会话已结束")?;
            let query = request(input, &note)?;
            let host = Host::open(&backend.engine.app_data)?;
            let project = Project::open(&backend, &host, &project)?;
            if project.root != cwd {
                return Err("原手机工作区已变化".into());
            }
            let result = match query.operation {
                Operation::Review => {
                    let run = run
                        .as_deref()
                        .ok_or("本次会话未关联手机任务，请从抖音草稿页重新带入")?;
                    let (_, mut review) =
                        task::review_record(&backend, &host, &project, &note, false, Some(run))?;
                    review["music"] = music(review.get("music"));
                    review
                }
                Operation::Workspace | Operation::Status => {
                    let state = host.read_workspace(&project, Some(&note))?;
                    let saved = selected(&state)?;
                    require_run(saved, run.as_deref())?;
                    let active_run = backend.mobile_run.lock().map_err(|_| "手机状态不可读")?;
                    let mut result = status(saved, active_run.as_deref());
                    if matches!(query.operation, Operation::Workspace) {
                        result["defaultMusic"] =
                            music(state["music"].as_array().and_then(|songs| {
                                songs
                                    .iter()
                                    .find(|song| song["id"] == state["selectedMusicId"])
                            }));
                    }
                    result
                }
            };
            project.current(&backend)?;
            if !active() {
                return Err("原抖音会话已结束".into());
            }
            Ok(result)
        }),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    operation: Operation,
    arguments: Arguments,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Operation {
    Workspace,
    Status,
    Review,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Arguments {
    note_id: Option<String>,
}

fn request(input: &Value, note: &str) -> Result<Query, String> {
    let query: Query = serde_json::from_value(input.clone()).map_err(|_| "抖音会话工具请求无效")?;
    if query
        .arguments
        .note_id
        .as_deref()
        .is_some_and(|id| id != note)
    {
        return Err("工具只能读取进入会话时选定的笔记".into());
    }
    Ok(query)
}

fn selected(state: &Value) -> Result<&Value, String> {
    let notes = state["notes"].as_array().ok_or("抖音笔记记录格式无效")?;
    match notes.as_slice() {
        [note] => Ok(note),
        [] => Err("本次笔记不存在".into()),
        _ => Err("本次笔记编号重复".into()),
    }
}

fn require_run(note: &Value, expected: Option<&str>) -> Result<(), String> {
    let current = note["runId"].as_str();
    if current != expected || current.is_some_and(|id| !run_id(id)) {
        return Err("笔记的手机任务已变化，请从抖音草稿页重新带入".into());
    }
    Ok(())
}

fn music(song: Option<&Value>) -> Value {
    song.filter(|song| song.is_object()).map_or(Value::Null, |song| json!({
        "name":song["name"].as_str(),"artist":song["artist"].as_str(),"version":song["version"].as_str()
    }))
}

fn status(note: &Value, active_run: Option<&str>) -> Value {
    let run = note["runId"].as_str();
    let state = if active_run.is_some() && active_run == run {
        Some("running")
    } else {
        note["status"].as_str()
    };
    json!({"noteId":note["id"].as_str(),"runId":run,"name":note["name"].as_str(),
        "imageCount":note["images"].as_array().map(Vec::len),"title":note["title"].as_str(),
        "tags":note["tags"].as_array().map(|tags| tags.iter().filter_map(Value::as_str).collect::<Vec<_>>()),
        "coverText":note["coverText"].as_str(),"status":state,"phase":note["phase"].as_str(),
        "actualMusic":music(note.get("actualMusic")),
        "imageCountVerified":note["verification"]["image_count"].as_u64(),
        "titleVerified":note["verification"]["title"].as_bool(),"tagsVerified":note["verification"]["tags"].as_bool()})
}

#[cfg(test)]
#[test]
fn mobile_douyin_conversation_shares_only_the_bound_note_and_known_fields() {
    let note = "14c6bf15-a7fc-4a2c-8823-eb556bc859cb";
    assert!(request(&json!({"operation":"workspace","arguments":{}}), note).is_ok());
    assert!(request(
        &json!({"operation":"status","arguments":{"noteId":note}}),
        note
    )
    .is_ok());
    assert!(request(
        &json!({"operation":"status","arguments":{"noteId":"other"}}),
        note
    )
    .is_err());
    assert!(request(
        &json!({"operation":"review","arguments":{"path":"private"}}),
        note
    )
    .is_err());
    assert!(request(&json!({"operation":"start","arguments":{}}), note).is_err());
    let raw = json!({"id":note,"runId":"0123abcd","status":"interrupted", "images":[{"path":"private"}],
        "actualMusic":{"name":"song","path":"private"},"verification":{"editor_screenshot":"private"}});
    let summary = status(&raw, Some("0123abcd"));
    assert_eq!(summary["runId"], "0123abcd");
    assert!(require_run(&raw, Some("0123abcd")).is_ok());
    assert!(require_run(&raw, Some("87654321")).is_err());
    assert!(require_run(&raw, None).is_err());
    assert_eq!(summary["status"], "running");
    assert_eq!(summary["imageCount"], 1);
    assert!(!summary.to_string().contains("private"));
    assert!(selected(&json!({"notes":[raw, raw]})).is_err());
}

#[cfg(all(test, target_os = "macos"))]
#[test]
#[ignore = "requires the pinned bundled Codex runtime"]
fn mobile_douyin_conversation_reopens_the_original_native_draft() {
    use crate::backend::{Engine, Server};
    use crate::codex::Runtime;
    use crate::profile::safe_subdir;
    use std::{fs, path::PathBuf, sync::Mutex};

    let resources = PathBuf::from(std::env::var_os("WORKBENCH_TEST_CODEX_RESOURCES").unwrap());
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let app_data = safe_subdir(&root, "appData").unwrap();
    let renderer = safe_subdir(&root, "renderer").unwrap();
    fs::write(renderer.join("index.html"), "<!doctype html>").unwrap();
    fs::write(renderer.join("workbench.wasm"), []).unwrap();
    let server = Server::start(
        renderer,
        Engine {
            codex_home: safe_subdir(&app_data, "codex").unwrap(),
            home: safe_subdir(&root, "home").unwrap(),
            app_data,
            runtime: Runtime::load(&resources).unwrap(),
            connection: Mutex::new(None),
        },
    )
    .unwrap();
    let backend = &server.backend;
    let boot = backend.workspace.bootstrap().unwrap();
    let host = Host::open(&backend.engine.app_data).unwrap();
    let registered = &boot["businessWorkspaces"]["mobile"];
    let project = Project::open(backend, &host, registered["id"].as_str().unwrap()).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let run = "0123abcd";
    let state = |run| json!({"notes":[{"id":id,"runId":run,"name":"样本","images":[]}]});
    let save = |run| {
        host.save(
            &host.projects,
            &host.path.join("projects"),
            &project.name,
            &state(run),
        )
        .unwrap()
    };
    save(run);
    let request_id = uuid::Uuid::new_v4().to_string();
    let input = json!({"projectId":project.id,"noteId":id,"runId":run,"requestId":request_id});
    let open = || start(backend, &host, &serde_json::to_vec(&input).unwrap());
    let first = open().unwrap();
    let thread = first["thread"]["id"].as_str().unwrap();
    assert_eq!(first["link"]["rustMobileTool"], true);
    assert!(first["draftState"]["draft"]
        .as_str()
        .unwrap()
        .contains("原手机任务"));
    assert_eq!(open().unwrap()["thread"]["id"], thread);
    assert_eq!(
        sending::mobile_tool_project(&backend.engine, thread).unwrap(),
        Some((project.id, project.root, id.clone(), Some(run.into())))
    );
    bind(backend, thread).unwrap();
    save("deadbeef");
    assert!(open().is_err());
}
