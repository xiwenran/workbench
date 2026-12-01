use super::{error, json_response, Backend, Body, Engine};
use crate::{
    conversations::echo_hook_bundle, file_identity::open_read_only,
    workspace::knowledge::lint_input,
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{Read, Seek, Write},
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};

const MODULES: [(&str, &str); 8] = [
    (
        "lint.py",
        "3e8e44d1a1ac65dbe4a39c657698a776e32946047cd1c0bf20a6450eecd12440",
    ),
    (
        "graph.py",
        "25cbcd4965cc2e41c1a05cfc9a32808ac4ef2151386423c690410d26a610ec58",
    ),
    (
        "health.py",
        "ac5097ecf420962aa7906ff8ddc35295d02d256f30aa53f3e7e578a057c54cfe",
    ),
    (
        "community.py",
        "76cc4fcdf8051e90a09a97eb1d5a6bea2dc60a143dae1c800fe24fce099aebd7",
    ),
    (
        "signals.py",
        "852715a20a16cacea5ad9ce0ad69d31f07f36efc80d6f195ab2c548d681228a5",
    ),
    (
        "report.py",
        "a1cd20a662280b8d538287827a45ae46f99688e33d7e5f3522f2b312c3e1a996",
    ),
    (
        "fm_compat.py",
        "65c1cfbcc5a735132c6dcb9405dc3a1f23edbc59126d45a0b1779e20f4fee375",
    ),
    (
        "nx_compat.py",
        "a888b39d4a05dd7ada5199aa663f4bb7db42cddb3efe86a1ede2cc4b85037b06",
    ),
];
const MAX_OUTPUT: u64 = 2 * 1024 * 1024;

pub(super) async fn handle(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let empty = match Limited::new(body, 4096).collect().await {
        Ok(body) => {
            serde_json::from_slice::<Value>(&body.to_bytes()).is_ok_and(|data| data == json!({}))
        }
        Err(_) => false,
    };
    if !empty {
        return error(
            StatusCode::BAD_REQUEST,
            "巡检仅使用当前已授权目录，不接受自定义路径",
        );
    }
    match tokio::task::spawn_blocking(move || run(&backend.engine)).await {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "知识库巡检暂不可执行"),
    }
}

fn sources(runtime: &Path) -> Result<Map<String, Value>, String> {
    let directory = runtime.join("source/scripts/obsidian_lint");
    MODULES
        .iter()
        .map(|(name, expected)| {
            let path = directory.join(name);
            let file = open_read_only(&path).map_err(|_| "巡检原源码不可读取")?;
            if !file
                .metadata()
                .is_ok_and(|meta| meta.is_file() && meta.len() <= 65536)
            {
                return Err("巡检原源码类型无效".into());
            }
            let mut text = String::new();
            file.take(65537)
                .read_to_string(&mut text)
                .map_err(|_| "巡检原源码不可读取")?;
            if format!("{:x}", Sha256::digest(text.as_bytes())) != *expected {
                return Err("巡检原源码版本已变化，需要重新核验".into());
            }
            Ok((name.to_string(), Value::String(text)))
        })
        .collect()
}

fn run(engine: &Engine) -> Result<Value, String> {
    let snapshot = lint_input::collect(&engine.app_data)?;
    let (runtime, python) = echo_hook_bundle::bundled_python(engine)?;
    let today = time::OffsetDateTime::now_utc().date().to_string();
    let data = serde_json::to_vec(
        &json!({"sources":sources(&runtime)?,"documents":snapshot.documents,"today":today}),
    )
    .map_err(|_| "知识库巡检输入无法整理")?;
    snapshot.verify(&engine.app_data)?;
    let result = run_python(&python, data)?;
    snapshot.verify(&engine.app_data)?;
    let summary = &result["summary"];
    let markdown = result["markdown"]
        .as_str()
        .filter(|text| text.len() <= MAX_OUTPUT as usize)
        .ok_or("巡检返回结构无效")?;
    let in_scope = snapshot
        .documents
        .iter()
        .filter_map(|d| d["path"].as_str())
        .collect::<HashSet<_>>();
    let document = |field: &Value| field.as_str().is_some_and(|path| in_scope.contains(path));
    let checks = [
        ("suggestions", "page_a"),
        ("zero_backlinks", "path"),
        ("health_issues", "path"),
    ];
    if summary["file_count"].as_u64() != Some(snapshot.documents.len() as u64)
        || !checks.into_iter().all(|(group, key)| {
            summary[group].as_array().is_some_and(|rows| {
                rows.iter().all(|row| {
                    document(&row[key]) && (group != "suggestions" || document(&row["page_b"]))
                })
            })
        })
        || !summary["loose_communities"]
            .as_array()
            .is_some_and(|groups| {
                groups.iter().all(|row| {
                    row["members"]
                        .as_array()
                        .is_some_and(|members| members.iter().all(document))
                })
            })
    {
        return Err("巡检返回结构无效或超出授权范围".into());
    }
    let version = MODULES
        .iter()
        .map(|(name, hash)| format!("\"{name}\":\"{hash}\""))
        .collect::<Vec<_>>()
        .join(",");
    let version = format!("{:x}", Sha256::digest(format!("{{{version}}}")));
    Ok(
        json!({"scope":snapshot.scope,"documentsRead":snapshot.documents.len(),
        "bytesRead":snapshot.bytes,"truncated":snapshot.truncated,"notices":snapshot.notices,
        "sourceVersion":version,"summary":summary,"markdown":markdown}),
    )
}

fn run_python(python: &Path, data: Vec<u8>) -> Result<Value, String> {
    let mut output = tempfile::tempfile().map_err(|_| "巡检临时结果无法创建")?;
    let child_output = output.try_clone().map_err(|_| "巡检临时结果无法读取")?;
    let mut child = Command::new(python)
        .args([
            "-I",
            "-S",
            "-B",
            "-c",
            include_str!("knowledge_lint_adapter.py"),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::from(child_output))
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动原巡检工具")?;
    let mut stdin = child.stdin.take().ok_or("巡检输入无法打开")?;
    let writer = std::thread::spawn(move || stdin.write_all(&data));
    let deadline = Instant::now() + Duration::from_secs(15);
    let result = loop {
        if output
            .metadata()
            .map_or(true, |meta| meta.len() > MAX_OUTPUT)
        {
            break Err("巡检输出超过上限");
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break Ok(()),
            Ok(Some(_)) | Err(_) => break Err("原检查执行失败，请检查文档格式"),
            Ok(None) if Instant::now() >= deadline => break Err("巡检超时，请缩小允许目录"),
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
        }
    };
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result?;
    writer
        .join()
        .map_err(|_| "巡检输入未完成")?
        .map_err(|_| "巡检输入未完成")?;
    output.rewind().map_err(|_| "巡检结果不可读取")?;
    let mut bytes = Vec::new();
    output
        .take(MAX_OUTPUT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "巡检结果不可读取")?;
    if bytes.len() as u64 > MAX_OUTPUT {
        return Err("巡检输出超过上限".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "巡检返回无效 JSON".into())
}
